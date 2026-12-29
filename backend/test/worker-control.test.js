import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { createLock } from '../src/catalogAudit.js';
import { assertOrchestratorConfig, createControlServer, createFallback, runN8nOrchestrator } from '../src/workerControl.js';
import { createWorkerCycles } from '../src/workerCycle.js';
import { freePort } from '../testkit/stack.js';

// src/workerControl.js: the control server over real HTTP, the fallback watchdog, and the n8n-mode
// main loop with a stubbed phase list.

const TOKEN = 'test-control-token-0123456789-abcdef';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const silent = { log: () => {}, warn: () => {}, error: () => {} };

// Every main loop a test starts, stopped at the end: one left running by a failed test would hang the file.
const mains = [];
after(() => { for (const controller of mains) controller.abort(); });

async function until(probe, what) {
  // Far beyond the longest wait (the fallback enters after 2-3 s): only a real failure runs into it.
  for (const deadline = Date.now() + 10000; Date.now() < deadline;) {
    if (await probe()) return;
    await sleep(5);
  }
  assert.fail('timed out waiting for ' + what);
}

function client(port) {
  return async (method, path, { token = TOKEN, body, headers = {} } = {}) => {
    const response = await fetch('http://127.0.0.1:' + port + '/internal/worker' + path, {
      method,
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: typeof body === 'object' ? JSON.stringify(body) : body
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
}

test('startup check: unknown mode, and a missing or short token in n8n mode, without printing it', () => {
  assertOrchestratorConfig({ workerOrchestrator: 'internal', workerControlToken: '' });
  assertOrchestratorConfig({ workerOrchestrator: 'n8n', workerControlToken: TOKEN });
  assert.throws(() => assertOrchestratorConfig({ workerOrchestrator: 'N8N', workerControlToken: TOKEN }), /must be internal or n8n/);
  assert.throws(() => assertOrchestratorConfig({ workerOrchestrator: 'n8n', workerControlToken: '' }), /at least 32/);
  assert.throws(() => assertOrchestratorConfig({ workerOrchestrator: 'n8n', workerControlToken: 'short-secret' }),
    (error) => !error.message.includes('short-secret'));
});

test('control server: bearer token on every route, JSON only, 16 KiB, 404, no CORS', async (t) => {
  const begun = [];
  const errors = [];
  const server = createControlServer({
    token: TOKEN,
    logger: { error: (...args) => errors.push(args.join(' ')) },
    actions: {
      phases: () => [{ name: 'a' }],
      status: () => { throw new Error('internal detail'); },
      begin: (executionId) => { begun.push(executionId); return { created: true, body: { cycleId: 'x' } }; }
    }
  });
  assert.equal(server.requestTimeout, 0, "Node's 5 min default would cut a longer pass");
  assert.equal(server.headersTimeout, 60000);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const call = client(server.address().port);

  for (const token of [null, 'wrong', TOKEN.slice(0, -1) + 'x', TOKEN + 'x']) {
    for (const [method, path] of [['GET', '/phases'], ['POST', '/cycle'], ['GET', '/nope']]) {
      const refused = await call(method, path, { token });
      assert.deepEqual([refused.status, refused.body], [401, { error: 'unauthorized' }]);
    }
  }
  assert.deepEqual(begun, []);

  const phases = await call('GET', '/phases');
  assert.deepEqual([phases.status, phases.body], [200, { phases: [{ name: 'a' }] }]);
  assert.equal(phases.headers.get('access-control-allow-origin'), null);
  assert.equal(phases.headers.get('cache-control'), 'no-store');
  for (const [method, path] of [['GET', '/nope'], ['GET', '/cycle'], ['POST', '/phases'], ['POST', '/cycle/../../x'], ['POST', '/cycle/not-an-id/end']]) {
    assert.equal((await call(method, path)).status, 404, method + ' ' + path);
  }

  assert.equal((await call('POST', '/cycle', { body: { executionId: 42 } })).status, 201);
  assert.equal((await call('POST', '/cycle')).status, 201, 'the body is optional');
  assert.deepEqual(begun, ['42', '']);
  assert.equal((await call('POST', '/cycle', { body: '{"executionId":' })).status, 400);
  assert.equal((await call('POST', '/cycle', { body: '[1]' })).status, 400);
  assert.equal((await call('POST', '/cycle', { body: { executionId: { a: 1 } } })).status, 400);
  assert.equal((await call('POST', '/cycle', { body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
  assert.equal((await call('POST', '/cycle', { body: { executionId: 'x'.repeat(17 * 1024) } })).status, 413);
  assert.equal(begun.length, 2);

  const failed = await call('GET', '/status');
  assert.deepEqual([failed.status, failed.body], [500, { error: 'internal' }]);
  assert.match(errors.join('\n'), /control request failed/);
  assert.ok(!errors.join('\n').includes(TOKEN));
});

/** createFallback on a hand-set clock in minutes, 15 min interval, started at 0. */
function fallbackAt() {
  const minute = 60000;
  const run = { clock: 0, open: false, lines: [], loops: [] };
  run.fallback = createFallback({
    intervalMs: 15 * minute,
    startedAt: 0,
    now: () => run.clock * minute,
    isCycleOpen: () => run.open,
    startLoop: (leave) => { run.loops.push(leave); return Promise.resolve(); },
    logger: { log: (line) => run.lines.push(line), warn: (line) => run.lines.push(line) }
  });
  run.tick = (clock) => { run.clock = clock; run.fallback.tick(); return run.loops.length; };
  run.begin = (clock) => { run.clock = clock; run.open = true; run.fallback.n8nBegan(); };
  run.end = (clock, { completed = true } = {}) => { run.clock = clock; run.open = false; if (completed) run.fallback.n8nCompleted(clock * minute); };
  return run;
}
const isoMinute = (clock) => new Date(clock * 60000).toISOString();

test('fallback: enters 2 intervals after the last completed n8n cycle, leaves at the first begin', () => {
  const run = fallbackAt();
  assert.equal(run.fallback.tickMs, 60000);
  assert.equal(createFallback({ intervalMs: 1000, startedAt: 0, now: () => 0 }).tickMs, 1000);

  assert.equal(run.tick(29), 0, 'counted from process start');
  run.begin(29);
  assert.equal(run.tick(35), 0, 'never next to an open cycle');
  run.end(36);
  assert.equal(run.tick(65), 0, 'and from the end of the last completed cycle');
  assert.equal(run.tick(66), 1);
  assert.equal(run.tick(200), 1, 'one loop at a time');
  assert.deepEqual(run.fallback.status(), { active: true, since: isoMinute(66), lastN8nCycleAt: isoMinute(36), entersAfterMs: 30 * 60000 });
  run.begin(210);
  assert.equal(run.loops[0].aborted, true);
  assert.equal(run.fallback.status().active, false);
  assert.equal(run.tick(211), 1, 'the open cycle keeps it out, however old the last completed one is');
  run.end(212);
  assert.equal(run.tick(241), 1);
  assert.equal(run.tick(242), 2, 'and back again');
  assert.deepEqual(run.lines, [
    '[worker] WARN no completed n8n cycle for 30 min; running internal cycles', '[worker] n8n resumed',
    '[worker] WARN no completed n8n cycle for 30 min; running internal cycles'
  ]);
});

test('fallback: a healthy 15 min schedule never enters it, whatever the cycles last', () => {
  const run = fallbackAt();
  const durations = [1, 14, 1, 34, 0, 29, 2, 16, 1];
  let endsAt = null;
  let next = 0;
  for (let clock = 1; clock < 15 * 60; clock += 1) {
    if (endsAt === clock) { run.end(clock); endsAt = null; }
    if (clock % 15 === 0 && endsAt === null) { // a tick that meets an open cycle is lost
      run.begin(clock);
      endsAt = clock + durations[next++ % durations.length];
      if (endsAt === clock) { run.end(clock); endsAt = null; }
    }
    assert.equal(run.tick(clock), 0, 'minute ' + clock);
  }
  assert.ok(next > 2 * durations.length);
});

test('fallback: begins that never complete (a workflow with another phase list) get one internal loop each', () => {
  const run = fallbackAt();
  // Every tick begins a cycle that the 5 min lease aborts.
  for (let clock = 10; clock <= 100; clock += 1) {
    if (clock % 15 === 10) run.begin(clock);
    if (clock % 15 === 0) run.end(clock, { completed: false });
    run.tick(clock);
    if (run.open) assert.ok(run.loops.every((leave) => leave.aborted), 'no internal loop next to an open cycle, minute ' + clock);
  }
  // Aborted at 15, 30, 45, ...: from the second one on, the internal loop follows at once.
  assert.equal(run.loops.length, 5);
  assert.equal(run.fallback.status().lastN8nCycleAt, null);
});

test('fallback: after a refused begin the internal loop lets the next n8n tick go first', async () => {
  const intervalMs = 200;
  const fallback = createFallback({ intervalMs, startedAt: 0, isCycleOpen: () => false, startLoop: async () => {}, logger: silent });
  const slept = async () => { const from = Date.now(); await fallback.sleep(1); return Date.now() - from; };
  fallback.n8nRefused();
  assert.ok(await slept() < intervalMs, 'a refusal outside the fallback is not its business');
  fallback.tick();
  assert.ok(await slept() < intervalMs);
  fallback.n8nRefused();
  assert.ok(await slept() >= 2 * intervalMs - 5, 'one interval and one watchdog tick');
  assert.ok(await slept() < intervalMs, 'once');
});

/** runN8nOrchestrator on phases hero-trending, work (catalog bucket) and list-snapshot. */
async function orchestrate({ work = async () => [], stats = () => ({}), intervalMs = 60000, idleMs = 60000, initialize = async () => {}, ...options } = {}) {
  const port = await freePort();
  const controller = new AbortController();
  mains.push(controller);
  const beats = [];
  const flushed = [];
  const lines = [];
  let internal = 0;
  const phase = (name, extra) => ({
    name, step: 1, locked: true, bucket: null, catches: false, when: () => true, run: async () => ({ slugs: [], stats: {} }), ...extra
  });
  const phases = [
    phase('hero-trending', { locked: false }),
    phase('work', { bucket: 'catalog', run: async () => ({ slugs: await work(), stats: stats() }) }),
    phase('list-snapshot')
  ];
  const cycles = createWorkerCycles({
    phases, lock: createLock(), invalidate: async (slugs) => { flushed.push(slugs); }, buildSnapshot: async () => {},
    isStopping: () => controller.signal.aborted, deadlineMs: 60000, idleMs, log: silent
  });
  const runAll = cycles.runAll;
  cycles.runAll = () => { internal += 1; return runAll(); };
  const logger = { log: (...args) => lines.push(args.join(' ')), warn: (...args) => lines.push(args.join(' ')), error: (...args) => lines.push(args.join(' ')) };
  const main = runN8nOrchestrator({
    cycles, phases, initialize, writeHeartbeat: async (status, details) => { beats.push({ status, ...details }); },
    intervalMs, token: TOKEN, host: '127.0.0.1', port, signal: controller.signal, logger, ...options
  });
  main.catch(() => {});
  return { port, call: client(port), controller, beats, flushed, lines, main, internalRuns: () => internal,
    listening: () => until(() => lines.some((line) => line.includes('control server on 127.0.0.1:' + port)), 'the control server') };
}

test('n8n mode: a cycle over HTTP, its status codes and heartbeats', async () => {
  const run = await orchestrate({ work: async () => ['a', 'b'] });
  await run.listening();
  const { call } = run;
  assert.deepEqual((await call('GET', '/phases')).body.phases.map((entry) => entry.name), ['hero-trending', 'work', 'list-snapshot']);

  const begun = await call('POST', '/cycle', { body: { executionId: 'e1' } });
  assert.equal(begun.status, 201);
  assert.deepEqual(begun.body.phases, ['hero-trending', 'work', 'list-snapshot']);
  const again = await call('POST', '/cycle', { body: { executionId: 'e1' } });
  assert.deepEqual([again.status, again.body], [200, begun.body], 'a retried begin joins its own cycle');
  const busy = await call('POST', '/cycle', { body: { executionId: 'e2' } });
  assert.deepEqual([busy.status, busy.body.error], [409, 'busy']);

  const base = '/cycle/' + begun.body.cycleId;
  const early = await call('POST', base + '/phase/work');
  assert.deepEqual([early.status, early.body.error], [409, 'out-of-order']);
  assert.equal((await call('POST', base + '/phase/hero-trending')).status, 200);
  const work = await call('POST', base + '/phase/work', { body: {} });
  assert.deepEqual([work.body.name, work.body.slugCount, work.body.sampleSlugs], ['work', 2, ['a', 'b']]);
  const status = (await call('GET', '/status')).body;
  assert.equal(status.open.nextPhase, 'list-snapshot');
  assert.equal(status.last, null);
  assert.equal(status.fallback.active, false);
  await call('POST', base + '/phase/list-snapshot');
  const ended = await call('POST', base + '/end');
  assert.deepEqual([ended.status, ended.body.outcome, ended.body.changed.catalog], [200, 'ok', 2]);
  const unknown = await call('POST', '/cycle/00000000-0000-0000-0000-000000000000/end');
  assert.deepEqual([unknown.status, unknown.body.error], [409, 'unknown-cycle']);

  await until(() => run.beats.at(-1).status === 'ok', 'the ok heartbeat');
  assert.ok(!('last_n8n_cycle_at' in run.beats.at(-2)), 'a cycle that only began does not count');
  assert.deepEqual(run.beats.map((beat) => [beat.status, beat.driver]), [['starting', 'n8n'], ['running', 'n8n'], ['ok', 'n8n']]);
  const last = run.beats.at(-1);
  assert.ok(last.last_cycle_started_at && last.last_success_at && last.last_n8n_cycle_at);
  assert.equal(last.failure_streak, 0);
  run.controller.abort();
  await run.main;
});

/** The heartbeats with one of their fields, without those the watchdog wrote again. */
const told = (beats, field) => beats.map((beat) => [beat.status, beat.driver, beat[field]])
  .filter((beat, index, all) => JSON.stringify(beat) !== JSON.stringify(all[index - 1]));

test('n8n mode: heartbeats name the phases that failed in the last completed cycle, whoever drove it', async () => {
  let error = 'nguonc: HTTP 502';
  const run = await orchestrate({ intervalMs: 1000, stats: () => (error ? { error } : {}) });
  await run.listening();
  const drive = async (executionId, names = ['hero-trending', 'work', 'list-snapshot']) => {
    const base = '/cycle/' + (await run.call('POST', '/cycle', { body: { executionId } })).body.cycleId;
    for (const name of names) await run.call('POST', base + '/phase/' + name);
    return base;
  };
  const seen = () => told(run.beats, 'failed_phases');
  await run.call('POST', (await drive('one')) + '/end');
  await until(() => run.beats.at(-1).status === 'ok', 'the ok heartbeat');
  assert.deepEqual(seen(), [['starting', 'n8n', []], ['running', 'n8n', []], ['ok', 'n8n', ['work']]]);

  error = null;
  await until(() => seen().some(([status, driver]) => status === 'ok' && driver === 'internal'), 'the fallback');
  assert.deepEqual(seen().slice(3, 5), [['running', 'internal', ['work']], ['ok', 'internal', []]]);

  // n8n is back: it goes on from what the fallback's cycles left, not from its own last one.
  const from = run.beats.length;
  await until(async () => (await run.call('POST', '/cycle', { body: { executionId: 'back' } })).status === 200, 'n8n to get its cycle');
  await until(() => run.beats.slice(from).some((beat) => beat.driver === 'n8n'), 'its first heartbeat');
  assert.deepEqual(run.beats.slice(from).find((beat) => beat.driver === 'n8n').failed_phases, []);
  run.controller.abort();
  await run.main;
});

test('n8n mode: the streak goes on from the process before and into the fallback loop, until a cycle completes', async () => {
  let fail = true;
  const run = await orchestrate({
    intervalMs: 1000, failureStreak: 1,
    work: async () => { if (fail) throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }); return []; }
  });
  await run.listening();
  const { body } = await run.call('POST', '/cycle', { body: { executionId: 'e1' } });
  await run.call('POST', '/cycle/' + body.cycleId + '/phase/hero-trending');
  await run.call('POST', '/cycle/' + body.cycleId + '/phase/work');
  await until(() => run.beats.at(-1).driver === 'internal' && run.beats.at(-1).status === 'degraded', 'the fallback to fail too');
  fail = false;
  assert.deepEqual(told(run.beats, 'failure_streak'), [
    ['starting', 'n8n', 1], ['running', 'n8n', 1], ['degraded', 'n8n', 2], ['running', 'internal', 2], ['degraded', 'internal', 3]
  ]);
  await until(() => run.beats.at(-1).status === 'ok', 'recovery');
  assert.equal(run.beats.at(-1).failure_streak, 0);
  run.controller.abort();
  await run.main;
});

test('n8n mode: transient and idle aborts answer 503, degrade the heartbeat and never end the process', async () => {
  let fail = true;
  const run = await orchestrate({
    idleMs: 1000,
    work: async () => { if (fail) throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }); return ['a']; }
  });
  await run.listening();
  const begin = async (executionId) => '/cycle/' + (await run.call('POST', '/cycle', { body: { executionId } })).body.cycleId;

  const first = await begin('e1');
  await run.call('POST', first + '/phase/hero-trending');
  const failed = await run.call('POST', first + '/phase/work');
  assert.deepEqual([failed.status, failed.body.kind], [503, 'transient']);
  await until(() => run.beats.at(-1).status === 'degraded', 'the degraded heartbeat');
  assert.deepEqual([run.beats.at(-1).failure_streak, run.beats.at(-1).stage], [1, 'cycle']);

  fail = false;
  const second = await begin('e2');
  await run.call('POST', second + '/phase/hero-trending');
  await run.call('POST', second + '/phase/work');
  await until(() => run.beats.at(-1).failure_streak === 2, 'the idle abort');
  assert.deepEqual(run.flushed, [['a']]);
  const late = await run.call('POST', second + '/phase/list-snapshot');
  assert.deepEqual([late.status, late.body.kind], [503, 'n8n-idle']);
  assert.ok(run.lines.some((line) => /\[worker\] n8n cycle aborted kind=n8n-idle phase=list-snapshot flushed=1/.test(line)), run.lines.join('\n'));

  const third = await begin('e3');
  for (const name of ['hero-trending', 'work', 'list-snapshot']) await run.call('POST', third + '/phase/' + name);
  await run.call('POST', third + '/end');
  await until(() => run.beats.at(-1).status === 'ok', 'recovery');
  assert.equal(run.beats.at(-1).failure_streak, 0);
  run.controller.abort();
  await run.main;
});

test('n8n mode: a fatal phase answers 500, writes failed and ends main with the original error', async () => {
  const boom = new Error('column does not exist');
  const run = await orchestrate({ work: async () => { throw boom; } });
  await run.listening();
  const { body } = await run.call('POST', '/cycle', { body: { executionId: 'e1' } });
  await run.call('POST', '/cycle/' + body.cycleId + '/phase/hero-trending');
  const failed = await run.call('POST', '/cycle/' + body.cycleId + '/phase/work');
  assert.deepEqual([failed.status, failed.body.kind], [500, 'fatal']);
  await assert.rejects(run.main, (error) => error === boom);
  assert.equal(run.beats.at(-1).status, 'failed');
});

test('n8n mode: stop waits for the running phase, flushes, and refuses new work with 409', async () => {
  let release;
  const run = await orchestrate({ work: () => new Promise((resolve) => { release = () => resolve(['a']); }) });
  await run.listening();
  const { body } = await run.call('POST', '/cycle', { body: { executionId: 'e1' } });
  await run.call('POST', '/cycle/' + body.cycleId + '/phase/hero-trending');
  const running = run.call('POST', '/cycle/' + body.cycleId + '/phase/work');
  await until(() => release, 'the phase to start');
  run.controller.abort();
  const refused = await run.call('POST', '/cycle', { body: { executionId: 'e2' } });
  assert.equal(refused.status, 409);
  release();
  assert.equal((await running).status, 200);
  await run.main;
  assert.deepEqual(run.flushed, [['a']]);
  assert.equal(run.beats.at(-1).status, 'running', 'stopping writes no heartbeat');
  await assert.rejects(run.call('GET', '/status'), 'the port is closed');
});

test('n8n mode: internal cycles while n8n is silent, at the interval, until it begins again', async () => {
  const run = await orchestrate({ intervalMs: 1000 });
  await run.listening();
  await until(() => run.internalRuns() >= 1, 'the fallback');
  const fallbackBeat = run.beats.findLast((beat) => beat.status === 'ok') ?? run.beats.at(-1);
  assert.equal(fallbackBeat.driver, 'internal');
  await until(() => run.internalRuns() >= 2, 'the second fallback cycle');
  assert.equal(run.lines.filter((line) => line.includes('no completed n8n cycle for')).length, 1);
  await until(async () => (await run.call('POST', '/cycle', { body: { executionId: 'back' } })).status === 201, 'n8n to take over');
  const runs = run.internalRuns();
  assert.ok(run.lines.includes('[worker] n8n resumed'));
  await sleep(1200);
  assert.equal(run.internalRuns(), runs, 'no internal cycle next to n8n');
  assert.equal(run.beats.at(-1).driver, 'n8n');
  run.controller.abort();
  await run.main;
});

test('n8n mode: a workflow whose cycles never complete still leaves the worker its own full cycles', async () => {
  const run = await orchestrate({ intervalMs: 1000, idleMs: 100, work: async () => ['a'] });
  await run.listening();
  let begun = 0;
  const beginAgain = async () => {
    if ((await run.call('POST', '/cycle', { body: { executionId: 'bad-' + begun } })).status === 201) begun += 1;
  };
  // If a begin restarted the fallback's clock, no internal cycle would ever run.
  for (let i = 0; i < 12 && run.internalRuns() < 2; i += 1) {
    await beginAgain();
    await sleep(700);
  }
  assert.ok(begun >= 3, 'n8n kept beginning');
  assert.ok(run.internalRuns() >= 2, run.lines.join('\n'));
  assert.ok(run.beats.some((beat) => beat.status === 'ok' && beat.driver === 'internal'));
  assert.ok(run.beats.every((beat) => !('last_n8n_cycle_at' in beat)));
  run.controller.abort();
  await run.main;
});

test('n8n mode: a fatal fallback cycle ends main; so does a port that is taken', async () => {
  const boom = new Error('bad release');
  const run = await orchestrate({ intervalMs: 1000, work: async () => { throw boom; } });
  await assert.rejects(run.main, (error) => error === boom);
  assert.deepEqual([run.beats.at(-1).status, run.beats.at(-1).driver], ['failed', 'internal']);

  const holder = await orchestrate();
  await holder.listening();
  const beats = [];
  await assert.rejects(runN8nOrchestrator({
    cycles: { isOpen: () => false }, phases: [], initialize: async () => {}, writeHeartbeat: async (status, details) => { beats.push([status, details.failure_streak]); },
    failureStreak: 2, intervalMs: 60000, token: TOKEN, host: '127.0.0.1', port: holder.port, signal: new AbortController().signal, logger: silent
  }), /EADDRINUSE/);
  assert.deepEqual(beats, [['starting', 2], ['failed', 3]]);
  holder.controller.abort();
  await holder.main;
});

test('n8n mode: between cycles the last heartbeat is written again, with its first time', async () => {
  const controller = new AbortController();
  mains.push(controller);
  const port = await freePort();
  const written = [];
  const main = runN8nOrchestrator({
    cycles: { isOpen: () => false, stop: async () => {}, runAll: async () => {} }, phases: [], initialize: async () => {},
    // Valkey is away at first, as after the host crash of 2026-12-23.
    writeHeartbeat: async (status, details, at) => { written.push({ status, driver: details.driver, at }); if (written.length === 1) throw new Error('valkey unavailable'); },
    intervalMs: 200, token: TOKEN, host: '127.0.0.1', port, signal: controller.signal, logger: silent
  });
  await until(() => written.length >= 2, 'the rewrite');
  assert.equal(written[0].status, 'starting');
  assert.deepEqual(written[1], written[0]);
  controller.abort();
  await main;
});

test('n8n mode: a stop during startup never opens the port', async () => {
  const run = await orchestrate({ initialize: async () => { run.controller.abort(); throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } });
  await run.main;
  assert.ok(!run.lines.some((line) => line.includes('control server')));
});
