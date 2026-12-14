// Backend half of the browser E2E run (scripts/e2e.sh): throwaway Postgres + Valkey, the fake
// upstream, the seeded catalog, a seeded admin account and the real API on a loopback port. It
// writes a JSON state file and then serves a tiny loopback control API that the Playwright specs
// use for the steps a browser cannot do itself (stop/start the API, rename a movie in the DB).
// SIGTERM/SIGINT tear everything down. Never points at production.
//
//   node backend/testkit/e2e-stack.js <state.json>
//
// Control API (loopback only, JSON):
//   GET  /state                       the state file content
//   POST /api/stop | /api/start       stop or restart the API on the same port and image cache
//   POST /movie/title {slug, title}   UPDATE movies.title and FLUSHDB (what a sync + invalidation does)
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '../src/auth.js';
import { startFakeUpstream } from './fakeUpstream.js';
import { SEED, seedCatalog } from './seed.js';
import { ADMIN_EMAIL, flushValkey, openTestStack, spawnApi, writeHeartbeat } from './stack.js';

export const E2E_ADMIN_PASSWORD = 'e2e-admin-password-0001';

const stateFile = process.argv[2];
if (!stateFile) {
  console.error('usage: node backend/testkit/e2e-stack.js <state.json>');
  process.exit(2);
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** A port p with p..p+count-1 all free on 127.0.0.1 (balancer + its workers). */
async function freeRange(count) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const base = 20000 + Math.floor(Math.random() * 40000);
    let ok = true;
    for (let i = 0; i < count && ok; i += 1) ok = await portFree(base + i);
    if (ok) return base;
  }
  throw new Error('no free port range of ' + count);
}

const log = (message) => console.log('[e2e-stack] ' + message);

let stack = null;
let fake = null;
let api = null;
let control = null;
let imageCacheDir = null;
let apiPort = null;
let heartbeatTimer = null;
let closing = false;

async function startApi() {
  api = await spawnApi({
    databaseUrl: stack.databaseUrl,
    redisUrl: stack.redisUrl,
    fake,
    port: apiPort,
    imageCacheDir
  });
  return api;
}

async function stopApi() {
  if (!api) return;
  const handle = api;
  api = null;
  await handle.stop();
}

async function teardown(code) {
  if (closing) return;
  closing = true;
  clearInterval(heartbeatTimer);
  const steps = [
    () => control && new Promise((resolve) => { control.closeAllConnections?.(); control.close(() => resolve()); }),
    () => stopApi(),
    () => fake?.close(),
    () => stack?.close(),
    () => imageCacheDir && rm(imageCacheDir, { recursive: true, force: true })
  ];
  for (const step of steps) {
    try { await step(); } catch (error) { console.error('[e2e-stack] teardown: ' + error.message); }
  }
  log('stopped');
  process.exit(code);
}

process.on('SIGTERM', () => void teardown(0));
process.on('SIGINT', () => void teardown(130));

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (error) { reject(error); }
    });
    request.on('error', reject);
  });
}

function reply(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(text);
}

let state = null;

async function handleControl(request, response) {
  const url = new URL(request.url || '/', 'http://control');
  try {
    if (request.method === 'GET' && url.pathname === '/state') return reply(response, 200, state);
    if (request.method === 'POST' && url.pathname === '/api/stop') {
      await stopApi();
      return reply(response, 200, { api: 'stopped' });
    }
    if (request.method === 'POST' && url.pathname === '/api/start') {
      if (!api) await startApi();
      return reply(response, 200, { api: 'running' });
    }
    if (request.method === 'POST' && url.pathname === '/movie/title') {
      const { slug, title } = await readJson(request);
      if (!slug || !title) return reply(response, 400, { error: 'slug and title required' });
      const result = await stack.pool.query('UPDATE movies SET title=$2, updated_at=now() WHERE canonical_slug=$1', [slug, title]);
      await flushValkey(stack.redisUrl);
      await writeHeartbeat(stack.redisUrl);
      return reply(response, 200, { updated: result.rowCount });
    }
    return reply(response, 404, { error: 'not found' });
  } catch (error) {
    return reply(response, 500, { error: String(error?.message || error) });
  }
}

async function main() {
  stack = await openTestStack('e2e');
  fake = await startFakeUpstream();
  log('postgres/valkey ready, fake upstream on ' + fake.httpsUrl);
  await seedCatalog(stack.pool, { imageBaseUrl: fake.imageBaseUrl });
  // The admin account is seeded directly: the UI signup budget (register limit) stays for the specs.
  await stack.pool.query('INSERT INTO users (email, password_hash) VALUES ($1, $2)', [ADMIN_EMAIL, await hashPassword(E2E_ADMIN_PASSWORD)]);
  await writeHeartbeat(stack.redisUrl);
  // No worker runs in E2E; keep /healthz green the way a live worker would.
  heartbeatTimer = setInterval(() => { writeHeartbeat(stack.redisUrl).catch(() => {}); }, 30000);

  imageCacheDir = await mkdtemp(path.join(os.tmpdir(), 'bf-test-e2e-images-'));
  const frontendPort = await freeRange(3);
  apiPort = await freeRange(1);
  await startApi();
  log('api on ' + api.url);

  // Warm every image variant once so the first screenshot never waits on sharp.
  for (const file of SEED.imageFiles) {
    for (const variant of ['m', 'd']) {
      const response = await fetch(api.url + '/i/' + variant + '/' + SEED.assetId(file) + '.webp');
      await response.arrayBuffer();
      if (response.status !== 200) throw new Error('image warm-up ' + variant + '/' + file + ' answered ' + response.status);
    }
  }

  control = http.createServer((request, response) => void handleControl(request, response));
  const controlPort = await new Promise((resolve) => control.listen(0, '127.0.0.1', () => resolve(control.address().port)));

  state = {
    apiUrl: api.url,
    apiPort,
    controlUrl: 'http://127.0.0.1:' + controlPort,
    frontendPort,
    workerBasePort: frontendPort + 1,
    workers: 2,
    adminEmail: ADMIN_EMAIL,
    adminPassword: E2E_ADMIN_PASSWORD,
    databaseName: stack.databaseName
  };
  await writeFile(stateFile, JSON.stringify(state, null, 2));
  log('ready; state in ' + stateFile);
}

main().catch(async (error) => {
  console.error('[e2e-stack] failed: ' + (error?.stack || error));
  if (api) console.error(api.tail?.() || '');
  await teardown(1);
});
