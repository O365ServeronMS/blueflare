import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config.js';

const { Client, Pool } = pg;
const CONNECTION = Object.freeze({
  connectionString: config.databaseUrl,
  connectionTimeoutMillis: 5000,
  // JIT compiles any plan over jit_above_cost and cost 30-50 ms per catalog query (measured
  // 2026-12-14); off per connection, so the postgres container keeps its own settings.
  options: '-c jit=off'
});
export const pool = new Pool({ ...CONNECTION, max: 12, idleTimeoutMillis: 30000 });

pool.on('error', (error) => {
  console.error('[postgres] idle client error', error);
});

/**
 * Per-process pool settings. `min` only stops the idle reaper closing clients below it (pg-pool
 * never opens clients to reach it), so the api keeps four warm connections after warmPool; the
 * worker keeps today's behaviour. `application_name` shows the process in pg_stat_activity.
 *
 * `query_timeout` (client side, ms): a frozen postgres must not hold api requests forever; the slowest uncached
 * catalog read takes about 15 ms. The worker has none: its passes run long statements. A timed-out client may
 * still be inside a transaction, so code that checks one out must release it with the error (`release(error)`
 * destroys it); pool.query does so itself.
 */
export const POOL_PROFILES = Object.freeze({
  api: Object.freeze({ min: 4, application_name: 'blueflare-api', query_timeout: 10000 }),
  worker: Object.freeze({ min: 0, application_name: 'blueflare-worker' })
});

/**
 * Apply a process profile to the shared pool. pg-pool reads `options.min` at run time and builds
 * every client from `options`, so this works as long as it runs before the first connect (migrate).
 * Scripts and tests that never call it keep the defaults above.
 */
export function configurePool(role, target = pool) {
  const profile = Object.hasOwn(POOL_PROFILES, role) ? POOL_PROFILES[role] : null;
  if (!profile) throw new Error('configurePool: unknown role ' + JSON.stringify(role));
  Object.assign(target.options, profile);
  return target;
}

/**
 * Open `n` clients at once and return them to the pool as idle. Never throws: a failure (postgres
 * down, pool full) logs one warning, and every client that did connect is released.
 */
export async function warmPool(target, n) {
  const results = await Promise.allSettled(Array.from({ length: n }, () => target.connect()));
  const ok = results.filter((result) => result.status === 'fulfilled');
  for (const result of ok) result.value.release();
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) {
    console.warn('[api] postgres warm-up: ' + ok.length + '/' + n + ' clients, ' + (failed.reason?.message ?? String(failed.reason)));
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDirectory = path.resolve(here, '../migrations');

/** On a connection of its own: a migration may run longer than the api's query_timeout. */
export async function migrate() {
  const client = new Client({ ...CONNECTION, application_name: 'blueflare-migrate' });
  client.on('error', (error) => console.error('[postgres] migration client error', error));
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [742019]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (' +
      'name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())'
    );
    const appliedResult = await client.query('SELECT name FROM schema_migrations');
    const applied = new Set(appliedResult.rows.map((row) => row.name));
    const files = (await readdir(migrationsDirectory))
      .filter((name) => name.endsWith('.sql'))
      .sort();

    for (const name of files) {
      if (applied.has(name)) continue;
      const sql = await readFile(path.join(migrationsDirectory, name), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (name) VALUES ($1)',
          [name]
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    // Ending the session releases the advisory lock.
    await client.end().catch(() => {});
  }
}

/**
 * Log the session's jit setting once at boot. A `?options=` in DATABASE_URL silently replaces the
 * pool's `-c jit=off`, so anything but `off` is a warning.
 */
export async function logPostgresJit(tag) {
  try {
    const value = (await pool.query('SHOW jit')).rows[0]?.jit;
    const line = '[' + tag + '] postgres jit=' + value;
    if (value === 'off') console.log(line);
    else console.warn(line);
  } catch (error) {
    console.warn('[' + tag + '] postgres jit check failed: ' + error.message);
  }
}

export async function postgresHealth() {
  const started = Date.now();
  await pool.query('SELECT 1');
  return { ok: true, latencyMs: Date.now() - started };
}

export async function closeDatabase() {
  await pool.end();
}
