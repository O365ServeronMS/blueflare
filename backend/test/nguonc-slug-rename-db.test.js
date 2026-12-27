import assert from 'node:assert/strict';
import { openDb } from '../testkit/db.js';

// Gate: TEST_DATABASE_URL (testkit/db.js): a database of its own, emptied before each dbTest.
const { dbTest, pool } = await openDb('nguonc-slug-rename');

// Production case 2026-10-24 (sat-thu-dai-chien -> sat-thu-gia-vo, NguonC id d7416380...):
// NguonC renamed the slug of a film it already served, keeping the same movie.id.
const REAL_ID = 'bhrename0000000000000000000000ff';
const OLD_SLUG = 'bhrename-sat-thu-dai-chien';
const NEW_SLUG = 'bhrename-sat-thu-gia-vo';

const category = {
  1: { group: { name: 'Định dạng' }, list: [{ name: 'Phim lẻ' }] },
  3: { group: { name: 'Năm' }, list: [{ name: '2023' }] }
};
const episodes = [{ server_name: 'Vietsub #1', items: [{ name: 'Full', slug: 'tap-full', embed: 'https://embed.example/e' }] }];

// /api/film/<slug> payload: carries movie.id.
const detail = (slug, name, overrides = {}) => ({
  movie: {
    id: REAL_ID, slug, name, original_name: 'Hit Man', year: 2023,
    modified: '2026-10-24T03:44:11.000000Z', category, episodes, ...overrides
  }
});
// /api/films/phim-moi-cap-nhat item: NguonC list items have no `id` field at all.
const listItem = (slug, name) => ({
  slug, name, original_name: 'Hit Man', year: 2023, modified: '2026-10-24T03:44:11.000000Z'
});

const { upsertCanonical } = await import('../src/repository.js');
const { normalizeNguonc } = await import('../src/normalize.js');
const sources = async () => (await pool.query(
  "SELECT provider_movie_id, provider_slug FROM movie_provider_sources WHERE provider='nguonc' " +
  "AND provider_slug LIKE 'bhrename-%' ORDER BY provider_slug"
)).rows;

dbTest('nguonc slug rename: detail of the new slug after a summary fallback upserts instead of hitting UNIQUE (provider, provider_movie_id)', async () => {
  // 1. Known for months under the old slug, with the real id.
  await upsertCanonical(normalizeNguonc(detail(OLD_SLUG, 'Sát Thủ Đại Chiến')));
  // 2. Renamed. /api/film/<new> answers 404 for a while, so worker.syncPage falls back to
  //    the list item (summaryFallback). No id in the item -> providerMovieId = slug.
  await upsertCanonical(normalizeNguonc({ movie: listItem(NEW_SLUG, 'Sát Thủ Giả Vờ') }));
  assert.deepEqual(await sources(), [
    { provider_movie_id: REAL_ID, provider_slug: OLD_SLUG },
    { provider_movie_id: NEW_SLUG, provider_slug: NEW_SLUG }
  ], 'precondition: the summary fallback created a second nguonc row for the same work');

  // 3. /api/film/<new> starts answering with the real id. In production this threw
  //    'duplicate key value violates unique constraint
  //    "movie_provider_sources_provider_provider_movie_id_key"' every cycle.
  const summaryMovie = (await pool.query(
    "SELECT m.id, m.canonical_slug FROM movies m JOIN movie_provider_sources s ON s.movie_id=m.id WHERE s.provider='nguonc' AND s.provider_slug=$1",
    [NEW_SLUG]
  )).rows[0];
  let result;
  await assert.doesNotReject(
    (async () => { result = await upsertCanonical(normalizeNguonc(detail(NEW_SLUG, 'Sát Thủ Giả Vờ'))); })(),
    'detail upsert of a renamed slug must succeed'
  );
  assert.deepEqual(await sources(), [
    { provider_movie_id: REAL_ID, provider_slug: NEW_SLUG }
  ], 'one nguonc row per provider id, under the new slug');
  // the real row keeps its movie; the summary's now source-less movie is hidden, not deleted
  assert.equal(result.movie.canonical_slug, OLD_SLUG);
  assert.deepEqual(result.hiddenSlugs, [summaryMovie.canonical_slug]);
  const hidden = (await pool.query('SELECT catalog_state FROM movies WHERE id=$1', [summaryMovie.id])).rows[0];
  assert.equal(hidden.catalog_state, 'unavailable');
});

dbTest('nguonc slug rename without a summary fallback in between is a plain update (control)', async () => {
  await upsertCanonical(normalizeNguonc(detail(OLD_SLUG, 'Sát Thủ Đại Chiến')));
  await upsertCanonical(normalizeNguonc(detail(NEW_SLUG, 'Sát Thủ Giả Vờ')));
  assert.deepEqual(await sources(), [
    { provider_movie_id: REAL_ID, provider_slug: NEW_SLUG }
  ]);
});

dbTest('nguonc: list item (summary fallback) never carries a real provider id', async () => {
  const { normalizeNguonc } = await import('../src/normalize.js');
  const summary = normalizeNguonc({ movie: listItem(NEW_SLUG, 'Sát Thủ Giả Vờ') });
  assert.equal(summary.providerMovieId, NEW_SLUG);
  assert.equal(summary.streams.length, 0);
});

// Production case 2026-12-01 (uoc-nguyen-10-nam / 10-nam-cuoi): NguonC listed one film under two slugs
// with two ids, retired one slug and gave its id to the slug that stayed.
const KEPT_ID = 'bhrename0000000000000000000000aa';
const KEPT_SLUG = 'bhrename-uoc-nguyen-10-nam';
const GONE_ID = 'bhrename0000000000000000000000bb';
const GONE_SLUG = 'bhrename-10-nam-cuoi';
const reissued = () => detail(KEPT_SLUG, 'Sát Thủ Giả Vờ', { id: GONE_ID });
const states = async () => (await pool.query(
  "SELECT provider_movie_id, provider_slug, availability FROM movie_provider_sources WHERE provider='nguonc' ORDER BY provider_slug"
)).rows;

/** Both slugs, ingested in turn; `retired`: the second one has since been marked unavailable. */
async function twoSlugs({ retired, gone = {} }) {
  const { markSourceUnavailable } = await import('../src/repository.js');
  const kept = (await upsertCanonical(normalizeNguonc(detail(KEPT_SLUG, 'Sát Thủ Giả Vờ', { id: KEPT_ID })))).movie;
  const other = (await upsertCanonical(normalizeNguonc(detail(GONE_SLUG, 'Sát Thủ Giả Vờ', { id: GONE_ID, ...gone })))).movie;
  if (retired) {
    const { rows: [row] } = await pool.query('SELECT id FROM movie_provider_sources WHERE provider_movie_id=$1', [GONE_ID]);
    await markSourceUnavailable(row.id);
  }
  return { kept, other };
}

dbTest('nguonc: an id moved from a retired slug of the same film is released to the slug that stayed', async () => {
  const { findMovieRow, movieSources } = await import('../src/repository.js');
  const { kept, other } = await twoSlugs({ retired: true });
  assert.equal(other.id, kept.id, 'precondition: both slugs sit on one movie');

  const { movie } = await upsertCanonical(normalizeNguonc(reissued()));

  assert.equal(movie.id, kept.id);
  assert.deepEqual(await states(), [
    { provider_movie_id: GONE_SLUG, provider_slug: GONE_SLUG, availability: false },
    { provider_movie_id: GONE_ID, provider_slug: KEPT_SLUG, availability: true }
  ]);
  assert.deepEqual((await movieSources(kept.id)).map((s) => s.provider_slug), [KEPT_SLUG]);
  assert.equal((await findMovieRow(GONE_SLUG))?.id, kept.id, 'a link to the retired slug still opens the film');
  // The next refresh of the same record is an ordinary update.
  assert.equal((await upsertCanonical(normalizeNguonc(reissued()))).changed, false);
});

for (const [name, setup] of [
  ['a source that is still available', { retired: false }],
  ['a retired source of another film', { retired: true, gone: { name: 'Người Khác', original_name: 'Somebody Else', year: 1999 } }]
]) {
  dbTest('nguonc: an id held by ' + name + ' is not taken from it', async () => {
    const { kept, other } = await twoSlugs(setup);
    assert.equal(other.id === kept.id, !setup.gone, 'precondition');
    const before = await states();
    await assert.rejects(upsertCanonical(normalizeNguonc(reissued())), { code: '23505' });
    assert.deepEqual(await states(), before);
  });
}
