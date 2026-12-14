/*!
 * kernel-block.js - native block operations for bcoin
 * Copyright (c) 2026, Bcoin Developers (MIT License).
 */

'use strict';

const bio = require('bufio');
const consensus = require('../protocol/consensus');
const sanity = require('./sanity');

let binding = null;

function getBinding() {
  if (!binding)
    binding = require('js-bitcoinkernel');

  return binding;
}

/**
 * Hash a header and release both independent native allocations.
 * @param {AbstractBlock} block
 * @returns {Buffer}
 */

exports.hash = function hash(block) {
  const {BlockHeader} = getBinding();
  const header = BlockHeader.fromBytes(block.toHead());
  let id = null;

  try {
    id = header.blockHash;
    return Buffer.from(id.toBytes());
  } finally {
    try {
      if (id)
        id.dispose();
    } finally {
      header.dispose();
    }
  }
};

/**
 * Decode exactly one header without consuming the following block data.
 * @param {AbstractBlock} block
 * @param {BufferReader} br
 * @returns {AbstractBlock}
 */

exports.readHeader = function readHeader(block, br) {
  const {BlockHeader} = getBinding();
  const data = br.data.subarray(br.offset, br.offset + 80);
  const header = BlockHeader.fromBytes(data);

  try {
    block.version = header.version >>> 0;
    block.prevBlock = Buffer.from(header.prevHash.toBytes());
    block.merkleRoot = Buffer.from(header.merkleRoot);
    block.time = header.timestamp.getTime() / 1000;
    block.bits = header.bits;
    block.nonce = header.nonce;
    br.seek(80);
    return block;
  } finally {
    header.dispose();
  }
};

/**
 * Validate the block body with the kernel. PoW remains a separate header
 * check: this API deliberately accepts bodies whose header has not been mined.
 * @param {Block} block
 * @returns {Array} [valid, reason, score]
 */

exports.checkBody = function checkBody(block) {
  if (block.txs.length === 0 || block.txs.length > consensus.MAX_BLOCK_SIZE)
    return [false, 'bad-blk-length', 100];

  let size = 80 + bio.encoding.sizeVarint(block.txs.length);
  let emptyInputs = false;

  // Bound allocations and use current fields rather than cached bytes.
  for (const tx of block.txs) {
    size += tx.getNormalSizes().size;
    emptyInputs = emptyInputs || tx.inputs.length === 0;

    if (size > consensus.MAX_BLOCK_SIZE)
      return [false, 'bad-blk-length', 100];
  }

  // The native parser can mistake a zero-input legacy encoding for witness
  // flags. Such transactions are invalid regardless of their other fields.
  if (emptyInputs)
    return exports.diagnose(block);

  const {Block, ChainParameters, ChainType, BlockCheckFlags, ValidationMode} =
    getBinding();
  const bw = bio.write(size);
  block.writeHead(bw);
  bw.writeVarint(block.txs.length);

  // CheckBlock's context-free body rules do not inspect witness data.
  for (const tx of block.txs)
    tx.writeNormal(bw);

  const native = Block.fromBytes(bw.render());
  let params = null;
  let state = null;

  try {
    // With PoW disabled these body rules are identical across networks.
    params = new ChainParameters(ChainType.MAINNET);
    state = native.check(params.consensusParams, BlockCheckFlags.MERKLE);

    switch (state.validationMode) {
      case ValidationMode.VALID:
        return [true, 'valid', 0];
      case ValidationMode.INVALID: {
        const result = exports.diagnose(block);

        if (!result[0])
          return result;

        return [false, 'bad-blk-consensus', 100];
      }
      default:
        throw new Error('Kernel block validation failed '
          + `(mode ${state.validationMode}).`);
    }
  } finally {
    try {
      if (state)
        state.dispose();
    } finally {
      try {
        if (params)
          params.dispose();
      } finally {
        native.dispose();
      }
    }
  }
};

/**
 * Explain a general native rejection using bcoin's existing reason ordering.
 * This function must never turn native rejection into acceptance.
 * @param {Block} block
 * @returns {Array} [valid, reason, score]
 */

exports.diagnose = function diagnose(block) {
  if (block.txs.length === 0 || !block.txs[0].isCoinbase())
    return [false, 'bad-cb-missing', 100];

  const root = block.createMerkleRoot();

  if (!root)
    return [false, 'bad-txns-duplicate', 100];

  if (!block.merkleRoot.equals(root))
    return [false, 'bad-txnmrklroot', 100];

  let sigops = 0;

  for (let i = 0; i < block.txs.length; i++) {
    const tx = block.txs[i];

    if (i > 0 && tx.isCoinbase())
      return [false, 'bad-cb-multiple', 100];

    const result = sanity.diagnose(tx);

    if (!result[0])
      return result;

    sigops += tx.getLegacySigops();

    const cost = sigops * consensus.WITNESS_SCALE_FACTOR;

    if (cost > consensus.MAX_BLOCK_SIGOPS_COST)
      return [false, 'bad-blk-sigops', 100];
  }

  return [true, 'valid', 0];
};
