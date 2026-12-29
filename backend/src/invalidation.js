// What the worker does after a set of movies changed, with every collaborator injected so the
// order can be tested without importing worker.js (top-level await, starts the loops).
import { phaseFailure } from './workerPhases.js';
import { listCacheKey, ratingListCacheKey, ratingListInvalidationKeys, RATING_SORT, RATING_SORT_TYPES } from './ratingSort.js';

/**
 * Per-movie keys: they do not depend on the list order, so they can be dropped before the wait for
 * a list snapshot.
 */
export function slugInvalidationKeys(changedSlugs) {
  const keys = [];
  for (const slug of changedSlugs) keys.push('movie:' + slug);
  for (const slug of changedSlugs) keys.push('recommendations:' + slug);
  return keys;
}

/**
 * Home and list pages. Not keyed by which slugs changed: list pages are paginated windows over the
 * whole catalog, so one changed row can move any of them.
 */
export function pageInvalidationKeys({ listTypes, depth }) {
  const keys = ['home'];
  for (const type of listTypes) {
    for (let page = 1; page <= depth; page += 1) keys.push(listCacheKey(type, page, 'new'));
  }
  keys.push(...ratingListInvalidationKeys(listTypes, depth));
  return keys;
}

/** Every Valkey key a set of changed movies can appear in. */
export function invalidationKeys(changedSlugs, settings) {
  return [...pageInvalidationKeys(settings), ...slugInvalidationKeys(changedSlugs)];
}

/**
 * Tells whether an invalidation can drop a key by name, from the same builders as above. Search, cards, person and
 * the list pages past `depth` cannot be named: they only age out, so cache.js keeps their expired answer briefly.
 */
export function createNamedKeyTest(settings) {
  const pages = new Set(pageInvalidationKeys(settings));
  return (key) => pages.has(key) || key.startsWith('movie:') || key.startsWith('recommendations:');
}

/** Next render tags for the same set. */
export function invalidationTags(changedSlugs, { listTypes, depth }) {
  const tags = ['home', 'list'];
  for (const type of listTypes) tags.push('list:' + type);
  for (let page = 1; page <= depth; page += 1) tags.push('page:' + page);
  tags.push(...changedSlugs.map((slug) => 'movie:' + slug));
  return [...new Set(tags)];
}

/**
 * Build (or read) home, pages 1..depth of every list type and of every sortable type's rating
 * list through `getOrBuild`, and return the payloads. Shared by the image prewarm (depth
 * IMAGE_PREWARM_PAGE_DEPTH) and invalidation (depth INVALIDATE_PAGE_DEPTH): same builders, same keys.
 */
export async function warmCatalogPayloads({ getOrBuild, buildHome, buildList, listTypes, depth, ttl }) {
  const payloads = [];
  payloads.push((await getOrBuild('home', buildHome, { ttl })).data);
  for (const type of listTypes) {
    for (let page = 1; page <= depth; page += 1) {
      payloads.push((await getOrBuild(listCacheKey(type, page, 'new'), () => buildList(type, page), { ttl })).data);
    }
  }
  for (const type of RATING_SORT_TYPES) {
    if (!listTypes.includes(type)) continue;
    for (let page = 1; page <= depth; page += 1) {
      payloads.push((await getOrBuild(ratingListCacheKey(type, page), () => buildList(type, page, RATING_SORT), { ttl })).data);
    }
  }
  return payloads;
}

/**
 * `invalidateForSlugs(changedSlugs, { minGapMs })`, in this order:
 * 0. drop the per-movie keys (they do not depend on the list order, and dropping them before the
 *    up-to-30 s wait means a shutdown during that wait cannot lose them);
 * 1. a list snapshot that starts after the change (so rebuilt pages see it). When it does not
 *    succeed, the stored snapshot predates the change: rebuilding pages from it would cache the old
 *    order for 300 s, so its meta is dropped and every read runs SQL until the next good build;
 * 2. drop the home and list page keys;
 * 3. rebuild home and the first `depth` list/rating pages;
 * 4. revalidate the Next tags, whose re-render then finds the API warm.
 * A failing step 1 or 3 is logged and the rest still runs. Resolves to why steps 1, 3 and 4 did not do their work, or
 * null; of step 4 only when no tag went through (phaseFailure): the revalidator sends a failed batch again.
 *
 * `detailOnly`: for a change that only `/api/movie/<slug>` shows (the review summary). Drops that key and
 * revalidates the movie's tag; home, the lists and the snapshot hold nothing of it.
 */
export function createInvalidator({
  requestSnapshotBuild,
  discardSnapshot,
  invalidateResponseKeys,
  warm,
  revalidateFrontend,
  settings,
  now = Date.now,
  log = console
}) {
  if (typeof discardSnapshot !== 'function') throw new TypeError('createInvalidator: discardSnapshot is required');
  const revalidate = async (tags) => {
    const stats = await revalidateFrontend(tags);
    const failure = phaseFailure({ checked: stats?.tags, error: stats?.failedTags.length });
    return failure && 'frontend revalidation: ' + failure;
  };
  return async function invalidateForSlugs(changedSlugs, { minGapMs = 0, detailOnly = false } = {}) {
    if (detailOnly) {
      const names = changedSlugs.map((slug) => 'movie:' + slug); // the Valkey key and the Next tag alike
      await invalidateResponseKeys(names);
      log.log('[worker] invalidate detail slugs=' + changedSlugs.length);
      return revalidate(names);
    }
    const failures = [];
    const slugKeys = slugInvalidationKeys(changedSlugs);
    if (slugKeys.length) await invalidateResponseKeys(slugKeys);
    const snapshotStarted = now();
    let fresh = false;
    try {
      fresh = (await requestSnapshotBuild({ minGapMs })) === true;
    } catch (error) {
      log.warn('[worker] list snapshot before invalidation failed: ' + error.message);
    }
    if (!fresh) {
      failures.push('list snapshot not refreshed');
      log.warn('[worker] list snapshot not refreshed before invalidation; lists and search use SQL until the next build');
      try {
        await discardSnapshot();
      } catch (error) {
        log.warn('[worker] list snapshot discard failed: ' + error.message);
      }
    }
    const snapshotMs = now() - snapshotStarted;
    await invalidateResponseKeys(pageInvalidationKeys(settings));
    const rebuildStarted = now();
    try {
      await warm(settings.depth);
    } catch (error) {
      failures.push('rebuild: ' + error.message);
      log.warn('[worker] invalidation rebuild failed: ' + error.message);
    }
    const rebuildMs = now() - rebuildStarted;
    log.log('[worker] invalidate slugs=' + changedSlugs.length + ' snapshot_ms=' + snapshotMs + ' rebuild_ms=' + rebuildMs);
    failures.push(await revalidate(invalidationTags(changedSlugs, settings)));
    return failures.filter(Boolean).join('; ') || null;
  };
}
