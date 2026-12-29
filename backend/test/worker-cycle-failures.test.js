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
  nguoncListItem,
  providerHealth,
  revalidationsDuring,
  serveCatalog,
  sourcesOf,
  startCycleStack,
  waitForCycle
} from '../testkit/worker-cycle-helpers.js';

// Worker cycle, cases 4-6 (TEST_WORKER_CYCLE): provider 500 / timeout / malformed JSON / an empty list, a
// provider that never answers, and passes that got nothing done. Retries follow src/http.js (2 retries for timeouts, network errors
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

cycleTest('case 4d: an empty first page is a failure of that provider, named in the heartbeat; the other one still syncs', async () => {
  const { stack, fake, worker, upstream } = parts;
  const { cycle, logMark } = await failingListCycle(upstream.respond.json({ status: 'success', paginate: { current_page: 1, total_page: 1, total_items: 0 }, items: [] }));
  assert.deepEqual(cycle.failed_phases, ['nguonc-head']);
  assert.equal(callsDuring(fake, cycle, { prefix: LIST }).length, 1, 'an answer: not retried');
  const health = await providerHealth(stack.pool, 'nguonc');
  assert.match(health.last_error, /first page of the list is empty/);
  assert.ok(new Date(health.last_failure_at).getTime() >= cycle.startedMs);
  assert.equal(logLines(worker, /\[worker\] nguonc sync failed/, logMark).length, 1);
  assert.ok(new Date((await providerHealth(stack.pool, 'kkphim')).last_success_at).getTime() >= cycle.startedMs);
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

// The titles a page changed were dropped with the error of a later page, and the next cycle saw nothing new to send.
const LANES = [
  { lane: 'head', phase: 'nguonc-head', env: { SYNC_PAGES_PER_RUN: 2 }, pages: (entry, rest) => [[entry, ...rest]] },
  {
    lane: 'backfill', phase: 'backfill',
    env: { BACKFILL_ENABLED: 'true', BACKFILL_PROVIDERS: 'nguonc', BACKFILL_START_PAGE: 2, BACKFILL_PAGES_PER_RUN: 2 },
    pages: (entry, rest) => [rest, [entry]]
  }
];
for (const { lane, phase, env, pages } of LANES) cycleTest('case 4e (' + lane + '): the next page of the NguonC list fails: a title the page before changed is still revalidated, and the ' + lane + ' is still a failed phase', async () => {
  const { stack, fake, kit, upstream, spawn } = parts;
  const [entry, ...rest] = catalog.nguonc;
  const episodes = entry.episodes + 1;
  Object.assign(entry, { episodes, modified: new Date().toISOString() });
  const listed = pages(entry, rest);
  fake.setRoute('GET', LIST, (request, response, ctx) => {
    const page = Number(ctx.query.get('page') || 1);
    if (page > listed.length) return upstream.respond.status(502)(request, response, ctx);
    const items = listed[page - 1].map((item) => nguoncListItem(item, fake.imageBaseUrl));
    return upstream.respond.json({ status: 'success', paginate: { current_page: page, total_page: listed.length + 1 }, items })(request, response, ctx);
  });
  const since = Date.now();
  const worker = await spawn({ env });
  try {
    const cycle = await waitForCycle(kit, worker, stack.redisUrl, since);
    assert.deepEqual(cycle.failed_phases, [phase]);
    assert.equal(callsDuring(fake, cycle, { prefix: LIST }).length, listed.length + ATTEMPTS, 'the pages, then the failing one with its retries');
    assert.equal((await movieBySlug(stack.pool, entry.slug)).episode_current, 'Tập ' + episodes);
    const tags = revalidationsDuring(fake, cycle).flatMap((call) => call.tags);
    assert.ok(tags.includes('movie:' + entry.slug), 'not revalidated: ' + JSON.stringify(tags));
  } finally {
    await worker.stop();
    serveCatalog(fake, catalog);
  }
});

// Merges that all throw, images that all fail and a frontend that refuses every tag: each was a cycle without a fault.
cycleTest('case 6: passes that got nothing done are failed phases, in the heartbeat of that cycle and in the next running one', async () => {
  const { stack, fake, kit, upstream, spawn } = parts;
  // One year apart, so the import keeps two rows and the merge pass has a pair.
  const twin = {
    ...full.kkphim[0], _id: 'wckktwin000000000000000000000000', slug: 'wc-kk-twin', imdb: null, name: full.nguonc[0].name, origin_name: full.nguonc[0].original_name,
    year: full.nguonc[0].year + 1, episodes: full.nguonc[0].episodes, actor: ['Diễn Viên 01 A', 'Diễn Viên 01 B']
  };
  catalog.kkphim.push(twin);
  fake.setRoute('POST', '/revalidate', upstream.respond.status(503));
  await stack.pool.query("CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'delete refused'; END $$");
  await stack.pool.query('CREATE TRIGGER refuse_delete BEFORE DELETE ON movies FOR EACH ROW EXECUTE FUNCTION refuse_delete()');
  const since = Date.now();
  // Two pages of each list, the second one empty: that is the end of the list, not a failure.
  const worker = await spawn({ env: { SYNC_PAGES_PER_RUN: 2, MERGE_DUPLICATES_MODE: 'apply', IMAGE_PREWARM_ENABLED: 'true', IMAGE_PREWARM_MIN_FREE_BYTES: 0, IMAGE_PREWARM_RETRY_BASE_MS: 1 } });
  try {
    const cycle = await waitForCycle(kit, worker, stack.redisUrl, since);
    assert.equal(logLines(worker, /duplicate merge failed wc-ng-01 => wc-kk-twin .*delete refused/).length >= 1, true, worker.tail());
    assert.deepEqual(cycle.failed_phases, ['duplicate-merge', 'invalidate-catalog', 'image-prewarm']);
    const running = await kit.waitFor(async () => {
      const heartbeat = await kit.readHeartbeat(stack.redisUrl);
      return heartbeat.status === 'running' && Date.parse(heartbeat.last_cycle_started_at) > cycle.startedMs ? heartbeat : null;
    }, { timeoutMs: 10000, intervalMs: 5, what: 'the next cycle' });
    assert.ok(running.failed_phases.includes('duplicate-merge'));
  } finally {
    await worker.stop();
    await stack.pool.query('DROP FUNCTION refuse_delete() CASCADE');
  }
});
