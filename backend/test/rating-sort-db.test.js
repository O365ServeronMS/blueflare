import assert from 'node:assert/strict';
import test from 'node:test';

// Runs only against a throwaway database (TEST_DATABASE_URL, name must contain "test").
const TEST_DB = process.env.TEST_DATABASE_URL || '';
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
const dbTest = TEST_DB && /test/i.test(new URL(TEST_DB).pathname) ? test : test.skip;

const BASE_ID = 970000000;
let seq = 0;
const KINDS = {
  le: { media: 'movie', display: 'single', tmdbType: 'movie', list: 'phim-le' },
  bo: { media: 'tv', display: 'series', tmdbType: 'tv', list: 'phim-bo' },
  show: { media: 'tv', display: 'tvshows', tmdbType: 'tv', list: 'tv-shows' }
};

async function setup() {
  const { pool, migrate } = await import('../src/db.js');
  const repo = await import('../src/repository.js');
  const views = await import('../src/viewmodels.js');
  // Rows change between calls here; a leftover order snapshot would answer instead of the SQL.
  (await import('../src/listSnapshot.js')).setListSnapshotEnabled(false);
  await migrate();
  const cleanup = () => pool.query("DELETE FROM movies WHERE canonical_slug LIKE 'ratingsort-%'");
  await cleanup();
  // o.tmdbId shares one show across seasons; o.ratings is stored as-is.
  async function add(name, kind, o = {}) {
    seq += 1;
    const k = KINDS[kind];
    const tmdbId = o.tmdbId ?? BASE_ID + seq;
    await pool.query(
      'INSERT INTO movies (canonical_slug, title, normalized_title, media_type, display_type, tmdb_media_type, ' +
      'tmdb_id, tmdb_season_number, catalog_state, ratings) VALUES ($1,$1,$1,$2,$3,$4,$5,$6,$7,$8::jsonb)',
      ['ratingsort-' + name, k.media, k.display, k.tmdbType, tmdbId, o.season ?? null,
        o.state || 'ready', JSON.stringify(o.ratings || {})]
    );
    return { slug: 'ratingsort-' + name, tmdbId };
  }
  async function all(type) {
    const items = [];
    let total = 0;
    for (let page = 1; ; page += 1) {
      const result = await repo.listByRating({ type, page, limit: 64 });
      total = result.totalItems;
      items.push(...result.rows);
      if (page >= result.totalPages) break;
    }
    return { items, total, slugs: items.map((row) => row.canonical_slug) };
  }
  return { pool, repo, views, cleanup, add, all };
}

dbTest('listByRating: weighting, source, exclusion, grouping, type filters, paging', async () => {
  const { pool, repo, views, cleanup, add, all } = await setup();
  try {
    const before = { le: (await all('phim-le')).total, bo: (await all('phim-bo')).total, show: (await all('tv-shows')).total };

    // 1. weighted order
    await add('big', 'le', { ratings: { imdb: 9.9, imdb_count: 9000000 } });
    await add('mid', 'le', { ratings: { imdb: 7.2, imdb_count: 100000 } });
    await add('small', 'le', { ratings: { imdb: 9.6, imdb_count: 55 } });
    // 2. IMDb wins over TMDB
    const both = await add('both', 'le', {});
    await pool.query('UPDATE movies SET ratings=$2::jsonb WHERE canonical_slug=$1',
      [both.slug, JSON.stringify({ imdb: 8.1, imdb_count: 50000, tmdb: 9.5, tmdb_count: 900, tmdb_src: 'movie:' + both.tmdbId })]);
    // 3. TMDB only (fresh) and stale TMDB
    const fresh = await add('tmdbonly', 'le');
    await pool.query('UPDATE movies SET ratings=$2::jsonb WHERE canonical_slug=$1',
      [fresh.slug, JSON.stringify({ tmdb: 7.7, tmdb_count: 3000, tmdb_src: 'movie:' + fresh.tmdbId })]);
    await add('stale', 'le', { ratings: { tmdb: 9, tmdb_count: 5000, tmdb_src: 'movie:1' } });
    // 4. excluded rows
    await add('none', 'le');
    await add('nocount', 'le', { ratings: { imdb: 8.8 } });
    await add('hidden', 'le', { state: 'unavailable', ratings: { imdb: 9.9, imdb_count: 9000000 } });
    await add('text', 'le', { ratings: { imdb: 'n/a', imdb_count: '10' } });
    // 5. one row per show
    const showA = BASE_ID + 500;
    await add('a-s2', 'bo', { tmdbId: showA, season: 2, ratings: { imdb: 9.9, imdb_count: 9000000 } });
    await add('a-s1', 'bo', { tmdbId: showA, season: 1, ratings: { imdb: 9.8, imdb_count: 9000000 } });
    await add('a-s3', 'bo', { tmdbId: showA, season: 3, ratings: { imdb: 9.9, imdb_count: 9000000 } });
    const showB = BASE_ID + 501;
    await add('b-s1', 'bo', { tmdbId: showB, season: 1 });
    await add('b-s2', 'bo', { tmdbId: showB, season: 2, ratings: { imdb: 9.7, imdb_count: 9000000 } });
    // 5b. a season-less row of a show wins over its seasons (D2)
    const showC = BASE_ID + 502;
    await add('c-s1', 'bo', { tmdbId: showC, season: 1, ratings: { imdb: 9.9, imdb_count: 9000000 } });
    await add('c-all', 'bo', { tmdbId: showC, ratings: { imdb: 9.9, imdb_count: 9000000 } });
    // 3b. a TMDB score marked for an identity the row no longer has (tmdb id/type cleared) is stale
    await add('noident', 'le', { tmdbId: null, ratings: { tmdb: 9.4, tmdb_count: 8000, tmdb_src: 'movie:123' } });
    await pool.query("UPDATE movies SET tmdb_id=NULL, tmdb_media_type=NULL WHERE canonical_slug='ratingsort-noident'");
    // 6. tv-shows
    await add('tvshow', 'show', { ratings: { imdb: 9.9, imdb_count: 9000000 } });

    const le = await all('phim-le');
    const pos = (slug) => le.slugs.indexOf('ratingsort-' + slug);
    assert.ok(pos('big') >= 0 && pos('big') < pos('mid') && pos('mid') < pos('small'));
    assert.equal(le.total - before.le, 5);
    for (const slug of ['stale', 'none', 'nocount', 'hidden', 'text', 'noident']) assert.equal(pos(slug), -1, slug);
    for (const slug of ['a-s1', 'tvshow']) assert.equal(pos(slug), -1, slug);

    const byslug = (slug) => views.card(le.items.find((row) => row.canonical_slug === 'ratingsort-' + slug));
    assert.deepEqual(byslug('both').sort_rating, { source: 'imdb', value: 8.1 });
    assert.deepEqual(byslug('tmdbonly').sort_rating, { source: 'tmdb', value: 7.7 });

    const bo = await all('phim-bo');
    const mine = bo.slugs.filter((slug) => slug.startsWith('ratingsort-'));
    assert.deepEqual(mine.sort(), ['ratingsort-a-s1', 'ratingsort-b-s2', 'ratingsort-c-all']);
    assert.equal(bo.total - before.bo, 3);
    assert.equal(bo.slugs.indexOf('ratingsort-tvshow'), -1);

    const shows = await all('tv-shows');
    assert.ok(shows.slugs.includes('ratingsort-tvshow'));
    assert.equal(shows.total - before.show, 1);
    assert.ok(!shows.slugs.includes('ratingsort-big'));

    // 7. buildList
    const sorted = await views.buildList('phim-le', 1, 'rating');
    assert.ok(sorted.data.items.length > 0);
    assert.ok(sorted.data.items.every((item) => item.sort_rating));
    assert.equal(sorted.data.items[0].slug, 'ratingsort-big');
    const plain = await views.buildList('phim-le', 1);
    assert.ok(plain.data.items.every((item) => !('sort_rating' in item)));
    const fallback = await views.buildList('hoat-hinh', 1, 'rating');
    assert.ok(fallback.data.items.every((item) => !('sort_rating' in item)));

    // 8. clamp + default limit
    const last = await repo.listByRating({ type: 'phim-le', page: 99999 });
    assert.equal(last.limit, 24);
    assert.equal(last.page, last.totalPages);
    assert.equal(last.totalPages, Math.max(1, Math.ceil(le.total / 24)));
    assert.equal(last.totalItems, le.total);
    assert.ok(last.rows.length > 0 && last.rows.length <= 24);
    assert.ok(last.rows.every((row) => !('rating_total' in row)));
    // The page query's own total matches a separate count on an in-range page.
    const first = await repo.listByRating({ type: 'phim-le', page: 1 });
    assert.equal(first.totalItems, le.total);
    assert.equal(first.page, 1);
    await assert.rejects(repo.listByRating({ type: 'hoat-hinh' }), /unsupported type/);
  } finally {
    await cleanup();
  }
});
