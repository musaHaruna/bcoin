/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

const assert = require('bsert');
const fs = require('bfile');
const binding = require('js-bitcoinkernel');
const KernelChainstate = require('../lib/blockchain/kernel');
const Block = require('../lib/primitives/block');
const TX = require('../lib/primitives/tx');
const Script = require('../lib/script/script');
const Network = require('../lib/protocol/network');
const consensus = require('../lib/protocol/consensus');

const network = Network.get('regtest');

function mine(prev, height, tag = 0, reward = 50 * 1e8) {
  const block = new Block({
    version: 4,
    prevBlock: prev.hash(),
    merkleRoot: Buffer.alloc(32),
    time: prev.time + 1,
    bits: 0x207fffff,
    nonce: 0,
    txs: [new TX({
      inputs: [{
        prevout: {hash: Buffer.alloc(32), index: 0xffffffff},
        script: Script.fromString(`${height} ${tag}`)
      }],
      outputs: [{value: reward, script: Script.fromString('1')}]
    })]
  });

  block.merkleRoot = block.createMerkleRoot();

  while (!consensus.verifyPOW(block.hash(), block.bits)) {
    block.nonce++;
    block.refresh();
  }

  return block;
}

describe('Kernel Chainstate', function() {
  let kernel;

  beforeEach(async () => {
    kernel = new KernelChainstate({network, memory: true});
    await kernel.open();
  });

  afterEach(async () => {
    await kernel.close();
  });

  it('should initialize genesis and remove temporary block files on close', async () => {
    const location = kernel.location;
    assert.strictEqual(kernel.getTip().height, 0);
    assert.bufferEqual(kernel.getHash(0), network.genesis.hash);
    assert.bufferEqual(kernel.getBlock(kernel.getHash(0)),
      Buffer.from(network.genesisBlock, 'hex'));
    assert.strictEqual(kernel.getHash(1), null);
    assert.strictEqual(kernel.getEntry(Buffer.alloc(32)), null);
    assert(await fs.exists(location));

    await kernel.close();
    assert.strictEqual(await fs.exists(location), false);
    assert.throws(() => kernel.getTip(), /not open/);
  });

  it('should validate and connect a block under kernel regtest rules', () => {
    const genesis = Block.fromRaw(kernel.getBlock(kernel.getHash(0)));
    const block = mine(genesis, 1);
    const result = kernel.process(block);

    assert.strictEqual(result.isNew, true);
    assert.strictEqual(result.mode, binding.ValidationMode.VALID);
    assert.strictEqual(kernel.getTip().height, 1);
    assert.bufferEqual(kernel.getHash(1), block.hash());
    assert.bufferEqual(kernel.getBlock(block.hash()), block.toRaw());

    const duplicate = kernel.process(block);
    assert.strictEqual(duplicate.isNew, false);
    assert.strictEqual(duplicate.mode, null);
  });

  it('should validate headers without pretending their transactions are valid', () => {
    const genesis = Block.fromRaw(kernel.getBlock(kernel.getHash(0)));
    const block = mine(genesis, 1);
    const result = kernel.processHeader(block);

    assert.strictEqual(result.mode, binding.ValidationMode.VALID);
    assert.strictEqual(kernel.getEntry(block.hash()).height, 1);
    assert.strictEqual(kernel.getTip().height, 0);
    assert.throws(() => kernel.processHeader(Buffer.alloc(79)), /80 bytes/);
  });

  it('should refuse further operations after a native callback fails', () => {
    const genesis = Block.fromRaw(kernel.getBlock(kernel.getHash(0)));
    const block = mine(genesis, 1);
    const failure = new Error('Callback failed.');
    const processBlock = kernel.manager.processBlock.bind(kernel.manager);
    kernel.manager.processBlock = native => {
      kernel.capture(() => { throw failure; });
      return processBlock(native);
    };

    assert.throws(() => kernel.process(block), err => err === failure);
    assert.throws(() => kernel.getTip(), err => err === failure);
    assert.throws(() => kernel.process(block), err => err === failure);
  });

  it('should propagate API failures without reporting consensus rejection', () => {
    const genesis = Block.fromRaw(kernel.getBlock(kernel.getHash(0)));
    const block = mine(genesis, 1);
    const failure = new Error('Native operation failed.');
    const processBlock = kernel.manager.processBlock;
    kernel.manager.processBlock = () => {
      throw failure;
    };

    try {
      assert.throws(() => kernel.process(block), err => err === failure);
      assert.strictEqual(kernel.getTip().height, 0);
    } finally {
      kernel.manager.processBlock = processBlock;
    }
  });

  it('should reject internal or unknown validation modes', () => {
    const genesis = Block.fromRaw(kernel.getBlock(kernel.getHash(0)));
    const block = mine(genesis, 1);
    const processBlock = kernel.manager.processBlock;
    const processHeader = kernel.manager.processBlockHeader;

    try {
      for (const mode of [binding.ValidationMode.INTERNAL_ERROR, 255]) {
        kernel.manager.processBlock = () => {
          kernel.checked.push({hash: block.hash(), mode, result: 0});
          return true;
        };
        kernel.manager.processBlockHeader = () => ({
          validationMode: mode,
          blockValidationResult: 0,
          dispose() {}
        });

        assert.throws(() => kernel.process(block), /internal error/);
        assert.throws(() => kernel.processHeader(block), /encountered an error/);
      }
    } finally {
      kernel.manager.processBlock = processBlock;
      kernel.manager.processBlockHeader = processHeader;
    }
  });

  it('should reject networks absent from the unchanged kernel API', async () => {
    const unsupported = new KernelChainstate({network: 'simnet', memory: true});
    await assert.rejects(unsupported.open(), /does not support network: simnet/);
    assert.strictEqual(unsupported.temporary, null);
  });

  it('should report shutdown flush errors after releasing native resources', async () => {
    const failure = new Error('Flush failed while closing.');
    const location = kernel.location;
    const dispose = kernel.manager.dispose.bind(kernel.manager);

    kernel.manager.dispose = () => {
      kernel.capture(() => {
        throw failure;
      });
      dispose();
    };

    await assert.rejects(kernel.close(), err => err === failure);
    assert.strictEqual(kernel.manager, null);
    assert.strictEqual(kernel.context, null);
    assert.strictEqual(await fs.exists(location), false);
  });
});
