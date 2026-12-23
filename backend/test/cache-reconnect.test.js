import assert from 'node:assert/strict';
import net from 'node:net';
import { after, afterEach, before, test } from 'node:test';

// src/cache.js across a Valkey restart. A fake server stands in for Valkey, so the test decides
// how long it answers LOADING and what its data and run_id are; no container is needed.
const LOADING = '-LOADING Valkey is loading the dataset in memory\r\n';
const bulk = (value) => (value == null ? '$-1\r\n' : '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n');

const store = new Map();
const sockets = new Set();
let runId = 'aaa1';
let refusals = 0;
let server;
let port;
let cache;

function reply([name, ...args]) {
  const command = name.toUpperCase();
  if (command === 'CLIENT') return '+OK\r\n';
  if (refusals > 0) { refusals -= 1; return LOADING; }
  if (command === 'PING') return '+PONG\r\n';
  if (command === 'INFO') return bulk('# Server\r\nrun_id:' + runId + '\r\ntcp_port:6379\r\n');
  if (command === 'GET') return bulk(store.get(args[0]));
  if (command === 'SET') {
    if (args.includes('NX') && store.has(args[0])) return bulk(null);
    store.set(args[0], args[1]);
    return '+OK\r\n';
  }
  if (command === 'INCR') {
    store.set(args[0], String(Number(store.get(args[0]) || 0) + 1));
    return ':' + store.get(args[0]) + '\r\n';
  }
  return '-ERR unexpected command ' + command + '\r\n';
}

function listen(onPort = 0) {
  return new Promise((resolve) => {
    server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      let pending = '';
      socket.on('data', (chunk) => {
        pending += chunk;
        for (;;) {
          const lines = pending.split('\r\n');
          const count = Number(lines[0].slice(1));
          // "*N", then a "$length" and a value line per argument, then the rest.
          if (!pending || lines.length < 2 + (count * 2)) return;
          const args = Array.from({ length: count }, (_, index) => lines[2 + (index * 2)]);
          pending = lines.slice(1 + (count * 2)).join('\r\n');
          socket.write(reply(args));
        }
      });
    });
    server.listen(onPort, '127.0.0.1', () => resolve(server.address().port));
  });
}

function stop() {
  for (const socket of sockets) socket.destroy();
  return new Promise((resolve) => { server.close(() => resolve()); });
}

async function waitFor(probe, message) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out: ' + message);
}

const connected = () => waitFor(
  () => cache.redisHealth().then((health) => health.ok, () => false),
  'connected to the fake Valkey'
);

before(async () => {
  port = await listen();
  process.env.REDIS_URL = 'redis://127.0.0.1:' + port;
  cache = await import('../src/cache.js');
});

afterEach(async () => {
  await cache.closeCache();
  store.clear();
  refusals = 0;
});

after(stop);

test('a live process starts a new cache version even when the restarted Valkey is still LOADING', async () => {
  store.set('catalog:version', '5');
  store.set('catalog:run_id', runId);
  await connected();
  assert.equal(await cache.cacheVersion(), '5');

  await stop();
  runId = 'bbb2';
  refusals = 6;
  await listen(port);

  await waitFor(() => store.get('catalog:run_id') === 'bbb2', 'the new run_id is recorded');
  assert.equal(store.get('catalog:version'), '6');
});

test('a new process starts a new cache version when Valkey restarted since the last one', async () => {
  // A host crash: Valkey came back on an older snapshot before this process first connected.
  store.set('catalog:version', '5');
  store.set('catalog:run_id', 'ccc3');
  refusals = 3;
  await connected();

  await waitFor(() => store.get('catalog:run_id') === runId, 'the new run_id is recorded');
  assert.equal(store.get('catalog:version'), '6');
});

test('a new process keeps the cache of a Valkey that did not restart', async () => {
  store.set('catalog:version', '5');
  store.set('catalog:run_id', runId);
  await connected();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await cache.cacheVersion(), '5');
});
