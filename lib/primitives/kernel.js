/*!
 * kernel.js - native transaction operations for bcoin
 * Copyright (c) 2026, Bcoin Developers (MIT License).
 */

'use strict';

const bio = require('bufio');
const hash256 = require('bcrypto/lib/hash256');
const sanity = require('./sanity');

let binding = null;

function getBinding() {
  if (!binding)
    binding = require('js-bitcoinkernel');

  return binding;
}

/**
 * Read an identifier, copying its bytes before releasing native memory.
 * Empty-input templates need bcoin's encoding: the native parser can mistake
 * their output count for witness flags. They cannot pass checkSanity().
 * @param {TX} tx
 * @param {Boolean} witness
 * @returns {Buffer}
 */

exports.hash = function hash(tx, witness = false) {
  const raw = witness ? tx.toRaw() : tx.toNormal();

  if (tx.inputs.length === 0)
    return hash256.digest(raw);

  const {Transaction} = getBinding();
  const transaction = new Transaction(raw);

  try {
    const id = witness ? transaction.wtxid : transaction.txid;
    return Buffer.from(id.toBytes());
  } finally {
    transaction.dispose();
  }
};

/**
 * Parse with the kernel, then copy its accepted bytes into bcoin objects.
 * The native parser accepts a prefix and enforces canonical serialization.
 * The field reader supplies its length without native per-field calls or
 * reserialization, leaving the rest of a block/packet unread.
 * @param {TX} tx
 * @param {BufferReader} br
 * @param {Boolean} block
 * @returns {TX?} Null only for legacy compatibility encodings.
 */

exports.read = function read(tx, br, block) {
  const {Transaction} = getBinding();
  const start = br.offset;
  const data = br.data.subarray(start);
  let transaction;

  try {
    transaction = new Transaction(data);
  } catch (e) {
    // Bcoin also reads zero-input legacy templates and empty-witness
    // encodings, which the witness-aware native parser can reject.
    // API/setup failures must propagate, never trigger a parser fallback.
    if (data[4] === 0
        && e.message === 'Failed to parse native Transaction data') {
      return null;
    }

    throw e;
  }

  try {
    const hasWitness = transaction.hasWitness;
    const reader = bio.read(data);
    // Stage the fields so a read/hash failure cannot partially replace tx or
    // advance the caller's reader. These readers only decode application data;
    // they do not replace any kernel consensus checks.
    const fields = {mutable: tx.mutable, inputs: [], outputs: []};

    if (hasWitness)
      tx.fromWitnessReader.call(fields, reader);
    else
      tx.fromLegacyReader.call(fields, reader);

    let raw = null;
    let hash = null;
    let whash = null;

    if (!tx.mutable) {
      // endData() copies a prefix but returns the input for a whole buffer.
      // Detach that case too, so caller edits cannot change the cached bytes.
      raw = fields._raw === data ? Buffer.from(data) : fields._raw;
      hash = Buffer.from(transaction.txid.toBytes());
      whash = hasWitness
        ? Buffer.from(transaction.wtxid.toBytes()) : Buffer.from(hash);
    }

    br.seek(reader.offset);
    tx.refresh();
    tx.version = fields.version;
    tx.locktime = fields.locktime;
    tx.inputs = fields.inputs;
    tx.outputs = fields.outputs;

    if (block) {
      tx._offset = start;
      tx._block = true;
    }

    if (!tx.mutable) {
      tx._raw = raw;
      tx._size = raw.length;
      tx._witness = fields._witness;
      tx._hash = hash;
      tx._whash = whash;
    }

    return tx;
  } finally {
    transaction.dispose();
  }
};

/**
 * Run context-free consensus checks. Bcoin diagnoses general rejections;
 * it can never override the kernel's rejection with an acceptance.
 * @param {TX} tx
 * @returns {Array} [valid, reason, score]
 */

exports.checkSanity = function checkSanity(tx) {
  const structural = sanity.checkStructure(tx);

  if (structural)
    return structural;

  const {Transaction, ValidationMode} = getBinding();
  // CheckTransaction does not use witness data. Serialize current fields,
  // including when callers have cached bytes from before an edit.
  const transaction = new Transaction(tx.frameNormal().data);
  let state = null;

  try {
    state = transaction.check();

    switch (state.validationMode) {
      case ValidationMode.VALID:
        return [true, 'valid', 0];
      case ValidationMode.INVALID: {
        const result = sanity.diagnose(tx);

        if (!result[0])
          return result;

        return [false, 'bad-txns-consensus', 100];
      }
      default:
        throw new Error('Kernel transaction validation failed '
          + `(mode ${state.validationMode}).`);
    }
  } finally {
    try {
      if (state)
        state.dispose();
    } finally {
      transaction.dispose();
    }
  }
};
