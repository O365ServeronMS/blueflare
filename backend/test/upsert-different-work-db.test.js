import assert from 'node:assert/strict';
import test from 'node:test';

// Runs only against a throwaway database (TEST_DATABASE_URL, name must contain "test").
const TEST_DB = process.env.TEST_DATABASE_URL || '';
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
const dbTest = TEST_DB && /test/i.test(new URL(TEST_DB).pathname) ? test : test.skip;
test.after(async () => { if (TEST_DB) await (await import('../src/db.js')).pool.end(); });

// Production state 2026-12-23. KKPhim sends Flight Risk's ids (movie 1126166 + its imdb id) for 22 unrelated
// Vietnamese films. The first import attached them all to one row, so 22 films had no page of their own.
// createUpsertIdentityGuard strips a TMDB tuple whose year is off, but not the imdb id, which still led
// the record to the same row through findByImdb.
const PREFIX = 'diffwork-';
const IMDB = 'tt90126166';
const record = (slug, title, originalTitle, year, overrides = {}) => ({
  provider: 'kkphim', providerMovieId: 'kk-' + PREFIX + slug, providerSlug: PREFIX + slug, priority: 20,
  title, originalTitle, normalizedTitle: title.toLowerCase(), normalizedOriginalTitle: originalTitle.toLowerCase(),
  mediaType: 'movie', displayType: 'single', year,
  tmdbId: 91126166, tmdbMediaType: 'movie', tmdbSeasonNumber: null, imdbId: IMDB,
  overview: null, thumbSourceUrl: null, posterSourceUrl: null, quality: null, language: null, status: null,
  episodeCurrent: 'Full', episodeTotal: '1', duration: null, actors: [], directors: [], genres: [], countries: [],
  ratings: {}, metadata: { tmdb_id: 91126166, tmdb_type: 'movie', imdb_id: IMDB }, streams: [], providerUpdatedAt: null,
  ...overrides
});
const stripped = { tmdbId: null, tmdbMediaType: null, tmdbSeasonNumber: null };

async function withRows(run) {
  const { pool, migrate } = await import('../src/db.js');
  const { upsertCanonical } = await import('../src/repository.js');
  await migrate();
  const cleanup = () => pool.query('DELETE FROM movies WHERE canonical_slug LIKE $1', [PREFIX + '%']);
  await cleanup();
  try { await run({ pool, upsertCanonical }); } finally { await cleanup(); }
}

const holder = () => record('flight-risk', 'Cuộc Đào Tẩu Trên Không', 'Flight Risk', 2025);

dbTest('an unrelated film that shares only the imdb id gets its own row', async () => {
  await withRows(async ({ pool, upsertCanonical }) => {
    const first = await upsertCanonical(holder());
    const second = await upsertCanonical(record('canh-dong-hoang', 'Cánh Đồng Hoang', 'The Wild Field', 1979, stripped));
    assert.notEqual(second.movie.id, first.movie.id);
    assert.equal(second.movie.canonical_slug, PREFIX + 'canh-dong-hoang');
    assert.equal(second.movie.imdb_id, null, 'the id belongs to the other film');
    const { rows: [kept] } = await pool.query('SELECT title, year, tmdb_id FROM movies WHERE id=$1', [first.movie.id]);
    assert.deepEqual([kept.title, kept.year, Number(kept.tmdb_id)], ['Cuộc Đào Tẩu Trên Không', 2025, 91126166]);
    const { rows: [source] } = await pool.query(
      'SELECT metadata FROM movie_provider_sources WHERE provider_slug=$1', [PREFIX + 'canh-dong-hoang']);
    assert.equal(source.metadata.tmdb_id, 91126166, 'the source keeps what the provider sent');
  });
});

dbTest('an unrelated film that carries the same TMDB tuple gets its own row and no identity', async () => {
  await withRows(async ({ upsertCanonical }) => {
    const first = await upsertCanonical(holder());
    const second = await upsertCanonical(record('ha-si-quan', 'Hạ Sĩ Quan', 'Sergeant', 1997));
    assert.notEqual(second.movie.id, first.movie.id);
    assert.equal(second.movie.tmdb_id, null);
    assert.equal(second.movie.imdb_id, null);
    const again = await upsertCanonical(record('ha-si-quan', 'Hạ Sĩ Quan', 'Sergeant', 1997));
    assert.equal(again.movie.id, second.movie.id, 'the next sync leaves it on its own row');
    assert.equal(again.movie.tmdb_id, null);
  });
});

dbTest('the same film still joins its row when one of title or year is off', async () => {
  await withRows(async ({ upsertCanonical }) => {
    const first = await upsertCanonical(holder());
    const wrongYear = await upsertCanonical(record('flight-risk-2', 'Chuyến Bay Nguy Hiểm', 'Flight Risk', 2019));
    assert.equal(wrongYear.movie.id, first.movie.id, 'same original title, wrong year');
  });
  await withRows(async ({ upsertCanonical }) => {
    const first = await upsertCanonical(holder());
    const translated = await upsertCanonical(record('phi-vu', 'Phi Vụ Áp Giải', 'Escort Mission', 2024));
    assert.equal(translated.movie.id, first.movie.id, 'another translation, year within one');
  });
});

dbTest('a source already on its own row is not given the imdb id of another film', async () => {
  // A tv season row does not take part in movies_imdb_identity_idx, so nothing else stops the fill.
  const tv = { mediaType: 'tv', displayType: 'series', tmdbMediaType: 'tv', tmdbSeasonNumber: 1 };
  await withRows(async ({ pool, upsertCanonical }) => {
    await upsertCanonical(record('the-deal', 'Giao Dịch Hoàn Hảo', 'The Deal', 2023, tv));
    const none = { ...tv, tmdbId: null, tmdbMediaType: null, tmdbSeasonNumber: null, imdbId: null };
    const own = await upsertCanonical(record('hem-tu-than', 'Hẻm Tử Thần', 'Death Alley', 2020, none));
    const again = await upsertCanonical(record('hem-tu-than', 'Hẻm Tử Thần', 'Death Alley', 2020, tv));
    assert.equal(again.movie.id, own.movie.id);
    assert.deepEqual([again.movie.tmdb_id, again.movie.imdb_id], [null, null]);

    // One year apart the rule cannot tell; the pin a person set does.
    const near = await upsertCanonical(record('hem-gan', 'Hẻm Tử Thần', 'Death Alley', 2022, none));
    await pool.query('UPDATE movies SET tmdb_identity_pinned=true WHERE id=$1', [near.movie.id]);
    const pinned = await upsertCanonical(record('hem-gan', 'Hẻm Tử Thần', 'Death Alley', 2022, tv));
    assert.equal(pinned.movie.id, near.movie.id);
    assert.deepEqual([pinned.movie.tmdb_id, pinned.movie.imdb_id], [null, null]);
  });
});

dbTest('a provider\'s wrong year still finds the film\'s row through the whole guard, without a second page', async () => {
  // Right ids, year off by six: the guard cannot vouch for them, but the title of the holder does.
  const { createUpsertIdentityGuard } = await import('../src/providerIdentitySync.js');
  const { config } = await import('../src/config.js');
  await withRows(async ({ pool, upsertCanonical }) => {
    const first = await upsertCanonical(holder());
    const guard = createUpsertIdentityGuard({
      settings: { ...config, providerTmdbVerify: true, providerTmdbLookupsPerCycle: 5 }, db: pool,
      client: { get: async () => ({ release_date: '2025-01-22' }) }
    });
    const wrongYear = await upsertCanonical(await guard(record('flight-risk-hd', 'Chuyến Bay Nguy Hiểm', 'Flight Risk', 2019)));
    assert.equal(wrongYear.movie.id, first.movie.id);
    const stray = await upsertCanonical(await guard(record('ma-da', 'Ma Da', 'The Drowning Spirit', 1990)));
    assert.notEqual(stray.movie.id, first.movie.id);
    assert.equal(stray.movie.imdb_id, null);
  });
  await withRows(async ({ pool, upsertCanonical }) => {
    // Nobody holds the ids: the film gets a row, the unverified imdb id is not stored on it.
    const guard = createUpsertIdentityGuard({
      settings: { ...config, providerTmdbVerify: true, providerTmdbLookupsPerCycle: 5 }, db: pool,
      client: { get: async () => ({ release_date: '2025-01-22' }) }
    });
    const alone = await upsertCanonical(await guard(record('ma-da', 'Ma Da', 'The Drowning Spirit', 1990)));
    assert.deepEqual([alone.movie.tmdb_id, alone.movie.imdb_id], [null, null]);
  });
});

dbTest('seasons of one series keep their shared imdb id however they are titled; a film row never takes a series id', async () => {
  await withRows(async ({ upsertCanonical }) => {
    const season = (number, slug, title, original, year) => record(slug, title, original, year,
      { mediaType: 'tv', displayType: 'series', tmdbMediaType: 'tv', tmdbSeasonNumber: number });
    await upsertCanonical(season(1, 'arknights-1', 'Khúc Dạo Đầu', 'Prelude to Dawn', 2020));
    const later = await upsertCanonical(season(3, 'arknights-3', 'Trỗi Dậy', 'Rise from Ember', 2025));
    assert.deepEqual([Number(later.movie.tmdb_id), later.movie.tmdb_season_number, later.movie.imdb_id], [91126166, 3, IMDB]);
    const single = await upsertCanonical(record('phim-le', 'Phiên Tòa', 'The Court', 1987, stripped));
    assert.equal(single.movie.imdb_id, null);
  });
});
