import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createInvalidator,
  createNamedKeyTest,
  invalidationKeys,
  invalidationTags,
  pageInvalidationKeys,
  slugInvalidationKeys,
  warmCatalogPayloads
} from '../src/invalidation.js';
import { listCacheKey } from '../src/ratingSort.js';
import { revalidateFrontend } from '../src/frontendRevalidation.js';

// src/invalidation.js with every collaborator injected: the order per-movie keys -> snapshot ->
// page keys -> rebuild -> revalidate, and that a failing step never skips the ones after it.

const SETTINGS = { listTypes: ['phim-moi-cap-nhat', 'phim-le', 'phim-bo', 'hoat-hinh', 'tv-shows'], depth: 3 };

function harness({ snapshot = async () => true, discard = async () => {}, warm = async () => [], revalidate = async () => {}, keysResult = 0 } = {}) {
  const calls = [];
  const lines = [];
  const invalidate = createInvalidator({
    requestSnapshotBuild: async (options) => { calls.push(['snapshot', options]); return snapshot(options); },
    discardSnapshot: async () => { calls.push(['discard']); return discard(); },
    invalidateResponseKeys: async (keys) => { calls.push(['keys', keys]); return keysResult; },
    warm: async (depth) => { calls.push(['warm', depth]); return warm(depth); },
    revalidateFrontend: async (tags) => { calls.push(['revalidate', tags]); return revalidate(tags); },
    settings: SETTINGS,
    log: { log: (line) => lines.push(['log', line]), warn: (line) => lines.push(['warn', line]) }
  });
  return { invalidate, calls, lines };
}

test('invalidateForSlugs: movie keys, snapshot, page keys, rebuild, revalidate; minGapMs passed through', async () => {
  const { invalidate, calls, lines } = harness();
  await invalidate(['phim-a', 'phim-b'], { minGapMs: 30000 });
  assert.deepEqual(calls.map(([step]) => step), ['keys', 'snapshot', 'keys', 'warm', 'revalidate']);
  assert.deepEqual(calls[0][1], slugInvalidationKeys(['phim-a', 'phim-b']), 'per-movie keys go before the snapshot wait');
  assert.deepEqual(calls[1][1], { minGapMs: 30000 });
  assert.deepEqual(calls[2][1], pageInvalidationKeys(SETTINGS));
  assert.equal(calls[3][1], 3, 'rebuild depth is INVALIDATE_PAGE_DEPTH');
  assert.deepEqual(calls[4][1], invalidationTags(['phim-a', 'phim-b'], SETTINGS));
  assert.deepEqual(
    [...calls[0][1], ...calls[2][1]].sort(),
    invalidationKeys(['phim-a', 'phim-b'], SETTINGS).sort(),
    'the two drops together cover the same keys as before'
  );
  assert.match(lines.at(-1)[1], /^\[worker\] invalidate slugs=2 snapshot_ms=\d+ rebuild_ms=\d+$/);

  const plain = harness();
  await plain.invalidate(['x']);
  assert.deepEqual(plain.calls[1][1], { minGapMs: 0 }, 'syncCycle default');

  const none = harness();
  await none.invalidate([]);
  assert.deepEqual(none.calls.map(([step]) => step), ['snapshot', 'keys', 'warm', 'revalidate'], 'no per-movie drop for an empty set');
});

test('createNamedKeyTest: exactly the keys an invalidation can drop; whatever it cannot name is not', () => {
  const named = createNamedKeyTest(SETTINGS);
  for (const key of invalidationKeys(['phim-a'], SETTINGS)) assert.equal(named(key), true, key);
  for (const key of ['search:phim-a:1', 'cards:phim-a', 'person:a:all:1', listCacheKey('phim-le', 4, 'new'), 'new-route:x']) assert.equal(named(key), false, key);
});

test('invalidateForSlugs detailOnly: the movie key and tag of each slug, nothing of home, the lists or the snapshot', async () => {
  const { invalidate, calls, lines } = harness();
  await invalidate(['phim-a', 'phim-b'], { detailOnly: true });
  assert.deepEqual(calls, [
    ['keys', ['movie:phim-a', 'movie:phim-b']],
    ['revalidate', ['movie:phim-a', 'movie:phim-b']]
  ]);
  assert.deepEqual(lines, [['log', '[worker] invalidate detail slugs=2']]);
});

test('invalidateForSlugs: a throwing snapshot discards the meta, then still invalidates, rebuilds and revalidates', async () => {
  const { invalidate, calls, lines } = harness({ snapshot: async () => { throw new Error('valkey down'); } });
  await invalidate(['phim-a']);
  assert.deepEqual(calls.map(([step]) => step), ['keys', 'snapshot', 'discard', 'keys', 'warm', 'revalidate']);
  assert.ok(lines.some(([level, line]) => level === 'warn' && /list snapshot before invalidation failed: valkey down/.test(line)));
  assert.ok(lines.some(([level, line]) => level === 'warn' && /not refreshed before invalidation/.test(line)));
});

test('invalidateForSlugs: a build that resolves false discards the meta so pages are not rebuilt from the old order', async () => {
  const { invalidate, calls } = harness({ snapshot: async () => false });
  await invalidate(['phim-a']);
  assert.deepEqual(calls.map(([step]) => step), ['keys', 'snapshot', 'discard', 'keys', 'warm', 'revalidate']);

  const ok = harness({ snapshot: async () => true });
  await ok.invalidate(['phim-a']);
  assert.ok(!ok.calls.some(([step]) => step === 'discard'), 'a good build keeps the meta');

  const failingDiscard = harness({ snapshot: async () => false, discard: async () => { throw new Error('oom'); } });
  await failingDiscard.invalidate(['phim-a']);
  assert.deepEqual(failingDiscard.calls.map(([step]) => step), ['keys', 'snapshot', 'discard', 'keys', 'warm', 'revalidate']);
  assert.ok(failingDiscard.lines.some(([level, line]) => level === 'warn' && /list snapshot discard failed: oom/.test(line)));
});

test('createInvalidator: discardSnapshot is required', () => {
  assert.throws(() => createInvalidator({
    requestSnapshotBuild: async () => true,
    invalidateResponseKeys: async () => 0,
    warm: async () => [],
    revalidateFrontend: async () => {},
    settings: SETTINGS
  }), /discardSnapshot is required/);
});

test('invalidateForSlugs: a failing rebuild still revalidates', async () => {
  const { invalidate, calls, lines } = harness({ warm: async () => { throw new Error('pg down'); } });
  await invalidate(['phim-a']);
  assert.deepEqual(calls.map(([step]) => step), ['keys', 'snapshot', 'keys', 'warm', 'revalidate']);
  assert.ok(lines.some(([level, line]) => level === 'warn' && /invalidation rebuild failed: pg down/.test(line)));
});

test('invalidationKeys/Tags: the same fan-out as before the extraction', () => {
  const settings = { listTypes: ['phim-le', 'phim-bo'], depth: 2 };
  assert.deepEqual(invalidationKeys(['s1'], settings), [
    'home',
    'list:phim-le:1', 'list:phim-le:2', 'list:phim-bo:1', 'list:phim-bo:2',
    'list-rating:phim-le:1', 'list-rating:phim-le:2', 'list-rating:phim-bo:1', 'list-rating:phim-bo:2',
    'movie:s1', 'recommendations:s1'
  ]);
  assert.deepEqual(invalidationTags(['s1', 's1'], settings), ['home', 'list', 'list:phim-le', 'list:phim-bo', 'page:1', 'page:2', 'movie:s1']);
});

test('warmCatalogPayloads: home, list and rating pages to `depth`, through getOrBuild with the shared keys', async () => {
  const seen = [];
  const getOrBuild = async (key, builder, options) => ({ data: { key, built: await builder(), ttl: options.ttl } });
  const buildHome = async () => { seen.push('home'); return 'home'; };
  const buildList = async (type, page, sort = 'new') => { seen.push([type, page, sort]); return type; };
  const payloads = await warmCatalogPayloads({
    getOrBuild, buildHome, buildList, listTypes: ['phim-moi-cap-nhat', 'phim-le', 'hoat-hinh'], depth: 2, ttl: 300
  });
  assert.deepEqual(payloads.map((payload) => payload.key), [
    'home', 'list:phim-moi-cap-nhat:1', 'list:phim-moi-cap-nhat:2', 'list:phim-le:1', 'list:phim-le:2',
    'list:hoat-hinh:1', 'list:hoat-hinh:2', 'list-rating:phim-le:1', 'list-rating:phim-le:2'
  ]);
  assert.ok(payloads.every((payload) => payload.ttl === 300));
  assert.deepEqual(seen.at(-1), ['phim-le', 2, 'rating']);
  const homeOnly = await warmCatalogPayloads({ getOrBuild, buildHome, buildList, listTypes: ['phim-le'], depth: 0, ttl: 300 });
  assert.deepEqual(homeOnly.map((payload) => payload.key), ['home'], 'IMAGE_PREWARM_PAGE_DEPTH=0 is home only');
});

test('invalidateForSlugs resolves to why it did not do its work, or null', async () => {
  const quiet = { log() {}, warn() {} };
  // The real revalidator against a frontend that refuses the batches `refuse` picks.
  const frontend = (refuse) => {
    let batch = 0;
    return (tags) => revalidateFrontend(tags, {
      secret: 's', url: 'http://frontend.invalid/', logger: quiet,
      fetchImpl: async (url, { body }) => (refuse(batch += 1) ? new Response('{}', { status: 503 }) : Response.json({ ok: true, tags: JSON.parse(body).tags }))
    });
  };
  const reason = (options, ...args) => harness({ revalidate: frontend(() => false), ...options }).invalidate(['phim-a'], ...args);
  const down = async () => { throw new Error('pg down'); };
  assert.equal(await reason(), null);
  assert.equal(await reason({ snapshot: async () => false }), 'list snapshot not refreshed');
  assert.equal(await reason({ snapshot: down }), 'list snapshot not refreshed');
  assert.equal(await reason({ warm: down }), 'rebuild: pg down');
  assert.equal(await reason({ revalidate: frontend(() => true) }), 'frontend revalidation: all 11 items failed');
  assert.equal(await reason({ snapshot: down, warm: down, revalidate: frontend(() => true) }),
    'list snapshot not refreshed; rebuild: pg down; frontend revalidation: all 11 items failed');

  // The rule of every pass (phaseFailure): a part that failed is normal, the tags go out again with the next call.
  const many = Array.from({ length: 40 }, (_, index) => 'phim-' + index);
  assert.equal(await harness({ revalidate: frontend((batch) => batch === 1) }).invalidate(many), null);
  assert.equal(await reason({ revalidate: frontend(() => true) }, { detailOnly: true }), null, 'one tag');
  assert.equal(await harness({ revalidate: frontend(() => true) }).invalidate(many, { detailOnly: true }), 'frontend revalidation: all 40 items failed');
  assert.equal(await reason({ revalidate: (tags) => revalidateFrontend(tags, { secret: '', url: '' }) }), null, 'not configured');
});
