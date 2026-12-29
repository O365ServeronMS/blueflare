import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import {
  callsDuring,
  closeCycleStack,
  cycleTestsEnabled,
  loadScenario,
  logLines,
  startCycleStack,
  waitForCycle
} from '../testkit/worker-cycle-helpers.js';

// Worker cycle, case 8 (TEST_WORKER_CYCLE): image prewarm. The worker reads the home/list payloads
// and asks the spawned API (IMAGE_ORIGIN_URL) for every variant missing from the shared cache
// directory; the API, the only writer, fetches the source from the fake HTTPS image host. With
// the API stopped the pass logs its failures and the worker carries on.
// Gated on TEST_DATABASE_URL + TEST_REDIS_URL + TEST_WORKER_CYCLE=1 (scripts/verify.sh --full).
const enabled = cycleTestsEnabled();
const cycleTest = enabled ? test : test.skip;

const full = loadScenario('catalog');
const catalog = { nguonc: full.nguonc.slice(0, 4), kkphim: full.kkphim.slice(0, 1) };
const PREWARM = /\[worker\] image prewarm selected=(\d+) cached=(\d+) warmed=(\d+) failed=(\d+)/;

let parts;
let api;
let imageCacheDir;
let firstCycle;

async function webpFiles(dir) {
  const entries = await readdir(dir, { recursive: true }).catch(() => []);
  return entries.filter((name) => name.endsWith('.webp'));
}

function prewarmStats(worker, from) {
  const line = logLines(worker, PREWARM, from).at(-1);
  if (!line) return null;
  const [, selected, cached, warmed, failed] = line.match(PREWARM).map(Number);
  return { selected, cached, warmed, failed, line };
}

before(async () => {
  if (!enabled) return;
  imageCacheDir = await mkdtemp(path.join(os.tmpdir(), 'bf-test-prewarm-'));
  const kit = await import('../testkit/stack.js');
  const upstream = await import('../testkit/fakeUpstream.js');
  // The API needs the database before the worker exists, so build the stack by hand here.
  const stack = await kit.openTestStack('worker-cycle-prewarm');
  const fake = await upstream.startFakeUpstream();
  const { serveCatalog } = await import('../testkit/worker-cycle-helpers.js');
  serveCatalog(fake, catalog);
  api = await kit.spawnApi({ databaseUrl: stack.databaseUrl, redisUrl: stack.redisUrl, fake, imageCacheDir });
  const spawnedAt = Date.now();
  const worker = await kit.spawnWorker({
    databaseUrl: stack.databaseUrl,
    redisUrl: stack.redisUrl,
    fake,
    apiUrl: api.url,
    imageCacheDir,
    env: { SYNC_INTERVAL_MS: 1000, IMAGE_PREWARM_ENABLED: 'true', IMAGE_PREWARM_MIN_FREE_BYTES: 0, IMAGE_PREWARM_RETRY_BASE_MS: 50 }
  });
  parts = { kit, upstream, stack, fake, worker };
  firstCycle = await waitForCycle(kit, worker, stack.redisUrl, spawnedAt - 1000);
});

after(async () => {
  if (!enabled) return;
  await closeCycleStack(parts, [() => api?.stop()]);
  await rm(imageCacheDir, { recursive: true, force: true });
});

cycleTest('case 8a: the first cycle asks the API for every missing variant and the API writes them', async () => {
  const { fake, worker } = parts;
  const stats = prewarmStats(worker);
  assert.ok(stats, 'prewarm line logged');
  assert.ok(stats.selected >= catalog.nguonc.length + catalog.kkphim.length, stats.line);
  assert.equal(stats.cached, 0, stats.line);
  assert.equal(stats.warmed, stats.selected, stats.line);
  assert.equal(stats.failed, 0, stats.line);
  assert.equal((await webpFiles(imageCacheDir)).length, stats.warmed, 'one cache file per warmed variant');
  // The API (not the worker) fetched the sources, over HTTPS from the allowed host.
  const imageCalls = callsDuring(fake, firstCycle, { prefix: '/img/' });
  assert.ok(imageCalls.length > 0);
  assert.ok(imageCalls.every((call) => call.listener === 'https' && call.headers['user-agent'] !== 'BlueflareImagePrewarm/1.0'));
});

cycleTest('case 8b: a warm cache costs no request on the next cycle', async () => {
  const { stack, fake, worker, kit } = parts;
  const logMark = worker.logs().length;
  const cycle = await waitForCycle(kit, worker, stack.redisUrl, firstCycle.endedMs + 1);
  const stats = prewarmStats(worker, logMark);
  assert.equal(stats.cached, stats.selected, stats.line);
  assert.equal(stats.warmed + stats.failed, 0, stats.line);
  assert.deepEqual(cycle.failed_phases, []);
  assert.deepEqual(callsDuring(fake, cycle, { prefix: '/img/' }), []);
});

cycleTest('case 8c: with the API stopped the pass logs the failures and the worker keeps cycling', async () => {
  const { stack, worker, kit } = parts;
  assert.deepEqual(await api.stop(), { code: 0, signal: null });
  // The cache is disposable: emptying it makes every target a miss again.
  for (const variant of await readdir(imageCacheDir)) await rm(path.join(imageCacheDir, variant), { recursive: true, force: true });
  const logMark = worker.logs().length;
  const cycle = await waitForCycle(kit, worker, stack.redisUrl, Date.now());
  const stats = prewarmStats(worker, logMark);
  assert.ok(stats.selected > 0 && stats.failed === stats.selected, stats.line);
  assert.equal(stats.warmed, 0);
  assert.match(stats.line, /errors=/);
  assert.deepEqual(cycle.failed_phases, ['image-prewarm']);
  assert.equal(logLines(worker, /\[err\] .*\[worker\] image prewarm selected=/, logMark).length >= 1, true, 'logged as a warning');
  // The next cycle still runs.
  await waitForCycle(kit, worker, stack.redisUrl, cycle.endedMs + 1);
  assert.equal(worker.exit, null);
  assert.deepEqual(await webpFiles(imageCacheDir), [], 'the worker never writes the cache itself');
  assert.deepEqual(await worker.stop(), { code: 0, signal: null });
});
