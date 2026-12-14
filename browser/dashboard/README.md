# Kernel node dashboard

From the bcoin checkout, run `npm run start-browser`, then open
http://127.0.0.1:8080. No browser bundling or wallet setup is needed.
The old `browser/server.js` demo is unchanged.

This starts a **separate persistent signet full node**, with native kernel
validation, transaction and basic compact-filter indexes, and no wallet plugin.
The default data directory is `~/.bcoin-browser/signet`. This is not a client
for an already running node. Initial synchronization downloads and stores blocks
in both the kernel and bcoin stores; pruning is currently unsupported.

Options are environment variables:

- `BCOIN_BROWSER_NETWORK`: `signet` (default), `regtest`, `testnet`, or `main`.
- `BCOIN_BROWSER_PORT`: local dashboard port, default `8080`.
- `BCOIN_BROWSER_PREFIX`: base data directory; bcoin appends the network name for non-main networks.

Stop with Ctrl+C. Restarting resumes from the same directory.

## How requests travel

The browser uses a same-origin HTTP bridge. The bridge invokes the running
node's `rpc.execute`; block processing uses the existing native kernel path.
The native administrative HTTP service remains authenticated on a separate,
ephemeral loopback port. Its API key is never delivered to the browser.

`GET /api/status` returns a snapshot. `GET /api/events` streams snapshots every
two seconds with EventSource, including startup, errors and reconnect support.
`GET /api/methods` lists categories, native usage strings and capability notes.
`POST /api/rpc` accepts `{ "method": "getblockhash", "params": [0] }`.
State-changing commands also require `"confirm"` equal to the method name;
the UI requires an explicit checkbox before each execution.

All blockchain, mempool and networking RPCs registered by this bcoin fork are
listed, plus transaction/proof queries, transaction relay and fee/mining
statistics. Wallet, private-key signing, mining/generation controls, node shutdown
and arbitrary RPC forwarding are excluded. Unsupported methods remain visible:

- `verifychain` is an existing placeholder and does not verify anything.
- `pruneblockchain` and `invalidateblock` cannot operate on this kernel mirror.
- `reconsiderblock` only clears bcoin's local invalid cache; it cannot reconsider
  blocks rejected by the native kernel.

The bridge rejects those four methods rather than returning misleading success.
`verifyblock` is bcoin preflight, not kernel acceptance; its current signet
limitation is shown in the catalog. Index-backed queries can lag synchronization.
UTXO serialized size/hash fields are existing placeholders. Header height equals
validated height; sync progress is bcoin's time-based estimate. Traffic counts
only currently connected peers. None of these statistics is presented as a
stronger native-kernel guarantee.

The listener binds only to `127.0.0.1`, rejects unexpected Host/Origin and
cross-site requests, requires JSON for RPC, bounds bodies and live clients,
and allows only one console RPC at a time. It has no CORS access and is intended
for a local browser, not public hosting or remote exposure.

Test with `npm run test-file -- test/browser-dashboard-test.js`.
