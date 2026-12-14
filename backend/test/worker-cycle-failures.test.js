import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  callsDuring,
  closeCycleStack,
  cycleTestsEnabled,
  headStats,
  loadScenario,
  logLines,
  movieBySlug,
  nguoncDetail,
  providerHealth,
  serveCatalog,
  sourcesOf,
  startCycleStack,
  waitForCycle
} from '../testkit/worker-cycle-helpers.js';

// Worker cycle, cases 4-5 (TEST_WORKER_CYCLE): provider 500 / timeout / malformed JSON and a
// provider that never answers. Retries follow src/http.js (2 retries for timeouts, network errors
// and 408/425/429/5xx; nothing else), the failure lands in provider_health and the cycle and the
// worker go on. REQUEST_TIMEOUT_MS=1000 keeps each case to a few seconds.
// Gated on TEST_DATABASE_URL + TEST_REDIS_URL + TEST_WORKER_CYCLE=1 (scripts/verify.sh --full).
const enabled = cycleTestsEnabled();
const cycleTest = enabled ? test : test.skip;

const full = loadScenario('catalog');
const catalog = { nguonc: full.nguonc.slice(0, 3), kkphim: full.kkphim.slice(0, 2) };
const LIST = '/nguonc/api/films/phim-moi-cap-nhat';
// http.js: one try plus two retries.
const ATTEMPTS = 3;

let parts;
let spawnedAt;

before(async () => {
  if (!enabled) return;
  spawnedAt = Date.now();
  parts = await startCycleStack('worker-cycle-failures', { catalog, env: { REQUEST_TIMEOUT_MS: 1000 } });
  await waitForCycle(parts.kit, parts.worker, parts.stack.redisUrl, spawnedAt - 1000);
});

after(async () => {
  if (enabled) await closeCycleStack(parts);
});

async function failingListCycle(handler) {
  const { stack, fake, worker, kit } = parts;
  fake.setRoute('GET', LIST, handler);
  const logMark = worker.logs().length;
  const cycle = await waitForCycle(kit, worker, stack.redisUrl, Date.now());
  serveCatalog(fake, catalog);
  return { cycle, logMark };
}

cycleTest('case 4a: NguonC list HTTP 500 is retried, recorded in provider_health, and KKPhim still syncs in the same cycle', async () => {
  const { stack, fake, worker, upstream } = parts;
  const { cycle, logMark } = await failingListCycle(upstream.respond.status(500));

  assert.equal(callsDuring(fake, cycle, { prefix: LIST }).length, ATTEMPTS);
  const health = await providerHealth(stack.pool, 'nguonc');
  assert.equal(health.last_http_status, 500);
  assert.match(health.last_error, /HTTP 500/);
  assert.ok(health.consecutive_failures >= 1);
  assert.ok(new Date(health.last_failure_at).getTime() >= cycle.startedMs);
  assert.equal(logLines(worker, /\[worker\] nguonc sync failed/, logMark).length >= 1, true);

  assert.equal(callsDuring(fake, cycle, { prefix: '/kkphim/danh-sach/' }).length, 1, 'KKPhim list still fetched');
  const kkphim = await providerHealth(stack.pool, 'kkphim');
  assert.ok(new Date(kkphim.last_success_at).getTime() >= cycle.startedMs);
  assert.equal(worker.exit, null);
});

cycleTest('case 4b: malformed JSON on the NguonC list is retried like a network error and recorded', async () => {
  const { stack, fake, worker, upstream } = parts;
  const { cycle } = await failingListCycle(upstream.respond.malformed());

  assert.equal(callsDuring(fake, cycle, { prefix: LIST }).length, ATTEMPTS, 'a parse error has no status, so it is retried');
  const health = await providerHealth(stack.pool, 'nguonc');
  assert.equal(health.last_http_status, null);
  assert.match(health.last_error, /JSON/i);
  assert.ok(new Date(health.last_failure_at).getTime() >= cycle.startedMs);
  assert.equal(worker.exit, null);
});

cycleTest('case 4c: detail 500 / timeout / 404 are counted per item without aborting the page; KKPhim keeps the summary fallback', async () => {
  const { stack, fake, worker, kit, upstream } = parts;
  // Recovers first: a good cycle resets consecutive_failures.
  await waitForCycle(kit, worker, stack.redisUrl, Date.now());
  assert.equal((await providerHealth(stack.pool, 'nguonc')).consecutive_failures, 0);
  const before = (await providerHealth(stack.pool, 'nguonc')).parse_failures;

  const base = full.nguonc;
  const broken = { ...base[10], slug: 'wc-fail-500', detail: 500 };
  const slow = { ...base[11], slug: 'wc-fail-slow' };
  const gone = { ...base[12], slug: 'wc-fail-404', detail: 404 };
  const kkBroken = { ...full.kkphim[2], slug: 'wc-kk-fail-500', detail: 500 };
  fake.setRoute('GET', '/nguonc/api/film/' + slow.slug, upstream.respond.delay(1500, upstream.respond.json(nguoncDetail(slow, fake.imageBaseUrl))));
  catalog.nguonc.push(broken, slow, gone);
  catalog.kkphim.push(kkBroken);
  const logMark = worker.logs().length;
  const cycle = await waitForCycle(kit, worker, stack.redisUrl, Date.now());

  const calls = (slug) => callsDuring(fake, cycle, { prefix: '/nguonc/api/film/' + slug }).length;
  assert.equal(calls(broken.slug), ATTEMPTS, '500 retried');
  assert.equal(calls(slow.slug), ATTEMPTS, 'timeout (AbortError) retried');
  assert.equal(calls(gone.slug), 1, '404 is not retried');
  assert.equal(callsDuring(fake, cycle, { prefix: '/kkphim/phim/' + kkBroken.slug }).length, ATTEMPTS);
  assert.deepEqual(headStats(worker, 'nguonc', logMark), { imported: 0, skipped: 3, failed: 3 });
  assert.deepEqual(headStats(worker, 'kkphim', logMark), { imported: 1, skipped: 2, failed: 1 });

  // Detail failures are a successful list sync with parse failures, not a provider failure.
  const health = await providerHealth(stack.pool, 'nguonc');
  assert.equal(health.consecutive_failures, 0);
  assert.ok(health.parse_failures >= before + 3);
  assert.match(health.last_error, /provider detail\/parse failures/);

  // NguonC list items carry no id: a summary never creates a movie (syncSkip.allowSummaryFallback).
  for (const entry of [broken, slow, gone]) assert.equal(await movieBySlug(stack.pool, entry.slug), null, entry.slug);
  // KKPhim keeps the plain summary fallback: a streamless row from the list item.
  const [summary] = await sourcesOf(stack.pool, 'kkphim', kkBroken.slug);
  assert.ok(summary, 'KKPhim summary source written');
  assert.deepEqual(summary.streams, []);
  assert.equal(summary.provider_movie_id, kkBroken._id, 'the KKPhim list item carries its id');
  assert.equal(worker.exit, null);

  catalog.nguonc.splice(3);
  catalog.kkphim.splice(2);
  serveCatalog(fake, catalog);
  fake.removeRoute('GET', '/nguonc/api/film/' + slow.slug);
});

cycleTest('case 5: a never-answering provider aborts after the retries, the cycle completes and the next one runs', async () => {
  const { stack, fake, worker, kit, upstream } = parts;
  fake.setRoute('GET', LIST, upstream.respond.hang());
  const first = await waitForCycle(kit, worker, stack.redisUrl, Date.now());
  const second = await waitForCycle(kit, worker, stack.redisUrl, first.endedMs + 1);
  serveCatalog(fake, catalog);

  for (const cycle of [first, second]) {
    assert.equal(callsDuring(fake, cycle, { prefix: LIST }).length, ATTEMPTS);
    // Three 1 s timeouts plus the backoff between them.
    assert.ok(cycle.endedMs - cycle.startedMs >= 3000, 'cycle took ' + (cycle.endedMs - cycle.startedMs) + ' ms');
    assert.equal(callsDuring(fake, cycle, { prefix: '/kkphim/danh-sach/' }).length, 1);
  }
  const health = await providerHealth(stack.pool, 'nguonc');
  assert.ok(health.consecutive_failures >= 2);
  assert.match(health.last_error, /abort/i);
  assert.equal(worker.exit, null);
});

cycleTest('the worker is still healthy afterwards and stops cleanly', async () => {
  const { stack, worker, kit } = parts;
  await waitForCycle(kit, worker, stack.redisUrl, Date.now());
  assert.equal((await providerHealth(stack.pool, 'nguonc')).consecutive_failures, 0);
  assert.deepEqual(logLines(worker, /fatal worker failure|23505/), []);
  assert.deepEqual(await worker.stop(), { code: 0, signal: null });
});
