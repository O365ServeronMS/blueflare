import { getAi } from './ai/index.js';
import { config } from './config.js';
import { fetchTmdbOverviews } from './tmdb.js';
import { acceptDescriptions, DESCRIPTION_SCHEMA, descriptionMessages, pickOverview } from './tmdbDescriptions.js';
import {
  listTmdbDescriptionCandidates,
  recordTmdbDescription,
  recordTmdbDescriptionFailure
} from './repository.js';

// The pass runs under catalogLock, so all model attempts of one cycle share this budget.
const AI_BUDGET_MS = 150000;
const MAX_TOKENS = 8000;

/**
 * Give titles without a real provider description one in Vietnamese: TMDB's own when it has one, else
 * one model call (role DESCRIBE) that renders this cycle's other overviews. A title TMDB has no overview
 * for keeps what the provider sent; nothing is ever written from the title alone.
 *
 * Worker-only. Returns the slugs whose page changed, plus counts. Dependencies are injectable so the
 * pass can be tested without a database, TMDB or a model.
 */
export async function syncTmdbDescriptions(deps = {}) {
  const settings = deps.config ?? config;
  const fetchOverviews = deps.fetchOverviews ?? fetchTmdbOverviews;
  const record = deps.record ?? recordTmdbDescription;
  const recordFailure = deps.recordFailure ?? recordTmdbDescriptionFailure;

  const candidates = await (deps.listCandidates ?? listTmdbDescriptionCandidates)(settings.tmdbDescriptionsLimit);
  const stats = { checked: 0, tmdb: 0, ai: 0, empty: 0, not_found: 0, error: 0 };
  const slugs = [];
  if (!candidates.length) return { slugs, stats };

  const identityOf = (candidate) => ({ mediaType: candidate.media_type, tmdbId: Number(candidate.tmdb_id) });
  const fail = async (candidate, error) => {
    stats.error += 1;
    await recordFailure(identityOf(candidate), error.message, { retryMs: settings.tmdbDescriptionsRetryMs }).catch(() => {});
  };
  const save = async (candidate, kind, result) => {
    try {
      await record(identityOf(candidate), result, { refreshMs: settings.tmdbDescriptionsRefreshMs });
      stats[kind] += 1;
      if (result.status === 'ok') slugs.push(...candidate.slugs);
    } catch (error) {
      console.warn('[worker] tmdb description not stored for ' + candidate.slugs[0], error.message);
      await fail(candidate, error);
    }
  };

  const pending = [];
  for (const candidate of candidates) {
    if (deps.signal?.aborted) break;
    stats.checked += 1;
    let source;
    try {
      source = pickOverview(await fetchOverviews(identityOf(candidate)));
    } catch (error) {
      if (error.status === 404) await save(candidate, 'not_found', { status: 'not_found' });
      else {
        console.warn('[worker] tmdb description failed for ' + candidate.slugs[0], error.message);
        await fail(candidate, error);
      }
      continue;
    }
    if (!source) await save(candidate, 'empty', { status: 'empty' });
    else if (source.language === 'vi') {
      await save(candidate, 'tmdb', { status: 'ok', content: source.text, origin: 'tmdb', language: 'vi' });
    } else pending.push({ ...candidate, source });
  }

  if (pending.length && !deps.signal?.aborted) {
    const budget = AbortSignal.timeout(deps.aiBudgetMs ?? AI_BUDGET_MS);
    try {
      const answer = await (deps.ai ?? getAi()).json('DESCRIBE', descriptionMessages(pending), {
        schema: DESCRIPTION_SCHEMA,
        accept: (data) => acceptDescriptions(data, pending.length),
        maxTokens: MAX_TOKENS,
        signal: deps.signal ? AbortSignal.any([deps.signal, budget]) : budget
      });
      for (const [index, entry] of pending.entries()) {
        const content = answer.value.get(index);
        if (content) {
          await save(entry, 'ai', { status: 'ok', content, origin: 'ai', language: entry.source.language, model: answer.model });
        } else await fail(entry, new Error('no usable answer'));
      }
    } catch (error) {
      // Stopping is not the titles' fault: they stay due for the next cycle.
      if (!deps.signal?.aborted) {
        console.warn('[worker] tmdb descriptions ai failed titles=' + pending.length, error.message);
        stats.aiError = error.message;
        for (const entry of pending) await fail(entry, error);
      }
    }
  }

  console.log('[worker] tmdb descriptions ' + Object.entries(stats).filter(([key]) => key !== 'aiError').map(([key, value]) => key + '=' + value).join(' ') +
    ' changed=' + slugs.length);
  return { slugs, stats };
}
