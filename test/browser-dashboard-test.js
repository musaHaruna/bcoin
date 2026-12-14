/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */
'use strict';

const assert = require('bsert');
const fs = require('fs');
const http = require('http');
const {spawn} = require('child_process');
const {once} = require('events');
const os = require('os');
const path = require('path');
const FullNode = require('../lib/node/fullnode');
const createDashboard = require('../browser/dashboard/server');
const methods = require('../browser/dashboard/rpc');

describe('Kernel browser dashboard', function() {
  this.timeout(30000);
  let node, dashboard, url, prefix;
  async function rpc(method, params = [], extra = {}) {
    const response = await fetch(`${url}/api/rpc`, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({method, params, ...extra})
    });
    return {status: response.status, body: await response.json()};
  }
  before(async () => {
    prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'bcoin-dashboard-test-'));
    node = new FullNode({network: 'regtest', memory: true, prefix,
      httpHost: '127.0.0.1', httpPort: 0, listen: false,
      workers: false, indexTX: true, indexFilter: true});
    node.on('error', () => {});
    dashboard = createDashboard(node, {interval: 50});
    url = await dashboard.open(0);
  });
  after(async () => {
    if (dashboard)
      await dashboard.close();
    if (node && node.opened)
      await node.close();
    if (prefix)
      fs.rmSync(prefix, {recursive: true, force: true});
  });
  it('serves startup status and static assets without exposing credentials', async () => {
    const status = await (await fetch(`${url}/api/status`)).json();
    assert.strictEqual(status.ready, false);
    assert.strictEqual(status.network, 'regtest');
    assert.strictEqual((await rpc('getblockcount')).status, 503);
    for (const asset of ['/', '/app.js', '/style.css']) {
      const res = await fetch(url + asset);
      assert.strictEqual(res.status, 200);
      assert(res.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
      assert((await res.text()).length > 100);
    }
    assert.strictEqual((await fetch(`${url}/rpc.js`)).status, 404);
    await node.open();
    await dashboard.setReady();
    const snapshot = await dashboard.refresh();
    assert.strictEqual(snapshot.ready, true);
    assert.strictEqual(snapshot.chain.blocks, 0);
    assert.strictEqual(snapshot.blocks.length, 1);
    assert.strictEqual(snapshot.blocks[0].hash, node.chain.tip.rhash());
    assert(!('apiKey' in snapshot));
  });
  it('covers every blockchain, mempool and network RPC registered in this fork', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../lib/node/rpc.js'), 'utf8');
    const registrations = source.slice(source.indexOf('  init() {'));
    const blockchain = registrations.slice(registrations.indexOf("this.add('getblockchaininfo'"), registrations.indexOf("this.add('getnetworkhashps'"));
    const network = registrations.slice(registrations.indexOf("this.add('getconnectioncount'"), registrations.indexOf("this.add('getrawtransaction'"));
    const names = new Set(methods.map(method => method.name));
    for (const match of (blockchain + network).matchAll(/this\.add\('([^']+)'/g))
      assert(names.has(match[1]), `Missing ${match[1]}`);
    const catalog = await (await fetch(`${url}/api/methods`)).json();
    const getblock = catalog.find(method => method.name === 'getblock');
    assert(getblock.usage.includes('hash'));
    assert(catalog.find(method => method.name === 'setban').mutating);
  });
  it('routes real queries and preserves native RPC errors', async () => {
    for (const method of ['getblockchaininfo', 'getbestblockhash', 'getblockcount',
      'getchaintips', 'getdifficulty', 'getmempoolinfo', 'getrawmempool',
      'gettxoutsetinfo', 'getnetworkinfo', 'getconnectioncount', 'getpeerinfo',
      'getnettotals', 'getaddednodeinfo', 'listbanned', 'getnodeaddresses']) {
      const response = await rpc(method);
      assert.strictEqual(response.status, 200, `${method}: ${JSON.stringify(response.body)}`);
    }
    const hash = (await rpc('getblockhash', [0])).body.result;
    assert.strictEqual(hash, node.chain.tip.rhash());
    assert.strictEqual((await rpc('getblockheader', [hash])).body.result.height, 0);
    const invalid = await rpc('getblockhash', [-1]);
    assert.strictEqual(invalid.status, 400);
    assert(typeof invalid.body.error === 'string');
    assert(typeof invalid.body.code === 'number');
  });
  it('rejects cross-origin requests, DNS rebinding and non-JSON bodies', async () => {
    for (const headers of [{Origin: 'https://example.com'}, {Host: 'evil.example'},
      {'Sec-Fetch-Site': 'cross-site'}]) {
      const status = await new Promise((resolve, reject) => {
        const request = http.get(`${url}/api/status`, {headers}, response => {
          response.resume();
          resolve(response.statusCode);
        });
        request.on('error', reject);
      });
      assert.strictEqual(status, 403, JSON.stringify(headers));
    }
    const res = await fetch(`${url}/api/rpc`, {method: 'POST', body: '{}'});
    assert.strictEqual(res.status, 415);
    const malformed = await fetch(`${url}/api/rpc`, {method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: '{'});
    assert.strictEqual(malformed.status, 400);
    assert.strictEqual((await rpc('getblockcount', {})).status, 400);
  });
  it('blocks arbitrary and unsupported commands and requires mutation confirmation', async () => {
    for (const name of ['stop', 'help', 'signrawtransaction', 'constructor', '__proto__'])
      assert.strictEqual((await rpc(name)).status, 403);
    for (const name of ['verifychain', 'pruneblockchain', 'invalidateblock', 'reconsiderblock'])
      assert.strictEqual((await rpc(name, [], {confirm: name})).status, 422);
    assert.strictEqual((await rpc('ping')).status, 409);
    assert.strictEqual((await rpc('ping', [], {confirm: 'setban'})).status, 409);
    assert.strictEqual((await rpc('ping', [], {confirm: 'ping'})).status, 200);
  });
  it('streams a block accepted by the native kernel', async () => {
    const abort = new AbortController();
    const response = await fetch(`${url}/api/events`, {signal: abort.signal});
    assert.strictEqual(response.headers.get('content-type'), 'text/event-stream');
    const reader = response.body.getReader();
    try {
      const block = await node.miner.cpu.mineBlock();
      const submitted = await rpc('submitblock', [block.toRaw().toString('hex')], {confirm: 'submitblock'});
      assert.strictEqual(submitted.status, 200);
      assert.strictEqual(submitted.body.result, null);
      let text = '';
      let found = false;
      while (!found) {
        const part = await reader.read();
        assert(!part.done);
        text += Buffer.from(part.value).toString();
        const events = text.split('\n\n');
        text = events.pop();
        for (const event of events) {
          if (!event.startsWith('data: '))
            continue;
          const status = JSON.parse(event.slice(6));
          if (status.chain && status.chain.blocks === 1) {
            assert.strictEqual(status.blocks[0].hash, block.rhash());
            assert.strictEqual(status.blocks.length, 2);
            found = true;
          }
        }
      }
    } finally {
      abort.abort();
      await reader.cancel().catch(() => {});
    }
  });
  it('initializes disk storage, shuts down cleanly and resumes through the CLI', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcoin-dashboard-cli-'));
    const reservation = http.createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    const block = await node.chain.getBlock(1);
    let child;
    let exited;
    async function stop() {
      if (!child || child.exitCode !== null)
        return;
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 5000);
      const [code] = await exited;
      clearTimeout(force);
      assert.strictEqual(code, 0);
    }
    try {
      for (let run = 0; run < 2; run++) {
        child = spawn(process.execPath, ['browser/kernel-server.js'], {
          cwd: path.join(__dirname, '..'),
          env: {...process.env, BCOIN_BROWSER_NETWORK: 'regtest',
            BCOIN_BROWSER_PREFIX: root, BCOIN_BROWSER_PORT: String(port)},
          stdio: ['ignore', 'pipe', 'pipe']
        });
        exited = once(child, 'exit');
        let log = '';
        const capture = chunk => { log = (log + chunk.toString()).slice(-8000); };
        child.stdout.on('data', capture);
        child.stderr.on('data', capture);
        const base = `http://127.0.0.1:${port}`;
        let status;
        for (let attempt = 0; attempt < 100; attempt++) {
          assert.strictEqual(child.exitCode, null, log);
          try {
            status = await (await fetch(base + '/api/status')).json();
            if (status.ready)
              break;
          } catch (e) {
            // The listener may not yet exist while Node loads the binding.
          }
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert(status && status.ready, log);
        assert.strictEqual(status.chain.blocks, run);
        if (run === 0) {
          const response = await fetch(base + '/api/rpc', {method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({method: 'submitblock',
              params: [block.toRaw().toString('hex')], confirm: 'submitblock'})});
          assert.strictEqual(response.status, 200);
          assert.strictEqual((await response.json()).result, null);
        }
        await stop();
      }
    } finally {
      await stop();
      fs.rmSync(root, {recursive: true, force: true});
    }
  });

});
