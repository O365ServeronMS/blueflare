import assert from 'node:assert/strict';
import test from 'node:test';
import { CARD_COLUMNS } from '../src/repository.js';
import { card } from '../src/viewmodels.js';

// Card reads (list, rating, search, home rails, person, /api/cards) select CARD_COLUMNS instead of
// `*`. A column card() reads but the list lacks would silently become undefined in every card, so
// record every property card() touches, on rows that take each fallback branch.

/** The row properties card() reads. */
function readsOf(row) {
  const read = new Set();
  const proxy = new Proxy(row, {
    get(target, property) {
      if (typeof property === 'string') read.add(property);
      return target[property];
    }
  });
  card(proxy);
  return read;
}

const full = {
  id: 'id-1', title: 'Tên (Phần 1)', original_title: 'Name', canonical_slug: 'ten', display_type: 'series',
  media_type: 'tv', year: 2024, tmdb_thumb_asset_id: 'a1', thumb_asset_id: 'a2', poster_asset_id: 'a3',
  tmdb_poster_asset_id: 'a4', quality: 'HD', language: 'Vietsub', status: 'ongoing', episode_current: 'Tập 3',
  duration: '45 phút', genres: [{ slug: 'g' }], countries: [{ slug: 'c' }], tmdb_id: 1, tmdb_media_type: 'tv',
  tmdb_season_number: 2, imdb_id: 'tt1', ratings: { tmdb: 7, tmdb_count: 10, tmdb_src: 'tv:1', imdb: 8, imdb_count: 20 },
  mdblist_tomatoes: 90, mdblist_audience: 80, catalog_sort_at: '2026-01-01', provider_updated_at: '2026-01-02',
  updated_at: '2026-01-03', rating_source: 'imdb', rating_value: '8.0',
  // Not card columns: card() must not need them.
  overview: 'x', actors: ['a'], tmdb_match_evidence: {}
};
// Every column empty, so each `a || b` and `a ?? b` fallback is read too.
const empty = Object.fromEntries(Object.keys(full).map((key) => [key, null]));

const extras = new Set(['rating_source', 'rating_value']);

test('card() reads only CARD_COLUMNS (plus the rating-sort extras)', () => {
  const read = new Set([...readsOf(full), ...readsOf(empty)]);
  const missing = [...read].filter((key) => !CARD_COLUMNS.includes(key) && !extras.has(key));
  assert.deepEqual(missing, [], 'card() reads columns that card queries do not select');
});

test('CARD_COLUMNS holds no column card() never reads', () => {
  const read = new Set([...readsOf(full), ...readsOf(empty)]);
  assert.deepEqual(CARD_COLUMNS.filter((column) => !read.has(column)), []);
  assert.equal(new Set(CARD_COLUMNS).size, CARD_COLUMNS.length, 'no duplicates');
});
