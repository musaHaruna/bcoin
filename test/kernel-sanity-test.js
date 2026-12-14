/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

const assert = require('bsert');
const TX = require('../lib/primitives/tx');
const Input = require('../lib/primitives/input');
const Output = require('../lib/primitives/output');
const Outpoint = require('../lib/primitives/outpoint');
const Script = require('../lib/script/script');
const consensus = require('../lib/protocol/consensus');
const sanity = require('../lib/primitives/sanity');

function createTX() {
  return new TX({
    inputs: [{
      prevout: {hash: Buffer.alloc(32, 1), index: 0},
      script: []
    }],
    outputs: [{value: 1, script: []}]
  });
}

function setBaseSize(tx, size) {
  // One large push keeps this fixture cheap to parse in JavaScript.
  const raw = Buffer.alloc(size - 64);
  raw[0] = 0x4e;
  raw.writeUInt32LE(raw.length - 5, 1);
  tx.outputs[0].script = Script.fromRaw(raw);
  assert.strictEqual(tx.getNormalSizes().size, size);
}

function setCoinbase(tx, size) {
  tx.inputs[0].prevout = new Outpoint();
  tx.inputs[0].script = Script.fromRaw(Buffer.alloc(size, 0x61));
}

const invalid = [
  ['empty inputs', 'bad-txns-vin-empty', 100, (tx) => {
    tx.inputs.length = 0;
  }],
  ['empty inputs and outputs', 'bad-txns-vin-empty', 100, (tx) => {
    tx.inputs.length = 0;
    tx.outputs.length = 0;
  }],
  ['empty outputs', 'bad-txns-vout-empty', 100, (tx) => {
    tx.outputs.length = 0;
  }],
  ['oversized stripped transaction', 'bad-txns-oversize', 100, (tx) => {
    setBaseSize(tx, consensus.MAX_BLOCK_SIZE + 1);
  }],
  ['negative output', 'bad-txns-vout-negative', 100, (tx) => {
    tx.outputs[0].value = -1;
  }],
  ['output above money limit', 'bad-txns-vout-toolarge', 100, (tx) => {
    tx.outputs[0].value = consensus.MAX_MONEY + 1;
  }],
  ['total above money limit', 'bad-txns-txouttotal-toolarge', 100, (tx) => {
    tx.outputs[0].value = consensus.MAX_MONEY;
    tx.outputs.push(new Output({value: 1, script: []}));
  }],
  ['duplicate inputs', 'bad-txns-inputs-duplicate', 100, (tx) => {
    tx.inputs.push(tx.inputs[0].clone());
  }],
  ['short coinbase script', 'bad-cb-length', 100, (tx) => {
    setCoinbase(tx, 1);
  }],
  ['long coinbase script', 'bad-cb-length', 100, (tx) => {
    setCoinbase(tx, 101);
  }],
  ['null prevout in ordinary transaction', 'bad-txns-prevout-null', 10, (tx) => {
    tx.inputs.push(new Input());
  }]
];

describe('Kernel Transaction Sanity', function() {
  describe('Transaction', function() {
    const check = tx => tx.checkSanity();

    it('should accept a structurally valid transaction', () => {
      assert.deepStrictEqual(check(createTX()), [true, 'valid', 0]);
    });

    for (const [title, reason, score, mutate] of invalid) {
      it(`should reject ${title} with the existing reason and score`, () => {
        const tx = createTX();
        mutate(tx);
        assert.deepStrictEqual(check(tx), [false, reason, score]);
      });
    }

    it('should accept the maximum stripped size', () => {
      const tx = createTX();
      setBaseSize(tx, consensus.MAX_BLOCK_SIZE);
      assert.deepStrictEqual(check(tx), [true, 'valid', 0]);
    });

    it('should exclude witness data from the size limit', () => {
      const tx = createTX();
      tx.inputs[0].witness.items = [Buffer.alloc(consensus.MAX_BLOCK_SIZE)];
      assert(tx.getSize() > consensus.MAX_BLOCK_SIZE);
      assert(tx.getBaseSize() < consensus.MAX_BLOCK_SIZE);
      assert.deepStrictEqual(check(tx), [true, 'valid', 0]);
    });

    it('should accept both coinbase script length boundaries', () => {
      for (const size of [2, 100]) {
        const tx = createTX();
        setCoinbase(tx, size);
        assert.deepStrictEqual(check(tx), [true, 'valid', 0]);
      }
    });

    it('should accept the exact money limit', () => {
      const tx = createTX();
      tx.outputs[0].value = consensus.MAX_MONEY;
      assert.deepStrictEqual(check(tx), [true, 'valid', 0]);
    });

    it('should preserve rejection precedence for multiple failures', () => {
      const tx = createTX();
      tx.outputs[0].value = -1;
      tx.inputs.push(tx.inputs[0].clone());
      assert.deepStrictEqual(check(tx), [false, 'bad-txns-vout-negative', 100]);
    });
  });

  describe('Native integration', function() {
    let Transaction;
    let TxValidationState;
    let ValidationMode;
    let nativeCheck;
    let disposeTransaction;
    let disposeState;
    let diagnose;

    before(function() {
      ({Transaction, TxValidationState, ValidationMode} =
        require('js-bitcoinkernel'));
    });

    beforeEach(() => {
      nativeCheck = Transaction.prototype.check;
      disposeTransaction = Transaction.prototype.dispose;
      disposeState = TxValidationState.prototype.dispose;
      diagnose = sanity.diagnose;
    });

    afterEach(() => {
      Transaction.prototype.check = nativeCheck;
      Transaction.prototype.dispose = disposeTransaction;
      TxValidationState.prototype.dispose = disposeState;
      sanity.diagnose = diagnose;
    });

    function trackDisposals() {
      const transactions = [];
      const states = [];

      Transaction.prototype.dispose = function() {
        transactions.push(this);
        return disposeTransaction.call(this);
      };
      TxValidationState.prototype.dispose = function() {
        states.push(this);
        return disposeState.call(this);
      };

      return {transactions, states};
    }

    function assertDisposed(handles) {
      for (const handle of handles)
        assert.throws(() => handle.getHandle());
    }

    it('should preserve native rejection when bcoin cannot classify it', () => {
      Transaction.prototype.check = function() {
        const state = nativeCheck.call(this);
        Object.defineProperty(state, 'validationMode', {
          value: ValidationMode.INVALID
        });
        return state;
      };

      assert.deepStrictEqual(createTX().checkSanity(),
        [false, 'bad-txns-consensus', 100]);
    });

    it('should skip diagnostics after native acceptance', () => {
      const tx = createTX();
      sanity.diagnose = () => {
        throw new Error('Unexpected JavaScript diagnosis.');
      };

      assert.deepStrictEqual(tx.checkSanity(), [true, 'valid', 0]);
    });

    it('should check current fields even when serialized bytes are cached', () => {
      const tx = createTX();
      const cached = tx.toRaw();
      tx.outputs[0].value = -1;
      assert.bufferEqual(tx.toRaw(), cached);

      assert.deepStrictEqual(tx.checkSanity(),
        [false, 'bad-txns-vout-negative', 100]);
    });

    it('should check current inputs even when serialized bytes are cached', () => {
      const tx = createTX();
      const cached = tx.toRaw();
      tx.inputs.push(tx.inputs[0].clone());
      assert.bufferEqual(tx.toRaw(), cached);

      assert.deepStrictEqual(tx.checkSanity(),
        [false, 'bad-txns-inputs-duplicate', 100]);
    });

    it('should reject oversized current fields despite a cached size', () => {
      const tx = createTX();
      tx.toRaw();
      const cached = tx.getBaseSize();
      setBaseSize(tx, consensus.MAX_BLOCK_SIZE + 1);
      assert.strictEqual(tx.getBaseSize(), cached);
      assert(tx.getNormalSizes().size > consensus.MAX_BLOCK_SIZE);
      tx.frameNormal = () => {
        throw new Error('Unexpected serialization of oversized transaction.');
      };

      assert.deepStrictEqual(tx.checkSanity(),
        [false, 'bad-txns-oversize', 100]);
    });

    it('should handle unparseable structures before native serialization', () => {
      for (const [reason, mutate] of [
        ['bad-txns-vin-empty', (tx) => {
          tx.inputs.length = 0;
        }],
        ['bad-txns-vout-empty', (tx) => {
          tx.outputs.length = 0;
        }],
        ['bad-txns-oversize', (tx) => {
          // Exceed the native parser\'s 32 MiB script allocation bound.
          setBaseSize(tx, 33 * 1024 * 1024);
        }]
      ]) {
        const tx = createTX();
        mutate(tx);
        tx.frameNormal = () => {
          throw new Error('Unexpected serialization of invalid structure.');
        };
        assert.deepStrictEqual(tx.checkSanity(), [false, reason, 100]);
      }
    });

    it('should dispose the native transaction and state on either result', () => {
      const {transactions, states} = trackDisposals();
      const tx = createTX();
      assert.deepStrictEqual(tx.checkSanity(), [true, 'valid', 0]);
      tx.outputs[0].value = -1;
      tx.refresh();
      assert.deepStrictEqual(tx.checkSanity(),
        [false, 'bad-txns-vout-negative', 100]);

      assert.strictEqual(transactions.length, 2);
      assert.strictEqual(states.length, 2);
      assertDisposed(transactions);
      assertDisposed(states);
    });

    it('should propagate native deserialization failures without diagnostics', () => {
      const tx = createTX();
      tx.frameNormal = () => ({data: Buffer.alloc(1)});
      let diagnosed = false;
      sanity.diagnose = () => {
        diagnosed = true;
        return [true, 'valid', 0];
      };

      assert.throws(() => tx.checkSanity(), /transaction|deserialize/i);
      assert.strictEqual(diagnosed, false);
    });

    it('should release the native transaction if checking throws', () => {
      const {transactions, states} = trackDisposals();
      const failure = new Error('Native transaction check failed.');
      Transaction.prototype.check = () => {
        throw failure;
      };
      sanity.diagnose = () => {
        throw new Error('Unexpected JavaScript diagnosis.');
      };

      assert.throws(() => createTX().checkSanity(), err => err === failure);
      assert.strictEqual(transactions.length, 1);
      assert.strictEqual(states.length, 0);
      assertDisposed(transactions);
    });

    it('should propagate error and unknown validation modes', () => {
      const {transactions, states} = trackDisposals();
      sanity.diagnose = () => {
        throw new Error('Unexpected JavaScript diagnosis.');
      };

      for (const mode of [ValidationMode.ERROR, -1]) {
        Transaction.prototype.check = function() {
          const state = nativeCheck.call(this);
          Object.defineProperty(state, 'validationMode', {value: mode});
          return state;
        };

        assert.throws(() => createTX().checkSanity(),
          /Kernel transaction validation failed/);
      }

      assert.strictEqual(transactions.length, 2);
      assert.strictEqual(states.length, 2);
      assertDisposed(transactions);
      assertDisposed(states);
    });

    it('should release the transaction even if disposing its state throws', () => {
      const {transactions, states} = trackDisposals();
      const trackedDispose = TxValidationState.prototype.dispose;
      const failure = new Error('Native validation state cleanup failed.');
      TxValidationState.prototype.dispose = function() {
        trackedDispose.call(this);
        throw failure;
      };

      assert.throws(() => createTX().checkSanity(), err => err === failure);
      assert.strictEqual(transactions.length, 1);
      assert.strictEqual(states.length, 1);
      assertDisposed(transactions);
      assertDisposed(states);
    });
  });
});
