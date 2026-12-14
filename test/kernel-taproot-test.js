/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

const assert = require('bsert');
const bio = require('bufio');
const SHA256 = require('bcrypto/lib/sha256');
const schnorr = require('bcrypto/lib/schnorr');
const binding = require('js-bitcoinkernel');
const kernel = require('../lib/script/kernel');
const Script = require('../lib/script/script');
const Witness = require('../lib/script/witness');
const TX = require('../lib/primitives/tx');
const Output = require('../lib/primitives/output');
const CoinView = require('../lib/coins/coinview');
const WorkerPool = require('../lib/workers/workerpool');
const Chain = require('../lib/blockchain/chain');
const BlockStore = require('../lib/blockstore/level');
const Mempool = require('../lib/mempool/mempool');
const MempoolEntry = require('../lib/mempool/mempoolentry');

const flags = Script.flags.VERIFY_P2SH
  | Script.flags.VERIFY_WITNESS
  | Script.flags.VERIFY_TAPROOT;

function taggedHash(name, message) {
  const tag = SHA256.digest(Buffer.from(name, 'ascii'));
  return SHA256.multi(tag, tag, message);
}

// BIP341 SIGHASH_DEFAULT, key-path spend, no annex. Keep this test signing
// helper separate from bcoin's legacy/witness-v0 signature hash implementation.
function signatureHash(tx, coins, index) {
  const prevouts = bio.write();
  const amounts = bio.write();
  const scripts = bio.write();
  const sequences = bio.write();
  const outputs = bio.write();

  for (let i = 0; i < tx.inputs.length; i++) {
    tx.inputs[i].prevout.toWriter(prevouts);
    amounts.writeI64(coins[i].value);
    scripts.writeVarBytes(coins[i].script.toRaw());
    sequences.writeU32(tx.inputs[i].sequence);
  }

  for (const output of tx.outputs)
    output.toWriter(outputs);

  const message = bio.write();
  message.writeU8(0); // Epoch.
  message.writeU8(0); // SIGHASH_DEFAULT.
  message.writeU32(tx.version);
  message.writeU32(tx.locktime);
  message.writeBytes(SHA256.digest(prevouts.render()));
  message.writeBytes(SHA256.digest(amounts.render()));
  message.writeBytes(SHA256.digest(scripts.render()));
  message.writeBytes(SHA256.digest(sequences.render()));
  message.writeBytes(SHA256.digest(outputs.render()));
  message.writeU8(0); // Key path, no annex.
  message.writeU32(index);

  return taggedHash('TapSighash', message.render());
}

function createSpend(count = 2) {
  const keys = [];
  const coins = [];
  const inputs = [];
  const view = new CoinView();

  for (let i = 0; i < count; i++) {
    const key = Buffer.alloc(32);
    key[31] = i + 1;
    keys.push(key);
    coins.push(new Output({
      value: 10000 + i,
      script: Script.fromProgram(1, schnorr.publicKeyCreate(key))
    }));
    inputs.push({
      prevout: {hash: Buffer.alloc(32, i + 1), index: i},
      sequence: 0xfffffffd
    });
  }

  const tx = new TX({
    version: 2,
    inputs,
    outputs: [{value: 1000, script: Script.fromString('1')}]
  });

  for (let i = 0; i < count; i++) {
    const sig = schnorr.sign(signatureHash(tx, coins, i), keys[i],
      Buffer.alloc(32));

    tx.inputs[i].witness = new Witness([sig]);
    view.addOutput(tx.inputs[i].prevout, coins[i]);
  }

  tx.refresh();
  return {tx, coins, view};
}

function verifyInput(tx, coin, index = 0, context) {
  const input = tx.inputs[index];
  Script.verify(input.script, input.witness, coin.script, tx, index,
    coin.value, flags, context);
}

function createScriptSpend(script) {
  const spend = createSpend(1);
  const key = Buffer.alloc(32, 1);
  const internal = schnorr.publicKeyCreate(key);
  const leaf = bio.write();
  leaf.writeU8(0xc0);
  leaf.writeVarBytes(script.toRaw());

  const root = taggedHash('TapLeaf', leaf.render());
  const tweak = taggedHash('TapTweak', Buffer.concat([internal, root]));
  const [output, negated] = schnorr.publicKeyTweakSum(internal, tweak);
  const control = Buffer.concat([Buffer.from([0xc0 | Number(negated)]),
    internal]);

  spend.coins[0].script = Script.fromProgram(1, output);
  spend.tx.inputs[0].witness = new Witness([script.toRaw(), control]);
  spend.tx.refresh();
  return spend;
}

function createMempool() {
  const chain = new Chain({
    network: 'regtest',
    memory: true,
    blocks: new BlockStore({network: 'regtest', memory: true})
  });

  chain.tip = {height: 0};
  chain.height = 0;
  // Isolate script routing; activation heights are covered by network tests.
  chain.getDeployments = async () => ({
    flags: Script.flags.CONSENSUS_VERIFY_FLAGS
  });

  const mempool = new Mempool({
    chain,
    memory: true,
    requireStandard: false,
    rejectAbsurdFees: false
  });

  // These transactions disable sequence locks; isolate script routing from
  // the median-time lookup, which requires an opened chain database.
  mempool.verifyLocks = async () => true;

  return mempool;
}

describe('Kernel Taproot Verification', function() {
  it('should support native Taproot flags without enabling policy defaults', () => {
    assert.strictEqual(Script.flags.VERIFY_TAPROOT,
      binding.ScriptVerificationFlags.TAPROOT);
    assert(Script.flags.CONSENSUS_VERIFY_FLAGS & Script.flags.VERIFY_TAPROOT);
    assert.strictEqual(Script.flags.STANDARD_VERIFY_FLAGS
      & Script.flags.VERIFY_TAPROOT, 0);
  });

  it('should distinguish Taproot consensus failures from unchanged mempool policy', async () => {
    const mempool = createMempool();
    const {tx, view} = createSpend(1);
    let entry = MempoolEntry.fromTX(tx, view, 0);

    await assert.rejects(mempool.verify(entry, view), {
      type: 'VerifyError',
      reason: 'non-mandatory-script-verify-flag',
      score: 0
    });

    tx.inputs[0].witness.items[0][0] ^= 1;
    tx.refresh();
    entry = MempoolEntry.fromTX(tx, view, 0);

    await assert.rejects(mempool.verify(entry, view), {
      type: 'VerifyError',
      reason: 'mandatory-script-verify-flag',
      score: 100
    });
  });

  it('should handle missing Taproot witnesses during malleability checks', async () => {
    const mempool = createMempool();
    const {tx, view} = createSpend(1);
    tx.inputs[0].witness.items = [];
    tx.refresh();
    const entry = MempoolEntry.fromTX(tx, view, 0);

    await assert.rejects(mempool.verify(entry, view), {
      type: 'VerifyError',
      reason: 'mandatory-script-verify-flag',
      malleated: true
    });
  });

  it('should verify a real single-input Schnorr signature', () => {
    const {tx, coins} = createSpend(1);
    verifyInput(tx, coins[0]);

    tx.inputs[0].witness.items[0][0] ^= 1;
    tx.refresh();

    assert.throws(() => verifyInput(tx, coins[0]), {type: 'ScriptError'});
  });

  it('should reject changed input amounts and spending outputs', () => {
    const {tx, coins} = createSpend(1);
    coins[0].value++;
    assert.throws(() => verifyInput(tx, coins[0]), {type: 'ScriptError'});

    coins[0].value--;
    tx.outputs[0].value++;
    tx.refresh();
    assert.throws(() => verifyInput(tx, coins[0]), {type: 'ScriptError'});
  });

  it('should enforce Taproot rejection when the old interpreter accepts', () => {
    const {tx, coins} = createSpend(1);
    tx.inputs[0].witness.items[0][0] ^= 1;
    tx.refresh();
    const input = tx.inputs[0];

    Script.verifyPolicy(input.script, input.witness, coins[0].script, tx,
      0, coins[0].value, flags);
    assert.throws(() => verifyInput(tx, coins[0]), {
      type: 'ScriptError',
      code: 'UNKNOWN_ERROR'
    });
  });

  it('should verify Tapscript and its control-block commitment', () => {
    const {tx, coins} = createScriptSpend(Script.fromString('1'));
    verifyInput(tx, coins[0]);

    tx.inputs[0].witness.items[1][1] ^= 1;
    tx.refresh();
    assert.throws(() => verifyInput(tx, coins[0]), {type: 'ScriptError'});

    const invalid = createScriptSpend(Script.fromString('0'));
    assert.throws(() => verifyInput(invalid.tx, invalid.coins[0]),
      {type: 'ScriptError'});
  });

  it('should require every spent output for direct multi-input verification', () => {
    const {tx, coins} = createSpend();
    assert.throws(() => verifyInput(tx, coins[0]),
      /requires the coin view for every input/);
  });

  it('should bind each signature to the other inputs amounts and scripts', () => {
    const {tx, coins, view} = createSpend();
    let context = kernel.createContext(tx, view);

    try {
      verifyInput(tx, coins[0], 0, context);
      verifyInput(tx, coins[1], 1, context);
    } finally {
      context.dispose();
    }

    coins[1].value++;
    context = kernel.createContext(tx, view);

    try {
      assert.throws(() => verifyInput(tx, coins[0], 0, context),
        {type: 'ScriptError'});
    } finally {
      context.dispose();
    }

    coins[1].value--;
    coins[1].script = Script.fromString('1');
    context = kernel.createContext(tx, view);

    try {
      assert.throws(() => verifyInput(tx, coins[0], 0, context),
        {type: 'ScriptError'});
    } finally {
      context.dispose();
    }
  });

  it('should preserve the coin view when overriding a cached witness', () => {
    const {tx, coins, view} = createSpend();
    const witness = tx.inputs[0].witness;
    tx.inputs[0].witness = new Witness([Buffer.alloc(64)]);
    tx.refresh();
    const raw = Buffer.from(tx.toRaw());
    const context = kernel.createContext(tx, view);

    try {
      Script.verify(tx.inputs[0].script, witness, coins[0].script, tx, 0,
        coins[0].value, flags, context);
      assert.bufferEqual(tx.toRaw(), raw);
      assert.throws(() => verifyInput(tx, coins[0], 0, context),
        {type: 'ScriptError'});
    } finally {
      context.dispose();
    }
  });

  it('should reject a supplied output that disagrees with its context', () => {
    const {tx, coins, view} = createSpend();
    const context = kernel.createContext(tx, view);
    const wrong = new Output({
      value: coins[0].value + 1,
      script: coins[0].script
    });

    try {
      assert.throws(() => verifyInput(tx, wrong, 0, context),
        /does not match the Taproot verification context/);
    } finally {
      context.dispose();
    }
  });

  it('should release partial native allocations when a coin is missing', () => {
    const {tx, coins} = createSpend();
    const view = new CoinView();
    view.addOutput(tx.inputs[0].prevout, coins[0]);

    const transactionDispose = binding.Transaction.prototype.dispose;
    const outputDispose = binding.TransactionOutput.prototype.dispose;
    let transactions = 0;
    let outputs = 0;

    binding.Transaction.prototype.dispose = function() {
      transactions++;
      return transactionDispose.call(this);
    };
    binding.TransactionOutput.prototype.dispose = function() {
      outputs++;
      return outputDispose.call(this);
    };

    try {
      assert.throws(() => kernel.createContext(tx, view),
        {type: 'ScriptError', code: 'UNKNOWN_ERROR'});
      assert.strictEqual(transactions, 1);
      assert.strictEqual(outputs, 1);
    } finally {
      binding.Transaction.prototype.dispose = transactionDispose;
      binding.TransactionOutput.prototype.dispose = outputDispose;
    }
  });

  it('should propagate native allocation errors and release earlier handles', () => {
    const {tx, view} = createSpend();
    const getHandle = binding.TransactionOutput.prototype.getHandle;
    const transactionDispose = binding.Transaction.prototype.dispose;
    const outputDispose = binding.TransactionOutput.prototype.dispose;
    const failure = new Error('Native spent-output failure.');
    let transactions = 0;
    let outputs = 0;

    binding.TransactionOutput.prototype.getHandle = () => {
      throw failure;
    };
    binding.Transaction.prototype.dispose = function() {
      transactions++;
      return transactionDispose.call(this);
    };
    binding.TransactionOutput.prototype.dispose = function() {
      outputs++;
      return outputDispose.call(this);
    };

    try {
      assert.throws(() => kernel.createContext(tx, view), err => err === failure);
      assert.strictEqual(transactions, 1);
      assert.strictEqual(outputs, tx.inputs.length);
    } finally {
      binding.TransactionOutput.prototype.getHandle = getHandle;
      binding.Transaction.prototype.dispose = transactionDispose;
      binding.TransactionOutput.prototype.dispose = outputDispose;
    }
  });

  for (const enabled of [false, true]) {
    it(`should verify all Taproot inputs with workers=${enabled}`, async () => {
      const {tx, view} = createSpend();
      const pool = new WorkerPool({enabled, size: 1});

      try {
        assert(await tx.verifyAsync(view, flags, pool));
        assert.strictEqual(pool.children.size, enabled ? 1 : 0);

        tx.inputs[1].witness.items[0][0] ^= 1;
        tx.refresh();
        assert.strictEqual(await tx.verifyAsync(view, flags, pool), false);
      } finally {
        await pool.close();
      }
    });
  }
});
