import assert from 'node:assert/strict';
import test from 'node:test';
import { listCacheKey, listSort, ratingListCacheKey, ratingListInvalidationKeys } from '../src/ratingSort.js';

test('listSort honours rating only on the three sortable types', () => {
  for (const type of ['phim-le', 'phim-bo', 'tv-shows']) {
    assert.equal(listSort(type, 'rating'), 'rating');
    assert.equal(listSort(type, ' RATING '), 'rating');
  }
  assert.equal(listSort('hoat-hinh', 'rating'), 'new');
  assert.equal(listSort('phim-moi-cap-nhat', 'rating'), 'new');
  assert.equal(listSort('nope', 'rating'), 'new');
  assert.equal(listSort('phim-le', null), 'new');
  assert.equal(listSort('phim-le', 'new'), 'new');
  assert.equal(listSort('phim-le', 'rating;drop'), 'new');
});

test('ratingListCacheKey uses its own prefix', () => {
  assert.equal(ratingListCacheKey('phim-le', 2), 'list-rating:phim-le:2');
  assert.ok(!ratingListCacheKey('phim-le', 2).startsWith('list:'));
});

test('ratingListInvalidationKeys covers sortable configured types in order', () => {
  assert.deepEqual(
    ratingListInvalidationKeys(['phim-moi-cap-nhat', 'phim-le', 'hoat-hinh', 'tv-shows'], 2),
    ['list-rating:phim-le:1', 'list-rating:phim-le:2', 'list-rating:tv-shows:1', 'list-rating:tv-shows:2']
  );
});

test('listCacheKey: default key unless the request resolves to the rating sort', () => {
  const key = (type, raw) => listCacheKey(type, 3, listSort(type, raw));
  assert.equal(key('phim-le', null), 'list:phim-le:3');
  assert.equal(key('phim-le', 'rating'), 'list-rating:phim-le:3');
  assert.equal(key('tv-shows', 'RATING'), 'list-rating:tv-shows:3');
  assert.equal(key('hoat-hinh', 'rating'), 'list:hoat-hinh:3');
  assert.equal(key('phim-moi-cap-nhat', 'rating'), 'list:phim-moi-cap-nhat:3');
  // A forged type stays on the default prefix and never reaches a list-rating key.
  assert.equal(key('phim-le:rating', 'rating'), 'list:phim-le:rating:3');
});
