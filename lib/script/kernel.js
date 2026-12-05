/*!
 * kernel.js - native consensus script verification for bcoin
 * Copyright (c) 2026, Bcoin Developers (MIT License).
 */

'use strict';

const assert = require('bsert');

let binding = null;

/**
 * Own native transaction data for one synchronous transaction check.
 * Do not retain this context on a mutable or long-lived bcoin transaction.
 * @private
 */

class VerificationContext {
  constructor(tx) {
    this.tx = tx;
    this.transaction = null;
    this.precomputed = null;

    if (!binding)
      binding = require('js-bitcoinkernel');

    try {
      this.transaction = new binding.Transaction(tx.toRaw());
      this.precomputed = new binding.PrecomputedTransactionData(
        this.transaction);
    } catch (err) {
      this.dispose();
      throw err;
    }
  }

  verify(output, index, value, flags) {
    const script = new binding.ScriptPubkey(output.toRaw());

    try {
      return script.verify(value, this.transaction, this.precomputed,
        index, flags);
    } finally {
      script.dispose();
    }
  }

  dispose() {
    if (this.precomputed) {
      this.precomputed.dispose();
      this.precomputed = null;
    }

    if (this.transaction) {
      this.transaction.dispose();
      this.transaction = null;
    }
  }
}

exports.createContext = function createContext(tx) {
  return new VerificationContext(tx);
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

  context = exports.createContext(tx);

  try {
    return context.verify(output, index, value, flags);
  } finally {
    context.dispose();
  }
};
