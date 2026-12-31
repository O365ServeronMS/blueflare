/**
 * Assigns a TMDB identity (tmdb_id, media type, season) to a catalog row, folding in the
 * row that already holds it. One page = one (tmdb_id, tmdb_media_type, tmdb_season_number).
 *
 * The unique indexes on movies mean two rows can never both carry an identity, so assigning
 * is always "merge or assign" inside one transaction:
 *   - nobody holds the identity            -> write it on the row (action 'assigned')
 *   - another row holds it                 -> keep one survivor, move the other row's sources,
 *                                             favorites, history, aliases, reviews into it and
 *                                             delete it (action 'merged')
 * Every change is logged in tmdb_identity_changes (+ movie_merges for merges) so
 * undoTmdbIdentity can reverse it. A row that already carries another identity is 'blocked',
 * unless the caller passes `replace` (provider ids two providers agree on, an AI re-judgement of
 * a provider disagreement); `respectPin` then still blocks a row a person settled
 * (tmdb_identity_pinned, set by catalog audit applies and undo; any caller pins with `pin: true`).
 *
 * Request paths never call this; the worker does (and the report/undo scripts).
 */
import { mergeRatings, hasStaleTmdbScore } from './ratings.js';
import { config } from './config.js';
import { pool } from './db.js';
import { episodeTotalsCompatible, nguoncSeason } from './duplicateMerge.js';
import { seasonInSlug } from './identity.js';
import { fetchTmdb } from './tmdb.js';
import { writeTmdbIdentity } from './repository.js';

const MEDIA_TYPES = new Set(['movie', 'tv']);
const BLOCK_RETRY_DAYS = 7;
/** Season lookups that may fail in a row before one promotion batch stops asking TMDB. */
const LOOKUP_FAILURES_MAX = 3;

/** Columns the merge may fill on the survivor and that undo can put back. */
const FILL_TEXT = ['original_title', 'normalized_original_title', 'display_type', 'year', 'imdb_id', 'overview',
  'quality', 'language', 'status', 'episode_current', 'episode_total', 'duration'];
const FILL_JSON = ['actors', 'directors', 'genres', 'countries'];
const IDENTITY_COLUMNS = ['tmdb_id', 'tmdb_media_type', 'tmdb_season_number', 'tmdb_id_source', 'tmdb_identity_status',
  'tmdb_identity_verified_at', 'tmdb_image_checked_at', 'tmdb_thumb_asset_id', 'tmdb_poster_asset_id'];
const ALL_RESTORABLE = new Set([...FILL_TEXT, ...FILL_JSON, ...IDENTITY_COLUMNS, 'thumb_source_url', 'thumb_asset_id',
  'poster_source_url', 'poster_asset_id', 'ratings', 'primary_provider', 'provider_updated_at', 'catalog_sort_at']);

const ts = (value) => (value ? new Date(value).getTime() : 0);
const blank = (value) => value === null || value === undefined || (typeof value === 'string' && !value.trim()) ||
  (Array.isArray(value) && value.length === 0);

function pickColumns(row, columns) {
  const out = {};
  for (const column of columns) out[column] = row[column] ?? null;
  return out;
}

export function validateIdentity({ tmdbId, mediaType } = {}) {
  const id = Number(tmdbId);
  if (!Number.isSafeInteger(id) || id <= 0 || !MEDIA_TYPES.has(mediaType)) return null;
  return { id, mediaType };
}

/**
 * Season of the page this row represents. Movies have none. A series needs one that is
 * evident: already stored on the row, a "(Phần N)" marker in title/slug, or TMDB reporting
 * a single season. Anything else is reported, never guessed. `explicitSeason` (the season
 * inference pass) is the last resort: it never overrides a stored season or a title marker.
 */
export function resolveSeason(row, mediaType, numberOfSeasons = null, explicitSeason = null) {
  if (mediaType === 'movie') return { season: null };
  const total = Number(numberOfSeasons);
  const known = Number.isInteger(total) && total > 0 ? total : null;
  let season = null;
  if (Number.isInteger(row.tmdb_season_number) && row.tmdb_season_number >= 0) season = row.tmdb_season_number;
  else season = nguoncSeason(row);
  if (season === null && explicitSeason !== null && explicitSeason !== undefined) {
    if (!Number.isInteger(explicitSeason) || explicitSeason < 1) return { season: null, blocked: 'season-invalid' };
    season = explicitSeason;
  }
  if (season === null && known === 1) season = 1;
  if (season === null) return { season: null, blocked: 'season-unknown' };
  if (season < 1 || (known && season > known)) return { season, blocked: 'season-out-of-range' };
  return { season };
}

/** True when resolveSeason would need TMDB's season count to decide. */
export function needsSeasonCount(row, mediaType) {
  if (mediaType !== 'tv') return false;
  return resolveSeason(row, mediaType, null).blocked === 'season-unknown';
}

function completeness(row) {
  const fields = [row.overview, row.actors, row.directors, row.genres, row.countries, row.year,
    row.thumb_asset_id, row.poster_asset_id, row.imdb_id, row.original_title];
  return fields.filter((value) => !blank(value)).length;
}

/**
 * Survivor of a set of rows describing one page: one whose slug does not name another season than `season`, then
 * most distinct provider sources, then one that has KKPhim, then fuller metadata, then the oldest row.
 * `rows[i].providers` is an array.
 */
export function chooseSurvivor(rows, season = null) {
  const misnamed = (row) => {
    const named = season === null ? null : seasonInSlug(row.canonical_slug);
    return named !== null && named !== season;
  };
  const ranked = [...rows].sort((a, b) =>
    (Number(misnamed(a)) - Number(misnamed(b))) ||
    (b.providers.length - a.providers.length) ||
    (Number(b.providers.includes('kkphim')) - Number(a.providers.includes('kkphim'))) ||
    (completeness(b) - completeness(a)) ||
    (ts(a.created_at) - ts(b.created_at)) ||
    String(a.id).localeCompare(String(b.id)));
  const [first, second] = ranked;
  let reason = 'oldest-row';
  if (second) {
    if (misnamed(first) !== misnamed(second)) reason = 'slug-season';
    else if (first.providers.length !== second.providers.length) reason = 'more-providers';
    else if (first.providers.includes('kkphim') !== second.providers.includes('kkphim')) reason = 'has-kkphim';
    else if (completeness(first) !== completeness(second)) reason = 'fuller-metadata';
  }
  return { survivor: first, drops: ranked.slice(1), reason };
}

/** Folding an inferred identity into a holder is refused when the two rows plainly differ. */
export function mergeGuard(target, holder, source, { force = false } = {}) {
  if (source !== 'inferred' && !force) return null;
  if (target.imdb_id && holder.imdb_id && target.imdb_id !== holder.imdb_id) return 'imdb-differs';
  if (Number.isInteger(target.year) && Number.isInteger(holder.year) && Math.abs(target.year - holder.year) > 1) return 'year-differs';
  // Both titles name a season and they disagree: another page of the same series, whatever tmdb_season_number says.
  const targetSeason = nguoncSeason(target);
  const holderSeason = nguoncSeason(holder);
  if (targetSeason !== null && holderSeason !== null && targetSeason !== holderSeason) return 'season-differs';
  return null;
}

/** Guard refusals that rest on the page's own title or year, which can be stale from an older mix-up. */
const PAGE_REFUSALS = new Set(['year-differs', 'season-differs']);

/**
 * One NguonC and one KKPhim source that both claim this show, both name exactly this season in their own title or
 * slug, and are about as long: one page, whatever year or "(Phần N)" the two rows carry. KKPhim dates later
 * seasons with the show's first year, and a page can keep the title of a source it lost.
 * @returns {Promise<string|null>} the id of the row that holds the NguonC source, whose year is the season's.
 */
async function sourcesNameSeason(db, target, holder, identity, season) {
  if (identity.mediaType !== 'tv' || season === null) return null;
  const sources = (await db.query(
    "SELECT movie_id, provider, provider_slug AS canonical_slug, metadata->>'title' AS title, metadata->>'episode_total' AS episode_total, " +
    "metadata->>'tmdb_id' AS tmdb_id, metadata->>'tmdb_type' AS tmdb_type, metadata->>'tmdb_season' AS tmdb_season " +
    'FROM movie_provider_sources WHERE movie_id = ANY($1::uuid[]) AND availability', [[target.id, holder.id]]
  )).rows;
  if (sources.length !== 2 || sources[0].provider === sources[1].provider || sources[0].movie_id === sources[1].movie_id) return null;
  const same = episodeTotalsCompatible(sources[0], sources[1]) && sources.every((source) =>
    Number(source.tmdb_id) === identity.id && source.tmdb_type === 'tv' && nguoncSeason(source) === season &&
    (source.tmdb_season === null || Number(source.tmdb_season) === season));
  return same ? sources.find((source) => source.provider === 'nguonc')?.movie_id ?? null : null;
}

async function providersOf(db, ids) {
  const result = await db.query(
    'SELECT movie_id, array_agg(DISTINCT provider ORDER BY provider) AS providers FROM movie_provider_sources ' +
    'WHERE movie_id = ANY($1::uuid[]) GROUP BY movie_id', [ids]
  );
  return new Map(result.rows.map((row) => [row.movie_id, row.providers]));
}

/** The catalog audit moved a source from one of these rows to the other, and nobody undid it. */
async function splitByAudit(db, one, other) {
  const result = await db.query(
    "SELECT 1 FROM catalog_audit_actions WHERE action='move_source' AND status='applied' AND " +
    "((before->>'movieId'=$1 AND after->>'movieId'=$2) OR (before->>'movieId'=$2 AND after->>'movieId'=$1)) LIMIT 1",
    [one, other]
  );
  return result.rowCount > 0;
}

/** Core planner. `lock` makes the reads FOR UPDATE (inside the apply transaction). */
/**
 * Options beyond source/lock (all off by default, the existing callers keep their behaviour):
 *   replace     a row holding another tuple is rewritten instead of blocked; its stored season is
 *               ignored (the title marker, then input.season, then a one-season show decide)
 *   guard       run mergeGuard whatever the source (the provider path)
 *   allowMerge  false: a plan that would merge is blocked as 'merge-disabled'
 *   respectPin  a pinned row is blocked as 'pinned'
 */
async function planWith(db, movieId, input, {
  source = 'inferred', lock = false, replace = false, guard = false, allowMerge = true, respectPin = false
} = {}) {
  const identity = validateIdentity(input);
  if (!identity) return { action: 'blocked', reason: 'invalid-identity', season: null };
  const suffix = lock ? ' FOR UPDATE' : '';
  const target = (await db.query('SELECT * FROM movies WHERE id=$1' + suffix, [movieId])).rows[0];
  if (!target) return { action: 'blocked', reason: 'row-missing', season: null };
  const base = { survivorId: target.id, survivorSlug: target.canonical_slug };
  const seasonRow = replace ? { ...target, tmdb_season_number: null } : target;
  const resolved = resolveSeason(seasonRow, identity.mediaType, input.numberOfSeasons, input.season ?? null);
  const season = resolved.season;
  if (resolved.blocked) return { ...base, action: 'blocked', reason: resolved.blocked, season };
  if (target.catalog_state !== 'ready') return { ...base, action: 'blocked', reason: 'not-ready', season };
  const held = target.tmdb_id !== null && target.tmdb_id !== undefined;
  const same = held && Number(target.tmdb_id) === identity.id && target.tmdb_media_type === identity.mediaType &&
    (target.tmdb_season_number ?? null) === season;
  if (same) return { ...base, action: 'noop', reason: 'already-assigned', season, target };
  if (respectPin && target.tmdb_identity_pinned === true) return { ...base, action: 'blocked', reason: 'pinned', season };

  if (held && !replace) {
    const same = Number(target.tmdb_id) === identity.id && target.tmdb_media_type === identity.mediaType &&
      (target.tmdb_season_number ?? null) === season;
    return same
      ? { ...base, action: 'noop', reason: 'already-assigned', season, target }
      : { ...base, action: 'blocked', reason: 'row-has-other-identity', season };
  }

  const holders = (await db.query(
    'SELECT * FROM movies WHERE tmdb_id=$1 AND tmdb_media_type=$2 AND id<>$3 AND ' +
    "(tmdb_media_type='movie' OR tmdb_season_number IS NOT DISTINCT FROM $4) ORDER BY id" + suffix,
    [identity.id, identity.mediaType, target.id, season]
  )).rows;
  if (holders.length === 0) return { ...base, action: 'assign', season, identity, target };
  if (holders.length > 1) return { ...base, action: 'blocked', reason: 'multiple-holders', season };

  const holder = holders[0];
  if (holder.catalog_state !== 'ready') return { ...base, action: 'blocked', reason: 'holder-not-ready', season };
  const refused = mergeGuard(target, holder, source, { force: guard });
  const nguoncRowId = PAGE_REFUSALS.has(refused) ? await sourcesNameSeason(db, target, holder, identity, season) : null;
  if (refused && !nguoncRowId) return { ...base, action: 'blocked', reason: refused, season };
  // Folding them back would undo the audit's split minutes later: only undoing the move joins them again.
  if (await splitByAudit(db, target.id, holder.id)) return { ...base, action: 'blocked', reason: 'audit-split', season };
  if (respectPin && holder.tmdb_identity_pinned === true) return { ...base, action: 'blocked', reason: 'holder-pinned', season };
  // Pinned without an id: a person took this film off the holder's row, no pass folds it back.
  if (target.tmdb_identity_pinned === true && !held) return { ...base, action: 'blocked', reason: 'pinned', season };
  if (!allowMerge) return { ...base, action: 'blocked', reason: 'merge-disabled', season, holderId: holder.id, holderSlug: holder.canonical_slug };
  const providers = await providersOf(db, [target.id, holder.id]);
  const rows = [target, holder].map((row) => ({ ...row, providers: providers.get(row.id) || [] }));
  const { survivor, drops, reason } = chooseSurvivor(rows, season);
  const drop = drops[0];
  return {
    action: 'merge', season, identity, reason: 'survivor:' + reason,
    survivorId: survivor.id, survivorSlug: survivor.canonical_slug,
    dropId: drop.id, dropSlug: drop.canonical_slug, target, holder, survivor, drop,
    // Years this far apart on one season: KKPhim's is the show's first year (sourcesNameSeason), NguonC's the season's.
    year: refused === 'year-differs' ? rows.find((row) => row.id === nguoncRowId).year : null
  };
}

function publicPlan(plan) {
  const { action, survivorId, survivorSlug, dropId, dropSlug, season, reason, holderId, holderSlug } = plan;
  const out = { action, survivorId, survivorSlug, season };
  if (dropId) { out.dropId = dropId; out.dropSlug = dropSlug; }
  if (holderId) { out.holderId = holderId; out.holderSlug = holderSlug; }
  if (reason) out.reason = reason;
  return out;
}

/** Same planner on a caller-owned connection (the report script passes a read-only one). Returns the full plan with rows. */
export const planTmdbIdentityWith = (db, movieId, input, options) => planWith(db, movieId, input, options);

/** Read-only plan. */
export async function planTmdbIdentity(movieId, input, options = {}) {
  return publicPlan(await planWith(pool, movieId, input, options));
}

async function logChange(db, entry) {
  const result = await db.query(
    'INSERT INTO tmdb_identity_changes (movie_id, kind, source, tmdb_id, media_type, season, reason, evidence, before, merge_id, meta) ' +
    'VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11::jsonb) RETURNING id',
    [entry.movieId, entry.kind, entry.source ?? null, entry.tmdbId ?? null, entry.mediaType ?? null, entry.season ?? null,
      entry.reason ?? null, JSON.stringify(entry.evidence ?? null), JSON.stringify(entry.before ?? null),
      entry.mergeId ?? null, JSON.stringify(entry.meta ?? null)]
  );
  return result.rows[0].id;
}

/** blocked/conflict decisions: best effort and at most once a day per reason, never fatal. */
async function logDeclined(kind, movieId, input, season, reason, source, evidence) {
  try {
    await pool.query(
      'INSERT INTO tmdb_identity_changes (movie_id, kind, source, tmdb_id, media_type, season, reason, evidence) ' +
      'SELECT $1,$2,$3,$4,$5,$6,$7,$8::jsonb WHERE NOT EXISTS (SELECT 1 FROM tmdb_identity_changes WHERE movie_id=$1 AND kind=$2 ' +
      "AND reason IS NOT DISTINCT FROM $7 AND created_at > now() - interval '1 day')",
      [movieId, kind, source, Number(input.tmdbId) || null, input.mediaType ?? null, season ?? null, reason, JSON.stringify(evidence ?? null)]
    );
  } catch { /* log table not migrated yet; the decision itself is still returned */ }
}

/** Public handle on logDeclined for passes that decide not to assign before reaching the planner. */
export function recordDeclinedIdentity(movieId, input, reason, { source = 'inferred', evidence = null, kind = 'blocked' } = {}) {
  return logDeclined(kind, movieId, input, null, reason, source, evidence);
}

/**
 * Marks rows whose identity a person (or the catalog audit gate) settled: the provider pass never
 * rewrites them. Best effort on the caller's transaction: before migration 039 the column is
 * missing and the savepoint keeps the transaction usable.
 */
export async function pinRows(client, ids) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return;
  await client.query('SAVEPOINT pin_rows');
  try {
    await client.query('UPDATE movies SET tmdb_identity_pinned=true WHERE id = ANY($1::uuid[])', [list]);
    await client.query('RELEASE SAVEPOINT pin_rows');
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT pin_rows');
    if (error?.code !== '42703') throw error;
  }
}

async function tableExists(db, name) {
  return Boolean((await db.query('SELECT to_regclass($1) AS t', [name])).rows[0].t);
}

/** UPDATE movies SET <cols> from a JSON object of values (typed through the movies row type). */
async function setColumns(client, id, values) {
  const columns = Object.keys(values);
  if (!columns.length) return;
  for (const column of columns) if (!ALL_RESTORABLE.has(column)) throw new Error('column not restorable: ' + column);
  await client.query(
    'UPDATE movies SET ' + columns.map((c) => `${c}=r.${c}`).join(', ') + ', updated_at=now() ' +
    'FROM jsonb_populate_record(null::movies, $2::jsonb) r WHERE movies.id=$1',
    [id, JSON.stringify(values)]
  );
}

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A copy of `values` with every `*asset_id` that no longer exists in image_assets set to null, so an
 * undo does not fail on the movies_*_asset_id_fkey after the asset was purged. Source URLs are kept;
 * the next provider upsert recreates the asset. Only uuid-shaped strings are looked up (a stray value
 * would raise 22P02 on the cast).
 */
export async function withExistingAssets(client, values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return values;
  const keys = Object.keys(values).filter((key) => key.endsWith('asset_id') &&
    typeof values[key] === 'string' && UUID_TEXT.test(values[key]));
  if (!keys.length) return values;
  const found = await client.query('SELECT id FROM image_assets WHERE id = ANY($1::uuid[])', [keys.map((key) => values[key])]);
  const existing = new Set(found.rows.map((r) => String(r.id).toLowerCase()));
  const copy = { ...values };
  for (const key of keys) if (!existing.has(values[key].toLowerCase())) copy[key] = null;
  return copy;
}

/**
 * Insert snapshot rows (`to_jsonb`) with only the columns they have: a column a later migration added takes its
 * default, where jsonb_populate_recordset would write NULL into it.
 */
export async function insertSnapshot(client, table, rows, onConflict = '') {
  if (!rows?.length) return;
  const columns = (await client.query(
    'SELECT quote_ident(attname) AS name FROM pg_attribute WHERE attrelid=$1::regclass AND attnum > 0 AND NOT attisdropped ' +
    'AND attname = ANY($2::text[])', [table, Object.keys(rows[0])]
  )).rows.map((row) => row.name).join(', ');
  await client.query(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(null::${table}, $1::jsonb) ${onConflict}`,
    [JSON.stringify(rows)]);
}

/**
 * Put a snapshot's favorites or history on `movieId`; what a user has there now wins. The rows of an account
 * deleted since are left out. Returns how many those were.
 */
export async function restoreUserRows(client, table, rows, movieId) {
  if (!rows?.length) return 0;
  const users = new Set((await client.query(
    'SELECT id FROM users WHERE id = ANY($1::uuid[]) FOR KEY SHARE', [rows.map((row) => row.user_id)]
  )).rows.map((user) => user.id));
  const kept = rows.filter((row) => users.has(row.user_id));
  await insertSnapshot(client, table, kept.map((row) => ({ ...row, movie_id: movieId })), 'ON CONFLICT DO NOTHING');
  return rows.length - kept.length;
}

function fillPlan(survivor, drop, sourcesAfter, identity, year) {
  const values = {};
  if (year && year !== survivor.year) values.year = year;
  for (const column of FILL_TEXT) if (blank(survivor[column]) && !blank(drop[column])) values[column] = drop[column];
  for (const column of FILL_JSON) if (blank(survivor[column]) && !blank(drop[column])) values[column] = drop[column];
  if (blank(survivor.thumb_source_url) && !blank(drop.thumb_source_url)) {
    values.thumb_source_url = drop.thumb_source_url;
    values.thumb_asset_id = drop.thumb_asset_id;
  } else if (!survivor.thumb_asset_id && drop.thumb_asset_id && survivor.thumb_source_url === drop.thumb_source_url) {
    values.thumb_asset_id = drop.thumb_asset_id;
  }
  if (blank(survivor.poster_source_url) && !blank(drop.poster_source_url)) {
    values.poster_source_url = drop.poster_source_url;
    values.poster_asset_id = drop.poster_asset_id;
  } else if (!survivor.poster_asset_id && drop.poster_asset_id && survivor.poster_source_url === drop.poster_source_url) {
    values.poster_asset_id = drop.poster_asset_id;
  }
  // Drop a self-fetched score whose tmdb_src names another title before it can win the merge.
  const target = { tmdbType: identity.mediaType, tmdbId: identity.id };
  const ratings = mergeRatings(drop.ratings, mergeRatings(survivor.ratings, null, target), target);
  if (JSON.stringify(ratings) !== JSON.stringify(survivor.ratings || {})) values.ratings = ratings;
  if (sourcesAfter.includes('nguonc') && survivor.primary_provider !== 'nguonc') values.primary_provider = 'nguonc';
  const later = (a, b) => (ts(a) >= ts(b) ? a : b);
  const updatedAt = later(survivor.provider_updated_at, drop.provider_updated_at);
  if (updatedAt && updatedAt !== survivor.provider_updated_at) values.provider_updated_at = updatedAt;
  const sortAt = later(survivor.catalog_sort_at, drop.catalog_sort_at);
  if (sortAt && sortAt !== survivor.catalog_sort_at) values.catalog_sort_at = sortAt;
  return values;
}

/** Folds `plan.drop` into `plan.survivor` and gives the survivor the identity. Runs inside the caller's transaction. */
async function mergeRows(client, plan, { source, evidence, reason = null }) {
  const { survivor, drop, holder, identity, season } = plan;
  const survivorIsHolder = survivor.id === holder.id;
  const q = (sql, params) => client.query(sql, params);

  const sourceIds = (await q('SELECT id FROM movie_provider_sources WHERE movie_id=$1', [drop.id])).rows.map((r) => r.id);
  const favorites = (await q('SELECT * FROM user_favorites WHERE movie_id=$1', [drop.id])).rows;
  const history = (await q('SELECT * FROM user_history WHERE movie_id=$1', [drop.id])).rows;
  const hero = (await q('SELECT * FROM hero_trending_entries WHERE movie_id=$1', [drop.id])).rows;
  const reviewIds = (await q(
    'SELECT id FROM movie_reviews WHERE movie_id=$1 AND tmdb_review_id NOT IN (SELECT tmdb_review_id FROM movie_reviews WHERE movie_id=$2)',
    [drop.id, survivor.id])).rows.map((r) => r.id);
  const aliasSlugs = (await q('SELECT slug FROM movie_slug_aliases WHERE movie_id=$1', [drop.id])).rows.map((r) => r.slug);
  const aiRuns = (await tableExists(client, 'tmdb_match_ai_runs'))
    ? (await q(
      'SELECT id FROM tmdb_match_ai_runs WHERE movie_id=$1 AND run_id NOT IN (SELECT run_id FROM tmdb_match_ai_runs WHERE movie_id=$2)',
      [drop.id, survivor.id])).rows.map((r) => r.id)
    : [];
  const keptFavorites = new Set((await q('SELECT user_id FROM user_favorites WHERE movie_id=$1', [survivor.id])).rows.map((r) => r.user_id));
  const keptHistory = new Map((await q('SELECT * FROM user_history WHERE movie_id=$1', [survivor.id])).rows.map((r) => [r.user_id, r]));
  const favoritesInserted = favorites.map((r) => r.user_id).filter((u) => !keptFavorites.has(u));
  const historyInserted = history.map((r) => r.user_id).filter((u) => !keptHistory.has(u));
  const historyOverwritten = history
    .filter((r) => keptHistory.has(r.user_id) && r.watched_at > keptHistory.get(r.user_id).watched_at)
    .map((r) => keptHistory.get(r.user_id));

  const merge = (await q(
    'INSERT INTO movie_merges (kept_movie_id, kept_slug, dropped_movie_id, dropped_slug, dropped_row, kept_row_before, ' +
    'moved_source_ids, favorites, history, hero) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
    [survivor.id, survivor.canonical_slug, drop.id, drop.canonical_slug, JSON.stringify(drop), JSON.stringify(survivor),
      sourceIds, JSON.stringify(favorites), JSON.stringify(history), JSON.stringify(hero)]
  )).rows[0];

  await q('UPDATE movie_provider_sources SET movie_id=$1, updated_at=now() WHERE movie_id=$2', [survivor.id, drop.id]);
  await q('INSERT INTO user_favorites (user_id, movie_id, created_at) SELECT user_id, $1, created_at FROM user_favorites ' +
    'WHERE movie_id=$2 ON CONFLICT DO NOTHING', [survivor.id, drop.id]);
  await q(
    'INSERT INTO user_history (user_id, movie_id, watched_at, server_name, episode_key, episode_name) ' +
    'SELECT user_id, $1, watched_at, server_name, episode_key, episode_name FROM user_history WHERE movie_id=$2 ' +
    'ON CONFLICT (user_id, movie_id) DO UPDATE SET watched_at=EXCLUDED.watched_at, server_name=EXCLUDED.server_name, ' +
    'episode_key=EXCLUDED.episode_key, episode_name=EXCLUDED.episode_name WHERE EXCLUDED.watched_at > user_history.watched_at',
    [survivor.id, drop.id]);
  const heroMoved = hero.length > 0 && (await q(
    'UPDATE hero_trending_entries SET movie_id=$1 WHERE movie_id=$2 AND NOT EXISTS (SELECT 1 FROM hero_trending_entries WHERE movie_id=$1)',
    [survivor.id, drop.id])).rowCount > 0;
  if (reviewIds.length) await q('UPDATE movie_reviews SET movie_id=$1 WHERE id = ANY($2::uuid[])', [survivor.id, reviewIds]);
  if (aiRuns.length) await q('UPDATE tmdb_match_ai_runs SET movie_id=$1 WHERE id = ANY($2::bigint[])', [survivor.id, aiRuns]);
  await q('UPDATE movie_slug_aliases SET movie_id=$1 WHERE movie_id=$2', [survivor.id, drop.id]);
  await q('DELETE FROM movies WHERE id=$1', [drop.id]);
  await q('INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ($1,$2) ON CONFLICT (slug) DO UPDATE SET movie_id=EXCLUDED.movie_id',
    [drop.canonical_slug, survivor.id]);

  const identityBefore = pickColumns(survivor, IDENTITY_COLUMNS);
  if (!survivorIsHolder) {
    // The identity (and its verified image state) comes from the row that held it.
    const heldSource = source === 'provider' ? 'provider' : (holder.tmdb_id_source || 'provider');
    await writeTmdbIdentity(client, survivor.id, { id: identity.id, mediaType: identity.mediaType, season }, heldSource);
    if (holder.tmdb_identity_status === 'verified') {
      await setColumns(client, survivor.id, pickColumns(holder, ['tmdb_identity_status', 'tmdb_identity_verified_at',
        'tmdb_image_checked_at', 'tmdb_thumb_asset_id', 'tmdb_poster_asset_id']));
    }
  }
  const sourcesAfter = (await q('SELECT DISTINCT provider FROM movie_provider_sources WHERE movie_id=$1', [survivor.id])).rows.map((r) => r.provider);
  const fill = fillPlan(survivor, drop, sourcesAfter, identity, plan.year);
  const changedBefore = pickColumns(survivor, Object.keys(fill));
  await setColumns(client, survivor.id, fill);

  const changeId = await logChange(client, {
    movieId: survivor.id, kind: 'merge', source, tmdbId: identity.id, mediaType: identity.mediaType, season,
    reason: reason ? reason + ';' + plan.reason : plan.reason, evidence, before: identityBefore, mergeId: merge.id,
    meta: {
      dropId: drop.id, dropSlug: drop.canonical_slug, survivorIsHolder, favoritesInserted, historyInserted,
      historyOverwritten, reviewIds, heroMoved, aliasSlugs, aiRuns, changedBefore
    }
  });
  return { changeId, mergeId: merge.id };
}

async function runApply(movieId, input, { source, evidence, reason = null, pin = false, planOptions = {} }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock every row the unlocked plan touches in id order, then plan again on the locked rows.
    const preview = await planWith(client, movieId, input, { ...planOptions, source });
    const ids = [preview.survivorId, preview.dropId, preview.target?.id, preview.holder?.id].filter(Boolean);
    if (ids.length) await client.query('SELECT id FROM movies WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[...new Set(ids)]]);
    const plan = await planWith(client, movieId, input, { ...planOptions, source, lock: true });
    if (plan.action === 'noop' || plan.action === 'blocked') {
      await client.query('ROLLBACK');
      return { plan };
    }
    if (plan.action === 'assign') {
      const before = pickColumns(plan.target, IDENTITY_COLUMNS);
      // writeTmdbIdentity drops a self-fetched score of the old id; keep it in the snapshot for undo.
      if (hasStaleTmdbScore(plan.target.ratings, plan.identity.mediaType, plan.identity.id)) before.ratings = plan.target.ratings;
      const row = await writeTmdbIdentity(client, movieId, { id: plan.identity.id, mediaType: plan.identity.mediaType, season: plan.season }, source);
      const changeId = await logChange(client, {
        movieId, kind: 'assign', source, tmdbId: plan.identity.id, mediaType: plan.identity.mediaType, season: plan.season, reason, evidence, before
      });
      if (pin) await pinRows(client, [movieId]);
      await client.query('COMMIT');
      return { plan, changeId, row };
    }
    const result = await mergeRows(client, plan, { source, evidence, reason });
    if (pin) await pinRows(client, [plan.survivorId]);
    await client.query('COMMIT');
    return { plan, ...result };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Assign (or merge into) the TMDB identity for one catalog row.
 * mode 'dry-run' plans only and never writes; 'off' does nothing; anything else executes.
 * Never throws for data conflicts: a unique-index race returns action 'conflict'.
 * 'assigned' and 'merged' carry `slugs`, every slug whose page changed: pass it to invalidation whole.
 */
export async function assignTmdbIdentity(movieId, input, {
  source = 'inferred', evidence = null, mode, reason = null, pin = false,
  replace = false, guard = false, allowMerge = true, respectPin = false
} = {}) {
  const planOptions = { replace, guard, allowMerge, respectPin };
  if (mode === 'off') return { action: 'noop', reason: 'mode-off', survivorId: movieId };
  if (mode === 'dry-run') {
    const plan = await planWith(pool, movieId, input, { ...planOptions, source });
    const out = publicPlan(plan);
    if (plan.action === 'assign' || plan.action === 'merge') return { ...out, action: 'planned', plan: plan.action };
    return out;
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { plan, changeId, mergeId } = await runApply(movieId, input, { source, evidence, reason, pin, planOptions });
      const out = publicPlan(plan);
      if (plan.action === 'noop') return out;
      if (plan.action === 'blocked') {
        await logDeclined('blocked', movieId, input, plan.season, plan.reason, source, evidence);
        return out;
      }
      return {
        ...out, action: plan.action === 'merge' ? 'merged' : 'assigned', changeId, ...(mergeId ? { mergeId } : {}),
        slugs: [out.survivorSlug, out.dropSlug].filter(Boolean)
      };
    } catch (error) {
      if (error?.code !== '23505') throw error;
      if (attempt === 0) continue; // a sync created the holder meanwhile: re-plan once
      const reason = 'unique:' + (error.constraint || 'unknown');
      await logDeclined('conflict', movieId, input, null, reason, source, evidence);
      return { action: 'conflict', survivorId: movieId, reason };
    }
  }
  return { action: 'conflict', survivorId: movieId, reason: 'unique:unknown' };
}

/**
 * Rewrite the TMDB tuple of a row that already has one, on a caller-owned transaction: a season
 * correction (`identity` = same id, other season) or a clear (`identity` = null, the row goes back to
 * 'ineligible' so the match passes pick it up again). Logged as kind 'assign' with the old columns in
 * `before`, so undoTmdbIdentity reverses it. Used by the catalog audit; the gate runs before this.
 */
export async function rewriteTmdbIdentity(client, movieId, identity, { reason, evidence = null, source = 'inferred', pin = false } = {}) {
  const row = (await client.query('SELECT * FROM movies WHERE id=$1 FOR UPDATE', [movieId])).rows[0];
  if (!row) return { action: 'noop', reason: 'row-missing' };
  const before = pickColumns(row, IDENTITY_COLUMNS);
  if (hasStaleTmdbScore(row.ratings, identity?.mediaType, identity?.id)) before.ratings = row.ratings;
  let written;
  if (identity) {
    written = await writeTmdbIdentity(client, movieId, identity, row.tmdb_id_source || source);
  } else {
    written = (await client.query(
      'UPDATE movies SET tmdb_id=NULL, tmdb_media_type=NULL, tmdb_season_number=NULL, tmdb_id_source=NULL, ' +
      "tmdb_identity_status='ineligible', tmdb_identity_verified_at=NULL, tmdb_thumb_asset_id=NULL, tmdb_poster_asset_id=NULL, " +
      'ratings=$2::jsonb, updated_at=now() WHERE id=$1 RETURNING *',
      [movieId, JSON.stringify(mergeRatings(row.ratings, null))]
    )).rows[0];
  }
  const changeId = await logChange(client, {
    movieId, kind: 'assign', source, tmdbId: identity?.id ?? null, mediaType: identity?.mediaType ?? null,
    season: identity?.season ?? null, reason, evidence, before
  });
  if (pin) await pinRows(client, [movieId]);
  return { action: 'assigned', changeId, row: written, before };
}

const holdsTuple = (row, { tmdbId, mediaType, season }) => Number(row.tmdb_id) === Number(tmdbId) &&
  row.tmdb_media_type === mediaType && (row.tmdb_season_number ?? null) === (season ?? null);

/** What revertTmdbFill needs of an upsert's fill: the tuple on `movie` and the columns of `filledFrom` it replaced. */
export function tmdbFillSnapshot(movie, filledFrom) {
  return {
    tmdbId: Number(movie.tmdb_id), mediaType: movie.tmdb_media_type, season: movie.tmdb_season_number ?? null,
    before: pickColumns(filledFrom, IDENTITY_COLUMNS)
  };
}

/**
 * Take back a tuple the upsert filled, on a caller-owned transaction, once the record that brought it
 * leaves the row: a row keeping it blocks the row the record goes back to (unique per show and season,
 * hidden rows included). A row whose identity changed or was pinned since is left alone.
 */
export async function revertTmdbFill(client, movieId, fill, { reason, evidence = null } = {}) {
  const row = (await client.query('SELECT * FROM movies WHERE id=$1 FOR UPDATE', [movieId])).rows[0];
  if (!row || row.tmdb_identity_pinned === true || !holdsTuple(row, fill)) return null;
  const { tmdb_id: tmdbId, tmdb_media_type: mediaType, tmdb_season_number: season } = fill.before;
  // A score fetched for the tuple goes with it.
  await restoreIdentity(client, row, { ...fill.before, ratings: mergeRatings(row.ratings, null, { tmdbType: mediaType, tmdbId }) });
  return logChange(client, {
    movieId, kind: 'assign', source: 'inferred', tmdbId, mediaType, season, reason, evidence, before: pickColumns(row, IDENTITY_COLUMNS)
  });
}

// ---------------------------------------------------------------------------------------------
// Promotion of verified tmdb_match_* rows
// ---------------------------------------------------------------------------------------------

export async function listPromotionCandidates(limit = config.tmdbIdentityPromoteBatch, { afterId = null, db = pool } = {}) {
  const logged = await tableExists(db, 'tmdb_identity_changes');
  const skip = logged
    ? 'AND NOT EXISTS (SELECT 1 FROM tmdb_identity_changes c WHERE c.movie_id=m.id AND c.kind IN (\'blocked\',\'conflict\') ' +
      `AND (c.reason='undone' OR c.created_at > now() - interval '${BLOCK_RETRY_DAYS} days')) `
    : '';
  const result = await db.query(
    'SELECT m.* FROM movies m ' +
    "WHERE m.catalog_state='ready' AND m.tmdb_id IS NULL AND m.tmdb_match_status='verified' AND m.tmdb_match_id IS NOT NULL " +
    'AND m.tmdb_match_media_type IS NOT NULL AND ($2::uuid IS NULL OR m.id > $2::uuid) ' + skip +
    'ORDER BY m.id LIMIT $1',
    [Math.max(1, Math.floor(limit)), afterId]
  );
  return result.rows;
}

/** TMDB's season count for a series; null when unknown. Network: worker/scripts only. */
export async function tmdbSeasonCount(tmdbId, options = {}) {
  const body = await fetchTmdb('/tv/' + tmdbId, { language: '', ...options });
  const total = Number(body?.number_of_seasons);
  return Number.isInteger(total) && total > 0 ? total : null;
}

/**
 * Promote one small batch of cast-verified matches to real identities (source 'inferred').
 * `seasonsFor(tmdbId)` supplies a series' season count only when its season is not evident
 * from the row; it defaults to TMDB when a key is configured. In dry-run nothing is written,
 * so callers page with `afterId` (the returned `lastId`).
 */
export async function promoteVerifiedMatches({
  mode = config.tmdbIdentityMode, limit = config.tmdbIdentityPromoteBatch, afterId = null, seasonsFor, assign = assignTmdbIdentity, list = listPromotionCandidates
} = {}) {
  const stats = { mode, checked: 0, assigned: 0, merged: 0, planned: { assign: 0, merge: 0 }, noop: 0, blocked: 0, conflict: 0, deferred: 0, reasons: {}, slugs: [], lastId: afterId };
  if (mode === 'off') return stats;
  const lookup = seasonsFor ?? (config.tmdbEnabled && config.tmdbApiKey ? tmdbSeasonCount : null);
  const rows = await list(limit, { afterId });
  const slugs = new Set();
  let failedInRow = 0;
  for (const row of rows) {
    stats.checked += 1;
    stats.lastId = row.id;
    const mediaType = row.tmdb_match_media_type;
    let numberOfSeasons = null;
    if (lookup && needsSeasonCount(row, mediaType)) {
      // Only an answer may block the row for BLOCK_RETRY_DAYS: after a failed call it stays a candidate.
      if (failedInRow >= LOOKUP_FAILURES_MAX) { stats.deferred += 1; continue; }
      try {
        numberOfSeasons = await lookup(Number(row.tmdb_match_id));
        failedInRow = 0;
      } catch (error) {
        if (error?.status !== 404) { failedInRow += 1; stats.deferred += 1; continue; }
      }
    }
    const result = await assign(row.id, { tmdbId: Number(row.tmdb_match_id), mediaType, numberOfSeasons },
      { source: 'inferred', evidence: row.tmdb_match_evidence ?? null, mode });
    if (result.action === 'planned') stats.planned[result.plan] += 1;
    else if (result.action === 'assigned') stats.assigned += 1;
    else if (result.action === 'merged') stats.merged += 1;
    else if (result.action in stats) stats[result.action] += 1;
    if (result.reason && !['planned', 'assigned', 'merged'].includes(result.action)) {
      stats.reasons[result.reason] = (stats.reasons[result.reason] || 0) + 1;
    }
    if (result.action === 'assigned' || result.action === 'merged') for (const slug of result.slugs) slugs.add(slug);
  }
  stats.slugs = [...slugs];
  return stats;
}

// ---------------------------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------------------------

/**
 * Put the `before` columns back on `row`. movies_imdb_identity_idx allows one season-less row per
 * (imdb_id, media_type) and seasons of a series share the imdb id, so putting a season back to null can
 * collide with its sibling: the imdb id of the row being restored is then dropped (it only duplicated
 * the sibling's) and returned.
 */
async function restoreIdentity(client, row, before) {
  const values = { ...(await withExistingAssets(client, before || {})) };
  const imdb = 'tmdb_season_number' in values && values.tmdb_season_number == null ? values.imdb_id ?? row.imdb_id : null;
  const clash = imdb && (await client.query(
    'SELECT 1 FROM movies WHERE imdb_id=$1 AND media_type=$2 AND tmdb_season_number IS NULL AND id<>$3 LIMIT 1',
    [imdb, row.media_type, row.id]
  )).rowCount > 0;
  if (clash) {
    await client.query('UPDATE movies SET imdb_id=NULL, updated_at=now() WHERE id=$1', [row.id]);
    delete values.imdb_id;
  }
  await setColumns(client, row.id, values);
  return clash ? imdb : null;
}

/**
 * Reverses one tmdb_identity_changes row (kind 'assign' or 'merge'). Refuses when the identity
 * has changed since. Restores the dropped row, its sources, favorites and history, and the
 * survivor's overwritten fields; hero_trending_entries is a derived snapshot and is only moved
 * back when it moved. The restored titles are marked 'undone' so promotion never retries them, and
 * their reviews are due at once. `userRowsSkipped`: rows of accounts deleted since the merge.
 */
export async function undoTmdbIdentity(changeId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const change = (await client.query('SELECT * FROM tmdb_identity_changes WHERE id=$1 FOR UPDATE', [changeId])).rows[0];
    if (!change || !['assign', 'merge'].includes(change.kind)) {
      await client.query('ROLLBACK');
      return { action: 'noop', reason: change ? 'not-undoable' : 'change-missing' };
    }
    if (change.undone_at) { await client.query('ROLLBACK'); return { action: 'noop', reason: 'already-undone' }; }
    const row = (await client.query('SELECT * FROM movies WHERE id=$1 FOR UPDATE', [change.movie_id])).rows[0];
    if (!row) { await client.query('ROLLBACK'); return { action: 'noop', reason: 'row-missing' }; }
    if (!holdsTuple(row, { tmdbId: change.tmdb_id, mediaType: change.media_type, season: change.season })) {
      await client.query('ROLLBACK');
      return { action: 'noop', reason: 'identity-changed-since' };
    }

    const slugs = [row.canonical_slug];
    let restoredId = row.id;
    let imdbCleared = null;
    let userRowsSkipped = 0;
    if (change.kind === 'assign') {
      imdbCleared = await restoreIdentity(client, row, change.before);
    } else {
      const meta = change.meta || {};
      const merge = (await client.query('SELECT * FROM movie_merges WHERE id=$1', [change.merge_id])).rows[0];
      if (!merge) { await client.query('ROLLBACK'); return { action: 'noop', reason: 'snapshot-missing' }; }
      const exists = (await client.query('SELECT 1 FROM movies WHERE id=$1 OR canonical_slug=$2', [merge.dropped_movie_id, merge.dropped_slug])).rowCount;
      if (exists) { await client.query('ROLLBACK'); return { action: 'noop', reason: 'dropped-row-exists' }; }
      restoredId = merge.dropped_movie_id;
      slugs.push(merge.dropped_slug);
      // Survivor first (frees the identity if it took it from the holder), then the dropped row.
      imdbCleared = await restoreIdentity(client, row, change.before);
      await setColumns(client, row.id, await withExistingAssets(client, meta.changedBefore || {}));
      await client.query('DELETE FROM movie_slug_aliases WHERE slug=$1', [merge.dropped_slug]);
      await insertSnapshot(client, 'movies', [await withExistingAssets(client, merge.dropped_row)]);
      await client.query('UPDATE movie_provider_sources SET movie_id=$1, updated_at=now() WHERE id = ANY($2::bigint[]) AND movie_id=$3',
        [restoredId, merge.moved_source_ids, row.id]);
      if (meta.favoritesInserted?.length) {
        await client.query('DELETE FROM user_favorites WHERE movie_id=$1 AND user_id = ANY($2::uuid[])', [row.id, meta.favoritesInserted]);
      }
      userRowsSkipped += await restoreUserRows(client, 'user_favorites', merge.favorites, restoredId);
      if (meta.historyInserted?.length) {
        await client.query('DELETE FROM user_history WHERE movie_id=$1 AND user_id = ANY($2::uuid[])', [row.id, meta.historyInserted]);
      }
      for (const kept of meta.historyOverwritten || []) {
        await client.query(
          'UPDATE user_history SET watched_at=$3, server_name=$4, episode_key=$5, episode_name=$6 WHERE user_id=$1 AND movie_id=$2',
          [kept.user_id, row.id, kept.watched_at, kept.server_name, kept.episode_key, kept.episode_name]);
      }
      userRowsSkipped += await restoreUserRows(client, 'user_history', merge.history, restoredId);
      if (meta.heroMoved) {
        await client.query('UPDATE hero_trending_entries SET movie_id=$1 WHERE movie_id=$2', [restoredId, row.id]);
      }
      if (meta.reviewIds?.length) await client.query('UPDATE movie_reviews SET movie_id=$1 WHERE id = ANY($2::uuid[]) AND movie_id=$3', [restoredId, meta.reviewIds, row.id]);
      if (meta.aiRuns?.length) await client.query('UPDATE tmdb_match_ai_runs SET movie_id=$1 WHERE id = ANY($2::bigint[]) AND movie_id=$3', [restoredId, meta.aiRuns, row.id]);
      if (meta.aliasSlugs?.length) await client.query('UPDATE movie_slug_aliases SET movie_id=$1 WHERE slug = ANY($2::text[])', [restoredId, meta.aliasSlugs]);
    }
    // The merge dropped the reviews both rows had, and those fetched since are the reversed identity's.
    await client.query('UPDATE movies SET reviews_checked_at=NULL, reviews_next_retry_at=NULL WHERE id = ANY($1::uuid[])', [[row.id, restoredId]]);
    await client.query('UPDATE tmdb_identity_changes SET undone_at=now() WHERE id=$1', [changeId]);
    // A person reversed this: the provider pass must not write the same identity straight back.
    await pinRows(client, [row.id, restoredId]);
    for (const id of new Set([row.id, restoredId])) {
      await logChange(client, { movieId: id, kind: 'blocked', source: change.source, tmdbId: change.tmdb_id, mediaType: change.media_type, season: change.season, reason: 'undone' });
    }
    await client.query('COMMIT');
    return { action: 'undone', kind: change.kind, survivorId: row.id, restoredId, slugs, ...(imdbCleared ? { imdbCleared } : {}), ...(userRowsSkipped ? { userRowsSkipped } : {}) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
