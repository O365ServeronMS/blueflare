import assert from 'node:assert/strict';
import test from 'node:test';

// Runs only against a throwaway database (TEST_DATABASE_URL, name must contain "test").
const TEST_DB = process.env.TEST_DATABASE_URL || '';
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
const dbTest = TEST_DB && /test/i.test(new URL(TEST_DB).pathname) ? test : test.skip;
test.after(async () => { if (TEST_DB) await (await import('../src/db.js')).pool.end(); });

// Production state 2026-11-27. Row `the-gioi-hoan-my-movie-cuu-kiep-phan-thien` is media_type
// 'tv' (KKPhim type hoathinh survived the 2026-10-08 TMDB merge) and holds imdb tt4160708, a
// wrong id KKPhim sends for it. Row `sat-nhan-trong-bong-toi` (Don't Breathe, movie) holds the
// same imdb id legitimately; the two rows do not collide only because their media_type differs.
// The NguonC source on the first row says "Phim lẻ" (displayType single -> mediaType movie), and
// NguonC is the primary provider, so mergedMovie() flips media_type to 'movie' while keeping the
// current imdb_id. The old imdbFillAllowed() returned early because the imdb id was unchanged, and
// the UPDATE hit movies_imdb_identity_idx (imdb_id, media_type). Every NguonC detail refresh of the
// source then failed; the stale lane logged "unique conflict, backing off" once a day.
const nguoncIncoming = (slug) => ({
  provider: 'nguonc', providerMovieId: 'nc-' + slug, providerSlug: slug,
  priority: 10, title: 'Perfect World Movie', originalTitle: 'Perfect World Movie: Ninefold The Burning Sky',
  normalizedTitle: 'perfect world movie', normalizedOriginalTitle: 'perfect world movie ninefold the burning sky',
  mediaType: 'movie', displayType: 'single', year: 2026,
  // upsertIdentityView strips NguonC ids unless PROVIDER_TMDB_MODE=apply + fill; the bug does not
  // depend on the incoming imdb id at all, because the row's own id is the one being kept.
  tmdbId: null, tmdbMediaType: null, tmdbSeasonNumber: null, imdbId: null,
  overview: null, thumbSourceUrl: null, posterSourceUrl: null, quality: null, language: null,
  status: null, episodeCurrent: 'Full', episodeTotal: '1', duration: null, actors: [], directors: [],
  genres: [], countries: [], ratings: {}, metadata: { type: 'single' }, streams: [], providerUpdatedAt: null
});

dbTest('nguonc refresh that flips media_type to movie does not hit movies_imdb_identity_idx with the row\'s kept imdb id', async () => {
  const { pool, migrate } = await import('../src/db.js');
  const { upsertCanonical } = await import('../src/repository.js');
  await migrate();
  const cleanup = () => pool.query("DELETE FROM movies WHERE canonical_slug LIKE 'imdbflip-%'");
  await cleanup();
  try {
    const insertMovie = async (slug, mediaType, displayType, imdbId, year) => (await pool.query(
      'INSERT INTO movies (canonical_slug, title, normalized_title, year, media_type, display_type, imdb_id, ' +
      "primary_provider, catalog_state) VALUES ($1, $1, $1, $2, $3, $4, $5, 'nguonc', 'ready') RETURNING id",
      [slug, year, mediaType, displayType, imdbId]
    )).rows[0].id;
    await insertMovie('imdbflip-dont-breathe', 'movie', 'single', 'tt4160708', 2016);
    const anime = await insertMovie('imdbflip-perfect-world', 'tv', 'hoathinh', 'tt4160708', 2026);
    await pool.query(
      'INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata, ' +
      "last_success_at) VALUES ($1, 'nguonc', 'nc-imdbflip-perfect-world', 'imdbflip-perfect-world', 10, '{}'::jsonb, " +
      "now() - interval '60 days')",
      [anime]
    );

    await assert.doesNotReject(
      () => upsertCanonical(nguoncIncoming('imdbflip-perfect-world')),
      'the source refresh must succeed instead of failing on movies_imdb_identity_idx every day'
    );
    const { rows: [source] } = await pool.query(
      "SELECT last_success_at > now() - interval '1 minute' AS fresh FROM movie_provider_sources WHERE provider_slug='imdbflip-perfect-world'"
    );
    assert.equal(source.fresh, true, 'the NguonC source is refreshed');
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM movies WHERE imdb_id='tt4160708' AND media_type='movie' AND tmdb_season_number IS NULL"
    );
    assert.equal(rows[0].n, 1, 'still exactly one season-less movie row owns tt4160708');
  } finally {
    await cleanup();
  }
});

// Same check, fill branch: the old imdbFillAllowed() looked for an owner under current.media_type,
// while the UPDATE writes the merged media_type. A KKPhim-primary tv row with no imdb that KKPhim now calls
// a movie, carrying an imdb id a movie row already holds, conflicts the same way.
dbTest('kkphim refresh that flips media_type and fills an imdb id another movie row holds does not hit movies_imdb_identity_idx', async () => {
  const { pool, migrate } = await import('../src/db.js');
  const { upsertCanonical } = await import('../src/repository.js');
  await migrate();
  const cleanup = () => pool.query("DELETE FROM movies WHERE canonical_slug LIKE 'imdbfill-%'");
  await cleanup();
  try {
    await pool.query(
      'INSERT INTO movies (canonical_slug, title, normalized_title, year, media_type, display_type, imdb_id, ' +
      "primary_provider, catalog_state) VALUES ('imdbfill-holder', 'h', 'h', 2016, 'movie', 'single', 'tt0000777', 'kkphim', 'ready')"
    );
    const { rows: [row] } = await pool.query(
      'INSERT INTO movies (canonical_slug, title, normalized_title, year, media_type, display_type, ' +
      "primary_provider, catalog_state) VALUES ('imdbfill-row', 'r', 'r', 2026, 'tv', 'hoathinh', 'kkphim', 'ready') RETURNING id"
    );
    await pool.query(
      'INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata) ' +
      "VALUES ($1, 'kkphim', 'kk-imdbfill-row', 'imdbfill-row', 20, '{}'::jsonb)",
      [row.id]
    );
    const incoming = {
      ...nguoncIncoming('imdbfill-row'), provider: 'kkphim', providerMovieId: 'kk-imdbfill-row', priority: 20,
      imdbId: 'tt0000777'
    };
    await assert.doesNotReject(() => upsertCanonical(incoming));
  } finally {
    await cleanup();
  }
});

// Control: the same refresh without a media_type flip succeeds today, so the flip is the trigger.
dbTest('control: nguonc refresh that keeps media_type tv succeeds with the kept imdb id', async () => {
  const { pool, migrate } = await import('../src/db.js');
  const { upsertCanonical } = await import('../src/repository.js');
  await migrate();
  const cleanup = () => pool.query("DELETE FROM movies WHERE canonical_slug LIKE 'imdbctl-%'");
  await cleanup();
  try {
    await pool.query(
      'INSERT INTO movies (canonical_slug, title, normalized_title, year, media_type, display_type, imdb_id, ' +
      "primary_provider, catalog_state) VALUES ('imdbctl-holder', 'h', 'h', 2016, 'movie', 'single', 'tt0000888', 'nguonc', 'ready')"
    );
    const { rows: [row] } = await pool.query(
      'INSERT INTO movies (canonical_slug, title, normalized_title, year, media_type, display_type, imdb_id, ' +
      "primary_provider, catalog_state) VALUES ('imdbctl-row', 'r', 'r', 2026, 'tv', 'hoathinh', 'tt0000888', 'nguonc', 'ready') RETURNING id"
    );
    await pool.query(
      'INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata) ' +
      "VALUES ($1, 'nguonc', 'nc-imdbctl-row', 'imdbctl-row', 10, '{}'::jsonb)",
      [row.id]
    );
    await assert.doesNotReject(() => upsertCanonical({
      ...nguoncIncoming('imdbctl-row'), mediaType: 'tv', displayType: 'hoathinh'
    }));
  } finally {
    await cleanup();
  }
});
