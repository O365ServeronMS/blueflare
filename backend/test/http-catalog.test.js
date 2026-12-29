import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  CACHE_200,
  CACHE_200_UNNAMED,
  HIT,
  JSON_TYPE,
  MISS,
  assertCatalog200,
  assertCatalog404,
  assertListEnvelope,
  assertMissThenHit,
  call,
  httpEnabled,
  openHttpContext
} from '../testkit/http-helpers.js';

// HTTP contract of the catalog list endpoints, health and metrics against the real API process
// (backend/API.md, infra/CLOUDFLARE.md "API routes at the edge"). Gated on TEST_DATABASE_URL and
// TEST_REDIS_URL like the other integration files.
const dbTest = httpEnabled ? test : test.skip;

let ctx;
let SEED;
const get = (path, options) => call(ctx.api.url, path, options);

before(async () => {
  if (!httpEnabled) return;
  ctx = await openHttpContext('http-catalog');
  SEED = ctx.SEED;
});

after(async () => {
  await ctx?.close();
});

const slugs = (body) => body.data.items.map((item) => item.slug);

dbTest('/healthz and /api/health: 503 without a heartbeat, 200 with a fresh one, 503 when stale or failed', async () => {
  for (const path of ['/healthz', '/api/health']) {
    const missing = await get(path);
    assert.equal(missing.status, 503);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    assert.equal(missing.headers.get('content-type'), JSON_TYPE);
    assert.equal(missing.headers.get('x-blueflare-cache'), null);
    assert.equal(missing.body.status, 'degraded');
    assert.equal(missing.body.worker.reason, 'missing');
    assert.equal(missing.body.postgres.ok, true);
    assert.equal(missing.body.valkey.ok, true);
  }

  await ctx.kit.writeHeartbeat(ctx.stack.redisUrl, { status: 'ok', stage: 'idle', failure_streak: 0 });
  for (const path of ['/healthz', '/api/health']) {
    const healthy = await get(path);
    assert.equal(healthy.status, 200, healthy.text);
    assert.equal(healthy.headers.get('cache-control'), 'no-store');
    assert.equal(healthy.body.status, 'ok');
    assert.equal(healthy.body.worker.ok, true);
    assert.equal(healthy.body.worker.heartbeat.status, 'ok');
    assert.equal(healthy.body.cacheVersion, '1');
    assert.ok(Array.isArray(healthy.body.providers));
    assert.ok(!Number.isNaN(Date.parse(healthy.body.timestamp)));
  }

  await ctx.kit.writeHeartbeat(ctx.stack.redisUrl, { status: 'ok', updatedAt: Date.now() - 24 * 60 * 60 * 1000 });
  const stale = await get('/api/health');
  assert.equal(stale.status, 503);
  assert.equal(stale.body.worker.ok, false);
  assert.equal(stale.body.worker.reason, 'stale');

  await ctx.kit.writeHeartbeat(ctx.stack.redisUrl, { status: 'failed' });
  const failed = await get('/healthz');
  assert.equal(failed.status, 503);
  assert.equal(failed.body.worker.ok, false);

  await ctx.kit.writeHeartbeat(ctx.stack.redisUrl, { status: 'ok' });
});

dbTest('/api/health names the driver of the cycle in n8n mode, and only then', async () => {
  await ctx.kit.writeHeartbeat(ctx.stack.redisUrl, { status: 'ok', driver: 'n8n', last_n8n_cycle_at: '2026-01-01T00:00:00.000Z' });
  assert.equal((await get('/api/health')).body.worker.heartbeat.driver, 'n8n');
  await ctx.kit.writeHeartbeat(ctx.stack.redisUrl, { status: 'ok' });
  assert.ok(!('driver' in (await get('/api/health')).body.worker.heartbeat));
});

dbTest('/api/health lists the phases that failed in the last cycle, by name; [] when the heartbeat says nothing', async () => {
  await ctx.kit.writeHeartbeat(ctx.stack.redisUrl, { status: 'running', failed_phases: ['nguonc-head', 'image-prewarm'], stopped_at: '2026-01-01T00:00:00.000Z' });
  const { body } = await get('/api/health');
  assert.deepEqual(body.worker.heartbeat.failed_phases, ['nguonc-head', 'image-prewarm']);
  assert.ok(!('stopped_at' in body.worker.heartbeat));
  await ctx.kit.writeHeartbeat(ctx.stack.redisUrl, { status: 'ok' });
  assert.deepEqual((await get('/api/health')).body.worker.heartbeat.failed_phases, []);
});

dbTest('/api/metrics: 401 without or with a wrong token, 200 with the right one, always no-store', async () => {
  const none = await get('/api/metrics');
  assert.equal(none.status, 401);
  assert.equal(none.headers.get('cache-control'), 'no-store');
  assert.deepEqual(none.body, { error: 'Unauthorized' });

  const wrong = await get('/api/metrics', { headers: { 'x-blueflare-metrics': 'wrong-token' } });
  assert.equal(wrong.status, 401);
  // Same length as the real token, so the timingSafeEqual branch runs.
  const sameLength = await get('/api/metrics', { headers: { 'x-blueflare-metrics': 'x'.repeat(ctx.kit.METRICS_TOKEN.length) } });
  assert.equal(sameLength.status, 401);

  const right = await get('/api/metrics', { headers: { 'x-blueflare-metrics': ctx.kit.METRICS_TOKEN } });
  assert.equal(right.status, 200, right.text);
  assert.equal(right.headers.get('cache-control'), 'no-store');
  assert.equal(right.headers.get('content-type'), JSON_TYPE);
  assert.equal(typeof right.body, 'object');
  assert.ok(right.body !== null);
});

dbTest('/api/home-data: hero in seed order, Valkey MISS then HIT', async () => {
  const first = await assertMissThenHit(ctx.api.url, '/api/home-data');
  assert.deepEqual(first.body.heroMovies.map((movie) => movie.slug), [...SEED.heroSlugs]);
  for (const movie of first.body.heroMovies) {
    assert.match(movie.thumb_url, /\/i\/m\/[0-9a-f-]{36}\.webp$/);
    assert.match(movie.poster_url, /\/i\/d\/[0-9a-f-]{36}\.webp$/);
  }
  assert.ok(!JSON.stringify(first.body).includes('seed-le-hidden'), 'hidden rows never reach the home payload');
});

dbTest('/api/list: every type, page 1/2/last and beyond-last is clamped to the last page', async () => {
  for (const type of SEED.listTypes) {
    const total = SEED.totalPages(type);
    for (const pageNumber of [...new Set([1, 2, total])]) {
      const result = await get('/api/list?type=' + type + '&page=' + pageNumber);
      assertCatalog200(result, MISS);
      const pagination = assertListEnvelope(result.body);
      const expectedPage = Math.min(pageNumber, total);
      assert.deepEqual(slugs(result.body), SEED.page(type, expectedPage), type + ' page ' + pageNumber);
      assert.deepEqual(pagination, {
        totalItems: SEED.count(type),
        totalItemsPerPage: SEED.pageSize,
        currentPage: expectedPage,
        totalPages: total
      });
    }
    const beyond = await get('/api/list?type=' + type + '&page=' + (total + 5));
    assertCatalog200(beyond);
    assert.deepEqual(slugs(beyond.body), SEED.page(type, total), type + ' beyond-last');
    assert.equal(beyond.body.data.params.pagination.currentPage, total);
  }
});

dbTest('/api/list: the default order is the seed order and never includes hidden rows', async () => {
  const all = [];
  const type = 'phim-le';
  for (let pageNumber = 1; pageNumber <= SEED.totalPages(type); pageNumber += 1) {
    const result = await get('/api/list?type=' + type + '&page=' + pageNumber);
    all.push(...slugs(result.body));
  }
  assert.deepEqual(all, SEED.order(type));
  for (const hidden of SEED.hiddenSlugs) assert.ok(!all.includes(hidden));
  const latest = await get('/api/list');
  assert.deepEqual(slugs(latest.body), SEED.firstPage('phim-moi-cap-nhat'), 'type defaults to phim-moi-cap-nhat');
});

dbTest('/api/list: bad page values fall back to page 1, a huge page is clamped', async () => {
  const pageOne = SEED.firstPage('phim-le');
  for (const value of ['0', '-1', 'abc', '', '1.9']) {
    const result = await get('/api/list?type=phim-le&page=' + encodeURIComponent(value));
    assertCatalog200(result);
    assert.deepEqual(slugs(result.body), pageOne, 'page=' + value);
    assert.equal(result.body.data.params.pagination.currentPage, 1);
  }
  const huge = await get('/api/list?type=phim-le&page=10001');
  assertCatalog200(huge);
  assert.deepEqual(slugs(huge.body), SEED.page('phim-le', SEED.totalPages('phim-le')));
});

dbTest('/api/list: an unknown type is 404 with the short public cache and writes no cache key', async () => {
  assertCatalog404(await get('/api/list?type=khong-co-loai-nay'), 'List type not found');
  assertCatalog404(await get('/api/list?type=khong-co-loai-nay&page=2&sort=rating'), 'List type not found');
  assertCatalog404(await get('/api/list?type=' + encodeURIComponent("'; drop table movies; --%_")), 'List type not found');
  const redis = await ctx.kit.redisClient(ctx.stack.redisUrl);
  try {
    const keys = await redis.keys('response:*');
    for (const key of keys) assert.doesNotMatch(key, /khong-co-loai-nay|drop table/, key);
  } finally {
    await redis.quit();
  }
  // The five valid types (and the default, and a case/space variant of one) still answer 200.
  for (const type of ['', 'phim-moi-cap-nhat', 'phim-le', 'phim-bo', 'hoat-hinh', 'tv-shows', '%20PHIM-LE%20']) {
    const result = await get('/api/list' + (type ? '?type=' + type : ''));
    assertCatalog200(result);
    assertListEnvelope(result.body);
  }
});

dbTest('/api/list?sort=rating: honoured on phim-le/phim-bo/tv-shows, ignored elsewhere', async () => {
  for (const type of ['phim-le', 'phim-bo', 'tv-shows']) {
    const sorted = await assertMissThenHit(ctx.api.url, '/api/list?type=' + type + '&sort=rating');
    const items = sorted.body.data.items;
    assert.ok(items.length > 0, type);
    for (const item of items) {
      assert.ok(['imdb', 'tmdb'].includes(item.sort_rating.source), type + ' ' + item.slug);
      assert.equal(typeof item.sort_rating.value, 'number');
    }
    assert.notDeepEqual(slugs(sorted.body), SEED.firstPage(type).slice(0, items.length), type + ' order differs from default');
    // Trimmed and case-insensitive: same key, so a Valkey hit.
    const variant = await get('/api/list?type=' + type + '&sort=%20RATING%20');
    assertCatalog200(variant, HIT);
    assert.equal(variant.text, sorted.text);
  }
  // One row per TV show: the season-less row of the shared tmdb_id wins.
  const series = await get('/api/list?type=phim-bo&sort=rating');
  const kingdom = slugs(series.body).filter((slug) => slug.startsWith('seed-bo-vuong-quoc'));
  assert.deepEqual(kingdom, ['seed-bo-vuong-quoc']);
  // Rows without a usable score are excluded.
  const singles = await get('/api/list?type=phim-le&sort=rating');
  assert.ok(!slugs(singles.body).includes('seed-le-score-none'));
  assert.ok(!slugs(singles.body).includes('seed-le-004'), 'no imdb/tmdb score');

  for (const type of ['phim-moi-cap-nhat', 'hoat-hinh']) {
    const ignored = await get('/api/list?type=' + type + '&sort=rating');
    assertCatalog200(ignored, HIT); // same key as the default list requested earlier
    assert.deepEqual(slugs(ignored.body), SEED.firstPage(type));
    assert.ok(ignored.body.data.items.every((item) => item.sort_rating === undefined));
  }
  const bogus = await get('/api/list?type=phim-le&sort=views');
  assertCatalog200(bogus, HIT);
  assert.deepEqual(slugs(bogus.body), SEED.firstPage('phim-le'));
  assert.ok(bogus.body.data.items.every((item) => item.sort_rating === undefined));
});

dbTest('cache keys ignore returnTo, analytics params, cookies, authorization and user agent', async () => {
  const plain = await get('/api/list?type=hoat-hinh&page=1');
  assertCatalog200(plain);
  const noisy = await get('/api/list?type=hoat-hinh&page=1&returnTo=%2Flist%2Fphim-bo%3Fpage%3D3&utm_source=x&fbclid=y', {
    headers: { cookie: 'bf_session=abc', authorization: 'Bearer abc', 'user-agent': 'TestAgent/9' }
  });
  assertCatalog200(noisy, HIT);
  assert.equal(noisy.text, plain.text);

  const redis = await ctx.kit.redisClient(ctx.stack.redisUrl);
  try {
    const keys = (await redis.keys('response:*')).filter((key) => !key.endsWith(':lock'));
    assert.ok(keys.includes('response:v1:list:hoat-hinh:1'), keys.join(','));
    assert.ok(keys.includes('response:v1:list-rating:phim-le:1'));
    for (const key of keys) assert.doesNotMatch(key, /returnTo|utm_|bf_session|Bearer|TestAgent/i);
  } finally {
    await redis.quit();
  }
});

dbTest('removed taxonomy routes (/api/genre, /api/country, /api/categories, /api/countries) answer 404', async () => {
  for (const path of ['/api/genre?slug=hanh-dong', '/api/country?slug=han-quoc&page=2', '/api/categories', '/api/countries']) {
    const result = await get(path);
    assert.equal(result.status, 404, path);
    assert.deepEqual(result.body, { error: 'Not found' }, path);
  }
});

dbTest('/api/search: plain, diacritics and their folded form, case-insensitive key', async () => {
  const plain = await assertMissThenHit(ctx.api.url, '/api/search?keyword=' + encodeURIComponent('Phim Hai Nguồn'));
  assertListEnvelope(plain.body);
  assert.ok(slugs(plain.body).includes('seed-le-two-sources'));

  const accented = await get('/api/search?keyword=' + encodeURIComponent('Hạ Cánh Nơi Anh'));
  assertCatalog200(accented);
  assert.ok(slugs(accented.body).includes('seed-le-diacritics'), slugs(accented.body).join(','));
  const folded = await get('/api/search?keyword=' + encodeURIComponent('ha canh noi anh'));
  assertCatalog200(folded);
  assert.ok(slugs(folded.body).includes('seed-le-diacritics'), slugs(folded.body).join(','));
  const original = await get('/api/search?keyword=' + encodeURIComponent('crash landing special'));
  assert.ok(slugs(original.body).includes('seed-le-diacritics'));

  // Keyword is trimmed, whitespace-collapsed and lower-cased in the key.
  const spaced = await get('/api/search?keyword=' + encodeURIComponent('  PHIM   hai nguồn '));
  assertCatalog200(spaced, HIT);
  assert.deepEqual(slugs(spaced.body), slugs(plain.body));

  const hidden = await get('/api/search?keyword=' + encodeURIComponent('Phim Lẻ Đã Ẩn'));
  assert.ok(!slugs(hidden.body).includes('seed-le-hidden'));
});

dbTest('/api/search: empty, 500-char and SQL-meta keywords never 5xx and match literally', async () => {
  const empty = await get('/api/search?keyword=');
  assertCatalog200(empty);
  assertListEnvelope(empty.body);
  const absent = await get('/api/search');
  assertCatalog200(absent);

  const long = await get('/api/search?keyword=' + 'x'.repeat(500));
  assertCatalog200(long);
  assert.deepEqual(long.body.data.items, []);

  // normalizeTitle drops punctuation before the ILIKE, so % and _ can never act as wildcards.
  const percent = await get('/api/search?keyword=' + encodeURIComponent('100% Hài'));
  assertCatalog200(percent);
  assert.deepEqual(slugs(percent.body), ['seed-le-percent']);
  const underscore = await get('/api/search?keyword=' + encodeURIComponent('_thật_'));
  assertCatalog200(underscore);
  assert.deepEqual(slugs(underscore.body), ['seed-le-percent'], 'an _ is not a wildcard');

  for (const keyword of ["O'Brien", '"Trích Dẫn"', "'", '"', '%', '_', '\\', "'; select pg_sleep(5); --"]) {
    const result = await get('/api/search?keyword=' + encodeURIComponent(keyword));
    assertCatalog200(result);
    assertListEnvelope(result.body);
  }
  const quote = await get('/api/search?keyword=' + encodeURIComponent("O'Brien"));
  assert.ok(slugs(quote.body).includes('seed-le-quotes'));
  const doubleQuote = await get('/api/search?keyword=' + encodeURIComponent('"Trích Dẫn"'));
  assert.ok(slugs(doubleQuote.body).includes('seed-le-quotes'));
});

dbTest('stale windows: a day for the keys an invalidation drops by name, five minutes for all others', async () => {
  const redis = await ctx.kit.redisClient(ctx.stack.redisUrl);
  const actor = SEED.prolificActor.slug;
  const long = [['/api/home-data', 'home', 300], ['/api/list?type=phim-le&page=3', 'list:phim-le:3', 300],
    ['/api/movie/seed-le-001', 'movie:seed-le-001', 300], ['/api/recommendations/seed-le-001', 'recommendations:seed-le-001', 3600]];
  const short = [['/api/search?keyword=cua%20so%20cu', 'search:cua so cu:1', 60], ['/api/cards?slugs=seed-le-001', null, 60],
    ['/api/person/' + actor, 'person:' + actor + ':all:1', 3600], ['/api/list?type=phim-le&page=4', 'list:phim-le:4', 300]];
  try {
    for (const [cases, stale, header] of [[long, 86400, CACHE_200], [short, 300, CACHE_200_UNNAMED]]) {
      for (const [path, key, fresh] of cases) {
        const result = await get(path);
        assert.equal(result.headers.get('cache-control'), header, path);
        const stored = key ? 'response:v1:' + key : (await redis.keys('response:v1:cards:*'))[0];
        const ttl = await redis.ttl(stored);
        assert.ok(ttl > fresh + stale - 120 && ttl <= fresh + stale, path + ' (' + stored + ') expires after ' + ttl + ' s');
      }
    }
  } finally {
    await redis.close();
  }
});
