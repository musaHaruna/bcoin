/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

const assert = require('bsert');
const bio = require('bufio');
const Block = require('../lib/primitives/block');
const Headers = require('../lib/primitives/headers');
const TX = require('../lib/primitives/tx');
const Script = require('../lib/script/script');
const consensus = require('../lib/protocol/consensus');
const kernel = require('../lib/primitives/kernel-block');
const common = require('./util/common');

function createTX(coinbase = false) {
  const tx = new TX({
    inputs: [{
      prevout: {
        hash: Buffer.alloc(32, coinbase ? 0 : 1),
        index: coinbase ? 0xffffffff : 0
      },
      script: []
    }],
    outputs: [{value: 1, script: []}]
  });

  if (coinbase)
    tx.inputs[0].script = Script.fromRaw(Buffer.from('6161', 'hex'));

  return tx;
}

function updateRoot(block) {
  block.refresh(true);
  block.merkleRoot = block.createMerkleRoot();
  return block;
}

function createBlock() {
  const block = new Block();
  block.txs = [createTX(true), createTX()];
  return updateRoot(block);
}

describe('Kernel Block', function() {
  let binding;
  let nativeCheck;
  let fromBytes;
  let diagnose;

  before(() => {
    binding = require('js-bitcoinkernel');
  });

  beforeEach(() => {
    nativeCheck = binding.Block.prototype.check;
    fromBytes = binding.Block.fromBytes;
    diagnose = kernel.diagnose;
  });

  afterEach(() => {
    binding.Block.prototype.check = nativeCheck;
    binding.Block.fromBytes = fromBytes;
    kernel.diagnose = diagnose;
  });

  it('should validate the body without requiring mined proof of work', () => {
    const block = createBlock();
    let checks = 0;

    binding.Block.prototype.check = function(params, flags) {
      checks++;
      assert.strictEqual(flags, binding.BlockCheckFlags.MERKLE);
      return nativeCheck.call(this, params, flags);
    };

    assert(!block.verifyPOW());
    assert.deepStrictEqual(block.checkBody(), [true, 'valid', 0]);
    assert.strictEqual(checks, 1);
  });

  it('should verify historical legacy and witness blocks', () => {
    for (const name of ['block300025', 'block482683']) {
      const [block] = common.readBlock(name).getBlock();
      assert.deepStrictEqual(block.checkBody(), [true, 'valid', 0]);
      assert(block.verify());
    }
  });

  const invalid = [
    ['missing coinbase', 'bad-cb-missing', (block) => {
      block.txs.shift();
    }],
    ['multiple coinbases', 'bad-cb-multiple', (block) => {
      block.txs.push(createTX(true));
    }],
    ['negative output', 'bad-txns-vout-negative', (block) => {
      block.txs[1].outputs[0].value = -1;
    }],
    ['duplicate inputs', 'bad-txns-inputs-duplicate', (block) => {
      const tx = block.txs[1];
      tx.inputs.push(tx.inputs[0].clone());
    }],
    ['empty inputs', 'bad-txns-vin-empty', (block) => {
      block.txs[1].inputs.length = 0;
    }],
    ['empty outputs', 'bad-txns-vout-empty', (block) => {
      block.txs[1].outputs.length = 0;
    }],
    ['short coinbase script', 'bad-cb-length', (block) => {
      block.txs[0].inputs[0].script = Script.fromRaw(Buffer.alloc(1));
    }],
    ['excessive legacy sigops', 'bad-blk-sigops', (block) => {
      block.txs[1].outputs[0].script =
        Script.fromRaw(Buffer.alloc(20001, 0xac));
    }]
  ];

  for (const [title, reason, mutate] of invalid) {
    it(`should preserve the rejection for ${title}`, () => {
      const block = createBlock();
      mutate(block);
      updateRoot(block);
      assert.deepStrictEqual(block.checkBody(), [false, reason, 100]);
    });
  }

  it('should reject a wrong merkle root', () => {
    const block = createBlock();
    block.merkleRoot = consensus.ZERO_HASH;
    assert.deepStrictEqual(block.checkBody(),
      [false, 'bad-txnmrklroot', 100]);
  });

  it('should preserve bcoin rejection ordering for multiple failures', () => {
    const block = createBlock();
    block.txs.shift();
    block.merkleRoot = consensus.ZERO_HASH;
    assert.deepStrictEqual(block.checkBody(), [false, 'bad-cb-missing', 100]);
  });

  it('should reject duplicate transactions that mutate the merkle tree', () => {
    const block = createBlock();
    const tx = createTX();
    tx.locktime = 1;
    block.txs.push(tx);
    updateRoot(block);
    block.txs.push(tx);
    assert.deepStrictEqual(block.checkBody(),
      [false, 'bad-txns-duplicate', 100]);
  });

  it('should guard empty and oversized bodies before native parsing', () => {
    binding.Block.fromBytes = () => {
      throw new Error('Unexpected native parsing.');
    };

    assert.deepStrictEqual(new Block().checkBody(),
      [false, 'bad-blk-length', 100]);

    const block = createBlock();
    block.txs[1].getNormalSizes = () => ({size: consensus.MAX_BLOCK_SIZE});
    assert.deepStrictEqual(block.checkBody(),
      [false, 'bad-blk-length', 100]);
  });

  it('should exclude witness bytes from context-free body checks', () => {
    const block = createBlock();
    block.txs[1].inputs[0].witness.items = [Buffer.alloc(1000001)];
    assert.deepStrictEqual(block.checkBody(), [true, 'valid', 0]);
  });

  it('should check current fields despite previously cached bytes', () => {
    const block = createBlock();
    block.toRaw();
    block.txs[1].outputs[0].value = -1;
    assert.strictEqual(block.checkBody()[0], false);
  });

  it('should never override an unrecognized native rejection', () => {
    binding.Block.prototype.check = function(params, flags) {
      const state = nativeCheck.call(this, params, flags);
      Object.defineProperty(state, 'validationMode', {
        value: binding.ValidationMode.INVALID
      });
      return state;
    };

    assert.deepStrictEqual(createBlock().checkBody(),
      [false, 'bad-blk-consensus', 100]);
  });

  it('should propagate native operational errors', () => {
    binding.Block.prototype.check = () => {
      throw new Error('Native block check failed.');
    };

    assert.throws(() => createBlock().checkBody(),
      /Native block check failed/);
  });

  it('should propagate internal validation failures', () => {
    binding.Block.prototype.check = function(params, flags) {
      const state = nativeCheck.call(this, params, flags);
      Object.defineProperty(state, 'validationMode', {
        value: binding.ValidationMode.INTERNAL_ERROR
      });
      return state;
    };

    assert.throws(() => createBlock().checkBody(),
      /Kernel block validation failed/);
  });

  it('should dispose native blocks, parameters and states', () => {
    const handles = [];

    binding.Block.prototype.check = function(params, flags) {
      const state = nativeCheck.call(this, params, flags);
      handles.push(this, params, state);
      return state;
    };

    assert(createBlock().verifyBody());

    for (const handle of handles)
      assert.throws(() => handle.getHandle());
  });

  it('should dispose the block and parameters if state cleanup throws', () => {
    const handles = [];

    binding.Block.prototype.check = function(params, flags) {
      const state = nativeCheck.call(this, params, flags);
      const dispose = state.dispose;
      handles.push(this, params, state);
      state.dispose = function() {
        dispose.call(this);
        throw new Error('State cleanup failed.');
      };
      return state;
    };

    assert.throws(() => createBlock().checkBody(), /State cleanup failed/);

    for (const handle of handles)
      assert.throws(() => handle.getHandle());
  });

  it('should dispose headers and separately owned hashes', () => {
    const headerDispose = binding.BlockHeader.prototype.dispose;
    const hashDispose = binding.BlockHash.prototype.dispose;
    const handles = [];

    binding.BlockHeader.prototype.dispose = function() {
      handles.push(this);
      return headerDispose.call(this);
    };
    binding.BlockHash.prototype.dispose = function() {
      handles.push(this);
      return hashDispose.call(this);
    };

    try {
      const block = createBlock();
      const hash = block.hash();
      assert.strictEqual(hash.length, 32);
      assert.strictEqual(handles.length, 2);

      for (const handle of handles)
        assert.throws(() => handle.getHandle());

      assert.strictEqual(block.hash(), hash);
      assert.strictEqual(handles.length, 2);
    } finally {
      binding.BlockHeader.prototype.dispose = headerDispose;
      binding.BlockHash.prototype.dispose = hashDispose;
    }
  });

  it('should decode one unsigned header and retain following bytes', () => {
    const block = createBlock();
    block.version = 0xffffffff;
    block.time = 0xffffffff;
    block.bits = 0x207fffff;
    block.nonce = 0xffffffff;
    const raw = block.toHead();
    const br = bio.read(Buffer.concat([Buffer.alloc(7), raw, Buffer.alloc(3)]));
    br.seek(7);
    const header = new Headers().readHead(br);

    assert.bufferEqual(header.toHead(), raw);
    assert.strictEqual(header.version, 0xffffffff);
    assert.strictEqual(header.time, 0xffffffff);
    assert.strictEqual(br.offset, 87);
    assert.strictEqual(br.left(), 3);
    assert.bufferEqual(header.hash(), block.hash());
  });

  it('should reject a truncated header without advancing the reader', () => {
    const br = bio.read(Buffer.alloc(79));
    assert.throws(() => new Headers().readHead(br));
    assert.strictEqual(br.offset, 0);
  });
});
