/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

const assert = require('bsert');
const binding = require('js-bitcoinkernel');
const Chain = require('../lib/blockchain/chain');
const BlockStore = require('../lib/blockstore/level');
const FullNode = require('../lib/node/fullnode');
const Network = require('../lib/protocol/network');
const Block = require('../lib/primitives/block');
const Address = require('../lib/primitives/address');
const KeyRing = require('../lib/primitives/keyring');
const HD = require('../lib/hd/hd');
const Framer = require('../lib/net/framer');
const Parser = require('../lib/net/parser');
const NetAddress = require('../lib/net/netaddress');
const {thresholdStates} = require('../lib/blockchain/common');
const common = require('./util/common');

// Public Signet height 1, also used by Bitcoin Core's feature_signet.py.
const raw = common.readFile('signet1.raw');
const firstHash =
  '00000086d6b2636cb2a392d45edc4ec544a10024d30141c9adf4bfd9de533b53';

function invalidSignature() {
  const block = Block.fromRaw(raw);
  const commitment = Buffer.from(block.txs[0].outputs[1].script.toRaw());

  // Change a byte inside the DER signature, preserving its encoding.
  commitment[55] ^= 1;
  block.txs[0].outputs[1].script.fromRaw(commitment);
  block.refresh(true);
  block.merkleRoot = block.createMerkleRoot();

  // Precomputed PoW for the changed merkle root; tests never need to mine.
  block.nonce = 2707979;
  block.refresh();

  return block;
}

describe('Kernel Signet', function() {
  const network = Network.get('signet');

  it('should select a distinct public Signet identity', () => {
    assert.strictEqual(Network.get(network), network);
    assert.strictEqual(Network.fromMagic(0x40cf030a), network);
    assert.strictEqual(network.type, 'signet');
    assert.strictEqual(network.port, 38333);
    assert.strictEqual(network.rpcPort, 38332);
    assert.strictEqual(network.walletPort, 38334);
    assert.strictEqual(NetAddress.fromHostname('127.0.0.1', network).port,
      38333);
    assert.strictEqual(Block.fromRaw(network.genesisBlock, 'hex').rhash(),
      '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6');
  });

  it('should frame and parse Signet peer messages with its own magic', () => {
    const framer = new Framer(network);
    const parser = new Parser(network);
    const message = framer.packet('verack', Buffer.alloc(0));
    let received = 0;

    parser.on('error', (err) => {
      throw err;
    });
    parser.on('packet', (packet) => {
      assert.strictEqual(packet.cmd, 'verack');
      received++;
    });

    assert.strictEqual(message.subarray(0, 4).toString('hex'), '0a03cf40');
    parser.feed(message);
    assert.strictEqual(received, 1);
  });

  it('should use testnet address, secret and HD key encodings', () => {
    const hash = Buffer.alloc(20, 1);
    const addresses = [
      Address.fromPubkeyhash(hash),
      Address.fromScripthash(hash),
      Address.fromWitnessPubkeyhash(hash)
    ];

    for (const address of addresses) {
      const encoded = address.toString(network);
      assert.strictEqual(encoded, address.toString('testnet'));
      assert.bufferEqual(Address.fromString(encoded, network).hash, hash);
    }

    assert(addresses[2].toString(network).startsWith('tb1'));

    const secret = Buffer.alloc(32);
    secret[31] = 1;
    const key = KeyRing.fromPrivate(secret);
    const encoded = key.toSecret(network);
    assert.strictEqual(encoded, key.toSecret('testnet'));
    assert.bufferEqual(KeyRing.fromSecret(encoded, network).privateKey, secret);

    const hd = HD.fromSeed(Buffer.alloc(32, 1));
    const privateKey = hd.toBase58(network);
    const publicKey = hd.toPublic().toBase58(network);
    assert(privateKey.startsWith('tprv'));
    assert(publicKey.startsWith('tpub'));
    assert.strictEqual(HD.fromBase58(privateKey, network).toBase58(network),
      privateKey);
    assert.strictEqual(HD.fromBase58(publicKey, network).toBase58(network),
      publicKey);
  });

  it('should report Signet through RPC without a versionbits history', async () => {
    const node = new FullNode({network: 'signet', memory: true, workers: false});
    assert.strictEqual(node.http.options.port, 38332);
    await node.blocks.open();

    try {
      await node.chain.open();
      const info = await node.rpc.getBlockchainInfo([]);
      assert.strictEqual(info.chain, 'signet');
      assert.strictEqual(info.blocks, 0);
      assert.strictEqual(info.bestblockhash,
        Buffer.from(network.genesis.hash).reverse().toString('hex'));
      assert(node.chain.state.hasCSV());
      assert(node.chain.state.hasWitness());
      assert.strictEqual(await node.chain.getState(node.chain.tip,
        network.deployments.testdummy), thresholdStates.FAILED);
    } finally {
      if (node.chain.opened)
        await node.chain.close();

      await node.blocks.close();
    }
  });

  it('should leave Signet proposals inconclusive without changing chainstate', async () => {
    const node = new FullNode({network: 'signet', memory: true, workers: false});
    await node.blocks.open();

    try {
      await node.chain.open();

      for (const block of [Block.fromRaw(raw), invalidSignature()]) {
        const result = await node.rpc.getBlockTemplate([{
          mode: 'proposal',
          data: block.toRaw().toString('hex')
        }]);

        assert.strictEqual(result, 'inconclusive');
        assert.strictEqual(node.chain.height, 0);
        assert.bufferEqual(node.chain.tip.hash, network.genesis.hash);
        assert.strictEqual(node.chain.kernel.getTip().height, 0);
        assert.bufferEqual(node.chain.kernel.getTip().hash, network.genesis.hash);
        assert.strictEqual(node.chain.kernel.getEntry(block.hash()), null);
      }

      // Existing preflight errors remain useful even without authorization
      // checks: a structurally invalid proposal can still be rejected.
      const bad = Block.fromRaw(raw);
      bad.merkleRoot = Buffer.alloc(32);
      bad.refresh();
      const result = await node.rpc.getBlockTemplate([{
        mode: 'proposal',
        data: bad.toRaw().toString('hex')
      }]);
      assert.strictEqual(result, 'bad-txnmrklroot');
    } finally {
      if (node.chain.opened)
        await node.chain.close();

      await node.blocks.close();
    }
  });

  describe('block acceptance', function() {
    let blocks;
    let chain;

    beforeEach(async () => {
      blocks = new BlockStore({network, memory: true});
      chain = new Chain({network, blocks, memory: true});
      await blocks.open();
      await chain.open();
    });

    afterEach(async () => {
      if (chain.opened)
        await chain.close();

      await blocks.close();
    });

    it('should agree with the kernel on the Signet genesis block', () => {
      assert.strictEqual(chain.kernel.getTip().height, 0);
      assert.bufferEqual(chain.kernel.getHash(0), network.genesis.hash);
      assert.bufferEqual(chain.kernel.getBlock(network.genesis.hash),
        Buffer.from(network.genesisBlock, 'hex'));
      assert.bufferEqual(chain.tip.hash, network.genesis.hash);
    });

    it('should connect a real signed public Signet block', async () => {
      const block = Block.fromRaw(raw);
      assert.strictEqual(block.rhash(), firstHash);
      assert(block.verifyPOW());
      const entry = await chain.add(block);

      assert.strictEqual(entry.height, 1);
      assert.strictEqual(chain.height, 1);
      assert.bufferEqual(chain.tip.hash, block.hash());
      assert.bufferEqual(chain.kernel.getHash(1), block.hash());
      assert.bufferEqual((await chain.getBlock(1)).toRaw(), raw);
      assert(await chain.getCoin(block.txs[0].hash(), 0));
    });

    it('should reject a bad Signet signature despite valid PoW and structure', async () => {
      const block = invalidSignature();
      assert(block.verifyPOW());
      assert.deepStrictEqual(block.checkBody(), [true, 'valid', 0]);
      assert.bufferEqual(block.merkleRoot, block.createMerkleRoot());

      // The native callback distinguishes Signet consensus failure from
      // ordinary header or merkle-root failure.
      await assert.rejects(chain.add(block), err => err.type === 'VerifyError');
      const result = chain.kernel.checked.find(
        state => state.hash.equals(block.hash()));
      assert(result);
      assert.strictEqual(result.mode, binding.ValidationMode.INVALID);
      assert.strictEqual(result.result, binding.BlockValidationResult.CONSENSUS);
      assert.strictEqual(chain.height, 0);
      assert.bufferEqual(chain.tip.hash, network.genesis.hash);
      assert.bufferEqual(chain.kernel.getTip().hash, network.genesis.hash);
      assert.strictEqual(await chain.getCoin(block.txs[0].hash(), 0), null);

      // Rejection must leave the node able to accept the authentic block.
      await chain.add(Block.fromRaw(raw));
      assert.strictEqual(chain.height, 1);
      assert.strictEqual(chain.tip.rhash(), firstHash);
    });
  });
});
