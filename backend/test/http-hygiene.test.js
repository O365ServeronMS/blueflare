import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  CACHE_200,
  JSON_TYPE,
  call,
  httpEnabled,
  openHttpContext,
  spawnRawApi,
  uniqueIp
} from '../testkit/http-helpers.js';

// Method/path hygiene, CORS as coded in server.js allowedOrigin(), and a second API whose Valkey
// is unreachable (REDIS_URL on a closed port) with an empty METRICS_TOKEN.
// Gated on TEST_DATABASE_URL and TEST_REDIS_URL (httpEnabled); verify.sh selects DB files by that name.
const dbTest = httpEnabled ? test : test.skip;
const HANG_MS = 2500;

let ctx;
let degraded;
const get = (path, options) => call(ctx.api.url, path, options);

before(async () => {
  if (!httpEnabled) return;
  ctx = await openHttpContext('http-hygiene');
  degraded = await spawnRawApi({
    databaseUrl: ctx.stack.databaseUrl,
    redisUrl: 'redis://127.0.0.1:' + await ctx.kit.freePort(),
    fake: ctx.fake,
    env: { METRICS_TOKEN: '' }
  });
});

after(async () => {
  const errors = [];
  try { await degraded?.stop({ graceMs: 3000 }); } catch (error) { errors.push(error); }
  try { await ctx?.close(); } catch (error) { errors.push(error); }
  if (errors.length) throw errors[0];
});

/** fetch that resolves to { status: 'timeout' } instead of throwing when nothing answers. */
async function settle(baseUrl, path, options = {}) {
  try {
    return await call(baseUrl, path, { timeoutMs: HANG_MS, ...options });
  } catch (error) {
    if (error.name === 'TimeoutError') return { status: 'timeout' };
    throw error;
  }
}

dbTest('unknown paths are 404 JSON without x-blueflare-cache and without a public cache-control', async () => {
  for (const path of ['/', '/api', '/api/', '/api/movie', '/api/movie/', '/api/movie/a/b', '/api/movies/seed-le-001', '/api/movies/seed-le-001/reviews/2', '/api/person', '/api/lists', '/favicon.ico', '/robots.txt', '/i', '/.env', '/api/internal/revalidate']) {
    const result = await get(path);
    assert.equal(result.status, 404, path);
    assert.equal(result.headers.get('content-type'), JSON_TYPE, path);
    assert.deepEqual(result.body, { error: 'Not found' }, path);
    assert.equal(result.headers.get('x-blueflare-cache'), null, path);
    assert.doesNotMatch(result.headers.get('cache-control') || '', /public|immutable/, path);
  }
});

dbTest('catalog endpoints answer 405 to non-GET methods and HEAD like GET without a body', async () => {
  for (const path of ['/api/list?type=phim-le', '/api/movie/seed-le-001', '/api/home-data', '/api/cards?slugs=seed-le-001', '/api/health', '/i/m/x.webp']) {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const result = await get(path, { method, body: method === 'DELETE' ? undefined : '{}' });
      assert.equal(result.status, 405, method + ' ' + path);
      assert.deepEqual(result.body, { error: 'Method not allowed' });
      assert.equal(result.headers.get('x-blueflare-cache'), null);
    }
  }
  const head = await get('/api/list?type=phim-bo', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('cache-control'), CACHE_200);
  assert.equal(head.buffer.length, 0);
});

dbTest('CORS: allowed origins are echoed with Vary: Origin, others get no CORS headers', async () => {
  const allowed = ['http://localhost:3000', 'https://phim.bluesia.net', 'https://img.bluesia.net', 'https://bluesia.net', 'http://127.0.0.1:5173', 'http://[::1]:3000'];
  for (const origin of allowed) {
    const result = await get('/api/countries', { headers: { origin } });
    assert.equal(result.headers.get('access-control-allow-origin'), origin, origin);
    assert.equal(result.headers.get('vary'), 'Origin');
    assert.equal(result.headers.get('access-control-allow-methods'), 'GET, OPTIONS');
    const preflight = await get('/api/list', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    assert.equal(preflight.headers.get('access-control-max-age'), '86400');
  }
  const refused = ['https://evil.example', 'http://phim.bluesia.net', 'https://bluesia.net.evil.example', 'https://evilbluesia.net', 'null', 'not a url', 'http://localhost.evil.example'];
  for (const origin of refused) {
    const result = await get('/api/countries', { headers: { origin } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('access-control-allow-origin'), null, origin);
    assert.equal(result.headers.get('vary'), null, origin);
    const preflight = await get('/api/list', { method: 'OPTIONS', headers: { origin } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null, origin);
  }
  // 404s and errors carry CORS too (the browser must be able to read them).
  const missing = await get('/api/movie/khong-ton-tai', { headers: { origin: 'https://phim.bluesia.net' } });
  assert.equal(missing.headers.get('access-control-allow-origin'), 'https://phim.bluesia.net');
});

dbTest('account routes never carry CORS headers, even for an allowed origin', async () => {
  const headers = { origin: 'https://phim.bluesia.net', 'x-forwarded-for': uniqueIp() };
  const me = await get('/api/me', { headers });
  assert.equal(me.status, 401);
  assert.equal(me.headers.get('access-control-allow-origin'), null);
  const preflight = await get('/api/auth/login', { method: 'OPTIONS', headers });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  assert.equal(preflight.headers.get('cache-control'), 'no-store');
});

// Regression: was a 5xx before the fix.
dbTest('malformed percent-encoding in a slug path is a 4xx, not a 503', async () => {
  if (!httpEnabled) return;
  for (const path of ['/api/movie/%E0%A4%A', '/api/person/%E0%A4%A', '/api/movies/%E0%A4%A/reviews', '/api/recommendations/%E0%A4%A', '/api/movie/%']) {
    const result = await get(path);
    assert.ok(result.status >= 400 && result.status < 500, path + ' -> ' + result.status);
  }
});

dbTest('malformed query strings never 5xx on the list endpoints', async () => {
  for (const path of ['/api/list?type=%E0%A4%A', '/api/search?keyword=%E0%A4%A', '/api/genre?slug=%', '/api/cards?slugs=%E0%A4%A', '/api/list?page=%', '/api/list?type[]=x&type=y']) {
    const result = await get(path);
    assert.ok(result.status < 500, path + ' -> ' + result.status);
  }
});

dbTest('a very long path or query is answered, not dropped', async () => {
  const longSlug = await get('/api/movie/' + 'a'.repeat(4000));
  assert.equal(longSlug.status, 404);
  const longQuery = await get('/api/search?keyword=' + 'a'.repeat(6000));
  assert.equal(longQuery.status, 200);
});

dbTest('degraded Valkey: /api/metrics is 404 no-store while METRICS_TOKEN is empty, whatever the header', async () => {
  for (const headers of [{}, { 'x-blueflare-metrics': '' }, { 'x-blueflare-metrics': 'anything' }]) {
    const result = await call(degraded.url, '/api/metrics', { headers });
    assert.equal(result.status, 404);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.deepEqual(result.body, { error: 'Not found' });
  }
});

dbTest('degraded Valkey: image variants are still served from Postgres + disk', async () => {
  const result = await call(degraded.url, '/i/d/' + ctx.SEED.assetId('poster-05.png') + '.webp');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-type'), 'image/webp');
});

dbTest('degraded Valkey: accounts fail open to in-memory rate-limit counters', async () => {
  const headers = { 'x-forwarded-for': uniqueIp() };
  const created = await call(degraded.url, '/api/auth/register', { method: 'POST', headers, json: { email: 'degraded-' + process.pid + '@seed.test', password: 'correct horse battery' } });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const me = await call(degraded.url, '/api/me', { headers: { ...headers, authorization: 'Bearer ' + created.body.token } });
  assert.equal(me.status, 200);
  assert.ok(degraded.logs().some((line) => line.includes('rate-limit store unavailable')), 'fail-open is logged');
});

// Regression (cache.js fail-fast fix).
dbTest('degraded Valkey: /api/health and /healthz answer 503 degraded promptly', async () => {
  if (!httpEnabled) return;
  for (const path of ['/api/health', '/healthz']) {
    const result = await settle(degraded.url, path);
    assert.equal(result.status, 503, path + ' -> ' + result.status);
    assert.equal(result.body.valkey.ok, false);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
});

// Regression (cache.js fail-fast fix).
dbTest('degraded Valkey: catalog endpoints answer from Postgres instead of hanging', async () => {
  if (!httpEnabled) return;
  const paths = ['/api/list?type=phim-le', '/api/movie/seed-le-001', '/api/home-data', '/api/movie/khong-ton-tai', '/api/person/khong-ton-tai'];
  const results = await Promise.all(paths.map((path) => settle(degraded.url, path)));
  results.forEach((result, index) => {
    assert.notEqual(result.status, 'timeout', paths[index] + ' hung');
    assert.ok(result.status < 500, paths[index] + ' -> ' + result.status);
  });
});

// Regression (cache.js fail-fast fix).
dbTest('degraded Valkey: SIGTERM still exits cleanly', async () => {
  if (!httpEnabled) return;
  const { exit, killed } = await degraded.stop({ graceMs: 3000 });
  assert.equal(killed, false, 'needed SIGKILL');
  assert.deepEqual(exit, { code: 0, signal: null });
});
