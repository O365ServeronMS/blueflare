import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import pg from 'pg';

// warmPool (src/db.js) against a real Postgres: the api profile opens and keeps its `min` clients,
// each tagged with application_name. Gated on TEST_DATABASE_URL; reads only pg_stat_activity.
// Its own Pool: idle clients within `min` have no idle timer, so a missing end() hangs node --test.
const TEST_DB = process.env.TEST_DATABASE_URL || '';
const enabled = Boolean(TEST_DB && /test/i.test(new URL(TEST_DB).pathname));
const dbTest = enabled ? test : test.skip;

let pool;

after(async () => {
  await pool?.end();
});

dbTest('warmPool with the api profile leaves min idle clients named blueflare-api', async () => {
  const db = await import('../src/db.js');
  pool = new pg.Pool({ connectionString: TEST_DB, max: 12, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000 });
  const name = 'blueflare-api-test-' + process.pid;
  db.configurePool('api', pool);
  pool.options.application_name = name;  // unique, so a parallel file's sessions never count
  assert.equal(pool.options.min, 4);

  await db.warmPool(pool, db.POOL_PROFILES.api.min);
  assert.equal(pool.totalCount, 4);
  assert.equal(pool.idleCount, 4);
  assert.equal(pool.waitingCount, 0);

  const { rows } = await pool.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name=$1', [name]);
  assert.equal(rows[0].n, 4, 'four backends carry the profile application_name');
  assert.equal(pool.totalCount, 4, 'the query reused a warm client');
});
