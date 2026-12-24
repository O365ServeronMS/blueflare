// The repository layer in-process on a database of its own, one call per test file:
//
//   const { dbTest, pool } = await openDb('stale-sources');
//   const { upsertCanonical } = await import('../src/repository.js');
//
// src/db.js binds its pool to DATABASE_URL at import, so the call comes before any import of a
// module that loads it, and those imports are dynamic. Without TEST_DATABASE_URL every dbTest is
// skipped and `pool` is null; the plain tests of a mixed file still run.
import test, { after } from 'node:test';

const TEST_DB = process.env.TEST_DATABASE_URL || '';
/** The server is a throwaway one: its database name must contain "test". */
export const dbEnabled = Boolean(TEST_DB && /test/i.test(new URL(TEST_DB).pathname));

/** Empty every table but schema_migrations (migrations seed no rows). */
async function emptyTables(pool) {
  const { rows } = await pool.query(
    "SELECT string_agg(format('%I', tablename), ', ') AS names FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'");
  await pool.query('TRUNCATE ' + rows[0].names + ' CASCADE');
}

/**
 * `dbTest(name, [options], fn)` runs `fn` on empty tables, so no test cleans up after itself or depends on the
 * order. The pool is ended and the database dropped after the file: an open pool keeps the process
 * alive for its 30 s idle timeout.
 */
export async function openDb(label) {
  if (!dbEnabled) return { dbTest: test.skip, pool: null };
  const { createTestDatabase } = await import('./stack.js');
  const database = await createTestDatabase(TEST_DB, label);
  process.env.DATABASE_URL = database.url;
  const { pool } = await import('../src/db.js');
  after(async () => {
    await (await import('../src/cache.js')).closeCache();
    await pool.end();
    await database.drop();
  });
  if (pool.options.connectionString !== database.url) {
    throw new Error('src/db.js was imported before openDb(' + JSON.stringify(label) + '): import src modules dynamically, after it');
  }
  const dbTest = (name, ...rest) => {
    const fn = rest.pop();
    return test(name, rest[0] ?? {}, async (t) => {
      await emptyTables(pool);
      await fn(t);
    });
  };
  return { dbTest, pool };
}
