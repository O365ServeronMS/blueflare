export const RATING_SORT = 'rating';
export const RATING_SORT_TYPES = Object.freeze(['phim-le', 'phim-bo', 'tv-shows']);
// Priors measured on the live catalog 2026-12-13 (IMDb mean 6.82, median votes 3,954;
// TMDB mean 6.70, median votes 74). Weighted = (v*R + m*C) / (v + m).
export const IMDB_PRIOR_VOTES = 5000;
export const IMDB_PRIOR_MEAN = 6.8;
export const TMDB_PRIOR_VOTES = 200;
export const TMDB_PRIOR_MEAN = 6.7;

/** 'rating' when the request asks for it on a sortable type, otherwise 'new'. */
export function listSort(type, raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return value === RATING_SORT && RATING_SORT_TYPES.includes(type) ? RATING_SORT : 'new';
}

/** Valkey key of one sorted list page. */
export function ratingListCacheKey(type, page) {
  return 'list-rating:' + type + ':' + page;
}

/** Valkey key of one /api/list page: the sorted key for sort 'rating', else the default key. */
export function listCacheKey(type, page, sort) {
  return sort === RATING_SORT ? ratingListCacheKey(type, page) : 'list:' + type + ':' + page;
}

export function ratingListInvalidationKeys(listTypes, depth) {
  const keys = [];
  for (const type of RATING_SORT_TYPES) {
    if (!listTypes.includes(type)) continue;
    for (let page = 1; page <= depth; page += 1) keys.push(ratingListCacheKey(type, page));
  }
  return keys;
}

// A CASE, not `jsonb_typeof(..) AND ..::numeric`: PostgreSQL does not promise AND evaluation order.
function safeNum(key) {
  return "(CASE WHEN jsonb_typeof(ratings->'" + key + "') = 'number' THEN (ratings->>'" + key + "')::numeric END)";
}

const I = safeNum('imdb');
const IC = safeNum('imdb_count');
const T = safeNum('tmdb');
const TC = safeNum('tmdb_count');

export const IMDB_OK = '(' + I + ' > 0 AND ' + IC + ' > 0)';
// SQL twin of hasStaleTmdbScore in ratings.js.
export const TMDB_FRESH = "(coalesce(ratings->>'tmdb_src', '') = '' OR ratings->>'tmdb_src' = tmdb_media_type || ':' || tmdb_id::text)";
export const TMDB_OK = '(' + T + ' > 0 AND ' + TC + ' > 0 AND ' + TMDB_FRESH + ')';
export const RATING_SOURCE_SQL = 'CASE WHEN ' + IMDB_OK + " THEN 'imdb' WHEN " + TMDB_OK + " THEN 'tmdb' END";
export const RATING_VALUE_SQL = 'CASE WHEN ' + IMDB_OK + ' THEN ' + I + ' WHEN ' + TMDB_OK + ' THEN ' + T + ' END';
export const RATING_SCORE_SQL =
  'CASE WHEN ' + IMDB_OK + ' THEN (' + IC + ' * ' + I + ' + ' + IMDB_PRIOR_VOTES + ' * ' + IMDB_PRIOR_MEAN + ') / (' + IC + ' + ' + IMDB_PRIOR_VOTES + ')' +
  ' WHEN ' + TMDB_OK + ' THEN (' + TC + ' * ' + T + ' + ' + TMDB_PRIOR_VOTES + ' * ' + TMDB_PRIOR_MEAN + ') / (' + TC + ' + ' + TMDB_PRIOR_VOTES + ') END';
export const RATING_GROUP_SQL =
  "CASE WHEN tmdb_media_type = 'tv' AND tmdb_id IS NOT NULL THEN 'tv:' || tmdb_id::text ELSE 'row:' || id::text END";
