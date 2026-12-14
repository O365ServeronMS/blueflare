// What the worker does after a set of movies changed, with every collaborator injected so the
// order can be tested without importing worker.js (top-level await, starts the loops).
import { listCacheKey, ratingListCacheKey, ratingListInvalidationKeys, RATING_SORT, RATING_SORT_TYPES } from './ratingSort.js';
import { reviewsInvalidationKeys } from './reviewOrder.js';

/**
 * Per-movie keys: they do not depend on the list order, so they can be dropped before the wait for
 * a list snapshot.
 */
export function slugInvalidationKeys(changedSlugs) {
  const keys = [];
  for (const slug of changedSlugs) keys.push('movie:' + slug);
  for (const slug of changedSlugs) keys.push('recommendations:' + slug);
  // The review pages clients request (limit 2 from the UI, 10 as the API default); deeper pages
  // expire on their 60 s TTL.
  for (const slug of changedSlugs) keys.push(...reviewsInvalidationKeys(slug));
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
 * A failing step 1 or 3 is logged and the rest still runs.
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
  return async function invalidateForSlugs(changedSlugs, { minGapMs = 0 } = {}) {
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
      log.warn('[worker] invalidation rebuild failed: ' + error.message);
    }
    const rebuildMs = now() - rebuildStarted;
    log.log('[worker] invalidate slugs=' + changedSlugs.length + ' snapshot_ms=' + snapshotMs + ' rebuild_ms=' + rebuildMs);
    await revalidateFrontend(invalidationTags(changedSlugs, settings));
  };
}

/**
 * Run a sync cycle body, then always build the list snapshot, even when the body threw (several
 * passes have no catch, so a transient error used to skip every invalidation of the cycle). The
 * body's own error, if any, is what propagates.
 */
export async function runWithSnapshotAfter(body, requestSnapshotBuild, log = console) {
  try {
    return await body();
  } finally {
    try {
      await requestSnapshotBuild({ minGapMs: 0 });
    } catch (error) {
      log.warn('[worker] list snapshot after cycle failed: ' + error.message);
    }
  }
}
