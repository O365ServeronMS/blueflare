import assert from 'node:assert/strict';
import test, { after } from 'node:test';

// Runs only against a throwaway database (TEST_DATABASE_URL, name must contain "test").
const TEST_DB = process.env.TEST_DATABASE_URL || '';
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
const dbTest = TEST_DB && /test/i.test(new URL(TEST_DB).pathname) ? test : test.skip;

const BASE = 970000000;
const REAL = 'Nội dung tổng hợp đủ dài để không bị coi là mô tả thiếu, không có thật.';
const STORED = 'Mô tả tiếng Việt đã lưu cho bộ phim thử nghiệm này, không có thật.';
const PLACEHOLDER = '<p><span style="font-size: 11pt; font-family: Arial, sans-serif; font-variant-numeric: normal; white-space: pre-wrap;">Phim chưa có nội dung.</span></p>';

const setup = (() => {
  let ready;
  return () => (ready ??= (async () => {
    const { pool, migrate } = await import('../src/db.js');
    await migrate();
    const repo = await import('../src/repository.js');
    const views = await import('../src/viewmodels.js');
    return { pool, repo, views };
  })());
})();

async function reset() {
  const { pool } = await setup();
  await pool.query("DELETE FROM movies WHERE canonical_slug LIKE 'tmdbdesc-%'");
  await pool.query('DELETE FROM tmdb_descriptions WHERE tmdb_id >= $1', [BASE]);
}

/** One ready row; `id` is an offset from BASE. */
async function add(name, { id = null, type = 'movie', season = null, overview = null, match = null, matchStatus = 'verified', state = 'ready', ageHours = 1 } = {}) {
  const { pool } = await setup();
  await pool.query(
    'INSERT INTO movies (canonical_slug, title, normalized_title, media_type, year, tmdb_id, tmdb_media_type, tmdb_season_number, overview, ' +
    'tmdb_match_id, tmdb_match_media_type, tmdb_match_status, catalog_state, catalog_sort_at) ' +
    "VALUES ($1,$1,$1,$2,2020,$3,$4,$5,$6,$7,$8,$9,$10, now() - $11::int * interval '1 hour')",
    ['tmdbdesc-' + name, type, id && BASE + id, id && type, season, overview, match && BASE + match, match && type, match && matchStatus, state, ageHours]
  );
}

async function due() {
  const { repo } = await setup();
  return (await repo.listTmdbDescriptionCandidates(100000)).filter((row) => Number(row.tmdb_id) >= BASE)
    .map((row) => [row.media_type + ':' + (Number(row.tmdb_id) - BASE), row.slugs.map((slug) => slug.replace('tmdbdesc-', ''))]);
}

after(async () => {
  if (!TEST_DB) return;
  await reset();
  await (await setup()).pool.end();
  // buildHome reads the list snapshot, which opens Valkey: left open it keeps this process alive.
  await (await import('../src/cache.js')).closeCache();
});

dbTest('candidates: rows without a real description and with a certain identity, one entry per identity, newest first', async () => {
  await reset();
  await add('empty', { id: 1, ageHours: 1 });
  await add('placeholder', { id: 2, overview: PLACEHOLDER, ageHours: 2 });
  await add('stub', { id: 3, overview: '<p>Mùa 2 của Blue Lock.</p>', ageHours: 3 });
  await add('series-1', { id: 4, type: 'tv', season: 1, ageHours: 4 });
  await add('series-2', { id: 4, type: 'tv', season: 2, ageHours: 9 });
  await add('matched', { match: 5, ageHours: 5 });
  await add('real', { id: 6, overview: '<p>' + REAL + '</p>' });
  await add('hidden', { id: 7, state: 'unavailable' });
  await add('guess', { match: 8, matchStatus: 'none' });
  await add('no-id');
  assert.deepEqual(await due(), [
    ['movie:1', ['empty']], ['movie:2', ['placeholder']], ['movie:3', ['stub']], ['tv:4', ['series-1', 'series-2']], ['movie:5', ['matched']]
  ]);
  // The SQL prefilter and the display rule agree on what is short.
  const { pool } = await setup();
  const { isShortDescription } = await import('../src/tmdbDescriptions.js');
  const rows = (await pool.query("SELECT canonical_slug, overview FROM movies WHERE canonical_slug LIKE 'tmdbdesc-%'")).rows;
  assert.deepEqual(rows.filter((row) => !isShortDescription(row.overview)).map((row) => row.canonical_slug), ['tmdbdesc-real']);
});

dbTest('records: ok is final, empty waits, a failure backs off longer each time and never replaces a text', async () => {
  await reset();
  const { pool, repo } = await setup();
  const identity = (id) => ({ mediaType: 'movie', tmdbId: BASE + id });
  const row = async (id) => (await pool.query(
    'SELECT status, content, origin, model, failures, round(extract(epoch FROM next_retry_at - now())/60)::int AS wait FROM tmdb_descriptions WHERE tmdb_id=$1', [BASE + id]
  )).rows[0];
  for (const id of [1, 2, 3]) await add('r' + id, { id, ageHours: id });
  await repo.recordTmdbDescription(identity(1), { status: 'ok', content: STORED, origin: 'ai', language: 'en', model: 'ChatGPT' }, { refreshMs: 3600000 });
  await repo.recordTmdbDescription(identity(2), { status: 'empty' }, { refreshMs: 3600000 });
  for (const wait of [10, 20, 40]) {
    await repo.recordTmdbDescriptionFailure(identity(3), 'x'.repeat(1000), { retryMs: 600000 });
    assert.equal((await row(3)).wait, wait);
  }
  assert.deepEqual(await row(1), { status: 'ok', content: STORED, origin: 'ai', model: 'ChatGPT', failures: 0, wait: null });
  assert.equal((await row(2)).wait, 60);
  assert.deepEqual(await due(), []);

  await repo.recordTmdbDescriptionFailure(identity(1), 'late', { retryMs: 1000 });
  assert.equal((await row(1)).content, STORED);

  await add('fresh', { id: 4, ageHours: 50 });
  await pool.query("UPDATE tmdb_descriptions SET next_retry_at=now() - interval '1 minute' WHERE tmdb_id >= $1", [BASE]);
  assert.deepEqual((await due()).map(([id]) => id), ['movie:4', 'movie:2', 'movie:3'], 'never tried first, then fewest failures');
  await repo.recordTmdbDescription(identity(3), { status: 'ok', content: STORED, origin: 'tmdb', language: 'vi' });
  assert.deepEqual([(await row(3)).status, (await row(3)).failures], ['ok', 0]);
});

dbTest('detail and home: the stored text fills in for a missing one, for the current identity only', async () => {
  await reset();
  const { pool, repo, views } = await setup();
  await add('missing', { id: 1, overview: PLACEHOLDER });
  await add('real', { id: 2, overview: REAL });
  await add('season', { id: 3, type: 'tv', season: 2 });
  await add('none', { id: 4, overview: PLACEHOLDER });
  for (const [id, mediaType] of [[1, 'movie'], [2, 'movie'], [3, 'tv'], [9, 'movie']]) {
    await repo.recordTmdbDescription({ mediaType, tmdbId: BASE + id }, { status: 'ok', content: STORED + ' ' + id, origin: 'tmdb', language: 'vi' });
  }
  const content = async (name) => (await views.buildMovie('tmdbdesc-' + name)).movie.content;
  assert.equal(await content('missing'), STORED + ' 1');
  assert.equal(await content('real'), REAL, 'the provider text wins');
  assert.equal(await content('season'), STORED + ' 3');
  assert.equal(await content('none'), PLACEHOLDER, 'nothing stored: unchanged');
  await pool.query("UPDATE movies SET tmdb_id=$1 WHERE canonical_slug='tmdbdesc-missing'", [BASE + 9]);
  assert.equal(await content('missing'), STORED + ' 9', 'a corrected identity drops the old text');

  const asset = (await pool.query("INSERT INTO image_assets (source_url) VALUES ('https://img.invalid/tmdbdesc.jpg') ON CONFLICT (source_url) DO UPDATE SET updated_at=now() RETURNING id")).rows[0].id;
  await pool.query("UPDATE movies SET thumb_asset_id=$1 WHERE canonical_slug LIKE 'tmdbdesc-%'", [asset]);
  await pool.query('DELETE FROM hero_trending_entries'); // another file of this shared database may have left some
  for (const [position, name] of [[1, 'missing'], [2, 'real'], [3, 'none']]) {
    const { rows: [movie] } = await pool.query('SELECT id, tmdb_id FROM movies WHERE canonical_slug=$1', ['tmdbdesc-' + name]);
    await pool.query(
      "INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, availability, metadata, streams) VALUES ($1,'nguonc',$2,$2,1,true,'{}','[{\"server_name\":\"x\"}]')",
      [movie.id, 'tmdbdesc-' + name]
    );
    await pool.query('INSERT INTO hero_trending_entries (movie_id, tmdb_id, position, fetched_at) VALUES ($1,$2,$3,now())', [movie.id, movie.tmdb_id, position]);
  }
  const hero = (await views.buildHome()).heroMovies.filter((movie) => movie.slug.startsWith('tmdbdesc-'));
  assert.deepEqual(hero.map((movie) => [movie.slug, movie.content]), [
    ['tmdbdesc-missing', STORED + ' 9'], ['tmdbdesc-real', REAL], ['tmdbdesc-none', PLACEHOLDER]
  ]);
});
