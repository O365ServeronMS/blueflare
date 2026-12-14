import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  callsDuring,
  closeCycleStack,
  cycleTestsEnabled,
  headStats,
  loadScenario,
  logLines,
  movieBySlug,
  providerHealth,
  revalidationsDuring,
  startCycleStack,
  waitForCycle
} from '../testkit/worker-cycle-helpers.js';

// Worker cycle, cases 1-3 (TEST_WORKER_CYCLE): first import, unchanged second cycle, one changed
// item. The real `node src/worker.js`, one worker for the whole file, cycles 1 s apart.
// Gated on TEST_DATABASE_URL + TEST_REDIS_URL + TEST_WORKER_CYCLE=1 (scripts/verify.sh --full).
const enabled = cycleTestsEnabled();
const cycleTest = enabled ? test : test.skip;

const catalog = loadScenario('catalog');
const NGUONC = catalog.nguonc.map((entry) => entry.slug);
const KKPHIM = catalog.kkphim.map((entry) => entry.slug);
const ALL = [...NGUONC, ...KKPHIM];

let parts;
let spawnedAt;
let firstCycle;
let secondCycle;

before(async () => {
  if (!enabled) return;
  spawnedAt = Date.now();
  parts = await startCycleStack('worker-cycle-import', { catalog });
});

after(async () => {
  if (enabled) await closeCycleStack(parts);
});

cycleTest('case 1: the first cycle imports both providers, images and sources, then revalidates in batches of <= 32', async () => {
  const { stack, fake, worker, kit } = parts;
  firstCycle = await waitForCycle(kit, worker, stack.redisUrl, spawnedAt - 1000);

  const movies = (await stack.pool.query('SELECT * FROM movies ORDER BY canonical_slug')).rows;
  assert.deepEqual(movies.map((row) => row.canonical_slug), [...ALL].sort(), 'one movie per fixture work, slug = provider slug');
  assert.ok(movies.every((row) => row.catalog_state === 'ready'), 'every imported row is ready');

  const img = fake.imageBaseUrl;
  for (const entry of catalog.nguonc) {
    const movie = movies.find((row) => row.canonical_slug === entry.slug);
    assert.equal(movie.title, entry.name);
    assert.equal(movie.original_title, entry.original_name);
    assert.equal(movie.year, entry.year);
    assert.equal(movie.primary_provider, 'nguonc');
    assert.equal(movie.media_type, entry.format === 'Phim lẻ' ? 'movie' : 'tv');
    assert.equal(new Date(movie.provider_updated_at).getTime(), Date.parse(entry.modified));
    assert.equal(movie.thumb_source_url, img + '/' + entry.thumb);
    assert.equal(movie.poster_source_url, img + '/' + entry.poster);
    assert.deepEqual(movie.genres.map((item) => item.name), [entry.genre]);
    assert.deepEqual(movie.countries.map((item) => item.name), [entry.country]);
  }
  for (const entry of catalog.kkphim) {
    const movie = movies.find((row) => row.canonical_slug === entry.slug);
    assert.equal(movie.primary_provider, 'kkphim');
    assert.equal(movie.imdb_id, entry.imdb);
    // KKPhim swaps the two fields: its poster_url is the portrait card (our thumb).
    assert.equal(movie.thumb_source_url, img + '/' + entry.poster);
  }

  // Image assets: one row per distinct source URL, referenced by the movies (path-only URLs key on it).
  const assets = (await stack.pool.query(
    'SELECT m.canonical_slug, t.source_url AS thumb, p.source_url AS poster FROM movies m ' +
    'JOIN image_assets t ON t.id=m.thumb_asset_id JOIN image_assets p ON p.id=m.poster_asset_id'
  )).rows;
  assert.equal(assets.length, ALL.length, 'every movie has a thumb and a poster asset');
  for (const row of assets) {
    const movie = movies.find((candidate) => candidate.canonical_slug === row.canonical_slug);
    assert.equal(row.thumb, movie.thumb_source_url);
    assert.equal(row.poster, movie.poster_source_url);
  }

  const sources = (await stack.pool.query(
    'SELECT s.provider, s.provider_slug, s.provider_movie_id, s.availability, jsonb_array_length(s.streams) AS servers, ' +
    'm.canonical_slug FROM movie_provider_sources s JOIN movies m ON m.id=s.movie_id ORDER BY s.provider_slug'
  )).rows;
  assert.equal(sources.length, ALL.length);
  for (const source of sources) {
    const entry = [...catalog.nguonc, ...catalog.kkphim].find((candidate) => candidate.slug === source.provider_slug);
    assert.equal(source.canonical_slug, entry.slug);
    assert.equal(source.provider_movie_id, entry.id || entry._id, 'detail ids, never the slug');
    assert.equal(source.availability, true);
    assert.equal(source.servers, 1, 'streams stored');
  }

  for (const provider of ['nguonc', 'kkphim']) {
    const health = await providerHealth(stack.pool, provider);
    assert.ok(health?.last_success_at, provider + ' success recorded');
    assert.equal(health.consecutive_failures, 0);
  }
  assert.deepEqual(headStats(worker, 'nguonc'), { imported: NGUONC.length, skipped: 0, failed: 0 });
  assert.deepEqual(headStats(worker, 'kkphim'), { imported: KKPHIM.length, skipped: 0, failed: 0 });

  const posts = revalidationsDuring(fake, firstCycle);
  assert.ok(posts.length >= 2, 'more than 32 tags arrive in several batches, got ' + posts.length);
  const tags = posts.flatMap((post) => post.tags);
  for (const post of posts) {
    assert.equal(post.secret, kit.REVALIDATE_SECRET);
    assert.ok(post.tags.length >= 1 && post.tags.length <= 32, 'batch size ' + post.tags.length);
  }
  assert.equal(new Set(tags).size, tags.length, 'no tag sent twice');
  for (const tag of ['home', 'list', 'list:phim-bo', 'list:phim-le', 'page:1']) {
    assert.ok(tags.includes(tag), 'tag ' + tag);
  }
  // The frontend tags no render with category:/country:, so the worker must not send them.
  assert.deepEqual(tags.filter((tag) => /^(category|country|genre):/.test(tag)), [], 'no taxonomy tags');
  for (const slug of ALL) assert.ok(tags.includes('movie:' + slug), 'tag movie:' + slug);
  assert.deepEqual(logLines(worker, /frontend revalidation/), [], 'every batch accepted');

  // Hermetic: only provider and revalidate routes were called; no TMDB/MDBList with both off.
  assert.deepEqual(fake.unexpectedCalls(), []);
  assert.deepEqual(fake.calls({ prefix: '/tmdb' }), []);
  assert.deepEqual(fake.calls({ prefix: '/mdblist' }), []);

  // The home payload is precomputed into Valkey after invalidation.
  const redis = await kit.redisClient(stack.redisUrl);
  try {
    const home = JSON.parse(await redis.get('response:v1:home'));
    assert.ok(home?.data, 'home precomputed');
  } finally {
    await redis.quit();
  }
  assert.equal(worker.exit, null, 'worker still running');
});

cycleTest('case 2: an unchanged second cycle skips every detail fetch and revalidates nothing', async () => {
  const { stack, fake, worker, kit } = parts;
  assert.ok(firstCycle, 'case 1 ran');
  const logMark = worker.logs().length;
  secondCycle = await waitForCycle(kit, worker, stack.redisUrl, firstCycle.endedMs + 1);

  assert.deepEqual(headStats(worker, 'nguonc', logMark), { imported: 0, skipped: NGUONC.length, failed: 0 });
  assert.deepEqual(headStats(worker, 'kkphim', logMark), { imported: 0, skipped: KKPHIM.length, failed: 0 });
  assert.deepEqual(callsDuring(fake, secondCycle, { prefix: '/nguonc/api/film/' }), [], 'no NguonC detail fetch');
  assert.deepEqual(callsDuring(fake, secondCycle, { prefix: '/kkphim/phim/' }), [], 'no KKPhim detail fetch');
  assert.equal(callsDuring(fake, secondCycle, { prefix: '/nguonc/api/films/' }).length, 1, 'one list page');
  assert.deepEqual(revalidationsDuring(fake, secondCycle), []);
  assert.equal(logLines(worker, /no canonical changes; existing cache remains active/, logMark).length >= 1, true);

  // The list still refreshed last_seen_at of every skipped source (the stale lane relies on it).
  const unseen = await stack.pool.query(
    'SELECT count(*)::int AS n FROM movie_provider_sources WHERE last_seen_at < $1', [new Date(secondCycle.startedMs)]
  );
  assert.equal(unseen.rows[0].n, 0);
});

// Case 3 shares its setup between the passing assertions and the BUG-skipped Valkey assertion.
const CHANGED = catalog.nguonc[4];
const UNTOUCHED = catalog.nguonc[5];
const MARKER = JSON.stringify({ data: { marker: 'planted-by-test' }, freshUntil: Date.now() + 3600000 });
const planted = ['movie:' + CHANGED.slug, 'list:phim-bo:1', 'list-rating:phim-bo:1', 'list-rating:phim-le:2', 'home', 'movie:' + UNTOUCHED.slug];
let changedCycle;
let valkeyAfter;

cycleTest('case 3: a changed `modified` re-fetches and re-upserts exactly that item and invalidates its slug', async () => {
  const { stack, fake, worker, kit } = parts;
  assert.ok(secondCycle, 'case 2 ran');
  const redis = await kit.redisClient(stack.redisUrl);
  try {
    for (const key of planted) await redis.set('response:v1:' + key, MARKER);
    CHANGED.modified = '2026-09-01T10:00:00.000000Z';
    CHANGED.name = CHANGED.name + ' (mới)';
    const logMark = worker.logs().length;
    changedCycle = await waitForCycle(kit, worker, stack.redisUrl, Date.now());

    const details = callsDuring(fake, changedCycle, { prefix: '/nguonc/api/film/' }).map((call) => call.path);
    assert.deepEqual(details, ['/nguonc/api/film/' + CHANGED.slug], 'only the changed item is fetched');
    assert.deepEqual(headStats(worker, 'nguonc', logMark), { imported: 1, skipped: NGUONC.length - 1, failed: 0 });

    const movie = await movieBySlug(stack.pool, CHANGED.slug);
    assert.equal(movie.title, CHANGED.name);
    assert.equal(new Date(movie.provider_updated_at).toISOString(), '2026-09-01T10:00:00.000Z');
    assert.equal(new Date(movie.catalog_sort_at).toISOString(), '2026-09-01T10:00:00.000Z', 'list order follows the provider update');
    assert.equal((await movieBySlug(stack.pool, UNTOUCHED.slug)).title, UNTOUCHED.name);

    const tags = revalidationsDuring(fake, changedCycle).flatMap((post) => post.tags);
    assert.ok(tags.includes('movie:' + CHANGED.slug));
    assert.ok(tags.includes('home') && tags.includes('list') && tags.includes('list:phim-bo'));
    assert.deepEqual(tags.filter((tag) => /^(category|country|genre):/.test(tag)), [], 'no taxonomy tags');
    assert.deepEqual(tags.filter((tag) => tag.startsWith('movie:')), ['movie:' + CHANGED.slug], 'no other movie tag');

    valkeyAfter = {};
    for (const key of planted) valkeyAfter[key] = await redis.get('response:v1:' + key);
  } finally {
    await redis.quit();
  }
  // home is invalidated and rebuilt by the worker; another movie's key is not touched.
  assert.ok(valkeyAfter.home && valkeyAfter.home !== MARKER, 'home rebuilt');
  assert.equal(valkeyAfter['movie:' + UNTOUCHED.slug], MARKER, 'unrelated movie key kept');
});

// Regression: invalidateResponseKeys used to delete only the first key (fixed in cache.js).
// Since 2026-12-14 the list pages (to INVALIDATE_PAGE_DEPTH) are rebuilt right after the drop.
cycleTest('case 3 (Valkey): the changed slug is dropped; list pages, incl. list-rating:*, are dropped and rebuilt', () => {
  assert.ok(valkeyAfter, 'case 3 ran');
  assert.equal(valkeyAfter['movie:' + CHANGED.slug], null, 'movie key dropped');
  for (const key of ['list:phim-bo:1', 'list-rating:phim-bo:1', 'list-rating:phim-le:2']) {
    assert.ok(valkeyAfter[key], key + ' rebuilt');
    assert.notEqual(valkeyAfter[key], MARKER, key + ' no longer the planted value');
  }
});

cycleTest('list snapshot: built at startup before the first cycle, before each invalidation, and at the end of every cycle', () => {
  const { worker } = parts;
  const logs = worker.logs();
  const firstSnapshot = logs.findIndex((line) => /\[worker\] list snapshot gen=\d+ ms=\d+ counts=/.test(line));
  const firstHead = logs.findIndex((line) => /\[worker\] nguonc head imported=/.test(line));
  assert.ok(firstSnapshot >= 0, 'a snapshot was built');
  assert.ok(firstSnapshot < firstHead, 'the startup snapshot precedes the first cycle');
  assert.ok(logs.some((line) => /\[worker\] postgres jit=off/.test(line)));
  assert.ok(logLines(worker, /\[worker\] invalidate slugs=1 snapshot_ms=\d+ rebuild_ms=\d+/).length >= 1, 'case 3 invalidation measured');
  // One at startup, one per invalidation and one at the end of each of the (at least) three cycles.
  const invalidations = logLines(worker, /\[worker\] invalidate slugs=/).length;
  assert.ok(logLines(worker, /\[worker\] list snapshot gen=/).length >= 1 + invalidations + 3);
  assert.deepEqual(logLines(worker, /list snapshot failed|temp key was missing/), []);
});

cycleTest('the worker survives every cycle and stops cleanly on SIGTERM', async () => {
  const { worker } = parts;
  assert.ok(changedCycle, 'case 3 ran');
  assert.deepEqual(logLines(worker, /fatal|upsert failed|23505/), []);
  assert.deepEqual(await worker.stop(), { code: 0, signal: null });
});
