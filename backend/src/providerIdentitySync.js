/**
 * Worker pass that adopts the TMDB / IMDb ids NguonC and KKPhim publish (rules in
 * providerIdentity.js). Two steps, both worker only, never a request path, run inside the sync cycle
 * (which holds catalogLock) before cache invalidation:
 *
 *  1. List pages: every page the crawl reads (head pages each cycle, the whole catalog once per
 *     SWEEP_CYCLE_DAYS) already carries tmdb/imdb per item; refreshListClaims stores only the identity
 *     keys in the source metadata, called by worker.js syncPage.
 *  2. Resolve: a keyset walk over ready rows that decides each one from its sources' claims and
 *     writes through tmdbIdentity.js (logged in tmdb_identity_changes, undoable). Every decision
 *     lands in provider_identity_reviews; an unchanged fingerprint is skipped next time. A claimed tv
 *     season the source's title does not back is checked with TMDB first (tmdbSeasonInfer.js).
 *
 * PROVIDER_TMDB_MODE=off|dry-run|apply; apply writes only the tiers in PROVIDER_TMDB_TIERS
 * (fill, season, overwrite, merge). Season and overwrite writes share PROVIDER_TMDB_OVERWRITE_PER_DAY.
 */
import { config } from './config.js';
import { pool } from './db.js';
import {
  AI_REVIEW_REASONS, SEASON_REVIEW_REASONS, VERIFY_REASONS, claimFromMetadata, providerYearCheck, claimsKey, decideProviderIdentity, tierEnabled, typeConflict,
  upsertIdentityView
} from './providerIdentity.js';
import { assignTmdbIdentity } from './tmdbIdentity.js';
import { createTmdbClient } from './tmdbMatchAi.js';
import { checkClaimedSeason, doubtfulSeason, inferSeasonFromTmdb } from './tmdbSeasonInfer.js';
import { nguoncSeason } from './duplicateMerge.js';
import { recordReplaced } from './identity.js';
import { findTwinPage } from './repository.js';

export const PASS = 'provider-ids';
export const IDENTITY_KEYS = ['tmdb_id', 'tmdb_type', 'tmdb_season', 'imdb_id'];

// ---------------------------------------------------------------------------------------------
// 1. Ids on list pages

/** The identity keys of a normalized record's metadata, or null when it names neither id. */
export function identityMetaOf(normalized) {
  const metadata = normalized?.metadata || {};
  if (!metadata.tmdb_id && !metadata.imdb_id) return null;
  const meta = {};
  for (const name of IDENTITY_KEYS) {
    if (metadata[name] !== null && metadata[name] !== undefined && metadata[name] !== '') meta[name] = metadata[name];
  }
  return meta;
}

/**
 * Replace the identity keys of stored source metadata by provider slug. Only rows whose metadata
 * actually changes are written; updated_at is left alone (it drives the stale-source queue).
 * A list item without a season keeps the stored season of the same tmdb id (detail records carry
 * it, list items sometimes do not), so the value does not flip between detail and list.
 */
export async function updateSourceIdentityClaims(provider, entries, { db = pool } = {}) {
  if (!entries.length) return 0;
  const result = await db.query(
    'WITH v AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(slug text, meta jsonb)), ' +
    'n AS (SELECT s.id, (COALESCE(s.metadata, \'{}\'::jsonb) - $3::text[]) || v.meta || ' +
    "  CASE WHEN NOT v.meta ? 'tmdb_season' AND s.metadata ? 'tmdb_season' AND s.metadata->'tmdb_id' = v.meta->'tmdb_id' " +
    "    AND s.metadata->'tmdb_type' IS NOT DISTINCT FROM v.meta->'tmdb_type' " +
    "  THEN jsonb_build_object('tmdb_season', s.metadata->'tmdb_season') ELSE '{}'::jsonb END AS next, s.metadata AS prev " +
    '  FROM movie_provider_sources s JOIN v ON s.provider=$1 AND s.provider_slug=v.slug) ' +
    'UPDATE movie_provider_sources s SET metadata=n.next FROM n WHERE s.id=n.id AND n.next IS DISTINCT FROM n.prev',
    [provider, JSON.stringify(entries), IDENTITY_KEYS]
  );
  return result.rowCount;
}

/**
 * Refresh the stored ids from one list page the crawl just read. A page's unchanged items never reach the
 * detail upsert, so this is how an id a provider adds or corrects later gets in. Returns the sources changed.
 */
export async function refreshListClaims(provider, items, normalize, { settings = config, update = updateSourceIdentityClaims } = {}) {
  if (settings.providerTmdbMode === 'off') return 0;
  const entries = [];
  for (const item of items) {
    const normalized = normalize(provider, item);
    const meta = identityMetaOf(normalized);
    if (meta && normalized.providerSlug) entries.push({ slug: normalized.providerSlug, meta });
  }
  return update(provider.name, entries);
}

// ---------------------------------------------------------------------------------------------
// 2. Resolve

const resolveCursor = { afterId: null };

const PROVIDER_CLAIMS =
    'COALESCE((SELECT jsonb_agg(jsonb_build_object(\'provider\', s.provider, \'slug\', s.provider_slug, ' +
    "  'title', s.metadata->'title', 'original_title', s.metadata->'original_title', 'year', s.metadata->'year', " +
    "  'episode_total', s.metadata->'episode_total', 'meta', " +
    "  jsonb_build_object('tmdb_id', s.metadata->'tmdb_id', 'tmdb_type', s.metadata->'tmdb_type', " +
    "  'tmdb_season', s.metadata->'tmdb_season', 'imdb_id', s.metadata->'imdb_id')) ORDER BY s.provider, s.provider_slug) " +
    '  FROM movie_provider_sources s WHERE s.movie_id=m.id AND s.availability), \'[]\'::jsonb) AS provider_claims';

/** Ready rows in id order with their available sources' identity claims and the last review. */
export async function listProviderIdentityRows(limit, { afterId = null, db = pool } = {}) {
  const result = await db.query(
    'SELECT m.*, ' + PROVIDER_CLAIMS + ', ' +
    'r.claims_key AS review_key, r.status AS review_status, r.outcome AS review_outcome, ' +
    'r.action AS review_action, r.reason AS review_reason, r.decided_at AS review_decided_at ' +
    'FROM movies m LEFT JOIN provider_identity_reviews r ON r.movie_id=m.id ' +
    "WHERE m.catalog_state='ready' AND ($2::uuid IS NULL OR m.id > $2::uuid) ORDER BY m.id LIMIT $1",
    [Math.max(1, Math.floor(limit)), afterId]
  );
  return result.rows;
}

/** The page that already holds this tv season, with its claims; null when there is none. */
export async function findSeasonHolder({ id, season }, exceptId, { db = pool } = {}) {
  const result = await db.query(
    'SELECT m.*, ' + PROVIDER_CLAIMS + " FROM movies m WHERE m.tmdb_id=$1 AND m.tmdb_media_type='tv' AND m.tmdb_season_number=$2 AND m.id<>$3 LIMIT 1",
    [id, season, exceptId]
  );
  return result.rows[0] ?? null;
}

const REVIEW_RETRY_MS = 7 * 86_400_000;

/**
 * Decisions that also rest on what the fingerprint does not hold: a blocked assign on the row in its way, a season
 * question on this row's title and on TMDB's season list. They are asked again after REVIEW_RETRY_MS.
 */
function restsOnOthers({ status, action, reason }) {
  return (status === 'blocked' && action === 'assign') || (status === 'pending' && SEASON_REVIEW_REASONS.has(reason));
}

/** One review row per movie; a settled ('done') row gets resolved_at. */
export async function saveProviderReview(entry, { db = pool } = {}) {
  await db.query(
    'INSERT INTO provider_identity_reviews (movie_id, claims_key, action, reason, tier, status, outcome, candidates, claims, decided_at, resolved_at) ' +
    "VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,now(),CASE WHEN $6='done' THEN now() END) " +
    'ON CONFLICT (movie_id) DO UPDATE SET claims_key=EXCLUDED.claims_key, action=EXCLUDED.action, reason=EXCLUDED.reason, ' +
    'tier=EXCLUDED.tier, status=EXCLUDED.status, outcome=EXCLUDED.outcome, candidates=EXCLUDED.candidates, ' +
    // decided_at only moves when the decision itself changes: a new fingerprint (tiers, mode) with
    // the same queued question must not reopen a review the AI match already ranked.
    // One that is asked again on a timer counts from its last answer.
    'claims=EXCLUDED.claims, resolved_at=EXCLUDED.resolved_at, decided_at=CASE WHEN NOT $10::boolean AND ' +
    'provider_identity_reviews.status=EXCLUDED.status AND provider_identity_reviews.action=EXCLUDED.action ' +
    'AND provider_identity_reviews.reason IS NOT DISTINCT FROM EXCLUDED.reason ' +
    'AND provider_identity_reviews.candidates IS NOT DISTINCT FROM EXCLUDED.candidates ' +
    'THEN provider_identity_reviews.decided_at ELSE now() END',
    [entry.movieId, entry.key, entry.action, entry.reason ?? null, entry.tier ?? null, entry.status, entry.outcome ?? null,
      JSON.stringify(entry.candidates ?? null), JSON.stringify(entry.claims ?? null), restsOnOthers(entry)]
  );
}

/** Season/overwrite writes and merges (any tier) the provider pass made today (UTC), for the daily cap. */
export async function countProviderOverwritesToday({ db = pool } = {}) {
  const result = await db.query(
    "SELECT count(*)::int AS n FROM tmdb_identity_changes WHERE source='provider' AND evidence->>'pass'=$1 " +
    "AND (kind='merge' OR (kind='assign' AND evidence->>'tier' IN ('season','overwrite'))) " +
    "AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
    [PASS]
  );
  return result.rows[0]?.n ?? 0;
}

/** Fill an empty imdb_id unless another season-less row of the same family holds it. */
export async function fillImdbId(row, imdbId, { db = pool } = {}) {
  const result = await db.query(
    'UPDATE movies m SET imdb_id=$2, updated_at=now() WHERE m.id=$1 AND m.imdb_id IS NULL AND (m.tmdb_season_number IS NOT NULL OR NOT EXISTS ' +
    '(SELECT 1 FROM movies o WHERE o.imdb_id=$2 AND o.media_type=m.media_type AND o.tmdb_season_number IS NULL AND o.id<>m.id))',
    [row.id, imdbId]
  );
  return result.rowCount > 0;
}

const SEASON_CHECK_MARK = ':season-check';

function settingsFingerprint(settings) {
  return settings.providerTmdbMode + ':' + [...(settings.providerTmdbTiers || [])].sort().join(',');
}

/** What the decision depends on: claims, the row's own identity, the pin and the mode/tiers. */
export function reviewFingerprint(row, claims, settings) {
  return claimsKey(claims) + '#' + [row.tmdb_id ?? '', row.tmdb_media_type ?? '', row.tmdb_season_number ?? '',
    row.imdb_id ?? '', row.tmdb_identity_pinned === true ? 'p' : '', settingsFingerprint(settings)].join(':');
}

/** Skip a row whose fingerprint is unchanged and not due again, or one the AI match settled on the same claims. */
export function reviewUnchanged(row, fingerprint, now = Date.now()) {
  if (!row.review_key) return false;
  if (row.review_key === fingerprint) {
    return !(restsOnOthers({ status: row.review_status, action: row.review_action, reason: row.review_reason }) &&
      now - new Date(row.review_decided_at).getTime() >= REVIEW_RETRY_MS);
  }
  const claimsPart = fingerprint.slice(0, fingerprint.indexOf('#') + 1);
  return row.review_status === 'done' && String(row.review_outcome || '').startsWith('ai-') && row.review_key.startsWith(claimsPart);
}

function claimsOf(row) {
  const list = Array.isArray(row.provider_claims) ? row.provider_claims : [];
  return list.map((entry) => claimFromMetadata(entry.provider, entry.meta));
}

/**
 * [{ index, claim, record }] of the claims whose season has to be checked with TMDB. A pinned row is settled, and
 * PROVIDER_TMDB_VERIFY=false turns this check off with the others.
 */
function claimsToCheck(row, claims, settings) {
  if (row.tmdb_identity_pinned === true || settings.providerTmdbVerify === false) return [];
  return claims.map((claim, index) => {
    const source = row.provider_claims[index];
    return { index, claim, record: { title: source.title, original_title: source.original_title, canonical_slug: source.slug, year: source.year, episode_total: source.episode_total } };
  }).filter(({ claim, record }) => claim.season && doubtfulSeason(record, claim.season));
}

/** Season of a tv id with no season anywhere: one TMDB season, else the season inference. */
export function seasonFromShow(row, show) {
  const marker = nguoncSeason(row);
  if (marker) return { season: marker };
  if (!show) return { season: null, reason: 'tmdb-show-missing' };
  if (Number(show.number_of_seasons) === 1) return { season: 1 };
  const inferred = inferSeasonFromTmdb(row, show);
  return inferred.season ? { season: inferred.season } : { season: null, reason: inferred.reason || 'season-unresolved' };
}

/** A /find result naming exactly one movie or tv title. */
export function pickFindResult(body) {
  const movies = Array.isArray(body?.movie_results) ? body.movie_results : [];
  const shows = Array.isArray(body?.tv_results) ? body.tv_results : [];
  if (movies.length + shows.length !== 1) return null;
  const hit = movies[0] || shows[0];
  const id = Number(hit?.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { id, mediaType: movies.length ? 'movie' : 'tv' };
}

/**
 * One resolve batch. deps (tests): settings, list, assign, save, countOverwrites, fillImdb, findTwin, findHolder, client.
 * Returns stats with `slugs` (survivor and dropped slugs of every write) for cache invalidation.
 */
export async function resolveProviderIdentities(deps = {}) {
  const settings = deps.settings ?? config;
  const mode = settings.providerTmdbMode;
  const stats = {
    mode, checked: 0, skipped: 0, assigned: 0, merged: 0, planned: 0, queued: 0, blocked: 0, conflict: 0,
    noop: 0, imdbFilled: 0, lookups: 0, capped: 0, errors: 0, reasons: {}, slugs: []
  };
  if (mode === 'off') return stats;
  const list = deps.list ?? listProviderIdentityRows;
  const assign = deps.assign ?? assignTmdbIdentity;
  const saveReview = deps.save ?? saveProviderReview;
  const fillImdb = deps.fillImdb ?? fillImdbId;
  const findTwin = deps.findTwin ?? findTwinPage;
  const findHolder = deps.findHolder ?? findSeasonHolder;
  const apply = mode === 'apply';
  const rows = await list(settings.providerTmdbBatch, { afterId: resolveCursor.afterId });
  resolveCursor.afterId = rows.length >= settings.providerTmdbBatch ? rows[rows.length - 1].id : null;
  if (!rows.length) return stats;

  const tmdbReady = Boolean(deps.client) || Boolean(settings.tmdbEnabled !== false && settings.tmdbApiKey);
  let client = deps.client ?? null;
  const tmdb = async (path) => {
    if (!tmdbReady) return undefined;
    if (stats.lookups >= settings.providerTmdbLookupsPerCycle) return undefined;
    stats.lookups += 1;
    client ??= createTmdbClient({ concurrency: 2 });
    try { return await client.get(path, { language: '' }); } catch { stats.errors += 1; return undefined; }
  };
  // An unknown count reads as a cap already used up, never as nothing written today.
  let overwrites = apply ? await (deps.countOverwrites ?? countProviderOverwritesToday)().catch((error) => {
    console.warn('[worker] provider ids overwrite count failed; no overwrite or merge this batch: ' + error.message);
    return Infinity;
  }) : 0;
  const bump = (reason) => { if (reason) stats.reasons[reason] = (stats.reasons[reason] || 0) + 1; };
  const slugs = new Set();
  const dropped = new Set();
  const joined = new Set();
  const shows = new Map();
  /** GET /tv/{id}, once per batch; undefined when TMDB gave no answer. */
  const tvShow = async (id) => {
    if (!shows.has(id)) {
      const body = await tmdb('/tv/' + id);
      if (body === undefined) return undefined;
      shows.set(id, body);
    }
    return shows.get(id);
  };
  // true when a source of the page that holds this season belongs to another one, undefined when TMDB gave no answer.
  const holderOfAnotherSeason = async (row, { identity, reason }) => {
    const holder = await findHolder(identity, row.id);
    if (!holder) return false;
    for (const { claim, record } of tmdbReady ? claimsToCheck(holder, claimsOf(holder), settings) : []) {
      if (claim.tmdbId !== identity.id) continue;
      const show = await tvShow(claim.tmdbId);
      if (show === undefined) return undefined;
      const found = checkClaimedSeason(record, claim.season, show);
      if (found.season ? found.season !== identity.season : reason !== 'twin-page' && nguoncSeason(record) !== identity.season) return true;
    }
    return false;
  };

  for (const row of rows) {
    // A merge earlier in this batch deleted this row: its sources are the survivor's now, and a review would name no movie.
    // One that took a row in has other sources than it was read with: its turn comes with the next walk.
    if (dropped.has(row.id) || joined.has(row.id)) { stats.skipped += 1; continue; }
    const claims = claimsOf(row);
    // Without TMDB nothing could ever answer: the claims are decided as they are, and once more when TMDB is there.
    const toCheck = tmdbReady ? claimsToCheck(row, claims, settings) : [];
    // The mark decides every such row once more under the season check, and no other row.
    const keyOf = (state) => reviewFingerprint(state, claims, settings) + (toCheck.length ? SEASON_CHECK_MARK : '');
    const fingerprint = keyOf(row);
    if (reviewUnchanged(row, fingerprint)) { stats.skipped += 1; continue; }
    stats.checked += 1;
    const judged = claims.map((claim, index) => ({ ...claim, named: nguoncSeason({ title: row.provider_claims[index].title, canonical_slug: row.provider_claims[index].slug }) }));
    const seasonChecks = [];
    let seasonMissed = false;
    for (const { index, claim, record } of toCheck) {
      const show = await tvShow(claim.tmdbId);
      if (show === undefined) { seasonMissed = true; break; }
      const found = checkClaimedSeason(record, claim.season, show);
      if (found.season === claim.season) continue;
      judged[index] = { ...judged[index], season: found.season, corrected: found.corrected === true, claimed: claim.season };
      seasonChecks.push({ slug: record.canonical_slug, claimed: claim.season, season: found.season, ...(found.reason ? { reason: found.reason } : {}) });
    }
    if (seasonMissed) {
      // No answer from TMDB is not a confirmed season: no fingerprint, asked again the next time round.
      stats.capped += 1;
      bump('lookup-deferred');
      continue;
    }
    let decision = decideProviderIdentity({ row, claims: judged });
    const review = { movieId: row.id, key: fingerprint, claims: claims.filter((claim) => claim.tmdbId || claim.imdbId) };
    // The stored key describes the row as it is after this decision's writes, so a row is not
    // decided a second time only because its own imdb/tmdb columns were just filled.
    let current = row;
    const save = (entry) => saveReview({ ...entry, key: keyOf(current) });
    let lookupMissed = false;

    if (decision.action === 'find') {
      const body = await tmdb('/find/' + decision.imdbId + '?external_source=imdb_id');
      if (body === undefined) lookupMissed = true;
      const hit = body ? pickFindResult(body) : null;
      if (hit && typeConflict(row, hit.mediaType)) {
        decision = { ...decision, action: 'blocked', reason: 'find-type-mismatch', candidates: [{ id: hit.id, type: hit.mediaType }] };
      } else if (hit) {
        decision = hit.mediaType === 'tv'
          ? { ...decision, action: 'resolve-season', tier: 'fill', identity: { id: hit.id, mediaType: 'tv', season: null }, reason: 'imdb-find' }
          : { ...decision, action: 'assign', tier: 'fill', identity: { id: hit.id, mediaType: 'movie', season: null }, reason: 'imdb-find' };
      } else if (body !== undefined) {
        decision = { ...decision, action: 'none', reason: 'find-no-unique-result' };
      }
    }

    if (decision.action === 'resolve-season') {
      const show = await tvShow(decision.identity.id);
      if (show === undefined) lookupMissed = true;
      else {
        const found = seasonFromShow(row, show);
        decision = found.season
          ? { ...decision, action: 'assign', identity: { ...decision.identity, season: found.season }, seasonFrom: 'tmdb' }
          : { ...decision, action: 'queue', reason: 'season-unresolved', detail: found.reason, candidates: [{ id: decision.identity.id, type: 'tv' }] };
        if (!found.season && !row.tmdb_id) {
          let twin;
          try { twin = await findTwin(row, decision.identity.id); } catch { stats.errors += 1; twin = undefined; }
          if (twin === undefined) lookupMissed = true;
          else if (twin) decision = { ...decision, action: 'assign', tier: 'fill', reason: 'twin-page', identity: { ...decision.identity, season: Number(twin.tmdb_season_number) }, seasonFrom: 'twin:' + twin.canonical_slug };
        }
      }
    }

    // One provider's word for an empty row (or a held id with no season): the TMDB title must exist
    // and fit the row's year, otherwise the id goes to the AI match as a candidate instead.
    if (decision.action === 'assign' && VERIFY_REASONS.has(decision.reason) && settings.providerTmdbVerify !== false) {
      const { id, mediaType } = decision.identity;
      const body = await (mediaType === 'tv' ? tvShow(id) : tmdb('/movie/' + id));
      if (body === undefined) lookupMissed = true;
      else {
        const why = providerYearCheck(row, decision.identity, body);
        if (why) {
          // The imdb id came with the id TMDB just contradicted: it names the same other film.
          const imdb = why.startsWith('tmdb-year-') && decision.imdb?.action === 'fill' ? null : decision.imdb;
          decision = { ...decision, imdb, action: 'queue', reason: 'provider-unverified', detail: why, candidates: [{ id, type: mediaType }] };
        }
      }
    }

    // The page to merge into may itself hold a season TMDB corrects; it has to move first, whichever row comes first.
    let holderMisplaced = false;
    if (!lookupMissed && decision.action === 'assign' && decision.identity.mediaType === 'tv' && decision.identity.season) {
      try { holderMisplaced = await holderOfAnotherSeason(row, decision); } catch { stats.errors += 1; holderMisplaced = undefined; }
      if (holderMisplaced === undefined) lookupMissed = true;
    }

    // imdb: fill only, never overwrite; conflicts are reported in the review, not in tmdb_identity_changes.
    let imdbOutcome = null;
    // An id TMDB has not checked yet fills nothing; without TMDB nothing ever will, so the imdb id goes in.
    if (lookupMissed && tmdbReady) decision = { ...decision, imdb: null };
    if (decision.imdb?.action === 'fill' && !row.imdb_id) {
      if (tierEnabled(settings, 'fill')) {
        let filled;
        try { filled = await fillImdb(row, decision.imdb.imdbId); } catch (error) {
          if (error?.code !== '23505') {
            // Not an answer: leave no fingerprint so the row is decided again the next time round.
            stats.errors += 1;
            bump('imdb-error');
            continue;
          }
          filled = false; // another row took the id since the check
        }
        imdbOutcome = filled ? 'imdb-filled' : 'imdb-taken';
        if (imdbOutcome === 'imdb-filled') { stats.imdbFilled += 1; slugs.add(row.canonical_slug); current = { ...current, imdb_id: decision.imdb.imdbId }; }
      } else imdbOutcome = 'imdb-planned';
    } else if (decision.imdb?.action === 'conflict') imdbOutcome = 'imdb-conflict';

    const withImdb = (outcome) => [outcome, imdbOutcome].filter(Boolean).join(';') || null;

    if (lookupMissed) {
      // TMDB budget or error: leave no fingerprint so the row is decided again the next time round.
      stats.capped += 1;
      bump('lookup-deferred');
      continue;
    }

    if (decision.action === 'assign') {
      const tier = decision.tier;
      const capped = tier === 'season' || tier === 'overwrite';
      const enabled = tierEnabled(settings, tier);
      const overCap = apply && enabled && capped && overwrites >= settings.providerTmdbOverwritePerDay;
      // A merge (any tier) deletes a row: it shares the daily cap with season/overwrite writes.
      const mergeOn = tierEnabled(settings, 'merge');
      const mergeCapped = apply && enabled && mergeOn && overwrites >= settings.providerTmdbOverwritePerDay;
      if (overCap) {
        stats.capped += 1;
        bump('daily-cap');
        continue; // no fingerprint: retried tomorrow
      }
      if (holderMisplaced) {
        stats.blocked += 1;
        bump('holder-season');
        await save({ ...review, action: 'assign', reason: decision.reason, tier, candidates: decision.candidates ?? null, status: 'blocked', outcome: withImdb('holder-season') });
        continue; // asked again after REVIEW_RETRY_MS
      }
      const evidence = { pass: PASS, tier, reason: decision.reason, claims: review.claims, ...(decision.seasonFrom ? { seasonFrom: decision.seasonFrom } : {}),
        ...(seasonChecks.length ? { seasonChecks } : {}) };
      const result = await assign(row.id, {
        tmdbId: decision.identity.id, mediaType: decision.identity.mediaType, season: decision.identity.season ?? null
      }, {
        source: 'provider', evidence, mode: apply && enabled ? 'apply' : 'dry-run', reason: 'provider:' + decision.reason,
        replace: row.tmdb_id !== null && row.tmdb_id !== undefined, guard: true, respectPin: true,
        allowMerge: mergeOn && !mergeCapped
      }).catch((error) => ({ action: 'error', reason: error.message }));
      if (mergeCapped && result.reason === 'merge-disabled') {
        stats.capped += 1;
        bump('daily-cap');
        continue; // the merge waits for tomorrow's cap, no fingerprint
      }
      const base = { ...review, action: 'assign', reason: decision.reason, tier, candidates: decision.candidates ?? null };
      if (result.action === 'assigned' || result.action === 'merged') {
        stats[result.action] += 1;
        if (capped || result.action === 'merged') overwrites += 1;
        for (const slug of result.slugs) slugs.add(slug);
        if (result.action === 'merged') { dropped.add(result.dropId); joined.add(result.survivorId); }
        // The merge kept the holder and deleted this row: its review row would break the foreign key.
        // The survivor's own review is re-decided on its next turn (its identity columns changed).
        if (result.action === 'merged' && result.dropId === row.id) continue;
        current = { ...current, tmdb_id: decision.identity.id, tmdb_media_type: decision.identity.mediaType,
          tmdb_season_number: result.season ?? decision.identity.season ?? null };
        await save({ ...base, status: 'done', outcome: withImdb(result.action) });
      } else if (result.action === 'planned') {
        stats.planned += 1;
        await save({ ...base, status: 'planned', outcome: withImdb('would-' + (result.plan === 'merge' ? 'merge' : 'assign') + (result.dropSlug ? ':' + result.dropSlug : '')) });
      } else if (result.action === 'noop') {
        stats.noop += 1;
        await save({ ...base, status: 'done', outcome: withImdb('noop') });
      } else if (result.action === 'error') {
        stats.errors += 1;
        bump('error');
      } else {
        // blocked / conflict: merge-disabled waits for the merge tier, so it is 'planned'.
        const mergeWait = result.reason === 'merge-disabled';
        stats[mergeWait ? 'planned' : result.action === 'conflict' ? 'conflict' : 'blocked'] += 1;
        bump(result.reason);
        await save({
          ...base, status: mergeWait ? 'planned' : 'blocked',
          outcome: withImdb((mergeWait ? 'would-merge:' + (result.holderSlug || '') : result.reason) || result.action)
        });
      }
      continue;
    }

    if (decision.action === 'queue') {
      stats.queued += 1;
      bump(decision.reason);
      const pendingFor = AI_REVIEW_REASONS.has(decision.reason) || SEASON_REVIEW_REASONS.has(decision.reason);
      await save({
        ...review, action: 'queue', reason: decision.reason, tier: null,
        status: pendingFor ? 'pending' : 'blocked',
        outcome: withImdb(decision.detail ?? (decision.seasons ? 'seasons:' + decision.seasons.join(',') : null)),
        candidates: decision.candidates ?? null
      });
      continue;
    }

    if (decision.action === 'blocked') {
      stats.blocked += 1;
      bump(decision.reason);
      await save({ ...review, action: 'blocked', reason: decision.reason, status: 'blocked', outcome: withImdb(null), candidates: decision.candidates ?? null });
      continue;
    }

    stats.noop += 1;
    await save({ ...review, action: decision.action, reason: decision.reason ?? null, status: imdbOutcome === 'imdb-planned' ? 'planned' : 'done', outcome: withImdb(null) });
  }
  stats.slugs = [...slugs];
  return stats;
}

export function formatProviderIdentityStats(resolved) {
  return '[worker] provider ids mode=' + resolved.mode + ' checked=' + resolved.checked + ' skipped=' + resolved.skipped + ' assigned=' + resolved.assigned + ' merged=' + resolved.merged +
    ' planned=' + resolved.planned + ' queued=' + resolved.queued + ' blocked=' + resolved.blocked + ' conflict=' + resolved.conflict +
    ' imdbFilled=' + resolved.imdbFilled + ' lookups=' + resolved.lookups + ' deferred=' + resolved.capped +
    ' errors=' + resolved.errors + ' reasons=' + JSON.stringify(resolved.reasons);
}

/** Test hook. */
export function resetProviderIdentityCursor() {
  resolveCursor.afterId = null;
}

// ---------------------------------------------------------------------------------------------
// 3. Upsert guard

/**
 * Year check for the ids the sync upsert would write straight into an empty row (the one write path
 * that does not go through resolveProviderIdentities). Called by the worker before upsertCanonical,
 * never inside its transaction. Returns the record unchanged when nothing would be filled or the TMDB
 * title fits the row's year (a tv season the provider numbered wrong is replaced by the one checkClaimedSeason
 * finds); otherwise the record without its TMDB tuple, so upsert fills nothing and
 * providerIdentitySync later decides it (the ids stay in the source metadata). A missing key, an
 * exhausted per-cycle budget or a failed lookup also strip the tuple: unverified ids are never written.
 * One TMDB lookup per row that is about to be filled, cached by title for the process.
 * `relocate` (the audit moving a record, as upsertCanonical's): the page it is on now vouches for nothing, so its ids are
 * checked as a new record's; a TMDB that fails to answer throws (with none configured they are stripped). Few and never
 * repeated, those lookups are outside the budget.
 */
export function createUpsertIdentityGuard({ settings = config, db = pool, client = null } = {}) {
  const budget = Math.max(0, settings.providerTmdbLookupsPerCycle ?? 0);
  const cache = new Map();
  let used = 0;
  let tmdb = client;
  const strip = (record) => ({ ...record, tmdbId: null, tmdbMediaType: null, tmdbSeasonNumber: null });
  // The imdb id stays usable to find the film's own row (a provider's wrong year is common) but is not stored.
  const unverified = (record) => ({ ...strip(record), imdbUnverified: true });

  const guard = async (incoming, { relocate = false } = {}) => {
    if (settings.providerTmdbVerify === false) return incoming;
    const view = upsertIdentityView(incoming, settings);
    const id = Number(view.tmdbId);
    const mediaType = view.tmdbMediaType;
    if (!Number.isSafeInteger(id) || id <= 0 || !['movie', 'tv'].includes(mediaType)) return incoming;
    let season = mediaType === 'tv' ? Number(view.tmdbSeasonNumber) : null;
    if (mediaType === 'tv' && !(Number.isInteger(season) && season >= 1)) return incoming; // upsert fills no tuple without a season

    const existing = (await db.query(
      "SELECT m.year, m.tmdb_id, m.tmdb_media_type, m.tmdb_season_number, m.tmdb_identity_pinned, s.metadata->>'year' AS source_year FROM movie_provider_sources s " +
      'JOIN movies m ON m.id=s.movie_id WHERE s.provider=$1 AND (s.provider_slug=$2 OR s.provider_movie_id=$3) ' +
      'ORDER BY (s.provider_slug=$2) DESC LIMIT 1',
      [incoming.provider, incoming.providerSlug, incoming.providerMovieId]
    ).catch(() => ({ rows: [] }))).rows[0];
    // The upsert will give this record a page of its own on the strength of this id: check it as for a new record.
    const replaced = relocate || recordReplaced(existing, existing?.source_year, view);
    if (existing && !replaced) {
      if (existing.tmdb_identity_pinned === true) return incoming;
      const empty = existing.tmdb_id === null || existing.tmdb_id === undefined;
      const seasonFill = !empty && mediaType === 'tv' && Number(existing.tmdb_id) === id && existing.tmdb_media_type === 'tv' &&
        (existing.tmdb_season_number === null || existing.tmdb_season_number === undefined);
      if (!empty && !seasonFill) return incoming; // a held tuple is never replaced here
    }
    const year = (replaced ? null : existing?.year) ?? incoming.year;
    // Written without an answer the record would stay on the other film's page, with nothing left to tell it by.
    const unanswered = () => {
      if (replaced) throw new Error('TMDB did not confirm the film ' + (relocate ? 'moved with ' : 'that replaced ') + incoming.providerSlug + '; asked again next time');
      return unverified(incoming);
    };
    const key = mediaType + ':' + id;
    let body = cache.get(key);
    if (body === undefined) {
      const ready = Boolean(tmdb) || Boolean(settings.tmdbEnabled !== false && settings.tmdbApiKey);
      if (!ready) return strip(incoming); // no TMDB at all: nothing will ever check the imdb id either
      if (!relocate) {
        if (used >= budget) return unanswered();
        used += 1;
      }
      tmdb ??= createTmdbClient({ concurrency: 2 });
      try { body = await tmdb.get('/' + mediaType + '/' + id, { language: '' }); } catch { return unanswered(); }
      if (body === undefined) return unanswered();
      cache.set(key, body ?? null);
    }
    if (mediaType === 'tv') {
      const record = { title: incoming.title, original_title: incoming.originalTitle, canonical_slug: incoming.providerSlug, year: incoming.year, episode_total: incoming.episodeTotal };
      const found = checkClaimedSeason(record, season, body);
      if (!found.season) return unverified(incoming);
      if (found.corrected) {
        // The record goes to its own season's page; its source metadata keeps the number the provider sent.
        season = found.season;
        incoming = { ...incoming, tmdbSeasonNumber: season };
      }
    }
    const why = providerYearCheck({ year }, { id, mediaType, season }, body);
    if (!why) return incoming;
    // Another year: the id names another film, and the imdb id was copied from the same TMDB entry. A dead id says nothing.
    return why.startsWith('tmdb-year-') ? unverified(incoming) : strip(incoming);
  };
  guard.resetBudget = () => { used = 0; cache.clear(); };
  return guard;
}
