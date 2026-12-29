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

// Worker cycle, case 6 (TEST_WORKER_CYCLE): stale sources in STALE_SOURCE_MODE=apply, on this
// file's own database only. Two detail 404s at least 21 days apart (timestamps moved in the DB
// between cycles) mark the source unavailable; a movie left without an available source is
// hard-deleted with its favorites and history (incl. the last episode), a movie with another source only loses one.
// Gated on TEST_DATABASE_URL + TEST_REDIS_URL + TEST_WORKER_CYCLE=1 (scripts/verify.sh --full).
const enabled = cycleTestsEnabled();
const cycleTest = enabled ? test : test.skip;

const full = loadScenario('catalog');
// SOLO has only a NguonC source; SHARED has a NguonC source plus the KKPhim record of the same work
// (same original title, year and media family, so the upsert attaches it to the NguonC row).
const SOLO = { ...full.nguonc[0], slug: 'wc-stale-solo' };
const SHARED = { ...full.nguonc[1], slug: 'wc-stale-shared' };
const KEEP = full.nguonc[2];
const SHARED_KK = {
  ...full.kkphim[0],
  slug: 'wc-kk-stale-shared',
  name: SHARED.name,
  origin_name: SHARED.original_name,
  year: SHARED.year,
  type: 'series',
  imdb: null
};
const catalog = { nguonc: [SOLO, SHARED, KEEP], kkphim: [SHARED_KK] };

let parts;
let userId;
let movieIds;

before(async () => {
  if (!enabled) return;
  const spawnedAt = Date.now();
  parts = await startCycleStack('worker-cycle-stale', {
    catalog,
    env: { STALE_SOURCE_MODE: 'apply', STALE_SOURCE_DAYS: 1, STALE_SOURCE_BATCH: 10 }
  });
  await waitForCycle(parts.kit, parts.worker, parts.stack.redisUrl, spawnedAt - 1000);
});

after(async () => {
  if (enabled) await closeCycleStack(parts);
});

async function userRows(pool, table, movieId) {
  return (await pool.query('SELECT count(*)::int AS n FROM ' + table + ' WHERE user_id=$1 AND movie_id=$2', [userId, movieId])).rows[0].n;
}

cycleTest('setup: both works imported, the KKPhim record joined the shared row, a user holds both', async () => {
  const { stack } = parts;
  const solo = await movieBySlug(stack.pool, SOLO.slug);
  const shared = await movieBySlug(stack.pool, SHARED.slug);
  assert.ok(solo && shared);
  const [kk] = await sourcesOf(stack.pool, 'kkphim', SHARED_KK.slug);
  assert.equal(kk.movie_id, shared.id, 'KKPhim attached to the NguonC row');
  assert.equal(await movieBySlug(stack.pool, SHARED_KK.slug), null);

  userId = (await stack.pool.query(
    "INSERT INTO users (email, password_hash) VALUES ('stale@cycle.test', 'x') RETURNING id"
  )).rows[0].id;
  movieIds = { solo: solo.id, shared: shared.id };
  for (const movieId of Object.values(movieIds)) {
    await stack.pool.query('INSERT INTO user_favorites (user_id, movie_id) VALUES ($1,$2)', [userId, movieId]);
    // The history row carries the last watched episode (migration 021).
    await stack.pool.query(
      "INSERT INTO user_history (user_id, movie_id, server_name, episode_key, episode_name) VALUES ($1,$2,'Vietsub #1','tap-1','1')",
      [userId, movieId]
    );
  }
});

cycleTest('case 6a: the first 404 only counts; the source stays available and is pushed back past the 21-day gap', async () => {
  const { stack, worker, kit } = parts;
  assert.ok(movieIds, 'setup ran');
  for (const entry of [SOLO, SHARED]) Object.assign(entry, { listed: false, detail: 404 });
  // Not upserted for 2 days (> STALE_SOURCE_DAYS=1): the stale lane picks both NguonC sources up.
  await stack.pool.query(
    "UPDATE movie_provider_sources SET last_success_at = now() - interval '2 days' WHERE provider='nguonc' AND provider_slug = ANY($1)",
    [[SOLO.slug, SHARED.slug]]
  );
  const logMark = worker.logs().length;
  const cycle = await waitForCycle(kit, worker, stack.redisUrl, Date.now());
  // The next cycle must not re-check them: they are deferred.
  await waitForCycle(kit, worker, stack.redisUrl, cycle.endedMs + 1);

  for (const entry of [SOLO, SHARED]) {
    const [source] = await sourcesOf(stack.pool, 'nguonc', entry.slug);
    assert.equal(source.availability, true, entry.slug + ' still available');
    assert.equal(source.not_found_count, 1, entry.slug + ' one 404 recorded (deferred, not re-checked)');
    assert.ok(source.first_not_found_at);
    const deferMs = new Date(source.stale_next_check_at).getTime() - Date.now();
    assert.ok(deferMs > 21 * 86400000 && deferMs <= 21 * 86400000 + 3600000, 'deferred by NOT_FOUND_RECHECK_MS');
  }
  assert.ok(await movieBySlug(stack.pool, SOLO.slug));
  const stats = logLines(worker, /\[worker\] stale source refresh mode=apply checked=2 /, logMark);
  assert.equal(stats.length, 1, 'one pass checked them; the next skipped the deferred sources');
  assert.match(stats[0], /notFound=2 .*wouldMark=0 guarded=0 capped=0 marked=0 deleted=0/);
});

cycleTest('case 6b: the second 404 >= 21 days later marks the sources unavailable and hard-deletes the movie left without one', async () => {
  const { stack, fake, worker, kit } = parts;
  assert.ok(movieIds, 'setup ran');
  await stack.pool.query(
    "UPDATE movie_provider_sources SET first_not_found_at = now() - interval '22 days', last_seen_at = now() - interval '23 days', stale_next_check_at = now() - interval '1 minute' " +
    "WHERE provider='nguonc' AND provider_slug = ANY($1)",
    [[SOLO.slug, SHARED.slug]]
  );
  const logMark = worker.logs().length;
  const cycle = await waitForCycle(kit, worker, stack.redisUrl, Date.now());

  // Half one: the shared movie keeps its row and the KKPhim source; its NguonC source is retired.
  const shared = await movieBySlug(stack.pool, SHARED.slug);
  assert.ok(shared, 'movie with another available source is kept');
  assert.equal(shared.catalog_state, 'ready');
  const [nguonc] = await sourcesOf(stack.pool, 'nguonc', SHARED.slug);
  assert.equal(nguonc.availability, false);
  assert.equal(nguonc.not_found_count, 2);
  const [kk] = await sourcesOf(stack.pool, 'kkphim', SHARED_KK.slug);
  assert.equal(kk.availability, true);
  for (const table of ['user_favorites', 'user_history']) {
    assert.equal(await userRows(stack.pool, table, movieIds.shared), 1, table + ' of the kept movie');
  }

  // Half two: the solo movie is deleted, cascading to its sources and the user's rows.
  assert.equal(await movieBySlug(stack.pool, SOLO.slug), null, 'movie hard-deleted');
  assert.deepEqual(await sourcesOf(stack.pool, 'nguonc', SOLO.slug), []);
  for (const table of ['user_favorites', 'user_history']) {
    assert.equal(await userRows(stack.pool, table, movieIds.solo), 0, table + ' cascaded');
  }
  assert.equal((await stack.pool.query('SELECT count(*)::int AS n FROM users WHERE id=$1', [userId])).rows[0].n, 1, 'the user stays');
  assert.ok(await movieBySlug(stack.pool, KEEP.slug), 'a fresh movie is untouched');
  const { rows: [saved] } = await stack.pool.query('SELECT slug, favorites, history FROM movie_deletions WHERE movie_id=$1', [movieIds.solo]);
  assert.equal(saved.slug, SOLO.slug, 'the delete is snapshotted for the undo script');
  assert.equal(saved.favorites.length, 1);
  assert.equal(saved.history.length, 1);

  assert.equal(logLines(worker, new RegExp('stale source deleted movie ' + SOLO.slug + ' '), logMark).length, 1);
  assert.match(logLines(worker, /stale source refresh mode=apply/, logMark)[0], /notFound=2 .*wouldMark=2 guarded=0 capped=0 marked=2 deleted=1 noSourceMovies=1/);
  const tags = revalidationsDuring(fake, cycle).flatMap((post) => post.tags);
  assert.ok(tags.includes('movie:' + SOLO.slug) && tags.includes('movie:' + SHARED.slug), 'both slugs revalidated');
});

cycleTest('the worker keeps cycling after the delete and stops cleanly', async () => {
  const { stack, worker, kit } = parts;
  await waitForCycle(kit, worker, stack.redisUrl, Date.now());
  assert.deepEqual(logLines(worker, /fatal worker failure|23505|stale source movie delete failed/), []);
  assert.deepEqual(await worker.stop(), { code: 0, signal: null });
});
