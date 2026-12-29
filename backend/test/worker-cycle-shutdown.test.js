import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import {
  closeCycleStack,
  cycleTestsEnabled,
  kkphimListItem,
  loadScenario,
  logLines,
  nguoncDetail,
  startCycleStack,
  waitForCycle
} from '../testkit/worker-cycle-helpers.js';

// Worker cycle, case 7 (TEST_WORKER_CYCLE): SIGTERM, and what the next worker makes of a kill. The deadline is Docker's default stop grace,
// 10 s (infra/compose.yml sets no stop_grace_period for `worker`); after it the container is
// SIGKILLed. A clean stop exits 0 (worker.js calls process.exit(), which also flushes coverage).
// Gated on TEST_DATABASE_URL + TEST_REDIS_URL + TEST_WORKER_CYCLE=1 (scripts/verify.sh --full).
const enabled = cycleTestsEnabled();
const cycleTest = enabled ? test : test.skip;

const STOP_GRACE_MS = 10000;
const full = loadScenario('catalog');
const catalog = { nguonc: full.nguonc.slice(0, 3), kkphim: [] };

let parts;
const extraWorkers = [];

before(async () => {
  if (!enabled) return;
  parts = await startCycleStack('worker-cycle-shutdown', { catalog, env: { SYNC_INTERVAL_MS: 60000 } });
});

after(async () => {
  if (enabled) await closeCycleStack(parts, extraWorkers.map((worker) => () => worker.stop({ graceMs: 30000 })));
});

async function timedStop(worker) {
  const started = Date.now();
  worker.child.kill('SIGTERM');
  const timer = new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS, 'grace exceeded'));
  const exit = await Promise.race([worker.exited, timer]);
  return { exit, ms: Date.now() - started, sentAt: started };
}

cycleTest('case 7a: SIGTERM while the worker sleeps between cycles exits 0 at once', async () => {
  const { stack, worker, kit } = parts;
  await waitForCycle(kit, worker, stack.redisUrl, 0);
  const { exit, ms } = await timedStop(worker);
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.ok(ms < 3000, 'exited after ' + ms + ' ms');
  assert.equal(logLines(worker, /received SIGTERM, stopping after current operation/).length, 1);
});

cycleTest('case 7b: SIGTERM while a detail request is in flight finishes the operation and exits 0 within the grace', async () => {
  const { fake, upstream, spawn } = parts;
  const slow = [{ ...full.nguonc[5], slug: 'wc-term-a' }, { ...full.nguonc[6], slug: 'wc-term-b' }];
  for (const entry of slow) {
    fake.setRoute('GET', '/nguonc/api/film/' + entry.slug, upstream.respond.delay(1500, upstream.respond.json(nguoncDetail(entry, fake.imageBaseUrl))));
  }
  catalog.nguonc.push(...slow);
  const since = Date.now();
  const worker = await spawn({ env: { SYNC_INTERVAL_MS: 60000, REQUEST_TIMEOUT_MS: 5000 } });
  extraWorkers.push(worker);
  await parts.kit.waitFor(() => fake.calls({ prefix: '/nguonc/api/film/wc-term-' }).some((call) => call.at >= since),
    { timeoutMs: 20000, intervalMs: 20, what: 'a slow detail request in flight' });

  const { exit, ms, sentAt } = await timedStop(worker);
  assert.deepEqual(exit, { code: 0, signal: null }, 'clean exit within ' + STOP_GRACE_MS + ' ms; log:\n' + worker.tail(20));
  assert.ok(ms >= 500, 'waited for the in-flight request (' + ms + ' ms)');
  // KKPhim is skipped once stopping is set.
  assert.deepEqual(fake.calls({ prefix: '/kkphim/' }).filter((call) => call.at >= sentAt), []);
  assert.equal(logLines(worker, /fatal worker failure/).length, 0);
});

// The heartbeat left at `running` is all that the next process, and the deploy watching it, get to know.
cycleTest('case 7e: a kill inside a cycle is one failed cycle for the next worker; a SIGTERM there is none', async () => {
  const { fake, upstream, spawn, kit, stack } = parts;
  const slow = { ...full.nguonc[7], slug: 'wc-cut' };
  fake.setRoute('GET', '/nguonc/api/film/' + slow.slug, upstream.respond.delay(1500, upstream.respond.json(nguoncDetail(slow, fake.imageBaseUrl))));
  catalog.nguonc.push(slow);
  const inCycle = async () => {
    const since = Date.now();
    // The slow title never gets stored before the process ends, so every worker asks for it again.
    const worker = await spawn({ env: { SYNC_INTERVAL_MS: 60000, REQUEST_TIMEOUT_MS: 5000 } });
    extraWorkers.push(worker);
    await kit.waitFor(() => fake.calls({ prefix: '/nguonc/api/film/' + slow.slug }).some((call) => call.at >= since),
      { timeoutMs: 20000, intervalMs: 20, what: 'the slow detail request in flight' });
    return { worker, heartbeat: await kit.readHeartbeat(stack.redisUrl) };
  };
  const cut = /\[worker\] WARN the process before this one died inside a cycle or before its first, failure_streak=1/;

  const first = await inCycle();
  assert.deepEqual([first.heartbeat.status, first.heartbeat.failure_streak, first.heartbeat.failed_phases], ['running', 0, []]);
  first.worker.child.kill('SIGKILL');
  await first.worker.exited;

  const second = await inCycle();
  assert.equal(second.heartbeat.failure_streak, 1);
  assert.equal(logLines(second.worker, cut).length, 1);
  const alerts = await kit.waitFor(() => kit.readJson(stack.redisUrl, 'worker:alerts'), { timeoutMs: 5000, intervalMs: 20, what: 'the alert state' });
  assert.equal(alerts.cycle.count, 1, 'told to the alerts, which speak at the third');
  second.worker.child.kill('SIGTERM');
  const stopped = await kit.waitFor(async () => {
    const heartbeat = await kit.readHeartbeat(stack.redisUrl);
    return heartbeat.stopped_at ? heartbeat : null;
  }, { timeoutMs: 1000, intervalMs: 10, what: 'the mark of the stop, before the operation in flight is over' });
  assert.deepEqual([stopped.status, stopped.failure_streak, stopped.updated_at], ['running', 1, second.heartbeat.updated_at]);
  assert.equal(second.worker.exit, null, 'still finishing its request');
  second.worker.child.kill('SIGKILL'); // as Docker does after the grace
  await second.worker.exited;

  const third = await inCycle();
  assert.equal(third.heartbeat.failure_streak, 1, 'the stop is not counted, the kill before it is not forgotten');
  assert.deepEqual(logLines(third.worker, cut), []);
  assert.deepEqual((await timedStop(third.worker)).exit, { code: 0, signal: null });
  assert.equal((await kit.readHeartbeat(stack.redisUrl)).failure_streak, 1, 'nor by a cycle that skipped the rest of its work');

  catalog.nguonc.pop();
  const since = Date.now();
  const good = await spawn({ env: { SYNC_INTERVAL_MS: 60000 } });
  extraWorkers.push(good);
  assert.equal((await waitForCycle(kit, good, stack.redisUrl, since)).failure_streak, 0);
  assert.deepEqual((await timedStop(good)).exit, { code: 0, signal: null });
});

// Regression: syncPage ignored SIGTERM until the whole page was done.
cycleTest('case 7c: SIGTERM during a paced KKPhim page exits within the 10 s grace', async () => {
  const { fake, spawn, kit } = parts;
  catalog.nguonc = [];
  catalog.kkphim = [];
  for (let index = 1; index <= 20; index += 1) {
    const id = String(index).padStart(2, '0');
    catalog.kkphim.push({
      ...full.kkphim[0],
      _id: 'wcterm' + id + '000000000000000000000000',
      slug: 'wc-term-kk-' + id,
      name: 'Phim Dừng ' + id,
      origin_name: 'Shutdown Work ' + id,
      imdb: null
    });
  }
  const since = Date.now();
  const worker = await spawn({ env: { SYNC_INTERVAL_MS: 60000, KKPHIM_REQUEST_MIN_INTERVAL_MS: 1000 } });
  extraWorkers.push(worker);
  await kit.waitFor(() => fake.calls({ prefix: '/kkphim/phim/wc-term-kk-' }).filter((call) => call.at >= since).length >= 2,
    { timeoutMs: 20000, intervalMs: 20, what: 'the KKPhim page under way' });

  const { exit, ms } = await timedStop(worker);
  assert.deepEqual(exit, { code: 0, signal: null }, 'exited within ' + STOP_GRACE_MS + ' ms (took ' + ms + ' ms)');
});

// Regression for the SIGTERM fix: a backfill page cut short must keep its checkpoint, or its
// unprocessed items would be skipped until the backfill wraps around the whole catalogue.
cycleTest('case 7d: a backfill page cut short by SIGTERM keeps its checkpoint', async () => {
  const { fake, spawn, kit, stack } = parts;
  catalog.nguonc = [];
  catalog.kkphim = [];
  const backfillItems = [];
  for (let index = 1; index <= 20; index += 1) {
    const id = String(index).padStart(2, '0');
    const entry = {
      ...full.kkphim[0],
      _id: 'wcbfil' + id + '000000000000000000000000',
      slug: 'wc-bf-kk-' + id,
      name: 'Phim Backfill ' + id,
      origin_name: 'Backfill Work ' + id,
      imdb: null,
      listed: false
    };
    catalog.kkphim.push(entry);
    backfillItems.push(entry);
  }
  // Page 1 (head) is empty; page 2 — the first backfill page — lists the 20 works.
  fake.setRoute('GET', '/kkphim/danh-sach/phim-moi-cap-nhat-v3', (request, response, ctx) => {
    const page = Number(ctx.query.get('page') || 1);
    const items = page === 2 ? backfillItems.map((entry) => kkphimListItem(entry, fake.imageBaseUrl)) : [];
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      status: true,
      items,
      pagination: { totalItems: 60, totalItemsPerPage: 24, currentPage: page, totalPages: 3 }
    }));
  });
  const since = Date.now();
  const worker = await spawn({
    env: {
      SYNC_INTERVAL_MS: 60000,
      SYNC_PROVIDERS: 'kkphim',
      BACKFILL_ENABLED: 'true',
      BACKFILL_PROVIDERS: 'kkphim',
      BACKFILL_START_PAGE: 2,
      BACKFILL_PAGES_PER_RUN: 1,
      BACKFILL_INTERVAL_MS: 1000,
      BACKFILL_COOLDOWN_MS: 0,
      KKPHIM_REQUEST_MIN_INTERVAL_MS: 1000
    },
    waitForHeartbeat: false
  });
  extraWorkers.push(worker);
  await kit.waitFor(() => fake.calls({ prefix: '/kkphim/phim/wc-bf-kk-' }).filter((call) => call.at >= since).length >= 2,
    { timeoutMs: 30000, intervalMs: 20, what: 'the KKPhim backfill page under way' });

  const { exit, ms } = await timedStop(worker);
  assert.deepEqual(exit, { code: 0, signal: null }, 'exited within ' + STOP_GRACE_MS + ' ms (took ' + ms + ' ms)');
  const client = new pg.Client({ connectionString: stack.databaseUrl });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT next_page, completed_at FROM crawl_checkpoints WHERE provider='kkphim' AND lane='backfill'");
    assert.equal(rows.length, 1, 'backfill checkpoint row exists');
    assert.equal(rows[0].next_page, 2, 'page 2 was not finished, so it is read again next run');
    assert.equal(rows[0].completed_at, null);
  } finally {
    await client.end();
  }
});
