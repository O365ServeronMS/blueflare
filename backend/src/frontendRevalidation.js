import { config } from './config.js';

export const FRONTEND_REVALIDATE_TAG_LIMIT = 32;

// As the frontend's route: the longest live tag is `movie:` + a 200-character slug.
const TAG_PATTERN = /^[a-z0-9:_-]{1,256}$/;

function validTags(tags) {
  return [...new Set((Array.isArray(tags) ? tags : [])
    .filter((tag) => typeof tag === 'string' && TAG_PATTERN.test(tag)))];
}

function sameTags(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length &&
    actual.every((tag, index) => tag === expected[index]);
}

/**
 * Revalidate every generated Next cache tag without exceeding the frontend's
 * per-request guard. Failures are isolated per batch so a temporarily
 * unavailable frontend never terminates the provider sync cycle.
 */
export async function revalidateFrontend(tags, options = {}) {
  const normalized = validTags(tags);
  const secret = String((options.secret ?? config.frontendRevalidateSecret) || '');
  const url = String((options.url ?? config.frontendRevalidateUrl) || '');
  const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? config.revalidateTimeoutMs));
  const fetchImpl = options.fetchImpl || fetch;
  const logger = options.logger || console;
  const batches = [];
  for (let index = 0; index < normalized.length; index += FRONTEND_REVALIDATE_TAG_LIMIT) {
    batches.push(normalized.slice(index, index + FRONTEND_REVALIDATE_TAG_LIMIT));
  }

  const stats = {
    tags: normalized.length,
    batches: batches.length,
    succeeded: 0,
    failed: 0,
    failedTags: [],
    declined: null
  };
  if (!normalized.length) {
    stats.declined = 'empty';
    return stats;
  }
  if (!secret || !url) {
    stats.declined = 'not-configured';
    return stats;
  }

  const fail = (batch) => {
    stats.failed += 1;
    stats.failedTags.push(...batch);
  };
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-blueflare-revalidate': secret
        },
        body: JSON.stringify({ tags: batch }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok) {
        fail(batch);
        logger.warn(
          '[worker] frontend revalidation failed batch=' + (index + 1) + '/' + batches.length +
          ' status=' + response.status
        );
        continue;
      }
      const payload = await response.json().catch(() => null);
      if (payload?.ok !== true || !sameTags(payload.tags, batch)) {
        fail(batch);
        logger.warn(
          '[worker] frontend revalidation response mismatch batch=' +
          (index + 1) + '/' + batches.length
        );
        continue;
      }
      stats.succeeded += 1;
    } catch (error) {
      fail(batch);
      logger.warn(
        '[worker] frontend revalidation unavailable batch=' +
        (index + 1) + '/' + batches.length,
        error?.message || error
      );
    }
  }
  return stats;
}

// Then the frontend's own cache life (15 to 60 minutes) has ended the old page. By age, not by attempts: several
// invalidations can fall into the few seconds of one frontend worker's restart.
export const REVALIDATE_KEEP_MS = 60 * 60 * 1000;
export const REVALIDATE_PENDING_MAX = 500;

/**
 * revalidateFrontend that sends the tags of a failed batch again with the next call. One frontend worker that is
 * restarting fails the whole call, while the others keep serving what they rendered before the change. Kept in
 * memory: a frontend that restarts as a whole starts with an empty cache.
 */
export function createFrontendRevalidator({ revalidate = revalidateFrontend, now = Date.now } = {}) {
  const pending = new Map(); // tag -> when it first failed
  return async function revalidateWithRetry(tags, options) {
    const all = [...new Set([...tags, ...pending.keys()])];
    const stats = await revalidate(all, options);
    const failed = new Set(stats.failedTags);
    for (const tag of all) {
      const since = pending.get(tag) ?? now();
      if (failed.has(tag) && now() - since < REVALIDATE_KEEP_MS && (pending.has(tag) || pending.size < REVALIDATE_PENDING_MAX)) pending.set(tag, since);
      else pending.delete(tag);
    }
    return stats;
  };
}
