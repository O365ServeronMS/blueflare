import { getAi } from './ai/index.js';
import { config } from './config.js';
import { listReviewSummaryCandidates, recordReviewSummary, recordReviewSummaryFailure } from './repository.js';
import { acceptReviewSummaries, pickReviews, reviewSummaryMessages } from './reviewSummary.js';

// The pass runs under catalogLock, so all model attempts of one cycle share this budget.
const AI_BUDGET_MS = 150000;
// A cycle's answer is about 900 tokens; the rest is room for the model's reasoning.
const MAX_TOKENS = 6000;

/**
 * Write the review summary of the titles that are due, newest first, in one model call (role REVIEW).
 *
 * Worker-only. Returns the slugs whose page changed, plus counts. Dependencies are injectable so the
 * pass can be tested without a database or a model.
 */
export async function syncReviewSummaries(deps = {}) {
  const settings = deps.config ?? config;
  const record = deps.record ?? recordReviewSummary;
  const recordFailure = deps.recordFailure ?? recordReviewSummaryFailure;

  const candidates = await (deps.listCandidates ?? listReviewSummaryCandidates)(settings.reviewSummaryLimit);
  const stats = { checked: candidates.length, ok: 0, error: 0 };
  const slugs = [];
  if (!candidates.length) return { slugs, stats };

  const identityOf = (candidate) => ({ mediaType: candidate.media_type, tmdbId: Number(candidate.tmdb_id) });
  const fail = async (candidate, error) => {
    stats.error += 1;
    await recordFailure(identityOf(candidate), error.message, { retryMs: settings.reviewSummaryRetryMs }).catch(() => {});
  };

  const entries = candidates.map((candidate) => ({ ...candidate, reviews: pickReviews(candidate.reviews) }));
  const budget = AbortSignal.timeout(deps.aiBudgetMs ?? AI_BUDGET_MS);
  let answer;
  try {
    answer = await (deps.ai ?? getAi()).json('REVIEW', reviewSummaryMessages(entries), {
      accept: (data) => acceptReviewSummaries(data, entries),
      maxTokens: MAX_TOKENS,
      signal: deps.signal ? AbortSignal.any([deps.signal, budget]) : budget
    });
  } catch (error) {
    // Stopping is not the titles' fault: they stay due for the next cycle.
    if (deps.signal?.aborted) return { slugs, stats };
    console.warn('[worker] review summaries ai failed titles=' + entries.length, error.message);
    stats.aiError = error.message;
    for (const candidate of candidates) await fail(candidate, error);
  }

  if (answer) {
    for (const [index, candidate] of candidates.entries()) {
      const summary = answer.value.get(index);
      if (!summary) {
        await fail(candidate, new Error('no usable answer'));
        continue;
      }
      try {
        await record(
          identityOf(candidate),
          { ...summary, level: candidate.level, reviewCount: candidate.review_count, model: answer.model },
          { refreshMs: settings.reviewSummaryRefreshMs }
        );
        stats.ok += 1;
        slugs.push(...candidate.slugs);
      } catch (error) {
        console.warn('[worker] review summary not stored for ' + candidate.slugs[0], error.message);
        await fail(candidate, error);
      }
    }
    stats.inputTokens = answer.usage?.promptTokens ?? 0;
    stats.outputTokens = answer.usage?.completionTokens ?? 0;
  }

  console.log('[worker] review summaries ' + Object.entries(stats).filter(([key]) => key !== 'aiError').map(([key, value]) => key + '=' + value).join(' ') +
    ' changed=' + slugs.length);
  return { slugs, stats };
}
