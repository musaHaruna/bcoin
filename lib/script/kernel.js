/*!
 * kernel.js - native consensus script verification for bcoin
 * Copyright (c) 2026, Bcoin Developers (MIT License).
 */

'use strict';

const assert = require('bsert');
const common = require('./common');
const ScriptError = require('./scripterror');

let binding = null;

/**
 * Own native transaction data for one synchronous transaction check.
 * Do not retain this context on a mutable or long-lived bcoin transaction.
 * @private
 */

class VerificationContext {
  constructor(tx, view) {
    this.tx = tx;
    this.view = view;
    this.transaction = null;
    this.precomputed = null;

    if (!binding)
      binding = require('js-bitcoinkernel');

    try {
      this.transaction = new binding.Transaction(tx.toRaw());
      this.precomputed = createPrecomputed(this.transaction, tx, view);
    } catch (err) {
      this.dispose();
      throw err;
    }
  }

  verify(output, index, value, flags) {
    if (flags & common.flags.VERIFY_TAPROOT) {
      assert(this.view, 'Taproot verification requires all spent outputs.');

      const coin = this.view.getOutput(this.tx.inputs[index].prevout);

      assert(coin && coin.value === value
        && coin.script.toRaw().equals(output.toRaw()),
      'Spent output does not match the Taproot verification context.');
    }

    const script = new binding.ScriptPubkey(output.toRaw());

    try {
      return script.verify(value, this.transaction, this.precomputed,
        index, flags);
    } finally {
      script.dispose();
    }
  }

  dispose() {
    const precomputed = this.precomputed;
    const transaction = this.transaction;

    this.precomputed = null;
    this.transaction = null;

    try {
      if (precomputed)
        precomputed.dispose();
    } finally {
      if (transaction)
        transaction.dispose();
    }
  }
}

/**
 * The native cache copies spent outputs. Release their temporary handles as
 * soon as it has copied them, including if any allocation fails.
 * @private
 */

function createPrecomputed(transaction, tx, view) {
  const outputs = [];

  try {
    if (view) {
      for (const {prevout} of tx.inputs) {
        const coin = view.getOutput(prevout);

        if (!coin)
          throw new ScriptError('UNKNOWN_ERROR', 'No coin available.');

        assert(Number.isSafeInteger(coin.value),
          'Coin value must be a safe integer.');

        const script = new binding.ScriptPubkey(coin.script.toRaw());

        try {
          outputs.push(new binding.TransactionOutput(script, coin.value));
        } finally {
          script.dispose();
        }
      }
    }

    return new binding.PrecomputedTransactionData(transaction,
      view ? outputs : null);
  } finally {
    for (const output of outputs)
      output.dispose();
  }
}

exports.createContext = function createContext(tx, view = null) {
  return new VerificationContext(tx, view);
};

/**
 * Verify with js-bitcoinkernel's consensus interpreter.
 * Native loading and API errors deliberately propagate to the caller.
 * @returns {Boolean}
 */

exports.verify = function verify(input, witness, output, tx, index, value, flags, context) {
  assert(tx && Array.isArray(tx.inputs), 'Transaction is required.');
  assert((index >>> 0) === index && index < tx.inputs.length,
    'Input does not exist.');
  assert(Number.isSafeInteger(value), 'Coin value must be a safe integer.');

  // Script.verify accepts scripts separately from the signing transaction.
  // Preserve that API without mutating the caller or using its cached bytes
  // when the supplied input script or witness differs.
  const current = tx.inputs[index];

  if (current.script !== input || current.witness !== witness) {
    tx = tx.clone();
    tx.inputs[index].script = input;
    tx.inputs[index].witness = witness;
    tx.refresh();
  }

  if (context && context.tx === tx)
    return context.verify(output, index, value, flags);

  let view = context ? context.view : null;

  if ((flags & common.flags.VERIFY_TAPROOT) && !view) {
    assert(tx.inputs.length === 1,
      'Taproot verification requires the coin view for every input.');

    // A single-input transaction has no other spent outputs to look up.
    view = {getOutput: () => ({script: output, value})};
  }

  context = exports.createContext(tx, view);

  try {
    return context.verify(output, index, value, flags);
  } finally {
    context.dispose();
  }
};
