// Shared setup and assertions for the backend/test/http-*.test.js contract files: one seeded
// per-file database, one fake upstream and one spawned API (`node src/server.js`) per file.
import assert from 'node:assert/strict';

const TEST_DB = process.env.TEST_DATABASE_URL || '';
const TEST_REDIS = process.env.TEST_REDIS_URL || '';

/** Same gate as the other integration files: both URLs set and a database name containing "test". */
export const httpEnabled = Boolean(TEST_DB && TEST_REDIS && /test/i.test(new URL(TEST_DB || 'x:/').pathname));

// Origin headers from API.md / infra/CLOUDFLARE.md ("API routes at the edge"); <stale> is the
// default RESPONSE_CACHE_STALE_SECONDS (86400), which the spawned API does not override.
export const STALE_SECONDS = 86400;
export const CACHE_200 = 'public, max-age=60, stale-while-revalidate=' + STALE_SECONDS + ', stale-if-error=' + STALE_SECONDS;
/** Answers no invalidation can drop by name (invalidation.js) are served stale for 5 minutes at most. */
export const CACHE_200_UNNAMED = 'public, max-age=60, stale-while-revalidate=300, stale-if-error=' + STALE_SECONDS;
export const CACHE_404 = 'public, max-age=30, stale-while-revalidate=60';
export const JSON_TYPE = 'application/json; charset=utf-8';
/** getOrBuild cache statuses (cache.js): a miss builds from Postgres, a repeat is a Valkey hit. */
export const MISS = 'POSTGRES';
export const HIT = 'VALKEY-HIT';

/**
 * SIGTERM a spawned API/worker and wait for its exit, then let its own stop() clean up.
 * stack.js stop() races the exit against a ref'd 10 s sleep it never clears, which keeps the
 * test process alive 10 s after the last test; the grace timer here is unref'd.
 */
export async function stopProcess(handle, { graceMs = 10000 } = {}) {
  if (!handle) return null;
  if (!handle.exit) {
    handle.child.kill('SIGTERM');
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), graceMs); timer.unref(); });
    const outcome = await Promise.race([handle.exited, timeout]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      handle.child.kill('SIGKILL');
      await handle.exited;
      await handle.stop().catch(() => {});
      throw new Error(handle.kind + ' ignored SIGTERM for ' + graceMs + ' ms; last log lines:\n' + handle.tail());
    }
  }
  return handle.stop();
}

/** What a request path must never call (root CLAUDE.md, "Background jobs"); source images are the API's to fetch. */
const WORKER_ONLY = ['/nguonc', '/kkphim', '/tmdb/', '/mdblist', '/revalidate'];

/**
 * Open the stack, seed it and spawn the API. Returns a context whose `close()` tears everything
 * down step by step (each step runs even when an earlier one failed). It fails the file when the API
 * did not exit cleanly on SIGTERM or called a provider, TMDB or MDBList (since the last fake.reset()).
 * `prepare(ctx)` runs after the seed and before the API starts (extra rows for this file).
 */
export async function openHttpContext(label, { env = {}, prepare } = {}) {
  const [stackKit, upstream, seed] = await Promise.all([
    import('./stack.js'),
    import('./fakeUpstream.js'),
    import('./seed.js')
  ]);
  const ctx = { kit: stackKit, seed, SEED: seed.SEED, stack: null, fake: null, api: null };
  ctx.close = async () => {
    const errors = [];
    const stopApi = async () => {
      const exit = await stopProcess(ctx.api);
      if (exit && (exit.code !== 0 || exit.signal)) throw new Error('api exited ' + JSON.stringify(exit) + ' on SIGTERM:\n' + ctx.api.tail());
    };
    const noWorkerCalls = () => assert.deepEqual(
      WORKER_ONLY.flatMap((prefix) => ctx.fake?.calls({ prefix }) ?? []).map((made) => made.method + ' ' + made.path), [],
      'the API called something only the worker may call');
    for (const step of [stopApi, noWorkerCalls, () => ctx.fake?.close(), () => ctx.stack?.close()]) {
      try { await step(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors[0];
  };
  try {
    ctx.stack = await stackKit.openTestStack(label);
    ctx.fake = await upstream.startFakeUpstream();
    await seed.seedCatalog(ctx.stack.pool, { imageBaseUrl: ctx.fake.imageBaseUrl });
    if (prepare) await prepare(ctx);
    ctx.api = await stackKit.spawnApi({ databaseUrl: ctx.stack.databaseUrl, redisUrl: ctx.stack.redisUrl, fake: ctx.fake, env });
  } catch (error) {
    await ctx.close().catch(() => {});
    throw error;
  }
  return ctx;
}

/**
 * fetch against `baseUrl`; returns { status, headers, text, body } where body is parsed JSON
 * when the response is JSON (null otherwise). Never follows redirects.
 */
export async function call(baseUrl, path, { method = 'GET', headers = {}, body, json, timeoutMs = 15000 } = {}) {
  const init = { method, headers: { ...headers }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers['content-type'] = 'application/json';
  } else if (body !== undefined) {
    init.body = body;
  }
  const response = await fetch(baseUrl + path, init);
  const buffer = Buffer.from(await response.arrayBuffer());
  const text = buffer.toString('utf8');
  let parsed = null;
  if ((response.headers.get('content-type') || '').includes('application/json') && text) parsed = JSON.parse(text);
  return { path, status: response.status, headers: response.headers, text, buffer, body: parsed };
}

/** Search, cards, person and list pages past INVALIDATE_PAGE_DEPTH (3) have no key an invalidation names. */
function cacheControlFor(path) {
  const { pathname, searchParams } = new URL(path, 'http://api.test');
  const unnamed = /^\/api\/(search|cards|person)(\/|$)/.test(pathname) || (pathname === '/api/list' && Number(searchParams.get('page')) > 3);
  return unnamed ? CACHE_200_UNNAMED : CACHE_200;
}

/** A cacheable catalog 200: JSON, the public cache-control and an x-blueflare-cache status. */
export function assertCatalog200(result, cacheStatus) {
  assert.equal(result.status, 200, result.text.slice(0, 300));
  assert.equal(result.headers.get('content-type'), JSON_TYPE);
  assert.equal(result.headers.get('cache-control'), cacheControlFor(result.path), result.path);
  assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
  if (cacheStatus) assert.equal(result.headers.get('x-blueflare-cache'), cacheStatus);
  else assert.ok(result.headers.get('x-blueflare-cache'), 'x-blueflare-cache present');
}

/** The documented short-lived 404 of movie/person (never x-blueflare-cache). */
export function assertCatalog404(result, error) {
  assert.equal(result.status, 404, result.text.slice(0, 300));
  assert.equal(result.headers.get('content-type'), JSON_TYPE);
  assert.equal(result.headers.get('cache-control'), CACHE_404);
  assert.equal(result.headers.get('x-blueflare-cache'), null);
  assert.deepEqual(result.body, { error });
}

/** First request builds (MISS), the identical second request is a Valkey HIT with the same body. */
export async function assertMissThenHit(baseUrl, path) {
  const first = await call(baseUrl, path);
  assertCatalog200(first, MISS);
  const second = await call(baseUrl, path);
  assertCatalog200(second, HIT);
  assert.equal(second.text, first.text);
  return first;
}

/** The list envelope every list-like endpoint shares. */
export function assertListEnvelope(body, { titlePage } = {}) {
  assert.equal(body.status, 'success');
  assert.ok(Array.isArray(body.data.items));
  if (titlePage !== undefined) assert.equal(body.data.titlePage, titlePage);
  const pagination = body.data.params.pagination;
  assert.deepEqual(Object.keys(pagination).sort(), ['currentPage', 'totalItems', 'totalItemsPerPage', 'totalPages']);
  return pagination;
}

let ipCounter = 0;
/** A unique X-Forwarded-For per call (10.<pid>.<n>.<n>), so rate limits never collide between tests. */
export function uniqueIp() {
  ipCounter += 1;
  return '10.' + (process.pid % 250) + '.' + Math.floor(ipCounter / 250) + '.' + (ipCounter % 250);
}

/**
 * `node src/server.js` for a degraded-dependency case, where stack.spawnApi cannot be used: its
 * readiness probe is /healthz, which never answers while Valkey is unreachable. Ready when the
 * process logs "listening". Same explicit env rules as stack.js (apiEnv + PATH, HOME,
 * NODE_V8_COVERAGE). `stop({ graceMs })` resolves { exit, killed } and never throws.
 */
export async function spawnRawApi({ databaseUrl, redisUrl, fake = null, env = {}, readyTimeoutMs = 30000 }) {
  const [{ spawn }, { mkdtemp, rm }, os, path, stackKit] = await Promise.all([
    import('node:child_process'), import('node:fs/promises'), import('node:os'), import('node:path'), import('./stack.js')
  ]);
  const port = await stackKit.freePort();
  const imageCacheDir = await mkdtemp(path.join(os.tmpdir(), 'bf-test-images-'));
  const merged = { ...stackKit.apiEnv({ databaseUrl, redisUrl, port, imageCacheDir, fake }), ...env };
  const childEnv = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: process.env.HOME || os.tmpdir() };
  if (process.env.NODE_V8_COVERAGE) childEnv.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  for (const [key, value] of Object.entries(merged)) if (value !== undefined && value !== null) childEnv[key] = String(value);
  const child = spawn(process.execPath, ['src/server.js'], { cwd: stackKit.backendDir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  let exit = null;
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => { exit = { code, signal }; resolve(exit); }));
  let onListening;
  const listening = new Promise((resolve) => { onListening = resolve; });
  for (const [stream, tag] of [[child.stdout, '[out]'], [child.stderr, '[err]']]) {
    stream.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (!line) continue;
        lines.push(tag + ' ' + line);
        if (line.includes('[api] listening')) onListening();
      }
      if (lines.length > 2000) lines.splice(0, lines.length - 2000);
    });
  }
  const tail = (count = 40) => lines.slice(-count).join('\n');
  const handle = {
    url: 'http://127.0.0.1:' + port,
    port,
    child,
    logs: () => lines.slice(),
    tail,
    get exit() { return exit; },
    async stop({ graceMs = 10000 } = {}) {
      let killed = false;
      if (!exit) {
        child.kill('SIGTERM');
        let timer;
        const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), graceMs); timer.unref(); });
        if ((await Promise.race([exited, timeout])) === 'timeout') {
          killed = true;
          child.kill('SIGKILL');
          await exited;
        }
        clearTimeout(timer);
      }
      await rm(imageCacheDir, { recursive: true, force: true });
      return { exit, killed };
    }
  };
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), readyTimeoutMs); timer.unref(); });
  const outcome = await Promise.race([listening.then(() => 'ready'), exited.then(() => 'exited'), deadline]);
  clearTimeout(timer);
  if (outcome !== 'ready') {
    await handle.stop({ graceMs: 1000 });
    throw new Error('api did not log "listening" (' + outcome + '):\n' + tail());
  }
  return handle;
}
