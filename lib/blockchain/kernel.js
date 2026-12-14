/*!
 * kernel.js - native chainstate ownership for bcoin
 * Copyright (c) 2026, Bcoin Developers (MIT License).
 */

'use strict';

const assert = require('bsert');
const fs = require('bfile');
const {tmpdir} = require('os');
const path = require('path');
const Network = require('../protocol/network');

let binding = null;

/**
 * Own the native consensus chainstate. Bcoin maintains application indexes
 * separately and follows this manager's active chain after processing.
 * @private
 */

class KernelChainstate {
  constructor(options) {
    this.network = Network.get(options.network);
    this.memory = options.memory !== false;
    this.location = options.location ? path.resolve(options.location) : null;
    this.temporary = null;
    this.context = null;
    this.manager = null;
    this.callbackError = null;
    this.checked = [];
  }

  async open() {
    assert(!this.manager && !this.context,
      'Kernel chainstate is already open.');

    if (!binding)
      binding = require('js-bitcoinkernel');

    const types = {
      main: binding.ChainType.MAINNET,
      testnet: binding.ChainType.TESTNET,
      signet: binding.ChainType.SIGNET,
      regtest: binding.ChainType.REGTEST
    };
    const type = types[this.network.type];

    assert(type != null,
      `Kernel chainstate does not support network: ${this.network.type}.`);

    this.callbackError = null;
    this.checked = [];

    try {
      if (this.memory) {
        // The kernel's database memory options do not cover raw block files.
        this.temporary = await fs.mkdtemp(path.join(tmpdir(), 'bcoin-kernel-'));
        this.location = this.temporary;
      } else {
        assert(this.location, 'Kernel chainstate directory is required.');
        await fs.mkdirp(this.location);
      }

      const blocks = path.join(this.location, 'blocks');
      await fs.mkdirp(blocks);
      this.createContext(type);

      const options = new binding.ChainstateManagerOptions(this.context,
        this.location, blocks);

      try {
        // Synchronous callbacks must remain on the calling JavaScript thread.
        options.setWorkerThreadsNum(0);
        options.setDatabaseCacheBytes(8 << 20);
        options.updateBlockTreeDbInMemory(this.memory);
        options.updateChainstateDbInMemory(this.memory);
        this.manager = new binding.ChainstateManager(options);
      } finally {
        options.dispose();
      }

      this.checkCallbacks();

      if (this.manager.getActiveChain().height < 0) {
        if (!this.manager.importBlocks([]))
          throw new Error('Kernel chainstate initialization failed.');
      }

      this.checkCallbacks();
      assert(this.getTip(), 'Kernel chainstate did not load genesis.');
      this.checked = [];
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  createContext(type) {
    const params = new binding.ChainParameters(type);
    let options = null;

    try {
      options = new binding.ContextOptions();
      options.set_chainparams(params);
      options.set_notifications(new binding.NotificationInterfaceCallbacks({
        flush_error: message => this.capture(() => {
          throw new Error(`Kernel chainstate flush failed: ${message}`);
        }),
        fatal_error: message => this.capture(() => {
          throw new Error(`Kernel chainstate failed: ${message}`);
        })
      }));
      const callbacks = new binding.ValidationInterfaceCallbacks({
        block_checked: (block, state) => this.capture(() => {
          const hash = block.blockHash;

          try {
            this.checked.push({
              hash: Buffer.from(hash.toBytes()),
              mode: state.validationMode,
              result: state.blockValidationResult
            });
          } finally {
            hash.dispose();
          }
        })
      });
      options.set_validation_interface(callbacks);
      this.context = new binding.Context(options);
    } finally {
      try {
        if (options)
          options.dispose();
      } finally {
        params.dispose();
      }
    }
  }

  capture(callback) {
    try {
      callback();
    } catch (err) {
      // Do not unwind through a native callback. Fail the operation after the
      // native call returns, and refuse further operations on this manager.
      if (!this.callbackError)
        this.callbackError = err;
    }
  }

  checkCallbacks() {
    if (this.callbackError)
      throw this.callbackError;
  }

  assertOpen() {
    assert(this.manager, 'Kernel chainstate is not open.');
    this.checkCallbacks();
  }

  /**
   * Process and persist a block. An invalid ancestor also rejects the
   * candidate. A null mode means it has not been contextually checked.
   */

  process(block) {
    this.assertOpen();
    this.checked = [];

    const raw = Buffer.isBuffer(block) ? block : block.toRaw();
    let native;

    try {
      native = binding.Block.fromBytes(raw);
    } catch (err) {
      // This exact wrapper error means decoding failed before processBlock
      // could mutate chainstate. Other failures remain operational errors.
      if (err.message === 'Failed to create Block from raw bytes')
        err.code = 'KERNEL_BLOCK_ENCODING';
      throw err;
    }

    let hash = null;
    let isNew = false;
    let failure = null;

    try {
      const blockHash = native.blockHash;

      try {
        hash = Buffer.from(blockHash.toBytes());
      } finally {
        blockHash.dispose();
      }

      try {
        isNew = this.manager.processBlock(native);
      } catch (err) {
        failure = err;
      }
    } finally {
      native.dispose();
    }

    this.checkCallbacks();

    let state = null;

    for (const checked of this.checked) {
      if (checked.mode !== binding.ValidationMode.VALID
          && checked.mode !== binding.ValidationMode.INVALID) {
        throw new Error('Kernel block validation encountered '
          + 'an internal error.');
      }

      if (checked.hash.equals(hash))
        state = checked;
    }

    // Activating a winning fork can reject one of its earlier blocks before
    // reaching this candidate. Do not report that descendant as acceptable.
    if (!state || state.mode !== binding.ValidationMode.INVALID) {
      for (const checked of this.checked) {
        if (checked.mode !== binding.ValidationMode.INVALID)
          continue;

        const candidate = this.nativeEntry(hash);
        const ancestor = this.nativeEntry(checked.hash);

        if (candidate && ancestor && ancestor.height <= candidate.height
            && candidate.getAncestor(ancestor.height).equals(ancestor)) {
          state = checked;
          break;
        }
      }
    }

    if (failure) {
      if (!(failure instanceof binding.ProcessBlockException)
          || !state || state.mode !== binding.ValidationMode.INVALID) {
        throw failure;
      }
    }

    return {
      isNew,
      mode: state ? state.mode : null,
      result: state ? state.result : null
    };
  }

  processHeader(header) {
    this.assertOpen();
    const raw = Buffer.isBuffer(header) ? header : header.toHead();
    assert(raw.length === 80, 'Block header must contain exactly 80 bytes.');
    const native = binding.BlockHeader.fromBytes(raw);
    let state = null;

    try {
      state = this.manager.processBlockHeader(native);
      this.checkCallbacks();
      const mode = state.validationMode;
      const result = state.blockValidationResult;

      if (mode !== binding.ValidationMode.VALID
          && mode !== binding.ValidationMode.INVALID) {
        throw new Error('Kernel header validation encountered an error.');
      }

      return {mode, result};
    } finally {
      try {
        if (state)
          state.dispose();
      } finally {
        native.dispose();
      }
    }
  }

  getTip() {
    this.assertOpen();
    const chain = this.manager.getActiveChain();

    if (chain.height < 0)
      return null;

    return copyEntry(chain.blockTreeEntries.get(chain.height));
  }

  getHash(height) {
    this.assertOpen();
    const chain = this.manager.getActiveChain();

    if (!Number.isSafeInteger(height) || height < 0 || height > chain.height)
      return null;

    return Buffer.from(chain.blockTreeEntries.get(height).blockHash.toBytes());
  }

  nativeEntry(hash) {
    const native = binding.BlockHash.fromBytes(hash);

    try {
      const entries = this.manager.blockTreeEntries;
      return entries.has(native) ? entries.get(native) : null;
    } finally {
      native.dispose();
    }
  }

  getEntry(hash) {
    this.assertOpen();
    const entry = this.nativeEntry(hash);
    return entry ? copyEntry(entry) : null;
  }

  getBlock(hash) {
    this.assertOpen();
    const entry = this.nativeEntry(hash);

    if (!entry)
      return null;

    const block = this.manager.blocks.get(entry);

    try {
      return Buffer.from(block.toBytes());
    } finally {
      block.dispose();
    }
  }

  async close() {
    const manager = this.manager;
    const context = this.context;
    const temporary = this.temporary;
    const callbackError = this.callbackError;
    this.manager = null;
    this.context = null;
    this.temporary = null;

    try {
      try {
        if (manager)
          manager.dispose();
      } finally {
        if (context)
          context.dispose();
      }
    } finally {
      if (temporary)
        await fs.rimraf(temporary);
    }

    if (this.callbackError !== callbackError)
      this.checkCallbacks();
  }
}

function copyEntry(entry) {
  return {hash: Buffer.from(entry.blockHash.toBytes()), height: entry.height};
}

module.exports = KernelChainstate;
