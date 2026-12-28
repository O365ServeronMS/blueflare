import assert from 'node:assert/strict';
import { openDb } from '../testkit/db.js';

// The api's query_timeout ends a query on the client while the server still runs it, inside whatever transaction
// was open. Gate: TEST_DATABASE_URL (testkit/db.js).
const { dbTest, pool } = await openDb('query-timeout');

dbTest('an import that times out hands no open transaction to the next request', async (t) => {
  const { importUserData } = await import('../src/meRepository.js');
  const { rows: [user] } = await pool.query("INSERT INTO users (email, password_hash) VALUES ('timeout@test.invalid', 'x') RETURNING id");
  const blocker = await pool.connect();
  t.after(() => blocker.release(true));
  await blocker.query('BEGIN');
  await blocker.query('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', [user.id]);

  const { max, query_timeout: before } = pool.options;
  Object.assign(pool.options, { max: 2, query_timeout: 300 }); // the blocker and one client
  t.after(() => Object.assign(pool.options, { max, query_timeout: before }));
  // Idle clients were built before the timeout was set.
  while (pool.idleCount) (await pool.connect()).release(true);
  await assert.rejects(importUserData(user.id, [], []), /Query read timeout/);

  await blocker.query('ROLLBACK');
  await pool.query("INSERT INTO ops_state (key, value) VALUES ('after-timeout', '{}')");
  const seen = await blocker.query("SELECT 1 FROM ops_state WHERE key='after-timeout'");
  assert.equal(seen.rowCount, 1, 'the next write is committed: another connection sees it');
});

dbTest('migrate() runs on its own connection, without the pool\'s query_timeout', async (t) => {
  const { migrate } = await import('../src/db.js');
  const { rows: [{ pid }] } = await pool.query('SELECT pg_backend_pid() AS pid');
  assert.ok(pid);
  const holder = await pool.connect();
  t.after(() => holder.release(true));
  await holder.query('SELECT pg_advisory_lock(742019)');
  const before = pool.options.query_timeout;
  pool.options.query_timeout = 200;
  t.after(() => { pool.options.query_timeout = before; });
  const migrated = migrate();
  await new Promise((resolve) => setTimeout(resolve, 700)); // well past the timeout, still waiting for the lock
  await holder.query('SELECT pg_advisory_unlock(742019)');
  await migrated;
});
