#!/usr/bin/env node
'use strict';

const os = require('os');
const path = require('path');
const FullNode = require('../lib/node/fullnode');
const createDashboard = require('./dashboard/server');

async function main() {
  const network = process.env.BCOIN_BROWSER_NETWORK || 'signet';
  const port = Number(process.env.BCOIN_BROWSER_PORT || 8080);
  if (!['signet', 'regtest', 'testnet', 'main'].includes(network))
    throw new Error('Unsupported BCOIN_BROWSER_NETWORK.');
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('BCOIN_BROWSER_PORT must be between 1 and 65535.');
  const prefix = process.env.BCOIN_BROWSER_PREFIX
    || path.join(os.homedir(), '.bcoin-browser');
  const node = new FullNode({
    network, prefix, memory: false, prune: false,
    workers: false, listen: false, upnp: false,
    indexTX: true, indexFilter: true,
    // The native node's administrative HTTP service stays authenticated,
    // on loopback and an ephemeral port. No key is sent to the dashboard.
    httpHost: '127.0.0.1', httpPort: 0,
    logConsole: true, logLevel: 'info'
  });
  const dashboard = createDashboard(node);
  node.on('error', err => {
    console.error(err.message);
    dashboard.setError(err).catch(console.error);
  });
  const url = await dashboard.open(port);
  console.log(`Kernel dashboard: ${url} (${network})`);
  console.log(`Node data: ${node.config.prefix}`);
  let nodeOpened = false;
  let stopping = false;
  async function stop() {
    if (stopping)
      return;
    stopping = true;
    await dashboard.close();
    if (nodeOpened)
      await node.close();
  }
  // Do not close partially opened resources concurrently with startup.
  const startup = (async () => {
    await node.ensure();
    await node.open();
    nodeOpened = true;
    await node.connect();
    node.startSync();
    await dashboard.setReady();
  })();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      startup.catch(() => {}).then(stop).catch(console.error);
    });
  }
  try {
    await startup;
  } catch (err) {
    console.error(err.stack);
    await stop();
    // A failed native open can leave partially initialized resources.
    // Exit the CLI so their handles and database locks are released.
    process.exit(1);
  }
}

if (require.main === module)
  main().catch(err => { console.error(err.stack); process.exitCode = 1; });
