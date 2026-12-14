/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

const assert = require('bsert');
const Chain = require('../lib/blockchain/chain');
const {thresholdStates} = require('../lib/blockchain/common');
const Network = require('../lib/protocol/network');
const consensus = require('../lib/protocol/consensus');
const Script = require('../lib/script/script');
const BlockTemplate = require('../lib/mining/template');
const Miner = require('../lib/mining/miner');
const BlockStore = require('../lib/blockstore/level');

function createChain(network = 'regtest') {
  const blocks = new BlockStore({network, memory: true});
  return new Chain({network, blocks, memory: true});
}

describe('Kernel Network Consensus', function() {
  for (const name of ['main', 'testnet', 'regtest']) {
    for (const deployment of ['csv', 'segwit']) {
      it(`should use the fixed ${name} ${deployment} activation`, async () => {
        const chain = createChain(name);
        const activation = chain.network.block[`${deployment}height`];
        const rule = chain.network.deployments[deployment];

        // Fixed activations must not need BIP9 vote histories or a database.
        chain.getAncestor = () => {
          throw new Error('Unexpected versionbits ancestor lookup.');
        };

        if (activation > 0) {
          const before = await chain.getState({height: activation - 2}, rule);
          assert.strictEqual(before, thresholdStates.DEFINED);
        }

        const active = await chain.getState({height: activation - 1}, rule);
        assert.strictEqual(active, thresholdStates.ACTIVE);
      });
    }
  }

  it('should enable current regtest rules for the first mined block', async () => {
    const chain = createChain();
    const state = await chain.getDeployments(1296688603, {height: 0});

    assert(state.hasBIP34());
    assert(state.hasBIP66());
    assert(state.hasCLTV());
    assert(state.hasCSV());
    assert(state.hasMTP());
    assert(state.hasWitness());
    assert(state.flags & Script.flags.VERIFY_P2SH);
    assert(state.flags & Script.flags.VERIFY_TAPROOT);
    assert(state.flags & Script.flags.VERIFY_NULLDUMMY);
  });

  it('should expose the rules for the next block at activation boundaries', async () => {
    for (const spv of [false, true]) {
      const chain = createChain();
      chain.options.spv = spv;
      chain.tip = {height: 0};

      const state = await chain.getDeploymentState();
      assert(state.hasCSV());
      assert(state.hasWitness());
      assert(state.flags & Script.flags.VERIFY_TAPROOT);
    }

    for (const name of ['main', 'testnet']) {
      const chain = createChain(name);

      for (const [rule, check] of [['csv', 'hasCSV'], ['segwit', 'hasWitness']]) {
        const height = chain.network.block[`${rule}height`];
        chain.tip = {height: height - 2};
        assert.strictEqual((await chain.getDeploymentState())[check](), false);
        chain.tip = {height: height - 1};
        assert.strictEqual((await chain.getDeploymentState())[check](), true);
      }
    }
  });

  it('should preflight checkpoint-era proposals without skipping rewards', async () => {
    const chain = createChain();
    const miner = new Miner({chain, preverify: false});
    const checkpoint = chain.network.lastCheckpoint;

    await chain.blocks.open();

    try {
      await chain.open();
      await miner.open();

      assert.strictEqual(chain.height, 0);
      assert(chain.state.hasCSV());
      assert(chain.state.hasWitness());
      chain.network.lastCheckpoint = 1;

      for (const witness of [true, false]) {
        const attempt = await miner.createBlock();
        const block = attempt.toBlock();

        if (!witness) {
          block.txs[0].inputs[0].witness.items = [];
          block.txs[0].outputs = block.txs[0].outputs.filter(
            output => !output.script.isCommitment());
        }

        block.txs[0].outputs[0].value++;
        block.refresh(true);
        block.merkleRoot = block.createMerkleRoot();

        await assert.rejects(chain.verifyBlock(block), {
          type: 'VerifyError',
          reason: 'bad-cb-amount'
        });
        assert.strictEqual(chain.height, 0);
        assert.bufferEqual(chain.tip.hash, chain.network.genesis.hash);
      }
    } finally {
      chain.network.lastCheckpoint = checkpoint;

      if (miner.opened)
        await miner.close();

      if (chain.opened)
        await chain.close();

      await chain.blocks.close();
    }
  });

  it('should build a height-one coinbase with its witness commitment', async () => {
    const chain = createChain();
    const network = chain.network;
    const time = network.genesis.time + 1;
    const state = await chain.getDeployments(time, {height: 0});
    const attempt = new BlockTemplate({
      prevBlock: network.genesis.hash,
      height: 1,
      version: 4,
      time,
      bits: network.pow.bits,
      flags: state.flags,
      witness: state.hasWitness(),
      interval: network.halvingInterval
    });

    attempt.refresh();
    const block = attempt.toBlock();
    assert.strictEqual(block.getCoinbaseHeight(), 1);
    assert.bufferEqual(block.getWitnessNonce(), consensus.ZERO_HASH);
    assert.bufferEqual(block.getCommitmentHash(), block.createCommitmentHash());
    assert.deepStrictEqual(block.checkBody(), [true, 'valid', 0]);
  });

  it('should preserve independent BIP9 transition coverage with testdummy', async () => {
    const chain = createChain();
    const deployment = chain.network.deployments.testdummy;
    const window = chain.network.minerWindow;
    const entries = [];

    for (let height = 0; height < window * 3; height++) {
      const hash = Buffer.alloc(32);
      hash.writeUInt32LE(height, 0);
      entries.push({
        height,
        hash,
        time: 1296688602 + height,
        hasBit: bit => bit === deployment.bit
      });
    }

    chain.getAncestor = async (entry, height) => entries[height] || null;
    chain.getPrevious = async entry => entries[entry.height - 1] || null;
    chain.getMedianTime = async entry => entry.time;

    for (const [height, state] of [
      [window - 2, thresholdStates.DEFINED],
      [window - 1, thresholdStates.STARTED],
      [window * 2 - 1, thresholdStates.LOCKED_IN],
      [window * 3 - 1, thresholdStates.ACTIVE]
    ]) {
      assert.strictEqual(await chain.getState(entries[height], deployment), state);
    }
  });

  it('should keep regtest difficulty constant with its kernel parameters', () => {
    const network = Network.get('regtest');
    assert.strictEqual(network.pow.targetTimespan, 24 * 60 * 60);
    assert.strictEqual(network.pow.retargetInterval, 144);
    assert.strictEqual(network.pow.noRetargeting, true);
  });
});
