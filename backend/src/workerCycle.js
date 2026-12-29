// One running sync cycle, whoever drives it: the worker's own loop ('internal') or n8n over HTTP
// ('n8n', workerControl.js). The session owns the phase order, catalogLock, the deadline, the lease
// between two n8n calls and the clean-up after an early end. It never exits the process: it settles
// with an outcome, and the driver decides what a failure means.
import { randomUUID } from 'node:crypto';
import { isTransientDependencyError, WorkerCycleTimeoutError } from './workerLoop.js';
import { bucketSlugs, phaseFailure } from './workerPhases.js';

const SAMPLE_SLUGS = 20;

/** The call does not fit the state of the session, which it leaves untouched. */
export class CycleRefusedError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'CycleRefusedError';
    this.reason = reason; // busy | unknown-cycle | out-of-order | stopping
  }
}

/** The cycle ended early. `cause` is the original error, `kind` fatal | transient | n8n-idle | stopping. */
export class CycleAbortedError extends Error {
  constructor({ kind, error }) {
    super(String(error?.message || error), { cause: error });
    this.name = 'CycleAbortedError';
    this.kind = kind;
  }
}

/**
 * The JSON form of an outcome (control server, /status). `failedPhases` did not stop the cycle: `outcome`
 * is still `ok`, and the n8n workflow turns its execution red when the list is not empty.
 */
export function summarizeOutcome(outcome) {
  const { cycle, kind, phase, error, endedAt, flushed } = outcome;
  const count = (bucket) => cycle.results.reduce((sum, result) => sum + (result.bucket === bucket ? result.slugCount : 0), 0);
  return {
    cycleId: cycle.id,
    driver: cycle.driver,
    outcome: kind || 'ok',
    ...(kind ? { phase, error: String(error?.message || error).slice(0, 500), flushed } : {}),
    startedAt: new Date(cycle.startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    durationMs: endedAt - cycle.startedAt,
    phasesRun: cycle.results.filter((result) => !result.skipped).length,
    phasesSkipped: cycle.results.filter((result) => result.skipped).length,
    failedPhases: cycle.results.filter((result) => result.failure).map(({ name, failure }) => ({ name, error: failure })),
    changed: { catalog: count('catalog'), enrichment: count('enrichment'), detail: count('detail') }
  };
}

/**
 * `phases` from createWorkerPhases; `lock` is catalogLock; `invalidate(slugs)`; `buildSnapshot()`
 * never rejects (false: not built); `onLocked()` runs once per cycle right after the lock is acquired;
 * `onSettled(outcome)` once per cycle at its end, whoever drove it, and must not throw.
 */
export function createWorkerCycles({
  phases,
  lock,
  invalidate,
  buildSnapshot,
  onLocked = () => {},
  onSettled = () => {},
  isStopping = () => false,
  isTransient = isTransientDependencyError,
  deadlineMs,
  idleMs,
  now = Date.now,
  log = console
}) {
  let current = null;
  let last = null; // outcome of the previous cycle

  function settle(cycle, { kind = null, error = null, phase = null, flushed = 0 }) {
    if (cycle.outcome) return;
    clearTimeout(cycle.deadlineTimer);
    clearTimeout(cycle.idleTimer);
    cycle.outcome = { cycle, kind, error, phase, flushed, endedAt: now() };
    last = cycle.outcome;
    current = null;
    // After a deadline the abandoned pass may still be writing: the lock stays with it until it ends.
    const unlock = () => cycle.release?.();
    if (cycle.running) cycle.running.work.then(unlock, unlock);
    else unlock();
    onSettled(cycle.outcome);
    cycle.resolveDone(cycle.outcome);
  }

  /** Invalidate what the cycle changed but had not invalidated yet. Never throws. */
  async function flush(cycle) {
    const slugs = [...new Set(['catalog', 'enrichment', 'detail']
      .filter((bucket) => !cycle.ctx.invalidated.has(bucket))
      .flatMap((bucket) => bucketSlugs(phases, cycle.ctx, bucket)))];
    if (!slugs.length) return 0;
    try {
      await invalidate(slugs);
      return slugs.length;
    } catch (error) {
      log.warn('[worker] invalidation after an aborted cycle failed', error.message);
      return 0;
    }
  }

  /** End the cycle early. Resolves when it has settled; the deadline still bounds the clean-up. */
  function abort(cycle, kind, error, phase) {
    if (!cycle.closing) {
      cycle.closing = true;
      clearTimeout(cycle.idleTimer);
      void (async () => {
        // The internal driver never flushed: its retry follows within a minute.
        const flushed = kind !== 'fatal' && cycle.driver === 'n8n' ? await flush(cycle) : 0;
        if (cycle.snapshotOwed) await buildSnapshot();
        settle(cycle, { kind, error, phase, flushed });
      })();
    }
    return cycle.done;
  }

  function closeUnfinished(cycle, kind, message) {
    // Only `end` is missing: the cycle did all its work.
    if (cycle.next === phases.length) settle(cycle, {});
    else void abort(cycle, kind, new Error(message), phases[cycle.next].name);
  }

  function armLease(cycle) {
    if (cycle.driver !== 'n8n') return;
    cycle.idleTimer = setTimeout(
      () => closeUnfinished(cycle, 'n8n-idle', 'n8n made no call for ' + idleMs + 'ms'),
      idleMs
    );
  }

  function begin({ driver, executionId = '' }) {
    if (current) {
      if (executionId && current.executionId === executionId && !current.closing) return { cycle: current, created: false };
      throw new CycleRefusedError('busy', 'a cycle is open (driver ' + current.driver + ')');
    }
    // The internal driver handles stopping through the phase guards, as its loop always did.
    if (driver === 'n8n' && isStopping()) throw new CycleRefusedError('stopping', 'the worker is stopping');
    const cycle = {
      id: randomUUID(),
      driver,
      executionId,
      startedAt: now(),
      ctx: { slugs: new Map(), invalidated: new Set() },
      next: 0,
      results: [],
      running: null, // { phase, work } while a pass runs
      closing: false,
      stopRequested: false,
      skipRest: false,
      snapshotOwed: false,
      release: null,
      outcome: null
    };
    cycle.done = new Promise((resolve) => { cycle.resolveDone = resolve; });
    // As the loop's own deadline did, this rejects at once: the pass that hangs would hang a snapshot too.
    cycle.deadlineTimer = setTimeout(() => settle(cycle, {
      kind: 'fatal',
      error: new WorkerCycleTimeoutError(deadlineMs),
      phase: phases[cycle.next]?.name ?? null
    }), deadlineMs);
    current = cycle;
    armLease(cycle);
    return { cycle, created: true };
  }

  const openCycle = (id) => (current?.id === id && !current.closing ? current : null);

  /** Why `id` is not open: always throws. */
  async function refuse(id) {
    if (current?.id === id) throw new CycleAbortedError(await current.done);
    if (last?.cycle.id === id && last.kind) throw new CycleAbortedError(last);
    throw new CycleRefusedError('unknown-cycle', 'no open cycle ' + id);
  }

  async function acquireLock(cycle) {
    const held = new Promise((resolve) => { cycle.release = resolve; });
    await new Promise((resolve, reject) => {
      cycle.cancelWait = () => reject(new Error('stopped while waiting for the catalog lock'));
      void lock.run(() => { resolve(); return held; });
    });
    cycle.cancelWait = null;
    if (cycle.outcome) throw new Error('cycle settled while waiting for the catalog lock');
    cycle.snapshotOwed = true;
    onLocked();
  }

  async function execute(cycle, phase) {
    const startedAt = now();
    const result = (extra) => ({
      name: phase.name, bucket: phase.bucket, durationMs: now() - startedAt, stats: {}, slugCount: 0, sampleSlugs: [], ...extra
    });
    if (phase.locked && !cycle.release && !cycle.skipRest) {
      // A stop before the lock is taken skips the whole locked part, the snapshot included.
      if (isStopping()) cycle.skipRest = true;
      else await acquireLock(cycle);
    }
    if (cycle.skipRest) return result({ skipped: 'stopping' });
    const decision = phase.when(cycle.ctx);
    if (decision !== true) return result({ skipped: decision || 'nothing-to-do' });
    if (phase.name === 'list-snapshot') cycle.snapshotOwed = false;
    const { slugs, stats } = await phase.run(cycle.ctx);
    cycle.ctx.slugs.set(phase.name, slugs);
    const named = [...new Set(slugs)].filter(Boolean);
    const failure = phaseFailure(stats);
    return result({ stats, ...(failure ? { failure } : {}), slugCount: named.length, sampleSlugs: named.slice(0, SAMPLE_SLUGS) });
  }

  /** Run the next phase; any other name is refused. Rejects with CycleAbortedError when the cycle ends early. */
  async function runPhase(id, name) {
    const cycle = openCycle(id) ?? await refuse(id);
    const phase = phases[cycle.next];
    if (cycle.running || phase?.name !== name) {
      throw new CycleRefusedError('out-of-order', cycle.running
        ? 'phase ' + cycle.running.phase.name + ' is running'
        : 'expected ' + (phase ? 'phase ' + phase.name : 'end') + ', got phase ' + name);
    }
    clearTimeout(cycle.idleTimer);
    const work = execute(cycle, phase);
    cycle.running = { phase, work };
    let result;
    try {
      result = await Promise.race([work, cycle.done.then((outcome) => { throw new CycleAbortedError(outcome); })]);
    } catch (error) {
      if (cycle.outcome) throw new CycleAbortedError(cycle.outcome);
      const cancelled = cycle.stopRequested && cycle.cancelWait;
      cycle.running = null;
      throw new CycleAbortedError(await abort(cycle, cancelled ? 'stopping' : isTransient(error) ? 'transient' : 'fatal', error, name));
    }
    cycle.running = null;
    cycle.next += 1;
    cycle.results.push(result);
    if (cycle.stopRequested) closeUnfinished(cycle, 'stopping', 'the worker is stopping');
    else armLease(cycle);
    const { bucket, ...visible } = result;
    return visible;
  }

  /** Close a cycle whose phases all ran. Repeating it, or calling it after the lease did it, is harmless. */
  async function end(id) {
    if (last?.cycle.id === id && !last.kind) return last;
    const cycle = openCycle(id) ?? await refuse(id);
    if (cycle.running || cycle.next < phases.length) {
      throw new CycleRefusedError('out-of-order', 'expected phase ' + phases[cycle.next].name + ', got end');
    }
    settle(cycle, {});
    return cycle.outcome;
  }

  /** SIGTERM with an n8n cycle open: let the running phase finish, then abort. */
  async function stop() {
    const cycle = current;
    if (cycle?.driver !== 'n8n') return;
    cycle.stopRequested = true;
    if (cycle.running) cycle.cancelWait?.();
    else if (!cycle.closing) closeUnfinished(cycle, 'stopping', 'the worker is stopping');
    await cycle.done;
  }

  function status() {
    return {
      open: current && {
        cycleId: current.id,
        driver: current.driver,
        nextPhase: phases[current.next]?.name ?? null,
        running: Boolean(current.running),
        elapsedMs: now() - current.startedAt
      },
      last: last && summarizeOutcome(last)
    };
  }

  /** The internal driver: every phase in order. Resolves to the summary, rejects with the original error, as runWorkerLoop expects. */
  async function runAll() {
    const { cycle } = begin({ driver: 'internal' });
    try {
      for (const phase of phases) await runPhase(cycle.id, phase.name);
      return summarizeOutcome(await end(cycle.id));
    } catch (error) {
      throw error instanceof CycleAbortedError ? error.cause : error;
    }
  }

  return { begin, runPhase, end, stop, status, runAll, isOpen: () => Boolean(current) };
}
