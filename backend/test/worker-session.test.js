import assert from 'node:assert/strict';
import test from 'node:test';
import { createLock } from '../src/catalogAudit.js';
import { createWorkerCycles, CycleAbortedError, CycleRefusedError, summarizeOutcome } from '../src/workerCycle.js';
import { WorkerCycleTimeoutError } from '../src/workerLoop.js';

// src/workerCycle.js: one cycle session on a small phase list, both drivers.

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const transient = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
const refused = (reason) => (error) => error instanceof CycleRefusedError && error.reason === reason;
const aborted = (kind) => (error) => error instanceof CycleAbortedError && error.kind === kind;

function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

/** hero (unlocked), head and rate (one per bucket), invalidate, list-snapshot, prewarm. */
function harness({ passes = {}, ...options } = {}) {
  const calls = [];
  const state = { stopping: false };
  const phase = (name, extra = {}) => ({
    name, step: 1, locked: true, bucket: null, catches: false, when: () => true,
    run: async (ctx) => {
      calls.push(name);
      return { slugs: [], stats: {}, ...await passes[name]?.(ctx) };
    },
    ...extra
  });
  const phases = [
    phase('hero-trending', { locked: false }),
    phase('head', { bucket: 'catalog', when: () => (state.stopping ? 'stopping' : true) }),
    phase('invalidate', { run: async (ctx) => { calls.push('invalidate'); ctx.invalidated.add('catalog'); return { slugs: [], stats: {} }; } }),
    phase('rate', { bucket: 'enrichment' }),
    phase('list-snapshot'),
    phase('prewarm')
  ];
  const lock = createLock();
  const cycles = createWorkerCycles({
    phases,
    lock,
    invalidate: async (slugs) => { calls.push('flush ' + slugs.join(',')); await options.onFlush?.(); },
    buildSnapshot: async () => { calls.push('abort-snapshot'); await options.onSnapshot?.(); },
    onLocked: () => calls.push('locked'),
    onSettled: options.onSettled,
    isStopping: () => state.stopping,
    deadlineMs: options.deadlineMs ?? 10000,
    idleMs: options.idleMs ?? 10000,
    log: { warn: (...args) => calls.push('warn ' + args.join(' ')) }
  });
  const begin = (executionId = 'e1') => cycles.begin({ driver: 'n8n', executionId }).cycle;
  const run = async (cycle, ...names) => { for (const name of names) await cycles.runPhase(cycle.id, name); };
  /** The lock is free: a queued task runs at once, and a new cycle opens. */
  const assertReleased = async () => {
    let ran = false;
    void lock.run(() => { ran = true; });
    await tick();
    assert.ok(ran, 'catalog lock released');
    assert.equal(cycles.isOpen(), false);
  };
  return { cycles, calls, state, lock, phases, begin, run, assertReleased };
}
const ALL = ['hero-trending', 'head', 'invalidate', 'rate', 'list-snapshot', 'prewarm'];

test('a full n8n cycle: strict order, hero before the lock, counts and samples, then end', async () => {
  const many = Array.from({ length: 25 }, (_, index) => 's' + index);
  const { cycles, calls, begin, run, assertReleased } = harness({ passes: { head: async () => ({ slugs: [...many, 's0', null], stats: { imported: 3 } }) } });
  const cycle = begin();
  await assert.rejects(cycles.runPhase(cycle.id, 'head'), refused('out-of-order'));
  await assert.rejects(cycles.runPhase('nope', 'hero-trending'), refused('unknown-cycle'));
  await assert.rejects(cycles.end(cycle.id), refused('out-of-order'));
  await run(cycle, 'hero-trending');
  const head = await cycles.runPhase(cycle.id, 'head');
  assert.deepEqual(head, { name: 'head', durationMs: head.durationMs, stats: { imported: 3 }, slugCount: 25, sampleSlugs: many.slice(0, 20) });
  await assert.rejects(cycles.runPhase(cycle.id, 'head'), refused('out-of-order'), 'a phase runs once');
  assert.equal(cycles.status().open.nextPhase, 'invalidate');
  await run(cycle, ...ALL.slice(2));
  const summary = summarizeOutcome(await cycles.end(cycle.id));
  assert.deepEqual(
    { outcome: summary.outcome, driver: summary.driver, phasesRun: summary.phasesRun, phasesSkipped: summary.phasesSkipped, changed: summary.changed },
    { outcome: 'ok', driver: 'n8n', phasesRun: 6, phasesSkipped: 0, changed: { catalog: 25, enrichment: 0, detail: 0 } }
  );
  assert.deepEqual(calls, ['hero-trending', 'locked', 'head', 'invalidate', 'rate', 'list-snapshot', 'prewarm']);
  assert.equal(summarizeOutcome(await cycles.end(cycle.id)).cycleId, cycle.id, 'end is repeatable');
  await assert.rejects(cycles.runPhase(cycle.id, 'hero-trending'), refused('unknown-cycle'));
  await assertReleased();
  assert.notEqual(begin('e2').id, cycle.id);
  await cycles.stop();
});

test('a failed phase does not end the cycle: its answer and the summary name it, later phases run', async () => {
  const settled = [];
  const { cycles, begin, run } = harness({
    onSettled: (outcome) => settled.push(summarizeOutcome(outcome)),
    passes: { rate: async () => ({ stats: { checked: 8, error: 8, aiError: 'bad JSON' } }), head: async () => ({ stats: { checked: 8, error: 1 } }) }
  });
  const cycle = begin();
  await run(cycle, ...ALL.slice(0, 3));
  assert.equal((await cycles.runPhase(cycle.id, 'rate')).failure, 'bad JSON');
  await run(cycle, ...ALL.slice(4));
  const summary = summarizeOutcome(await cycles.end(cycle.id));
  assert.deepEqual([summary.outcome, summary.phasesRun, summary.failedPhases], ['ok', 6, [{ name: 'rate', error: 'bad JSON' }]]);
  assert.deepEqual(settled, [summary], 'once per cycle');
});

test('begin: busy while a cycle is open, idempotent for the same execution id only', async () => {
  const { cycles, begin } = harness();
  const cycle = begin('exec-7');
  assert.deepEqual(cycles.begin({ driver: 'n8n', executionId: 'exec-7' }), { cycle, created: false });
  assert.throws(() => cycles.begin({ driver: 'n8n', executionId: 'exec-8' }), refused('busy'));
  assert.throws(() => cycles.begin({ driver: 'internal' }), refused('busy'));
  await cycles.stop();
  const anonymous = cycles.begin({ driver: 'n8n' });
  assert.throws(() => cycles.begin({ driver: 'n8n' }), refused('busy'), 'an empty id never matches');
  assert.ok(anonymous.created);
  await cycles.stop();
});

test('a second call while a phase runs is refused and leaves it alone', async () => {
  const hold = gate();
  const { cycles, begin } = harness({ passes: { 'hero-trending': () => hold.promise } });
  const cycle = begin();
  const running = cycles.runPhase(cycle.id, 'hero-trending');
  await assert.rejects(cycles.runPhase(cycle.id, 'hero-trending'), refused('out-of-order'));
  await assert.rejects(cycles.end(cycle.id), refused('out-of-order'));
  hold.open();
  assert.equal((await running).name, 'hero-trending');
  await cycles.stop();
});

test('the lock is taken at the first locked phase and waits for its holder', async () => {
  const { cycles, calls, lock, begin, run } = harness();
  const audit = gate();
  void lock.run(() => audit.promise);
  const cycle = begin();
  await run(cycle, 'hero-trending');
  const head = cycles.runPhase(cycle.id, 'head');
  await sleep(10);
  assert.deepEqual(calls, ['hero-trending'], 'hero ran without the lock, head waits');
  audit.open();
  await head;
  assert.deepEqual(calls, ['hero-trending', 'locked', 'head']);
  await cycles.stop();
});

test('fatal: snapshot, no flush, the original error, lock released', async () => {
  const boom = new Error('boom');
  const { cycles, calls, begin, run, assertReleased } = harness({
    passes: { head: async () => ({ slugs: ['a'] }), rate: async () => { throw boom; } }
  });
  const cycle = begin();
  await run(cycle, 'hero-trending', 'head', 'invalidate');
  await assert.rejects(cycles.runPhase(cycle.id, 'rate'), (error) => aborted('fatal')(error) && error.cause === boom);
  assert.deepEqual(calls.slice(-2), ['rate', 'abort-snapshot']);
  await assert.rejects(cycles.runPhase(cycle.id, 'rate'), aborted('fatal'), 'a late call gets the same verdict');
  await assert.rejects(cycles.end(cycle.id), aborted('fatal'));
  await assertReleased();
});

test('transient, n8n: flushes only what was not invalidated yet, then the snapshot', async () => {
  const { cycles, calls, begin, run, assertReleased } = harness({
    passes: { head: async () => ({ slugs: ['a'] }), rate: async () => ({ slugs: ['r'] }), 'list-snapshot': async () => { throw transient(); } }
  });
  const cycle = begin();
  await run(cycle, 'hero-trending', 'head', 'invalidate', 'rate');
  await assert.rejects(cycles.runPhase(cycle.id, 'list-snapshot'), aborted('transient'));
  assert.deepEqual(calls.slice(-2), ['list-snapshot', 'flush r'], 'the snapshot phase had run: not built twice');
  assert.equal(cycles.status().last.flushed, 1);
  await assertReleased();

  const early = harness({ passes: { head: async () => ({ slugs: ['a'] }) } });
  const second = early.begin();
  early.phases[2].run = async () => { throw transient(); };
  await early.run(second, 'hero-trending', 'head');
  await assert.rejects(early.cycles.runPhase(second.id, 'invalidate'), aborted('transient'));
  assert.deepEqual(early.calls.slice(-2), ['flush a', 'abort-snapshot'], 'a failed invalidation is flushed again');
});

test('transient, n8n: slugs that only wait for the detail-page invalidation are flushed too', async () => {
  const { cycles, calls, phases, begin, run } = harness({
    passes: { rate: async () => ({ slugs: ['v'] }), 'list-snapshot': async () => { throw transient(); } }
  });
  phases.find((phase) => phase.name === 'rate').bucket = 'detail';
  const cycle = begin();
  await run(cycle, 'hero-trending', 'head', 'invalidate', 'rate');
  await assert.rejects(cycles.runPhase(cycle.id, 'list-snapshot'), aborted('transient'));
  assert.ok(calls.includes('flush v'), calls.join(', '));
  assert.equal(cycles.status().last.changed.detail, 1);
});

test('internal driver: rejects with the original error and never flushes, as the loop always did', async () => {
  const lost = transient();
  const { cycles, calls, assertReleased } = harness({ passes: { head: async () => ({ slugs: ['a'] }), rate: async () => { throw lost; } } });
  await assert.rejects(cycles.runAll(), (error) => error === lost);
  assert.deepEqual(calls, ['hero-trending', 'locked', 'head', 'invalidate', 'rate', 'abort-snapshot']);
  await assertReleased();
  await assert.rejects(cycles.runAll(), (error) => error === lost, 'the retry opens a fresh cycle');
});

test('an error in hero ends the cycle before the lock: nothing changed, so no snapshot', async () => {
  const { cycles, calls, assertReleased } = harness({ passes: { 'hero-trending': async () => { throw transient(); } } });
  await assert.rejects(cycles.runAll(), /ECONNREFUSED/);
  assert.deepEqual(calls, ['hero-trending']);
  await assertReleased();
});

test('internal driver and SIGTERM: during hero the locked part is skipped whole; later the guards decide', async () => {
  const early = harness({ passes: { 'hero-trending': async () => { early.state.stopping = true; } } });
  await early.cycles.runAll();
  assert.deepEqual(early.calls, ['hero-trending'], 'no lock, no snapshot');
  assert.equal(early.cycles.status().last.phasesSkipped, 5);

  const later = harness({ passes: { head: async () => { later.state.stopping = true; return { slugs: ['a'] }; } } });
  await later.cycles.runAll();
  assert.deepEqual(later.calls, ['hero-trending', 'locked', 'head', 'invalidate', 'rate', 'list-snapshot', 'prewarm']);
  await later.assertReleased();
});

test('a failing flush is logged and masks neither the original error nor the snapshot', async () => {
  const { cycles, calls, begin, run } = harness({
    passes: { head: async () => ({ slugs: ['a'] }) },
    onFlush: async () => { throw new Error('valkey down'); }
  });
  const cycle = begin();
  await run(cycle, 'hero-trending', 'head');
  await cycles.stop();
  assert.deepEqual(calls.slice(-3), ['flush a', 'warn [worker] invalidation after an aborted cycle failed valkey down', 'abort-snapshot']);
  assert.equal(cycles.status().last.outcome, 'stopping');
});

test('deadline: covers hero, rejects at once as fatal; the lock stays with the hung pass until it ends', async () => {
  const hero = harness({ deadlineMs: 20, passes: { 'hero-trending': () => new Promise(() => {}) } });
  await assert.rejects(hero.cycles.runAll(), WorkerCycleTimeoutError);

  const hold = gate();
  const { cycles, calls, lock, begin, run } = harness({ deadlineMs: 40, passes: { head: () => hold.promise } });
  const cycle = begin();
  await run(cycle, 'hero-trending');
  await assert.rejects(cycles.runPhase(cycle.id, 'head'), (error) => aborted('fatal')(error) && error.cause instanceof WorkerCycleTimeoutError);
  assert.ok(!calls.includes('abort-snapshot'), 'a snapshot could hang on the same dependency');
  let released = false;
  void lock.run(() => { released = true; });
  await sleep(5);
  assert.equal(released, false, 'the abandoned pass may still write');
  hold.open();
  await sleep(5);
  assert.equal(released, true);
});

test('deadline: also bounds the lock wait, the clean-up and an idle n8n', async () => {
  const waiting = harness({ deadlineMs: 20 });
  const audit = gate();
  void waiting.lock.run(() => audit.promise);
  await assert.rejects(waiting.cycles.runAll(), WorkerCycleTimeoutError);
  audit.open();
  await sleep(5);
  assert.deepEqual(waiting.calls, ['hero-trending'], 'the pass does not start once the cycle is over');
  await waiting.assertReleased();

  const cleanup = harness({ deadlineMs: 30, onSnapshot: () => new Promise(() => {}), passes: { head: async () => { throw transient(); } } });
  await assert.rejects(cleanup.cycles.runAll(), WorkerCycleTimeoutError);

  const idle = harness({ deadlineMs: 20 });
  const cycle = idle.begin();
  const outcome = await cycle.done;
  assert.equal(outcome.kind, 'fatal');
  await assert.rejects(idle.cycles.runPhase(cycle.id, 'hero-trending'), aborted('fatal'));
});

test('lease: paused while a phase runs, counted between calls, then flush + snapshot + release', async () => {
  const { cycles, calls, begin, run, assertReleased } = harness({
    idleMs: 40,
    passes: { head: async () => { await sleep(90); return { slugs: ['a'] }; } }
  });
  const cycle = begin();
  await run(cycle, 'hero-trending', 'head');
  assert.equal(cycle.outcome, null, 'a 90 ms phase outlives a 40 ms lease');
  const outcome = await cycle.done;
  assert.equal(outcome.kind, 'n8n-idle');
  assert.equal(outcome.phase, 'invalidate');
  assert.deepEqual(calls.slice(-2), ['flush a', 'abort-snapshot']);
  await assert.rejects(cycles.runPhase(cycle.id, 'invalidate'), aborted('n8n-idle'));
  await assertReleased();
});

test('lease: after the last phase it ends the cycle normally; the internal driver has none', async () => {
  const { cycles, calls, begin, run } = harness({ idleMs: 25 });
  const cycle = begin();
  await run(cycle, ...ALL);
  assert.equal((await cycle.done).kind, null);
  assert.equal(calls.includes('abort-snapshot'), false);
  assert.equal(summarizeOutcome(await cycles.end(cycle.id)).outcome, 'ok', 'a late end still gets its summary');

  const internal = harness({ idleMs: 5 });
  const own = internal.cycles.begin({ driver: 'internal' }).cycle;
  await sleep(20);
  assert.equal(own.outcome, null);
  for (const name of ALL) await internal.cycles.runPhase(own.id, name);
  await internal.cycles.end(own.id);
});

test('stop, n8n: the running phase finishes and answers, then flush + snapshot; new work is refused', async () => {
  const hold = gate();
  const { cycles, calls, state, begin, run, assertReleased } = harness({ passes: { head: async () => { await hold.promise; return { slugs: ['a'] }; } } });
  const cycle = begin();
  await run(cycle, 'hero-trending');
  const head = cycles.runPhase(cycle.id, 'head');
  await tick();
  state.stopping = true;
  const stopped = cycles.stop();
  await tick();
  assert.equal(cycle.outcome, null, 'waits for the running phase');
  hold.open();
  assert.equal((await head).slugCount, 1);
  await stopped;
  assert.deepEqual(calls.slice(-2), ['flush a', 'abort-snapshot']);
  await assert.rejects(cycles.runPhase(cycle.id, 'invalidate'), aborted('stopping'));
  assert.throws(() => begin('e2'), refused('stopping'));
  await assertReleased();
});

test('stop, n8n: does not wait for the catalog lock; with only end missing it is a success', async () => {
  const { cycles, calls, lock, begin, run } = harness();
  const audit = gate();
  void lock.run(() => audit.promise);
  const cycle = begin();
  await run(cycle, 'hero-trending');
  const head = cycles.runPhase(cycle.id, 'head');
  const rejected = assert.rejects(head, aborted('stopping'));
  await tick();
  await cycles.stop();
  await rejected;
  audit.open();
  await tick();
  assert.deepEqual(calls, ['hero-trending']);

  const done = harness();
  const finished = done.begin();
  await done.run(finished, ...ALL);
  await done.cycles.stop();
  assert.equal(finished.outcome.kind, null);
  await done.cycles.stop();
});
