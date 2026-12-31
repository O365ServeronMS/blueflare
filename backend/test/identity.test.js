import assert from 'node:assert/strict';
import test from 'node:test';
import {
  differentWork,
  normalizeTitle,
  slugify,
  mediaFamily,
  titleSimilarity,
  isControlledFuzzyMatch,
  reconcileSourceIdentity,
  recordReplaced
} from '../src/identity.js';

test('normalizeTitle strips Vietnamese diacritics', () => {
  assert.equal(normalizeTitle('Trọng Khí'), 'trong khi');
  assert.equal(normalizeTitle('Nhân Ngư'), 'nhan ngu');
  assert.equal(normalizeTitle('Người Hùng'), 'nguoi hung');
});

test('normalizeTitle handles đ/Đ substitution', () => {
  assert.equal(normalizeTitle('đường'), 'duong');
  assert.equal(normalizeTitle('Đại Chiến'), 'dai chien');
});

test('normalizeTitle collapses punctuation and whitespace', () => {
  assert.equal(normalizeTitle('  Trọng—Khí! '), 'trong khi');
  assert.equal(normalizeTitle('Hello---World...Test'), 'hello world test');
});

test('normalizeTitle returns empty for empty/null input', () => {
  assert.equal(normalizeTitle(''), '');
  assert.equal(normalizeTitle(null), '');
  assert.equal(normalizeTitle(undefined), '');
});

test('normalizeTitle handles CJK characters', () => {
  const result = normalizeTitle('重庆 Test');
  assert.ok(result.includes('test'));
  assert.ok(result.length > 4);
});

test('normalizeTitle handles mixed scripts', () => {
  assert.equal(normalizeTitle('Film 2026: Đại Chiến!'), 'film 2026 dai chien');
});

test('slugify produces stable slugs', () => {
  assert.equal(slugify('Trọng Khí'), 'trong-khi');
  assert.equal(slugify('Hello World'), 'hello-world');
});

test('slugify returns movie for empty input', () => {
  assert.equal(slugify(''), 'movie');
  assert.equal(slugify(null), 'movie');
});

test('slugify handles special characters', () => {
  assert.equal(slugify('Test!@#$%Film'), 'test-film');
});

test('mediaFamily recognizes movie types', () => {
  assert.equal(mediaFamily('single'), 'movie');
  assert.equal(mediaFamily('movie'), 'movie');
  assert.equal(mediaFamily('phim-le'), 'movie');
});

test('mediaFamily defaults to tv', () => {
  assert.equal(mediaFamily('series'), 'tv');
  assert.equal(mediaFamily('hoathinh'), 'tv');
  assert.equal(mediaFamily('tvshows'), 'tv');
  assert.equal(mediaFamily(''), 'tv');
  assert.equal(mediaFamily(null), 'tv');
});

test('titleSimilarity returns 1.0 for identical titles', () => {
  assert.equal(titleSimilarity('Hello World', 'Hello World'), 1.0);
});

test('titleSimilarity returns 0 for empty input', () => {
  assert.equal(titleSimilarity('', 'Hello'), 0);
  assert.equal(titleSimilarity('Hello', ''), 0);
  assert.equal(titleSimilarity('', ''), 0);
});

test('titleSimilarity computes correct Dice coefficient', () => {
  const score = titleSimilarity('aaa bbb ccc', 'bbb ccc ddd');
  assert.ok(score > 0.6);
  assert.ok(score < 0.8);
});

test('titleSimilarity is case and diacritic insensitive', () => {
  assert.equal(titleSimilarity('Trọng Khí', 'Trong Khi'), 1.0);
});

test('isControlledFuzzyMatch rejects different years', () => {
  assert.equal(isControlledFuzzyMatch(
    { title: 'Test Movie', original_title: 'Test', year: 2025, media_type: 'movie' },
    { title: 'Test Movie', originalTitle: 'Test', year: 2026, mediaType: 'movie' }
  ), false);
});

test('isControlledFuzzyMatch rejects different media families', () => {
  assert.equal(isControlledFuzzyMatch(
    { title: 'Test', original_title: 'Test', year: 2025, media_type: 'movie' },
    { title: 'Test', originalTitle: 'Test', year: 2025, mediaType: 'series' }
  ), false);
});

test('isControlledFuzzyMatch accepts matching titles with diacritics', () => {
  assert.equal(isControlledFuzzyMatch(
    { title: 'Nhân Ngư', original_title: 'Ren Yu', year: 2026, media_type: 'tv' },
    { title: 'Nhan Ngu', originalTitle: 'Ren Yu', year: 2026, mediaType: 'tv' }
  ), true);
});

test('isControlledFuzzyMatch rejects dissimilar titles', () => {
  assert.equal(isControlledFuzzyMatch(
    { title: 'Completely Different', original_title: 'Film A', year: 2025, media_type: 'movie' },
    { title: 'Another Movie', originalTitle: 'Film B', year: 2025, mediaType: 'movie' }
  ), false);
});

test('isControlledFuzzyMatch returns false for null inputs', () => {
  assert.equal(isControlledFuzzyMatch(null, { title: 'T', originalTitle: 'T', year: 2025, mediaType: 'movie' }), false);
  assert.equal(isControlledFuzzyMatch({ title: 'T', original_title: 'T', year: 2025, media_type: 'movie' }, null), false);
});

test('isControlledFuzzyMatch respects custom threshold', () => {
  const score = titleSimilarity('Film ABC', 'Film ABD');
  const candidate = { title: 'Film ABC', original_title: 'Film ABC', year: 2025, media_type: 'movie' };
  const incoming = { title: 'Film ABD', originalTitle: 'Film ABD', year: 2025, mediaType: 'movie' };
  assert.equal(isControlledFuzzyMatch(candidate, incoming, score - 0.01), true);
  assert.equal(isControlledFuzzyMatch(candidate, incoming, score + 0.01), false);
});

test('reconcileSourceIdentity: fallback id (=slug) reuses the stored provider id', () => {
  const incoming = { providerMovieId: 'can-nha-ma-quai', providerSlug: 'can-nha-ma-quai' };
  const result = reconcileSourceIdentity(incoming, { provider_movie_id: '4ac9ae07' });
  assert.deepEqual(result, { providerMovieId: '4ac9ae07', rekeyFrom: null });
});

test('reconcileSourceIdentity: a different real id for the same slug rekeys the row', () => {
  const incoming = { providerMovieId: 'new-id', providerSlug: 'can-nha-ma-quai' };
  const result = reconcileSourceIdentity(incoming, { provider_movie_id: 'old-id' });
  assert.deepEqual(result, { providerMovieId: 'new-id', rekeyFrom: 'old-id' });
});

test('reconcileSourceIdentity: unchanged when the slug is new or the id matches', () => {
  const incoming = { providerMovieId: 'abc', providerSlug: 'x' };
  assert.deepEqual(reconcileSourceIdentity(incoming, undefined), { providerMovieId: 'abc', rekeyFrom: null });
  assert.deepEqual(reconcileSourceIdentity(incoming, { provider_movie_id: 'abc' }), { providerMovieId: 'abc', rekeyFrom: null });
});

// Real pairs, 2026-12-23: [row title, row original, row year, record title, record original, record year].
const same = (a, b, y1, c, d, y2) => !differentWork({ title: a, original_title: b, year: y1 }, { title: c, originalTitle: d, year: y2 });
test('differentWork: unrelated titles more than a year apart are two films', () => {
  assert.equal(same('Cuộc Đào Tẩu Trên Không', 'Flight Risk', 2025, 'Cánh Đồng Hoang', 'The Wild Field', 1979), false);
  assert.equal(same('Đấm Phát Chết Luôn (Phần 3)', 'One Punch Man (Season 3)', 2025, 'Xa Và Gần', 'Far And Near', 1983), false);
  assert.equal(same('Biệt Đội Lính Cứu Hỏa (Phần 3)', 'Fire Force (Season 3)', 2025, 'Nhân Gian Huyền Ảo', 'A Traditional Story Of Taiwan', 1999), false);
  // A shared season marker or year is not a shared title.
  assert.equal(same('Án Mạng (Phần 2)', 'Homicide (Season 2)', 2024, 'Shin (Phần 2)', 'Shinchan (Season 2)', 2019), false);
});

test('differentWork: a translation, a wrong year, another season or missing data never splits a film', () => {
  assert.equal(same('Kẻ Đánh Cắp Báu Vật', 'Stealer: The Treasure Keeper', 2023, 'Stealer', 'Stealer The Treasure Keeper', 2019), true, 'one title is enough');
  assert.equal(same('Suy Luận Hư Cấu', 'In Spectre', 2020, 'Kyokou Suiri', 'Kyokou Suiri', 2021), true, 'years within one');
  assert.equal(same('Nhà Ngoại Giao (Phần 1)', 'The Diplomat (Season 1)', 2023, 'Nhà Ngoại Giao (Phần 4)', 'The Diplomat (Season 4)', 2026), true, 'seasons');
  assert.equal(same('1944', '1944', 2015, 'Trận Chiến', 'Battle', 2001), true, 'a title that is only a number proves nothing');
  assert.equal(same('Cánh Đồng Hoang', null, null, 'Flight Risk', 'Flight Risk', 2025), true, 'no year');
  assert.equal(differentWork(null, { title: 'x', year: 2000 }), false);
});

test('recordReplaced: another film written over a record, not a corrected year or id', () => {
  const now = (year, tmdbId, over = {}) => ({ year, tmdbId, tmdbMediaType: 'movie', ...over });
  // Production, 2026-12-31: The Intern, The Punisher, Snowstorm.
  assert.equal(recordReplaced({ year: 2015, tmdb_id: 257211 }, '2015', now(2026, 607833)), true);
  assert.equal(recordReplaced({ year: 2004, tmdb_id: '7220' }, '2004', now(2026, 1439930)), true);
  assert.equal(recordReplaced({ year: 2024, tmdb_id: 1228992 }, '2024', now(2026, 1244809)), true);
  assert.equal(recordReplaced({ year: 2004, tmdb_id: 2290 }, '2004', now(2008, 2290)), false, 'year corrected, same show');
  assert.equal(recordReplaced({ year: 2026, tmdb_id: 1 }, '2015', now(2026, 2)), false, 'corrected to the page\'s year');
  assert.equal(recordReplaced({ year: 2015, tmdb_id: 1 }, '2026', now(2026, 2)), false, 'always was that far off');
  assert.equal(recordReplaced({ year: 2015, tmdb_id: 1 }, null, now(2026, 2)), false, 'no stored year');
  assert.equal(recordReplaced({ year: 2015, tmdb_id: null }, '2015', now(2026, 2)), false);
  assert.equal(recordReplaced(null, null, now(2026, 2)), false);
  const tv = { tmdbMediaType: 'tv' };
  assert.equal(recordReplaced({ year: 2015, tmdb_id: 1 }, '2015', now(2026, 2, tv)), false, 'no season: the id was not checked');
  assert.equal(recordReplaced({ year: 2015, tmdb_id: 1 }, '2015', now(2026, 2, { ...tv, tmdbSeasonNumber: 1 })), true);
});
