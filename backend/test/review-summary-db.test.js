import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';

// Runs only against a throwaway database (TEST_DATABASE_URL, name must contain "test").
const TEST_DB = process.env.TEST_DATABASE_URL || '';
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
const dbTest = TEST_DB && /test/i.test(new URL(TEST_DB).pathname) ? test : test.skip;

const BASE = 971000000;
const TEXT = 'A synthetic opinion about pace, acting and mood. '.repeat(8); // over SUMMARY_MIN_SOURCE_CHARS
const SUMMARY = { why: 'Kể chắc tay, diễn xuất có duyên.', watchIf: ['thích hài đen'], skipIf: ['cần nhịp nhanh'], knowBefore: 'Mở đầu chậm.' };

const setup = (() => {
  let ready;
  return () => (ready ??= (async () => {
    const { pool, migrate } = await import('../src/db.js');
    await migrate();
    return { pool, repo: await import('../src/repository.js'), views: await import('../src/viewmodels.js') };
  })());
})();

async function reset() {
  const { pool } = await setup();
  await pool.query("DELETE FROM tmdb_identity_changes WHERE movie_id IN (SELECT id FROM movies WHERE canonical_slug LIKE 'revsum-%')");
  await pool.query("DELETE FROM movies WHERE canonical_slug LIKE 'revsum-%'");
  await pool.query('DELETE FROM movie_review_summaries WHERE tmdb_id >= $1', [BASE]);
}

/** One ready row with reviews; `id` is an offset from BASE, a review is [key, rating, content, spoiler]. */
async function add(name, { id = null, type = 'movie', season = null, year = 2020, match = null, matchStatus = 'verified', state = 'ready', imdb, critics = null, audience = null, reviews = [['r1', 8, TEXT]] } = {}) {
  const { pool } = await setup();
  const { rows: [movie] } = await pool.query(
    'INSERT INTO movies (canonical_slug, title, normalized_title, media_type, year, tmdb_id, tmdb_media_type, tmdb_season_number, tmdb_match_id, ' +
    'tmdb_match_media_type, tmdb_match_status, catalog_state, ratings, mdblist_tomatoes, mdblist_audience, genres, reviews_checked_at, catalog_sort_at) ' +
    "VALUES ($1,$1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'[{\"name\":\"Hài\",\"slug\":\"hai\"}]', now() - interval '1 hour', now()) RETURNING id",
    ['revsum-' + name, type, year, id && BASE + id, id && type, season, match && BASE + match, match && type, match && matchStatus, state,
      JSON.stringify(imdb === undefined ? {} : { imdb }), critics, audience]
  );
  for (const [key, rating, content, spoiler = false] of reviews) {
    await pool.query(
      'INSERT INTO movie_reviews (movie_id, tmdb_review_id, author, rating, content, has_spoiler, score, content_hash) VALUES ($1,$2,$2,$3,$4,$5,50,$2)',
      [movie.id, name.replace(/-s\d$/, '') + '-' + key, rating, content, spoiler]
    );
  }
  return movie.id;
}

const due = async () => (await (await setup()).repo.listReviewSummaryCandidates(100000)).filter((row) => Number(row.tmdb_id) >= BASE);
const dueIds = async () => (await due()).map((row) => row.media_type + ':' + (Number(row.tmdb_id) - BASE));
const identity = (id, mediaType = 'movie') => ({ mediaType, tmdbId: BASE + id });

after(async () => {
  if (!TEST_DB) return;
  await reset();
  await (await setup()).pool.end();
  await (await import('../src/cache.js')).closeCache();
});

dbTest('candidates: enough readable text and a certain identity, newest year first, one entry per identity', async () => {
  await reset();
  await add('old', { id: 1, year: 1990 });
  await add('new', { id: 2, year: 2026, reviews: [['r1', 9, TEXT], ['r2', null, 'Short.'], ['r3', 1, TEXT, true]] });
  await add('series-s1', { id: 3, type: 'tv', season: 1, year: 2023 });
  await add('series-s2', { id: 3, type: 'tv', season: 2, year: 2025 });
  await add('matched', { match: 4, year: 2024 });
  await add('thin', { id: 5, reviews: [['r1', 9, 'Great film, loved it.']] });
  await add('spoiler', { id: 6, reviews: [['r1', 9, TEXT, true]] });
  await add('none', { id: 7, reviews: [] });
  await add('hidden', { id: 8, state: 'unavailable' });
  await add('guess', { match: 9, matchStatus: 'none' });
  const rows = await due();
  assert.deepEqual(rows.map((row) => [row.media_type + ':' + (Number(row.tmdb_id) - BASE), row.slugs, row.review_count]), [
    ['movie:2', ['revsum-new'], 2], ['tv:3', ['revsum-series-s1', 'revsum-series-s2'], 1], ['movie:4', ['revsum-matched'], 1], ['movie:1', ['revsum-old'], 1]
  ]);
  assert.deepEqual(rows[0].reviews.map((row) => row.tmdb_review_id).sort(), ['new-r1', 'new-r2'], 'a flagged spoiler never reaches the model');
  assert.equal(rows[1].reviews.length, 1, 'seasons repeat the same reviews');
  assert.deepEqual([rows[0].genres, rows[0].level], [['Hài'], null]);
  assert.deepEqual((await (await setup()).repo.listReviewSummaryCandidates(1)).length, 1);
});

dbTest('candidates: reviews fetched before the identity changed wait for a new fetch', async () => {
  await reset();
  const { pool } = await setup();
  const moved = await add('moved', { id: 1 });
  const blocked = await add('blocked', { id: 2 });
  const undone = await add('undone', { id: 3 });
  const log = (movieId, kind, hours, undoneHours = null) => pool.query(
    "INSERT INTO tmdb_identity_changes (movie_id, kind, created_at, undone_at) VALUES ($1,$2, now() - $3::int * interval '1 hour', now() - $4::int * interval '1 minute')",
    [movieId, kind, hours, undoneHours]
  );
  await log(moved, 'assign', 0);
  await log(blocked, 'blocked', 0);
  await log(undone, 'merge', 48, 5);
  assert.deepEqual(await dueIds(), ['movie:2']);
  await pool.query("UPDATE movies SET reviews_checked_at=now() + interval '1 minute' WHERE canonical_slug LIKE 'revsum-%'");
  assert.deepEqual((await dueIds()).sort(), ['movie:1', 'movie:2', 'movie:3']);
});

dbTest('verdict level: IMDb 7.0, critics 80 and audience 75 start level 4; IMDb weighs as much as both Rotten Tomatoes scores', async () => {
  await reset();
  const cases = [
    [{ imdb: 7 }, 4], [{ imdb: '6.9' }, 3], [{ imdb: 8 }, 5], [{ imdb: 10 }, 5], [{ imdb: 4.9 }, 1], [{ imdb: 0.5 }, 1],
    [{ critics: 80 }, 4], [{ critics: 79 }, 3], [{ audience: 75 }, 4], [{ audience: 74 }, 3], [{ critics: 100, audience: 100 }, 5],
    [{ imdb: 7, critics: 80, audience: 75 }, 4],
    [{ imdb: 7.2, critics: 64, audience: 61 }, 3], // 4.2 and 3.3
    [{ imdb: 6.4, critics: 92, audience: 82 }, 4], // 3.4 and 4.6
    [{ imdb: 2.1, critics: 39, audience: 69 }, 2], // 1.3 and 2.9
    [{ imdb: 0, critics: 0 }, null],
    [{ imdb: 'N/A' }, null]
  ];
  for (const [index, [scores]] of cases.entries()) await add('level-' + index, { id: index + 1, ...scores });
  const levels = new Map((await due()).map((row) => [Number(row.tmdb_id) - BASE, row.level]));
  assert.deepEqual(cases.map((_, index) => levels.get(index + 1)), cases.map(([, level]) => level));
});

dbTest('records: a stored summary is redone only for a new level or twice the reviews; a failure keeps it', async () => {
  await reset();
  const { pool, repo, views } = await setup();
  const row = async (id) => (await pool.query(
    'SELECT level, why, review_count, failures, last_error, round(extract(epoch FROM next_retry_at - now())/60)::int AS wait FROM movie_review_summaries WHERE tmdb_id=$1', [BASE + id]
  )).rows[0];
  const expire = () => pool.query("UPDATE movie_review_summaries SET next_retry_at=now() - interval '1 minute' WHERE tmdb_id >= $1", [BASE]);
  const movieId = await add('kept', { id: 1, audience: 80 });
  await add('failing', { id: 2, year: 2021 });
  await repo.recordReviewSummary(identity(1), { ...SUMMARY, level: 4, reviewCount: 1, model: 'ChatGPT' }, { refreshMs: 3600000 });
  for (const wait of [10, 20, 40]) {
    await repo.recordReviewSummaryFailure(identity(2), 'x'.repeat(1000), { retryMs: 600000 });
    assert.equal((await row(2)).wait, wait);
  }
  assert.equal((await row(2)).last_error.length, 300);
  assert.deepEqual(await dueIds(), []);
  assert.equal((await views.buildMovie('revsum-failing')).movie.reviewSummary, null, 'an attempt without a text shows nothing');

  await expire();
  assert.deepEqual(await dueIds(), ['movie:2'], 'nothing new for the stored one');
  await pool.query('UPDATE movies SET mdblist_audience=90 WHERE id=$1', [movieId]);
  assert.deepEqual(await dueIds(), ['movie:2', 'movie:1'], 'the verdict level changed');
  await pool.query('UPDATE movies SET mdblist_audience=80 WHERE id=$1', [movieId]);
  await pool.query("INSERT INTO movie_reviews (movie_id, tmdb_review_id, author, content, score, content_hash) VALUES ($1,'kept-r2','x',$2,50,'x')", [movieId, TEXT]);
  assert.deepEqual(await dueIds(), ['movie:2', 'movie:1'], 'twice the reviews');

  await repo.recordReviewSummaryFailure(identity(1), 'late', { retryMs: 600000 });
  assert.deepEqual([(await row(1)).why, (await row(1)).failures, await dueIds()], [SUMMARY.why, 1, ['movie:2']]);
  assert.deepEqual((await views.buildMovie('revsum-kept')).movie.reviewSummary, { level: 4, label: 'Đáng xem', ...SUMMARY });
  await repo.recordReviewSummary(identity(1), { ...SUMMARY, knowBefore: null, level: null, reviewCount: 2 });
  assert.deepEqual([(await row(1)).failures, (await row(1)).review_count, (await row(1)).level], [0, 2, null]);
  assert.deepEqual((await views.buildMovie('revsum-kept')).movie.reviewSummary, { level: null, label: null, ...SUMMARY, knowBefore: null });
});

dbTest('migration 045 makes every stored summary due again and keeps its text', async () => {
  await reset();
  const { pool, repo, views } = await setup();
  await add('again', { id: 1, audience: 80 });
  await repo.recordReviewSummary(identity(1), { ...SUMMARY, level: 4, reviewCount: 1 }, { refreshMs: 3600000 });
  assert.deepEqual(await dueIds(), []);
  await pool.query(await readFile(new URL('../migrations/045_requeue_review_summaries.sql', import.meta.url), 'utf8'));
  assert.deepEqual(await dueIds(), ['movie:1']);
  assert.equal((await views.buildMovie('revsum-again')).movie.reviewSummary.why, SUMMARY.why);
});
