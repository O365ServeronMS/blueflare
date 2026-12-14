import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  CACHE_200,
  HIT,
  JSON_TYPE,
  MISS,
  assertCatalog200,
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

dbTest('/api/categories and /api/countries: the seeded taxonomy, cached', async () => {
  const genres = await assertMissThenHit(ctx.api.url, '/api/categories');
  assert.equal(genres.body.status, 'success');
  assert.deepEqual(genres.body.data.items.map((item) => item.slug).sort(), SEED.genres.map((genre) => genre.slug).sort());
  for (const item of genres.body.data.items) {
    assert.equal(item.name, SEED.genres.find((genre) => genre.slug === item.slug).name);
    assert.ok(Number.isInteger(item.count) && item.count > 0);
  }

  const countries = await assertMissThenHit(ctx.api.url, '/api/countries');
  assert.deepEqual(countries.body.data.items.map((item) => item.slug).sort(), SEED.countries.map((country) => country.slug).sort());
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

dbTest('/api/list: an unknown type answers 200 with the list envelope, never a 5xx', async () => {
  const result = await get('/api/list?type=khong-co-loai-nay');
  assertCatalog200(result, MISS);
  assertListEnvelope(result.body);
  const odd = await get('/api/list?type=' + encodeURIComponent("'; drop table movies; --%_"));
  assertCatalog200(odd);
  assertListEnvelope(odd.body);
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

dbTest('/api/genre and /api/country: known slug lists only matching ready rows, paged', async () => {
  const genre = SEED.genres[2];
  const result = await assertMissThenHit(ctx.api.url, '/api/genre?slug=' + genre.slug);
  const pagination = assertListEnvelope(result.body, { titlePage: genre.name });
  assert.ok(pagination.totalItems > SEED.pageSize, 'more than one page');
  for (const item of result.body.data.items) {
    assert.ok(item.category.some((category) => category.slug === genre.slug), item.slug);
    assert.ok(!SEED.hiddenSlugs.includes(item.slug));
  }
  const second = await get('/api/genre?slug=' + genre.slug + '&page=2');
  assert.equal(second.body.data.params.pagination.currentPage, 2);
  assert.equal(new Set([...slugs(result.body), ...slugs(second.body)]).size, slugs(result.body).length + slugs(second.body).length);

  const country = SEED.countries[3];
  const byCountry = await assertMissThenHit(ctx.api.url, '/api/country?slug=' + country.slug);
  assertListEnvelope(byCountry.body, { titlePage: country.name });
  assert.ok(byCountry.body.data.items.length > 0);
  for (const item of byCountry.body.data.items) assert.ok(item.country.some((entry) => entry.slug === country.slug), item.slug);
  // Slugs are case-folded before the key and the query.
  const upper = await get('/api/country?slug=' + country.slug.toUpperCase());
  assertCatalog200(upper, HIT);
});

dbTest('/api/genre and /api/country: unknown and odd slugs answer 200 with an empty list (no 42P18 class 5xx)', async () => {
  const odd = ['khong-ton-tai', '%', '_', "o'brien", '"quoted"', '%25%27%22', 'a'.repeat(500), '\\', 'null', '[]', '{}', 'việt-nam'];
  for (const path of ['/api/genre', '/api/country']) {
    const missing = await get(path);
    assertCatalog200(missing);
    for (const slug of odd) {
      const result = await get(path + '?slug=' + encodeURIComponent(slug) + '&page=2');
      assertCatalog200(result);
      const pagination = assertListEnvelope(result.body);
      assert.deepEqual(result.body.data.items, [], path + ' ' + slug);
      assert.equal(pagination.totalItems, 0);
      assert.equal(pagination.totalPages, 1);
    }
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

dbTest('catalog 200s are public with the documented stale windows', async () => {
  const result = await get('/api/countries');
  assert.equal(result.headers.get('cache-control'), CACHE_200);
});
