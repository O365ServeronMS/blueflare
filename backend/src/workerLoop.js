const dependencyCodes = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  '53300',
  '57P01',
  '57P02',
  '57P03'
]);

const dependencyMessages = /connection (?:terminated|reset|refused|timed out)|connection timeout|socket closed|client has encountered a connection error|database system is (?:starting up|in recovery mode)|read econreset/i;

function errorChain(error) {
  const errors = [];
  let current = error;
  while (current && errors.length < 4) {
    errors.push(current);
    current = current.cause;
  }
  return errors;
}

export function isTransientDependencyError(error) {
  return errorChain(error).some((current) => (
    dependencyCodes.has(String(current?.code || '')) ||
    dependencyMessages.test(String(current?.message || ''))
  ));
}

export function retryDelayMs(failureStreak, baseMs = 1000, maxMs = 60000) {
  const exponent = Math.min(10, Math.max(0, Number(failureStreak) - 1));
  return Math.min(maxMs, baseMs * (2 ** exponent));
}

export function waitFor(milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, milliseconds);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * A cycle that outlived its deadline. Always fatal: the stuck work cannot be
 * cancelled from here, so the only clean recovery is to exit and let Compose
 * restart the container.
 */
export class WorkerCycleTimeoutError extends Error {
  constructor(timeoutMs) {
    super('worker cycle exceeded its ' + timeoutMs + 'ms deadline');
    this.name = 'WorkerCycleTimeoutError';
  }
}

export function withDeadline(promise, timeoutMs, createError) {
  if (!(timeoutMs > 0)) return promise;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(createError()), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function timestamp(now) {
  return new Date(now()).toISOString();
}

export function errorDetails(error, stage, failureStreak) {
  return {
    stage,
    failure_streak: failureStreak,
    last_failure_at: new Date().toISOString(),
    error: String(error?.message || error || 'Unknown worker failure').slice(0, 500)
  };
}

/** Heartbeat writer that never throws: a failed or hung write (bounded) is only logged. */
export function createHeartbeat({ writeHeartbeat = async () => {}, heartbeatTimeoutMs = 10000, logger = console }) {
  return async function heartbeat(status, details = {}) {
    try {
      await withDeadline(
        writeHeartbeat(status, details),
        heartbeatTimeoutMs,
        () => new Error('heartbeat write exceeded ' + heartbeatTimeoutMs + 'ms')
      );
    } catch (error) {
      logger.warn('[worker] heartbeat write failed', error.message);
    }
  };
}

function createRetry({ retryBaseMs = 1000, retryMaxMs = 60000, sleep = waitFor, signal, logger = console }, heartbeat) {
  return async function retry(error, stage, failureStreak) {
    const delay = retryDelayMs(failureStreak, retryBaseMs, retryMaxMs);
    const details = errorDetails(error, stage, failureStreak);
    await heartbeat('degraded', details);
    logger.warn(
      '[worker] transient ' + stage + ' failure; retrying in ' + delay + 'ms',
      details.error
    );
    await sleep(delay, signal);
  };
}

/**
 * Run `initialize` until it succeeds: a transient failure is retried with backoff, anything else is
 * reported as `failed` and thrown. Returns false when `signal` aborted before it succeeded. Takes
 * runWorkerLoop's options.
 */
export async function initializeWorker(options) {
  const { initialize, isTransient = isTransientDependencyError, signal } = options;
  const heartbeat = createHeartbeat(options);
  const retry = createRetry(options, heartbeat);
  let failureStreak = 0;
  while (!signal?.aborted) {
    await heartbeat('starting', { failure_streak: failureStreak });
    try {
      await initialize();
      return true;
    } catch (error) {
      failureStreak += 1;
      if (!isTransient(error)) {
        await heartbeat('failed', errorDetails(error, 'startup', failureStreak));
        throw error;
      }
      await retry(error, 'startup', failureStreak);
    }
  }
  return false;
}

/**
 * Keep transient PostgreSQL and Valkey failures from taking down the process.
 * Programming/configuration failures still surface as a non-zero exit so
 * Compose can make them visible instead of masking a broken release.
 *
 * A promise that never settles — seen after a host freeze on 2026-09-10 — used
 * to wedge the loop forever with the container still "running". A cycle deadline
 * (`cycleTimeoutMs` here, or the cycle session's own, workerCycle.js) turns that
 * into a fatal exit, and `heartbeatTimeoutMs` keeps a hung Valkey write from
 * doing the same outside the cycle.
 *
 * Without `initialize` (the n8n fallback, workerControl.js) it starts with the first cycle.
 */
export async function runWorkerLoop(options) {
  const {
    initialize,
    runCycle,
    isTransient = isTransientDependencyError,
    intervalMs,
    cycleTimeoutMs = 0,
    now = () => Date.now(),
    sleep = waitFor,
    signal
  } = options;
  const heartbeat = createHeartbeat(options);
  const retry = createRetry(options, heartbeat);
  let failureStreak = 0;

  if (signal?.aborted) return;
  if (initialize && !(await initializeWorker(options))) return;

  // A stop during `initialize` still enters one cycle, which skips its own work.
  do {
    const startedAt = now();
    const startedAtIso = timestamp(() => startedAt);
    await heartbeat('running', {
      last_cycle_started_at: startedAtIso,
      failure_streak: failureStreak
    });
    try {
      await withDeadline(
        runCycle(),
        cycleTimeoutMs,
        () => new WorkerCycleTimeoutError(cycleTimeoutMs)
      );
      failureStreak = 0;
      const elapsed = Math.max(0, now() - startedAt);
      await heartbeat('ok', {
        last_cycle_started_at: startedAtIso,
        last_success_at: timestamp(now),
        last_cycle_duration_ms: elapsed,
        failure_streak: failureStreak
      });
      await sleep(Math.max(1000, intervalMs - elapsed), signal);
    } catch (error) {
      failureStreak += 1;
      if (error instanceof WorkerCycleTimeoutError || !isTransient(error)) {
        await heartbeat('failed', errorDetails(error, 'cycle', failureStreak));
        throw error;
      }
      await retry(error, 'cycle', failureStreak);
    }
  } while (!signal?.aborted);
}
