import assert from 'node:assert/strict';
import { openDb } from '../testkit/db.js';
import { providerRecord } from '../testkit/records.js';

// The worker's artwork writes on a real database: healing dead sources, TMDB artwork, and the borrowed fallback.
// The rules alone are in image-heal.test.js. Gate: TEST_DATABASE_URL (testkit/db.js), emptied before each dbTest.
const { dbTest, pool } = await openDb('image-writes');
const {
  healImageSourcesFromAlternate, healImageSourcesFromItems, listTmdbImageCandidates, listTmdbImageFallbackCandidates,
  purgeDeadHostImages, recordTmdbImageFailure, recordTmdbImageFallback, recordTmdbImageFallbackMiss, recordTmdbImages,
  sampleImageSourceUrls, upsertCanonical
} = await import('../src/repository.js');

const DEAD = 'https://phim.nguonc.com/public/';
const LIVE = 'https://img.nguonc.com/';
const TMDB = 'https://image.tmdb.org/t/p/w500/';
const add = async (slug, overrides) => (await upsertCanonical(providerRecord(slug, overrides))).movie;
const read = async (id) => (await pool.query(
  'SELECT m.*, t.source_url AS thumb, p.source_url AS poster, tt.source_url AS tmdb_thumb, tp.source_url AS tmdb_poster FROM movies m ' +
  'LEFT JOIN image_assets t ON t.id=m.thumb_asset_id LEFT JOIN image_assets p ON p.id=m.poster_asset_id ' +
  'LEFT JOIN image_assets tt ON tt.id=m.tmdb_thumb_asset_id LEFT JOIN image_assets tp ON tp.id=m.tmdb_poster_asset_id WHERE m.id=$1', [id])).rows[0];
/** The state an old crawl left: URLs and assets on a host that has since died, which today's upsert would refuse. */
const kill = async (id, columns = ['thumb', 'poster']) => {
  for (const column of columns) {
    const url = DEAD + column + '.jpg';
    const { rows: [asset] } = await pool.query('INSERT INTO image_assets (source_url) VALUES ($1) ON CONFLICT (source_url) DO UPDATE SET updated_at=now() RETURNING id', [url]);
    await pool.query('UPDATE movies SET ' + column + '_source_url=$2, ' + column + '_asset_id=$3 WHERE id=$1', [id, url, asset.id]);
  }
};

dbTest('healing from a list page replaces only the dead artwork, URL and asset together', async () => {
  const both = await add('both');
  const half = await add('half', { posterSourceUrl: LIVE + 'half-own.jpg' });
  const fine = await add('fine', { thumbSourceUrl: LIVE + 'a.jpg', posterSourceUrl: LIVE + 'b.jpg' });
  await kill(both.id);
  await kill(half.id, ['thumb']);
  const items = ['both', 'half', 'fine', 'unknown'].map((slug) => ({ slug, thumb_url: LIVE + slug + '-t.jpg', poster_url: LIVE + slug + '-p.jpg' }));
  assert.deepEqual((await healImageSourcesFromItems('kkphim', items)).sort(), ['both', 'half']);
  const pair = (row) => [row.thumb_source_url, row.thumb, row.poster_source_url, row.poster];
  assert.deepEqual(pair(await read(both.id)), [LIVE + 'both-t.jpg', LIVE + 'both-t.jpg', LIVE + 'both-p.jpg', LIVE + 'both-p.jpg']);
  assert.deepEqual(pair(await read(half.id)), [LIVE + 'half-t.jpg', LIVE + 'half-t.jpg', LIVE + 'half-own.jpg', LIVE + 'half-own.jpg']);
  assert.deepEqual(pair(await read(fine.id)), [LIVE + 'a.jpg', LIVE + 'a.jpg', LIVE + 'b.jpg', LIVE + 'b.jpg']);
});

dbTest('a list page offers nothing when its own artwork is dead, foreign or from another provider', async () => {
  const movie = await add('film');
  await kill(movie.id);
  const item = (url) => [{ slug: 'film', thumb_url: url, poster_url: url }];
  for (const url of [DEAD + 'x.jpg', 'https://evil.test/x.jpg', 'http://img.nguonc.com/x.jpg', '', null]) {
    assert.deepEqual(await healImageSourcesFromItems('kkphim', item(url)), [], String(url));
  }
  assert.deepEqual(await healImageSourcesFromItems('nguonc', item(LIVE + 'x.jpg')), []);
  assert.equal((await read(movie.id)).thumb_source_url, DEAD + 'thumb.jpg');
});

dbTest('healing from another source walks every batch, skips hidden films and gone sources', async () => {
  const metadata = (slug) => ({ thumb_source_url: LIVE + slug + '-t.jpg', poster_source_url: LIVE + slug + '-p.jpg' });
  const rows = {};
  for (const slug of ['one', 'two', 'three', 'hidden', 'gone']) {
    rows[slug] = await add(slug, { metadata: metadata(slug) });
    await kill(rows[slug].id);
  }
  await pool.query("UPDATE movies SET catalog_state='unavailable' WHERE id=$1", [rows.hidden.id]);
  await pool.query('UPDATE movie_provider_sources SET availability=false WHERE movie_id=$1', [rows.gone.id]);
  assert.deepEqual((await healImageSourcesFromAlternate(2)).sort(), ['one', 'three', 'two']);
  assert.equal((await read(rows.three.id)).thumb, LIVE + 'three-t.jpg');
  assert.equal((await read(rows.gone.id)).thumb_source_url, DEAD + 'thumb.jpg');
  assert.deepEqual(await healImageSourcesFromAlternate(2), [], 'a second pass finds nothing left');
});

dbTest('TMDB artwork verifies the identity and leaves the queue; the provider artwork is untouched', async () => {
  const movie = await add('film', { tmdbId: 11, tmdbMediaType: 'movie', thumbSourceUrl: LIVE + 'own.jpg' });
  assert.deepEqual((await listTmdbImageCandidates(10)).map((row) => row.id), [movie.id]);
  const returned = await recordTmdbImages(movie.id, { thumbSourceUrl: TMDB + 't.jpg', posterSourceUrl: TMDB + 'p.jpg' });
  const row = await read(movie.id);
  assert.equal(returned.id, movie.id);
  assert.deepEqual([row.tmdb_identity_status, row.tmdb_thumb, row.tmdb_poster, row.thumb], ['verified', TMDB + 't.jpg', TMDB + 'p.jpg', LIVE + 'own.jpg']);
  assert.ok(row.tmdb_identity_verified_at && row.tmdb_image_checked_at);
  assert.deepEqual(await listTmdbImageCandidates(10), []);
  assert.equal(await recordTmdbImages('00000000-0000-0000-0000-000000000001', {}), null);
});

dbTest('a TMDB failure is a mismatch, a missing title or a retry, and only the retry comes back', async () => {
  const cases = [[Object.assign(new Error('x'), { code: 'TMDB_TITLE_MISMATCH' }), 'mismatch'],
    [Object.assign(new Error('x'), { status: 404 }), 'unavailable'], [Object.assign(new Error('x'), { status: 503 }), 'retry']];
  for (const [index, [error, status]] of cases.entries()) {
    const movie = await add('film-' + index, { tmdbId: 11 + index, tmdbMediaType: 'movie' });
    assert.equal((await recordTmdbImageFailure(movie.id, error)).tmdb_identity_status, status);
  }
  assert.deepEqual(await listTmdbImageCandidates(10), [], 'nothing is retried right away');
  await pool.query("UPDATE movies SET tmdb_image_checked_at = now() - interval '30 days'");
  assert.deepEqual((await listTmdbImageCandidates(10)).map((row) => row.canonical_slug), ['film-2']);
});

dbTest('borrowed artwork never becomes an identity', async () => {
  const movie = await add('film', { originalTitle: 'Film' });
  assert.deepEqual((await listTmdbImageFallbackCandidates(10)).map((row) => row.id), [movie.id]);
  await recordTmdbImageFallback(movie.id, { tmdbId: 77, thumbSourceUrl: TMDB + 't.jpg', posterSourceUrl: TMDB + 'p.jpg' });
  const row = await read(movie.id);
  assert.deepEqual([row.tmdb_image_fallback_status, Number(row.tmdb_image_fallback_id), row.tmdb_thumb, row.tmdb_poster],
    ['matched', 77, TMDB + 't.jpg', TMDB + 'p.jpg']);
  assert.deepEqual([row.tmdb_id, row.tmdb_media_type, row.tmdb_season_number], [null, null, null]);
  assert.deepEqual(await listTmdbImageFallbackCandidates(10), []);
});

dbTest('a fallback miss keeps its reason, waits, and does not look like a content change', async () => {
  const movie = await add('film', { originalTitle: 'Film' });
  const { updated_at: updatedAt } = await read(movie.id);
  for (const [given, stored] of [['ambiguous', 'ambiguous'], ['error', 'error'], ['matched', 'unmatched'], [undefined, 'unmatched']]) {
    assert.equal((await recordTmdbImageFallbackMiss(movie.id, given)).tmdb_image_fallback_status, stored);
  }
  assert.deepEqual((await read(movie.id)).updated_at, updatedAt);
  assert.deepEqual(await listTmdbImageFallbackCandidates(10), []);
  await pool.query("UPDATE movies SET tmdb_image_fallback_checked_at = now() - interval '30 days'");
  assert.equal((await listTmdbImageFallbackCandidates(10)).length, 1);
});

dbTest('purging a dead host keeps artwork the cache can still serve and deletes the assets nothing uses', async () => {
  const asset = async (name) => (await pool.query('INSERT INTO image_assets (source_url) VALUES ($1) RETURNING id', [DEAD + name])).rows[0].id;
  const [cached, lost, orphan] = [await asset('cached.jpg'), await asset('lost.jpg'), await asset('orphan.jpg')];
  const movie = await add('film', { thumbSourceUrl: LIVE + 'x.jpg' });
  await pool.query('UPDATE movies SET thumb_source_url=$2, thumb_asset_id=$3, poster_source_url=$4, poster_asset_id=$5 WHERE id=$1',
    [movie.id, DEAD + 'cached.jpg', cached, DEAD + 'lost.jpg', lost]);
  const purged = await purgeDeadHostImages(['phim.nguonc.com'], async (_variant, id) => id === cached, 10);
  assert.deepEqual(purged, { slugs: ['film'], assetsDeleted: 2 });
  const row = await read(movie.id);
  assert.deepEqual([row.thumb_asset_id, row.poster_asset_id, row.poster_source_url], [cached, null, null]);
  const left = (await pool.query('SELECT id FROM image_assets WHERE id = ANY($1::uuid[])', [[cached, lost, orphan]])).rows;
  assert.deepEqual(left.map((r) => r.id), [cached]);
});

dbTest('the host check samples only that host', async () => {
  for (const url of [LIVE + '1.jpg', LIVE + '2.jpg', LIVE + '3.jpg', TMDB + '1.jpg']) await pool.query('INSERT INTO image_assets (source_url) VALUES ($1)', [url]);
  const sample = await sampleImageSourceUrls('img.nguonc.com', 2);
  assert.equal(sample.length, 2);
  assert.ok(sample.every((url) => url.startsWith(LIVE)), sample.join());
  assert.deepEqual(await sampleImageSourceUrls('phimimg.com', 2), []);
});
