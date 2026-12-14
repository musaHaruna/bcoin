/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

const assert = require('bsert');
const kernel = require('../lib/script/kernel');
const Script = require('../lib/script/script');
const Witness = require('../lib/script/witness');
const TX = require('../lib/primitives/tx');
const Output = require('../lib/primitives/output');
const CoinView = require('../lib/coins/coinview');
const flags = Script.flags;

function createContext(input = new Script(), output = Script.fromString('1')) {
  const tx = new TX({
    inputs: [{
      prevout: {
        hash: Buffer.alloc(32),
        index: 0
      },
      script: input
    }],
    outputs: [{
      script: [],
      value: 0
    }]
  });

  return {
    tx,
    input: tx.inputs[0].script,
    witness: tx.inputs[0].witness,
    output
  };
}

function verify(ctx, verifyFlags) {
  Script.verify(ctx.input, ctx.witness, ctx.output, ctx.tx, 0, 0, verifyFlags);
}

function createMultiInputContext() {
  const tx = new TX({
    inputs: [1, 2, 3].map(value => ({
      prevout: {
        hash: Buffer.alloc(32),
        index: value
      },
      script: Script.fromString(String(value))
    })),
    outputs: [{script: [], value: 0}]
  });
  const view = new CoinView();

  for (const input of tx.inputs) {
    view.addOutput(input.prevout, new Output({
      value: 0,
      script: Script.fromString(`${input.prevout.index} EQUAL`)
    }));
  }

  return {tx, view};
}

describe('Kernel Script Verification', function() {
  let verifyConsensus;
  let verifyPolicy;
  let createNativeContext;

  beforeEach(() => {
    verifyConsensus = kernel.verify;
    verifyPolicy = Script.verifyPolicy;
    createNativeContext = kernel.createContext;
  });

  afterEach(() => {
    kernel.verify = verifyConsensus;
    Script.verifyPolicy = verifyPolicy;
    kernel.createContext = createNativeContext;
  });

  it('should share native transaction data across all inputs and release it', () => {
    const {tx, view} = createMultiInputContext();
    const contexts = [];
    let disposed = 0;
    let verified = 0;

    kernel.createContext = (source, coins) => {
      const context = createNativeContext(source, coins);
      const dispose = context.dispose.bind(context);

      context.dispose = () => {
        disposed++;
        dispose();
      };
      contexts.push(context);
      return context;
    };
    kernel.verify = (...args) => {
      verified++;
      assert.strictEqual(contexts.length, 1);
      assert.strictEqual(args[7], contexts[0]);
      assert(contexts[0].transaction);
      assert(contexts[0].precomputed);
      return verifyConsensus(...args);
    };

    tx.check(view, flags.CONSENSUS_VERIFY_FLAGS);

    assert.strictEqual(verified, tx.inputs.length);
    assert.strictEqual(contexts.length, 1);
    assert.strictEqual(disposed, 1);
    assert.strictEqual(contexts[0].transaction, null);
    assert.strictEqual(contexts[0].precomputed, null);
  });

  it('should release shared native data when a later input is invalid', () => {
    const {tx, view} = createMultiInputContext();
    tx.inputs[1].script = Script.fromString('0');
    tx.refresh();
    let context = null;
    let verified = 0;
    let disposed = 0;

    kernel.createContext = (source, coins) => {
      assert.strictEqual(context, null);
      context = createNativeContext(source, coins);
      const dispose = context.dispose.bind(context);

      context.dispose = () => {
        disposed++;
        dispose();
      };
      return context;
    };
    kernel.verify = (...args) => {
      verified++;
      return verifyConsensus(...args);
    };

    assert.throws(() => tx.check(view, flags.CONSENSUS_VERIFY_FLAGS), {
      type: 'ScriptError',
      code: 'EVAL_FALSE'
    });

    assert.strictEqual(verified, 2);
    assert.strictEqual(disposed, 1);
    assert.strictEqual(context.transaction, null);
    assert.strictEqual(context.precomputed, null);
  });

  it('should release shared native data after a native API error', () => {
    const {tx, view} = createMultiInputContext();
    let context = null;

    kernel.createContext = (source, coins) => {
      context = createNativeContext(source, coins);
      return context;
    };
    Script.verifyPolicy = () => {
      throw new Error('Unexpected policy verification.');
    };

    assert.throws(() => tx.check(view, flags.VERIFY_WITNESS), {status: 1});

    assert.strictEqual(context.transaction, null);
    assert.strictEqual(context.precomputed, null);
  });

  it('should isolate an input override from a shared native context', () => {
    const ctx = createContext(Script.fromString('0'), Script.fromString('1 EQUAL'));
    const shared = createNativeContext(ctx.tx);
    let temporary = null;

    kernel.createContext = (source) => {
      assert.notStrictEqual(source, ctx.tx);
      temporary = createNativeContext(source);
      return temporary;
    };

    try {
      Script.verify(Script.fromString('1'), ctx.witness, ctx.output,
        ctx.tx, 0, 0, flags.VERIFY_NONE, shared);

      assert.strictEqual(temporary.transaction, null);
      assert.strictEqual(temporary.precomputed, null);
      assert(shared.transaction);
      assert(shared.precomputed);

      assert.throws(() => Script.verify(ctx.input, ctx.witness, ctx.output,
        ctx.tx, 0, 0, flags.VERIFY_NONE, shared), {
        type: 'ScriptError',
        code: 'EVAL_FALSE'
      });
    } finally {
      shared.dispose();
    }
  });

  it('should never allow legacy acceptance to override kernel rejection', () => {
    const ctx = createContext();
    let policyCalls = 0;

    kernel.verify = () => false;
    Script.verifyPolicy = (...args) => {
      policyCalls++;
      return verifyPolicy(...args);
    };

    assert.throws(() => verify(ctx, flags.VERIFY_NONE), {
      type: 'ScriptError',
      code: 'UNKNOWN_ERROR',
      op: -1,
      ip: -1
    });
    assert.strictEqual(policyCalls, 1);
  });

  it('should propagate native failures without invoking the legacy interpreter', () => {
    const ctx = createContext();
    const failure = new Error('Native library unavailable.');
    let policyCalls = 0;

    kernel.verify = () => {
      throw failure;
    };
    Script.verifyPolicy = () => {
      policyCalls++;
    };

    assert.throws(() => verify(ctx), err => err === failure);
    assert.strictEqual(policyCalls, 0);
  });

  it('should skip the legacy interpreter after consensus-only acceptance', () => {
    const ctx = createContext();

    Script.verifyPolicy = () => {
      throw new Error('Unexpected legacy verification.');
    };

    verify(ctx, flags.VERIFY_P2SH);
  });

  it('should separate native flags while preserving policy execution context', () => {
    const ctx = createContext();
    let nativeFlags = null;
    let policyFlags = null;

    kernel.verify = (...args) => {
      nativeFlags = args[6];
      return true;
    };
    Script.verifyPolicy = (...args) => {
      policyFlags = args[6];
      return verifyPolicy(...args);
    };

    verify(ctx);

    assert.strictEqual(nativeFlags,
      flags.STANDARD_VERIFY_FLAGS & flags.CONSENSUS_VERIFY_FLAGS);
    assert.strictEqual(policyFlags, flags.STANDARD_VERIFY_FLAGS);
  });

  it('should enforce standard policy after native consensus acceptance', () => {
    const input = Script.fromRaw(Buffer.from('4c0101', 'hex'));
    const ctx = createContext(input, Script.fromString('1 EQUAL'));

    verify(ctx, flags.CONSENSUS_VERIFY_FLAGS);
    assert.throws(() => verify(ctx), {
      type: 'ScriptError',
      code: 'MINIMALDATA'
    });
  });

  it('should preserve detailed legacy errors for native rejection', () => {
    const ctx = createContext(new Script(), Script.fromString('RETURN'));

    assert.throws(() => verify(ctx, flags.VERIFY_NONE), {
      type: 'ScriptError',
      code: 'OP_RETURN',
      op: Script.opcodes.OP_RETURN,
      ip: 0
    });
  });

  it('should verify an input override without changing cached transaction bytes', () => {
    const ctx = createContext(Script.fromString('0'), Script.fromString('1 EQUAL'));
    const input = ctx.input;
    const raw = Buffer.from(ctx.tx.toRaw());

    ctx.input = Script.fromString('1');
    verify(ctx, flags.VERIFY_NONE);

    assert.strictEqual(ctx.tx.inputs[0].script, input);
    assert.bufferEqual(ctx.tx.toRaw(), raw);

    ctx.input = input;
    assert.throws(() => verify(ctx, flags.VERIFY_NONE), {
      type: 'ScriptError',
      code: 'EVAL_FALSE'
    });
  });

  it('should include a witness override when cached transaction bytes have none', () => {
    const redeem = Script.fromString('1');
    const output = Script.fromProgram(0, redeem.sha256());
    const ctx = createContext(new Script(), output);
    const witness = ctx.witness;
    const raw = Buffer.from(ctx.tx.toRaw());
    const verifyFlags = flags.VERIFY_P2SH | flags.VERIFY_WITNESS;

    ctx.witness = new Witness([redeem.toRaw()]);
    verify(ctx, verifyFlags);

    assert.strictEqual(ctx.tx.inputs[0].witness, witness);
    assert.strictEqual(witness.length, 0);
    assert.bufferEqual(ctx.tx.toRaw(), raw);

    ctx.witness = witness;
    assert.throws(() => verify(ctx, verifyFlags), {
      type: 'ScriptError',
      code: 'WITNESS_PROGRAM_WITNESS_EMPTY'
    });
  });

  it('should reject unsupported flag bits before calling the kernel', () => {
    const ctx = createContext();

    kernel.verify = () => {
      throw new Error('Unexpected native verification.');
    };

    for (const invalid of [-1, 0.5, 1 << 18, 0x100000000]) {
      assert.throws(() => verify(ctx, invalid),
        /Unsupported script verification flags/);
    }
  });

  it('should propagate native flag-combination errors without policy fallback', () => {
    const ctx = createContext();
    let policyCalls = 0;

    Script.verifyPolicy = () => {
      policyCalls++;
    };

    assert.throws(() => verify(ctx, flags.VERIFY_WITNESS), {
      status: 1
    });
    assert.strictEqual(policyCalls, 0);
  });
});
