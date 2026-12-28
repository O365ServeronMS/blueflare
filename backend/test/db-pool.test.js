import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { configurePool, POOL_PROFILES, warmPool } from '../src/db.js';

// Per-process pool profiles and the api warm-up (src/db.js). The warm-up against a real Postgres
// is in db-pool-db.test.js. Every test builds its own Pool; the shared `pool` is never touched.

const source = (file) => readFile(new URL('../src/' + file, import.meta.url), 'utf8');

test('POOL_PROFILES: the api keeps four clients, the worker none', () => {
  assert.equal(POOL_PROFILES.api.min, 4);
  assert.equal(POOL_PROFILES.worker.min, 0);
  assert.equal(POOL_PROFILES.api.query_timeout, 10000);
  assert.equal(POOL_PROFILES.worker.query_timeout, undefined, 'a worker pass may run a long statement');
  assert.equal(POOL_PROFILES.api.application_name, 'blueflare-api');
  assert.equal(POOL_PROFILES.worker.application_name, 'blueflare-worker');
});

test('configurePool applies a profile to the options pg-pool builds clients from', async (t) => {
  const target = new pg.Pool({ host: '127.0.0.1', port: 1, max: 12, options: '-c jit=off' });
  t.after(() => target.end());
  assert.equal(target.options.min, 0);
  assert.equal(configurePool('api', target), target);
  assert.equal(target.options.min, 4);
  assert.equal(target.options.application_name, 'blueflare-api');
  assert.equal(target.options.max, 12, 'the rest of the config is unchanged');
  assert.equal(target.options.options, '-c jit=off');
  configurePool('worker', target);
  assert.equal(target.options.min, 0);
  assert.equal(target.options.application_name, 'blueflare-worker');
});

test('configurePool rejects an unknown role and leaves the options alone', async (t) => {
  const target = new pg.Pool({ host: '127.0.0.1', port: 1 });
  t.after(() => target.end());
  for (const role of ['backup', '', undefined, 'toString', '__proto__']) {
    assert.throws(() => configurePool(role, target), /unknown role/, String(role));
  }
  assert.equal(target.options.min, 0);
  assert.equal(target.options.application_name, undefined);
});

test('warmPool: postgres unreachable resolves with one warning and no checked-out client', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const target = new pg.Pool({ host: '127.0.0.1', port: 1, connectionTimeoutMillis: 500, min: 4 });
  t.after(() => target.end());
  await warmPool(target, 4);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /^\[api\] postgres warm-up: 0\/4 clients, \S/);
  assert.equal(target.totalCount, 0);
  assert.equal(target.idleCount, 0);
  assert.equal(target.waitingCount, 0);
});

test('warmPool: a partial failure releases every client that connected', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const released = [];
  let calls = 0;
  const fake = {
    connect: async () => {
      calls += 1;
      const id = calls;
      if (id === 2) throw new Error('too many clients already');
      return { release: () => released.push(id) };
    }
  };
  await warmPool(fake, 3);
  assert.equal(calls, 3, 'all clients are requested at once, not stopped at the first failure');
  assert.deepEqual(released.sort(), [1, 3]);
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments[0]),
    ['[api] postgres warm-up: 2/3 clients, too many clients already']);
});

test('warmPool: success is silent', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const released = [];
  await warmPool({ connect: async () => ({ release: () => released.push(1) }) }, 4);
  assert.equal(released.length, 4);
  assert.equal(warn.mock.callCount(), 0);
});

test('server.js and worker.js configure the pool before migrate(); the api warms it after listen', async () => {
  const server = await source('server.js');
  const configured = server.indexOf("configurePool('api');");
  const migrated = server.indexOf('await migrate();');
  const listening = server.indexOf('server.listen(');
  const warmed = server.indexOf('void warmPool(pool, POOL_PROFILES.api.min);');
  assert.ok(configured >= 0 && migrated >= 0 && listening >= 0 && warmed >= 0, 'all four statements are present');
  assert.ok(configured < migrated, "configurePool('api') runs before migrate()");
  assert.ok(listening < warmed, 'the warm-up runs inside the listen callback, never before listen');
  assert.doesNotMatch(server, /await\s+warmPool/, 'the warm-up is never awaited');
  assert.doesNotMatch(server, /configurePool\('worker'\)/);

  const worker = await source('worker.js');
  const workerConfigured = worker.indexOf("configurePool('worker');");
  const workerMigrated = worker.indexOf('await migrate();');
  assert.ok(workerConfigured >= 0 && workerMigrated >= 0, 'both statements are present');
  assert.ok(workerConfigured < workerMigrated, "configurePool('worker') runs before migrate()");
  assert.doesNotMatch(worker, /configurePool\('api'\)|warmPool/);
});
