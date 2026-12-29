const DAY_MS = 24 * 60 * 60 * 1000;
// A source is only retired after two 404s at least this far apart: longer than the backfill takes to show every
// listed title again (SWEEP_CYCLE_DAYS plus the walk, for NguonC 14.1 days at best on 2026-12-29: 3400 pages, 5 a
// cycle), with room for failed pages and a longer list, so the list has had its say.
export const NOT_FOUND_MIN_GAP_MS = 21 * DAY_MS;

const HOUR_MS = 60 * 60 * 1000;
// Delays applied when a refresh attempt does not end in a successful upsert.
export const NOT_FOUND_RECHECK_MS = NOT_FOUND_MIN_GAP_MS + HOUR_MS;
export const DRY_RUN_CONFIRMED_RECHECK_MS = 3 * DAY_MS;
export const TRANSIENT_RECHECK_MS = DAY_MS;
// A unique violation is deterministic, so retrying every cycle cannot succeed.
export const CONFLICT_RECHECK_MS = DAY_MS;

// Before a source is retired, its provider must still answer for titles known to be alive: this many are asked,
// this share must answer. A 404 rate cannot tell the two apart: 18 of 20 in one pass was a real takedown (2026-12-28).
export const CONTROL_SAMPLE = 5;
export const CONTROL_MIN_SHARE = 0.6;

export function isNotFound(error) {
  return Number(error?.status) === 404;
}

async function defer(deps, row, delayMs, log) {
  try { await deps.defer(row.id, delayMs); }
  catch (error) { log.warn('[worker] stale source defer failed for ' + row.provider_slug, error.message); }
}

/** Whether `provider` still answers for titles whose detail worked lately. No such title counts as no. */
async function detailAnswers(provider, flaggedIds, { deps, settings, log }) {
  let controls;
  try {
    controls = await deps.listControls(provider.name, settings.staleMs, flaggedIds, CONTROL_SAMPLE);
  } catch (error) {
    log.warn('[worker] stale source control sample failed', error.message);
    return false;
  }
  let answered = 0;
  for (const control of controls) {
    try {
      await provider.detail(control.provider_slug);
      answered += 1;
    } catch { /* counted as no answer */ }
  }
  const ok = answered > 0 && answered >= controls.length * CONTROL_MIN_SHARE;
  if (!ok) log.warn('[worker] stale source guard: ' + provider.name + ' answered for ' + answered + '/' + controls.length + ' control titles; nothing retired');
  return ok;
}

/** Mode 'apply': retire the confirmed sources movie by movie, inside the guard and the daily limit. */
async function retireFlagged({ flagged, byName, deps, settings, isStopping, log, stats }) {
  const flaggedIds = flagged.map((row) => row.id);
  const trusted = new Set();
  for (const name of new Set(flagged.map((row) => row.provider))) {
    if (!isStopping() && await detailAnswers(byName.get(name), flaggedIds, { deps, settings, log })) trusted.add(name);
  }
  let budget = await deps.deletionsToday().then((used) => settings.maxDeletesPerDay - used, (error) => {
    log.warn('[worker] stale source deletion count failed; nothing deleted', error.message);
    return 0;
  });

  const kept = [];
  const byMovie = new Map();
  for (const row of flagged) {
    if (trusted.has(row.provider)) byMovie.set(row.movie_id, [...(byMovie.get(row.movie_id) ?? []), row]);
    else kept.push(row);
  }
  if (!isStopping()) stats.guarded = kept.length;
  for (const [movieId, rows] of byMovie) {
    const result = isStopping() ? null : await deps.retire(movieId, rows.map((row) => row.id), { allowDelete: budget > 0 }).catch((error) => {
      log.warn('[worker] stale source retire failed for ' + rows[0].provider_slug, error.message);
      return null;
    });
    // Not marked (failed, limit reached, already unavailable or interrupted): do not return to the head.
    const marked = new Set((result?.marked ?? []).map(String));
    kept.push(...rows.filter((row) => !marked.has(String(row.id))));
    if (result?.capped) stats.capped += 1;
    if (!marked.size) continue;
    stats.marked += marked.size;
    stats.changedSlugs.push(result.slug);
    if (result.deleted) {
      budget -= 1;
      stats.deleted += 1;
      log.warn('[worker] stale source deleted movie ' + result.slug + ' (no available source left)');
    }
  }
  if (stats.capped) log.warn('[worker] stale source daily delete limit ' + settings.maxDeletesPerDay + ' reached; movies kept=' + stats.capped);
  for (const row of kept) await defer(deps, row, TRANSIENT_RECHECK_MS, log);
}

/**
 * Re-fetch detail for sources the sync no longer touches and force an upsert.
 *
 * Only a 404 counts toward unavailability; every other failure is transient and
 * is logged and forgotten. Availability changes only in mode 'apply', after two
 * 404s NOT_FOUND_MIN_GAP_MS apart with no list page showing the title in between
 * (`listed`: one did, so the source is kept). Returns counters plus the canonical slugs
 * whose rows changed, for the cycle's invalidation. Every attempt that does not
 * end in a successful upsert defers the source through deps.defer, so a failing
 * source cannot hold the head of the queue. In 'apply', a movie left with no
 * available source is hard-deleted (deps.retire), at most settings.maxDeletesPerDay a day (`capped`), and
 * only while its provider answers for control titles (`guarded`): a provider that moves its API answers 404
 * for everything.
 */
export async function refreshStaleSources({ mode, providers, deps, settings, isStopping = () => false, log = console }) {
  const stats = {
    mode, checked: 0, refreshed: 0, unchanged: 0, notFound: 0, listed: 0, transient: 0, conflicts: 0, deferred: 0,
    wouldMark: 0, guarded: 0, capped: 0, marked: 0, deleted: 0, unseen: 0, noSourceMovies: 0, changedSlugs: [], durationMs: 0
  };
  if (mode === 'off' || !providers.length) return stats;
  const startedAt = Date.now();
  const byName = new Map(providers.map((provider) => [provider.name, provider]));
  const rows = await deps.listStale([...byName.keys()], settings.staleMs, settings.batch);
  const flagged = [];

  await deps.mapLimit(rows, settings.concurrency, async (row) => {
    if (isStopping()) return;
    const provider = byName.get(row.provider);
    const key = row.provider + '/' + row.provider_slug;
    stats.checked += 1;
    try {
      const { normalized } = await provider.detail(row.provider_slug);
      const result = await deps.upsert(normalized);
      stats.refreshed += 1;
      if (result.changed) stats.changedSlugs.push(result.movie.canonical_slug);
      else stats.unchanged += 1;
      stats.changedSlugs.push(...(result.hiddenSlugs ?? []));
    } catch (error) {
      if (error?.code === '23505') {
        stats.conflicts += 1;
        log.warn('[worker] stale source ' + key + ' unique conflict, backing off', error.message);
        await defer(deps, row, CONFLICT_RECHECK_MS, log);
        return;
      }
      if (!isNotFound(error)) {
        stats.transient += 1;
        log.warn('[worker] stale source ' + row.provider + '/' + row.provider_slug + ' refresh failed', error.message);
        await defer(deps, row, TRANSIENT_RECHECK_MS, log);
        return;
      }
      stats.notFound += 1;
      const state = await deps.recordNotFound(row.id, NOT_FOUND_MIN_GAP_MS).catch((recordError) => {
        log.warn('[worker] stale source 404 record failed for ' + row.provider_slug, recordError.message);
        return null;
      });
      if (state?.listed) stats.listed += 1;
      if (!state || state.listed) await defer(deps, row, TRANSIENT_RECHECK_MS, log);
      else if (!state.confirmed) await defer(deps, row, NOT_FOUND_RECHECK_MS, log);
      else {
        flagged.push(row);
        if (mode === 'dry-run') await defer(deps, row, DRY_RUN_CONFIRMED_RECHECK_MS, log);
      }
    }
  });

  stats.wouldMark = flagged.length;
  const movieIds = [...new Set(flagged.map((row) => row.movie_id))];
  const flaggedIds = flagged.map((row) => row.id);
  // Counted before apply deletes anything, so the line reads the same in both modes.
  stats.noSourceMovies = await deps.countNoSource(movieIds, flaggedIds).catch((error) => {
    log.warn('[worker] stale source no-source count failed', error.message);
    return 0;
  });
  if (mode === 'apply' && flagged.length) await retireFlagged({ flagged, byName, deps, settings, isStopping, log, stats });
  try {
    stats.unseen = await deps.countUnseen([...byName.keys()], settings.staleMs);
    stats.deferred = await deps.countDeferred([...byName.keys()], settings.staleMs);
  } catch (error) {
    log.warn('[worker] stale source stats failed', error.message);
  }
  for (const row of flagged) {
    if (mode === 'dry-run') log.log('[worker] stale source dry-run would mark unavailable ' + row.provider + '/' + row.provider_slug);
  }
  stats.durationMs = Date.now() - startedAt;
  return stats;
}

export function formatStaleStats(stats) {
  return 'mode=' + stats.mode + ' checked=' + stats.checked + ' refreshed=' + stats.refreshed +
    ' unchanged=' + stats.unchanged + ' notFound=' + stats.notFound + ' listed=' + stats.listed + ' transient=' + stats.transient +
    ' conflicts=' + stats.conflicts + ' deferred=' + stats.deferred +
    ' wouldMark=' + stats.wouldMark + ' guarded=' + stats.guarded + ' capped=' + stats.capped + ' marked=' + stats.marked + ' deleted=' + stats.deleted +
    ' noSourceMovies=' + stats.noSourceMovies + ' unseenSinceSweep=' + stats.unseen +
    ' durationMs=' + stats.durationMs;
}
