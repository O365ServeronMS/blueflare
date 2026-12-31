export function normalizeTitle(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (letter) => letter === 'đ' ? 'd' : 'D')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugify(value) {
  return normalizeTitle(value).replace(/\s+/g, '-') || 'movie';
}

export function mediaFamily(value) {
  const type = String(value || '').toLowerCase();
  if (['single', 'movie', 'phim-le'].includes(type)) return 'movie';
  return 'tv';
}

function tokens(value) {
  return new Set(normalizeTitle(value).split(' ').filter(Boolean));
}

export function titleSimilarity(left, right) {
  const a = tokens(left);
  const b = tokens(right);
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  return (2 * intersection) / (a.size + b.size);
}

export function isControlledFuzzyMatch(candidate, incoming, threshold = 0.96) {
  if (!candidate || !incoming) return false;
  if (candidate.year !== incoming.year) return false;
  if (mediaFamily(candidate.media_type) !== mediaFamily(incoming.mediaType)) return false;

  const originalScore = titleSimilarity(
    candidate.original_title,
    incoming.originalTitle
  );
  const titleScore = titleSimilarity(candidate.title, incoming.title);
  return Math.max(originalScore, titleScore) >= threshold;
}

// Trả về id nguồn nên dùng khi slug đã tồn tại dưới một provider_movie_id khác.
// Bản tóm tắt (fallback khi detail lỗi) không có id thật nên providerMovieId
// bị suy ra từ slug; giữ id cũ để không đụng UNIQUE (provider, provider_slug).
// Id thật khác id cũ nghĩa là provider cấp lại id cho cùng slug: đổi khóa hàng cũ.
export function reconcileSourceIdentity(incoming, existing) {
  if (!existing || existing.provider_movie_id === incoming.providerMovieId) {
    return { providerMovieId: incoming.providerMovieId, rekeyFrom: null };
  }
  if (incoming.providerMovieId === incoming.providerSlug) {
    return { providerMovieId: existing.provider_movie_id, rekeyFrom: null };
  }
  return { providerMovieId: incoming.providerMovieId, rekeyFrom: existing.provider_movie_id };
}

/**
 * True when a provider wrote another film over a record it keeps the id and slug of: the record's year moved more
 * than one from the one stored, away from its page's too, and its TMDB id is not the page's. KKPhim turned The Intern
 * (2015) into the 2026 remake that way. A year corrected on the same film keeps the id, or lands on the page's year.
 * 62,876 records of 2026-09-03 against 2026-12-31: 8 moved their year, these conditions hold for the 3 other films.
 * A tv id without a season is not checked with TMDB before the upsert, so it proves nothing here.
 */
export function recordReplaced(row, storedYear, incoming) {
  if (incoming?.tmdbMediaType === 'tv' && !(Number(incoming.tmdbSeasonNumber) >= 1)) return false;
  const now = Number(incoming?.year);
  const far = (year) => Boolean(Number(year) && now) && Math.abs(Number(year) - now) > 1;
  return Boolean(row?.tmdb_id && incoming?.tmdbId) && Number(row.tmdb_id) !== Number(incoming.tmdbId) && far(storedYear) && far(row.year);
}

function titleTokens(title) {
  return new Set(normalizeTitle(title)
    .replace(/\b(?:phan|season|part|ss|tap) \d+\b/g, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .split(' ').filter(Boolean));
}

// Two titles that may name one work: one contains the other, or most words are shared.
function titlesRelated(left, right) {
  const shared = [...left].filter((token) => right.has(token)).length;
  return shared === Math.min(left.size, right.size) || (2 * shared) / (left.size + right.size) >= 0.6;
}

/**
 * True when a row and an incoming record are plainly different films although a provider gave them one
 * TMDB/IMDb id: no title of one is related to a title of the other AND their years are more than one
 * apart. Either alone is not enough: translations differ, and one provider's year is often wrong.
 * Missing data never refuses (no year, or a title that is only a number such as "1944").
 */
export function differentWork(row, incoming) {
  const [yearA, yearB] = [Number(row?.year), Number(incoming?.year)];
  if (!yearA || !yearB || Math.abs(yearA - yearB) <= 1) return false;
  const mine = [row.title, row.original_title].filter(Boolean).map(titleTokens);
  const theirs = [incoming.title, incoming.originalTitle].filter(Boolean).map(titleTokens);
  if (!mine.length || !theirs.length || [...mine, ...theirs].some((tokens) => !tokens.size)) return false;
  return !mine.some((left) => theirs.some((right) => titlesRelated(left, right)));
}

const SEASON_WORD = /(?:^| )(?:season|phan) (\d{1,2})(?: |$)/u;
const SEASON_SLUG = /(?:^|-)phan-(\d{1,2})(?:-(?:19|20)\d{2})?$/u;

export function seasonInText(value) {
  const match = SEASON_WORD.exec(normalizeTitle(value));
  return match ? Number(match[1]) : null;
}

export function seasonInSlug(value) {
  const match = SEASON_SLUG.exec(String(value || ''));
  return match ? Number(match[1]) : null;
}

// The season a provider record describes: KKPhim's TMDB season first, then a
// "(Phần N)" / "Season N" marker in either title, then a "-phan-N" slug.
export function incomingSeason(incoming) {
  if (incoming.tmdbMediaType === 'tv' && Number.isInteger(Number(incoming.tmdbSeasonNumber)) &&
    incoming.tmdbSeasonNumber !== null && incoming.tmdbSeasonNumber !== '') return Number(incoming.tmdbSeasonNumber);
  return seasonInText(incoming.title) ?? seasonInText(incoming.originalTitle) ?? seasonInSlug(incoming.providerSlug);
}

// The season a canonical row stands for, read the same way.
export function rowSeason(row) {
  if (row.tmdb_season_number !== null && row.tmdb_season_number !== undefined) return Number(row.tmdb_season_number);
  return seasonInText(row.title) ?? seasonInText(row.original_title) ?? seasonInSlug(row.canonical_slug);
}

// A series IMDb id (and a fuzzy title) is shared by every season, so a candidate row
// is only the same work when neither its season nor its TMDB tuple contradicts the
// incoming record. `identity` is the incoming TMDB tuple, or null.
export function identityConflict(row, incoming, identity) {
  if (!row) return null;
  if (mediaFamily(row.media_type) === 'tv' || mediaFamily(incoming.mediaType) === 'tv') {
    const have = rowSeason(row);
    const want = incomingSeason(incoming);
    if (have !== null && want !== null && have !== want) return 'season-differs';
  }
  if (identity && row.tmdb_id !== null && row.tmdb_id !== undefined) {
    if (Number(row.tmdb_id) !== identity.id || (row.tmdb_media_type && row.tmdb_media_type !== identity.mediaType)) return 'tmdb-differs';
    if (identity.mediaType === 'tv' && row.tmdb_season_number !== null && row.tmdb_season_number !== undefined &&
      Number(row.tmdb_season_number) !== identity.season) return 'season-differs';
  }
  return null;
}
