import { createHash } from 'node:crypto';
import { pool } from './db.js';
import { planImageHeal } from './imageHeal.js';
import { deadImageHosts } from './imageHostRegistry.js';
import { config } from './config.js';
import { mergeRatings } from './ratings.js';
import {
  LIST_ORDER_SQL,
  LIST_TYPE_FILTERS,
  RATING_ORDER_SQL,
  RATING_SORT_TYPES,
  RATING_SOURCE_SQL,
  RATING_VALUE_SQL,
  ratingPickedSql
} from './ratingSort.js';
import {
  listSnapshotName,
  ratingSnapshotName,
  readSnapshotPage,
  searchSnapshotPage
} from './listSnapshot.js';
import {
  normalizeAllowedImageSourceUrl,
  sanitizeMovieImageSources
} from './imageSourcePolicy.js';
import {
  differentWork,
  identityConflict,
  isControlledFuzzyMatch,
  normalizeTitle,
  reconcileSourceIdentity,
  recordReplaced,
  slugify
} from './identity.js';
import { mergeRecommendationIds, recommendationSource, combineRecommendationRows, RECOMMENDATION_LIMIT } from './recommendations.js';
import { personSlug } from './people.js';
import { episodeTotalsCompatible, nguoncSeason, slugsAgree } from './duplicateMerge.js';
import { typeConflict, upsertIdentityView } from './providerIdentity.js';
import { declaredSeasons } from './tmdbSeasonInfer.js';
import { SCORE_MARKS, SUMMARY_MIN_SOURCE_CHARS } from './reviewSummary.js';
import { DESCRIPTION_MIN_CHARS } from './tmdbDescriptions.js';

async function ensureImageAsset(client, sourceUrl) {
  const normalized = normalizeAllowedImageSourceUrl(sourceUrl);
  if (!normalized) return null;
  const result = await client.query(
    'INSERT INTO image_assets (source_url) VALUES ($1) ' +
    'ON CONFLICT (source_url) DO UPDATE SET updated_at=now() RETURNING id',
    [normalized]
  );
  return result.rows[0].id;
}

function present(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function choose(current, incoming, preferIncoming) {
  if (preferIncoming && present(incoming)) return incoming;
  if (present(current)) return current;
  return incoming ?? null;
}

function latest(left, right) {
  const a = left ? Date.parse(left) : 0;
  const b = right ? Date.parse(right) : 0;
  return a >= b ? left : right;
}
// The incoming record's full TMDB tuple, or null. NguonC ids only reach here once
// upsertIdentityView lets them through (PROVIDER_TMDB_MODE=apply with the fill tier).
function tmdbIdentity(incoming) {
  const id = Number(incoming.tmdbId);
  const mediaType = incoming.tmdbMediaType;
  const season = Number(incoming.tmdbSeasonNumber);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  if (mediaType === 'movie') return { id, mediaType, season: null };
  if (mediaType === 'tv' && Number.isInteger(season) && season >= 1) {
    return { id, mediaType, season };
  }
  return null;
}

// Writes a movie's TMDB identity and, when it changed, resets everything the image
// pipeline derived from the previous one so it re-verifies. `source` (optional) is the
// provenance column from migration 028; callers on the provider path leave it unset.
export async function writeTmdbIdentity(client, movieId, identity, source = null) {
  const changed = 'tmdb_id IS DISTINCT FROM $2 OR tmdb_media_type IS DISTINCT FROM $3 OR tmdb_season_number IS DISTINCT FROM $4';
  const result = await client.query(
    'UPDATE movies SET tmdb_id=$2, tmdb_media_type=$3, tmdb_season_number=$4, ' +
    (source ? 'tmdb_id_source=$5, ' : '') +
    `tmdb_identity_status=CASE WHEN ${changed} THEN 'pending' ELSE tmdb_identity_status END, ` +
    `tmdb_identity_verified_at=CASE WHEN ${changed} THEN NULL ELSE tmdb_identity_verified_at END, ` +
    `tmdb_thumb_asset_id=CASE WHEN ${changed} THEN NULL ELSE tmdb_thumb_asset_id END, ` +
    `tmdb_poster_asset_id=CASE WHEN ${changed} THEN NULL ELSE tmdb_poster_asset_id END, ` +
    // The stored reviews are the previous title's: fetch the new one's in the next cycle, not in a month.
    'reviews_next_retry_at=CASE WHEN tmdb_id IS DISTINCT FROM $2 OR tmdb_media_type IS DISTINCT FROM $3 THEN NULL ELSE reviews_next_retry_at END, ' +
    // A self-fetched TMDB score belongs to its id: a new id/type drops it (a season-only change keeps it).
    "ratings=CASE WHEN ratings ? 'tmdb_src' AND (tmdb_id IS DISTINCT FROM $2 OR tmdb_media_type IS DISTINCT FROM $3) " +
    "THEN ratings - 'tmdb' - 'tmdb_count' - 'tmdb_src' ELSE ratings END " +
    'WHERE id=$1 RETURNING *',
    [movieId, identity.id, identity.mediaType, identity.season, ...(source ? [source] : [])]
  );
  return result.rows[0];
}

// The sync upsert only fills: an empty row, or the empty season of the same tv id, and only
// when no other row holds the tuple and the type fits the row. Everything else (another id,
// another season, a tuple held elsewhere, a pinned row) is providerIdentitySync's to decide,
// with its rules, tiers, merge guard and log.
async function fillTmdbIdentity(client, movie, incoming) {
  const identity = tmdbIdentity(incoming);
  if (!identity || movie.tmdb_identity_pinned === true) return null;
  const empty = movie.tmdb_id === null || movie.tmdb_id === undefined;
  const seasonFill = !empty && identity.mediaType === 'tv' && Number(movie.tmdb_id) === identity.id &&
    movie.tmdb_media_type === 'tv' && (movie.tmdb_season_number === null || movie.tmdb_season_number === undefined);
  if (!empty && !seasonFill) return null;
  if (empty && typeConflict(movie, identity.mediaType)) return null;
  const taken = await client.query(
    'SELECT 1 FROM movies WHERE id<>$1 AND tmdb_id=$2 AND tmdb_media_type=$3 AND ' +
    "(tmdb_media_type='movie' OR tmdb_season_number IS NOT DISTINCT FROM $4) LIMIT 1",
    [movie.id, identity.id, identity.mediaType, identity.season]
  );
  if (taken.rowCount) return null;
  return writeTmdbIdentity(client, movie.id, identity, 'provider');
}


// NguonC often lists a title one year early: where the providers' years differed that way, the verified
// TMDB match agreed with KKPhim 1,143 times and with NguonC 105 (2026-12-23). So a NguonC year one
// before the row's year never replaces it; any other NguonC year still does.
function mergedYear(current, incoming, preferIncoming) {
  const early = incoming.provider === 'nguonc' && present(current.year) && present(incoming.year) &&
    Number(incoming.year) === Number(current.year) - 1;
  return early ? current.year : choose(current.year, incoming.year, preferIncoming);
}

export function mergedMovie(current, incoming) {
  const preferIncoming = incoming.provider === 'nguonc' ||
    current.primary_provider !== 'nguonc';
  return {
    title: choose(current.title, incoming.title, preferIncoming),
    originalTitle: choose(current.original_title, incoming.originalTitle, preferIncoming),
    normalizedTitle: choose(
      current.normalized_title,
      incoming.normalizedTitle,
      preferIncoming
    ),
    normalizedOriginalTitle: choose(
      current.normalized_original_title,
      incoming.normalizedOriginalTitle,
      preferIncoming
    ),
    mediaType: choose(current.media_type, incoming.mediaType, preferIncoming),
    displayType: choose(current.display_type, incoming.displayType, preferIncoming),
    year: mergedYear(current, incoming, preferIncoming),
    // The TMDB tuple is written only by fillTmdbIdentity / tmdbIdentity.js, never column by column.
    tmdbId: current.tmdb_id ?? null,
    imdbId: choose(current.imdb_id, incoming.imdbId, false),
    overview: choose(current.overview, incoming.overview, preferIncoming),
    thumbSourceUrl: choose(
      current.thumb_source_url,
      incoming.thumbSourceUrl,
      preferIncoming
    ),
    posterSourceUrl: choose(
      current.poster_source_url,
      incoming.posterSourceUrl,
      preferIncoming
    ),
    quality: choose(current.quality, incoming.quality, preferIncoming),
    language: choose(current.language, incoming.language, preferIncoming),
    status: choose(current.status, incoming.status, preferIncoming),
    episodeCurrent: choose(
      current.episode_current,
      incoming.episodeCurrent,
      preferIncoming
    ),
    episodeTotal: choose(
      current.episode_total,
      incoming.episodeTotal,
      preferIncoming
    ),
    duration: choose(current.duration, incoming.duration, preferIncoming),
    actors: choose(current.actors, incoming.actors, preferIncoming) || [],
    directors: choose(current.directors, incoming.directors, preferIncoming) || [],
    genres: choose(current.genres, incoming.genres, preferIncoming) || [],
    countries: choose(current.countries, incoming.countries, preferIncoming) || [],
    ratings: mergeRatings(current.ratings, incoming.ratings, {
      tmdbType: current.tmdb_media_type,
      tmdbId: choose(current.tmdb_id, incoming.tmdbId, false)
    }),
    primaryProvider: incoming.provider === 'nguonc'
      ? 'nguonc'
      : current.primary_provider,
    providerUpdatedAt: latest(
      current.provider_updated_at,
      incoming.providerUpdatedAt
    )
  };
}

async function uniqueSlug(client, preferred, year) {
  const base = slugify(preferred);
  const candidates = [base];
  if (year) candidates.push(base + '-' + year);
  for (let index = 2; index < 100; index += 1) {
    candidates.push(base + '-' + index);
  }
  for (const candidate of candidates) {
    const result = await client.query(
      'SELECT 1 FROM movies WHERE canonical_slug = $1',
      [candidate]
    );
    if (!result.rowCount) return candidate;
  }
  return base + '-' + Date.now();
}

async function findStrongIdentity(client, incoming) {
  const tmdb = tmdbIdentity(incoming);
  if (tmdb) {
    const result = await client.query(
      'SELECT * FROM movies WHERE tmdb_id=$1 AND tmdb_media_type=$2 AND tmdb_season_number IS NOT DISTINCT FROM $3 LIMIT 1',
      [tmdb.id, tmdb.mediaType, tmdb.season]
    );
    if (result.rowCount) return result.rows[0];
    return null;
  }
  // A tv id without a season still names the show: look among its pages before the imdb id picks any season.
  if (incoming.tmdbId && incoming.tmdbMediaType === 'tv') {
    const twin = await findTwinPage({
      year: incoming.year, episode_total: incoming.episodeTotal,
      title: incoming.title, original_title: incoming.originalTitle, canonical_slug: incoming.providerSlug,
      normalized_title: incoming.normalizedTitle, normalized_original_title: incoming.normalizedOriginalTitle
    }, Number(incoming.tmdbId), { db: client });
    if (twin && !identityConflict(twin, incoming, null)) return twin;
  }
  return findByImdb(client, incoming);
}

const TWIN_EPISODE_RATIO = 1.1;
const episodesIn = (value) => Number(/\d+/.exec(String(value ?? ''))?.[0] ?? 0);

/**
 * The page of TMDB show `tmdbId` that is this same tv record although the record names no season: same title in
 * either language, same year, episode totals within 10%. A provider's season for such a page can be wrong, so
 * TMDB's dates do not lead here. Null unless exactly one page fits, and null when that page or one of its sources
 * names a later season the record does not name: two seasons of one year can share everything else.
 * `row` has movies' column names.
 */
export async function findTwinPage(row, tmdbId, { db = pool } = {}) {
  const episodes = episodesIn(row.episode_total);
  if (!row.year || !episodes) return null;
  const result = await db.query(
    "SELECT * FROM movies WHERE tmdb_id=$1 AND tmdb_media_type='tv' AND tmdb_season_number IS NOT NULL AND year=$2 " +
    "AND catalog_state='ready' AND id IS DISTINCT FROM $3 AND (normalized_title=$4 OR normalized_original_title=$5) ORDER BY id LIMIT 20",
    [tmdbId, row.year, row.id ?? null, row.normalized_title || null, row.normalized_original_title || null]
  );
  const twins = result.rows.filter((page) => {
    const have = episodesIn(page.episode_total);
    return have > 0 && Math.max(have, episodes) / Math.min(have, episodes) <= TWIN_EPISODE_RATIO;
  });
  if (twins.length !== 1) return null;
  const sources = (await db.query(
    "SELECT provider_slug AS canonical_slug, metadata->>'title' AS title, metadata->>'original_title' AS original_title " +
    'FROM movie_provider_sources WHERE movie_id=$1 AND availability', [twins[0].id]
  )).rows;
  const own = declaredSeasons(row);
  return [twins[0], ...sources].flatMap(declaredSeasons).some((season) => season > 1 && !own.includes(season)) ? null : twins[0];
}

// A tv IMDb id names the whole series, so every season row carries it: pick the
// first row whose season and TMDB tuple do not contradict the incoming record.
async function findByImdb(client, incoming) {
  if (!incoming.imdbId) return null;
  const result = await client.query(
    'SELECT * FROM movies WHERE imdb_id = $1 AND media_type = $2 ' +
    'ORDER BY tmdb_season_number NULLS FIRST, created_at, id LIMIT 50',
    [incoming.imdbId, incoming.mediaType]
  );
  const identity = tmdbIdentity(incoming);
  return result.rows.find((row) => !identityConflict(row, incoming, identity)) || null;
}

/**
 * The record without provider ids that belong to another film. KKPhim sends one film's TMDB/IMDb pair for
 * unrelated titles, and an id is enough to join a row or be filled into it, so an id whose holder is plainly
 * a different work (differentWork) is dropped here; the source metadata keeps what the provider sent.
 * `own` is the row the record is attached to, if any: an id is only looked up when it could still be filled.
 */
async function withoutForeignIds(client, incoming, own) {
  const drop = (fields, holder, reason) => {
    console.warn('[repository] provider id ignored provider=' + incoming.provider + ' slug=' + incoming.providerSlug +
      ' ids=' + (fields.tmdbId === null ? 'tmdb+imdb' : 'imdb') + ' holder=' + holder + ' reason=' + reason);
    return { ...incoming, ...fields };
  };
  const settled = own && (own.tmdb_identity_pinned === true || present(own.tmdb_id));
  const imdbOpen = Boolean(incoming.imdbId) && !own?.imdb_id;
  // The row settled on another TMDB title (or a person refused this one): the imdb id sent with it is not the row's.
  if (settled && imdbOpen && incoming.tmdbId && Number(own.tmdb_id) !== Number(incoming.tmdbId)) return { ...incoming, imdbId: null };
  const columns = 'SELECT canonical_slug, title, original_title, year, tmdb_id, tmdb_season_number FROM movies WHERE id IS DISTINCT FROM $1 AND ';
  const tmdb = tmdbIdentity(incoming);
  if (tmdb && !present(own?.tmdb_id)) {
    const [holder] = (await client.query(
      columns + 'tmdb_id=$2 AND tmdb_media_type=$3 AND tmdb_season_number IS NOT DISTINCT FROM $4 LIMIT 1',
      [own?.id ?? null, tmdb.id, tmdb.mediaType, tmdb.season]
    )).rows;
    if (holder) {
      return differentWork(holder, incoming)
        ? drop({ tmdbId: null, tmdbMediaType: null, tmdbSeasonNumber: null, imdbId: null }, holder.canonical_slug, 'different-work')
        : incoming;
    }
  }
  if (imdbOpen) {
    // Seasons of one series share the imdb id and may be titled quite differently: they are no evidence.
    const rows = (await client.query(columns + 'imdb_id=$2 LIMIT 50', [own?.id ?? null, incoming.imdbId])).rows
      .filter((row) => !(tmdb && Number(row.tmdb_id) === tmdb.id && row.tmdb_season_number !== tmdb.season));
    if (rows.length && rows.every((row) => differentWork(row, incoming))) return drop({ imdbId: null }, rows[0].canonical_slug, 'different-work');
  }
  return incoming;
}

async function findIdentity(client, incoming) {
  const movie = await findLooseIdentity(client, incoming);
  if (!movie) return null;
  const conflict = identityConflict(movie, incoming, tmdbIdentity(incoming));
  if (!conflict) return movie;
  console.warn('[repository] identity candidate rejected provider=' + incoming.provider +
    ' slug=' + incoming.providerSlug + ' candidate=' + movie.canonical_slug + ' reason=' + conflict);
  return null;
}

async function findLooseIdentity(client, incoming) {
  const byImdb = await findByImdb(client, incoming);
  if (byImdb) return byImdb;

  if (incoming.provider === 'nguonc' && incoming.year && incoming.normalizedOriginalTitle) {
    const season = nguoncSeason({ title: incoming.title, canonical_slug: incoming.providerSlug }) ?? 1;
    const result = await client.query(
      'SELECT * FROM movies WHERE normalized_original_title = $1 AND year = $2 AND media_type = $3 ' +
      "AND tmdb_season_number = $4 AND catalog_state = 'ready' LIMIT 2",
      [incoming.normalizedOriginalTitle, incoming.year, incoming.mediaType, season]
    );
    const candidate = result.rowCount === 1 ? result.rows[0] : null;
    if (candidate && slugsAgree(candidate, { canonical_slug: incoming.providerSlug }) &&
      episodeTotalsCompatible(candidate, { episode_total: incoming.episodeTotal })) return candidate;
  }

  if (incoming.year && incoming.normalizedOriginalTitle) {
    const result = await client.query(
      'SELECT * FROM movies WHERE normalized_original_title = $1 ' +
      'AND year = $2 AND media_type = $3 AND tmdb_season_number IS NULL ORDER BY created_at, id LIMIT 1',
      [incoming.normalizedOriginalTitle, incoming.year, incoming.mediaType]
    );
    if (result.rowCount) return result.rows[0];
  }

  if (incoming.year && incoming.normalizedTitle) {
    const result = await client.query(
      'SELECT * FROM movies WHERE normalized_title = $1 ' +
      'AND year = $2 AND media_type = $3 AND tmdb_season_number IS NULL ORDER BY created_at, id LIMIT 1',
      [incoming.normalizedTitle, incoming.year, incoming.mediaType]
    );
    if (result.rowCount) return result.rows[0];
  }

  if (!incoming.year) return null;
  const candidates = await client.query(
    'SELECT * FROM movies WHERE year = $1 AND media_type = $2 AND tmdb_season_number IS NULL ORDER BY created_at, id LIMIT 100',
    [incoming.year, incoming.mediaType]
  );
  return candidates.rows.find((candidate) => (
    isControlledFuzzyMatch(candidate, incoming)
  )) || null;
}

async function findBySource(client, incoming) {
  const result = await client.query(
    "SELECT m.*, s.metadata->>'year' AS source_year FROM movies m " +
    'JOIN movie_provider_sources s ON s.movie_id = m.id ' +
    'WHERE s.provider = $1 AND ' +
    '(s.provider_movie_id = $2 OR s.provider_slug = $3) LIMIT 1',
    [incoming.provider, incoming.providerMovieId, incoming.providerSlug]
  );
  return result.rows[0] || null;
}

async function insertMovie(client, incoming) {
  const canonicalSlug = await uniqueSlug(
    client,
    incoming.providerSlug || incoming.originalTitle || incoming.title,
    incoming.year
  );
  const result = await client.query(
    'INSERT INTO movies (' +
    'canonical_slug, title, original_title, normalized_title, ' +
    'normalized_original_title, media_type, display_type, year, tmdb_id, ' +
    'imdb_id, overview, thumb_source_url, poster_source_url, quality, ' +
    'language, status, episode_current, episode_total, duration, actors, ' +
    'directors, genres, countries, ratings, primary_provider, provider_updated_at, ' +
    'catalog_state, ready_at, catalog_sort_at, thumb_asset_id, poster_asset_id' +
    ') VALUES (' +
    '$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,' +
    "$19,$20,$21,$22,$23,$24,$25,$26,'ready',now(),$26,$27,$28" +
    ') RETURNING *',
    [
      canonicalSlug,
      incoming.title,
      incoming.originalTitle,
      incoming.normalizedTitle,
      incoming.normalizedOriginalTitle,
      incoming.mediaType,
      incoming.displayType,
      incoming.year,
      null,
      incoming.imdbId,
      incoming.overview,
      incoming.thumbSourceUrl,
      incoming.posterSourceUrl,
      incoming.quality,
      incoming.language,
      incoming.status,
      incoming.episodeCurrent,
      incoming.episodeTotal,
      incoming.duration,
      JSON.stringify(incoming.actors),
      JSON.stringify(incoming.directors),
      JSON.stringify(incoming.genres),
      JSON.stringify(incoming.countries),
      JSON.stringify(incoming.ratings),
      incoming.provider,
      incoming.providerUpdatedAt,
      await ensureImageAsset(client, incoming.thumbSourceUrl),
      await ensureImageAsset(client, incoming.posterSourceUrl)
    ]
  );
  return result.rows[0];
}

// movies_imdb_identity_idx allows one row per imdb id. When another row already owns it, the
// new row is created without the imdb id instead of failing the whole upsert every cycle.
async function withoutTakenImdb(client, incoming) {
  if (!incoming.imdbId) return incoming;
  const owner = await client.query(
    'SELECT 1 FROM movies WHERE imdb_id = $1 AND media_type = $2 AND tmdb_season_number IS NULL LIMIT 1',
    [incoming.imdbId, incoming.mediaType]
  );
  return owner.rowCount ? { ...incoming, imdbId: null } : incoming;
}

// movies_imdb_identity_idx allows one season-less row per (imdb_id, media_type). The UPDATE writes
// the merged media_type, so the owner is looked up under that type, also when the imdb id itself is
// unchanged but the type flips (a provider calling a tv row a movie). Returns the owner's slug.
async function imdbOwnerSlug(client, current, imdbId, mediaType) {
  if (!imdbId) return null;
  if (imdbId === current.imdb_id && mediaType === current.media_type) return null;
  if (current.tmdb_season_number !== null && current.tmdb_season_number !== undefined) return null;
  const owner = await client.query(
    'SELECT canonical_slug FROM movies WHERE imdb_id=$1 AND media_type=$2 AND tmdb_season_number IS NULL AND id<>$3 LIMIT 1',
    [imdbId, mediaType, current.id]
  );
  return owner.rows[0]?.canonical_slug ?? null;
}

async function updateMovie(client, current, incoming) {
  if (incoming.provider !== 'nguonc' && current.primary_provider === 'nguonc') {
    // NguonC leads only while it still has a live source here: once the audit moved it off or it was
    // retired, the record that stays would otherwise never correct the title, year or episodes.
    const live = await client.query(
      "SELECT 1 FROM movie_provider_sources WHERE movie_id=$1 AND provider='nguonc' AND availability LIMIT 1", [current.id]);
    if (!live.rowCount) current = { ...current, primary_provider: incoming.provider };
  }
  const movie = mergedMovie(current, incoming);
  let owner = await imdbOwnerSlug(client, current, movie.imdbId, movie.mediaType);
  if (owner && movie.imdbId !== (current.imdb_id ?? null)) {
    // A filled id another row owns is left out (the provider pass reports it); keep the row's own.
    movie.imdbId = current.imdb_id ?? null;
    owner = await imdbOwnerSlug(client, current, movie.imdbId, movie.mediaType);
  }
  if (owner) {
    // The row's own id collides only because its type changes: the provider's type wins and the
    // contested imdb id is dropped instead of failing the whole upsert every cycle.
    console.warn(`[repository] imdb ${movie.imdbId} dropped on type change for ${current.canonical_slug}, held by ${owner}`);
    movie.imdbId = null;
  }
  const thumbAssetId = await ensureImageAsset(client, movie.thumbSourceUrl);
  const posterAssetId = await ensureImageAsset(client, movie.posterSourceUrl);
  const result = await client.query(
    // No tmdb_id here: the TMDB tuple is written only by fillTmdbIdentity / tmdbIdentity.js, so a
    // stale read of `current` can never undo an identity the AI loop wrote meanwhile.
    'UPDATE movies SET ' +
    'title=$2, original_title=$3, normalized_title=$4, ' +
    'normalized_original_title=$5, media_type=$6, display_type=$7, year=$8, ' +
    'imdb_id=$9, overview=$10, thumb_source_url=$11, ' +
    'poster_source_url=$12, quality=$13, language=$14, status=$15, ' +
    'episode_current=$16, episode_total=$17, duration=$18, actors=$19, ' +
    'directors=$20, genres=$21, countries=$22, ratings=$23, ' +
    "primary_provider=$24, provider_updated_at=$25, catalog_state='ready', " +
    'ready_at=COALESCE(ready_at, now()), thumb_asset_id=$26, poster_asset_id=$27, ' +
    'catalog_sort_at=COALESCE($25, catalog_sort_at), updated_at=now() ' +
    'WHERE id=$1 RETURNING *',
    [
      current.id,
      movie.title,
      movie.originalTitle,
      movie.normalizedTitle,
      movie.normalizedOriginalTitle,
      movie.mediaType,
      movie.displayType,
      movie.year,
      movie.imdbId,
      movie.overview,
      movie.thumbSourceUrl,
      movie.posterSourceUrl,
      movie.quality,
      movie.language,
      movie.status,
      movie.episodeCurrent,
      movie.episodeTotal,
      movie.duration,
      JSON.stringify(movie.actors),
      JSON.stringify(movie.directors),
      JSON.stringify(movie.genres),
      JSON.stringify(movie.countries),
      JSON.stringify(movie.ratings),
      movie.primaryProvider,
      movie.providerUpdatedAt,
      thumbAssetId,
      posterAssetId
    ]
  );
  return result.rows[0];
}

function movieFingerprint(movie) {
  return JSON.stringify([
    movie.title, movie.original_title, movie.normalized_title,
    movie.normalized_original_title, movie.media_type, movie.display_type,
    movie.year, movie.tmdb_id, movie.imdb_id, movie.overview,
    movie.thumb_source_url, movie.poster_source_url, movie.quality,
    movie.language, movie.status, movie.episode_current, movie.episode_total,
    movie.duration, movie.actors, movie.directors, movie.genres, movie.countries,
    movie.ratings, movie.primary_provider, movie.provider_updated_at
  ]);
}

function sourceFingerprint(source) {
  if (!source) return null;
  return JSON.stringify([source.provider_slug, source.priority, source.availability, source.metadata, source.streams, source.provider_updated_at]);
}

/**
 * Deletes the summary source (provider_movie_id = provider_slug) under `slug` and hides its movie
 * when no source is left (hidden, not deleted: user rows stay). Returns the hidden canonical slugs.
 */
async function dropSummarySource(client, provider, slug) {
  const dropped = await client.query(
    'DELETE FROM movie_provider_sources WHERE provider=$1 AND provider_slug=$2 AND provider_movie_id=$2 RETURNING movie_id',
    [provider, slug]
  );
  if (!dropped.rows.length) return [];
  const hidden = await client.query(
    "UPDATE movies m SET catalog_state='unavailable', updated_at=now() WHERE m.id = ANY($1::uuid[]) " +
    "AND m.catalog_state <> 'unavailable' " +
    'AND NOT EXISTS (SELECT 1 FROM movie_provider_sources s WHERE s.movie_id = m.id) RETURNING m.canonical_slug',
    [dropped.rows.map((row) => row.movie_id)]
  );
  console.warn('[repository] dropped summary source provider=' + provider + ' slug=' + slug +
    ' hidden=' + (hidden.rows.map((row) => row.canonical_slug).join(',') || '-'));
  return hidden.rows.map((row) => row.canonical_slug);
}

/**
 * Frees a provider id held by an unavailable source of `movieId`: the provider retired that source's slug
 * and gave its id to another slug of the same film. The source stays, without a real id (id = slug, as a
 * summary has), because its slug still opens the film. An available source, or one of another film, keeps
 * the id: the caller's rekey then fails on the unique key, as it should.
 */
async function releaseRetiredId(client, provider, providerMovieId, movieId) {
  const { rows: [released] } = await client.query(
    'UPDATE movie_provider_sources SET provider_movie_id=provider_slug, updated_at=now() ' +
    'WHERE provider=$1 AND provider_movie_id=$2 AND movie_id=$3 AND NOT availability RETURNING provider_slug',
    [provider, providerMovieId, movieId]
  );
  if (released) {
    console.warn('[repository] released provider id provider=' + provider + ' id=' + providerMovieId +
      ' from=' + released.provider_slug);
  }
}

/**
 * The page a replaced record left: hidden when no available source stays on it. Returns its slug, changed either way.
 */
async function leavePage(client, page, incoming, movie) {
  const hidden = await client.query(
    "UPDATE movies m SET catalog_state='unavailable', updated_at=now() WHERE m.id=$1 " +
    'AND NOT EXISTS (SELECT 1 FROM movie_provider_sources s WHERE s.movie_id=m.id AND s.availability)', [page.id]
  );
  console.warn('[repository] provider replaced record provider=' + incoming.provider + ' slug=' + incoming.providerSlug +
    ' from=' + page.canonical_slug + ' to=' + movie.canonical_slug + ' hidden=' + (hidden.rowCount > 0));
  return page.canonical_slug;
}

/**
 * `relocate`: ignore the row the record is attached to now and pick its row afresh (strong
 * identity, then title identity). The catalog audit uses it to move a record off a row of
 * another season; the ON CONFLICT below then re-points the source.
 * `admit(row, incoming)`: asked before an existing row is written over; false rolls everything back and throws an
 * error with `refusedRow`. The result's `previous` is that row as it was (null for a new one).
 */
export async function upsertCanonical(incoming, { relocate = false, admit = null } = {}) {
  if (!incoming.providerMovieId || !incoming.providerSlug) {
    throw new Error('Provider movie identity is incomplete');
  }
  const sanitizedImages = sanitizeMovieImageSources(incoming);
  incoming = sanitizedImages.movie;
  for (const rejected of sanitizedImages.rejected) {
    console.warn(
      '[repository] dropped untrusted image source provider=' + incoming.provider +
      ' slug=' + incoming.providerSlug +
      ' field=' + rejected.field +
      ' host=' + rejected.host
    );
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existingBySlug = (await client.query(
      'SELECT movie_id, provider_movie_id FROM movie_provider_sources WHERE provider=$1 AND provider_slug=$2 LIMIT 1',
      [incoming.provider, incoming.providerSlug]
    )).rows[0];
    const reconciled = reconcileSourceIdentity(incoming, existingBySlug);
    const hiddenSlugs = [];
    if (reconciled.rekeyFrom) {
      const holder = (await client.query(
        'SELECT 1 FROM movie_provider_sources WHERE provider=$1 AND provider_movie_id=$2 LIMIT 1',
        [incoming.provider, reconciled.providerMovieId]
      )).rows[0];
      if (holder && reconciled.rekeyFrom === incoming.providerSlug) {
        // Provider renamed the slug and keeps the id: the row under the new slug is a summary
        // (id = slug) written while its detail was 404, the real id still sits on the old slug's
        // row. Drop the summary so the ON CONFLICT below re-slugs the real row.
        hiddenSlugs.push(...await dropSummarySource(client, incoming.provider, incoming.providerSlug));
      } else {
        if (holder) await releaseRetiredId(client, incoming.provider, reconciled.providerMovieId, existingBySlug.movie_id);
        await client.query(
          'UPDATE movie_provider_sources SET provider_movie_id=$3, updated_at=now() ' +
          'WHERE provider=$1 AND provider_movie_id=$2',
          [incoming.provider, reconciled.rekeyFrom, reconciled.providerMovieId]
        );
      }
    }
    incoming = { ...incoming, providerMovieId: reconciled.providerMovieId };
    // Identity lookups and fills use only the ids this path may trust; the source metadata
    // written below keeps every id the provider sent, for providerIdentitySync.
    let lookup = upsertIdentityView(incoming, config);
    // A record already attached to a row stays there (unless relocating): moving it because its
    // TMDB tuple names another row left the old row ready with no source. providerIdentitySync
    // merges the two rows instead, through tmdbIdentity.js (guard, log, alias, undo).
    // Not when the provider wrote another film over the record: that one goes to its own page.
    const attached = relocate ? null : await findBySource(client, incoming);
    const replaced = recordReplaced(attached, attached?.source_year, lookup);
    const sourceMovie = replaced ? null : attached;
    lookup = await withoutForeignIds(client, lookup, sourceMovie);
    let movie = sourceMovie;
    if (!movie) movie = (await findStrongIdentity(client, lookup)) || (await findIdentity(client, lookup));
    // createUpsertIdentityGuard could not vouch for the ids: the imdb id may lead to the film's row, not be stored.
    if (lookup.imdbUnverified) lookup = { ...lookup, imdbId: null };
    if (movie && admit && !admit(movie, incoming)) {
      throw Object.assign(new Error('the row ' + movie.canonical_slug + ' is not this record\'s'), { refusedRow: movie });
    }
    const previous = movie;
    const previousFingerprint = movie ? movieFingerprint(movie) : null;
    const previousSourceResult = await client.query(
      "SELECT provider_slug, priority, availability, metadata, streams, provider_updated_at FROM movie_provider_sources WHERE provider=$1 AND provider_movie_id=$2 LIMIT 1",
      [incoming.provider, incoming.providerMovieId]
    );
    const previousSource = previousSourceResult.rows[0] || null;
    movie = movie
      ? await updateMovie(client, movie, lookup)
      : await insertMovie(client, await withoutTakenImdb(client, lookup));
    const beforeFill = movie;
    movie = (await fillTmdbIdentity(client, movie, lookup)) || movie;
    // The fill is not logged: a caller that may have to take it back needs the row as it was.
    const filledFrom = movie === beforeFill ? null : beforeFill;

    await client.query(
      'INSERT INTO movie_provider_sources (' +
      'movie_id, provider, provider_movie_id, provider_slug, priority, ' +
      'availability, metadata, streams, provider_updated_at, last_success_at, last_seen_at' +
      ') VALUES ($1,$2,$3,$4,$5,true,$6,$7,$8,now(),now()) ' +
      'ON CONFLICT (provider, provider_movie_id) DO UPDATE SET ' +
      'movie_id=EXCLUDED.movie_id, provider_slug=EXCLUDED.provider_slug, ' +
      'priority=EXCLUDED.priority, availability=true, metadata=EXCLUDED.metadata, ' +
      'streams=EXCLUDED.streams, provider_updated_at=EXCLUDED.provider_updated_at, ' +
      'last_success_at=now(), last_seen_at=now(), not_found_count=0, first_not_found_at=NULL, stale_next_check_at=NULL, updated_at=now()',
      [
        movie.id,
        incoming.provider,
        incoming.providerMovieId,
        incoming.providerSlug,
        incoming.priority,
        JSON.stringify(incoming.metadata),
        JSON.stringify(incoming.streams),
        incoming.providerUpdatedAt
      ]
    );
    if (replaced) hiddenSlugs.push(await leavePage(client, attached, incoming, movie));
    const currentSourceResult = await client.query(
      "SELECT provider_slug, priority, availability, metadata, streams, provider_updated_at FROM movie_provider_sources WHERE provider=$1 AND provider_movie_id=$2 LIMIT 1",
      [incoming.provider, incoming.providerMovieId]
    );
    const changed = !previousFingerprint || previousFingerprint !== movieFingerprint(movie) ||
      sourceFingerprint(previousSource) !== sourceFingerprint(currentSourceResult.rows[0]);
    await client.query('COMMIT');
    return { movie, changed, hiddenSlugs, filledFrom, previous };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();

  }
}
async function applyHealedImages(movieId, plan) {
  const thumbAssetId = plan.thumb ? await ensureImageAsset(pool, plan.thumb) : null;
  const posterAssetId = plan.poster ? await ensureImageAsset(pool, plan.poster) : null;
  await pool.query(
    'UPDATE movies SET thumb_source_url=COALESCE($2, thumb_source_url), ' +
    'thumb_asset_id=COALESCE($3, thumb_asset_id), ' +
    'poster_source_url=COALESCE($4, poster_source_url), ' +
    'poster_asset_id=COALESCE($5, poster_asset_id), updated_at=now() WHERE id=$1',
    [movieId, plan.thumb, thumbAssetId, plan.poster, posterAssetId]
  );
}

// Thay ảnh hỏng bằng URL ảnh mà chính provider đang phát ở trang danh sách.
export async function healImageSourcesFromItems(provider, items) {
  const wanted = new Map();
  for (const item of items) {
    const candidate = {
      thumb: normalizeAllowedImageSourceUrl(item.thumb_url),
      poster: normalizeAllowedImageSourceUrl(item.poster_url)
    };
    if (item.slug && (candidate.thumb || candidate.poster)) wanted.set(item.slug, candidate);
  }
  if (!wanted.size) return [];
  const rows = await pool.query(
    'SELECT m.id, m.canonical_slug, m.thumb_source_url, m.poster_source_url, s.provider_slug ' +
    'FROM movie_provider_sources s JOIN movies m ON m.id = s.movie_id ' +
    'WHERE s.provider=$1 AND s.provider_slug = ANY($2::text[])',
    [provider, [...wanted.keys()]]
  );
  const changed = [];
  for (const row of rows.rows) {
    const plan = planImageHeal(row, wanted.get(row.provider_slug), deadImageHosts());
    if (!plan) continue;
    await applyHealedImages(row.id, plan);
    changed.push(row.canonical_slug);
  }
  return changed;
}

// Dự phòng: dùng ảnh đã lưu trong metadata của nguồn khác cho phim còn ảnh hỏng.
export async function healImageSourcesFromAlternate(batchSize = 1000) {
  const changed = [];
  let cursor = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const rows = await pool.query(
      'SELECT DISTINCT ON (m.id) m.id, m.canonical_slug, m.thumb_source_url, m.poster_source_url, ' +
      "s.metadata->>'thumb_source_url' AS alt_thumb, s.metadata->>'poster_source_url' AS alt_poster " +
      'FROM movies m JOIN movie_provider_sources s ON s.movie_id = m.id AND s.availability ' +
      "WHERE m.catalog_state='ready' AND m.id > $2 " +
      "AND (m.thumb_source_url IS NULL OR m.thumb_source_url = '' " +
      "OR split_part(split_part(m.thumb_source_url,'//',2),'/',1) = ANY($1::text[])) " +
      "AND s.metadata->>'thumb_source_url' LIKE 'https://%' " +
      "AND split_part(split_part(s.metadata->>'thumb_source_url','//',2),'/',1) <> ALL($1::text[]) " +
      'ORDER BY m.id, s.priority DESC LIMIT $3',
      [deadImageHosts(), cursor, batchSize]
    );
    if (!rows.rows.length) break;
    for (const row of rows.rows) {
      const plan = planImageHeal(row, {
        thumb: normalizeAllowedImageSourceUrl(row.alt_thumb),
        poster: normalizeAllowedImageSourceUrl(row.alt_poster)
      }, deadImageHosts());
      if (!plan) continue;
      await applyHealedImages(row.id, plan);
      changed.push(row.canonical_slug);
    }
    cursor = rows.rows[rows.rows.length - 1].id;
  }
  return changed;
}

/** Slugs among `slugs` whose stored source of `provider` has no stream (a summary row). */
export async function listStreamlessSourceSlugs(provider, slugs) {
  if (!slugs.length) return [];
  const result = await pool.query(
    'SELECT provider_slug FROM movie_provider_sources WHERE provider=$1 AND provider_slug = ANY($2::text[]) ' +
    'AND jsonb_array_length(streams) = 0',
    [provider, slugs]
  );
  return result.rows.map((row) => row.provider_slug);
}

export async function listStoredSourceStates(provider, slugs) {
  if (!slugs.length) return [];
  // Phim có ảnh hỏng không được coi là "không đổi": phải đi qua upsert đầy đủ để lấy lại URL ảnh.
  const result = await pool.query(
    'SELECT s.provider_slug, s.provider_updated_at, s.streams FROM movie_provider_sources s ' +
    'JOIN movies m ON m.id = s.movie_id ' +
    'WHERE s.provider=$1 AND s.provider_slug = ANY($2::text[]) AND s.availability ' +
    'AND jsonb_array_length(s.streams) > 0 ' +
    "AND m.thumb_source_url IS NOT NULL AND m.thumb_source_url <> '' " +
    "AND split_part(split_part(m.thumb_source_url,'//',2),'/',1) <> ALL($3::text[]) " +
    "AND (m.poster_source_url IS NULL OR m.poster_source_url = '' " +
    "OR split_part(split_part(m.poster_source_url,'//',2),'/',1) <> ALL($3::text[]))",
    [provider, slugs, deadImageHosts()]
  );
  return result.rows;
}

export async function listTmdbImageCandidates(limit = config.tmdbImageSyncLimit) {
  const result = await pool.query(
    "SELECT * FROM movies WHERE tmdb_identity_status IN ('pending', 'retry') AND tmdb_id IS NOT NULL " +
    "AND (tmdb_image_checked_at IS NULL OR tmdb_image_checked_at < now() - ($1::bigint * interval '1 millisecond')) " +
    'ORDER BY tmdb_image_checked_at NULLS FIRST, updated_at ASC LIMIT $2',
    [config.tmdbImageRetryMs, Math.max(1, Math.floor(limit))]
  );
  return result.rows;
}

export async function recordTmdbImages(movieId, images) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const thumbAssetId = await ensureImageAsset(client, images.thumbSourceUrl);
    const posterAssetId = await ensureImageAsset(client, images.posterSourceUrl);
    const result = await client.query(
      "UPDATE movies SET tmdb_thumb_asset_id=$2, tmdb_poster_asset_id=$3, tmdb_identity_status='verified', " +
      'tmdb_identity_verified_at=now(), tmdb_image_checked_at=now(), updated_at=now() WHERE id=$1 RETURNING *',
      [movieId, thumbAssetId, posterAssetId]
    );
    await client.query('COMMIT');
    return result.rows[0] || null;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function recordTmdbImageFailure(movieId, error) {
  const status = error?.code?.includes('MISMATCH') ? 'mismatch' :
    Number(error?.status) === 404 ? 'unavailable' : 'retry';
  const result = await pool.query(
    'UPDATE movies SET tmdb_identity_status=$2, tmdb_image_checked_at=now(), updated_at=now() WHERE id=$1 RETURNING *',
    [movieId, status]
  );
  return result.rows[0] || null;
}


/**
 * Rows a provider never supplied artwork for, ordered least-recently-checked.
 *
 * Restricted to rows with no provider image of their own, so a borrowed poster
 * can never displace real artwork. Rows already carrying a tmdb_id belong to the
 * verified-by-id pipeline and are left to it.
 */
export async function listTmdbImageFallbackCandidates(limit = config.tmdbImageFallbackLimit) {
  const result = await pool.query(
    'SELECT id, canonical_slug, original_title, title, media_type FROM movies ' +
    "WHERE tmdb_image_fallback_status <> 'matched' " +
    'AND thumb_asset_id IS NULL AND poster_asset_id IS NULL ' +
    'AND tmdb_thumb_asset_id IS NULL AND tmdb_id IS NULL ' +
    "AND catalog_state = 'ready' " +
    "AND original_title IS NOT NULL AND original_title <> '' " +
    "AND (tmdb_image_fallback_checked_at IS NULL OR tmdb_image_fallback_checked_at < now() - ($1::bigint * interval '1 millisecond')) " +
    'ORDER BY tmdb_image_fallback_checked_at NULLS FIRST, updated_at ASC LIMIT $2',
    [config.tmdbImageFallbackRetryMs, Math.max(1, Math.floor(limit))]
  );
  return result.rows;
}

// A title TMDB does not know yet may still get an entry while it is new, as a film or in the catalog. After that a
// retry is wasted: the monthly retry of the whole catalog found 6 matches in 3,647 rows (2026-12-23).
const RETRY_WORTH_SQL = "(created_at > now() - interval '90 days' OR year >= extract(year FROM now()) - 1)";

/**
 * Rows with no tmdb_id and no imdb_id, which therefore need an id guessed from
 * their title before MDBList can be asked for a rating. A 'matched' row is
 * never revisited; an unresolved one is retried on the configured cadence while
 * it is new (RETRY_WORTH_SQL), a failed attempt always.
 */
export async function listTmdbLookupCandidates(limit = config.tmdbLookupLimit) {
  const result = await pool.query(
    'SELECT id, canonical_slug, original_title, title, media_type, year FROM movies ' +
    "WHERE catalog_state = 'ready' AND tmdb_id IS NULL AND imdb_id IS NULL " +
    "AND original_title IS NOT NULL AND original_title <> '' " +
    'AND (tmdb_lookup_checked_at IS NULL ' +
    "  OR (tmdb_lookup_status <> 'matched' " +
    "      AND tmdb_lookup_checked_at < now() - ($1::bigint * interval '1 millisecond') " +
    "      AND (tmdb_lookup_status = 'error' OR " + RETRY_WORTH_SQL + '))) ' +
    'ORDER BY tmdb_lookup_checked_at NULLS FIRST, updated_at ASC LIMIT $2',
    [config.tmdbLookupRetryMs, Math.max(1, Math.floor(limit))]
  );
  return result.rows;
}

/**
 * Record the guess. `updated_at` is left alone on purpose: nothing a visitor
 * can see changed yet, so this must not look like a content change.
 */
export async function recordTmdbLookup(movieId, status, tmdbId = null) {
  const allowed = ['matched', 'unmatched', 'ambiguous', 'error'].includes(status) ? status : 'error';
  await pool.query(
    'UPDATE movies SET tmdb_lookup_status=$2, tmdb_lookup_id=$3, tmdb_lookup_checked_at=now() WHERE id=$1',
    [movieId, allowed, allowed === 'matched' ? tmdbId : null]
  );
}

/**
 * TMDB identities whose recommendation lists are missing or due. Never-fetched
 * identities go first, newest catalog rows first, so the pages visitors reach
 * soonest get a rail soonest.
 */
export async function listTmdbRecommendationCandidates(limit = config.tmdbRecommendationsLimit) {
  const result = await pool.query(
    'WITH keys AS (' +
    '  SELECT DISTINCT ON (k.media_type, k.tmdb_id) k.media_type, k.tmdb_id, m.catalog_sort_at FROM movies m ' +
    '  CROSS JOIN LATERAL (SELECT ' +
    "    CASE WHEN m.tmdb_id IS NOT NULL AND m.tmdb_media_type IN ('movie','tv') THEN m.tmdb_media_type ELSE m.media_type END AS media_type, " +
    "    CASE WHEN m.tmdb_id IS NOT NULL AND m.tmdb_media_type IN ('movie','tv') THEN m.tmdb_id " +
    '         ELSE COALESCE(m.tmdb_lookup_id::bigint, m.tmdb_image_fallback_id) END AS tmdb_id) k ' +
    "  WHERE m.catalog_state='ready' AND k.tmdb_id IS NOT NULL AND k.media_type IN ('movie','tv') " +
    '  ORDER BY k.media_type, k.tmdb_id, m.catalog_sort_at DESC NULLS LAST' +
    ') ' +
    'SELECT keys.media_type, keys.tmdb_id FROM keys ' +
    'LEFT JOIN tmdb_recommendations r ON r.media_type=keys.media_type AND r.tmdb_id=keys.tmdb_id ' +
    'WHERE r.tmdb_id IS NULL ' +
    "  OR (r.status <> 'error' AND r.fetched_at < now() - ($1::bigint * interval '1 millisecond')) " +
    "  OR (r.status = 'error' AND r.fetched_at < now() - ($2::bigint * interval '1 millisecond')) " +
    'ORDER BY (r.tmdb_id IS NULL) DESC, keys.catalog_sort_at DESC NULLS LAST LIMIT $3',
    [config.tmdbRecommendationsRefreshMs, config.tmdbRecommendationsRetryMs, Math.max(1, Math.floor(limit))]
  );
  return result.rows;
}

/**
 * Record one fetch. A failed fetch keeps the ids from the last good one, so a
 * TMDB outage degrades to a stale rail rather than an empty one.
 */
export async function recordTmdbRecommendations(mediaType, tmdbId, status, lists = null, message = null) {
  if (status === 'error') {
    await pool.query(
      'INSERT INTO tmdb_recommendations (media_type, tmdb_id, status, last_error, fetched_at) ' +
      "VALUES ($1,$2,'error',$3,now()) ON CONFLICT (media_type, tmdb_id) DO UPDATE SET " +
      "status='error', last_error=EXCLUDED.last_error, fetched_at=now()",
      [mediaType, tmdbId, String(message || 'unknown error').slice(0, 500)]
    );
    return;
  }
  const allowed = ['ok', 'empty', 'not_found'].includes(status) ? status : 'empty';
  await pool.query(
    'INSERT INTO tmdb_recommendations (media_type, tmdb_id, recommended_ids, similar_ids, status, last_error, fetched_at) ' +
    'VALUES ($1,$2,$3::bigint[],$4::bigint[],$5,NULL,now()) ON CONFLICT (media_type, tmdb_id) DO UPDATE SET ' +
    'recommended_ids=EXCLUDED.recommended_ids, similar_ids=EXCLUDED.similar_ids, ' +
    'status=EXCLUDED.status, last_error=NULL, fetched_at=now()',
    [mediaType, tmdbId, lists?.recommended || [], lists?.similar || [], allowed]
  );
}

/**
 * Verified TMDB identities whose credits are missing or due. Never-fetched
 * identities go first, newest catalog rows first, so the pages visitors reach
 * soonest get a cast strip soonest.
 */
export async function listTmdbCreditCandidates(limit = config.tmdbCreditsLimit) {
  const result = await pool.query(
    'WITH ids AS (' +
    '  SELECT m.tmdb_media_type AS media_type, m.tmdb_id, m.catalog_sort_at, ' +
    "    (m.created_at > now() - ($4::int * interval '1 day')) AS is_new, " +
    "    (m.ratings->>'tmdb' IS NULL OR m.ratings->>'tmdb_src' IS DISTINCT FROM (m.tmdb_media_type || ':' || m.tmdb_id)) AS vote_missing " +
    '  FROM movies m ' +
    "  WHERE m.catalog_state='ready' AND m.tmdb_id IS NOT NULL " +
    "    AND m.tmdb_media_type IN ('movie','tv') " +
    '  UNION ALL ' +
    '  SELECT m.tmdb_match_media_type, m.tmdb_match_id, m.catalog_sort_at, ' +
    "    (m.created_at > now() - ($4::int * interval '1 day')), false " +
    '  FROM movies m ' +
    "  WHERE m.catalog_state='ready' AND m.tmdb_id IS NULL AND m.tmdb_match_status='verified' " +
    "    AND m.tmdb_match_media_type IN ('movie','tv') AND m.tmdb_match_id > 0" +
    '), keys AS (' +
    '  SELECT media_type, tmdb_id, max(catalog_sort_at) AS catalog_sort_at, ' +
    '    bool_or(is_new) AS is_new, bool_or(vote_missing) AS vote_missing FROM ids ' +
    '  GROUP BY media_type, tmdb_id' +
    ') ' +
    'SELECT keys.media_type, keys.tmdb_id FROM keys ' +
    'LEFT JOIN tmdb_credits_sync s ON s.media_type=keys.media_type AND s.tmdb_id=keys.tmdb_id ' +
    'WHERE s.tmdb_id IS NULL ' +
    "  OR (s.status <> 'error' AND s.fetched_at < now() - ($1::bigint * interval '1 millisecond')) " +
    "  OR (s.status = 'error' AND s.fetched_at < now() - ($2::bigint * interval '1 millisecond')) " +
    // New titles: TMDB often has no cast (or no votes) yet. Every fetch stamps
    // fetched_at, so a title TMDB still answers empty for waits a full window.
    "  OR (keys.is_new AND s.status = 'empty' AND s.fetched_at < now() - ($5::bigint * interval '1 millisecond')) " +
    "  OR (keys.is_new AND keys.vote_missing AND s.status IN ('ok','empty') " +
    "      AND s.fetched_at < now() - ($6::bigint * interval '1 millisecond')) " +
    'ORDER BY (s.tmdb_id IS NULL) DESC, keys.catalog_sort_at DESC NULLS LAST LIMIT $3',
    [
      config.tmdbCreditsRefreshMs, config.tmdbCreditsRetryMs, Math.max(1, Math.floor(limit)),
      config.mdblistNewWindowDays, config.tmdbCreditsEmptyRetryMs, config.tmdbVoteRetryNewMs
    ]
  );
  return result.rows;
}

/**
 * Write TMDB's own vote_average/vote_count into movies.ratings for every row
 * holding this identity. Zero votes are never written (the next retry decides).
 * Returns the slugs whose displayed tmdb score changed, for invalidation.
 */
export async function recordTmdbVote(mediaType, tmdbId, vote) {
  const average = Math.round(Number(vote?.average) * 10) / 10;
  const count = Math.floor(Number(vote?.count));
  if (!(average > 0) || !(count > 0)) return [];
  const result = await pool.query(
    'WITH old AS (' +
    '  SELECT id, ratings AS before FROM movies WHERE tmdb_media_type=$1 AND tmdb_id=$2 FOR UPDATE' +
    '), upd AS (' +
    "  UPDATE movies m SET ratings = COALESCE(m.ratings, '{}'::jsonb) || " +
    "    jsonb_build_object('tmdb', $3::numeric, 'tmdb_count', $4::int, 'tmdb_src', $1::text || ':' || $2::text) " +
    '  FROM old WHERE m.id = old.id RETURNING m.canonical_slug, old.before' +
    ") SELECT canonical_slug FROM upd WHERE (before->'tmdb') IS DISTINCT FROM to_jsonb($3::numeric) " +
    "OR (before->'tmdb_count') IS DISTINCT FROM to_jsonb($4::int)",
    [mediaType, tmdbId, average, count]
  );
  return result.rows.map((row) => row.canonical_slug);
}

/**
 * One fetch's cast and directors for one TMDB identity, replacing whatever was
 * stored before. Delete-then-insert so a person TMDB drops from the list also
 * disappears from movie_credits. Returns the slugs whose cast strip changed.
 */
export async function recordTmdbCredits(mediaType, tmdbId, payload) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const entries = [
      ...(payload?.cast || []).map((entry) => ({ ...entry, role: 'cast' })),
      ...(payload?.directors || []).map((entry) => ({ ...entry, role: 'director' }))
    ];

    const rows = [];
    for (const entry of entries) {
      const slug = personSlug(entry.name, entry.tmdbPersonId);
      if (!slug) continue;
      const assetId = await ensureImageAsset(client, entry.profileSourceUrl);
      const person = await client.query(
        'INSERT INTO people (tmdb_person_id, name, slug, profile_asset_id, profile_source_url, updated_at) ' +
        'VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (tmdb_person_id) DO UPDATE SET ' +
        'name=EXCLUDED.name, ' +
        // A person TMDB later drops a photo for keeps the one already cached.
        'profile_asset_id=COALESCE(EXCLUDED.profile_asset_id, people.profile_asset_id), ' +
        'profile_source_url=COALESCE(EXCLUDED.profile_source_url, people.profile_source_url), ' +
        'updated_at=now() RETURNING id',
        [entry.tmdbPersonId, entry.name, slug, assetId, entry.profileSourceUrl]
      );
      rows.push({
        personId: person.rows[0].id,
        role: entry.role,
        characterName: entry.characterName || null,
        order: entry.order || 0
      });
    }

    const shape = (list) => JSON.stringify(list.map((r) => JSON.stringify(
      [r.personId ?? r.person_id, r.role, r.characterName ?? r.character_name ?? null, r.order ?? r.ord ?? 0]
    )).sort());
    const previous = (await client.query(
      'SELECT person_id, role, character_name, ord FROM movie_credits WHERE media_type=$1 AND tmdb_id=$2', [mediaType, tmdbId]
    )).rows;
    const creditsChanged = shape(previous) !== shape(rows);

    await client.query('DELETE FROM movie_credits WHERE media_type=$1 AND tmdb_id=$2', [mediaType, tmdbId]);
    for (const row of rows) {
      await client.query(
        'INSERT INTO movie_credits (media_type, tmdb_id, person_id, role, character_name, ord) ' +
        'VALUES ($1,$2,$3,$4,$5,$6)',
        [mediaType, tmdbId, row.personId, row.role, row.characterName, row.order]
      );
    }

    const allowed = payload?.status === 'ok' ? 'ok' : 'empty';
    await client.query(
      'INSERT INTO tmdb_credits_sync (media_type, tmdb_id, status, last_error, fetched_at) ' +
      "VALUES ($1,$2,$3,NULL,now()) ON CONFLICT (media_type, tmdb_id) DO UPDATE SET " +
      'status=EXCLUDED.status, last_error=NULL, fetched_at=now()',
      [mediaType, tmdbId, allowed]
    );

    let slugs = [];
    if (creditsChanged) {
      slugs = (await client.query(
        "SELECT canonical_slug FROM movies WHERE catalog_state='ready' AND (" +
        '(tmdb_media_type=$1 AND tmdb_id=$2) OR ' +
        "(tmdb_id IS NULL AND tmdb_match_status='verified' AND tmdb_match_media_type=$1 AND tmdb_match_id=$2))",
        [mediaType, tmdbId]
      )).rows.map((row) => row.canonical_slug);
    }

    await client.query('COMMIT');
    return slugs;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Record a failed fetch. movie_credits rows from the last successful fetch are
 * left untouched, so a TMDB outage degrades the cast strip to stale rather than
 * empty — same as recordTmdbRecommendations's error branch.
 */
export async function recordTmdbCreditsFailure(mediaType, tmdbId, status, message) {
  const allowed = status === 'not_found' ? 'not_found' : 'error';
  await pool.query(
    'INSERT INTO tmdb_credits_sync (media_type, tmdb_id, status, last_error, fetched_at) ' +
    "VALUES ($1,$2,$3,$4,now()) ON CONFLICT (media_type, tmdb_id) DO UPDATE SET " +
    'status=EXCLUDED.status, last_error=EXCLUDED.last_error, fetched_at=now()',
    [mediaType, tmdbId, allowed, String(message || 'unknown error').slice(0, 500)]
  );
}

/**
 * Ready catalog rows with a verified TMDB identity whose reviews are missing or
 * due. Same identity rule as `creditIdentity`: provider tmdb_id, else a
 * cast-verified match, never a guessed lookup id. Never-fetched rows first,
 * then oldest check. `reviews_next_retry_at` is the only gate, so a failed
 * fetch waits out the retry window without losing its place in the queue.
 */
export async function listTmdbReviewCandidates(limit = config.tmdbReviewsLimit) {
  const result = await pool.query(
    'SELECT id, canonical_slug, media_type, tmdb_id, year FROM (' +
    '  SELECT m.id, m.canonical_slug, m.year, m.tmdb_media_type AS media_type, m.tmdb_id, ' +
    '         m.reviews_checked_at, m.reviews_next_retry_at, m.catalog_sort_at FROM movies m ' +
    "  WHERE m.catalog_state='ready' AND m.tmdb_id IS NOT NULL AND m.tmdb_media_type IN ('movie','tv') " +
    '  UNION ALL ' +
    '  SELECT m.id, m.canonical_slug, m.year, m.tmdb_match_media_type, m.tmdb_match_id, ' +
    '         m.reviews_checked_at, m.reviews_next_retry_at, m.catalog_sort_at FROM movies m ' +
    "  WHERE m.catalog_state='ready' AND m.tmdb_id IS NULL AND m.tmdb_match_status='verified' " +
    "    AND m.tmdb_match_media_type IN ('movie','tv') AND m.tmdb_match_id > 0" +
    ') c ' +
    'WHERE c.reviews_next_retry_at IS NULL OR c.reviews_next_retry_at <= now() ' +
    'ORDER BY c.reviews_checked_at ASC NULLS FIRST, c.catalog_sort_at DESC NULLS LAST LIMIT $1',
    [Math.max(1, Math.floor(limit))]
  );
  return result.rows;
}

/**
 * Replace one catalog row's reviews with a fresh fetch, in one transaction:
 * upsert by tmdb_review_id, delete what TMDB no longer lists, then stamp the
 * checked/next-retry marks. An empty list still stamps them. Returns whether
 * the visible set changed, so the worker only invalidates real changes (the
 * time-decayed score alone does not count).
 */
export async function recordTmdbReviews(movieId, reviews, options = {}) {
  const refreshMs = options.refreshMs ?? config.tmdbReviewsRefreshMs;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      'SELECT tmdb_review_id, content_hash FROM movie_reviews WHERE movie_id=$1 FOR UPDATE',
      [movieId]
    );
    const before = new Map(existing.rows.map((row) => [row.tmdb_review_id, row.content_hash]));
    let changed = false;
    for (const review of reviews) {
      if (before.get(review.tmdbReviewId) !== review.contentHash) changed = true;
      await client.query(
        'INSERT INTO movie_reviews (movie_id, tmdb_review_id, author, author_username, rating, content, ' +
        'tmdb_created_at, tmdb_url, has_spoiler, score, content_hash, updated_at) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()) ' +
        'ON CONFLICT (movie_id, tmdb_review_id) DO UPDATE SET ' +
        'author=EXCLUDED.author, author_username=EXCLUDED.author_username, rating=EXCLUDED.rating, ' +
        'content=EXCLUDED.content, tmdb_created_at=EXCLUDED.tmdb_created_at, tmdb_url=EXCLUDED.tmdb_url, ' +
        'has_spoiler=EXCLUDED.has_spoiler, score=EXCLUDED.score, content_hash=EXCLUDED.content_hash, updated_at=now()',
        [
          movieId, review.tmdbReviewId, review.author, review.authorUsername, review.rating,
          review.content, review.createdAt, review.url, review.hasSpoiler, review.score, review.contentHash
        ]
      );
    }
    const keep = reviews.map((review) => review.tmdbReviewId);
    const removed = await client.query(
      'DELETE FROM movie_reviews WHERE movie_id=$1 AND NOT (tmdb_review_id = ANY($2::text[]))',
      [movieId, keep]
    );
    if (removed.rowCount) changed = true;
    await client.query(
      'UPDATE movies SET reviews_checked_at=now(), ' +
      "reviews_next_retry_at=now() + ($2::bigint * interval '1 millisecond') WHERE id=$1",
      [movieId, refreshMs]
    );
    await client.query('COMMIT');
    return { changed, count: reviews.length };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * A failed fetch: keep the stored reviews (stale beats empty) and only push
 * the next attempt out by the retry window. reviews_checked_at is untouched.
 */
export async function recordTmdbReviewsFailure(movieId, options = {}) {
  const retryMs = options.retryMs ?? config.tmdbReviewsRetryMs;
  await pool.query(
    "UPDATE movies SET reviews_next_retry_at=now() + ($2::bigint * interval '1 millisecond') WHERE id=$1",
    [movieId, retryMs]
  );
}

const SHORT_OVERVIEW_SQL =
  // The cheap test runs first: the regexp over every overview took 3.6 s (live catalog, 2026-12-23), this 0.3 s.
  "CASE WHEN length(coalesce(m.overview,'')) < 120 OR m.overview LIKE '%Phim chưa có nội dung%' " +
  "THEN length(btrim(regexp_replace(coalesce(m.overview,''), '<[^>]*>|&nbsp;|\\s+', ' ', 'g'))) < " + DESCRIPTION_MIN_CHARS +
  ' ELSE false END';

/**
 * TMDB identities of ready rows without a real provider description, whose own text is due: never
 * tried first, then fewest failures, newest titles first. Same identity rule as `creditIdentity`. One
 * entry per identity with every slug that shows it (a series has one row per season).
 */
export async function listTmdbDescriptionCandidates(limit = config.tmdbDescriptionsLimit) {
  const result = await pool.query(
    'SELECT c.media_type, c.tmdb_id, array_agg(c.canonical_slug ORDER BY c.canonical_slug) AS slugs, ' +
    '  (array_agg(c.title ORDER BY c.canonical_slug))[1] AS title, ' +
    '  (array_agg(c.original_title ORDER BY c.canonical_slug))[1] AS original_title, min(c.year) AS year FROM (' +
    '  SELECT m.canonical_slug, m.title, m.original_title, m.year, m.catalog_sort_at, ' +
    '         CASE WHEN m.tmdb_id IS NOT NULL THEN m.tmdb_media_type ELSE m.tmdb_match_media_type END AS media_type, ' +
    '         CASE WHEN m.tmdb_id IS NOT NULL THEN m.tmdb_id ELSE m.tmdb_match_id END AS tmdb_id ' +
    "  FROM movies m WHERE m.catalog_state='ready' " +
    "    AND (m.tmdb_id IS NOT NULL OR (m.tmdb_match_status='verified' AND m.tmdb_match_id > 0)) " +
    '    AND ' + SHORT_OVERVIEW_SQL +
    ') c LEFT JOIN tmdb_descriptions d ON d.media_type=c.media_type AND d.tmdb_id=c.tmdb_id ' +
    "WHERE c.media_type IN ('movie','tv') AND (d.tmdb_id IS NULL OR (d.status <> 'ok' AND d.next_retry_at <= now())) " +
    'GROUP BY c.media_type, c.tmdb_id, d.failures ' +
    'ORDER BY d.failures ASC NULLS FIRST, max(c.catalog_sort_at) DESC NULLS LAST, c.tmdb_id LIMIT $1',
    [Math.max(1, Math.floor(limit))]
  );
  return result.rows;
}

/** Store the outcome of one identity: an `ok` text is final, `empty` and `not_found` are asked again after refreshMs. */
export async function recordTmdbDescription(identity, result, options = {}) {
  const refreshMs = options.refreshMs ?? config.tmdbDescriptionsRefreshMs;
  await pool.query(
    'INSERT INTO tmdb_descriptions (media_type, tmdb_id, status, content, origin, source_language, model, next_retry_at) ' +
    "VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $3='ok' THEN NULL ELSE now() + ($8::bigint * interval '1 millisecond') END) " +
    'ON CONFLICT (media_type, tmdb_id) DO UPDATE SET status=EXCLUDED.status, content=EXCLUDED.content, ' +
    'origin=EXCLUDED.origin, source_language=EXCLUDED.source_language, model=EXCLUDED.model, failures=0, ' +
    'last_error=NULL, checked_at=now(), next_retry_at=EXCLUDED.next_retry_at',
    [
      identity.mediaType, identity.tmdbId, result.status, result.content ?? null, result.origin ?? null,
      result.language ?? null, result.model ?? null, refreshMs
    ]
  );
}

/** A failed attempt waits retryMs, doubling per failure in a row (at most 128 times). Never touches a stored text. */
export async function recordTmdbDescriptionFailure(identity, message, options = {}) {
  const retryMs = options.retryMs ?? config.tmdbDescriptionsRetryMs;
  await pool.query(
    'INSERT INTO tmdb_descriptions AS d (media_type, tmdb_id, status, failures, last_error, next_retry_at) ' +
    "VALUES ($1,$2,'error',1,$3, now() + ($4::bigint * interval '1 millisecond')) " +
    "ON CONFLICT (media_type, tmdb_id) DO UPDATE SET status='error', failures=d.failures+1, " +
    'last_error=EXCLUDED.last_error, checked_at=now(), ' +
    "next_retry_at=now() + ($4::bigint * interval '1 millisecond') * power(2, least(d.failures, 7)) " +
    "WHERE d.status <> 'ok'",
    [identity.mediaType, identity.tmdbId, String(message || 'failed').slice(0, 300), retryMs]
  );
}

/** Stored descriptions of the given identities as Map<'movie:123', text>. */
export async function tmdbDescriptionsFor(identities) {
  if (!identities.length) return new Map();
  const result = await pool.query(
    'SELECT d.media_type, d.tmdb_id, d.content FROM tmdb_descriptions d ' +
    'JOIN unnest($1::text[], $2::bigint[]) AS wanted(media_type, tmdb_id) USING (media_type, tmdb_id) ' +
    "WHERE d.status='ok'",
    [identities.map((identity) => identity.mediaType), identities.map((identity) => identity.tmdbId)]
  );
  return new Map(result.rows.map((row) => [row.media_type + ':' + row.tmdb_id, row.content]));
}

// A score's place on the verdict scale: 4.5 is halfway through level 4. NULL without a score.
const verdictPlaceSql = (score, marks) => '(CASE ' + [4, 3, 2, 1, 0].map((step) =>
  'WHEN ' + score + ' >= ' + marks[step] + ' THEN ' + (step + 1) + ' + (' + score + ' - ' + marks[step] + ')::numeric / ' + (marks[step + 1] - marks[step])
).join(' ') + ' WHEN ' + score + ' IS NOT NULL THEN 1 END)';
// IMDb counts for one half, Rotten Tomatoes (critics and audience together) for the other; one side alone decides.
const VERDICT_SCORE_SQL =
  '(SELECT avg(place) FROM (VALUES (' + verdictPlaceSql('max(t.imdb)', SCORE_MARKS.imdb) + '), ' +
  '((SELECT avg(half) FROM (VALUES (' + verdictPlaceSql('max(t.critics)', SCORE_MARKS.critics) + '), (' +
  verdictPlaceSql('max(t.audience)', SCORE_MARKS.audience) + ')) halves(half)))) places(place))';
// CASE, because least() skips NULL: a title without a score would become level 5.
const VERDICT_LEVEL_SQL = 'CASE WHEN d.score IS NOT NULL THEN least(5, floor(d.score))::int END';

/**
 * TMDB identities whose review summary is due, newest titles first, with the reviews the model may read:
 * never summarised, a failed attempt whose wait is over, or a stored one past its refresh time whose verdict
 * level changed or whose reviews at least doubled. Same identity rule as `creditIdentity`; one entry per
 * identity with every slug that shows it. Reviews flagged as spoilers never count, nor do reviews
 * fetched before the row's identity last changed (or due again since an undo): they may be of another title. 0.4 s on the live catalog.
 */
export async function listReviewSummaryCandidates(limit = config.reviewSummaryLimit) {
  const due = await pool.query(
    'WITH titles AS (' +
    '  SELECT m.id, m.canonical_slug, m.title, m.original_title, m.year, m.genres, m.catalog_sort_at, m.reviews_checked_at, ' +
    '         CASE WHEN m.tmdb_id IS NOT NULL THEN m.tmdb_media_type ELSE m.tmdb_match_media_type END AS media_type, ' +
    '         CASE WHEN m.tmdb_id IS NOT NULL THEN m.tmdb_id ELSE m.tmdb_match_id END AS tmdb_id, ' +
    "         CASE WHEN m.ratings->>'imdb' ~ '^[0-9]+([.][0-9]+)?$' THEN nullif((m.ratings->>'imdb')::numeric, 0) END AS imdb, " +
    '         nullif(m.mdblist_tomatoes, 0) AS critics, nullif(m.mdblist_audience, 0) AS audience ' +
    "  FROM movies m WHERE m.catalog_state='ready' " +
    "    AND (m.tmdb_id IS NOT NULL OR (m.tmdb_match_status='verified' AND m.tmdb_match_id > 0))" +
    '), texts AS (' +
    '  SELECT media_type, tmdb_id, count(*)::int AS review_count, array_agg(DISTINCT movie_id) AS movie_ids FROM (' +
    '    SELECT DISTINCT ON (t.media_type, t.tmdb_id, r.tmdb_review_id) t.media_type, t.tmdb_id, r.movie_id, length(r.content) AS chars ' +
    '    FROM titles t JOIN movie_reviews r ON r.movie_id=t.id ' +
    "    WHERE t.media_type IN ('movie','tv') AND NOT r.has_spoiler AND NOT EXISTS (" +
    "      SELECT 1 FROM tmdb_identity_changes c WHERE c.movie_id=t.id AND c.kind IN ('assign','merge') " +
    "        AND greatest(c.created_at, c.undone_at) > coalesce(t.reviews_checked_at, '-infinity'))" +
    '  ) distinct_reviews GROUP BY 1, 2 HAVING sum(chars) >= $2' +
    '), scored AS (' +
    '  SELECT t.media_type, t.tmdb_id, x.review_count, x.movie_ids, ' +
    '         array_agg(t.canonical_slug ORDER BY t.canonical_slug) AS slugs, ' +
    '         (array_agg(t.title ORDER BY t.canonical_slug))[1] AS title, ' +
    '         (array_agg(t.original_title ORDER BY t.canonical_slug))[1] AS original_title, ' +
    '         (array_agg(t.genres ORDER BY t.canonical_slug))[1] AS genres, ' +
    '         max(t.year) AS year, max(t.catalog_sort_at) AS sort_at, ' + VERDICT_SCORE_SQL + ' AS score ' +
    '  FROM titles t JOIN texts x USING (media_type, tmdb_id) GROUP BY t.media_type, t.tmdb_id, x.review_count, x.movie_ids' +
    '), leveled AS (SELECT d.*, ' + VERDICT_LEVEL_SQL + ' AS level FROM scored d) ' +
    'SELECT l.media_type, l.tmdb_id, l.review_count, l.movie_ids, l.slugs, l.title, l.original_title, l.genres, l.year, l.level ' +
    'FROM leveled l LEFT JOIN movie_review_summaries s ON s.media_type=l.media_type AND s.tmdb_id=l.tmdb_id ' +
    'WHERE s.tmdb_id IS NULL OR (s.next_retry_at <= now() AND ' +
    '  (s.why IS NULL OR s.level IS DISTINCT FROM l.level OR l.review_count >= 2 * s.review_count)) ' +
    'ORDER BY l.year DESC NULLS LAST, l.sort_at DESC NULLS LAST, l.tmdb_id LIMIT $1',
    [Math.max(1, Math.floor(limit)), SUMMARY_MIN_SOURCE_CHARS]
  );
  if (!due.rows.length) return [];
  const reviews = await pool.query(
    'SELECT movie_id, tmdb_review_id, rating, score, content FROM movie_reviews WHERE movie_id = ANY($1::uuid[]) AND NOT has_spoiler',
    [due.rows.flatMap((row) => row.movie_ids)]
  );
  return due.rows.map(({ movie_ids: movieIds, ...row }) => {
    // Every season of a series stores the same reviews.
    const own = new Map(reviews.rows.filter((review) => movieIds.includes(review.movie_id)).map((review) => [review.tmdb_review_id, review]));
    return { ...row, genres: (row.genres ?? []).map((genre) => genre?.name).filter(Boolean), reviews: [...own.values()] };
  });
}

/** Store one summary with the verdict level and review count it was written from. */
export async function recordReviewSummary(identity, summary, options = {}) {
  await pool.query(
    'INSERT INTO movie_review_summaries (media_type, tmdb_id, level, why, watch_if, skip_if, know_before, review_count, model, summarized_at, next_retry_at) ' +
    "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now(), now() + ($10::bigint * interval '1 millisecond')) " +
    'ON CONFLICT (media_type, tmdb_id) DO UPDATE SET level=EXCLUDED.level, why=EXCLUDED.why, watch_if=EXCLUDED.watch_if, ' +
    'skip_if=EXCLUDED.skip_if, know_before=EXCLUDED.know_before, review_count=EXCLUDED.review_count, model=EXCLUDED.model, ' +
    'failures=0, last_error=NULL, summarized_at=now(), next_retry_at=EXCLUDED.next_retry_at',
    [
      identity.mediaType, identity.tmdbId, summary.level ?? null, summary.why, summary.watchIf, summary.skipIf,
      summary.knowBefore ?? null, summary.reviewCount, summary.model ?? null, options.refreshMs ?? config.reviewSummaryRefreshMs
    ]
  );
}

/** A failed attempt waits retryMs, doubling per failure in a row (at most 16 times). A stored summary stays. */
export async function recordReviewSummaryFailure(identity, message, options = {}) {
  await pool.query(
    'INSERT INTO movie_review_summaries AS s (media_type, tmdb_id, failures, last_error, next_retry_at) ' +
    "VALUES ($1,$2,1,$3, now() + ($4::bigint * interval '1 millisecond')) " +
    'ON CONFLICT (media_type, tmdb_id) DO UPDATE SET failures=s.failures+1, last_error=EXCLUDED.last_error, ' +
    "next_retry_at=now() + ($4::bigint * interval '1 millisecond') * power(2, least(s.failures, 4))",
    [identity.mediaType, identity.tmdbId, String(message || 'failed').slice(0, 300), options.retryMs ?? config.reviewSummaryRetryMs]
  );
}

/** The stored summary of one identity, or null. */
export async function reviewSummaryFor(mediaType, tmdbId) {
  const result = await pool.query(
    'SELECT level, why, watch_if, skip_if, know_before FROM movie_review_summaries WHERE media_type=$1 AND tmdb_id=$2 AND why IS NOT NULL',
    [mediaType, tmdbId]
  );
  return result.rows[0] ?? null;
}

/**
 * Rows with no provider tmdb_id whose cast could corroborate a TMDB title.
 * Never-checked rows first, newest first. 'verified' is final; 'none' and
 * 'unverifiable' come back after the refresh window while the row is new
 * (RETRY_WORTH_SQL), 'error' after the retry one.
 */
export async function listTmdbMatchCandidates(limit = config.tmdbMatchLimit) {
  const result = await pool.query(
    'SELECT id, canonical_slug, original_title, media_type, year, actors FROM movies ' +
    "WHERE catalog_state='ready' AND tmdb_id IS NULL " +
    "  AND COALESCE(original_title,'') <> '' " +
    "  AND jsonb_typeof(actors)='array' AND jsonb_array_length(actors) >= 2 " +
    "  AND COALESCE(countries->0->>'slug','') <> ALL($1::text[]) " +
    '  AND (tmdb_match_status IS NULL ' +
    "    OR (tmdb_match_status IN ('none','unverifiable') " +
    "        AND tmdb_match_checked_at < now() - ($2::bigint * interval '1 millisecond') AND " + RETRY_WORTH_SQL + ') ' +
    "    OR (tmdb_match_status='error' " +
    "        AND tmdb_match_checked_at < now() - ($3::bigint * interval '1 millisecond'))) " +
    'ORDER BY (tmdb_match_status IS NULL) DESC, catalog_sort_at DESC NULLS LAST LIMIT $4',
    [
      config.tmdbMatchSkipCountries,
      config.tmdbMatchRefreshMs,
      config.tmdbMatchRetryMs,
      Math.max(1, Math.floor(limit))
    ]
  );
  return result.rows;
}

/**
 * Store one verdict. Writes tmdb_match_* only: tmdb_id and tmdb_identity_status
 * stay untouched so TMDB artwork can never replace catalog images through this.
 */
export async function recordTmdbMatch(movieId, verdict) {
  const status = ['verified', 'none', 'unverifiable'].includes(verdict?.status) ? verdict.status : 'error';
  const match = status === 'verified' ? verdict.match : null;
  const updated = await pool.query(
    'UPDATE movies SET tmdb_match_status=$2, tmdb_match_id=$3, tmdb_match_media_type=$4, ' +
    'tmdb_match_evidence=$5::jsonb, tmdb_match_checked_at=now() ' +
    'WHERE id=$1 RETURNING canonical_slug',
    [
      movieId,
      status,
      match?.tmdbId ?? null,
      match?.mediaType ?? null,
      verdict?.evidence == null ? null : JSON.stringify(verdict.evidence)
    ]
  );
  return updated.rows[0] || null;
}

/** A failed lookup keeps any previous verified match; only the check time moves. */
export async function recordTmdbMatchFailure(movieId, message) {
  await pool.query(
    "UPDATE movies SET tmdb_match_status=CASE WHEN tmdb_match_status='verified' THEN 'verified' ELSE 'error' END, " +
    'tmdb_match_evidence=CASE WHEN tmdb_match_status=\'verified\' THEN tmdb_match_evidence ' +
    'ELSE jsonb_build_object(\'error\', $2::text) END, ' +
    'tmdb_match_checked_at=now() WHERE id=$1',
    [movieId, String(message || 'unknown error').slice(0, 500)]
  );
}

/**
 * Overwrite a guessed tmdb_lookup_id that a cast-verified match contradicts.
 *
 * Only rows whose MDBList lookup actually used the guess (no tmdb_id, no
 * imdb_id) lose their stored score and get re-queued: a wrong Rotten Tomatoes
 * score is worse than none. Rows with an imdb_id keep their score because the
 * guess never fed it. Non-conflicting rows are left alone to save MDBList budget.
 * Bounded per call so a large first run spreads over several cycles.
 */
export async function correctGuessedLookupIds(limit = 200) {
  const result = await pool.query(
    'WITH todo AS (' +
    '  SELECT id FROM movies ' +
    "  WHERE catalog_state='ready' AND tmdb_id IS NULL AND tmdb_match_status='verified' " +
    "    AND tmdb_lookup_status='matched' AND tmdb_lookup_id IS NOT NULL " +
    '    AND tmdb_lookup_id::bigint <> tmdb_match_id ' +
    "    AND (tmdb_match_media_type='movie') = (media_type='movie') " +
    '  ORDER BY catalog_sort_at DESC NULLS LAST LIMIT $1' +
    ') ' +
    'UPDATE movies m SET tmdb_lookup_id=m.tmdb_match_id, ' +
    "  mdblist_status=CASE WHEN COALESCE(m.imdb_id,'')='' THEN 'none' ELSE m.mdblist_status END, " +
    "  mdblist_checked_at=CASE WHEN COALESCE(m.imdb_id,'')='' THEN NULL ELSE m.mdblist_checked_at END, " +
    "  mdblist_tomatoes=CASE WHEN COALESCE(m.imdb_id,'')='' THEN NULL ELSE m.mdblist_tomatoes END, " +
    "  mdblist_audience=CASE WHEN COALESCE(m.imdb_id,'')='' THEN NULL ELSE m.mdblist_audience END, " +
    '  updated_at=now() ' +
    'FROM todo WHERE m.id=todo.id RETURNING m.canonical_slug',
    [Math.max(1, Math.floor(limit))]
  );
  return result.rows.map((row) => row.canonical_slug);
}

export async function findPersonBySlug(slug) {
  const result = await pool.query('SELECT * FROM people WHERE slug=$1 LIMIT 1', [slug]);
  return result.rows[0] || null;
}

export async function creditsForMovie(mediaType, tmdbId) {
  const result = await pool.query(
    'SELECT p.name, p.slug, p.profile_asset_id, c.role, c.character_name, c.ord ' +
    'FROM movie_credits c JOIN people p ON p.id=c.person_id ' +
    'WHERE c.media_type=$1 AND c.tmdb_id=$2 ' +
    'ORDER BY c.role ASC, c.ord ASC',
    [mediaType, tmdbId]
  );
  return result.rows;
}

/**
 * Catalog rows credited to one person, one row per TMDB identity (a series
 * resolves to its latest season) — the same DISTINCT ON shape
 * rankedRecommendationRows uses, so a 6-season series doesn't repeat six times
 * on the person page. imagePresent/playableSourceExists are declared later in
 * this module but hoisted, same as elsewhere here.
 */
export async function listPersonMovies(personId, options = {}) {
  const role = options.role === 'cast' || options.role === 'director' ? options.role : 'all';
  const requestedPage = Math.max(1, Math.floor(Number(options.page) || 1));
  const limit = Math.min(64, Math.max(1, Number(options.limit) || 24));

  const values = [personId];
  let roleFilter = '';
  if (role !== 'all') {
    values.push(role);
    roleFilter = ' AND c.role=$2';
  }

  // Two equijoins instead of one OR join so each keeps its index: provider
  // identities (tmdb_id) and cast-verified matches on rows that have none. Only narrow columns
  // travel through the dedupe and sort; the full row is joined for the page alone.
  const narrow = 'm.id, m.tmdb_season_number, m.catalog_sort_at, m.year, m.canonical_slug';
  const hits =
    'WITH joined AS (' +
    '  SELECT c.media_type AS credit_media_type, c.tmdb_id AS credit_tmdb_id, ' + narrow + ' FROM movie_credits c ' +
    '  JOIN movies m ON m.tmdb_id=c.tmdb_id AND m.tmdb_media_type=c.media_type ' +
    '  WHERE c.person_id=$1' + roleFilter +
    "    AND m.catalog_state='ready' AND m.canonical_slug<>'' " +
    '    AND ' + imagePresent('m') + ' AND ' + playableSourceExists('m') +
    '  UNION ALL ' +
    '  SELECT c.media_type, c.tmdb_id, ' + narrow + ' FROM movie_credits c ' +
    "  JOIN movies m ON m.tmdb_match_status='verified' AND m.tmdb_id IS NULL " +
    '    AND m.tmdb_match_id=c.tmdb_id AND m.tmdb_match_media_type=c.media_type ' +
    '  WHERE c.person_id=$1' + roleFilter +
    "    AND m.catalog_state='ready' AND m.canonical_slug<>'' " +
    '    AND ' + imagePresent('m') + ' AND ' + playableSourceExists('m') +
    '), hits AS (' +
    '  SELECT DISTINCT ON (credit_media_type, credit_tmdb_id) * FROM joined ' +
    '  ORDER BY credit_media_type, credit_tmdb_id, tmdb_season_number DESC NULLS LAST, ' +
    '    catalog_sort_at DESC NULLS LAST' +
    ') ';

  // One query for every page: `total` counts the hits once, and the page's OFFSET is clamped in SQL
  // to the last page, so a page past the end costs no extra round trip (it used to count again and
  // query a third time). An empty list still yields one row (LEFT JOIN) that carries the total 0.
  // Two texts only (with or without the role filter), so it runs as a prepared statement: planning
  // took ~1.7 ms of a 0.2 ms query, and the generic plan is no slower for the most credited person.
  const limitParam = '$' + (values.length + 1);
  const offsetParam = '$' + (values.length + 2);
  const result = await queryPrepared(
    hits + ', total AS (SELECT count(*)::integer AS n FROM hits), ' +
    'paged AS (SELECT h.credit_media_type, h.credit_tmdb_id, h.id, h.catalog_sort_at, h.year, h.canonical_slug ' +
    'FROM total CROSS JOIN LATERAL (SELECT * FROM hits ORDER BY ' + LIST_ORDER_SQL +
    ' LIMIT ' + limitParam + '::integer OFFSET LEAST(' + offsetParam + '::integer, ' +
    'GREATEST(total.n - 1, 0) / ' + limitParam + '::integer * ' + limitParam + '::integer)) h) ' +
    'SELECT total.n AS person_total, paged.credit_media_type, paged.credit_tmdb_id, ' + cardColumnsSql('m') + ' ' +
    'FROM total LEFT JOIN (paged JOIN movies m ON m.id = paged.id) ON true ' +
    'ORDER BY paged.catalog_sort_at DESC NULLS LAST, paged.year DESC NULLS LAST, paged.canonical_slug ASC',
    [...values, limit, (requestedPage - 1) * limit]
  );
  const totalItems = Number(result.rows[0]?.person_total) || 0;
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(totalItems / limit)));
  const totalPages = Math.max(1, Math.ceil(totalItems / limit));
  const rows = result.rows.filter((row) => row.id != null).map(({ person_total: _total, ...row }) => row);
  return { rows, page, limit, totalItems, totalPages };
}

export async function recordTmdbImageFallback(movieId, match) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const thumbAssetId = await ensureImageAsset(client, match.thumbSourceUrl);
    const posterAssetId = await ensureImageAsset(client, match.posterSourceUrl);
    // tmdb_id stays NULL on purpose: a title guess must never feed identity
    // resolution, or a bad match could merge two unrelated titles.
    const result = await client.query(
      'UPDATE movies SET tmdb_thumb_asset_id=$2, tmdb_poster_asset_id=$3, ' +
      "tmdb_image_fallback_status='matched', tmdb_image_fallback_id=$4, " +
      'tmdb_image_fallback_checked_at=now(), updated_at=now() WHERE id=$1 RETURNING *',
      [movieId, thumbAssetId, posterAssetId, match.tmdbId]
    );
    await client.query('COMMIT');
    return result.rows[0] || null;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function recordTmdbImageFallbackMiss(movieId, status) {
  const allowed = status === 'ambiguous' || status === 'error' ? status : 'unmatched';
  const result = await pool.query(
    'UPDATE movies SET tmdb_image_fallback_status=$2, tmdb_image_fallback_checked_at=now() ' +
    'WHERE id=$1 RETURNING *',
    [movieId, allowed]
  );
  return result.rows[0] || null;
}

function utcDay() {
  return "(now() AT TIME ZONE 'utc')::date";
}

/**
 * "Due for an MDBList re-check" predicate shared by all candidate queries.
 * Params: $2 refresh-new, $3 miss retry, $4 error retry, $6 refresh-mid, $7 refresh-old,
 * $8/$9/$10 new-title miss retry (fresh/mid/new age band), $11 new window days,
 * $12 current year, $13/$14 fresh/mid age band limits in days
 * ($1 and $5 are each query's own cursor/slugs and limit).
 * Matched rows refresh faster while the title is new: age counts from
 * catalog_sort_at, falling back to a January 1 of `year`, then to 'old'.
 * A "new" title for the miss retry is judged on created_at (catalog_sort_at moves
 * whenever a provider edits an old film) and a year no older than last year. A NULL
 * year is never new: COALESCE turns the unknown comparison into false, so such
 * rows keep the flat $3 cadence.
 */
const MDBLIST_AGE_SQL = 'COALESCE(catalog_sort_at, CASE WHEN year BETWEEN 1800 AND 2200 ' +
  "THEN make_timestamptz(year, 1, 1, 0, 0, 0, 'UTC') END)";
const MDBLIST_IS_NEW_SQL = "COALESCE(created_at >= now() - ($11::int * interval '1 day') AND year >= $12::int - 1, false)";
const MDBLIST_NEW_MISS_MS_SQL =
  "(CASE WHEN created_at >= now() - ($13::int * interval '1 day') THEN $8::bigint " +
  "      WHEN created_at >= now() - ($14::int * interval '1 day') THEN $9::bigint " +
  '      ELSE $10::bigint END)';
// Must stay in step with lookupIdentity in mdblistRatingsSync.js.
const MDBLIST_VALID_ID_SQL = "(tmdb_id > 0 OR imdb_id::text ~ '^tt[0-9]{7,}$' OR tmdb_lookup_id::text ~ '^[1-9][0-9]*$')";
// Cadence of a matched row by title age; also the upper bound for a new one missing a score,
// so such a row is never retried slower than before the age-band retry existed.
const MDBLIST_MATCHED_AGE_MS_SQL =
  '(CASE WHEN ' + MDBLIST_AGE_SQL + " >= now() - interval '90 days' THEN $2::bigint " +
  '      WHEN ' + MDBLIST_AGE_SQL + " >= now() - interval '2 years' THEN $6::bigint " +
  '      ELSE $7::bigint END)';
export const MDBLIST_DUE_SQL =
  '(mdblist_checked_at IS NULL ' +
  "  OR (mdblist_status = 'matched' AND mdblist_checked_at < now() - (" +
  '    CASE WHEN ' + MDBLIST_IS_NEW_SQL + ' AND ((mdblist_tomatoes IS NULL) <> (mdblist_audience IS NULL)) ' +
  '         THEN LEAST(' + MDBLIST_NEW_MISS_MS_SQL + ', ' + MDBLIST_MATCHED_AGE_MS_SQL + ') ' +
  '         ELSE ' + MDBLIST_MATCHED_AGE_MS_SQL + ' END) * interval \'1 millisecond\')' +
  "  OR (mdblist_status = 'unmatched' AND mdblist_checked_at < now() - (" +
  '    CASE WHEN ' + MDBLIST_IS_NEW_SQL + ' THEN ' + MDBLIST_NEW_MISS_MS_SQL +
  "         ELSE $3::bigint END) * interval '1 millisecond') " +
  "  OR (mdblist_status = 'no-id' AND (" + MDBLIST_VALID_ID_SQL +
  "       OR mdblist_checked_at < now() - ($3::bigint * interval '1 millisecond'))) " +
  "  OR (mdblist_status IN ('partial', 'error') AND mdblist_checked_at < now() - ($4::bigint * interval '1 millisecond')))";

export function mdblistDueParams(limit, year = new Date().getUTCFullYear()) {
  return [
    config.mdblistRefreshNewMs,
    config.mdblistMissRetryMs,
    config.mdblistErrorRetryMs,
    Math.max(1, Math.floor(limit)),
    config.mdblistRefreshMs,
    config.mdblistRefreshOldMs,
    config.mdblistMissRetryFreshMs,
    config.mdblistMissRetryMidMs,
    config.mdblistMissRetryNewMs,
    config.mdblistNewWindowDays,
    year,
    config.mdblistMissRetryFreshDays,
    config.mdblistMissRetryMidDays
  ];
}

/** Walkable rows (new or past their retry/refresh time) the backfill has not reached yet. */
export async function countMdblistOverdue() {
  const result = await pool.query(
    "SELECT count(*)::int AS n FROM movies WHERE catalog_state = 'ready' " +
    'AND (tmdb_id IS NOT NULL OR imdb_id IS NOT NULL OR tmdb_lookup_id IS NOT NULL) ' +
    'AND $1::text IS NOT NULL AND $5::int > 0 AND ' + MDBLIST_DUE_SQL,
    ['', ...mdblistDueParams(1)]
  );
  return result.rows[0].n;
}

/** Visible catalog rows that are new or due for an MDBList re-check. */
export async function listMdblistRatingCandidates(slugs = [], limit = config.mdblistBatchLimit) {
  const ordered = [...new Set(slugs.filter(Boolean).map(String))];
  if (!ordered.length) return [];
  const result = await pool.query(
    'SELECT id, canonical_slug, media_type, tmdb_id, tmdb_media_type, imdb_id, ' +
    'tmdb_lookup_id, mdblist_status, mdblist_tomatoes, mdblist_audience FROM movies ' +
    "WHERE canonical_slug = ANY($1::text[]) AND catalog_state = 'ready' " +
    'AND ' + MDBLIST_DUE_SQL + ' ' +
    'ORDER BY array_position($1::text[], canonical_slug) LIMIT $5',
    [ordered, ...mdblistDueParams(limit)]
  );
  return result.rows;
}

/**
 * Catalog walk for the MDBList backfill: ordered by `id` past a cursor, only
 * ready rows that carry a tmdb/imdb id and are new or due for a re-check.
 * Independent of the visible surfaces so it can reach the deep catalog.
 */
export async function listMdblistBackfillCandidates(cursor = '', limit = config.mdblistBackfillBatchLimit) {
  const after = String(cursor || '').trim();
  const result = await pool.query(
    'SELECT id, canonical_slug, media_type, tmdb_id, tmdb_media_type, imdb_id, ' +
    'tmdb_lookup_id, mdblist_status, mdblist_tomatoes, mdblist_audience FROM movies ' +
    "WHERE catalog_state = 'ready' " +
    'AND (tmdb_id IS NOT NULL OR imdb_id IS NOT NULL OR tmdb_lookup_id IS NOT NULL) ' +
    'AND ($1 = \'\' OR id > $1::uuid) ' +
    'AND ' + MDBLIST_DUE_SQL + ' ' +
    'ORDER BY id LIMIT $5',
    [after, ...mdblistDueParams(limit)]
  );
  return result.rows;
}

/** Read the MDBList backfill checkpoint, creating an empty one on first run. */
export async function getMdblistBackfillCursor() {
  const result = await pool.query(
    "INSERT INTO crawl_checkpoints (provider, lane, next_page, next_cursor) VALUES ('mdblist','backfill',1,NULL) " +
    'ON CONFLICT (provider, lane) DO UPDATE SET provider = EXCLUDED.provider ' +
    'RETURNING next_cursor, completed_at',
    []
  );
  const row = result.rows[0] || {};
  return { cursor: row.next_cursor || '', completed: Boolean(row.completed_at) };
}

/**
 * Advance (or reset) the MDBList backfill checkpoint.
 *
 * `completed_at` is always cleared: the walk wraps instead of retiring, so a
 * value left over from the older terminating version must not park it forever.
 */
export async function saveMdblistBackfillCursor({ cursor, reset = false } = {}) {
  if (reset) {
    await pool.query(
      "UPDATE crawl_checkpoints SET next_cursor=NULL, completed_at=NULL, last_error=NULL, updated_at=now() " +
      "WHERE provider='mdblist' AND lane='backfill'"
    );
    return;
  }
  await pool.query(
    'UPDATE crawl_checkpoints SET next_cursor=$1, completed_at=NULL, last_success_at=now(), updated_at=now() ' +
    "WHERE provider='mdblist' AND lane='backfill'",
    [cursor || null]
  );
}

/**
 * Persist whichever MDBList sources completed. A failed source leaves its old
 * score untouched, while a successful response with no rating clears it.
 */
export async function recordMdblistResult(movieId, result) {
  const allowed = ['matched', 'partial', 'unmatched', 'error'].includes(result?.status)
    ? result.status : 'error';
  const updated = await pool.query(
    'UPDATE movies SET mdblist_status=$2, ' +
    'mdblist_tomatoes=CASE WHEN $3 THEN $4 ELSE mdblist_tomatoes END, ' +
    'mdblist_audience=CASE WHEN $5 THEN $6 ELSE mdblist_audience END, ' +
    'mdblist_checked_at=now(), ' +
    'updated_at=CASE WHEN $7 THEN now() ELSE updated_at END ' +
    'WHERE id=$1 RETURNING canonical_slug',
    [
      movieId,
      allowed,
      Boolean(result?.tomatoesAttempted),
      result?.tomatoes ?? null,
      Boolean(result?.audienceAttempted),
      result?.audience ?? null,
      Boolean(result?.changed)
    ]
  );
  return updated.rows[0] || null;
}

export async function recordMdblistMiss(movieId, status = 'no-id') {
  const allowed = status === 'no-id' ? status : 'error';
  const result = await pool.query(
    'UPDATE movies SET mdblist_status=$2, mdblist_checked_at=now() ' +
    'WHERE id=$1 RETURNING canonical_slug',
    [movieId, allowed]
  );
  return result.rows[0] || null;
}

/** Claim one or more MDBList HTTP requests from this key's UTC-day budget. */
/** Headroom kept back from the backfill; always strictly below the ceiling so a small budget never blocks it for good. */
export function mdblistEffectiveHeadroom(ceiling, headroom = config.mdblistBackfillHeadroom) {
  return Math.max(0, Math.min(Math.floor(headroom), Math.max(0, ceiling - 1)));
}

/**
 * `options.headroom` (backfill only) caps grants at ceiling - headroom and flags
 * `heldBack` when that cap is what refused the request. `ceiling` in the answer
 * is always the full one: a key found drained must be marked drained at the full
 * ceiling, or the visible-page pass would keep calling it.
 */
export async function reserveMdblistBudget(keyId, requested, options = {}) {
  const key = String(keyId || '').trim();
  const want = Math.max(0, Math.floor(requested));
  const ceiling = Math.max(0, config.mdblistDailyBudget - config.mdblistBudgetReserve);
  if (!key || !want || !ceiling) return { granted: 0, used: 0, ceiling };
  const cap = options.headroom ? ceiling - mdblistEffectiveHeadroom(ceiling) : ceiling;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO mdblist_budget (day, key_id, used) VALUES (' + utcDay() + ', $1, 0) ' +
      'ON CONFLICT (day, key_id) DO NOTHING',
      [key]
    );
    const locked = await client.query(
      'SELECT used FROM mdblist_budget WHERE day = ' + utcDay() + ' AND key_id = $1 FOR UPDATE',
      [key]
    );
    const used = Number(locked.rows[0]?.used ?? 0);
    const granted = Math.max(0, Math.min(want, cap - used));
    const heldBack = granted < want && cap < ceiling && ceiling - used >= want;
    if (granted > 0) {
      await client.query(
        'UPDATE mdblist_budget SET used=used+$2, updated_at=now() ' +
        'WHERE day = ' + utcDay() + ' AND key_id=$1',
        [key, granted]
      );
    }
    await client.query('COMMIT');
    return { granted, used: used + granted, ceiling, heldBack };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function recordProviderSuccess(provider, latencyMs, status = 200, parseFailures = 0) {
  const detailError = parseFailures > 0
    ? String(parseFailures) + ' provider detail/parse failures' : null;
  await pool.query(
    'INSERT INTO provider_health (' +
    'provider,last_success_at,last_latency_ms,last_http_status,consecutive_failures,' +
    'parse_failures,last_error) VALUES ($1,now(),$2,$3,0,$4,$5) ' +
    'ON CONFLICT (provider) DO UPDATE SET last_success_at=now(), ' +
    'last_latency_ms=$2,last_http_status=$3,consecutive_failures=0,' +
    'parse_failures=provider_health.parse_failures+$4,' +
    'last_error=$5,updated_at=now()',
    [provider, latencyMs, status, parseFailures, detailError]
  );
}

export async function recordProviderFailure(provider, error) {
  const status = Number(error?.status) || null;
  const schemaDrift = error?.name === 'ProviderSchemaError' ? 1 : 0;
  await pool.query(
    'INSERT INTO provider_health (' +
    'provider,last_failure_at,last_http_status,consecutive_failures,last_error,' +
    'schema_drift_failures) VALUES ($1,now(),$2,1,$3,$4) ' +
    'ON CONFLICT (provider) DO UPDATE SET last_failure_at=now(), ' +
    'last_http_status=$2,consecutive_failures=provider_health.consecutive_failures+1,' +
    'last_error=$3,schema_drift_failures=' +
    'provider_health.schema_drift_failures+$4,updated_at=now()',
    [provider, status, String(error?.message || error).slice(0, 1000), schemaDrift]
  );
}

export async function getCrawlCheckpoint(provider, lane, startPage) {
  const result = await pool.query(
    'INSERT INTO crawl_checkpoints (provider, lane, next_page) VALUES ($1,$2,$3) ' +
    'ON CONFLICT (provider, lane) DO UPDATE SET updated_at=now() ' +
    'RETURNING *',
    [provider, lane, startPage]
  );
  return result.rows[0];
}

/** Mark list-page sources as seen now, including ones whose detail fetch was skipped. */
export async function touchSourcesSeen(provider, slugs) {
  const list = [...new Set(slugs.filter(Boolean))];
  if (!list.length) return 0;
  const result = await pool.query(
    'UPDATE movie_provider_sources SET last_seen_at=now() WHERE provider=$1 AND provider_slug = ANY($2::text[])',
    [provider, list]
  );
  return result.rowCount;
}

/** Restart a completed backfill walk when it is older than `olderThanMs`. Returns true if reset. */
export async function resetCompletedCheckpoint(provider, lane, startPage, olderThanMs) {
  const result = await pool.query(
    'UPDATE crawl_checkpoints SET next_page=$3, completed_at=NULL, last_page_hash=NULL, updated_at=now() ' +
    "WHERE provider=$1 AND lane=$2 AND completed_at IS NOT NULL " +
    "AND completed_at < now() - ($4::bigint * interval '1 millisecond')",
    [provider, lane, startPage, olderThanMs]
  );
  return result.rowCount > 0;
}

/** Oldest-first available sources whose last successful detail upsert is past the cutoff. */
export async function listStaleSources(providers, olderThanMs, limit) {
  if (!providers.length) return [];
  const result = await pool.query(
    'SELECT id, movie_id, provider, provider_slug, not_found_count, first_not_found_at FROM movie_provider_sources ' +
    'WHERE availability AND provider = ANY($1::text[]) ' +
    "AND last_success_at < now() - ($2::bigint * interval '1 millisecond') " +
    'AND (stale_next_check_at IS NULL OR stale_next_check_at <= now()) ' +
    'ORDER BY last_success_at ASC LIMIT $3',
    [providers, olderThanMs, Math.max(1, Math.floor(limit))]
  );
  return result.rows;
}

/** The provider's list has shown the source since its first 404: the title is not gone, its detail is broken. */
export const LISTED_SINCE_404_SQL = 'COALESCE(last_seen_at > first_not_found_at, false)';

/**
 * Record a 404 for a stale source. Returns the new state; `confirmed` is true when
 * two 404s are at least `minGapMs` apart. `listed`: the list has shown it since the first one, so this
 * 404 starts a new pair (else a title listed once more before it was taken down would stay for ever).
 * Does not touch availability.
 */
export async function recordSourceNotFound(id, minGapMs) {
  const result = await pool.query(
    'WITH seen AS (SELECT id, ' + LISTED_SINCE_404_SQL + ' AS listed FROM movie_provider_sources WHERE id=$1 FOR UPDATE) ' +
    'UPDATE movie_provider_sources s SET last_failure_at=now(), ' +
    'not_found_count = CASE WHEN listed THEN 1 ELSE LEAST(not_found_count + 1, 32000) END, ' +
    'first_not_found_at = CASE WHEN listed THEN now() ELSE COALESCE(first_not_found_at, now()) END ' +
    'FROM seen WHERE s.id=seen.id RETURNING not_found_count, first_not_found_at, listed, ' +
    "(not_found_count >= 2 AND first_not_found_at <= now() - ($2::bigint * interval '1 millisecond')) AS confirmed",
    [id, minGapMs]
  );
  return result.rows[0] || null;
}

/** Push a stale source back so a failed refresh does not hold the head of the stale lane. */
export async function deferStaleSource(id, delayMs) {
  await pool.query(
    "UPDATE movie_provider_sources SET stale_next_check_at = now() + ($2::bigint * interval '1 millisecond') WHERE id=$1",
    [id, Math.max(0, Math.floor(delayMs))]
  );
}

/**
 * Up to `limit` random available sources of `provider` whose detail answered within `windowMs`, without
 * `excludeIds`: the titles the stale lane asks for to tell a dead title from a broken detail endpoint.
 */
export async function listControlSources(provider, windowMs, excludeIds, limit) {
  const result = await pool.query(
    'SELECT id, provider, provider_slug FROM movie_provider_sources WHERE provider=$1 AND availability AND not_found_count=0 ' +
    "AND last_success_at >= now() - ($2::bigint * interval '1 millisecond') AND id <> ALL($3::bigint[]) ORDER BY random() LIMIT $4",
    [provider, windowMs, excludeIds, limit]
  );
  return result.rows;
}

/** Count of `movieIds` that would have no available source once `excludeSourceIds` are gone (log-only). */
export async function countMoviesWithoutAvailableSource(movieIds, excludeSourceIds = []) {
  if (!movieIds.length) return 0;
  const result = await pool.query(
    'SELECT count(*)::int AS n FROM movies m WHERE m.id = ANY($1::uuid[]) ' +
    'AND NOT EXISTS (SELECT 1 FROM movie_provider_sources s WHERE s.movie_id=m.id AND s.availability ' +
    'AND s.id <> ALL($2::bigint[]))',
    [movieIds, excludeSourceIds]
  );
  return result.rows[0].n;
}

/** Stale sources currently pushed back by the stale lane (log-only). */
export async function countDeferredStale(providers, olderThanMs) {
  const result = await pool.query(
    'SELECT count(*)::int AS n FROM movie_provider_sources WHERE availability AND provider = ANY($1::text[]) ' +
    "AND last_success_at < now() - ($2::bigint * interval '1 millisecond') AND stale_next_check_at > now()",
    [providers, olderThanMs]
  );
  return result.rows[0].n;
}

/** Stale sources not listed by any provider page since `since` (sweep coverage), log-only. */
export async function countUnseenSince(providers, olderThanMs) {
  const result = await pool.query(
    'SELECT count(*)::int AS n FROM movie_provider_sources WHERE availability AND provider = ANY($1::text[]) ' +
    "AND last_success_at < now() - ($2::bigint * interval '1 millisecond') " +
    "AND (last_seen_at IS NULL OR last_seen_at < now() - ($2::bigint * interval '1 millisecond'))",
    [providers, olderThanMs]
  );
  return result.rows[0].n;
}

export async function saveCrawlCheckpoint(provider, lane, checkpoint) {
  await pool.query(
    'UPDATE crawl_checkpoints SET next_page=$3, last_page_hash=$4, total_pages=$5, ' +
    'completed_at=$6, last_success_at=now(), last_error=NULL, updated_at=now() ' +
    'WHERE provider=$1 AND lane=$2',
    [
      provider,
      lane,
      checkpoint.nextPage,
      checkpoint.pageHash || null,
      checkpoint.totalPages || null,
      checkpoint.completed ? new Date() : null
    ]
  );
}

export async function recordCrawlCheckpointFailure(provider, lane, error) {
  await pool.query(
    'UPDATE crawl_checkpoints SET last_error=$3, updated_at=now() ' +
    'WHERE provider=$1 AND lane=$2',
    [provider, lane, String(error?.message || error).slice(0, 1000)]
  );
}

function addListFilter(filters, values, sql, value) {
  values.push(value);
  filters.push(sql.replace('?', '$' + values.length));
}

/**
 * The `movies` columns `card()` (viewmodels.js) reads. Reads that only feed cards select these
 * instead of `*` (28 of 66 columns): a 24-row page took 2.65 ms with `*`, 1.85 ms with these and
 * 1.32 ms with these as a prepared statement (live catalog, 2026-12-15).
 * `test/card-columns.test.js` fails when card() and this list disagree.
 */
export const CARD_COLUMNS = Object.freeze([
  'id', 'title', 'original_title', 'canonical_slug', 'display_type', 'media_type', 'year',
  'tmdb_thumb_asset_id', 'thumb_asset_id', 'poster_asset_id', 'tmdb_poster_asset_id',
  'quality', 'language', 'status', 'episode_current', 'duration', 'genres', 'countries',
  'tmdb_id', 'tmdb_media_type', 'tmdb_season_number', 'imdb_id', 'ratings',
  'mdblist_tomatoes', 'mdblist_audience', 'catalog_sort_at', 'provider_updated_at', 'updated_at'
]);

function cardColumnsSql(alias = '') {
  return CARD_COLUMNS.map((column) => (alias ? alias + '.' : '') + column).join(', ');
}

/**
 * Home rails: the hero fallback (buildHome) also reads the synopsis and whether a source plays.
 * OFFSET 0 keeps the EXISTS a per-row index probe; without it the planner hashed every one of
 * ~64k sources to answer 24 rows (329 ms vs 1.2 ms on the live catalog, 2026-12-15).
 */
const PLAYABLE_COLUMNS = ', overview, EXISTS (SELECT 1 FROM movie_provider_sources source ' +
  'WHERE source.movie_id=movies.id AND source.availability=true ' +
  "AND jsonb_typeof(source.streams)='array' AND jsonb_array_length(source.streams)>0 OFFSET 0) " +
  'AS has_playable_source';

const statementNames = new Map();

/**
 * `pool.query` as a named prepared statement: each connection parses and plans the text once, and
 * after five runs Postgres keeps a generic plan when it costs no more. Planning took 1.5–2.3 ms of
 * these 0.2–0.8 ms queries (live catalog, 2026-12-15). Only for SQL built from module constants:
 * every distinct text stays prepared on every pooled connection.
 */
function queryPrepared(text, values) {
  let name = statementNames.get(text);
  if (!name) {
    name = 'bf_' + createHash('sha1').update(text).digest('hex').slice(0, 16);
    statementNames.set(text, name);
  }
  return pool.query({ name, text, values });
}

/**
 * Ready rows for snapshot ids, in snapshot order. A row hidden or deleted since the build is
 * dropped, so a page can miss a card until the next build.
 */
async function readyRowsInOrder(ids, extraColumns = '') {
  if (!ids.length) return [];
  const result = await queryPrepared(
    'SELECT ' + cardColumnsSql() + extraColumns +
    " FROM movies WHERE id = ANY($1::uuid[]) AND catalog_state = 'ready'",
    [ids]
  );
  const byId = new Map(result.rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

async function snapshotResult(snapshot, limit, extraColumns) {
  return {
    rows: await readyRowsInOrder(snapshot.ids, extraColumns),
    page: snapshot.page,
    limit,
    totalItems: snapshot.totalItems,
    totalPages: snapshot.totalPages
  };
}

export async function listCanonical(options = {}) {
  const requestedPage = Math.max(1, Math.floor(Number(options.page) || 1));
  const limit = Math.min(64, Math.max(1, Number(options.limit) || 24));
  const filters = ["catalog_state = 'ready'"];
  const values = [];

  // Own keys only: `type` comes from the URL, and `constructor`/`__proto__` are inherited.
  const mappedType = Object.hasOwn(LIST_TYPE_FILTERS, options.type) ? LIST_TYPE_FILTERS[options.type] : undefined;
  const extraColumns = options.includePlayable ? PLAYABLE_COLUMNS : '';
  // The order snapshot (listSnapshot.js) answers when it can; null means run the SQL below.
  let snapshot = null;
  if (!options.keyword) snapshot = await readSnapshotPage(listSnapshotName(options.type), requestedPage, limit);
  else if (!mappedType && !options.includePlayable) {
    snapshot = searchSnapshotPage(normalizeTitle(options.keyword), requestedPage, limit);
  }
  if (snapshot) return snapshotResult(snapshot, limit, extraColumns);
  if (mappedType) {
    addListFilter(filters, values, mappedType[0] + ' = ?', mappedType[1]);
  }
  if (options.keyword) {
    const query = '%' + normalizeTitle(options.keyword) + '%';
    addListFilter(
      filters,
      values,
      '(normalized_title LIKE ? OR normalized_original_title LIKE ?)',
      query
    );
    values.push(query);
    filters[filters.length - 1] = filters[filters.length - 1]
      .replace('?', '$' + values.length);
  }

  const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
  const count = await pool.query(
    'SELECT count(*)::integer AS count FROM movies' + where,
    values
  );
  const totalItems = count.rows[0]?.count || 0;
  const totalPages = Math.max(1, Math.ceil(totalItems / limit));
  const page = Math.min(requestedPage, totalPages);
  const queryValues = [...values, limit, (page - 1) * limit];
  const rows = await pool.query(
    'SELECT ' + cardColumnsSql() + extraColumns + ' FROM movies' + where +
    ' ORDER BY ' + LIST_ORDER_SQL + ' ' +
    'LIMIT $' + (values.length + 1) + ' OFFSET $' + (values.length + 2),
    queryValues
  );
  return {
    rows: rows.rows,
    page,
    limit,
    totalItems,
    totalPages
  };
}

/** One list page ordered by weighted score; unscored rows excluded, one row per TV show. */
export async function listByRating(options = {}) {
  if (!RATING_SORT_TYPES.includes(options.type)) {
    throw new Error('listByRating: unsupported type ' + options.type);
  }
  const requestedPage = Math.max(1, Math.floor(Number(options.page) || 1));
  const limit = Math.min(64, Math.max(1, Number(options.limit) || 24));
  const ratingColumns = ', ' + RATING_SOURCE_SQL + ' AS rating_source, ' + RATING_VALUE_SQL + ' AS rating_value';
  const snapshot = await readSnapshotPage(ratingSnapshotName(options.type), requestedPage, limit);
  if (snapshot) return snapshotResult(snapshot, limit, ratingColumns);
  const value = LIST_TYPE_FILTERS[options.type][1];
  // Rank on narrow rows and join the full row for the page only: sorting whole movie rows spilled
  // ~30 MB to disk per request on the live catalog (2026-12-13). The page query also carries the
  // total (count(*) OVER ()), so a normal page costs one scan; only a page past the end counts again.
  const picked = ratingPickedSql(options.type);
  const pageAt = (pageNumber) => pool.query(
    picked + ', ranked AS (SELECT id, rating_score, count(*) OVER () AS rating_total FROM picked ' +
    'ORDER BY ' + RATING_ORDER_SQL + ' LIMIT $2 OFFSET $3) ' +
    'SELECT ' + cardColumnsSql('movies') + ', ranked.rating_total, ' + RATING_SOURCE_SQL + ' AS rating_source, ' +
    RATING_VALUE_SQL + ' AS rating_value FROM ranked JOIN movies ON movies.id = ranked.id ' +
    'ORDER BY ranked.rating_score DESC, movies.catalog_sort_at DESC NULLS LAST, movies.canonical_slug ASC',
    [value, limit, (pageNumber - 1) * limit]
  );
  let page = requestedPage;
  let result = await pageAt(page);
  let totalItems = result.rows.length ? Number(result.rows[0].rating_total) : null;
  if (totalItems === null) {
    // Empty list or a page past the end: count, then serve the last page like listCanonical.
    const count = await pool.query(picked + 'SELECT count(*)::integer AS count FROM picked', [value]);
    totalItems = count.rows[0]?.count || 0;
    const lastPage = Math.max(1, Math.ceil(totalItems / limit));
    if (page > lastPage) {
      page = lastPage;
      if (totalItems > 0) result = await pageAt(page);
    }
  }
  const totalPages = Math.max(1, Math.ceil(totalItems / limit));
  const rows = result.rows.map(({ rating_total: _total, ...row }) => row);
  return { rows, page, limit, totalItems, totalPages };
}


export async function listReadyBySlugs(slugs) {
  if (!slugs.length) return [];
  const result = await queryPrepared(
    'SELECT ' + cardColumnsSql() + " FROM movies WHERE catalog_state = 'ready' AND canonical_slug = ANY($1::text[])",
    [slugs]
  );
  const found = new Set(result.rows.map((row) => row.canonical_slug));
  const missing = slugs.filter((slug) => !found.has(slug));
  if (!missing.length) return result.rows;
  const aliased = await queryPrepared(
    'SELECT a.slug AS alias_slug, ' + cardColumnsSql('m') + ' FROM movie_slug_aliases a JOIN movies m ON m.id=a.movie_id ' +
    "WHERE m.catalog_state='ready' AND a.slug = ANY($1::text[])",
    [missing]
  );
  const taken = new Set(found);
  const extra = [];
  for (const { alias_slug: aliasSlug, ...row } of aliased.rows) {
    if (taken.has(aliasSlug)) continue;
    taken.add(aliasSlug);
    extra.push({ ...row, canonical_slug: aliasSlug });
  }
  return [...result.rows, ...extra];
}

function validTrendingIds(tmdbIds) {
  const seen = new Set();
  return (Array.isArray(tmdbIds) ? tmdbIds : [])
    .map((value) => Number(value))
    .filter((value) => Number.isSafeInteger(value) && value > 0 && !seen.has(value) && seen.add(value));
}

function playableSourceExists(alias = 'movies') {
  return 'EXISTS (SELECT 1 FROM movie_provider_sources source ' +
    'WHERE source.movie_id=' + alias + '.id AND source.availability=true ' +
    "AND jsonb_typeof(source.streams)='array' AND jsonb_array_length(source.streams)>0)";
}

export async function resolveTrendingMovieCandidates(tmdbIds, limit = config.heroTrendingLimit) {
  const ids = validTrendingIds(tmdbIds);
  const safeLimit = Math.min(config.heroTrendingLimit, Math.max(1, Math.floor(Number(limit) || 1)));
  if (!ids.length) return [];
  const result = await pool.query(
    'WITH ranked(tmdb_id, position) AS (SELECT * FROM unnest($1::bigint[]) WITH ORDINALITY) ' +
    'SELECT movies.*, ranked.position FROM ranked JOIN movies ' +
    "ON movies.tmdb_id=ranked.tmdb_id AND movies.media_type='movie' " +
    "WHERE movies.catalog_state='ready' AND movies.canonical_slug<>'' " +
    'AND COALESCE(movies.poster_asset_id, movies.thumb_asset_id) IS NOT NULL ' +
    'AND ' + playableSourceExists('movies') +
    ' ORDER BY ranked.position ASC LIMIT $2',
    [ids, safeLimit]
  );
  return result.rows;
}

export async function getHeroTrendingMovies() {
  const result = await pool.query(
    'SELECT movies.* FROM hero_trending_entries entry JOIN movies ON movies.id=entry.movie_id ' +
    "WHERE movies.catalog_state='ready' AND movies.media_type='movie' AND movies.tmdb_id=entry.tmdb_id " +
    "AND movies.canonical_slug<>'' AND COALESCE(movies.poster_asset_id, movies.thumb_asset_id) IS NOT NULL " +
    'AND ' + playableSourceExists('movies') +
    ' ORDER BY entry.position ASC'
  );
  return result.rows;
}

export async function getHeroTrendingRefreshState() {
  const result = await pool.query('SELECT * FROM hero_trending_refresh_state WHERE singleton=true');
  return result.rows[0] || null;
}

export async function replaceHeroTrendingSnapshot(entries, metadata = {}) {
  const expected = config.heroTrendingLimit;
  if (!Array.isArray(entries) || entries.length !== expected) {
    throw new Error('Hero Trending snapshot must contain exactly ' + expected + ' entries');
  }
  const tmdbIds = new Set(entries.map((entry) => Number(entry.tmdb_id)));
  const movieIds = new Set(entries.map((entry) => String(entry.id)));
  if (tmdbIds.size !== expected || movieIds.size !== expected) {
    throw new Error('Hero Trending snapshot contains duplicate identities');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM hero_trending_entries');
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      await client.query(
        'INSERT INTO hero_trending_entries (position, movie_id, tmdb_id, fetched_at) VALUES ($1,$2,$3,now())',
        [index + 1, entry.id, entry.tmdb_id]
      );
    }
    await client.query(
      'INSERT INTO hero_trending_refresh_state (singleton, last_success_at, last_attempt_at, last_error, candidate_count, matched_count) ' +
      'VALUES (true, now(), now(), NULL, $1, $2) ON CONFLICT (singleton) DO UPDATE SET ' +
      'last_success_at=EXCLUDED.last_success_at, last_attempt_at=EXCLUDED.last_attempt_at, ' +
      'last_error=NULL, candidate_count=EXCLUDED.candidate_count, matched_count=EXCLUDED.matched_count',
      [Number(metadata.candidateCount) || 0, entries.length]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function recordHeroTrendingRefreshFailure(error, metadata = {}) {
  const message = String(error?.message || error || 'Unknown Hero Trending refresh error').slice(0, 500);
  await pool.query(
    'INSERT INTO hero_trending_refresh_state (singleton, last_attempt_at, last_error, candidate_count, matched_count) ' +
    'VALUES (true, now(), $1, $2, $3) ON CONFLICT (singleton) DO UPDATE SET ' +
    'last_attempt_at=EXCLUDED.last_attempt_at, last_error=EXCLUDED.last_error, ' +
    'candidate_count=EXCLUDED.candidate_count, matched_count=EXCLUDED.matched_count',
    [message, Number(metadata.candidateCount) || 0, Number(metadata.matchedCount) || 0]
  );
}

export async function withHeroTrendingRefreshLock(callback) {
  const client = await pool.connect();
  const lockId = 9271100;
  try {
    const lock = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [lockId]);
    if (!lock.rows[0]?.locked) return false;
    await callback();
    return true;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [lockId]).catch(() => {});
    client.release();
  }
}

/**
 * The best ready row for a canonical or provider slug. Candidates come from two index lookups
 * (canonical_slug, and the (provider, provider_slug) key by skip scan): the former
 * `canonical_slug=$1 OR EXISTS (...)` filter scanned the whole table (47 ms vs 0.25 ms, 2026-12-14).
 */
export const FIND_MOVIE_SQL =
  'WITH candidates AS (SELECT id FROM movies WHERE canonical_slug=$1 ' +
  'UNION SELECT movie_id FROM movie_provider_sources WHERE provider_slug=$1) ' +
  'SELECT m.*, (m.canonical_slug=$1) AS canonical_slug_match, ' +
  'EXISTS (SELECT 1 FROM movie_provider_sources t WHERE t.movie_id=m.id AND t.provider_slug=$1 ' +
  "AND t.metadata->>'tmdb_season' = m.tmdb_season_number::text) AS season_match " +
  "FROM candidates c JOIN movies m ON m.id=c.id WHERE m.catalog_state='ready' " +
  'ORDER BY season_match DESC, canonical_slug_match DESC, m.catalog_sort_at DESC NULLS LAST, m.canonical_slug ASC LIMIT 1';

/** The ready movie a slug resolves to (canonical, provider slug, then alias), or null. */
export async function findMovieRow(slug) {
  const movieResult = await pool.query(FIND_MOVIE_SQL, [slug]);
  if (movieResult.rows[0]) return movieResult.rows[0];
  const aliased = await pool.query(
    "SELECT m.* FROM movie_slug_aliases a JOIN movies m ON m.id=a.movie_id WHERE a.slug=$1 AND m.catalog_state='ready'",
    [slug]
  );
  return aliased.rows[0] || null;
}

/** A movie's available provider sources, in playback priority order. */
export async function movieSources(movieId) {
  const sources = await pool.query(
    'SELECT * FROM movie_provider_sources WHERE movie_id=$1 AND availability=true ' +
    'ORDER BY priority ASC, provider ASC',
    [movieId]
  );
  return sources.rows;
}

export async function findMovie(slug) {
  const movie = await findMovieRow(slug);
  if (!movie) return null;
  return { movie, sources: await movieSources(movie.id) };
}

const imagePresent = (alias) =>
  'COALESCE(' + alias + '.tmdb_thumb_asset_id, ' + alias + '.thumb_asset_id, ' + alias + '.poster_asset_id) IS NOT NULL';

/**
 * Catalog rows matching a ranked TMDB id list, one row per TMDB id (a series
 * resolves to its latest season), in TMDB's order. Matches through the two
 * guessed-id columns only on rows without a verified tmdb_id, the same
 * precedence `recommendationSource` uses. Fixed text, so a prepared statement:
 * planning took 2.1–2.3 ms of a 0.6–0.8 ms run (live catalog, 2026-12-15).
 */
async function rankedRecommendationRows(ids, mediaType, sourceMovieId) {
  if (!ids.length) return [];
  // Hits carry card columns only, so `catalog_state` is checked in each branch.
  const branch = (join) => 'SELECT ' + cardColumnsSql('m') + ', ranked.position FROM ranked JOIN movies m ON ' +
    join + " AND m.catalog_state='ready'";
  const result = await queryPrepared(
    'WITH ranked(tmdb_id, position) AS (SELECT * FROM unnest($1::bigint[]) WITH ORDINALITY), ' +
    'hits AS (' +
    '  ' + branch('m.tmdb_id=ranked.tmdb_id AND m.tmdb_media_type=$2') +
    '  UNION ALL ' +
    '  ' + branch('m.tmdb_lookup_id=ranked.tmdb_id AND m.tmdb_id IS NULL AND m.media_type=$2') +
    '  UNION ALL ' +
    '  ' + branch('m.tmdb_image_fallback_id=ranked.tmdb_id AND m.tmdb_id IS NULL AND m.media_type=$2') +
    '), ' +
    'best AS (' +
    '  SELECT DISTINCT ON (hits.position) hits.* FROM hits ' +
    "  WHERE hits.canonical_slug<>'' AND hits.id<>$3 " +
    '  AND ' + imagePresent('hits') + ' AND ' + playableSourceExists('hits') +
    '  ORDER BY hits.position, hits.tmdb_season_number DESC NULLS LAST, hits.catalog_sort_at DESC NULLS LAST' +
    ') ' +
    'SELECT * FROM best ORDER BY position LIMIT $4',
    [ids, mediaType, sourceMovieId, RECOMMENDATION_LIMIT]
  );
  return result.rows;
}

/**
 * Newest playable titles sharing the source's first genre and media family. Not prepared on
 * purpose: a common genre walks the sort index, a rare one ("talk", 6 rows) a GIN bitmap; one
 * generic plan for both would serve some genres badly.
 */
async function genreFillRows(movie, excludeIds, limit) {
  const values = [movie.media_type, excludeIds, limit];
  let genreFilter = '';
  const genre = movie.genres?.[0]?.slug;
  if (genre) {
    values.push(genre);
    genreFilter = " AND genres @> jsonb_build_array(jsonb_build_object('slug', $4::text))";
  }
  let seriesFilter = '';
  if (movie.tmdb_id) {
    values.push(movie.tmdb_id);
    seriesFilter = ' AND tmdb_id IS DISTINCT FROM $' + values.length + '::bigint';
  }
  const result = await pool.query(
    'SELECT ' + cardColumnsSql() + " FROM movies WHERE catalog_state='ready' AND canonical_slug<>'' AND media_type=$1 " +
    'AND NOT (id = ANY($2::uuid[]))' + genreFilter + seriesFilter +
    ' AND ' + imagePresent('movies') +
    // OFFSET 0 stops the planner flattening this into a hash semi-join over all
    // sources (it misestimates the stream predicate ~600x); per-row checks let
    // the sort index stop at the limit. 553 ms -> 4 ms measured.
    ' AND EXISTS (SELECT 1 FROM movie_provider_sources source ' +
    'WHERE source.movie_id=movies.id AND source.availability=true ' +
    "AND jsonb_typeof(source.streams)='array' AND jsonb_array_length(source.streams)>0 OFFSET 0)" +
    ' ORDER BY catalog_sort_at DESC NULLS LAST LIMIT $3',
    values
  );
  return result.rows;
}

/**
 * The source row and, in the same round trip, the stored TMDB lists of each identity
 * `recommendationSource` may pick (verified id, then the two guesses): at most three rows, one per
 * list found. The choice stays in recommendationSource; SQL only fetches the candidates.
 */
const RECOMMENDATION_TARGET_SQL =
  'SELECT m.id, m.media_type, m.genres, m.tmdb_id, m.tmdb_media_type, m.tmdb_lookup_id, m.tmdb_image_fallback_id, ' +
  'r.media_type AS list_media_type, r.tmdb_id AS list_tmdb_id, r.recommended_ids, r.similar_ids ' +
  'FROM (SELECT id, media_type, genres, tmdb_id, tmdb_media_type, tmdb_lookup_id, tmdb_image_fallback_id ' +
  "FROM movies WHERE catalog_state='ready' AND canonical_slug=$1 LIMIT 1) m " +
  'LEFT JOIN tmdb_recommendations r ON (r.media_type, r.tmdb_id) IN ' +
  '((m.tmdb_media_type, m.tmdb_id), (m.media_type, m.tmdb_lookup_id), (m.media_type, m.tmdb_image_fallback_id))';

export async function recommendationsForSlug(slug) {
  const target = await queryPrepared(RECOMMENDATION_TARGET_SQL, [slug]);
  const movie = target.rows[0];
  if (!movie) return [];

  let ranked = [];
  const source = recommendationSource(movie);
  if (source) {
    const lists = target.rows.find((row) => row.list_media_type === source.mediaType &&
      Number(row.list_tmdb_id) === source.tmdbId);
    if (lists) {
      const ids = mergeRecommendationIds(lists.recommended_ids, lists.similar_ids, source.tmdbId);
      ranked = await rankedRecommendationRows(ids, source.mediaType, movie.id);
    }
  }

  const fill = ranked.length >= RECOMMENDATION_LIMIT
    ? []
    : await genreFillRows(movie, [movie.id, ...ranked.map((row) => row.id)], RECOMMENDATION_LIMIT - ranked.length);
  return combineRecommendationRows(ranked, fill);
}

export async function providerHealth() {
  const result = await pool.query(
    'SELECT * FROM provider_health ORDER BY provider'
  );
  return result.rows;
}

export async function loadImageHostHealth() {
  const result = await pool.query('SELECT * FROM image_host_health');
  return result.rows;
}

export async function saveImageHostHealth(host, state, detail) {
  await pool.query(
    'INSERT INTO image_host_health (host, status, consecutive_failures, checked_at, last_ok_at, dead_since, last_detail) ' +
    'VALUES ($1,$2,$3,now(),$4,$5,$6) ON CONFLICT (host) DO UPDATE SET status=EXCLUDED.status, ' +
    'consecutive_failures=EXCLUDED.consecutive_failures, checked_at=now(), last_ok_at=EXCLUDED.last_ok_at, ' +
    'dead_since=EXCLUDED.dead_since, last_detail=EXCLUDED.last_detail',
    [host, state.status, state.consecutive_failures, state.last_ok_at, state.dead_since, detail]
  );
}

export async function sampleImageSourceUrls(host, count) {
  const result = await pool.query(
    "SELECT source_url FROM image_assets WHERE split_part(split_part(source_url,'//',2),'/',1) = $1 " +
    'ORDER BY random() LIMIT $2',
    [host, count]
  );
  return result.rows.map((row) => row.source_url);
}

const ORPHAN_ASSET_BATCH = 1000;
const ORPHAN_ASSET_MAX_BATCHES = 500;

/**
 * Gỡ link ảnh trỏ vào host đã chết khỏi movies. Ảnh nào còn file trong cache
 * (isCached) thì giữ lại cho tới khi cache đào thải, vì nó vẫn đang hiển thị được.
 * Asset không còn ai tham chiếu thì xoá luôn.
 */
export async function purgeDeadHostImages(deadHosts, isCached, limit) {
  if (!deadHosts.length) return { slugs: [], assetsDeleted: 0 };
  const hostSql = "split_part(split_part(%s,'//',2),'/',1) = ANY($1::text[])";
  const slugs = new Set();
  let cursor = '00000000-0000-0000-0000-000000000000';
  while (slugs.size < limit) {
    const rows = await pool.query(
      'SELECT id, canonical_slug, thumb_source_url, thumb_asset_id, poster_source_url, poster_asset_id FROM movies ' +
      'WHERE id > $2 AND (' + hostSql.replace('%s', 'thumb_source_url') + ' OR ' + hostSql.replace('%s', 'poster_source_url') + ') ' +
      'ORDER BY id LIMIT 500',
      [deadHosts, cursor]
    );
    if (!rows.rows.length) break;
    for (const row of rows.rows) {
      cursor = row.id;
      const hostOfUrl = (url) => { try { return new URL(url).hostname; } catch { return ''; } };
      const dead = (url) => url && deadHosts.some((host) => hostOfUrl(url) === host || hostOfUrl(url).endsWith('.' + host));
      const dropThumb = dead(row.thumb_source_url) && !(row.thumb_asset_id && await isCached('m', row.thumb_asset_id));
      const dropPoster = dead(row.poster_source_url) && !(row.poster_asset_id && await isCached('d', row.poster_asset_id));
      if (!dropThumb && !dropPoster) continue;
      await pool.query(
        'UPDATE movies SET ' +
        (dropThumb ? 'thumb_source_url=NULL, thumb_asset_id=NULL, ' : '') +
        (dropPoster ? 'poster_source_url=NULL, poster_asset_id=NULL, ' : '') +
        'updated_at=now() WHERE id=$1',
        [row.id]
      );
      slugs.add(row.canonical_slug);
    }
  }
  let assetsDeleted = 0;
  for (let batch = 0; batch < ORPHAN_ASSET_MAX_BATCHES; batch += 1) {
    // One NOT EXISTS per referencing column so each probe uses its own index; an
    // OR across columns forces a nested loop over movies for every candidate.
    const deleted = await pool.query(
      'DELETE FROM image_assets WHERE id IN (' +
      'SELECT a.id FROM image_assets a ' +
      "WHERE split_part(split_part(a.source_url,'//',2),'/',1) = ANY($1::text[]) " +
      'AND NOT EXISTS (SELECT 1 FROM movies m WHERE m.thumb_asset_id=a.id) ' +
      'AND NOT EXISTS (SELECT 1 FROM movies m WHERE m.poster_asset_id=a.id) ' +
      'AND NOT EXISTS (SELECT 1 FROM movies m WHERE m.tmdb_thumb_asset_id=a.id) ' +
      'AND NOT EXISTS (SELECT 1 FROM movies m WHERE m.tmdb_poster_asset_id=a.id) ' +
      'AND NOT EXISTS (SELECT 1 FROM people p WHERE p.profile_asset_id=a.id) ' +
      'LIMIT $2)',
      [deadHosts, ORPHAN_ASSET_BATCH]
    );
    assetsDeleted += deleted.rowCount;
    if (deleted.rowCount < ORPHAN_ASSET_BATCH) break;
  }
  return { slugs: [...slugs], assetsDeleted };
}
