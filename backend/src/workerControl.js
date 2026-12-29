// WORKER_ORCHESTRATOR=n8n: n8n drives the sync cycle phase by phase over a small internal HTTP
// server, and the worker takes over with its own loop while n8n completes none (SYNC.md "Who drives the
// cycle"). Never started in internal mode.
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { CycleAbortedError, CycleRefusedError, summarizeOutcome } from './workerCycle.js';
import { createHeartbeat, errorDetails, failedPhaseNames, initializeWorker, runWorkerLoop, waitFor } from './workerLoop.js';
import { describePhases } from './workerPhases.js';

const PREFIX = '/internal/worker';
const BODY_LIMIT_BYTES = 16 * 1024;
const TOKEN_MIN_LENGTH = 32;

/** Startup check of the worker's orchestrator settings; never puts the token in the message. */
export function assertOrchestratorConfig({ workerOrchestrator, workerControlToken }) {
  if (!['internal', 'n8n'].includes(workerOrchestrator)) {
    throw new Error('WORKER_ORCHESTRATOR must be internal or n8n, got ' + JSON.stringify(workerOrchestrator));
  }
  if (workerOrchestrator === 'n8n' && workerControlToken.length < TOKEN_MIN_LENGTH) {
    throw new Error('WORKER_CONTROL_TOKEN must contain at least ' + TOKEN_MIN_LENGTH + ' characters when WORKER_ORCHESTRATOR=n8n');
  }
}

// ---- control server ----------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  // destroyOnReturn: refusing a body must not destroy the socket the refusal is sent on.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > BODY_LIMIT_BYTES) throw new HttpError(413, 'body-too-large');
    chunks.push(chunk);
  }
  if (!size) return {};
  if (!/^application\/json\b/i.test(request.headers['content-type'] || '')) throw new HttpError(415, 'json-only');
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* refused below */ }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid-json');
  return body;
}

function errorResponse(error) {
  if (error instanceof HttpError) return [error.status, { error: error.code }];
  if (error instanceof CycleRefusedError) return [409, { error: error.reason, message: error.message }];
  if (error instanceof CycleAbortedError) {
    const status = { stopping: 409, fatal: 500 }[error.kind] ?? 503;
    return [status, { error: 'aborted', kind: error.kind, message: error.message.slice(0, 500) }];
  }
  return null;
}

/**
 * `actions`: { phases(), status(), begin(executionId) -> { created, body }, runPhase(id, name), end(id) }.
 */
export function createControlServer({ token, actions, logger = console }) {
  const expected = Buffer.from('Bearer ' + token);
  const authorized = (request) => {
    const given = Buffer.from(String(request.headers.authorization || ''));
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  async function handle(request) {
    if (!authorized(request)) return [401, { error: 'unauthorized' }];
    const { pathname } = new URL(request.url || '/', 'http://worker.local');
    const route = request.method + ' ' + (pathname.startsWith(PREFIX + '/') ? pathname.slice(PREFIX.length) : '');
    if (route === 'GET /phases') return [200, { phases: actions.phases() }];
    if (route === 'GET /status') return [200, actions.status()];
    if (route === 'POST /cycle') {
      const { executionId = '' } = await readJson(request);
      if (!['string', 'number'].includes(typeof executionId)) throw new HttpError(400, 'invalid-execution-id');
      const { created, body } = actions.begin(String(executionId).slice(0, 200));
      return [created ? 201 : 200, body];
    }
    const [, id, phase] = route.match(/^POST \/cycle\/([0-9a-f-]{36})\/(?:phase\/([a-z0-9-]{1,64})|end)$/) ?? [];
    if (!id) return [404, { error: 'not-found' }];
    await readJson(request);
    return [200, phase ? await actions.runPhase(id, phase) : await actions.end(id)];
  }

  const server = http.createServer((request, response) => {
    handle(request).catch((error) => {
      const known = errorResponse(error);
      if (!known) logger.error('[worker] control request failed', error);
      return known ?? [500, { error: 'internal' }];
    }).then(([status, body]) => {
      // One request per connection: a phase call is never retried, so it must not land on a
      // kept-alive socket the server is just closing.
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
      response.end(JSON.stringify(body));
    });
  });
  // A phase answers only when its pass is done; Node's default (5 min) would cut a longer one.
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 5000;
  return server;
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

// ---- fallback ----------------------------------------------------------------------------------

/**
 * Watches for n8n no longer completing cycles. A cycle that only began does not count: a workflow with
 * another phase list begins one at every tick and each is aborted, so between two such ticks the worker
 * runs a full cycle of its own. No healthy schedule gets here: the time since the last completed cycle
 * is only looked at while no cycle is open, and then it is at most one schedule interval.
 *
 * `startLoop(leaveSignal)` runs the internal cadence until the signal aborts and resolves when that
 * loop has ended; it never rejects. The loop waits between its cycles with `sleep`.
 */
export function createFallback({ intervalMs, startLoop, isCycleOpen, startedAt, now = Date.now, logger = console }) {
  const tickMs = Math.min(60000, intervalMs);
  let lastCompletedAt = null;
  let refusedAt = null;
  let active = null;
  let done = Promise.resolve();
  const lastCompletedIso = () => (lastCompletedAt === null ? null : new Date(lastCompletedAt).toISOString());
  return {
    tickMs,
    tick() {
      if (active || isCycleOpen()) return;
      const withoutMs = now() - (lastCompletedAt ?? startedAt);
      if (withoutMs < 2 * intervalMs) return;
      logger.warn('[worker] WARN no completed n8n cycle for ' + Math.round(withoutMs / 60000) + ' min; running internal cycles');
      active = { leave: new AbortController(), since: now() };
      refusedAt = null;
      done = startLoop(active.leave.signal);
    },
    n8nBegan() {
      if (!active) return;
      active.leave.abort();
      active = null;
      logger.log('[worker] n8n resumed');
    },
    n8nCompleted(endedAt) { lastCompletedAt = endedAt; },
    /** n8n met an open cycle. During the fallback that is an internal one, and n8n is back. */
    n8nRefused() { if (active) refusedAt = now(); },
    /**
     * Both cadences have the same period, so a begin refused once would be refused at every tick: after
     * a refusal the next internal cycle waits until n8n's next tick has had its turn.
     */
    sleep: (ms, signal) => waitFor(refusedAt === null ? ms : Math.max(ms, refusedAt + intervalMs + tickMs - now()), signal),
    lastCompletedIso,
    status: () => ({
      active: Boolean(active),
      since: active && new Date(active.since).toISOString(),
      lastN8nCycleAt: lastCompletedIso(),
      entersAfterMs: 2 * intervalMs
    }),
    finished: () => done
  };
}

// ---- main in n8n mode --------------------------------------------------------------------------

/**
 * Counterpart of runWorkerLoop: resolves after a clean stop, throws on a fatal failure of either
 * driver, so worker.js ends the process the same way in both modes. `failureStreak`: takeOverHeartbeat's.
 */
export async function runN8nOrchestrator({
  cycles,
  phases,
  initialize,
  writeHeartbeat,
  intervalMs,
  token,
  host,
  port,
  signal,
  failureStreak = 0,
  now = Date.now,
  logger = console
}) {
  let failedPhases = [];
  let fatalError = null;
  let reportFatal;
  const fatal = new Promise((resolve) => { reportFatal = resolve; });
  const fail = (error) => {
    fatalError ??= { error };
    reportFatal();
  };

  let latest = null;
  const write = (driver) => (status, details) => {
    const lastCompleted = fallback.lastCompletedIso();
    latest = [status, { failed_phases: failedPhases, ...details, driver, ...(lastCompleted ? { last_n8n_cycle_at: lastCompleted } : {}) }, now()];
    return writeHeartbeat(...latest);
  };
  // Up to a schedule interval passes between two writes, so one that Valkey missed or lost is written
  // again at every watchdog tick. With its first time: a worker that reports nothing new still goes stale.
  const rewriteLatest = createHeartbeat({ writeHeartbeat: () => latest && writeHeartbeat(...latest), logger });
  const heartbeat = createHeartbeat({ writeHeartbeat: write('n8n'), logger });
  // In order, and never holding up a response: a hung Valkey write takes up to 10 s.
  let reported = Promise.resolve();
  const report = (status, details) => {
    reported = reported.then(() => heartbeat(status, details));
    return reported;
  };

  const fallback = createFallback({
    intervalMs,
    startedAt: now(),
    now,
    logger,
    isCycleOpen: cycles.isOpen,
    startLoop: (leave) => runWorkerLoop({
      // Once n8n is back, the loop may still wake up: it must neither run nor report.
      runCycle: async () => (leave.aborted ? null : cycles.runAll()),
      writeHeartbeat: async (status, details) => {
        if (leave.aborted) return;
        failureStreak = details.failure_streak ?? failureStreak;
        failedPhases = details.failed_phases ?? failedPhases;
        await write('internal')(status, details);
      },
      failureStreak,
      failedPhases,
      intervalMs,
      now,
      sleep: fallback.sleep,
      signal: AbortSignal.any([signal, leave]),
      logger
    }).catch(fail)
  });

  async function onSettled(outcome) {
    const { cycle, kind, error, phase, flushed, endedAt } = outcome;
    if (!kind) {
      fallback.n8nCompleted(endedAt);
      failureStreak = 0;
      failedPhases = failedPhaseNames(summarizeOutcome(outcome));
      await report('ok', {
        last_cycle_started_at: new Date(cycle.startedAt).toISOString(),
        last_success_at: new Date(endedAt).toISOString(),
        last_cycle_duration_ms: endedAt - cycle.startedAt,
        failure_streak: 0
      });
      return;
    }
    logger.warn('[worker] n8n cycle aborted kind=' + kind + ' phase=' + phase + ' flushed=' + flushed, String(error?.message || error));
    if (kind === 'stopping') return;
    failureStreak += 1;
    await report(kind === 'fatal' ? 'failed' : 'degraded', errorDetails(error, 'cycle', failureStreak));
    if (kind === 'fatal') fail(error);
  }

  let settled = Promise.resolve();
  const server = createControlServer({
    token,
    logger,
    actions: {
      phases: () => describePhases(phases),
      status: () => ({ ...cycles.status(), fallback: fallback.status() }),
      begin(executionId) {
        let begun;
        try {
          begun = cycles.begin({ driver: 'n8n', executionId });
        } catch (error) {
          if (error.reason === 'busy') fallback.n8nRefused();
          throw error;
        }
        const { cycle, created } = begun;
        if (created) {
          fallback.n8nBegan();
          void report('running', { last_cycle_started_at: new Date(cycle.startedAt).toISOString(), failure_streak: failureStreak });
          settled = cycle.done.then(onSettled);
        }
        return { created, body: { cycleId: cycle.id, phases: phases.map((phase) => phase.name) } };
      },
      runPhase: cycles.runPhase,
      end: async (id) => summarizeOutcome(await cycles.end(id))
    }
  });

  if (!(await initializeWorker({ initialize, writeHeartbeat: write('n8n'), failureStreak, signal, logger }))) return;
  try {
    await listen(server, port, host);
  } catch (error) {
    await report('failed', errorDetails(error, 'startup', failureStreak + 1));
    throw error;
  }
  logger.log('[worker] n8n mode: control server on ' + host + ':' + server.address().port);
  const watchdog = setInterval(() => {
    fallback.tick();
    void rewriteLatest();
  }, fallback.tickMs);
  const stopped = new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', resolve, { once: true });
  });
  try {
    await Promise.race([fatal, stopped]);
    if (!fatalError) {
      await cycles.stop();
      await Promise.all([settled, fallback.finished()]);
      await reported;
    }
    if (fatalError) throw fatalError.error;
  } finally {
    clearInterval(watchdog);
    server.close();
  }
}
