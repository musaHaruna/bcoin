'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const methods = require('./rpc');
const allowed = new Map(methods.map(method => [method.name, method]));
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']]
]);

/** Local-only bridge. The injected node owns the native kernel and credentials. */
function createDashboard(node, options = {}) {
  let ready = false;
  let phase = 'Opening node';
  let lastError = null;
  let snapshot = null;
  let timer = null;
  let pending = null;
  let closed = false;
  let activeRPC = false;
  const clients = new Set();
  const interval = options.interval || 2000;
  const call = (method, params = []) => node.rpc.execute({method, params});
  const catalog = methods.map(method => ({...method, usage: method.name}));

  function publish() {
    const event = `data: ${JSON.stringify(snapshot)}\n\n`;
    for (const res of clients) {
      // A stalled client must not accumulate an unbounded event queue.
      if (!res.write(event))
        res.destroy();
    }
  }

  async function collect() {
    try {
      const next = {network: node.network.type, ready, phase,
        error: lastError, updated: new Date().toISOString()};
      if (ready) {
        const [chain, network, mempool, peers, traffic] = await Promise.all([
          call('getblockchaininfo'), call('getnetworkinfo'),
          call('getmempoolinfo'), call('getpeerinfo'), call('getnettotals')
        ]);
        const blocks = [];
        // Walk the captured tip's ancestors: a reorg cannot mix two chains.
        let hash = chain.bestblockhash;
        for (let i = 0; i < 10 && hash; i++) {
          const header = await call('getblockheader', [hash, true]);
          blocks.push(header);
          hash = header.previousblockhash;
        }
        Object.assign(next, {chain, networkInfo: network, mempool, peers,
          traffic, blocks, synced: node.chain.synced,
          phase: node.chain.synced ? 'Synchronized' : 'Synchronizing'});
      }
      snapshot = next;
    } catch (err) {
      snapshot = {...snapshot, ready, phase: 'Status unavailable',
        error: err.message, updated: new Date().toISOString()};
    }
    publish();
    return snapshot;
  }

  function refresh() {
    if (!pending)
      pending = collect().finally(() => { pending = null; });
    return pending;
  }

  function json(res, status, data) {
    res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
    res.end(JSON.stringify(data));
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const port = server.address().port;
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    const origin = req.headers.origin;
    if (!hosts.includes(req.headers.host)
        || (origin && origin !== `http://${req.headers.host}`)
        || req.headers['sec-fetch-site'] === 'cross-site') {
      json(res, 403, {error: 'Only same-origin localhost access is allowed.'});
      return;
    }
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === 'GET' && assets.has(url.pathname)) {
      const [file, type] = assets.get(url.pathname);
      const data = await fs.promises.readFile(path.join(__dirname, file));
      res.writeHead(200, {'Content-Type': type});
      res.end(data);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/methods') {
      json(res, 200, catalog);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      json(res, 200, snapshot || await refresh());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      if (clients.size >= 16) {
        json(res, 503, {error: 'Too many live connections.'});
        return;
      }
      res.writeHead(200, {'Content-Type': 'text/event-stream',
        Connection: 'keep-alive'});
      res.write('retry: 2000\n\n');
      clients.add(res);
      res.on('close', () => clients.delete(res));
      if (snapshot)
        res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
      return;
    }
    if (req.method !== 'POST' || url.pathname !== '/api/rpc') {
      json(res, 404, {error: 'Not found.'});
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      json(res, 415, {error: 'Use application/json.'});
      return;
    }
    if (!ready) {
      json(res, 503, {error: 'Node is not ready.'});
      return;
    }
    if (activeRPC) {
      json(res, 429, {error: 'Another RPC is running. Retry when it finishes.'});
      return;
    }
    activeRPC = true;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) {
          json(res, 413, {error: 'RPC body exceeds 16 MiB.'});
          return;
        }
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (e) {
        json(res, 400, {error: 'Invalid JSON.'});
        return;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)
          || typeof body.method !== 'string' || !Array.isArray(body.params)) {
        json(res, 400, {error: 'Expected {method: string, params: array}.'});
        return;
      }
      const method = allowed.get(body.method);
      if (!method) {
        json(res, 403, {error: 'RPC is outside blockchain/network dashboard scope.'});
        return;
      }
      if (method.unavailable) {
        json(res, 422, {error: method.unavailable});
        return;
      }
      if (method.mutating && body.confirm !== body.method) {
        json(res, 409, {error: 'Explicit command confirmation is required.'});
        return;
      }
      const result = await call(body.method, body.params);
      json(res, 200, {result: result === undefined ? null : result});
    } catch (err) {
      if (!res.headersSent)
        json(res, 400, {error: err.message, code: node.rpc.getCode(err)});
    } finally {
      activeRPC = false;
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(err => {
      if (!res.headersSent)
        json(res, 500, {error: err.message});
      else
        res.destroy();
    });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  return {
    server,
    async open(port = 8080) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      await refresh();
      timer = setInterval(() => refresh(), interval);
      return `http://127.0.0.1:${server.address().port}`;
    },
    async setReady() {
      for (const method of catalog) {
        try {
          await node.rpc.execute({method: method.name, params: []}, true);
        } catch (err) {
          method.usage = err.message;
        }
      }
      ready = true;
      lastError = null;
      return refresh();
    },
    async setError(err) {
      lastError = err.message;
      phase = 'Node error';
      return refresh();
    },
    refresh,
    async close() {
      if (closed)
        return;
      closed = true;
      clearInterval(timer);
      if (pending)
        await pending;
      for (const res of clients)
        res.end();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

module.exports = createDashboard;
