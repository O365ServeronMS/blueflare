import assert from 'node:assert/strict';
import { openDb } from '../testkit/db.js';
import { providerRecord } from '../testkit/records.js';

// The hero rail's write path on a real database: which films may enter it, and the snapshot replaced as one unit.
// The read side is in repository-reads-db.test.js, the page widening in hero-trending.test.js.
// Gate: TEST_DATABASE_URL (testkit/db.js): a database of its own, emptied before each dbTest.
process.env.HERO_TRENDING_LIMIT = '3';
const { dbTest, pool } = await openDb('hero-trending');
const {
  getHeroTrendingMovies, getHeroTrendingRefreshState, recordHeroTrendingRefreshFailure, replaceHeroTrendingSnapshot,
  resolveTrendingMovieCandidates, upsertCanonical
} = await import('../src/repository.js');

const STREAMS = [{ server_name: 'Vietsub', server_data: [{ name: 'Full', slug: 'full', link_m3u8: 'https://stream.test/1.m3u8' }] }];
const film = async (tmdbId, overrides = {}) => (await upsertCanonical(providerRecord('hero-' + tmdbId, {
  tmdbId, tmdbMediaType: overrides.mediaType || 'movie', streams: STREAMS,
  posterSourceUrl: 'https://phimimg.com/hero-' + tmdbId + '.jpg', ...overrides
}))).movie;
const slugs = (rows) => rows.map((row) => row.canonical_slug);

dbTest('candidates keep TMDB order, once each, and stop at the hero size', async () => {
  for (const id of [11, 12, 13, 14]) await film(id);
  assert.deepEqual(slugs(await resolveTrendingMovieCandidates([14, 99, 12, 14, 11, 13])), ['hero-14', 'hero-12', 'hero-11']);
  assert.deepEqual(slugs(await resolveTrendingMovieCandidates([13, 11], 1)), ['hero-13']);
});

dbTest('ids that are not positive integers never reach the query', async () => {
  await film(11);
  assert.deepEqual(slugs(await resolveTrendingMovieCandidates(['11', 'x', -1, 0, 1.5, null])), ['hero-11']);
  assert.deepEqual(await resolveTrendingMovieCandidates(['x', null]), []);
  assert.deepEqual(await resolveTrendingMovieCandidates(undefined), []);
});

dbTest('a film enters the hero only when it is ready, has artwork and can be played', async () => {
  await film(11);
  await film(12, { streams: [] });
  await film(13, { posterSourceUrl: null });
  await pool.query("UPDATE movies SET catalog_state='unavailable' WHERE id=$1", [(await film(14)).id]);
  await film(15, { mediaType: 'tv', tmdbSeasonNumber: 1 });
  await pool.query('UPDATE movie_provider_sources SET availability=false WHERE movie_id=$1', [(await film(16)).id]);
  assert.deepEqual(slugs(await resolveTrendingMovieCandidates([16, 15, 14, 13, 12, 11])), ['hero-11']);
});

dbTest('a snapshot replaces the previous one in order and records the refresh', async () => {
  const [a, b, c, d] = [await film(11), await film(12), await film(13), await film(14)];
  await replaceHeroTrendingSnapshot([a, b, c], { candidateCount: 60 });
  await replaceHeroTrendingSnapshot([d, c, a], { candidateCount: 40 });
  assert.deepEqual(slugs(await getHeroTrendingMovies()), ['hero-14', 'hero-13', 'hero-11']);
  const state = await getHeroTrendingRefreshState();
  assert.deepEqual([state.candidate_count, state.matched_count, state.last_error], [40, 3, null]);
  assert.ok(state.last_success_at);
});

dbTest('a short or repeated snapshot is refused and the live one stays', async () => {
  const [a, b, c] = [await film(11), await film(12), await film(13)];
  await replaceHeroTrendingSnapshot([a, b, c]);
  await assert.rejects(replaceHeroTrendingSnapshot([a, b]), /exactly 3 entries/);
  await assert.rejects(replaceHeroTrendingSnapshot([a, b, b]), /duplicate identities/);
  // Fails on the last insert, after the DELETE: only the rollback keeps the rail.
  const gone = { id: '00000000-0000-0000-0000-000000000001', tmdb_id: 99 };
  await assert.rejects(replaceHeroTrendingSnapshot([c, b, gone]), { code: '23503' });
  assert.deepEqual(slugs(await getHeroTrendingMovies()), ['hero-11', 'hero-12', 'hero-13']);
});

dbTest('a failed refresh is recorded without losing the last success; the next success clears it', async () => {
  const movies = [await film(11), await film(12), await film(13)];
  await replaceHeroTrendingSnapshot(movies, { candidateCount: 60 });
  const before = await getHeroTrendingRefreshState();
  await recordHeroTrendingRefreshFailure(new Error('TMDB returned HTTP 503'), { candidateCount: 20, matchedCount: 2 });
  const failed = await getHeroTrendingRefreshState();
  assert.deepEqual([failed.last_error, failed.candidate_count, failed.matched_count], ['TMDB returned HTTP 503', 20, 2]);
  assert.deepEqual(failed.last_success_at, before.last_success_at);
  await replaceHeroTrendingSnapshot(movies);
  assert.equal((await getHeroTrendingRefreshState()).last_error, null);
});
