/*!
 * sanity.js - transaction sanity diagnostics for bcoin
 * Copyright (c) 2014-2015, Fedor Indutny (MIT License)
 * Copyright (c) 2014-2017, Christopher Jeffrey (MIT License).
 * https://github.com/bcoin-org/bcoin
 */

'use strict';

const {BufferSet} = require('buffer-map');
const consensus = require('../protocol/consensus');

/**
 * Check structure before native serialization and parsing.
 * An empty input count can be mistaken for a witness marker by the kernel's
 * parser. Reject oversized data before allocating or parsing its bytes.
 * @param {TX} tx
 * @returns {Array?} [false, reason, score], or null when structure passes.
 */

exports.checkStructure = function checkStructure(tx) {
  if (tx.inputs.length === 0)
    return [false, 'bad-txns-vin-empty', 100];

  if (tx.outputs.length === 0)
    return [false, 'bad-txns-vout-empty', 100];

  // Use current fields, including when a caller has cached older bytes.
  if (tx.getNormalSizes().size > consensus.MAX_BLOCK_SIZE)
    return [false, 'bad-txns-oversize', 100];

  return null;
};

/**
 * Identify the reason for a general kernel consensus rejection.
 * These checks only explain a rejection; they do not decide acceptance.
 * An unrecognized failure must never override the kernel's rejection.
 * @param {TX} tx
 * @returns {Array} [valid, reason, score]
 */

exports.diagnose = function diagnose(tx) {
  const structural = exports.checkStructure(tx);

  if (structural)
    return structural;

  let total = 0;

  for (const output of tx.outputs) {
    if (output.value < 0)
      return [false, 'bad-txns-vout-negative', 100];

    if (output.value > consensus.MAX_MONEY)
      return [false, 'bad-txns-vout-toolarge', 100];

    total += output.value;

    if (total < 0 || total > consensus.MAX_MONEY)
      return [false, 'bad-txns-txouttotal-toolarge', 100];
  }

  const prevout = new BufferSet();

  for (const input of tx.inputs) {
    const key = input.prevout.toKey();

    if (prevout.has(key))
      return [false, 'bad-txns-inputs-duplicate', 100];

    prevout.add(key);
  }

  if (tx.isCoinbase()) {
    const size = tx.inputs[0].script.getSize();
    if (size < 2 || size > 100)
      return [false, 'bad-cb-length', 100];
  } else {
    for (const input of tx.inputs) {
      if (input.prevout.isNull())
        return [false, 'bad-txns-prevout-null', 10];
    }
  }

  return [true, 'valid', 0];
};
