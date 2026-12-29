// The sync cycle as an ordered list of phases (SYNC.md "Cycle order"). The passes are injected, so
// the order, the guards and the error handling can be tested without importing worker.js (top-level
// await, starts the loops). A cycle session (workerCycle.js) runs the list, driven by the worker's
// own loop or, phase by phase over HTTP, by n8n (workerControl.js).

// Invalidation #1 sends these passes' slugs first; every other catalog pass follows in phase order.
const CATALOG_SLUGS_FIRST = ['duplicate-merge', 'provider-ids', 'stale-sources'];

/** Every slug the bucket's phases returned so far in this cycle, without repeats. */
export function bucketSlugs(phases, ctx, bucket) {
  const names = phases.filter((phase) => phase.bucket === bucket).map((phase) => phase.name);
  const ordered = [
    ...CATALOG_SLUGS_FIRST.filter((name) => names.includes(name)),
    ...names.filter((name) => !CATALOG_SLUGS_FIRST.includes(name))
  ];
  return [...new Set(ordered.flatMap((name) => ctx.slugs.get(name) ?? []))];
}

const isScalar = (value) => ['number', 'string', 'boolean'].includes(typeof value);

/** The part of a pass's stats worth showing: scalars and flat { reason: count } objects, no lists. */
function plainStats(stats = {}) {
  const out = {};
  for (const [key, value] of Object.entries(stats)) {
    if (isScalar(value)) out[key] = value;
    else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const counts = Object.entries(value).filter(([, count]) => typeof count === 'number');
      if (counts.length) out[key] = Object.fromEntries(counts);
    }
  }
  return out;
}

const errorText = (error) => String(error?.message || error).slice(0, 500);

// Fewer failed items than this may be one flaky title, not a broken dependency.
const ALL_FAILED_MIN = 3;

/**
 * Why a phase that answered did not do its work, or null: the pass failed (`error` is its message; its
 * catch kept the cycle going), its model call failed (`aiError`), or every one of its items did (`error` or
 * `errors` is a count). A few failed items are normal: they back off on their own.
 */
export function phaseFailure(stats = {}) {
  for (const reason of [stats.error, stats.aiError]) {
    if (typeof reason === 'string') return reason.slice(0, 500) || 'failed';
  }
  const failed = Number(stats.error ?? stats.errors);
  return failed >= ALL_FAILED_MIN && failed >= stats.checked ? 'all ' + stats.checked + ' items failed' : null;
}

/** Why a crawl did not do its work, or null. A title whose detail page failed may still be imported from its list entry. */
function crawlError({ error, imported, failed }) {
  if (error) return errorText(error);
  return failed >= ALL_FAILED_MIN && failed >= imported ? failed + ' titles failed' : null;
}

/** A pass returns nothing, its changed slugs, or { slugs, stats }. */
function toResult(value) {
  if (Array.isArray(value)) return { slugs: value, stats: {} };
  return { slugs: value?.slugs ?? [], stats: plainStats(value?.stats) };
}

export function describePhases(phases) {
  return phases.map(({ name, step, locked, bucket, catches }) => ({ name, step, locked, bucket, catches }));
}

/**
 * Build the phase list. `headProviders` are all providers, in run order: each one always has its head
 * phase, so the list (and the n8n workflow that mirrors it) does not depend on SYNC_PROVIDERS; a
 * provider that setting leaves out is skipped.
 *
 * A phase: `name` (stable id: URL segment and n8n node name), `step` (SYNC.md number, 0 = hero),
 * `locked` (runs under catalogLock), `bucket` (which invalidation its slugs join: `catalog` #1, `enrichment`
 * #2, `detail` #2 for a change that only the movie's detail page shows), `catches` (false:
 * an error ends the cycle), `when(ctx)` (true, or why it is skipped; false = nothing to do), `run(ctx)`.
 * ctx = { slugs: Map<phase name, slugs>, invalidated: Set<bucket> }, one per cycle.
 */
export function createWorkerPhases({
  config,
  headProviders,
  passes = {},
  isStopping = () => false,
  aiLoopEnabled = () => true,
  invalidateForSlugs,
  buildSnapshot,
  now = Date.now,
  log = console
}) {
  let lastBackfillRunAt = 0;
  let lastMdblistBackfillRunAt = 0;

  const tmdb = (enabled = true) => config.tmdbEnabled && enabled && config.tmdbApiKey;
  const mdblist = () => config.mdblistEnabled && config.mdblistApiKeys.length;

  const syncProviders = new Set(config.syncProviders.map((name) => String(name).toLowerCase()));

  const enabledWhen = (condition) => () => (condition() ? true : 'disabled');
  // After SIGTERM the pass is skipped, so the worker exits within Docker's stop grace.
  const unlessStopping = (condition = () => true) => () => {
    if (isStopping()) return 'stopping';
    return condition() ? true : 'disabled';
  };
  const run = (name) => async () => toResult(await passes[name]());
  const runCaught = (name, label) => async () => {
    try {
      return toResult(await passes[name]());
    } catch (error) {
      log.warn('[worker] ' + label + ' failed', error.message);
      return { slugs: [], stats: { error: errorText(error) } };
    }
  };

  const catalog = (name, step, label, when) => (
    { name, step, locked: true, bucket: 'catalog', catches: true, when, run: runCaught(name, label) }
  );
  // Without a label the pass has no catch: its error ends the cycle.
  const enrichment = (name, label, condition, bucket = 'enrichment') => ({
    name, step: 9, locked: true, bucket, catches: Boolean(label), when: unlessStopping(condition),
    run: label ? runCaught(name, label) : run(name)
  });

  const phases = [
    {
      name: 'hero-trending', step: 0, locked: false, bucket: null, catches: false,
      when: enabledWhen(() => tmdb()), run: run('hero-trending')
    },
    ...headProviders.map((provider) => ({
      name: provider.name.toLowerCase() + '-head', step: 1, locked: true, bucket: 'catalog', catches: false,
      when: unlessStopping(() => config.syncEnabled && syncProviders.has(provider.name.toLowerCase())),
      run: async () => {
        const { changedSlugs, error, ...stats } = await passes.head(provider);
        const reason = crawlError({ ...stats, error });
        return { slugs: changedSlugs, stats: plainStats(reason ? { ...stats, error: reason } : stats) };
      }
    })),
    {
      name: 'backfill', step: 2, locked: true, bucket: 'catalog', catches: false,
      when: () => {
        if (!config.backfillEnabled) return 'disabled';
        if (isStopping()) return 'stopping';
        return now() - lastBackfillRunAt >= config.backfillIntervalMs ? true : 'not-due';
      },
      run: async () => {
        lastBackfillRunAt = now();
        const results = await passes.backfill();
        const sum = (key) => results.reduce((total, result) => total + result[key], 0);
        const errors = results.map(crawlError).filter(Boolean);
        return {
          slugs: results.flatMap((result) => result.changedSlugs),
          stats: {
            providers: results.length, imported: sum('imported'), failed: sum('failed'),
            ...(errors.length ? { error: errors.join('; ') } : {})
          }
        };
      }
    },
    catalog('stale-sources', 3, 'stale source pass', unlessStopping(() => config.staleSourceMode !== 'off')),
    catalog('image-heal', 4, 'image heal pass', unlessStopping(() => config.imageHealEnabled)),
    catalog('image-host-check', 4, 'image host check', unlessStopping(() => config.imageHostCheckEnabled)),
    // The two TMDB image passes never had a stopping guard: they still run after SIGTERM.
    catalog('tmdb-images', 5, 'tmdb image pass', enabledWhen(() => tmdb(config.tmdbImageSyncEnabled))),
    catalog('tmdb-image-fallback', 5, 'tmdb image fallback pass', enabledWhen(() => tmdb(config.tmdbImageFallbackEnabled))),
    catalog('provider-ids', 6, 'provider identity pass', unlessStopping(() => config.providerTmdbMode !== 'off')),
    catalog('duplicate-merge', 7, 'duplicate merge pass', unlessStopping(() => config.mergeDuplicatesMode !== 'off')),
    {
      name: 'invalidate-catalog', step: 8, locked: true, bucket: null, catches: false, when: () => true,
      run: async (ctx) => {
        const changedSlugs = bucketSlugs(phases, ctx, 'catalog');
        let error = null;
        if (changedSlugs.length > 0) {
          error = await invalidateForSlugs(changedSlugs);
          log.log('[worker] resource invalidation changed=' + changedSlugs.length + ' home precomputed');
        } else {
          log.warn('[worker] no canonical changes; existing cache remains active');
        }
        ctx.invalidated.add('catalog');
        // Nothing to invalidate says nothing about the frontend: `checked: 0` leaves an alert as it is.
        return { slugs: [], stats: { invalidated: changedSlugs.length, ...(!changedSlugs.length && { checked: 0 }), ...(error && { error }) } };
      }
    },
    enrichment('mdblist-ratings', null, () => mdblist()),
    enrichment('tmdb-lookups', null, () => tmdb(config.tmdbLookupEnabled), null),
    enrichment('tmdb-recommendations', 'tmdb recommendations pass', () => tmdb(config.tmdbRecommendationsEnabled), null),
    enrichment('tmdb-credits', 'tmdb credits pass', () => tmdb(config.tmdbCreditsEnabled)),
    // No page shows the reviews themselves, only the summary written from them below.
    enrichment('tmdb-reviews', 'tmdb reviews pass', () => tmdb(config.tmdbReviewsEnabled), null),
    enrichment('tmdb-match', 'tmdb match pass', () => tmdb(config.tmdbMatchEnabled)),
    // With the loop on, its own wake-ups spend the AI budget; the two never run the same pass.
    enrichment('tmdb-ai-match', 'tmdb ai match pass', () => !aiLoopEnabled()),
    // Dry-run is the report script's job: it cannot page, so every cycle would replay the same batch.
    enrichment('tmdb-identity-promote', 'tmdb identity promotion', () => config.tmdbIdentityMode === 'apply'),
    enrichment('tmdb-season-infer', 'tmdb season infer', () => config.tmdbSeasonInferMode !== 'off'),
    enrichment('tmdb-lookup-correct', 'tmdb lookup correction', () => config.tmdbMatchEnabled),
    enrichment('tmdb-descriptions', 'tmdb descriptions pass', () => tmdb(config.tmdbDescriptionsEnabled)),
    enrichment('review-summaries', 'review summary pass', () => config.reviewSummaryEnabled, 'detail'),
    {
      name: 'mdblist-backfill', step: 9, locked: true, bucket: 'enrichment', catches: false,
      when: () => {
        if (isStopping()) return 'stopping';
        if (!config.mdblistBackfillEnabled || !config.mdblistApiKeys.length) return 'disabled';
        return now() - lastMdblistBackfillRunAt >= config.mdblistBackfillIntervalMs ? true : 'not-due';
      },
      run: async () => {
        lastMdblistBackfillRunAt = now();
        return toResult(await passes['mdblist-backfill']());
      }
    },
    {
      name: 'invalidate-enrichment', step: 10, locked: true, bucket: null, catches: true,
      when: (ctx) => ['enrichment', 'detail'].some((bucket) => bucketSlugs(phases, ctx, bucket).length > 0),
      run: async (ctx) => {
        const changedSlugs = bucketSlugs(phases, ctx, 'enrichment');
        const detailSlugs = bucketSlugs(phases, ctx, 'detail').filter((slug) => !changedSlugs.includes(slug));
        const errors = [];
        try {
          if (changedSlugs.length) errors.push(await invalidateForSlugs(changedSlugs));
          ctx.invalidated.add('enrichment');
          if (detailSlugs.length) errors.push(await invalidateForSlugs(detailSlugs, { detailOnly: true }));
          ctx.invalidated.add('detail');
        } catch (error) {
          log.warn('[worker] rating invalidation failed', error.message);
          return { slugs: [], stats: { error: errorText(error) } };
        }
        const error = errors.filter(Boolean).join('; ');
        return { slugs: [], stats: { invalidated: changedSlugs.length, detailOnly: detailSlugs.length, ...(error && { error }) } };
      }
    },
    // Always runs; the session also builds it when the cycle ends early (workerCycle.js).
    {
      name: 'list-snapshot', step: 11, locked: true, bucket: null, catches: true, when: () => true,
      run: async () => {
        const built = await buildSnapshot();
        return { slugs: [], stats: built === false ? { error: 'the list snapshot was not rebuilt' } : {} };
      }
    },
    {
      name: 'image-prewarm', step: 12, locked: true, bucket: null, catches: false,
      when: unlessStopping(() => config.imagePrewarmEnabled), run: run('image-prewarm')
    }
  ];
  return phases;
}
