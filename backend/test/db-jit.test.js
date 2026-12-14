import assert from 'node:assert/strict';
import test from 'node:test';
import { logPostgresJit, pool } from '../src/db.js';

// The boot check of the pool's `-c jit=off` (src/db.js), with pool.query stubbed. The real
// session value is asserted against Postgres in list-snapshot-db.test.js.

async function withJit(answer, run) {
  const original = pool.query;
  pool.query = async (sql) => {
    assert.equal(sql, 'SHOW jit');
    if (answer instanceof Error) throw answer;
    return { rows: [{ jit: answer }] };
  };
  try {
    await run();
  } finally {
    pool.query = original;
  }
}

test('logPostgresJit: off is a plain log line', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  await withJit('off', () => logPostgresJit('api'));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ['[api] postgres jit=off']);
  assert.equal(warn.mock.callCount(), 0);
});

test('logPostgresJit: any other value (a DATABASE_URL ?options= override) is a warning', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  await withJit('on', () => logPostgresJit('worker'));
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments[0]), ['[worker] postgres jit=on']);
});

test('logPostgresJit: a failing query is reported, never thrown', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  await withJit(new Error('connection refused'), () => logPostgresJit('api'));
  assert.match(warn.mock.calls[0].arguments[0], /^\[api\] postgres jit check failed: connection refused$/);
});
