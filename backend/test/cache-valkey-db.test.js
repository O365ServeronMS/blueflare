import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

// src/cache.js against a real Valkey: getOrBuild hit/miss/stale/lock/version paths, invalidation,
// heartbeat. Gated like the other integration files (TEST_DATABASE_URL + TEST_REDIS_URL, so
// verify.sh runs it in backend-db where a throwaway Valkey exists). It uses its own Valkey
// logical database (/11) so the FLUSHDB of other files never races it.
const TEST_DB = process.env.TEST_DATABASE_URL || '';
const TEST_REDIS = process.env.TEST_REDIS_URL || '';
const enabled = Boolean(TEST_DB && TEST_REDIS && /test/i.test(new URL(TEST_DB).pathname));
const vkTest = enabled ? test : test.skip;

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALKEY_DB = 11;
const TTL = 60;
const STALE = 120;

let cache;
let direct;

function valkeyUrl() {
  const url = new URL(TEST_REDIS);
  url.pathname = '/' + VALKEY_DB;
  return url.toString();
}

async function waitFor(probe, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out after ' + timeoutMs + ' ms');
}

function counter(value) {
  const builder = async () => {
    builder.calls += 1;
    return typeof value === 'function' ? value(builder.calls) : value;
  };
  builder.calls = 0;
  return builder;
}

async function readEnvelope(key, version = '1') {
  const raw = await direct.get('response:v' + version + ':' + key);
  return raw ? JSON.parse(raw) : null;
}

before(async () => {
  if (!enabled) return;
  process.env.REDIS_URL = valkeyUrl();
  const { redisClient } = await import('../testkit/stack.js');
  direct = await redisClient(valkeyUrl());
  await direct.flushDb();
  cache = await import('../src/cache.js');
});

after(async () => {
  if (!enabled) return;
  await direct?.flushDb().catch(() => {});
  await direct?.quit().catch(() => {});
  await cache?.closeCache().catch(() => {});
});

vkTest('cacheVersion is "1" until bumped; bump increments catalog:version', async () => {
  await direct.del('catalog:version');
  assert.equal(await cache.cacheVersion(), '1');
  assert.equal(await cache.bumpCacheVersion(), '1');
  assert.equal(await cache.bumpCacheVersion(), '2');
  assert.equal(await cache.cacheVersion(), '2');
  await direct.del('catalog:version');
});

vkTest('miss builds once and stores an envelope with ttl+stale expiry; repeat is a VALKEY-HIT', async () => {
  const builder = counter({ items: [1, 2] });
  const first = await cache.getOrBuild('miss-hit', builder, { ttl: TTL, staleTtl: STALE });
  assert.deepEqual(first, { data: { items: [1, 2] }, cacheStatus: 'POSTGRES' });

  const envelope = await readEnvelope('miss-hit');
  assert.deepEqual(envelope.data, { items: [1, 2] });
  assert.ok(envelope.freshUntil > Date.now() + (TTL - 5) * 1000 && envelope.freshUntil <= Date.now() + TTL * 1000);
  const ttl = await direct.ttl('response:v1:miss-hit');
  assert.ok(ttl > TTL + STALE - 5 && ttl <= TTL + STALE, 'expiry is ttl + staleTtl, got ' + ttl);
  assert.equal(await direct.exists('response:v1:miss-hit:lock'), 0, 'lock released after build');

  const second = await cache.getOrBuild('miss-hit', builder, { ttl: TTL, staleTtl: STALE });
  assert.deepEqual(second, { data: { items: [1, 2] }, cacheStatus: 'VALKEY-HIT' });
  assert.equal(builder.calls, 1);
});

vkTest('falsy built values are cached as values, not treated as misses', async () => {
  const builder = counter(null);
  assert.deepEqual(await cache.getOrBuild('null-value', builder, { ttl: TTL, staleTtl: STALE }), { data: null, cacheStatus: 'POSTGRES' });
  assert.deepEqual(await cache.getOrBuild('null-value', builder, { ttl: TTL, staleTtl: STALE }), { data: null, cacheStatus: 'VALKEY-HIT' });
  assert.equal(builder.calls, 1);
});

vkTest('a null result expires after ttl only; another falsy value keeps ttl + staleTtl', async () => {
  await cache.getOrBuild('null-expiry', counter(null), { ttl: TTL, staleTtl: STALE });
  const ttl = await direct.ttl('response:v1:null-expiry');
  assert.ok(ttl > TTL - 5 && ttl <= TTL, 'null expiry is ttl, got ' + ttl);
  await cache.getOrBuild('zero-expiry', counter(0), { ttl: TTL, staleTtl: STALE });
  const zero = await direct.ttl('response:v1:zero-expiry');
  assert.ok(zero > TTL + STALE - 5 && zero <= TTL + STALE, 'non-null expiry is ttl + staleTtl, got ' + zero);
});

vkTest('concurrent misses on one key share a single build', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const builder = counter(async () => { await gate; return 'shared'; });
  const calls = Array.from({ length: 6 }, () => cache.getOrBuild('concurrent', builder, { ttl: TTL, staleTtl: STALE }));
  await waitFor(() => builder.calls === 1);
  release();
  const results = await Promise.all(calls);
  assert.equal(builder.calls, 1);
  for (const result of results) assert.deepEqual(result, { data: 'shared', cacheStatus: 'POSTGRES' });
});

vkTest('an explicit version selects its own key space; the current version comes from catalog:version', async () => {
  await cache.getOrBuild('versioned', counter('v42'), { version: '42', ttl: TTL, staleTtl: STALE });
  assert.equal((await readEnvelope('versioned', '42')).data, 'v42');
  assert.equal(await readEnvelope('versioned', '1'), null);

  await direct.set('catalog:version', '7');
  try {
    const builder = counter('v7');
    assert.equal((await cache.getOrBuild('versioned', builder, { ttl: TTL, staleTtl: STALE })).cacheStatus, 'POSTGRES');
    assert.equal((await readEnvelope('versioned', '7')).data, 'v7');
    // A version bump makes every older entry unreachable: the next read rebuilds.
    await cache.bumpCacheVersion();
    const rebuilt = await cache.getOrBuild('versioned', builder, { ttl: TTL, staleTtl: STALE });
    assert.deepEqual(rebuilt, { data: 'v7', cacheStatus: 'POSTGRES' });
    assert.equal(builder.calls, 2);
    assert.ok(await readEnvelope('versioned', '8'));
  } finally {
    await direct.del('catalog:version');
  }
});

vkTest('a stale entry is served at once and refreshed in the background', async () => {
  await direct.set('response:v1:stale', JSON.stringify({ data: 'old', freshUntil: Date.now() - 1000 }), { EX: 600 });
  const builder = counter('new');
  const served = await cache.getOrBuild('stale', builder, { ttl: TTL, staleTtl: STALE });
  assert.deepEqual(served, { data: 'old', cacheStatus: 'VALKEY-STALE-SERVED' });

  await waitFor(async () => (await readEnvelope('stale'))?.data === 'new');
  assert.equal(builder.calls, 1);
  await waitFor(async () => (await direct.exists('response:v1:stale:lock')) === 0);
  assert.deepEqual(await cache.getOrBuild('stale', builder, { ttl: TTL, staleTtl: STALE }), { data: 'new', cacheStatus: 'VALKEY-HIT' });
});

vkTest('while another process holds the build lock, a miss waits for its result instead of building', async () => {
  await direct.set('response:v1:locked:lock', 'other-process', { EX: 30 });
  const builder = counter('mine');
  const pending = cache.getOrBuild('locked', builder, { ttl: TTL, staleTtl: STALE });
  await new Promise((resolve) => setTimeout(resolve, 250));
  await direct.set('response:v1:locked', JSON.stringify({ data: 'theirs', freshUntil: Date.now() + 60000 }), { EX: 600 });
  assert.deepEqual(await pending, { data: 'theirs', cacheStatus: 'VALKEY-HIT-AFTER-LOCK' });
  assert.equal(builder.calls, 0);
  // The foreign lock is not ours to release.
  assert.equal(await direct.get('response:v1:locked:lock'), 'other-process');
  await direct.del('response:v1:locked:lock');
});

vkTest('a failing builder rejects, caches nothing, releases the lock and lets the next call retry', async () => {
  const builder = counter((call) => {
    if (call === 1) throw new Error('postgres down');
    return 'recovered';
  });
  await assert.rejects(cache.getOrBuild('failing', builder, { ttl: TTL, staleTtl: STALE }), /postgres down/);
  assert.equal(await readEnvelope('failing'), null);
  assert.equal(await direct.exists('response:v1:failing:lock'), 0);
  assert.deepEqual(await cache.getOrBuild('failing', builder, { ttl: TTL, staleTtl: STALE }), { data: 'recovered', cacheStatus: 'POSTGRES' });
  assert.equal(builder.calls, 2);
});

vkTest('a corrupt cache entry is rebuilt instead of failing the request', async () => {
  await direct.set('response:v1:corrupt', '{not json', { EX: 600 });
  const builder = counter('rebuilt');
  assert.deepEqual(await cache.getOrBuild('corrupt', builder, { ttl: TTL, staleTtl: STALE }), { data: 'rebuilt', cacheStatus: 'POSTGRES' });
  assert.equal((await readEnvelope('corrupt')).data, 'rebuilt');
});

vkTest('invalidateResponseKeys drops the current version of a key, ignores empty input and other versions', async () => {
  assert.equal(await cache.invalidateResponseKeys(), 0);
  assert.equal(await cache.invalidateResponseKeys([null, '', undefined]), 0);
  await cache.getOrBuild('inv-one', counter('one'), { ttl: TTL, staleTtl: STALE });
  await cache.getOrBuild('inv-one', counter('other'), { version: '99', ttl: TTL, staleTtl: STALE });
  assert.equal(await cache.invalidateResponseKeys(['inv-one', 'inv-one', null]), 1);
  assert.equal(await readEnvelope('inv-one'), null);
  assert.equal((await readEnvelope('inv-one', '99')).data, 'other', 'other versions untouched');
  assert.equal(await cache.invalidateResponseKeys(['inv-missing']), 0);
});

// Regression: cache.js used `client.del(...keys)`; node-redis sends only the first spread
// argument, so worker invalidation dropped `home` and nothing else.
vkTest('invalidateResponseKeys drops every listed key of the current version', async () => {
  for (const key of ['inv-a', 'inv-b', 'inv-c']) await cache.getOrBuild(key, counter(key), { ttl: TTL, staleTtl: STALE });
  assert.equal(await cache.invalidateResponseKeys(['inv-a', 'inv-a', 'inv-b', null, 'inv-missing']), 2);
  assert.equal(await readEnvelope('inv-a'), null);
  assert.equal(await readEnvelope('inv-b'), null);
  assert.equal((await readEnvelope('inv-c')).data, 'inv-c');
});

vkTest('worker heartbeat round-trips with the configured TTL; garbage reads as null', async () => {
  const { config } = await import('../src/config.js');
  const written = await cache.writeWorkerHeartbeat('ok', { cycle: 3 });
  assert.equal(written.status, 'ok');
  const read = await cache.readWorkerHeartbeat();
  assert.deepEqual(read, written);
  assert.equal(read.cycle, 3);
  const ttl = await direct.ttl('catalog:worker:heartbeat');
  assert.ok(ttl > config.workerHeartbeatTtlSeconds - 5 && ttl <= config.workerHeartbeatTtlSeconds);

  await direct.set('catalog:worker:heartbeat', 'not json');
  assert.equal(await cache.readWorkerHeartbeat(), null);
  await direct.del('catalog:worker:heartbeat');
  assert.equal(await cache.readWorkerHeartbeat(), null);
});

vkTest('redisHealth pings', async () => {
  const health = await cache.redisHealth();
  assert.equal(health.ok, true);
  assert.ok(health.latencyMs >= 0);
});

// ---- Valkey unreachable ----------------------------------------------------------------------
// Run in a child process: cache.js keeps one client per process and the failure mode is a hang.
function runWithUnreachableValkey(script, timeoutMs = 15000) {
  const closed = net.createServer();
  return new Promise((resolve) => {
    closed.listen(0, '127.0.0.1', () => {
      const { port } = closed.address();
      closed.close(() => {
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
          cwd: backendDir,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, REDIS_URL: 'redis://127.0.0.1:' + port, NODE_ENV: 'test' },
          encoding: 'utf8',
          timeout: timeoutMs
        });
        resolve(child);
      });
    });
  });
}

// Regression: redis() used to wait forever for a connection (node-redis reconnects and queues
// commands offline), so every cached endpoint hung while Postgres was fine.
test('with Valkey unreachable getOrBuild falls back to the builder within seconds', async () => {
  const child = await runWithUnreachableValkey(
    "const c = await import('./src/cache.js');" +
    "const started = Date.now();" +
    "const version = await c.cacheVersion();" +
    "const built = await c.getOrBuild('k', async () => 'from-postgres', { ttl: 5, staleTtl: 5 });" +
    "const removed = await c.invalidateResponseKeys(['k']);" +
    "const heartbeat = await c.readWorkerHeartbeat();" +
    "console.log(JSON.stringify({ version, built, removed, heartbeat, ms: Date.now() - started }));" +
    "process.exit(0);"
  );
  assert.equal(child.status, 0, 'child hung or failed: ' + (child.error?.message || child.stderr.slice(-500)));
  const result = JSON.parse(child.stdout.trim().split('\n').pop());
  assert.equal(result.version, '1');
  assert.deepEqual(result.built, { data: 'from-postgres', cacheStatus: 'POSTGRES' });
  assert.equal(result.removed, 0);
  assert.equal(result.heartbeat, null);
  assert.ok(result.ms < 10000);
});

// Valkey goes away after the client was connected (a restart in production). The child talks to
// Valkey through a TCP proxy in this process; closing the proxy drops the live connection and
// refuses reconnects. Every call must then fall back promptly, and work again once it returns.
vkTest('Valkey dropping a live connection: calls fall back promptly, then recover', async () => {
  const target = new URL(TEST_REDIS);
  const sockets = new Set();
  let proxy;
  const startProxy = (port = 0) => new Promise((resolve) => {
    proxy = net.createServer((inbound) => {
      const outbound = net.connect(Number(target.port || 6379), target.hostname);
      for (const socket of [inbound, outbound]) { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {}); }
      inbound.pipe(outbound).pipe(inbound);
    });
    proxy.listen(port, '127.0.0.1', () => resolve(proxy.address().port));
  });
  const stopProxy = () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); proxy.close(() => resolve()); });
  const port = await startProxy();

  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['--input-type=module', '-e', [
    "const c = await import('./src/cache.js');",
    "const run = async (label) => { const t = Date.now(); const r = await c.getOrBuild('drop-' + label + '-' + process.pid, async () => label, { ttl: 5, staleTtl: 5 }); process.stdout.write(JSON.stringify({ label, status: r.cacheStatus, ms: Date.now() - t }) + '\\n'); };",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', async (line) => { for (const cmd of line.trim().split('\\n')) { if (cmd === 'exit') { await c.closeCache(); process.exit(0); } else if (cmd.startsWith('version')) { process.stdout.write(JSON.stringify({ label: cmd, version: await c.cacheVersion() }) + '\\n'); } else await run(cmd); } });",
    "await run('before');"
  ].join('\n')], {
    cwd: backendDir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, REDIS_URL: 'redis://127.0.0.1:' + port + '/12', NODE_ENV: 'test' },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const lines = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => lines.push(...chunk.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))));
  const waitFor = async (label, deadlineMs = 10000) => {
    const until = Date.now() + deadlineMs;
    while (Date.now() < until) {
      const hit = lines.find((line) => line.label === label);
      if (hit) return hit;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('no result for ' + label + '; got ' + JSON.stringify(lines));
  };
  try {
    assert.equal((await waitFor('before')).status, 'POSTGRES');
    child.stdin.write('version-before\n');
    const versionBefore = Number((await waitFor('version-before')).version);
    await stopProxy();
    await new Promise((resolve) => setTimeout(resolve, 200));
    child.stdin.write('during\n');
    const during = await waitFor('during');
    assert.equal(during.status, 'POSTGRES');
    assert.ok(during.ms < 1500, 'fell back in ' + during.ms + ' ms');
    await startProxy(port);
    const until = Date.now() + 15000;
    let recovered;
    for (let attempt = 0; !recovered && Date.now() < until; attempt += 1) {
      child.stdin.write('after' + attempt + '\n');
      const result = await waitFor('after' + attempt);
      if (result.status === 'POSTGRES') {
        child.stdin.write('after' + attempt + '\n');
        const again = await waitFor('after' + attempt).then(() => new Promise((resolve) => setTimeout(resolve, 100))).then(() => lines.filter((line) => line.label === 'after' + attempt).pop());
        if (again?.status === 'VALKEY-HIT') recovered = again;
      }
      if (!recovered) await new Promise((resolve) => setTimeout(resolve, 300));
    }
    assert.ok(recovered, 'cache did not recover after Valkey returned: ' + JSON.stringify(lines.slice(-4)));
    // Writes and invalidations were refused during the outage: the reconnect starts a new version.
    child.stdin.write('version-after\n');
    const versionAfter = Number((await waitFor('version-after')).version);
    assert.ok(versionAfter > versionBefore, 'catalog:version bumped after reconnect: ' + versionBefore + ' -> ' + versionAfter);
    child.stdin.write('exit\n');
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 0);
  } finally {
    child.kill('SIGKILL');
    await stopProxy().catch(() => {});
  }
});
