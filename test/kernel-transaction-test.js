/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

const assert = require('bsert');
const bio = require('bufio');
const hash256 = require('bcrypto/lib/hash256');
const binding = require('js-bitcoinkernel');
const TX = require('../lib/primitives/tx');
const MTX = require('../lib/primitives/mtx');
const Script = require('../lib/script/script');
const common = require('./util/common');

function createTX(witness = false, mutable = false) {
  const Type = mutable ? MTX : TX;
  const tx = new Type({
    version: 2,
    inputs: [{
      prevout: {hash: Buffer.alloc(32, 0x12), index: 7},
      script: Script.fromString('1'),
      sequence: 0xfffffffd
    }],
    outputs: [{value: 123456, script: Script.fromString('2')}],
    locktime: 123
  });

  if (witness)
    tx.inputs[0].witness.items = [Buffer.alloc(0), Buffer.from('abcd', 'hex')];

  return tx;
}

describe('Kernel Transactions', function() {
  const prototype = binding.Transaction.prototype;
  let dispose;
  let txid;

  beforeEach(() => {
    dispose = prototype.dispose;
    txid = Object.getOwnPropertyDescriptor(prototype, 'txid');
  });

  afterEach(() => {
    prototype.dispose = dispose;
    Object.defineProperty(prototype, 'txid', txid);
  });

  for (const witness of [false, true]) {
    const name = witness ? 'witness' : 'legacy';

    it(`should preserve ${name} transaction fields and kernel hashes`, () => {
      const source = createTX(witness);
      const raw = source.toRaw();
      const parsed = TX.fromRaw(raw);

      assert.strictEqual(parsed.version, 2);
      assert.strictEqual(parsed.locktime, 123);
      assert.strictEqual(parsed.inputs.length, 1);
      assert.strictEqual(parsed.outputs.length, 1);
      assert.bufferEqual(parsed.inputs[0].prevout.hash, Buffer.alloc(32, 0x12));
      assert.strictEqual(parsed.inputs[0].prevout.index, 7);
      assert.strictEqual(parsed.inputs[0].sequence, 0xfffffffd);
      assert.bufferEqual(parsed.inputs[0].script.toRaw(), Buffer.from([0x51]));
      assert.deepStrictEqual(parsed.inputs[0].witness.items,
        source.inputs[0].witness.items);
      assert.strictEqual(parsed.outputs[0].value, 123456);
      assert.bufferEqual(parsed.outputs[0].script.toRaw(), Buffer.from([0x52]));
      assert.strictEqual(parsed.hasWitness(), witness);
      assert.bufferEqual(parsed.toRaw(), raw);
      assert.bufferEqual(parsed.hash(), hash256.digest(source.toNormal()));
      assert.bufferEqual(parsed.witnessHash(), hash256.digest(raw));
      assert.strictEqual(parsed.txid(),
        Buffer.from(parsed.hash()).reverse().toString('hex'));
    });

    it(`should preserve ${name} transaction fixture bytes and hashes`, () => {
      const raw = common.readFile(witness ? 'tx5.raw' : 'tx1.raw');
      const parsed = TX.fromRaw(raw);

      assert.bufferEqual(parsed.toRaw(), raw);
      assert.bufferEqual(parsed.hash(), hash256.digest(parsed.toNormal()));
      assert.bufferEqual(parsed.witnessHash(), hash256.digest(raw));
      assert.strictEqual(parsed.inputs.length, witness ? 5 : 1);
      assert.strictEqual(parsed.outputs.length, witness ? 1980 : 5);

      if (witness) {
        assert.strictEqual(parsed.witnessHash('hex'),
          '088c919cd8408005f255c411f786928385688a9e8fdb2db4c9bc3578ce8c94cf');
      } else {
        assert.strictEqual(parsed.hash('hex'),
          '1cefd96060ecb1c4fbe675ad8a4f8bdc61d634c52b3a1c4116dee23749fe80ff');
      }
    });

    it(`should preserve the ${name} target and reader on native hash failure`, () => {
      const previousRaw = createTX(!witness).toRaw();
      const parsed = TX.fromRaw(previousRaw);
      const previousHash = parsed.hash('hex');
      const inputs = parsed.inputs;
      const outputs = parsed.outputs;
      const source = createTX(witness);
      source.version = 3;
      source.locktime = 456;
      const prefix = Buffer.alloc(81);
      const br = bio.read(Buffer.concat([prefix, source.toRaw()]));
      br.seek(prefix.length);

      const failure = new Error('Native txid unavailable.');
      let released = 0;

      Object.defineProperty(prototype, 'txid', {
        configurable: true,
        get() {
          throw failure;
        }
      });
      prototype.dispose = function() {
        released++;
        return dispose.call(this);
      };

      assert.throws(() => parsed.fromReader(br, true), err => err === failure);
      assert.strictEqual(released, 1);
      assert.strictEqual(br.offset, prefix.length);
      assert.strictEqual(parsed.version, 2);
      assert.strictEqual(parsed.locktime, 123);
      assert.strictEqual(parsed.inputs, inputs);
      assert.strictEqual(parsed.outputs, outputs);
      assert.bufferEqual(parsed.toRaw(), previousRaw);
      assert.strictEqual(parsed.hash('hex'), previousHash);
      assert.throws(() => parsed.getPosition(), /Position not available/);
    });

    it(`should replace existing transaction data when reading ${name} bytes`, () => {
      const previous = createTX(!witness).toRaw();
      const prefix = Buffer.alloc(81);
      const br = bio.read(Buffer.concat([prefix, previous]));
      br.seek(prefix.length);

      const parsed = TX.fromReader(br, true);
      parsed.hash('hex');
      parsed.witnessHash();
      assert.strictEqual(parsed.getPosition().offset, prefix.length);

      const source = createTX(witness);
      source.version = 3;
      source.locktime = 456;
      source.inputs[0].sequence--;
      source.outputs[0].value++;
      const raw = source.toRaw();

      assert.strictEqual(parsed.fromRaw(raw), parsed);
      assert.strictEqual(parsed.version, source.version);
      assert.strictEqual(parsed.locktime, source.locktime);
      assert.strictEqual(parsed.inputs.length, 1);
      assert.strictEqual(parsed.outputs.length, 1);
      assert.strictEqual(parsed.inputs[0].sequence, source.inputs[0].sequence);
      assert.strictEqual(parsed.outputs[0].value, source.outputs[0].value);
      assert.strictEqual(parsed.hasWitness(), witness);
      assert.deepStrictEqual(parsed.getSizes(), source.getSizes());
      assert.bufferEqual(parsed.toRaw(), raw);
      assert.strictEqual(parsed.hash('hex'), source.hash('hex'));
      assert.bufferEqual(parsed.witnessHash(), hash256.digest(raw));
      assert.throws(() => parsed.getPosition(), /Position not available/);
    });

    it(`should detach ${name} data from caller and zero-copy packet buffers`, () => {
      const raw = createTX(witness).toRaw();

      for (const Type of [TX, MTX]) {
        for (const packet of [false, true]) {
          const prefix = Buffer.alloc(packet ? 81 : 0);
          const bytes = Buffer.concat([prefix, raw]);
          let parsed;

          if (packet) {
            const br = bio.read(bytes, true);
            br.seek(prefix.length);
            parsed = Type.fromReader(br, true);
            assert.strictEqual(br.offset, bytes.length);
          } else {
            parsed = Type.fromRaw(bytes);
          }

          bytes.fill(0);

          assert.bufferEqual(parsed.inputs[0].prevout.hash, Buffer.alloc(32, 0x12));
          assert.bufferEqual(parsed.inputs[0].script.toRaw(), Buffer.from([0x51]));
          assert.bufferEqual(parsed.outputs[0].script.toRaw(), Buffer.from([0x52]));

          if (witness) {
            assert.bufferEqual(parsed.inputs[0].witness.items[1],
              Buffer.from('abcd', 'hex'));
          }

          assert.bufferEqual(parsed.toRaw(), raw);
          assert.bufferEqual(parsed.hash(), hash256.digest(parsed.toNormal()));
          assert.bufferEqual(parsed.witnessHash(), hash256.digest(raw));
        }
      }
    });
  }

  it('should leave following transactions and packet fields unread', () => {
    const first = createTX().toRaw();
    const second = createTX(true).toRaw();
    const tail = Buffer.from('deadbeef', 'hex');
    const prefix = Buffer.alloc(81);
    const br = bio.read(Buffer.concat([prefix, first, second, tail]));
    br.seek(prefix.length);

    const one = TX.fromReader(br, true);
    assert.strictEqual(br.offset, prefix.length + first.length);
    const two = TX.fromReader(br, true);
    assert.strictEqual(br.offset, prefix.length + first.length + second.length);
    assert.deepStrictEqual(one.getPosition(), {
      offset: prefix.length,
      size: first.length
    });
    assert.deepStrictEqual(two.getPosition(), {
      offset: prefix.length + first.length,
      size: second.length
    });
    assert.bufferEqual(br.readBytes(tail.length), tail);
  });

  it('should preserve the full unsigned transaction version range', () => {
    const source = createTX();
    source.version = 0xffffffff;
    const raw = source.toRaw();
    const parsed = TX.fromRaw(raw);

    assert.strictEqual(parsed.version, 0xffffffff);
    assert.bufferEqual(parsed.hash(), hash256.digest(raw));
  });

  it('should preserve exact signed output amounts within the safe integer range', () => {
    for (const value of [-Number.MAX_SAFE_INTEGER, -1, 0, Number.MAX_SAFE_INTEGER]) {
      const source = createTX();
      source.outputs[0].value = value;
      const raw = source.toRaw();
      const parsed = TX.fromRaw(raw);

      assert.strictEqual(parsed.outputs[0].value, value);
      assert.bufferEqual(parsed.toRaw(), raw);
    }
  });

  it('should reject native output amounts that would lose JavaScript precision', () => {
    const boundary = BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1);
    const parsed = TX.fromRaw(createTX(true).toRaw());
    const previousRaw = Buffer.from(parsed.toRaw());
    const previousHash = Buffer.from(parsed.hash());
    const previousWitnessHash = Buffer.from(parsed.witnessHash());
    const inputs = parsed.inputs;
    const outputs = parsed.outputs;
    const released = [];

    prototype.dispose = function() {
      released.push(this);
      return dispose.call(this);
    };

    for (const witness of [false, true]) {
      const source = createTX(witness);
      source.version = 3;
      source.locktime = 456;
      const offset = (witness ? 6 : 4) + 1 + source.inputs[0].getSize() + 1;

      for (const amount of [-boundary, boundary]) {
        const raw = Buffer.from(source.toRaw());
        raw.writeBigInt64LE(amount, offset);

        // The native parser accepts signed 64-bit amounts. Bcoin must reject
        // values it cannot represent exactly without disturbing the caller.
        const native = new binding.Transaction(raw);
        dispose.call(native);

        const prefix = Buffer.alloc(81);
        const br = bio.read(Buffer.concat([prefix, raw]), true);
        br.start();
        br.seek(prefix.length);
        br.start();
        const stack = br.stack.slice();
        const count = released.length;

        assert.throws(() => parsed.fromReader(br, true), /Number exceeds 2\^53-1/);
        assert.strictEqual(released.length, count + 1);
        assert.throws(() => released[count].getHandle(), /disposed/i);
        assert.strictEqual(br.offset, prefix.length);
        assert.deepStrictEqual(br.stack, stack);
        assert.strictEqual(br.end(), 0);
        assert.strictEqual(br.end(), prefix.length);
        assert.strictEqual(parsed.version, 2);
        assert.strictEqual(parsed.locktime, 123);
        assert.strictEqual(parsed.inputs, inputs);
        assert.strictEqual(parsed.outputs, outputs);
        assert.bufferEqual(parsed.toRaw(), previousRaw);
        assert.bufferEqual(parsed.hash(), previousHash);
        assert.bufferEqual(parsed.witnessHash(), previousWitnessHash);
        assert.throws(() => parsed.getPosition(), /Position not available/);
      }
    }
  });

  it('should recompute mutable hashes after changing outputs and witnesses', () => {
    const tx = createTX(true, true);
    const first = Buffer.from(tx.hash());
    tx.outputs[0].value++;

    assert(!tx.hash().equals(first));
    assert.bufferEqual(tx.hash(), hash256.digest(tx.toNormal()));

    const txidBefore = Buffer.from(tx.hash());
    const witnessBefore = Buffer.from(tx.witnessHash());
    tx.inputs[0].witness.items.push(Buffer.from([1]));

    assert.bufferEqual(tx.hash(), txidBefore);
    assert(!tx.witnessHash().equals(witnessBefore));
    assert.bufferEqual(tx.witnessHash(), hash256.digest(tx.toRaw()));
  });

  it('should recompute immutable transaction bytes and hashes after refresh', () => {
    const tx = TX.fromRaw(createTX(true).toRaw());
    const oldRaw = Buffer.from(tx.toRaw());
    const oldHash = Buffer.from(tx.hash());
    const oldWitnessHash = Buffer.from(tx.witnessHash());
    tx.outputs[0].value++;

    assert.bufferEqual(tx.toRaw(), oldRaw);
    assert.bufferEqual(tx.hash(), oldHash);
    assert.bufferEqual(tx.witnessHash(), oldWitnessHash);

    tx.refresh();

    assert(!tx.toRaw().equals(oldRaw));
    assert(!tx.hash().equals(oldHash));
    assert(!tx.witnessHash().equals(oldWitnessHash));
    assert.bufferEqual(tx.hash(), hash256.digest(tx.toNormal()));
    assert.bufferEqual(tx.witnessHash(), hash256.digest(tx.toRaw()));
  });

  it('should keep cached bytes separate from mutable transaction buffers', () => {
    const tx = TX.fromRaw(createTX(true).toRaw());
    const raw = Buffer.from(tx.toRaw());
    const hash = Buffer.from(tx.hash());
    const whash = Buffer.from(tx.witnessHash());

    tx.inputs[0].prevout.hash.fill(0x34);
    tx.inputs[0].script.raw[0] = 0x53;
    tx.inputs[0].witness.items[1].fill(0xef);
    tx.outputs[0].script.raw[0] = 0x54;

    assert.bufferEqual(tx.toRaw(), raw);
    assert.bufferEqual(tx.hash(), hash);
    assert.bufferEqual(tx.witnessHash(), whash);

    tx.refresh();

    assert(!tx.toRaw().equals(raw));
    assert(!tx.hash().equals(hash));
    assert(!tx.witnessHash().equals(whash));
    assert.bufferEqual(tx.hash(), hash256.digest(tx.toNormal()));
    assert.bufferEqual(tx.witnessHash(), hash256.digest(tx.toRaw()));
  });

  it('should preserve zero-input builder serialization and hashes', () => {
    for (const outputs of [[], [{value: 1, script: []}]]) {
      const source = new MTX({outputs});
      const raw = source.toRaw();
      const parsed = MTX.fromRaw(raw);

      assert.strictEqual(parsed.inputs.length, 0);
      assert.strictEqual(parsed.outputs.length, outputs.length);
      assert.bufferEqual(parsed.toRaw(), raw);
      assert.bufferEqual(parsed.hash(), hash256.digest(raw));
      assert.bufferEqual(parsed.witnessHash(), hash256.digest(raw));
    }
  });

  it('should normalize an empty witness encoding without consuming trailing bytes', () => {
    const source = createTX();
    const normal = source.toRaw();
    const emptyWitness = Buffer.concat([
      normal.subarray(0, 4),
      Buffer.from([0, 1]),
      normal.subarray(4, -4),
      Buffer.alloc(source.inputs.length),
      normal.subarray(-4)
    ]);
    const tail = Buffer.from('abcd', 'hex');
    const br = bio.read(Buffer.concat([emptyWitness, tail]));
    const parsed = TX.fromReader(br);

    assert.strictEqual(br.offset, emptyWitness.length);
    assert.strictEqual(parsed.hasWitness(), false);
    assert.bufferEqual(parsed.toRaw(), normal);
    assert.bufferEqual(parsed.hash(), hash256.digest(normal));
    assert.bufferEqual(br.readBytes(tail.length), tail);
  });

  it('should reject truncated transaction bytes', () => {
    for (const witness of [false, true]) {
      const raw = createTX(witness).toRaw();
      assert.throws(() => new binding.Transaction(raw.subarray(0, -1)));
      assert.throws(() => TX.fromRaw(raw.subarray(0, -1)));
    }
  });

  it('should preserve native rejection of noncanonical input counts', () => {
    for (const witness of [false, true]) {
      const raw = createTX(witness).toRaw();
      const offset = witness ? 6 : 4;
      const malformed = Buffer.concat([
        raw.subarray(0, offset),
        Buffer.from([0xfd, 1, 0]),
        raw.subarray(offset + 1)
      ]);

      assert.throws(() => new binding.Transaction(malformed));
      assert.throws(() => TX.fromRaw(malformed));
    }
  });

  it('should preserve native rejection of unknown witness flags', () => {
    const raw = Buffer.from(createTX(true).toRaw());
    raw[5] = 3;

    assert.throws(() => new binding.Transaction(raw));
    assert.throws(() => TX.fromRaw(raw));
  });

  it('should release native parsed objects while retaining copied bcoin data', () => {
    const raw = createTX(true).toRaw();
    const released = [];

    prototype.dispose = function() {
      released.push(this);
      return dispose.call(this);
    };

    const parsed = TX.fromRaw(raw);

    assert.strictEqual(released.length, 1);
    assert.throws(() => released[0].getHandle(), /disposed/i);
    assert.bufferEqual(parsed.inputs[0].witness.items[1], Buffer.from('abcd', 'hex'));
    assert.bufferEqual(parsed.outputs[0].script.toRaw(), Buffer.from([0x52]));
    assert.bufferEqual(parsed.toRaw(), raw);
    assert.bufferEqual(parsed.witnessHash(), hash256.digest(raw));
  });

  it('should propagate native hash errors and release the transaction', () => {
    const source = createTX();
    const failure = new Error('Native transaction ID unavailable.');
    let released = 0;

    Object.defineProperty(prototype, 'txid', {
      configurable: true,
      get() {
        throw failure;
      }
    });
    prototype.dispose = function() {
      released++;
      return dispose.call(this);
    };

    assert.throws(() => source.hash(), err => err === failure);
    assert.strictEqual(released, 1);
  });
});
