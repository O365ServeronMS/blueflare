// Throwaway Postgres/Valkey and the real API/worker processes for backend integration tests.
//
// Postgres and Valkey come from TEST_DATABASE_URL / TEST_REDIS_URL (verify.sh and CI set both);
// without them a throwaway container `bf-test-<purpose>-<pid>` is started on a random loopback
// port and removed again. Never point these at production.
//
// Isolation: each test file gets its own database, `CREATE DATABASE bf_t_<file>_<pid> TEMPLATE
// bf_template`, where bf_template is migrated once per server; the Valkey database is flushed.
// Spawned processes get an explicit env (never process.env), so nothing from the shell leaks in.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createClient } from 'redis';
import { readdirSync } from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const backendDir = path.resolve(here, '..');
const migrationsDir = path.join(backendDir, 'migrations');
const TEMPLATE_DB = 'bf_template';
const TEMPLATE_LOCK = 742020; // migrate() itself uses 742019
const LOG_TAIL = 80;

export const IMAGE_SIGNING_SECRET = 'blueflare-test-only-image-signing-secret-0123456789';
export const METRICS_TOKEN = 'test-metrics-token';
export const REVALIDATE_SECRET = 'test-revalidate-secret';
export const ADMIN_EMAIL = 'admin@seed.test';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `probe` until it returns a truthy value or the deadline passes. */
export async function waitFor(probe, { timeoutMs = 30000, intervalMs = 100, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error('timed out after ' + timeoutMs + ' ms waiting for ' + what + (lastError ? ': ' + lastError.message : ''));
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ---- throwaway containers (only when no TEST_*_URL is given) ----------------------------------

const containers = new Set();
process.once('exit', () => {
  for (const name of containers) spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
});

function memAvailableMiB() {
  try {
    const line = spawnSync('grep', ['MemAvailable', '/proc/meminfo'], { encoding: 'utf8' }).stdout;
    return Math.floor(Number(line.match(/(\d+)/)?.[1] || 0) / 1024);
  } catch {
    return Infinity;
  }
}

function docker(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('docker ' + args[0] + ' failed: ' + (result.stderr || result.stdout).trim());
  return result.stdout.trim();
}

// A registry hiccup must not fail a test run (Docker Hub answered 502 in CI on 2026-12-16): pull with
// three attempts, 10 s and 20 s apart. A bare `docker run` pulls once and gives up.
async function ensureImage(image) {
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0) return;
  for (let attempt = 1; ; attempt += 1) {
    const result = spawnSync('docker', ['pull', '-q', image], { encoding: 'utf8' });
    if (result.status === 0) return;
    if (attempt === 3) throw new Error('docker pull ' + image + ' failed 3 times: ' + (result.stderr || result.stdout).trim());
    await new Promise((resolve) => setTimeout(resolve, attempt * 10_000));
  }
}

async function startContainer(purpose, image, containerPort, memory, extraArgs = []) {
  const available = memAvailableMiB();
  if (available < 1500) throw new Error('MemAvailable ' + available + ' MiB < 1500 MiB: not starting ' + purpose + ' container');
  await ensureImage(image);
  const name = 'bf-test-' + purpose + '-' + process.pid;
  docker(['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::' + containerPort, '--memory', memory, ...extraArgs, image]);
  containers.add(name);
  const port = Number(docker(['port', name, containerPort + '/tcp']).split('\n')[0].split(':').pop());
  return {
    name,
    port,
    async stop() {
      spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
      containers.delete(name);
    }
  };
}

/** { url (admin connection), stop() }. */
export async function startPostgres() {
  if (process.env.TEST_DATABASE_URL) return { url: process.env.TEST_DATABASE_URL, stop: async () => {} };
  const container = await startContainer('pg', process.env.POSTGRES_IMAGE || 'postgres:18.6-trixie', 5432, '512m',
    // tmpfs: the image declares VOLUME /var/lib/postgresql, and every throwaway container used to
    // leave an anonymous volume behind (103 of them, 6.7 GB, found 2026-12-14).
    ['--tmpfs', '/var/lib/postgresql', '-e', 'POSTGRES_PASSWORD=test', '-e', 'POSTGRES_DB=bf_test']);
  const url = 'postgres://postgres:test@127.0.0.1:' + container.port + '/bf_test';
  await waitFor(async () => {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1000 });
    try {
      await client.connect();
      await client.query('SELECT 1');
      return true;
    } finally {
      await client.end().catch(() => {});
    }
  }, { timeoutMs: 60000, intervalMs: 250, what: 'throwaway postgres' });
  return { url, stop: container.stop };
}

/** { url, stop() }. */
export async function startValkey() {
  if (process.env.TEST_REDIS_URL) return { url: process.env.TEST_REDIS_URL, stop: async () => {} };
  const container = await startContainer('valkey', process.env.VALKEY_IMAGE || 'valkey/valkey:9.2-trixie', 6379, '128m');
  const url = 'redis://127.0.0.1:' + container.port;
  await waitFor(async () => {
    const client = createClient({ url, RESP: 2, socket: { reconnectStrategy: false, connectTimeout: 1000 } });
    client.on('error', () => {});
    try {
      await client.connect();
      return (await client.ping()) === 'PONG';
    } finally {
      if (client.isOpen) await client.quit().catch(() => {});
    }
  }, { timeoutMs: 30000, intervalMs: 250, what: 'throwaway valkey' });
  return { url, stop: container.stop };
}

// ---- per-file databases ------------------------------------------------------------------------

function withDatabase(url, name) {
  const parsed = new URL(url);
  parsed.pathname = '/' + name;
  return parsed.toString();
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/** Migrate `url` in a child process (src/db.js binds its pool to DATABASE_URL at import). */
function migrateDatabase(url) {
  const child = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    "const db = await import('./src/db.js'); await db.migrate(); await db.closeDatabase();"
  ], {
    cwd: backendDir,
    env: baseProcessEnv({ DATABASE_URL: url, NODE_ENV: 'test' }),
    encoding: 'utf8',
    timeout: 120000
  });
  if (child.status !== 0) throw new Error('migrating ' + new URL(url).pathname + ' failed:\n' + child.stderr + child.stdout);
}

/** Create bf_template (or bring it up to the current migrations) on the server behind `adminUrl`. */
export async function ensureTemplate(adminUrl) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query('SELECT pg_advisory_lock($1)', [TEMPLATE_LOCK]);
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [TEMPLATE_DB]);
    if (!exists.rowCount) await admin.query('CREATE DATABASE ' + quoteIdent(TEMPLATE_DB));
    const wanted = readdirSync(migrationsDir).filter((name) => name.endsWith('.sql'));
    const template = new pg.Client({ connectionString: withDatabase(adminUrl, TEMPLATE_DB) });
    await template.connect();
    let applied = new Set();
    try {
      const table = await template.query("SELECT to_regclass('public.schema_migrations') AS t");
      if (table.rows[0].t) applied = new Set((await template.query('SELECT name FROM schema_migrations')).rows.map((row) => row.name));
    } finally {
      await template.end();
    }
    if (wanted.some((name) => !applied.has(name))) migrateDatabase(withDatabase(adminUrl, TEMPLATE_DB));
  } finally {
    await admin.query('SELECT pg_advisory_unlock($1)', [TEMPLATE_LOCK]).catch(() => {});
    await admin.end();
  }
}

/**
 * A fresh migrated database for one test file: { url, name, drop() }.
 * `label` is usually the test file name; it is reduced to [a-z0-9_].
 */
export async function createTestDatabase(adminUrl, label) {
  await ensureTemplate(adminUrl);
  const slug = String(label).toLowerCase().replace(/\.test\.js$/, '').replace(/[^a-z0-9]+/g, '_').slice(0, 40);
  const name = ('bf_t_' + slug + '_' + process.pid).slice(0, 63);
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query('SELECT pg_advisory_lock($1)', [TEMPLATE_LOCK]);
    await admin.query('DROP DATABASE IF EXISTS ' + quoteIdent(name) + ' WITH (FORCE)');
    await admin.query('CREATE DATABASE ' + quoteIdent(name) + ' TEMPLATE ' + quoteIdent(TEMPLATE_DB));
  } finally {
    await admin.query('SELECT pg_advisory_unlock($1)', [TEMPLATE_LOCK]).catch(() => {});
    await admin.end();
  }
  return {
    name,
    url: withDatabase(adminUrl, name),
    async drop() {
      const client = new pg.Client({ connectionString: adminUrl });
      await client.connect();
      try {
        await client.query('DROP DATABASE IF EXISTS ' + quoteIdent(name) + ' WITH (FORCE)');
      } finally {
        await client.end();
      }
    }
  };
}

// ---- Valkey helpers ----------------------------------------------------------------------------

export async function redisClient(url) {
  const client = createClient({ url, RESP: 2 });
  client.on('error', () => {});
  await client.connect();
  return client;
}

export async function flushValkey(url) {
  const client = await redisClient(url);
  try {
    await client.flushDb();
  } finally {
    await client.quit();
  }
}

/** Write the worker heartbeat `/healthz` reads (shape: workerHealth.js createWorkerHeartbeat). */
export async function writeHeartbeat(url, { status = 'ok', updatedAt = new Date(), ...details } = {}) {
  const client = await redisClient(url);
  try {
    await client.set('catalog:worker:heartbeat', JSON.stringify({
      ...details,
      status,
      updated_at: new Date(updatedAt).toISOString()
    }));
  } finally {
    await client.quit();
  }
}

export async function readJson(url, key) {
  const client = await redisClient(url);
  try {
    const raw = await client.get(key);
    return raw ? JSON.parse(raw) : null;
  } finally {
    await client.quit();
  }
}
export const readHeartbeat = (url) => readJson(url, 'catalog:worker:heartbeat');

// ---- spawned processes -------------------------------------------------------------------------

/** PATH, HOME and NODE_V8_COVERAGE (c8 collects child coverage through it), plus `extra`. */
function baseProcessEnv(extra) {
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: process.env.HOME || os.tmpdir() };
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null) env[key] = String(value);
  }
  return env;
}

const CLOSED_PORT = 'http://127.0.0.1:9';
/** fake.env() for a process started without a fake upstream: every external call is refused at once. */
const CLOSED_UPSTREAM = Object.freeze(Object.fromEntries(
  ['NGUONC_BASE_URL', 'KKPHIM_BASE_URL', 'TMDB_BASE_URL', 'TMDB_IMAGE_BASE_URL', 'MDBLIST_BASE_URL', 'FRONTEND_REVALIDATE_URL']
    .map((key) => [key, CLOSED_PORT])));

/**
 * Env shared by the API and the worker. `fake` is a started fakeUpstream (or null when a test
 * wants no upstream at all; the URLs then point at a closed port).
 */
export function apiEnv({ databaseUrl, redisUrl, port, imageCacheDir, fake = null }) {
  const upstream = fake ? fake.env() : CLOSED_UPSTREAM;
  return {
    DATABASE_URL: databaseUrl,
    REDIS_URL: redisUrl,
    PORT: port,
    NODE_ENV: 'test',
    PUBLIC_BASE_URL: 'http://127.0.0.1:' + port,
    IMAGE_SIGNING_SECRET,
    IMAGE_CACHE_DIR: imageCacheDir,
    IMAGE_ALLOWED_HOSTS: 'localhost',
    IMAGE_DEAD_HOSTS: '',
    NODE_EXTRA_CA_CERTS: upstream.NODE_EXTRA_CA_CERTS,
    // The API must never call these three; unset, a regression would reach the real hosts (config.js defaults).
    NGUONC_BASE_URL: upstream.NGUONC_BASE_URL,
    KKPHIM_BASE_URL: upstream.KKPHIM_BASE_URL,
    FRONTEND_REVALIDATE_URL: upstream.FRONTEND_REVALIDATE_URL,
    TMDB_ENABLED: 'false',
    TMDB_API_KEY: '',
    TMDB_BASE_URL: upstream.TMDB_BASE_URL,
    TMDB_IMAGE_BASE_URL: upstream.TMDB_IMAGE_BASE_URL,
    MDBLIST_ENABLED: 'false',
    MDBLIST_API_KEYS: '',
    MDBLIST_BASE_URL: upstream.MDBLIST_BASE_URL,
    TURNSTILE_SECRET_KEY: '',
    ADMIN_EMAILS: ADMIN_EMAIL,
    METRICS_TOKEN,
    ALLOWED_ORIGINS: 'http://localhost:3000',
    // AI: no key, no base URL, so src/ai has no route and makes no call.
    NINEROUTER_BASE_URL: '',
    NINEROUTER_API_KEY: ''
  };
}

/** Worker env on top of apiEnv: every loop that would call out is off; tests opt back in. */
export function workerEnv(options) {
  const { apiUrl = null } = options;
  return {
    ...apiEnv(options),
    FRONTEND_REVALIDATE_SECRET: REVALIDATE_SECRET,
    IMAGE_ORIGIN_URL: apiUrl || CLOSED_PORT,
    SYNC_INTERVAL_MS: 60000,
    SYNC_PAGES_PER_RUN: 1,
    SYNC_CONCURRENCY: 2,
    REQUEST_TIMEOUT_MS: 5000,
    KKPHIM_REQUEST_MIN_INTERVAL_MS: 0,
    NGUONC_REQUEST_MIN_INTERVAL_MS: 0,
    BACKFILL_ENABLED: 'false',
    STALE_SOURCE_MODE: 'off',
    MERGE_DUPLICATES_MODE: 'off',
    PROVIDER_TMDB_MODE: 'off',
    TMDB_IDENTITY_MODE: 'off',
    TMDB_SEASON_INFER_MODE: 'off',
    TMDB_MATCH_AI_MODE: 'off',
    TMDB_MATCH_AI_LOOP: 'false',
    TMDB_MATCH_ENABLED: 'false',
    CATALOG_AUDIT_MODE: 'off',
    CATALOG_AUDIT_MEMORY_MODE: 'off',
    MDBLIST_BACKFILL_ENABLED: 'false',
    IMAGE_HEAL_ENABLED: 'false',
    IMAGE_HOST_CHECK_ENABLED: 'false',
    IMAGE_PREWARM_ENABLED: 'false'
  };
}

function captureLogs(child) {
  const lines = [];
  const push = (stream) => (chunk) => {
    for (const line of String(chunk).split('\n')) if (line) lines.push(stream + ' ' + line);
    if (lines.length > 5000) lines.splice(0, lines.length - 5000);
  };
  child.stdout.on('data', push('[out]'));
  child.stderr.on('data', push('[err]'));
  return lines;
}

function spawnProcess(kind, entry, env) {
  const child = spawn(process.execPath, [entry], { cwd: backendDir, env: baseProcessEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = captureLogs(child);
  let exit = null;
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exit = { code, signal };
      resolve(exit);
    });
  });
  const tail = (count = LOG_TAIL) => lines.slice(-count).join('\n');
  const handle = {
    kind,
    child,
    env,
    logs: () => lines.slice(),
    tail,
    exited,
    get exit() { return exit; },
    /** SIGTERM and wait for a clean exit; a SIGKILL after `graceMs` throws. */
    async stop({ graceMs = 10000 } = {}) {
      if (exit) return exit;
      child.kill('SIGTERM');
      // A cleared timer: a pending 10 s sleep kept every test file alive 10 s after its last test.
      let handleTimer;
      const timer = new Promise((resolve) => { handleTimer = setTimeout(() => resolve('timeout'), graceMs); });
      const outcome = await Promise.race([exited, timer]);
      clearTimeout(handleTimer);
      if (outcome === 'timeout') {
        child.kill('SIGKILL');
        await exited;
        throw new Error(kind + ' ignored SIGTERM for ' + graceMs + ' ms; last log lines:\n' + tail());
      }
      return exit;
    }
  };
  return handle;
}

async function failWithLogs(handle, error) {
  if (!handle.exit) {
    handle.child.kill('SIGKILL');
    await handle.exited;
  }
  throw new Error(handle.kind + ' did not become ready: ' + error.message + '\nlast ' + LOG_TAIL + ' log lines:\n' + handle.tail());
}

/**
 * `node src/server.js` with apiEnv + `env` overrides. Ready when /healthz answers with any status
 * (it stays 503 until a heartbeat exists). Returns the handle plus { url, port }.
 */
export async function spawnApi(options = {}) {
  const port = options.port || await freePort();
  const imageCacheDir = options.imageCacheDir || await mkdtemp(path.join(os.tmpdir(), 'bf-test-images-'));
  const env = { ...apiEnv({ ...options, port, imageCacheDir }), ...(options.env || {}) };
  const handle = spawnProcess('api', 'src/server.js', env);
  const url = 'http://127.0.0.1:' + port;
  try {
    await waitFor(async () => {
      if (handle.exit) throw new Error('exited ' + JSON.stringify(handle.exit));
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(2000) });
      await response.arrayBuffer();
      return true;
    }, { timeoutMs: options.readyTimeoutMs || 30000, what: 'api /healthz' });
  } catch (error) {
    await failWithLogs(handle, error);
  }
  const stop = handle.stop;
  return Object.assign(handle, {
    url,
    port,
    imageCacheDir,
    async stop(stopOptions) {
      try {
        return await stop(stopOptions);
      } finally {
        if (!options.imageCacheDir) await rm(imageCacheDir, { recursive: true, force: true });
      }
    }
  });
}

/**
 * `node src/worker.js` with workerEnv + `env` overrides. Ready when the heartbeat in Valkey is
 * newer than the spawn (pass `waitForHeartbeat: false` to skip). `apiUrl` feeds IMAGE_ORIGIN_URL.
 */
export async function spawnWorker(options = {}) {
  const port = options.port || await freePort();
  const imageCacheDir = options.imageCacheDir || await mkdtemp(path.join(os.tmpdir(), 'bf-test-images-'));
  const env = { ...workerEnv({ ...options, port, imageCacheDir }), ...(options.env || {}) };
  const started = Date.now();
  const handle = spawnProcess('worker', 'src/worker.js', env);
  if (options.waitForHeartbeat !== false) {
    try {
      await waitFor(async () => {
        if (handle.exit) throw new Error('exited ' + JSON.stringify(handle.exit));
        const heartbeat = await readHeartbeat(options.redisUrl);
        return heartbeat && Date.parse(heartbeat.updated_at) >= started - 1000;
      }, { timeoutMs: options.readyTimeoutMs || 60000, intervalMs: 200, what: 'worker heartbeat' });
    } catch (error) {
      await failWithLogs(handle, error);
    }
  }
  const stop = handle.stop;
  return Object.assign(handle, {
    imageCacheDir,
    async stop(stopOptions) {
      try {
        return await stop(stopOptions);
      } finally {
        if (!options.imageCacheDir) await rm(imageCacheDir, { recursive: true, force: true });
      }
    }
  });
}

// ---- one-call setup ----------------------------------------------------------------------------

/**
 * Postgres + Valkey + a fresh database for `label` + a pg pool on it.
 * `close()` ends the pool, drops the database and stops any container this call started.
 */
export async function openTestStack(label) {
  const postgres = await startPostgres();
  const valkey = await startValkey();
  const database = await createTestDatabase(postgres.url, label);
  await flushValkey(valkey.url);
  const pool = new pg.Pool({ connectionString: database.url, max: 4 });
  pool.on('error', () => {});
  return {
    databaseUrl: database.url,
    databaseName: database.name,
    redisUrl: valkey.url,
    pool,
    async close() {
      await pool.end().catch(() => {});
      await database.drop().catch(() => {});
      await valkey.stop();
      await postgres.stop();
    }
  };
}
