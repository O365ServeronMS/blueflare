import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  closeCycleStack,
  cycleTestsEnabled,
  loadScenario,
  logLines,
  movieBySlug,
  revalidationsDuring,
  sourcesOf,
  startCycleStack,
  waitForCycle
} from '../testkit/worker-cycle-helpers.js';

// Worker cycle, case 9 (TEST_WORKER_CYCLE): identity collisions through the real upsert path
// (backend/IDENTITY.md "Resolution and upsert", SYNC.md "Crawl and storage"):
//   - two providers, and two KKPhim records (one cycle apart), carrying one imdb_id under different slugs;
//   - an imdb_id that arrives late on a row while another row already holds it;
//   - a NguonC slug rename whose detail carries the provider id another source holds, with a
//     summary row (id = slug) sitting under the new slug;
//   - KKPhim filling the fields NguonC left empty.
// PROVIDER_TMDB_MODE=apply with the `fill` tier, as production runs it, so NguonC's ids reach the
// upsert; TMDB stays off, so the identity guard strips every TMDB tuple it cannot check.
// Gated on TEST_DATABASE_URL + TEST_REDIS_URL + TEST_WORKER_CYCLE=1 (scripts/verify.sh --full).
const enabled = cycleTestsEnabled();
const cycleTest = enabled ? test : test.skip;

const catalog = loadScenario('identity');
const ng = (slug) => catalog.nguonc.find((entry) => entry.slug === slug);
const kk = (slug) => catalog.kkphim.find((entry) => entry.slug === slug);
const COLLISION_LOG = /23505|duplicate key|upsert failed|fatal worker failure/;

let parts;
let firstCycle;
let renamed;

before(async () => {
  if (!enabled) return;
  const spawnedAt = Date.now();
  parts = await startCycleStack('worker-cycle-identity', {
    catalog,
    env: { PROVIDER_TMDB_MODE: 'apply', PROVIDER_TMDB_TIERS: 'fill' }
  });
  firstCycle = await waitForCycle(parts.kit, parts.worker, parts.stack.redisUrl, spawnedAt - 1000);
});

after(async () => {
  if (enabled) await closeCycleStack(parts);
});

async function moviesWithImdb(pool, imdbId) {
  return (await pool.query('SELECT canonical_slug FROM movies WHERE imdb_id=$1 ORDER BY canonical_slug', [imdbId])).rows.map((row) => row.canonical_slug);
}

cycleTest('case 9a: NguonC and KKPhim with one imdb_id under different slugs end on one row (IMDb step)', async () => {
  const { stack, worker } = parts;
  assert.deepEqual(logLines(worker, COLLISION_LOG), []);
  const movie = await movieBySlug(stack.pool, 'wc-id-cross-ng');
  assert.equal(movie.imdb_id, 'tt9200001');
  assert.equal(movie.title, ng('wc-id-cross-ng').name, 'NguonC wins presentation');
  assert.equal(movie.overview, ng('wc-id-cross-ng').description);
  assert.equal(movie.primary_provider, 'nguonc');
  const [kkSource] = await sourcesOf(stack.pool, 'kkphim', 'wc-id-cross-kk');
  assert.equal(kkSource.movie_id, movie.id, 'KKPhim stays an alternate source on the same row');
  assert.equal(await movieBySlug(stack.pool, 'wc-id-cross-kk'), null);
  assert.deepEqual(await moviesWithImdb(stack.pool, 'tt9200001'), ['wc-id-cross-ng']);
});

cycleTest('case 9c: KKPhim fills what NguonC lacks; NguonC keeps title and primary; TMDB tuples stay unfilled', async () => {
  const { stack, fake } = parts;
  const nguonc = ng('wc-id-fill-ng');
  const kkphim = kk('wc-id-fill-kk');
  const movie = await movieBySlug(stack.pool, 'wc-id-fill-ng');
  assert.equal(movie.title, nguonc.name);
  assert.equal(movie.primary_provider, 'nguonc');
  assert.equal(movie.overview, kkphim.content);
  assert.deepEqual(movie.actors, kkphim.actor);
  assert.deepEqual(movie.directors, kkphim.director);
  assert.equal(movie.thumb_source_url, fake.imageBaseUrl + '/' + nguonc.thumb, 'NguonC thumb kept');
  // NguonC had no poster; KKPhim's thumb_url is its landscape image (normalize.js swaps the two).
  assert.equal(movie.poster_source_url, fake.imageBaseUrl + '/' + kkphim.thumb);
  assert.ok(movie.poster_asset_id);
  assert.equal(movie.imdb_id, kkphim.imdb);
  assert.equal(movie.tmdb_id, null, 'TMDB off: the guard strips tuples it cannot verify');
  assert.deepEqual((await sourcesOf(stack.pool, 'kkphim', 'wc-id-fill-kk')).map((row) => row.movie_id), [movie.id]);
  assert.equal(await movieBySlug(stack.pool, 'wc-id-fill-kk'), null);
  assert.deepEqual(fake.calls({ prefix: '/tmdb' }), [], 'TMDB_ENABLED=false: no TMDB call');
});

cycleTest('case 9b/9d/9e: a second KKPhim record with a held imdb_id joins its row; a late imdb_id another row holds is not filled; a NguonC slug rename re-slugs the real source and hides the summary row', async () => {
  const { stack, fake, worker, kit } = parts;
  const late = ng('wc-id-late-ng');
  const old = ng('wc-id-old-slug');
  const before = {
    late: await movieBySlug(stack.pool, 'wc-id-late-ng'),
    holder: await movieBySlug(stack.pool, 'wc-id-late-kk'),
    real: await movieBySlug(stack.pool, 'wc-id-old-slug')
  };
  assert.equal(before.late.imdb_id, null);
  assert.equal(before.holder.imdb_id, 'tt9500001');

  // A summary row under the new slug, as an old fallback wrote it while the new slug's detail was
  // 404: provider_movie_id = slug, no streams, a series-typed movie of its own.
  const summary = (await stack.pool.query(
    "INSERT INTO movies (canonical_slug, title, normalized_title, media_type, display_type, year, catalog_state, ready_at, catalog_sort_at) " +
    "VALUES ('wc-id-new-slug', $1, 'phim doi slug', 'tv', 'series', 2020, 'ready', now(), now()) RETURNING id",
    [old.name]
  )).rows[0];
  await stack.pool.query(
    "INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata, streams, last_success_at) " +
    "VALUES ($1, 'nguonc', 'wc-id-new-slug', 'wc-id-new-slug', 10, '{}'::jsonb, '[]'::jsonb, now())",
    [summary.id]
  );
  // NguonC renames old -> new (same movie.id) and the late record now carries the held imdb id.
  Object.assign(old, { slug: 'wc-id-new-slug', modified: '2026-09-02T04:00:00.000000Z' });
  Object.assign(late, { imdb: 'tt9500001', modified: '2026-09-02T03:00:00.000000Z' });
  // A second KKPhim record (other slug, other title) with the imdb id wc-id-twin-a holds.
  kk('wc-id-twin-b').listed = true;
  const logMark = worker.logs().length;
  const cycle = await waitForCycle(kit, worker, stack.redisUrl, Date.now());
  // One more cycle: nothing may fail on the repeat either.
  await waitForCycle(kit, worker, stack.redisUrl, cycle.endedMs + 1);
  assert.deepEqual(logLines(worker, COLLISION_LOG, logMark), []);

  // 9b: the IMDb step attaches it to the holder's row.
  assert.deepEqual(await moviesWithImdb(stack.pool, 'tt9300001'), ['wc-id-twin-a']);
  const [twinA] = await sourcesOf(stack.pool, 'kkphim', 'wc-id-twin-a');
  const [twinB] = await sourcesOf(stack.pool, 'kkphim', 'wc-id-twin-b');
  assert.ok(twinB, 'second record stored');
  assert.equal(twinB.movie_id, twinA.movie_id);
  assert.equal(twinB.provider_movie_id, kk('wc-id-twin-b')._id);
  assert.equal(await movieBySlug(stack.pool, 'wc-id-twin-b'), null);

  // 9d: never filled, the holder keeps it, the claim stays in the source metadata.
  assert.equal((await movieBySlug(stack.pool, 'wc-id-late-ng')).imdb_id, null);
  assert.deepEqual(await moviesWithImdb(stack.pool, 'tt9500001'), ['wc-id-late-kk']);
  const [lateSource] = await sourcesOf(stack.pool, 'nguonc', 'wc-id-late-ng');
  assert.equal(lateSource.metadata.imdb_id, 'tt9500001');
  assert.equal(new Date(lateSource.provider_updated_at).toISOString(), '2026-09-02T03:00:00.000Z', 'the rest of the upsert went through');

  // 9e: the real source moved to the new slug on its own row; the summary row is hidden, not deleted.
  const [moved] = await sourcesOf(stack.pool, 'nguonc', 'wc-id-new-slug');
  assert.equal(moved.provider_movie_id, old.id);
  assert.equal(moved.movie_id, before.real.id, 'the real row keeps the source');
  assert.ok(moved.streams.length > 0);
  assert.deepEqual(await sourcesOf(stack.pool, 'nguonc', 'wc-id-old-slug'), []);
  const hidden = await movieBySlug(stack.pool, 'wc-id-new-slug');
  assert.ok(hidden, 'summary movie kept (user rows would stay)');
  assert.equal(hidden.catalog_state, 'unavailable');
  assert.equal((await stack.pool.query('SELECT count(*)::int AS n FROM movie_provider_sources WHERE movie_id=$1', [hidden.id])).rows[0].n, 0);
  assert.equal((await movieBySlug(stack.pool, 'wc-id-old-slug')).catalog_state, 'ready');
  assert.equal(logLines(worker, /\[repository\] dropped summary source provider=nguonc slug=wc-id-new-slug hidden=wc-id-new-slug/, logMark).length, 1);
  const tags = revalidationsDuring(fake, cycle).flatMap((post) => post.tags);
  for (const slug of ['wc-id-new-slug', 'wc-id-old-slug', 'wc-id-late-ng']) assert.ok(tags.includes('movie:' + slug), 'movie:' + slug);
  renamed = true;
});

// Regression: concurrent upserts of one work on one page used to duplicate it or hit 23505.
cycleTest('case 9b (same page): pairs sharing an imdb_id on one KKPhim page end on one row each, without a unique violation', async () => {
  const { stack, worker, kit } = parts;
  const [a, b] = [kk('wc-id-twin-a'), kk('wc-id-twin-b')];
  const pairs = [];
  for (let index = 1; index <= 8; index += 1) {
    const imdb = 'tt93100' + String(index).padStart(2, '0');
    const left = { ...a, _id: 'wcidrace' + index + 'a', slug: 'wc-id-race-a-' + index, name: 'Đua ' + index, origin_name: 'Race Saga ' + index, imdb };
    const right = { ...b, _id: 'wcidrace' + index + 'b', slug: 'wc-id-race-b-' + index, name: 'Đua Đặc Biệt ' + index, origin_name: 'Race Saga Special ' + index, imdb, listed: true };
    catalog.kkphim.push(left, right);
    pairs.push([left, right]);
  }
  const logMark = worker.logs().length;
  const cycle = await waitForCycle(kit, worker, stack.redisUrl, Date.now());
  assert.deepEqual(logLines(worker, COLLISION_LOG, logMark), []);
  for (const [left, right] of pairs) {
    const [leftSource] = await sourcesOf(stack.pool, 'kkphim', left.slug);
    const [rightSource] = await sourcesOf(stack.pool, 'kkphim', right.slug);
    assert.ok(leftSource && rightSource, left.imdb + ' both stored in the first cycle (' + cycle.startedMs + ')');
    assert.equal(leftSource.movie_id, rightSource.movie_id, left.imdb + ' one row');
  }
});

cycleTest('every collision left the catalog consistent and the worker running', async () => {
  const { stack, worker } = parts;
  assert.ok(firstCycle && renamed, 'earlier cases ran');
  // Every provider record is attached exactly once, and no ready row is left without a source.
  const orphans = await stack.pool.query(
    "SELECT canonical_slug FROM movies m WHERE catalog_state='ready' AND NOT EXISTS (SELECT 1 FROM movie_provider_sources s WHERE s.movie_id=m.id)"
  );
  assert.deepEqual(orphans.rows, []);
  const counts = (await stack.pool.query('SELECT provider, count(*)::int AS n FROM movie_provider_sources GROUP BY provider ORDER BY provider')).rows;
  assert.deepEqual(counts, [{ provider: 'kkphim', n: catalog.kkphim.length }, { provider: 'nguonc', n: catalog.nguonc.length }]);
  assert.equal(worker.exit, null);
  assert.deepEqual(await worker.stop(), { code: 0, signal: null });
});
