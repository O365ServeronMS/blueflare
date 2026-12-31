import assert from 'node:assert/strict';
import { openDb } from '../testkit/db.js';
import { providerRecord } from '../testkit/records.js';

process.env.PROVIDER_TMDB_MODE = 'apply';
process.env.PROVIDER_TMDB_TIERS = 'fill';
// Gate: TEST_DATABASE_URL (testkit/db.js): a database of its own, emptied before each dbTest.
const { dbTest } = await openDb('provider-replaced-record');

// Production 2026-12-31: KKPhim turned its record of The Intern (2015) into the 2026 Korean remake, same id, same slug.
const SLUG = 'bo-gia-hoc-viec';
const film = (year, tmdbId, over = {}) => providerRecord(SLUG, {
  title: 'Bố Già Học Việc', originalTitle: 'The Intern', year, tmdbId, tmdbMediaType: 'movie', metadata: { year }, ...over
});
const OLD = film(2015, 257211);
const REMAKE = film(2026, 607833);

async function setup() {
  const { upsertCanonical } = await import('../src/repository.js');
  const { pool } = await import('../src/db.js');
  const pageOf = async (provider, slug) => (await pool.query(
    'SELECT m.id, m.catalog_state FROM movie_provider_sources s JOIN movies m ON m.id=s.movie_id WHERE s.provider=$1 AND s.provider_slug=$2', [provider, slug]
  )).rows[0];
  const state = async (id) => (await pool.query('SELECT catalog_state, tmdb_id, year FROM movies WHERE id=$1', [id])).rows[0];
  return { upsertCanonical, pageOf, state };
}

dbTest('a record rewritten into the remake moves to the remake\'s page; the old page keeps its other source', async () => {
  const { upsertCanonical, pageOf, state } = await setup();
  const old = (await upsertCanonical(OLD)).movie;
  assert.equal((await upsertCanonical({ ...OLD, provider: 'nguonc', providerMovieId: 'nc', priority: 10 })).movie.id, old.id);
  const remake = (await upsertCanonical({ ...REMAKE, provider: 'nguonc', providerMovieId: 'nc26', providerSlug: SLUG + '-2026', priority: 10 })).movie;
  const before = await state(old.id);
  const moved = await upsertCanonical(REMAKE);
  assert.equal(moved.movie.id, remake.id);
  assert.deepEqual([moved.changed, moved.hiddenSlugs], [true, [old.canonical_slug]], 'both pages are invalidated');
  assert.equal((await pageOf('nguonc', SLUG)).id, old.id);
  assert.deepEqual(await state(old.id), before);
  assert.deepEqual((await upsertCanonical(REMAKE)).hiddenSlugs, [], 'settled after one move');
});

dbTest('without a page for the new film it gets one, and a page left with no source is hidden, not deleted', async () => {
  const { upsertCanonical, state } = await setup();
  const old = (await upsertCanonical(OLD)).movie;
  const moved = await upsertCanonical({ ...REMAKE, providerSlug: SLUG + '-2026' }); // same provider id, slug renamed too
  assert.notEqual(moved.movie.id, old.id);
  assert.equal(Number((await state(moved.movie.id)).tmdb_id), 607833);
  assert.equal((await state(old.id)).catalog_state, 'unavailable');
});

dbTest('a corrected year or a changed id alone keeps the record on its page', async () => {
  const { upsertCanonical } = await setup();
  const old = (await upsertCanonical(OLD)).movie;
  for (const [year, id] of [[2019, 257211], [2015, 607833], [2016, 607833], [2026, null]]) {
    await upsertCanonical(OLD);
    assert.equal((await upsertCanonical(film(year, id))).movie.id, old.id, year + ' ' + id);
  }
});
