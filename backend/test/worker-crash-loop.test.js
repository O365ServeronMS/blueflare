import assert from 'node:assert/strict';
import test from 'node:test';
import { createAlerts } from '../src/alerts.js';
import { createWorkerHeartbeat } from '../src/workerHealth.js';
import { runWorkerLoop, takeOverHeartbeat } from '../src/workerLoop.js';

// A worker that dies inside its cycle, over and over: what the next process, /api/health and Telegram get to know.
// The real process and Valkey: worker-cycle-shutdown.test.js.

const silent = { log() {}, warn() {}, error() {} };

/** One process of the worker; `valkey` outlives it. `end`: 'killed' or 'stopped' inside its first cycle, or 'completed' it. */
async function life(valkey, end) {
  const sigterm = new AbortController();
  let alive = true;
  const alerts = createAlerts({
    send: async (text) => { valkey.sent.push(text); }, load: async () => valkey.alerts,
    save: async (state) => { valkey.alerts = structuredClone(state); }, orchestrator: 'internal', logger: silent
  });
  const resumed = await takeOverHeartbeat({
    readHeartbeat: async () => valkey.heartbeat, signal: sigterm.signal, onCut: alerts.cycleCut, logger: silent,
    writeHeartbeat: async (status, details, at) => { if (alive) valkey.heartbeat = createWorkerHeartbeat(status, details, at); }
  });
  const phase = Promise.withResolvers();
  const inCycle = new Promise((resolve) => {
    void runWorkerLoop({
      ...resumed, initialize: async () => {}, intervalMs: 1000, signal: sigterm.signal, logger: silent,
      runCycle: () => { resolve(); return phase.promise; }
    });
  });
  await inCycle;
  const running = valkey.heartbeat;
  if (end === 'stopped') sigterm.abort();
  if (end === 'completed') phase.resolve({ failedPhases: [] });
  await new Promise((resolve) => setImmediate(resolve));
  alive = false; // a killed process writes nothing more; a stopped one that is not done in 10 s is killed too
  sigterm.abort();
  await alerts.flush();
  return running;
}

test('killed inside every cycle: the streak grows, Telegram hears of it from the third time, a completed cycle ends both', async () => {
  const valkey = { heartbeat: null, alerts: null, sent: [] };
  const streaks = [];
  for (let i = 0; i < 4; i += 1) streaks.push((await life(valkey, 'killed')).failure_streak);
  assert.deepEqual(streaks, [0, 1, 2, 3]);
  assert.equal(valkey.heartbeat.status, 'running');
  assert.equal(valkey.sent.length, 1);
  assert.match(valkey.sent[0], /⚠️ Chu kỳ đồng bộ lỗi 3 chu kỳ liền/);

  assert.equal((await life(valkey, 'completed')).failure_streak, 4);
  assert.deepEqual([valkey.heartbeat.status, valkey.heartbeat.failure_streak], ['ok', 0]);
  assert.equal((await life(valkey, 'killed')).failure_streak, 0);
});

test('stopped inside a cycle, as by every deploy: never counted, whatever the streak was', async () => {
  const valkey = { heartbeat: null, alerts: null, sent: [] };
  for (let i = 0; i < 4; i += 1) assert.equal((await life(valkey, 'stopped')).failure_streak, 0);
  assert.ok(valkey.heartbeat.stopped_at);
  assert.deepEqual([valkey.alerts, valkey.sent], [null, []]);

  await life(valkey, 'killed');
  assert.equal((await life(valkey, 'stopped')).failure_streak, 1);
  assert.equal((await life(valkey, 'stopped')).failure_streak, 1, 'neither counted nor forgotten');
});
