import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import {
  closeCycleStack,
  cycleTestsEnabled,
  headStats,
  loadScenario,
  logLines,
  movieBySlug,
  serveCatalog,
  startCycleStack,
  waitForCycle
} from '../testkit/worker-cycle-helpers.js';

// Worker cycle, case 10 (TEST_WORKER_CYCLE): WORKER_ORCHESTRATOR=n8n. A plain fetch client stands in
// for n8n and drives the real worker phase by phase: one cycle must leave what an internal cycle on
// the same scenario leaves (database, Valkey keys, upstream calls, log lines); then a client that
// goes silent, the fallback, and SIGTERM.
// Gated on TEST_DATABASE_URL + TEST_REDIS_URL + TEST_WORKER_CYCLE=1 (scripts/verify.sh --full).
const enabled = cycleTestsEnabled();
const cycleTest = enabled ? test : test.skip;

const TOKEN = 'cycle-test-control-token-0123456789abcdef';
const NEVER = 3600000;
// Every pass switched on (TMDB and MDBList answer 404 in the fake), one request at a time so the
// order of calls and log lines is comparable.
const ALL_PASSES = {
  SYNC_INTERVAL_MS: NEVER, SYNC_CONCURRENCY: 1,
  BACKFILL_ENABLED: 'true', STALE_SOURCE_MODE: 'apply', MERGE_DUPLICATES_MODE: 'apply',
  IMAGE_HEAL_ENABLED: 'true', IMAGE_HOST_CHECK_ENABLED: 'true',
  PROVIDER_TMDB_MODE: 'apply', TMDB_IDENTITY_MODE: 'apply', TMDB_SEASON_INFER_MODE: 'apply',
  TMDB_ENABLED: 'true', TMDB_API_KEY: 'test-only-key', TMDB_MATCH_ENABLED: 'true', TMDB_MATCH_CONCURRENCY: 1,
  TMDB_IMAGE_SYNC_CONCURRENCY: 1, TMDB_IMAGE_FALLBACK_CONCURRENCY: 1, TMDB_LOOKUP_CONCURRENCY: 1,
  TMDB_RECOMMENDATIONS_CONCURRENCY: 1, TMDB_CREDITS_CONCURRENCY: 1, TMDB_REVIEWS_CONCURRENCY: 1,
  MDBLIST_ENABLED: 'true', MDBLIST_API_KEYS: 'test-only-key', MDBLIST_CONCURRENCY: 1, MDBLIST_BACKFILL_ENABLED: 'true',
  IMAGE_PREWARM_ENABLED: 'true', IMAGE_PREWARM_CONCURRENCY: 1, IMAGE_PREWARM_RETRIES: 0, IMAGE_PREWARM_MIN_FREE_BYTES: 0
};

const open = [];
after(async () => {
  for (const parts of open) await closeCycleStack(parts);
});

async function start(label, { env = {}, catalog = loadScenario('catalog') } = {}) {
  const { freePort } = await import('../testkit/stack.js');
  const port = await freePort();
  const parts = await startCycleStack(label, {
    catalog,
    env: { WORKER_ORCHESTRATOR: 'n8n', WORKER_CONTROL_TOKEN: TOKEN, WORKER_CONTROL_PORT: port, SYNC_INTERVAL_MS: NEVER, ...env }
  });
  open.push(parts);
  const call = async (method, path, body) => {
    const response = await fetch('http://127.0.0.1:' + port + '/internal/worker' + path, {
      method,
      headers: { authorization: 'Bearer ' + TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
  await parts.kit.waitFor(() => logLines(parts.worker, /n8n mode: control server on 127\.0\.0\.1:/).length, { what: 'the control server' });
  return { ...parts, call, catalog };
}

async function begin(ctx, executionId) {
  const { status, body } = await ctx.call('POST', '/cycle', { executionId });
  assert.equal(status, 201, JSON.stringify(body));
  return body;
}

/** Run phases of an open cycle up to and including `last` (default: all, then end). */
async function drive(ctx, { cycleId, phases }, last = null) {
  const results = {};
  for (const name of phases) {
    const { status, body } = await ctx.call('POST', '/cycle/' + cycleId + '/phase/' + name);
    assert.equal(status, 200, name + ' ' + JSON.stringify(body) + '\n' + ctx.worker.tail(20));
    results[name] = body;
    if (name === last) return results;
  }
  const { status, body } = await ctx.call('POST', '/cycle/' + cycleId + '/end');
  assert.equal(status, 200, JSON.stringify(body));
  results.end = body;
  return results;
}

const mask = (text) => text
  .replace(/https:\/\/localhost:\d+/g, 'https://localhost')
  .replace(/\b(durationMs|planMs|ms|gen|snapshot_ms|rebuild_ms|bytes)=\d+/g, '$1=N');

/** Everything a cycle leaves behind, without ids, times and ports. */
async function trace({ stack, fake, worker, kit }) {
  const rows = async (sql) => (await stack.pool.query(sql)).rows.map((row) => mask(JSON.stringify(row)));
  const redis = await kit.redisClient(stack.redisUrl);
  let keys;
  try {
    keys = (await redis.keys('response:*')).sort();
  } finally {
    await redis.quit();
  }
  const calls = fake.calls().map((call) => mask([call.method, call.path, JSON.stringify(call.query), call.path === '/revalidate' ? call.body : ''].join(' ')));
  // stdout and stderr are two pipes: each keeps its own order. Some batches walk rows by their random
  // uuid, so per-item calls and warnings are compared as sets; summaries and revalidations in order.
  const logs = (stream) => worker.logs().filter((line) => line.startsWith(stream + ' [') && !line.includes('n8n mode:')).map(mask);
  return {
    movies: await rows('SELECT canonical_slug, title, original_title, year, media_type, catalog_state, primary_provider, imdb_id, tmdb_id, ' +
      'tmdb_match_status, thumb_source_url, poster_source_url FROM movies ORDER BY canonical_slug'),
    sources: await rows('SELECT s.provider, s.provider_slug, s.provider_movie_id, s.availability, m.canonical_slug FROM movie_provider_sources s ' +
      'JOIN movies m ON m.id=s.movie_id ORDER BY s.provider, s.provider_slug'),
    checkpoints: await rows('SELECT provider, lane, next_page, completed_at IS NOT NULL AS done FROM crawl_checkpoints ORDER BY provider, lane'),
    keys,
    revalidations: calls.filter((call) => call.startsWith('POST /revalidate')),
    calls: calls.sort(),
    out: logs('[out]'),
    err: logs('[err]').sort()
  };
}

cycleTest('case 10a: a cycle driven phase by phase leaves exactly what an internal cycle leaves', async () => {
  const spawnedAt = Date.now();
  const internal = await startCycleStack('worker-cycle-n8n-internal', { catalog: loadScenario('catalog'), env: ALL_PASSES });
  open.push(internal);
  const own = await waitForCycle(internal.kit, internal.worker, internal.stack.redisUrl, spawnedAt - 1000);
  assert.ok(!('driver' in own) && !('last_n8n_cycle_at' in own), 'internal mode keeps the heartbeat it had');
  const expected = await trace(internal);
  assert.deepEqual(await internal.worker.stop(), { code: 0, signal: null });

  const ctx = await start('worker-cycle-n8n-driven', { env: ALL_PASSES });
  assert.deepEqual(ctx.fake.calls(), [], 'nothing runs before n8n begins');
  const opened = await begin(ctx, 'parity');
  const results = await drive(ctx, opened);
  const heartbeat = await waitForCycle(ctx.kit, ctx.worker, ctx.stack.redisUrl, 0);
  assert.equal(heartbeat.driver, 'n8n');
  assert.ok(heartbeat.last_n8n_cycle_at);
  const actual = await trace(ctx);

  assert.ok(expected.movies.length > 0 && expected.revalidations.length > 0);
  assert.ok(expected.calls.some((call) => call.includes('/tmdb/')) && expected.calls.some((call) => call.includes('/mdblist/')), 'the TMDB and MDBList passes ran');
  for (const part of Object.keys(expected)) assert.deepEqual(actual[part], expected[part], part);

  const registry = (await ctx.call('GET', '/phases')).body.phases;
  assert.deepEqual(registry.map((phase) => phase.name), opened.phases);
  // scripts/n8n-workflow.test.mjs checks the file against a phase list it builds itself; this is the real one.
  const workflow = JSON.parse(readFileSync(new URL('../../infra/n8n/workflows/blueflare-sync-cycle.json', import.meta.url), 'utf8'));
  const called = workflow.nodes.map((node) => node.parameters.url?.match(/\/phase\/([a-z0-9-]+)$/)?.[1]).filter(Boolean);
  assert.deepEqual(called, opened.phases);
  const skipped = Object.entries(results).filter(([, result]) => result.skipped).map(([name]) => name);
  assert.deepEqual(skipped, ['invalidate-enrichment'], 'every pass ran');
  const head = results['nguonc-head'];
  assert.equal(head.stats.imported, ctx.catalog.nguonc.length);
  assert.equal(head.slugCount, ctx.catalog.nguonc.length);
  assert.ok(head.sampleSlugs.length > 0 && head.sampleSlugs.length <= 20);
  assert.equal(results.end.outcome, 'ok');
  // Every TMDB and MDBList address answers 404 in the fake: no hero list, not one title search or rating
  // works, and there is no API to build an image. The passes catch that; each must be reported.
  assert.deepEqual(results.end.failedPhases.map((phase) => phase.name), ['hero-trending', 'mdblist-ratings', 'tmdb-lookups', 'mdblist-backfill', 'image-prewarm']);
  assert.deepEqual(heartbeat.failed_phases, results.end.failedPhases.map((phase) => phase.name));
  assert.deepEqual(own.failed_phases, heartbeat.failed_phases, 'the same in internal mode');
  assert.equal(results.end.failedPhases[1].error, 'MDBList returned HTTP 404');
  assert.match(results.end.failedPhases[2].error, /^all \d+ items failed$/);
  assert.deepEqual(await ctx.worker.stop(), { code: 0, signal: null });
});

cycleTest('case 10a2: a provider SYNC_PROVIDERS leaves out keeps its phase, which is skipped without a call', async () => {
  const ctx = await start('worker-cycle-n8n-paused', { env: { SYNC_PROVIDERS: 'kkphim' } });
  const opened = await begin(ctx, 'paused');
  assert.equal(opened.phases[1], 'nguonc-head');
  const results = await drive(ctx, opened);
  assert.equal(results['nguonc-head'].skipped, 'disabled');
  assert.equal(results['kkphim-head'].stats.imported, ctx.catalog.kkphim.length);
  assert.equal(results.end.outcome, 'ok');
  assert.deepEqual(ctx.fake.calls({ prefix: '/nguonc/' }), []);
  assert.deepEqual(logLines(ctx.worker, /nguonc/), []);
  assert.deepEqual(await ctx.worker.stop(), { code: 0, signal: null });
});

cycleTest('case 10b: n8n goes silent mid-cycle: the changes are invalidated, the snapshot built, the next cycle runs', async () => {
  const ctx = await start('worker-cycle-n8n-idle', { env: { WORKER_N8N_PHASE_IDLE_MS: 1500 } });
  await drive(ctx, await begin(ctx, 'full'));
  const changed = ctx.catalog.nguonc[0];
  Object.assign(changed, { modified: '2026-09-01T10:00:00.000000Z', name: changed.name + ' (mới)' });
  const logMark = ctx.worker.logs().length;
  const callMark = ctx.fake.calls().length;

  const opened = await begin(ctx, 'silent');
  await drive(ctx, opened, 'kkphim-head');
  const degraded = await ctx.kit.waitFor(async () => {
    const heartbeat = await ctx.kit.readHeartbeat(ctx.stack.redisUrl);
    return heartbeat?.status === 'degraded' && heartbeat;
  }, { timeoutMs: 15000, what: 'the idle abort' });
  assert.equal(degraded.failure_streak, 1);
  assert.equal(degraded.driver, 'n8n');
  const tags = ctx.fake.calls().slice(callMark).filter((call) => call.path === '/revalidate').flatMap((call) => JSON.parse(call.body).tags);
  assert.deepEqual(tags.filter((tag) => tag.startsWith('movie:')), ['movie:' + changed.slug]);
  assert.equal(logLines(ctx.worker, /n8n cycle aborted kind=n8n-idle phase=backfill flushed=1/, logMark).length, 1, ctx.worker.tail(20));
  assert.equal(logLines(ctx.worker, /\[worker\] list snapshot gen=/, logMark).length, 2, 'one for the flush, one for the end of the cycle');
  const late = await ctx.call('POST', '/cycle/' + opened.cycleId + '/phase/backfill');
  assert.deepEqual([late.status, late.body.kind], [503, 'n8n-idle']);

  await drive(ctx, await begin(ctx, 'next'));
  assert.deepEqual(headStats(ctx.worker, 'nguonc', logMark), { imported: 0, skipped: ctx.catalog.nguonc.length, failed: 0 });
  assert.equal(ctx.worker.exit, null);
  await ctx.worker.stop();
});

cycleTest('case 10c: without n8n the worker runs its own cycles, and hands back at the first begin', async () => {
  const ctx = await start('worker-cycle-n8n-fallback', { env: { SYNC_INTERVAL_MS: 1000 } });
  const first = await waitForCycle(ctx.kit, ctx.worker, ctx.stack.redisUrl, 0);
  assert.equal(first.driver, 'internal');
  const second = await waitForCycle(ctx.kit, ctx.worker, ctx.stack.redisUrl, first.endedMs + 1);
  assert.equal(second.driver, 'internal');
  assert.equal(logLines(ctx.worker, /\[worker\] WARN no completed n8n cycle for \d+ min; running internal cycles/).length, 1);
  assert.ok(await movieBySlug(ctx.stack.pool, ctx.catalog.nguonc[0].slug), 'the fallback cycle imported the catalog');

  // A begin that meets an open fallback cycle gets 409; the next one takes over.
  const opened = await ctx.kit.waitFor(async () => {
    const { status, body } = await ctx.call('POST', '/cycle', { executionId: 'back' });
    assert.ok(status === 201 || body.error === 'busy', JSON.stringify(body));
    return status === 201 && body;
  }, { what: 'n8n to take over' });
  const mark = ctx.worker.logs().length;
  await drive(ctx, opened);
  assert.equal(logLines(ctx.worker, /\[worker\] n8n resumed/).length, 1);
  assert.equal(logLines(ctx.worker, /\[worker\] nguonc head imported=/, mark).length, 1, 'only the n8n cycle ran');
  assert.deepEqual(await ctx.worker.stop(), { code: 0, signal: null });
});

cycleTest('case 10d: SIGTERM mid-cycle invalidates what was collected and exits 0 within the grace', async () => {
  const ctx = await start('worker-cycle-n8n-sigterm');
  await drive(ctx, await begin(ctx, 'half'), 'nguonc-head');
  assert.deepEqual(ctx.fake.revalidations(), []);
  assert.deepEqual(await ctx.worker.stop({ graceMs: 10000 }), { code: 0, signal: null });
  const tags = ctx.fake.revalidations().flatMap((post) => post.body.tags);
  for (const { slug } of ctx.catalog.nguonc) assert.ok(tags.includes('movie:' + slug), slug);
  assert.deepEqual(ctx.fake.calls({ prefix: '/kkphim/' }), [], 'no further phase ran');
  assert.equal(logLines(ctx.worker, /n8n cycle aborted kind=stopping phase=kkphim-head/).length, 1);
  assert.deepEqual(logLines(ctx.worker, /fatal worker failure/), []);
});

cycleTest('case 10f: a phase that keeps failing is named by every end, alerted once, and once more when it is over', async () => {
  const ctx = await start('worker-cycle-n8n-failing', { env: { REQUEST_TIMEOUT_MS: 1000 } });
  ctx.fake.setRoute('GET', '/nguonc/api/films/phim-moi-cap-nhat', ctx.upstream.respond.status(404));
  for (const id of ['one', 'two', 'three', 'four']) {
    const results = await drive(ctx, await begin(ctx, id));
    assert.match(results['nguonc-head'].failure, /HTTP 404/);
    assert.equal(results['kkphim-head'].failure, undefined);
    assert.equal(results.end.outcome, 'ok');
    assert.deepEqual(results.end.failedPhases, [{ name: 'nguonc-head', error: results['nguonc-head'].failure }]);
  }
  await ctx.kit.waitFor(() => logLines(ctx.worker, /ALERT/).length, { what: 'the alert' });
  assert.equal(logLines(ctx.worker, /\[worker\] ALERT ⚠️ Bước nguonc-head lỗi 3 chu kỳ liền, từ .*HTTP 404/).length, 1);
  serveCatalog(ctx.fake, ctx.catalog);
  assert.deepEqual((await drive(ctx, await begin(ctx, 'five'))).end.failedPhases, []);
  await ctx.kit.waitFor(() => logLines(ctx.worker, /ALERT ✅ Bước nguonc-head/).length, { what: 'the all-clear' });
  assert.equal(logLines(ctx.worker, /ALERT/).length, 2);
  assert.deepEqual(await ctx.worker.stop(), { code: 0, signal: null });
});

cycleTest('case 10g: a new review summary refreshes only its detail page; home and the lists keep their cache', async () => {
  const ctx = await start('worker-cycle-n8n-summary');
  await drive(ctx, await begin(ctx, 'import'));
  assert.deepEqual(await ctx.worker.stop(), { code: 0, signal: null });
  const { slug } = ctx.catalog.nguonc[0];
  const { id } = await movieBySlug(ctx.stack.pool, slug);
  await ctx.stack.pool.query("UPDATE movies SET tmdb_id=971000001, tmdb_media_type=media_type, reviews_checked_at=now() WHERE id=$1", [id]);
  await ctx.stack.pool.query(
    "INSERT INTO movie_reviews (movie_id, tmdb_review_id, author, rating, content, score, content_hash) VALUES ($1,'r1','a',8,$2,50,'h')",
    [id, 'A synthetic opinion about pace, acting and mood. '.repeat(8)]
  );
  const answer = { results: [{ id: 1, why: 'Kể chắc tay, diễn xuất có duyên.', yes: ['thích hài đen'], no: ['cần nhịp nhanh'] }] };
  ctx.fake.setRoute('POST', '/ai/chat/completions', ctx.upstream.respond.json({ choices: [{ message: { content: JSON.stringify(answer) } }] }));

  const redis = await ctx.kit.redisClient(ctx.stack.redisUrl);
  // The fake's address is only known once it runs, so the model is switched on in a second worker.
  const worker = await ctx.spawn({ env: { NINEROUTER_BASE_URL: ctx.fake.httpUrl + '/ai', NINEROUTER_API_KEY: 'test-only-key' }, waitForHeartbeat: false });
  try {
    await ctx.kit.waitFor(() => logLines(worker, /n8n mode: control server on/).length, { what: 'the control server' });
    await redis.set('response:v1:movie:' + slug, 'cached before the summary');
    const home = await redis.get('response:v1:home');
    assert.ok(home, 'the import cycle built the home payload');
    const mark = ctx.fake.revalidations().length;
    const logMark = worker.logs().length;

    const results = await drive({ ...ctx, worker }, await begin(ctx, 'summary'));
    assert.equal(results['review-summaries'].stats.ok, 1, worker.tail(20));
    assert.deepEqual(results['invalidate-enrichment'].stats, { invalidated: 0, detailOnly: 1 });
    assert.deepEqual(ctx.fake.revalidations().slice(mark).map((post) => post.body.tags), [['movie:' + slug]]);
    assert.equal(await redis.get('response:v1:movie:' + slug), null);
    assert.equal(await redis.get('response:v1:home'), home, 'home was not rebuilt');
    assert.equal(logLines(worker, /\[worker\] invalidate detail slugs=1/, logMark).length, 1);
    assert.equal(logLines(worker, /\[worker\] list snapshot gen=/, logMark).length, 1, 'only the one at the end of the cycle');
    assert.deepEqual(await worker.stop(), { code: 0, signal: null });
  } finally {
    await redis.quit();
    await worker.stop();
  }
});

cycleTest('case 10e: a bad orchestrator setting stops the worker at startup without printing the token', async () => {
  const [parts] = open;
  for (const [env, message] of [
    [{ WORKER_ORCHESTRATOR: 'cron' }, /WORKER_ORCHESTRATOR must be internal or n8n/],
    [{ WORKER_ORCHESTRATOR: 'n8n', WORKER_CONTROL_TOKEN: 'too-short' }, /WORKER_CONTROL_TOKEN must contain at least 32/]
  ]) {
    const worker = await parts.spawn({ env, waitForHeartbeat: false });
    assert.equal((await worker.exited).code, 1);
    assert.match(worker.tail(), message);
    assert.doesNotMatch(worker.tail(), /too-short/);
    await worker.stop();
  }
});
