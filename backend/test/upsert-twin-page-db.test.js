import assert from 'node:assert/strict';
import { openDb } from '../testkit/db.js';
import { providerRecord } from '../testkit/records.js';

// NguonC's ids reach the upsert only in apply mode with the fill tier, as production runs it; config reads these once.
process.env.PROVIDER_TMDB_MODE = 'apply';
process.env.PROVIDER_TMDB_TIERS = 'fill';
// Gate: TEST_DATABASE_URL (testkit/db.js): a database of its own, emptied before each dbTest.
const { dbTest } = await openDb('upsert-twin-page');

// Production state 2026-12-30: NguonC sends the show's id without a season, KKPhim sends the same title with a
// season TMDB dates years away. The season-less id was not used at all, and 12 such titles had two pages.
const ID = 91120166;
const record = (slug, over = {}) => providerRecord(slug, {
  title: 'Thất Vọng Tình Vàng', originalTitle: 'Golden Regret', year: 2020, mediaType: 'tv', episodeTotal: '30',
  tmdbId: ID, tmdbMediaType: 'tv', provider: 'nguonc', ...over
});

dbTest('a series without a season joins its page by the TMDB show id, whatever season that page has', async () => {
  const { upsertCanonical } = await import('../src/repository.js');
  const page = (await upsertCanonical(record('that-vong', { provider: 'kkphim', tmdbSeasonNumber: 3 }))).movie;
  assert.equal(page.tmdb_season_number, 3);
  const twin = await upsertCanonical(record('that-vong-tinh-vang', { episodeTotal: '32' }));
  assert.equal(twin.movie.id, page.id);
  assert.equal(twin.movie.tmdb_season_number, 3);
});

dbTest('a series without a season that differs in length, year, title season or show gets its own page', async () => {
  const { upsertCanonical } = await import('../src/repository.js');
  const page = (await upsertCanonical(record('that-vong', { provider: 'kkphim', tmdbSeasonNumber: 3 }))).movie;
  const lands = async (slug, over) => (await upsertCanonical(record(slug, over))).movie.id === page.id;
  assert.equal(await lands('mot', { episodeTotal: '16' }), false, 'half as long');
  assert.equal(await lands('hai', { year: 2022 }), false);
  assert.equal(await lands('ba-phan-2', { title: 'Thất Vọng Tình Vàng (Phần 2)' }), false);
  assert.equal(await lands('bon', { tmdbId: 5 }), false, 'another show');
  assert.equal(await lands('nam', { episodeTotal: null }), false, 'no length to compare');
});

dbTest('two seasons of one year with the same original title and length stay two pages', async () => {
  const { upsertCanonical, findTwinPage } = await import('../src/repository.js');
  const second = (await upsertCanonical(record('x-phan-2', { provider: 'kkphim', tmdbSeasonNumber: 2, title: 'Thất Vọng Tình Vàng (Phần 2)' }))).movie;
  const first = (await upsertCanonical(record('that-vong-tinh-vang'))).movie;
  assert.notEqual(first.id, second.id);
  assert.equal(await findTwinPage(first, ID), null);
  // The page lost its "(Phần 2)", its source did not.
  const { pool } = await import('../src/db.js');
  await pool.query("UPDATE movies SET title='Thất Vọng Tình Vàng', canonical_slug='that-vong-cu' WHERE id=$1", [second.id]);
  assert.equal(await findTwinPage(first, ID), null);
  assert.equal((await findTwinPage({ ...first, canonical_slug: 'that-vong-phan-2' }, ID))?.id, second.id);
});
