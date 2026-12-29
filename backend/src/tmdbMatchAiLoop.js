import { config } from './config.js';
import { aiPassAvailable, runAiMatchPass } from './tmdbMatchAiSync.js';
import { getAi } from './ai/index.js';
import { retryDelayMs, waitFor } from './workerLoop.js';

/**
 * Fourth background loop (next to provider sync, image prewarm and the cache sweep):
 * works through the TMDB AI match backlog without holding up the
 * sync cycle. It wakes every TMDB_MATCH_AI_LOOP_MS and ranks one token-packed batch per tick
 * until the backlog is gone. Never on a request path. Promotion of verified matches stays in the sync cycle.
 */

const MAX_FREE_SWEEPS = 50;
const MAX_DELAY_MS = 15 * 60 * 1000;
const IDLE_FACTOR = 5;

export const aiLoopEnabled = (settings = config) => settings.tmdbMatchAiLoop !== false;

// Attempts of a blocked call that say nothing against the provider: its quota is used up, or the worker is stopping.
const PAUSED = /^(?:http 429|stopping)|\(limit reached\)$/;

/**
 * What a turn says about the model and TMDB: an Error when nothing worked, null when something did, undefined when
 * nothing was tried. A blocked call lists its attempts (AiError): none while the module waits for a quota, the
 * role's daily cap or a parked provider, so a dead provider is heard each time it is asked again.
 */
function turnFailure(blocked, { checked, errors }) {
  if (blocked?.attempts?.some(({ reason }) => !PAUSED.test(reason))) return blocked;
  if (!checked) return undefined;
  return errors === checked ? new Error(errors + ' of ' + checked + ' films failed on model or TMDB errors') : null;
}

/**
 * One wake-up. Returns `{ status: 'off'|'blocked'|'worked'|'idle', changed, requests, checked, errors, failure, retryAfterMs? }`.
 * Passes that only finished films needing no model (no candidates, TMDB errors) cost no
 * request, so they repeat within the tick until a request is made or the listing is empty.
 */
export async function tmdbMatchAiTick(deps = {}) {
  const settings = deps.config ?? config;
  const result = { status: 'off', changed: [], requests: 0, checked: 0, errors: 0 };
  const ai = deps.ai ?? getAi();
  if (!aiPassAvailable(settings, ai)) return result;
  await ai.ready();
  const rowLimit = Math.max(1, settings.tmdbMatchAiBatchMax ?? 40);

  const run = async (scope) => {
    let last;
    for (let sweep = 0; sweep < MAX_FREE_SWEEPS; sweep += 1) {
      last = await runAiMatchPass({ ...deps, ai }, { scope, rowLimit, maxPacks: 1 });
      result.changed.push(...last.changed);
      result.requests += last.requests;
      result.checked += last.counts.checked;
      result.errors += last.counts.error;
      if (last.blocked || last.skipped || last.requests > 0 || last.listed === 0 || deps.isStopping?.()) break;
    }
    return last;
  };

  let pass = await run('priority');
  if (!pass.blocked && !pass.skipped && pass.listed === 0) pass = await run('all');
  result.failure = turnFailure(pass.blocked, result);
  if (pass.blocked) return { ...result, status: 'blocked', retryAfterMs: pass.blocked.retryAfterMs ?? null };
  if (pass.skipped) return { ...result, status: 'off' };
  return { ...result, status: pass.listed === 0 ? 'idle' : 'worked' };
}

/**
 * Runs until `signal` aborts. `onChanged(slugs)` receives the canonical slugs an apply-mode
 * pass changed so the worker can invalidate caches. Errors never escape: the loop backs off.
 * `onTurn(error | null)` hears how each turn ended that tried something: an idle one proves nothing about the model,
 * because films that failed leave the listing for hours.
 */
export async function runTmdbMatchAiLoop(options = {}) {
  const { signal, onChanged, onTurn = () => {}, sleep = waitFor } = options;
  const settings = options.config ?? config;
  const log = options.log ?? ((message) => console.log(message));
  const warn = options.warn ?? ((message) => console.warn(message));
  const baseMs = settings.tmdbMatchAiLoopMs ?? 60000;
  let failures = 0;
  let lastStatus = null;
  while (!signal?.aborted) {
    let delay = baseMs;
    try {
      const tick = await tmdbMatchAiTick({ ...options, signal, isStopping: () => Boolean(signal?.aborted) });
      // After a turn that threw (PostgreSQL away), an idle one does prove something: the listing works again.
      const heard = tick.failure === undefined && failures ? null : tick.failure;
      failures = 0;
      if (heard !== undefined && !signal?.aborted) onTurn(heard);
      if (tick.changed.length && onChanged) {
        await Promise.resolve(onChanged(tick.changed)).catch((error) => warn('[worker] tmdb ai match invalidation failed: ' + error.message));
      }
      if (tick.status === 'idle') delay = baseMs * IDLE_FACTOR;
      if (tick.status === 'worked') delay = settings.tmdbMatchAiWorkedMs ?? 2000;
      if (tick.status === 'blocked') delay = Math.min(MAX_DELAY_MS, Math.max(baseMs, tick.retryAfterMs ?? 0));
      if (tick.status !== lastStatus && ['blocked', 'idle'].includes(tick.status)) {
        log('[worker] tmdb ai match loop: ' + tick.status + (tick.status === 'idle' ? ' (backlog empty)' : ''));
      }
      lastStatus = tick.status;
    } catch (error) {
      failures += 1;
      onTurn(error);
      delay = retryDelayMs(failures, baseMs, MAX_DELAY_MS);
      warn('[worker] tmdb ai match loop tick failed: ' + String(error.message).slice(0, 200));
    }
    await sleep(delay, signal);
  }
}
