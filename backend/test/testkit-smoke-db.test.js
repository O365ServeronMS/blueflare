import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

// End-to-end proof of backend/testkit: throwaway database from the template, synthetic seed, the
// real API process, an image fetched through the HTTPS fake upstream. Gated like the other
// integration files: TEST_DATABASE_URL (database name must contain "test") and TEST_REDIS_URL.
const TEST_DB = process.env.TEST_DATABASE_URL || '';
const TEST_REDIS = process.env.TEST_REDIS_URL || '';
const enabled = Boolean(TEST_DB && TEST_REDIS && /test/i.test(new URL(TEST_DB).pathname));
const dbTest = enabled ? test : test.skip;

let stack;
let fake;
let api;
let kit;

before(async () => {
  if (!enabled) return;
  const [stackKit, upstream, seed] = await Promise.all([
    import('../testkit/stack.js'),
    import('../testkit/fakeUpstream.js'),
    import('../testkit/seed.js')
  ]);
  kit = { ...stackKit, ...seed };
  stack = await stackKit.openTestStack('testkit-smoke');
  fake = await upstream.startFakeUpstream();
  await seed.seedCatalog(stack.pool, { imageBaseUrl: fake.imageBaseUrl });
  api = await stackKit.spawnApi({ databaseUrl: stack.databaseUrl, redisUrl: stack.redisUrl, fake });
});

after(async () => {
  // Each step runs even when an earlier one failed, so no process or database is left behind.
  const errors = [];
  for (const step of [() => api?.stop(), () => fake?.close(), () => stack?.close()]) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors[0];
});

dbTest('/healthz is 503 without a worker heartbeat and 200 with a fresh one', async () => {
  const missing = await fetch(api.url + '/healthz');
  assert.equal(missing.status, 503);
  assert.equal((await missing.json()).worker.reason, 'missing');

  await kit.writeHeartbeat(stack.redisUrl, { status: 'ok' });
  const healthy = await fetch(api.url + '/healthz');
  const body = await healthy.json();
  assert.equal(healthy.status, 200, JSON.stringify(body));
  assert.equal(body.status, 'ok');
  assert.equal(healthy.headers.get('cache-control'), 'no-store');
});

dbTest('/api/list?type=phim-le serves the seed in its default order', async () => {
  const response = await fetch(api.url + '/api/list?type=phim-le');
  assert.equal(response.status, 200);
  const body = await response.json();
  const slugs = body.data.items.map((item) => item.slug);
  assert.deepEqual(slugs, kit.SEED.firstPage('phim-le'));
  assert.deepEqual(slugs.slice(0, 3), ['seed-le-001', 'seed-le-002', 'seed-le-003']);
  assert.deepEqual(body.data.params.pagination, {
    totalItems: kit.SEED.count('phim-le'),
    totalItemsPerPage: kit.SEED.pageSize,
    currentPage: 1,
    totalPages: kit.SEED.totalPages('phim-le')
  });
  assert.ok(kit.SEED.totalPages('phim-le') >= 10, 'enough pages for the pagination window');
  // Card image URLs are path-only and keyed by image_assets.id.
  const first = body.data.items[0];
  assert.equal(first.thumb_url, api.url + '/i/m/' + kit.SEED.assetId('thumb-02.jpg') + '.webp');
});

dbTest('/i/m/<uuid>.webp is built from the HTTPS fake upstream and served as webp', async () => {
  const assetId = kit.SEED.assetId('thumb-02.jpg');
  fake.reset();
  const response = await fetch(api.url + '/i/m/' + assetId + '.webp');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/webp');
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.subarray(0, 4).toString('latin1'), 'RIFF');
  assert.equal(bytes.subarray(8, 12).toString('latin1'), 'WEBP');

  const imageCalls = fake.calls({ prefix: '/img/' });
  assert.equal(imageCalls.length, 1);
  assert.equal(imageCalls[0].listener, 'https');
  assert.equal(imageCalls[0].path, '/img/thumb-02.jpg');
  assert.equal(imageCalls[0].headers.host, 'localhost:' + fake.httpsPort);

  // A second request is a disk hit: no new upstream call.
  const again = await fetch(api.url + '/i/m/' + assetId + '.webp');
  assert.equal(again.status, 200);
  await again.arrayBuffer();
  assert.equal(fake.calls({ prefix: '/img/' }).length, 1);
});

dbTest('the API made no call the fake upstream does not expect', async () => {
  assert.deepEqual(fake.unexpectedCalls(), []);
  // TMDB/MDBList are off: the API (a request path) must never reach them.
  assert.deepEqual(fake.calls({ prefix: '/tmdb' }), []);
  assert.deepEqual(fake.calls({ prefix: '/mdblist' }), []);
  assert.deepEqual(fake.calls({ listener: 'http' }), []);
});

dbTest('SIGTERM stops the API cleanly', async () => {
  const exit = await api.stop();
  assert.deepEqual(exit, { code: 0, signal: null });
});
