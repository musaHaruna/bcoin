/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

const assert = require('bsert');
const fs = require('bfile');
const path = require('path');
const Chain = require('../lib/blockchain/chain');
const ChainEntry = require('../lib/blockchain/chainentry');
const {flags} = require('../lib/blockchain/common');
const BlockStore = require('../lib/blockstore/level');
const Miner = require('../lib/mining/miner');
const Block = require('../lib/primitives/block');
const MTX = require('../lib/primitives/mtx');
const Script = require('../lib/script/script');
const common = require('./util/common');

let nonce = 0;

class Harness {
  constructor(memory = true, prefix = common.testdir('kernelchain'), options = {}) {
    this.prefix = prefix;
    this.blocks = new BlockStore({
      network: 'regtest',
      memory,
      location: path.join(prefix, 'blocks')
    });
    this.chain = new Chain({
      network: 'regtest',
      memory,
      prefix,
      blocks: this.blocks,
      checkpoints: false,
      ...options
    });
    this.miner = new Miner({chain: this.chain, preverify: false});
    this.blocksOpened = false;
  }

  async open() {
    await fs.mkdirp(this.prefix);
    await this.blocks.open();
    this.blocksOpened = true;
    await this.chain.open();
    await this.miner.open();
  }

  async close() {
    if (this.miner.opened)
      await this.miner.close();

    if (this.chain.opened)
      await this.chain.close();

    if (this.blocksOpened) {
      await this.blocks.close();
      this.blocksOpened = false;
    }
  }

  async candidate(prev) {
    const block = await this.miner.cpu.mineBlock(prev);
    const coinbase = block.txs[0];

    // Give each fork a different coinbase and use a spendable test script.
    coinbase.inputs[0].script.pushInt(++nonce);
    coinbase.inputs[0].script.compile();
    coinbase.outputs[0].script = Script.fromString('1');

    return finish(block);
  }

  async mine(prev) {
    const block = await this.candidate(prev);
    await this.chain.add(block);
    return block;
  }
}

function finish(block) {
  block.refresh(true);

  for (const output of block.txs[0].outputs) {
    if (output.script.isCommitment())
      output.script.fromCommitment(block.createCommitmentHash());
  }

  block.refresh(true);
  block.merkleRoot = block.createMerkleRoot();
  block.nonce = 0;
  block.refresh();

  while (!block.verifyPOW()) {
    block.nonce++;
    block.refresh();
  }

  return block;
}

function spend(funding, value = 1000, script = '1') {
  const tx = new MTX();
  tx.addTX(funding, 0);
  tx.addOutput({script: Script.fromString(script), value});
  return tx;
}

async function rejected(chain, block) {
  const tip = Buffer.from(chain.tip.hash);
  const height = chain.height;

  await assert.rejects(chain.add(block), err => err.type === 'VerifyError');

  assert.bufferEqual(chain.tip.hash, tip);
  assert.strictEqual(chain.height, height);
  assert.bufferEqual(chain.kernel.getTip().hash, tip);
  assert.strictEqual(await chain.getCoin(block.txs[0].hash(), 0), null);
}

describe('Kernel Chain', function() {
  this.timeout(60000);

  let harness;
  let funding;

  before(async () => {
    harness = new Harness();
    await harness.open();
  });

  after(async () => {
    await harness.close();
    await common.rimraf(harness.prefix);
  });

  it('should connect native-approved blocks without the old consensus checks', async () => {
    const {chain} = harness;
    const verifyInputs = chain.verifyInputs;
    const verifyDuplicates = chain.verifyDuplicates;

    const unexpected = () => {
      throw new Error('The old accepted-block validation path ran.');
    };

    chain.verifyInputs = unexpected;
    chain.verifyDuplicates = unexpected;

    try {
      const block = await harness.mine();
      funding = block.txs[0];

      assert.strictEqual(chain.height, 1);
      assert.bufferEqual(chain.kernel.getTip().hash, chain.tip.hash);
      assert(await chain.getCoin(funding.hash(), 0));
    } finally {
      chain.verifyInputs = verifyInputs;
      chain.verifyDuplicates = verifyDuplicates;
    }
  });

  it('should reject an immature coinbase spend without changing coins', async () => {
    const block = await harness.candidate();
    block.txs.push(spend(funding).toTX());

    await rejected(harness.chain, finish(block));
    assert(await harness.chain.getCoin(funding.hash(), 0));
  });

  it('should reject an excessive coinbase reward', async () => {
    const block = await harness.candidate();
    block.txs[0].outputs[0].value++;

    await rejected(harness.chain, finish(block));
  });

  it('should reject an unparseable transaction without disabling the chain', async () => {
    const tx = new MTX();
    tx.addOutput({script: Script.fromString('1'), value: 1});
    const block = await harness.candidate();
    block.txs.push(tx.toTX());

    await rejected(harness.chain, finish(block));

    // The legacy compatibility reader normalizes this transaction's fields,
    // but the block still retains the original unparseable wire encoding.
    const normal = spend(funding).toTX();
    const witnessBlock = await harness.candidate();
    witnessBlock.txs.push(normal);
    const encoded = finish(witnessBlock).toRaw();
    const raw = normal.toRaw();
    const emptyWitness = Buffer.concat([
      raw.subarray(0, 4),
      Buffer.from([0, 1]),
      raw.subarray(4, -4),
      Buffer.alloc(normal.inputs.length),
      raw.subarray(-4)
    ]);
    const parsed = Block.fromRaw(Buffer.concat([
      encoded.subarray(0, encoded.length - raw.length),
      emptyWitness
    ]));

    await rejected(harness.chain, parsed);
    await harness.mine();
    assert.bufferEqual(harness.chain.kernel.getTip().hash,
      harness.chain.tip.hash);
  });

  it('should enforce absolute and relative transaction locks', async () => {
    const {chain} = harness;

    while (chain.height < 100)
      await harness.mine();

    const absolute = spend(funding);
    absolute.locktime = chain.height + 2;
    absolute.inputs[0].sequence = 0xfffffffe;

    const relative = spend(funding);
    relative.version = 2;
    relative.inputs[0].sequence = chain.height + 2;

    for (const tx of [absolute, relative]) {
      const block = await harness.candidate();
      block.txs.push(tx.toTX());
      await rejected(chain, finish(block));
    }

    assert(await chain.getCoin(funding.hash(), 0));
  });

  it('should reject a script failure within a block', async () => {
    const parent = spend(funding, 2000, '0').toTX();
    const child = spend(parent).toTX();
    const block = await harness.candidate();
    block.txs.push(parent, child);

    await rejected(harness.chain, finish(block));
    assert(await harness.chain.getCoin(funding.hash(), 0));
    assert.strictEqual(await harness.chain.getCoin(parent.hash(), 0), null);
  });

  it('should connect a valid spend and reject a later double spend', async () => {
    const {chain} = harness;
    const tx = spend(funding).toTX();
    const block = await harness.candidate();
    block.txs.push(tx);
    await chain.add(finish(block));

    assert.strictEqual(await chain.getCoin(funding.hash(), 0), null);
    assert(await chain.getCoin(tx.hash(), 0));

    const doubleSpend = await harness.candidate();
    doubleSpend.txs.push(spend(funding, 999).toTX());
    await rejected(chain, finish(doubleSpend));
    assert(await chain.getCoin(tx.hash(), 0));
  });

  it('should follow the native winning fork and undo the previous coins', async () => {
    const {chain} = harness;
    const fork = chain.tip;
    const left = await harness.mine(fork);
    const leftTip = chain.tip;
    const right = await harness.mine(fork);
    const rightEntry = await chain.getEntry(right.hash());

    assert.bufferEqual(chain.tip.hash, left.hash());
    assert.strictEqual(await chain.getCoin(right.txs[0].hash(), 0), null);

    const events = [];
    const disconnected = entry => events.push(['disconnect', entry.hash]);
    const connected = entry => events.push(['connect', entry.hash]);
    chain.on('disconnect', disconnected);
    chain.on('connect', connected);

    let winner;
    try {
      winner = await harness.mine(rightEntry);
    } finally {
      chain.removeListener('disconnect', disconnected);
      chain.removeListener('connect', connected);
    }

    assert.bufferEqual(chain.tip.hash, winner.hash());
    assert.bufferEqual(chain.kernel.getTip().hash, winner.hash());
    assert(!await chain.isMainChain(leftTip));
    assert.strictEqual(await chain.getCoin(left.txs[0].hash(), 0), null);
    assert(await chain.getCoin(right.txs[0].hash(), 0));
    assert(await chain.getCoin(winner.txs[0].hash(), 0));
    assert.deepStrictEqual(events.map(([name]) => name), [
      'disconnect', 'connect', 'connect'
    ]);
    assert.bufferEqual(events[0][1], left.hash());
    assert.bufferEqual(events[1][1], right.hash());
    assert.bufferEqual(events[2][1], winner.hash());
  });

  it('should reject unsupported manual chain rewinds without changing either tip', async () => {
    const {chain} = harness;
    const tip = Buffer.from(chain.tip.hash);

    for (const operation of [
      () => chain.reset(0),
      () => chain.replay(0),
      () => chain.invalidate(tip)
    ]) {
      await assert.rejects(operation(), /kernel|unsupported|not support/i);
      assert.bufferEqual(chain.tip.hash, tip);
      assert.bufferEqual(chain.kernel.getTip().hash, tip);
    }
  });

  it('should reject unsupported consensus and pruning options explicitly', async () => {
    for (const name of ['prune', 'bip91', 'bip148']) {
      const prefix = common.testdir('kernelchain');
      let isolated;

      try {
        await assert.rejects(async () => {
          isolated = new Harness(true, prefix, {[name]: true});
          await isolated.open();
        }, /kernel|not support/i);
      } finally {
        if (isolated)
          await isolated.close();

        await common.rimraf(prefix);
      }
    }
  });

  it('should prevent the old connection methods from bypassing the native owner', async () => {
    const isolated = new Harness();

    try {
      await isolated.open();
      const {chain} = isolated;
      const genesis = chain.tip;
      const active = await isolated.mine();
      const alternate = await isolated.mine(genesis);
      const alternateEntry = await chain.getEntry(alternate.hash());
      const next = await isolated.candidate();
      const entry = ChainEntry.fromBlock(next, chain.tip);

      await assert.rejects(
        chain.setBestChain(entry, next, chain.tip, flags.DEFAULT_FLAGS),
        /kernel|SPV|not support/i);
      await assert.rejects(chain.reconnect(alternateEntry),
        /kernel|SPV|not support/i);
      await assert.rejects(chain.disconnect(alternateEntry),
        /kernel|tip|active/i);

      assert.bufferEqual(chain.tip.hash, active.hash());
      assert.bufferEqual(chain.kernel.getTip().hash, active.hash());
      assert.strictEqual(await chain.getCoin(alternate.txs[0].hash(), 0), null);
      assert.strictEqual(await chain.getCoin(next.txs[0].hash(), 0), null);
    } finally {
      await isolated.close();
      await common.rimraf(isolated.prefix);
    }
  });

  it('should stop accepting blocks after an unexpected native processing error', async () => {
    const isolated = new Harness();

    try {
      await isolated.open();
      await isolated.mine();
      const {chain} = isolated;
      const block = await isolated.candidate();
      const tip = Buffer.from(chain.tip.hash);
      const process = chain.kernel.process;
      const failure = new Error('Native failure after advancing the chain.');

      chain.kernel.process = function(candidate) {
        process.call(this, candidate);
        throw failure;
      };

      try {
        await assert.rejects(chain.add(block), err => err === failure);
      } finally {
        chain.kernel.process = process;
      }

      assert.bufferEqual(chain.tip.hash, tip);
      assert.bufferEqual(chain.kernel.getTip().hash, block.hash());
      await assert.rejects(chain.add(block), /restart|recover|failed|kernel/i);
    } finally {
      await isolated.close();
      await common.rimraf(isolated.prefix);
    }
  });

  it('should reject an invalid stored ancestor without disabling the chain', async () => {
    const isolated = new Harness();

    try {
      await isolated.open();
      await isolated.mine();
      const {chain} = isolated;
      const fork = chain.tip;
      await isolated.mine();
      const invalid = await isolated.candidate(fork);

      // Simulate an invalid alternate body retained by an earlier backend.
      // Main-chain coins are untouched by this direct alternate-block save.
      invalid.txs[0].outputs[0].value = 21000000 * 1e8 + 1;
      finish(invalid);
      const ancestor = ChainEntry.fromBlock(invalid, fork);
      await chain.db.save(ancestor, invalid);
      assert.strictEqual(chain.kernel.getEntry(ancestor.hash), null);

      const child = await isolated.candidate(ancestor);
      await rejected(chain, child);
      await isolated.mine();

      assert.strictEqual(chain.height, 3);
      assert.bufferEqual(chain.kernel.getTip().hash, chain.tip.hash);
    } finally {
      await isolated.close();
      await common.rimraf(isolated.prefix);
    }
  });

  it('should reject a winning fork with a contextually invalid ancestor', async () => {
    const isolated = new Harness();

    try {
      await isolated.open();
      await isolated.mine();
      const {chain} = isolated;
      const fork = chain.tip;
      await isolated.mine();
      const invalid = await isolated.candidate(fork);

      // An excessive subsidy passes context-free checks. Its side branch
      // only gets connected and rejected when a descendant would win.
      invalid.txs[0].outputs[0].value++;
      finish(invalid);
      await chain.add(invalid);
      const ancestor = await chain.getEntry(invalid.hash());
      const child = await isolated.candidate(ancestor);

      await rejected(chain, child);
      await rejected(chain, await isolated.candidate(ancestor));
      assert.strictEqual(await chain.getCoin(invalid.txs[0].hash(), 0), null);
      await isolated.mine();
      assert.bufferEqual(chain.kernel.getTip().hash, chain.tip.hash);
    } finally {
      await isolated.close();
      await common.rimraf(isolated.prefix);
    }
  });

  it('should reopen both databases after a native reorganization', async () => {
    let disk = new Harness(false);
    const prefix = disk.prefix;

    try {
      await disk.open();
      await disk.mine();
      const fork = disk.chain.tip;
      const left = await disk.mine();
      const right = await disk.mine(fork);
      const rightEntry = await disk.chain.getEntry(right.hash());
      const winner = await disk.mine(rightEntry);
      await disk.close();

      disk = new Harness(false, prefix);
      await disk.open();

      assert.strictEqual(disk.chain.height, 3);
      assert.bufferEqual(disk.chain.tip.hash, winner.hash());
      assert.bufferEqual(disk.chain.kernel.getTip().hash, winner.hash());
      assert.strictEqual(await disk.chain.getCoin(left.txs[0].hash(), 0), null);
      assert(await disk.chain.getCoin(right.txs[0].hash(), 0));
      assert(await disk.chain.getCoin(winner.txs[0].hash(), 0));
      await disk.mine();
      assert.strictEqual(disk.chain.height, 4);
    } finally {
      await disk.close();
      await common.rimraf(prefix);
    }
  });

  it('should rebuild missing native state from the application block history', async () => {
    let disk = new Harness(false);
    const prefix = disk.prefix;

    try {
      await disk.open();
      const first = await disk.mine();
      const fork = disk.chain.tip;
      const second = await disk.mine();
      const alternate = await disk.mine(fork);
      const location = disk.chain.kernel.location;

      assert(location.startsWith(prefix + path.sep));
      await disk.close();
      await fs.rimraf(location);

      disk = new Harness(false, prefix);
      await disk.open();

      assert.strictEqual(disk.chain.height, 2);
      assert.bufferEqual(disk.chain.tip.hash, second.hash());
      assert.bufferEqual(disk.chain.kernel.getTip().hash, second.hash());
      assert(await disk.chain.getCoin(first.txs[0].hash(), 0));
      assert(await disk.chain.getCoin(second.txs[0].hash(), 0));
      const alternateEntry = await disk.chain.getEntry(alternate.hash());
      const winner = await disk.mine(alternateEntry);
      assert.strictEqual(disk.chain.height, 3);
      assert.bufferEqual(disk.chain.tip.hash, winner.hash());
      assert.strictEqual(await disk.chain.getCoin(second.txs[0].hash(), 0), null);
      assert(await disk.chain.getCoin(alternate.txs[0].hash(), 0));
    } finally {
      await disk.close();
      await common.rimraf(prefix);
    }
  });

  it('should recover the application mirror after a database write failure', async () => {
    let disk = new Harness(false);
    const prefix = disk.prefix;

    try {
      await disk.open();
      await disk.mine();
      const block = await disk.candidate();
      const previous = Buffer.from(disk.chain.tip.hash);
      const failure = new Error('Simulated application database failure.');
      const save = disk.chain.db.save;

      disk.chain.db.save = async () => {
        throw failure;
      };

      try {
        await assert.rejects(disk.chain.add(block), err => err === failure);
      } finally {
        disk.chain.db.save = save;
      }

      assert.bufferEqual(disk.chain.tip.hash, previous);
      assert.bufferEqual(disk.chain.kernel.getTip().hash, block.hash());
      await assert.rejects(disk.chain.add(block), /restart|recover|failed|kernel/i);
      await disk.close();

      disk = new Harness(false, prefix);
      const tips = [];
      disk.chain.on('tip', entry => tips.push(entry.hash));
      await disk.open();

      assert.strictEqual(disk.chain.height, 2);
      assert.bufferEqual(disk.chain.tip.hash, block.hash());
      assert.bufferEqual(disk.chain.kernel.getTip().hash, block.hash());
      assert.strictEqual(tips.length, 1);
      assert.bufferEqual(tips[0], block.hash());
      assert(await disk.chain.getCoin(block.txs[0].hash(), 0));
      await disk.mine();
      assert.strictEqual(disk.chain.height, 3);
    } finally {
      await disk.close();
      await common.rimraf(prefix);
    }
  });
});

describe('Kernel SPV Headers', function() {
  this.timeout(60000);

  async function addHeader(harness, prev) {
    const header = (await harness.candidate(prev)).toHeaders();
    await harness.chain.add(header, flags.VERIFY_POW);
    return header;
  }

  it('should validate header context natively without creating block state', async () => {
    const isolated = new Harness(true, common.testdir('kernelchain'), {spv: true});

    try {
      await isolated.open();
      const {chain} = isolated;
      const first = await addHeader(isolated);

      assert.strictEqual(chain.height, 1);
      assert.strictEqual(chain.kernel.getEntry(first.hash()).height, 1);
      assert.strictEqual(chain.kernel.getTip().height, 0);
      assert.strictEqual(await chain.getBlock(first.hash()), null);

      // The previous SPV path did not enforce median-time-past. Native
      // header validation must reject this independently of block bodies.
      const invalid = await isolated.candidate();
      invalid.time = 0;
      const header = finish(invalid).toHeaders();

      await assert.rejects(chain.add(header, flags.VERIFY_POW),
        err => err.type === 'VerifyError');
      assert.bufferEqual(chain.tip.hash, first.hash());
      await addHeader(isolated);
      assert.strictEqual(chain.height, 2);
      assert.strictEqual(chain.kernel.getTip().height, 0);
    } finally {
      await isolated.close();
      await common.rimraf(isolated.prefix);
    }
  });

  it('should restore stored header forks after rebuilding native state', async () => {
    let disk = new Harness(false, common.testdir('kernelchain'), {spv: true});
    const prefix = disk.prefix;

    try {
      await disk.open();
      const first = await addHeader(disk);
      const fork = disk.chain.tip;
      const second = await addHeader(disk);
      const alternate = await addHeader(disk, fork);
      const location = disk.chain.kernel.location;

      assert(location.startsWith(prefix + path.sep));
      await disk.close();
      await fs.rimraf(location);

      disk = new Harness(false, prefix, {spv: true});
      await disk.open();

      assert.strictEqual(disk.chain.height, 2);
      assert.bufferEqual(disk.chain.tip.hash, second.hash());
      assert.strictEqual(disk.chain.kernel.getEntry(alternate.hash()), null);
      const ancestor = await disk.chain.getEntry(alternate.hash());
      const winner = (await disk.candidate(ancestor)).toHeaders();
      let reorganized = false;
      disk.chain.once('reorganize', () => {
        reorganized = true;
      });

      await disk.chain.add(winner, flags.VERIFY_POW);

      assert(reorganized);
      assert.strictEqual(disk.chain.kernel.getEntry(alternate.hash()).height, 2);
      assert.strictEqual(disk.chain.kernel.getEntry(winner.hash()).height, 3);

      // SPV intentionally returns to the fork so peers can resend the
      // winning branch's filtered blocks before application notifications.
      assert.bufferEqual(disk.chain.tip.hash, first.hash());
      await disk.chain.add(alternate, flags.VERIFY_POW);
      await disk.chain.add(winner, flags.VERIFY_POW);
      assert.strictEqual(disk.chain.height, 3);
      assert.bufferEqual(disk.chain.tip.hash, winner.hash());
      assert.strictEqual(disk.chain.kernel.getTip().height, 0);
      assert.strictEqual(await disk.chain.getBlock(winner.hash()), null);
      await disk.close();

      disk = new Harness(false, prefix, {spv: true});
      await disk.open();
      assert.strictEqual(disk.chain.height, 3);
      assert.bufferEqual(disk.chain.tip.hash, winner.hash());
      assert.strictEqual(disk.chain.kernel.getEntry(winner.hash()).height, 3);
    } finally {
      await disk.close();
      await common.rimraf(prefix);
    }
  });
});
