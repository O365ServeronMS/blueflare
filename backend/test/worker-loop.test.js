import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isTransientDependencyError,
  retryDelayMs,
  runWorkerLoop,
  takeOverHeartbeat,
  WorkerCycleTimeoutError
} from '../src/workerLoop.js';

test('recognizes the PostgreSQL timeout that previously terminated the worker', () => {
  assert.equal(isTransientDependencyError(
    new Error('Connection terminated due to connection timeout')
  ), true);
  assert.equal(isTransientDependencyError({ code: 'ECONNRESET' }), true);
  assert.equal(isTransientDependencyError(new Error('migration syntax error')), false);
  assert.equal(retryDelayMs(1), 1000);
  assert.equal(retryDelayMs(7, 1000, 30000), 30000);
});

test('retries a transient startup failure before starting sync cycles', async () => {
  const controller = new AbortController();
  const states = [];
  let initializations = 0;
  let cycles = 0;
  let sleeps = 0;

  await runWorkerLoop({
    initialize: async () => {
      initializations += 1;
      if (initializations === 1) {
        throw new Error('Connection terminated due to connection timeout');
      }
    },
    runCycle: async () => {
      cycles += 1;
      controller.abort();
    },
    writeHeartbeat: async (status, details) => states.push({ status, details }),
    intervalMs: 1000,
    signal: controller.signal,
    sleep: async () => { sleeps += 1; },
    logger: { warn: () => {} }
  });

  assert.equal(initializations, 2);
  assert.equal(cycles, 1);
  assert.equal(sleeps, 2);
  assert.deepEqual(states.map((entry) => entry.status), [
    'starting', 'degraded', 'starting', 'running', 'ok'
  ]);
  assert.equal(states[1].details.stage, 'startup');
});

test('keeps the process alive through a transient cycle failure', async () => {
  const controller = new AbortController();
  const states = [];
  let cycles = 0;

  await runWorkerLoop({
    initialize: async () => {},
    runCycle: async () => {
      cycles += 1;
      if (cycles === 1) throw { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' };
      controller.abort();
    },
    writeHeartbeat: async (status, details) => states.push({ status, details }),
    intervalMs: 1000,
    signal: controller.signal,
    sleep: async () => {},
    logger: { warn: () => {} }
  });

  assert.equal(cycles, 2);
  assert.equal(states.filter((entry) => entry.status === 'degraded').length, 1);
  assert.equal(states.find((entry) => entry.status === 'degraded').details.stage, 'cycle');
  assert.equal(states.at(-1).status, 'ok');
});

test('fails fast and marks heartbeat failed for a non-transient error', async () => {
  const states = [];

  await assert.rejects(
    runWorkerLoop({
      initialize: async () => { throw new Error('migration syntax error'); },
      runCycle: async () => {},
      writeHeartbeat: async (status, details) => states.push({ status, details }),
      intervalMs: 1000,
      logger: { warn: () => {} }
    }),
    /migration syntax error/
  );

  assert.deepEqual(states.map((entry) => entry.status), ['starting', 'failed']);
  assert.equal(states[1].details.stage, 'startup');
});

test('exits when a cycle never settles, even if the error looks transient', async () => {
  const states = [];

  await assert.rejects(
    runWorkerLoop({
      initialize: async () => {},
      runCycle: () => new Promise(() => {}),
      writeHeartbeat: async (status, details) => states.push({ status, details }),
      isTransient: () => true,
      intervalMs: 1000,
      cycleTimeoutMs: 20,
      logger: { warn: () => {} }
    }),
    WorkerCycleTimeoutError
  );

  assert.deepEqual(states.map((entry) => entry.status), ['starting', 'running', 'failed']);
  assert.equal(states[2].details.stage, 'cycle');
});

test('a hung heartbeat write does not wedge the loop', async () => {
  const controller = new AbortController();
  const warnings = [];
  let cycles = 0;

  await runWorkerLoop({
    initialize: async () => {},
    runCycle: async () => {
      cycles += 1;
      controller.abort();
    },
    writeHeartbeat: () => new Promise(() => {}),
    intervalMs: 1000,
    heartbeatTimeoutMs: 10,
    signal: controller.signal,
    sleep: async () => {},
    logger: { warn: (...args) => warnings.push(args.join(' ')) }
  });

  assert.equal(cycles, 1);
  assert.equal(warnings.filter((line) => line.includes('heartbeat write failed')).length, 3);
});

test('heartbeats name the phases that failed in the last completed cycle, and start from the streak they are given', async () => {
  const controller = new AbortController();
  const states = [];
  const cycles = [
    () => ({ failedPhases: [{ name: 'backfill', error: 'nguonc: HTTP 502' }] }),
    () => { throw { code: 'ECONNRESET' }; },
    () => ({ failedPhases: [] })
  ];
  await runWorkerLoop({
    initialize: async () => {},
    runCycle: async () => cycles.shift()(),
    writeHeartbeat: async (status, details) => states.push([status, details.failure_streak, details.failed_phases]),
    failureStreak: 2,
    intervalMs: 1000,
    signal: controller.signal,
    sleep: async () => { if (!cycles.length) controller.abort(); },
    logger: { warn: () => {} }
  });
  assert.deepEqual(states, [
    ['starting', 2, undefined], // nothing has completed yet: /api/health shows []
    ['running', 2, []], ['ok', 0, ['backfill']],
    ['running', 0, ['backfill']], ['degraded', 1, ['backfill']],
    ['running', 1, ['backfill']], ['ok', 0, []]
  ]);
});

test('a cycle that a stop cut short proves nothing: the streak and the failed phases stay', async () => {
  const controller = new AbortController();
  const states = [];
  await runWorkerLoop({
    // The phases after the stop signal skip their work, so the cycle still comes to an end.
    runCycle: async () => { controller.abort(); return { failedPhases: [] }; },
    writeHeartbeat: async (status, details) => states.push([status, details.failure_streak, details.failed_phases]),
    failureStreak: 2, failedPhases: ['backfill'], intervalMs: 1000, signal: controller.signal, sleep: async () => {}, logger: { warn: () => {} }
  });
  assert.deepEqual(states, [['running', 2, ['backfill']], ['ok', 2, ['backfill']]]);
});

const NOW = Date.parse('2026-12-29T03:00:00Z');
async function takeOver(left, options = {}) {
  const run = { cuts: 0, written: [], stop: new AbortController() };
  Object.assign(run, await takeOverHeartbeat({
    readHeartbeat: async () => left, writeHeartbeat: async (...args) => { run.written.push(args); }, onCut: () => { run.cuts += 1; },
    signal: run.stop.signal, now: () => NOW, logger: { warn: () => {} }, ...options
  }));
  return run;
}

test('the streak of the process before goes on; one more when it died inside a cycle or before its first, not when it was stopped', async () => {
  const at = new Date(NOW).toISOString();
  for (const [left, failureStreak, cuts] of [
    [{ status: 'running', failure_streak: 0 }, 1, 1], [{ status: 'running', failure_streak: 2 }, 3, 1],
    [{ status: 'running', failure_streak: 2, stopped_at: at }, 2, 0], [{ status: 'starting', failure_streak: 2 }, 3, 1],
    [{ status: 'starting', failure_streak: 2, stopped_at: at }, 2, 0],
    [{ status: 'degraded', failure_streak: 1 }, 1, 0], [{ status: 'failed', failure_streak: 1 }, 1, 0],
    [{ status: 'ok', failure_streak: 0 }, 0, 0], [{ status: 'ok' }, 0, 0], [null, 0, 0]
  ]) {
    const run = await takeOver(left);
    assert.deepEqual([run.failureStreak, run.cuts], [failureStreak, cuts], JSON.stringify(left));
  }
});

test('Valkey down or hung at startup: streak 0, and the start does not wait for it', async () => {
  for (const readHeartbeat of [async () => { throw new Error('valkey unavailable'); }, () => new Promise(() => {})]) {
    const run = await takeOver(null, { readHeartbeat, readTimeoutMs: 20 });
    assert.deepEqual([run.failureStreak, run.cuts], [0, 0]);
  }
});

test('a stop marks the heartbeat that is there at once, with its first time, and every later one', async () => {
  const idle = await takeOver(null);
  idle.stop.abort();
  assert.deepEqual(idle.written, [], 'nothing was reported yet');

  const run = await takeOver(null);
  await run.writeHeartbeat('running', { failure_streak: 1 }, NOW - 60000);
  run.stop.abort();
  const stopped_at = new Date(NOW).toISOString();
  assert.deepEqual(run.written, [
    ['running', { failure_streak: 1 }, NOW - 60000], ['running', { failure_streak: 1, stopped_at }, NOW - 60000]
  ]);
  await run.writeHeartbeat('ok', { failure_streak: 0 });
  assert.deepEqual(run.written.at(-1), ['ok', { failure_streak: 0, stopped_at }, NOW]);

  const down = await takeOver(null, { writeHeartbeat: async () => { throw new Error('valkey unavailable'); } });
  await assert.rejects(down.writeHeartbeat('running', {}));
  down.stop.abort(); // an unhandled rejection here would end the process
  await new Promise((resolve) => setImmediate(resolve));
});
