'use strict';

const $ = id => document.getElementById(id);
let methods = [];
let ready = false;
let busy = false;
let lastEvent = 0;
let catalogReady = false;
const number = value => Number(value).toLocaleString();
const date = seconds => new Date(seconds * 1000).toLocaleString();
const selected = () => methods.find(method => method.name === $('method').value);

function runState() {
  const method = selected();
  $('run').disabled = !ready || busy || !method || !!method.unavailable
    || (method.mutating && !$('confirm').checked);
}

function showMethod() {
  const method = selected();
  if (!method)
    return;
  $('kind').textContent = method.unavailable ? 'Unavailable'
    : method.mutating ? 'Changes node state' : 'Query';
  $('usage').textContent = method.usage;
  $('note').textContent = method.unavailable || method.note || '';
  $('note').hidden = !$('note').textContent;
  $('confirm-row').hidden = !method.mutating || !!method.unavailable;
  $('confirm').checked = false;
  $('params').value = '[]';
  $('run').textContent = method.mutating ? 'Run command' : 'Run query';
  runState();
}

function chooseCategory(preferred) {
  const group = $('category').value;
  $('method').replaceChildren(...methods.filter(method => method.group === group)
    .map(method => new Option(method.name + (method.unavailable ? ' · unavailable' : ''), method.name)));
  if (preferred)
    $('method').value = preferred;
  showMethod();
}

async function loadMethods() {
  const res = await fetch('/api/methods');
  if (!res.ok)
    throw new Error('Could not load the RPC catalog.');
  const previous = $('method').value;
  methods = await res.json();
  const group = $('category').value;
  $('category').replaceChildren(...[...new Set(methods.map(method => method.group))]
    .map(name => new Option(name, name)));
  if (group)
    $('category').value = group;
  $('category').disabled = false;
  $('method').disabled = false;
  $('method-count').textContent = `${methods.length} commands`;
  chooseCategory(previous || 'getblockchaininfo');
}

function inspect(name, params) {
  const method = methods.find(item => item.name === name);
  if (!method)
    return;
  $('category').value = method.group;
  chooseCategory(name);
  $('params').value = JSON.stringify(params);
  $('console').scrollIntoView({behavior: 'smooth'});
  $('run').focus();
}

function cell(value) {
  const td = document.createElement('td');
  td.textContent = value;
  return td;
}

function render(data) {
  lastEvent = Date.now();
  ready = data.ready;
  $('network').textContent = data.network || 'Unknown network';
  $('phase').textContent = data.phase;
  $('updated').textContent = `Updated ${new Date(data.updated).toLocaleTimeString()}`;
  $('error').textContent = data.error || '';
  $('error').hidden = !data.error;
  runState();
  if (ready && !catalogReady) {
    catalogReady = true;
    loadMethods().catch(err => { catalogReady = false; showError(err); });
  }
  if (!data.chain)
    return;
  $('height').textContent = number(data.chain.blocks);
  $('tiptime').textContent = data.blocks.length ? date(data.blocks[0].time) : '—';
  const progress = Math.max(0, Math.min(1, data.chain.verificationprogress));
  $('progress').textContent = `${(progress * 100).toFixed(2)}%`;
  $('progressbar').value = progress;
  $('connections').textContent = number(data.networkInfo.connections);
  $('traffic').textContent = `↓ ${(data.traffic.totalbytesrecv / 1048576).toFixed(1)} MiB · ↑ ${(data.traffic.totalbytessent / 1048576).toFixed(1)} MiB (current peers)`;
  $('mempool').textContent = number(data.mempool.size);
  $('blocks').replaceChildren(...data.blocks.map(block => {
    const row = document.createElement('tr');
    const hash = cell('');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'hash';
    button.textContent = block.hash;
    button.title = `Inspect block ${block.height}: ${block.hash}`;
    button.addEventListener('click', () => inspect('getblock', [block.hash, true]));
    hash.append(button);
    row.append(cell(number(block.height)), hash, cell(date(block.time)));
    return row;
  }));
  $('peers').replaceChildren(...data.peers.map(peer => {
    const row = document.createElement('tr');
    row.append(cell(peer.addr), cell(peer.subver), cell(peer.inbound ? 'Inbound' : 'Outbound'),
      cell(number(peer.startingheight)), cell(peer.pingtime == null ? '—' : `${(peer.pingtime * 1000).toFixed(0)} ms`));
    return row;
  }));
  if (!data.peers.length) {
    const row = document.createElement('tr');
    const empty = cell('No peers connected yet.');
    empty.colSpan = 5;
    row.append(empty);
    $('peers').append(row);
  }
}

function showError(err) {
  $('error').textContent = err.message;
  $('error').hidden = false;
}

$('category').addEventListener('change', () => chooseCategory());
$('method').addEventListener('change', showMethod);
$('confirm').addEventListener('change', runState);
$('inspect-peers').addEventListener('click', () => inspect('getpeerinfo', []));
$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('result').textContent);
    $('request-state').textContent = 'Result copied.';
  } catch (err) {
    $('request-state').textContent = 'Copy unavailable; select the result text to copy.';
  }
});
$('rpc-form').addEventListener('submit', async event => {
  event.preventDefault();
  const method = selected();
  if ($('run').disabled || !method)
    return;
  try {
    const params = JSON.parse($('params').value);
    if (!Array.isArray(params))
      throw new Error('Parameters must be a JSON array, for example [100].');
    busy = true;
    runState();
    $('request-state').textContent = `Running ${method.name}…`;
    const res = await fetch('/api/rpc', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({method: method.name, params,
        confirm: method.mutating ? method.name : undefined})
    });
    const data = await res.json();
    $('result').textContent = JSON.stringify(data, null, 2);
    $('request-state').textContent = `${method.name}: ${res.ok ? 'complete' : 'failed'}`;
  } catch (err) {
    $('result').textContent = err.message;
    $('request-state').textContent = 'Request failed.';
  } finally {
    busy = false;
    $('confirm').checked = false;
    runState();
  }
});

loadMethods().catch(showError);
const events = new EventSource('/api/events');
events.onmessage = event => {
  try { render(JSON.parse(event.data)); } catch (err) { showError(err); }
};
events.onerror = () => {
  ready = false;
  runState();
  $('phase').textContent = 'Connection lost · reconnecting';
};
setInterval(() => {
  if (lastEvent && Date.now() - lastEvent > 10000) {
    ready = false;
    runState();
    $('phase').textContent = 'Waiting for node · data may be stale';
  }
}, 2000);
