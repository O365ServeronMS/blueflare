import assert from 'node:assert/strict';
import test from 'node:test';
import { bucketSlugs, createWorkerPhases, describePhases, phaseFailure } from '../src/workerPhases.js';

// src/workerPhases.js: the order, guards and error handling of the sync cycle, passes stubbed.

const PROVIDERS = [{ name: 'nguonc' }, { name: 'kkphim' }];
// Everything on, every pass due.
const CONFIG = {
  syncEnabled: true, syncProviders: ['nguonc', 'kkphim'], backfillEnabled: true, backfillIntervalMs: 1000,
  staleSourceMode: 'apply', imageHealEnabled: true, imageHostCheckEnabled: true,
  tmdbEnabled: true, tmdbApiKey: 'k', tmdbImageSyncEnabled: true, tmdbImageFallbackEnabled: true,
  providerTmdbMode: 'apply', mergeDuplicatesMode: 'apply',
  mdblistEnabled: true, mdblistApiKeys: ['m'], mdblistBackfillEnabled: true, mdblistBackfillIntervalMs: 1000,
  tmdbLookupEnabled: true, tmdbRecommendationsEnabled: true, tmdbCreditsEnabled: true, tmdbReviewsEnabled: true,
  tmdbDescriptionsEnabled: true, reviewSummaryEnabled: true, tmdbMatchEnabled: true, tmdbIdentityMode: 'apply', tmdbSeasonInferMode: 'dry-run', imagePrewarmEnabled: true
};

const context = (slugs = {}) => ({ slugs: new Map(Object.entries(slugs)), invalidated: new Set() });

function build(options = {}) {
  const lines = [];
  const invalidated = [];
  const phases = createWorkerPhases({
    config: { ...CONFIG, ...options.config },
    headProviders: PROVIDERS,
    passes: options.passes ?? {},
    isStopping: () => Boolean(options.stopping),
    aiLoopEnabled: () => options.aiLoop ?? false,
    invalidateForSlugs: options.invalidate ?? (async (slugs, ...rest) => { invalidated.push(rest.length ? [slugs, ...rest] : slugs); }),
    buildSnapshot: async () => options.snapshot ?? true,
    now: options.now ?? (() => 1e12),
    log: { log: (...args) => lines.push('log ' + args.join(' ')), warn: (...args) => lines.push('warn ' + args.join(' ')) }
  });
  const phase = (name) => phases.find((entry) => entry.name === name);
  const decisions = (ctx = context()) => Object.fromEntries(phases.map((entry) => [entry.name, entry.when(ctx)]));
  return { phases, phase, decisions, lines, invalidated };
}

// The order and error handling syncCycleBody had before the registry (2026-12-21). `catches` false:
// the pass has no catch, so its error ends the cycle.
const EXPECTED = [
  // name, step, locked, bucket, catches
  ['hero-trending', 0, false, null, false],
  ['nguonc-head', 1, true, 'catalog', false],
  ['kkphim-head', 1, true, 'catalog', false],
  ['backfill', 2, true, 'catalog', false],
  ['stale-sources', 3, true, 'catalog', true],
  ['image-heal', 4, true, 'catalog', true],
  ['image-host-check', 4, true, 'catalog', true],
  ['tmdb-images', 5, true, 'catalog', true],
  ['tmdb-image-fallback', 5, true, 'catalog', true],
  ['provider-ids', 6, true, 'catalog', true],
  ['duplicate-merge', 7, true, 'catalog', true],
  ['invalidate-catalog', 8, true, null, false],
  ['mdblist-ratings', 9, true, 'enrichment', false],
  ['tmdb-lookups', 9, true, null, false],
  ['tmdb-recommendations', 9, true, null, true],
  ['tmdb-credits', 9, true, 'enrichment', true],
  ['tmdb-reviews', 9, true, null, true],
  ['tmdb-match', 9, true, 'enrichment', true],
  ['tmdb-ai-match', 9, true, 'enrichment', true],
  ['tmdb-identity-promote', 9, true, 'enrichment', true],
  ['tmdb-season-infer', 9, true, 'enrichment', true],
  ['tmdb-lookup-correct', 9, true, 'enrichment', true],
  ['tmdb-descriptions', 9, true, 'enrichment', true],
  ['review-summaries', 9, true, 'detail', true],
  ['mdblist-backfill', 9, true, 'enrichment', false],
  ['invalidate-enrichment', 10, true, null, true],
  ['list-snapshot', 11, true, null, true],
  ['image-prewarm', 12, true, null, false]
];
const NAMES = EXPECTED.map(([name]) => name);

test('the registry is the cycle order, whatever the settings: the n8n workflow has the same fixed list', () => {
  const off = Object.fromEntries(Object.entries(CONFIG).map(([key, value]) => [key, Array.isArray(value) ? [] : typeof value === 'boolean' ? false : value]));
  for (const config of [{}, { syncProviders: ['kkphim'] }, { syncProviders: [] }, off]) {
    assert.deepEqual(describePhases(build({ config }).phases).map((entry) => Object.values(entry)), EXPECTED);
  }
});

test('when: everything enabled and due runs, except an invalidation with nothing to invalidate', () => {
  const { decisions } = build();
  const all = decisions(context({ 'tmdb-credits': ['a'] }));
  for (const name of NAMES) assert.equal(all[name], true, name);
  assert.equal(decisions()['invalidate-enrichment'], false);
  assert.equal(decisions(context({ 'stale-sources': ['a'] }))['invalidate-enrichment'], false, 'the other bucket does not count');
});

test('when: after SIGTERM only the passes that never had a stopping guard still run', () => {
  const { decisions } = build({ stopping: true });
  const running = Object.entries(decisions(context({ 'tmdb-credits': ['a'] }))).filter(([, value]) => value === true).map(([name]) => name);
  assert.deepEqual(running, [
    'hero-trending', 'tmdb-images', 'tmdb-image-fallback', 'invalidate-catalog', 'invalidate-enrichment', 'list-snapshot'
  ]);
  for (const [name, value] of Object.entries(decisions())) {
    if (value !== true && name !== 'invalidate-enrichment') assert.equal(value, 'stopping', name);
  }
});

test('when: each switch disables exactly its own passes', () => {
  const tmdbPasses = ['hero-trending', 'tmdb-images', 'tmdb-image-fallback', 'tmdb-lookups', 'tmdb-recommendations',
    'tmdb-credits', 'tmdb-reviews', 'tmdb-match', 'tmdb-descriptions'];
  const cases = [
    [{ syncEnabled: false }, ['nguonc-head', 'kkphim-head']],
    [{ syncProviders: ['KKPhim'] }, ['nguonc-head']],
    [{ syncProviders: ['nguonc'] }, ['kkphim-head']],
    [{ backfillEnabled: false }, ['backfill']],
    [{ staleSourceMode: 'off' }, ['stale-sources']],
    [{ imageHealEnabled: false }, ['image-heal']],
    [{ imageHostCheckEnabled: false }, ['image-host-check']],
    [{ tmdbEnabled: false }, tmdbPasses],
    [{ tmdbApiKey: '' }, tmdbPasses],
    [{ tmdbImageSyncEnabled: false }, ['tmdb-images']],
    [{ tmdbImageFallbackEnabled: false }, ['tmdb-image-fallback']],
    [{ providerTmdbMode: 'off' }, ['provider-ids']],
    [{ mergeDuplicatesMode: 'off' }, ['duplicate-merge']],
    [{ mdblistEnabled: false }, ['mdblist-ratings']],
    [{ mdblistApiKeys: [] }, ['mdblist-ratings', 'mdblist-backfill']],
    [{ tmdbLookupEnabled: false }, ['tmdb-lookups']],
    [{ tmdbRecommendationsEnabled: false }, ['tmdb-recommendations']],
    [{ tmdbCreditsEnabled: false }, ['tmdb-credits']],
    [{ tmdbReviewsEnabled: false }, ['tmdb-reviews']],
    [{ tmdbMatchEnabled: false }, ['tmdb-match', 'tmdb-lookup-correct']],
    [{ tmdbDescriptionsEnabled: false }, ['tmdb-descriptions']],
    [{ reviewSummaryEnabled: false }, ['review-summaries']],
    [{ tmdbIdentityMode: 'dry-run' }, ['tmdb-identity-promote']],
    [{ tmdbSeasonInferMode: 'off' }, ['tmdb-season-infer']],
    [{ mdblistBackfillEnabled: false }, ['mdblist-backfill']],
    [{ imagePrewarmEnabled: false }, ['image-prewarm']]
  ];
  for (const [config, expected] of cases) {
    const disabled = Object.entries(build({ config }).decisions()).filter(([, value]) => value === 'disabled').map(([name]) => name);
    assert.deepEqual(disabled, expected, JSON.stringify(config));
  }
  assert.equal(build({ aiLoop: true }).decisions()['tmdb-ai-match'], 'disabled', 'the AI loop owns the pass');
});

test('when: the two paced passes are not due again until their interval has passed since the last run', async () => {
  let clock = 1e12;
  const { phase } = build({
    now: () => clock,
    passes: { backfill: async () => [{ imported: 2, failed: 1, changedSlugs: ['a'] }, { imported: 1, failed: 0, changedSlugs: ['b'] }], 'mdblist-backfill': async () => ['c'] }
  });
  assert.deepEqual(await phase('backfill').run(context()), { slugs: ['a', 'b'], stats: { providers: 2, imported: 3, failed: 1 } });
  await phase('mdblist-backfill').run(context());
  for (const name of ['backfill', 'mdblist-backfill']) {
    assert.equal(phase(name).when(context()), 'not-due', name);
  }
  clock += 1000;
  for (const name of ['backfill', 'mdblist-backfill']) assert.equal(phase(name).when(context()), true, name);
});

test('run: a pass with a catch logs its line and returns no slugs; one without lets the error out', async () => {
  const boom = async () => { throw new Error('boom'); };
  const names = NAMES.filter((name) => !name.endsWith('-head') && !name.startsWith('invalidate-'));
  const { phase, phases, lines } = build({ passes: { head: boom, ...Object.fromEntries(names.map((name) => [name, boom])) }, invalidate: boom });
  const labels = [];
  for (const entry of phases) {
    if (entry.name === 'list-snapshot') continue;
    const ctx = context({ 'tmdb-credits': ['a'], 'stale-sources': ['b'] });
    if (!entry.catches) {
      await assert.rejects(entry.run(ctx), /boom/, entry.name);
      continue;
    }
    assert.deepEqual(await entry.run(ctx), { slugs: [], stats: { error: 'boom' } }, entry.name);
    labels.push(lines.pop());
    assert.deepEqual([...ctx.invalidated], []);
  }
  assert.deepEqual(labels, [
    'stale source pass', 'image heal pass', 'image host check', 'tmdb image pass', 'tmdb image fallback pass',
    'provider identity pass', 'duplicate merge pass', 'tmdb recommendations pass', 'tmdb credits pass', 'tmdb reviews pass',
    'tmdb match pass', 'tmdb ai match pass', 'tmdb identity promotion', 'tmdb season infer', 'tmdb lookup correction',
    'tmdb descriptions pass', 'review summary pass', 'rating invalidation'
  ].map((label) => 'warn [worker] ' + label + ' failed boom'));
  assert.equal(phase('list-snapshot').catches, true);
});

test('run: results carry the slugs plus plain stats, never lists', async () => {
  const { phase } = build({
    passes: {
      head: async () => ({ imported: 0, failed: 1, error: new Error('down'), changedSlugs: [] }),
      'tmdb-lookups': async () => undefined,
      'tmdb-credits': async () => ['a'],
      'mdblist-ratings': async () => ({ slugs: ['b'], stats: { matched: 1, declined: null, changedSlugs: ['b'], errors: { http: 2 }, cursor: { next: 'x' } } })
    }
  });
  assert.deepEqual(await phase('nguonc-head').run(context()), { slugs: [], stats: { imported: 0, failed: 1, error: 'down' } });
  assert.deepEqual(await phase('tmdb-lookups').run(context()), { slugs: [], stats: {} });
  assert.deepEqual(await phase('tmdb-credits').run(context()), { slugs: ['a'], stats: {} });
  assert.deepEqual(await phase('mdblist-ratings').run(context()), { slugs: ['b'], stats: { matched: 1, errors: { http: 2 } } });
});

test('run: a backfill names the provider that failed and keeps the slugs of the other', async () => {
  const { phase } = build({ passes: { backfill: async () => [
    { imported: 0, failed: 0, changedSlugs: [], error: new Error('nguonc: HTTP 502') }, { imported: 1, failed: 0, changedSlugs: ['b'] }
  ] } });
  assert.deepEqual(await phase('backfill').run(context()), { slugs: ['b'], stats: { providers: 2, imported: 1, failed: 0, error: 'nguonc: HTTP 502' } });
});

test('phaseFailure: a failed pass, a failed model call, or every item failing; not a few failed items', () => {
  const failures = [
    [{ error: 'boom' }, 'boom'], [{ imported: 3, error: 'nguonc: HTTP 502' }, 'nguonc: HTTP 502'], [{ error: '' }, 'failed'],
    [{ checked: 8, ok: 0, error: 8, aiError: 'bad JSON' }, 'bad JSON'], [{ checked: 2, tmdb: 1, error: 1, aiError: 'quota' }, 'quota'],
    [{ checked: 200, ok: 0, error: 200 }, 'all 200 items failed'], [{ checked: 3, errors: 3 }, 'all 3 items failed']
  ];
  for (const [stats, expected] of failures) assert.equal(phaseFailure(stats), expected, JSON.stringify(stats));
  for (const stats of [undefined, {}, { checked: 0, error: 0 }, { checked: 8, error: 7 }, { checked: 2, error: 2 },
    { spent: 4, errors: { http: 4 } }, { imported: 0, failed: 5 }]) assert.equal(phaseFailure(stats), null, JSON.stringify(stats));
});

test('a crawl whose titles all failed is a failed phase, also when their list entries were imported', async () => {
  const crawl = (imported, failed) => ({ imported, failed, changedSlugs: [] });
  for (const [result, expected] of [[crawl(0, 3), '3 titles failed'], [crawl(6, 6), '6 titles failed'], [crawl(0, 2), null], [crawl(9, 3), null]]) {
    const { phase } = build({ passes: { head: async () => result, backfill: async () => [crawl(50, 0), result] } });
    for (const name of ['kkphim-head', 'backfill']) assert.equal(phaseFailure((await phase(name).run(context())).stats), expected, name);
  }
});

test('list-snapshot: a build that did not happen is a failed phase', async () => {
  for (const [snapshot, expected] of [[true, null], [false, 'the list snapshot was not rebuilt']]) {
    const { stats } = await build({ snapshot }).phase('list-snapshot').run(context());
    assert.equal(phaseFailure(stats), expected);
  }
});

test('invalidation: one call per bucket with its unique slugs, in the order the cycle always sent them', async () => {
  const { phase, phases, lines, invalidated } = build();
  const ctx = context({
    'nguonc-head': ['h1', 'x'], 'kkphim-head': ['h2'], backfill: ['b'], 'stale-sources': ['s'], 'tmdb-images': ['i'],
    'provider-ids': ['p', 'x'], 'duplicate-merge': ['m'], 'mdblist-ratings': ['r'], 'tmdb-credits': ['c', 'r']
  });
  assert.deepEqual(bucketSlugs(phases, ctx, 'catalog'), ['m', 'p', 'x', 's', 'h1', 'h2', 'b', 'i']);
  await phase('invalidate-catalog').run(ctx);
  await phase('invalidate-enrichment').run(ctx);
  assert.deepEqual(invalidated, [['m', 'p', 'x', 's', 'h1', 'h2', 'b', 'i'], ['r', 'c']]);
  assert.deepEqual([...ctx.invalidated], ['catalog', 'enrichment', 'detail']);
  await phase('invalidate-catalog').run(context());
  assert.equal(invalidated.length, 2, 'nothing changed: no invalidation');
  assert.deepEqual(lines, [
    'log [worker] resource invalidation changed=8 home precomputed',
    'warn [worker] no canonical changes; existing cache remains active'
  ]);
});

test('invalidation #2: slugs whose change only the detail page shows leave home and the lists alone', async () => {
  const run = async (slugs, options) => {
    const built = build(options);
    const ctx = context(slugs);
    assert.equal(built.phase('invalidate-enrichment').when(ctx), true);
    const { stats } = await built.phase('invalidate-enrichment').run(ctx);
    return { stats, invalidated: built.invalidated, done: [...ctx.invalidated] };
  };
  assert.deepEqual(await run({ 'review-summaries': ['a', 'b'] }), {
    stats: { invalidated: 0, detailOnly: 2 }, invalidated: [[['a', 'b'], { detailOnly: true }]], done: ['enrichment', 'detail']
  });
  // A slug another pass changed too is covered by the full call.
  assert.deepEqual(await run({ 'tmdb-credits': ['b', 'c'], 'review-summaries': ['a', 'b'] }), {
    stats: { invalidated: 2, detailOnly: 1 }, invalidated: [['b', 'c'], [['a'], { detailOnly: true }]], done: ['enrichment', 'detail']
  });
  assert.deepEqual((await run({ 'tmdb-credits': ['c'] })).invalidated, [['c']]);
  // What did not go through is not marked done: an aborted cycle sends it again.
  const failing = await run({ 'tmdb-credits': ['c'], 'review-summaries': ['a'] }, {
    invalidate: async (slugs, { detailOnly } = {}) => { if (detailOnly) throw new Error('down'); }
  });
  assert.deepEqual([failing.stats, failing.done], [{ error: 'down' }, ['enrichment']]);
});

test('invalidation: what could not be done is a failure of the phase, and the slugs count as sent all the same', async () => {
  const ctx = context({ 'kkphim-head': ['h'], 'tmdb-credits': ['c'], 'review-summaries': ['a'] });
  const { phase } = build({ invalidate: async (slugs, { detailOnly } = {}) => (detailOnly ? 'frontend revalidation: all 3 items failed' : 'rebuild: pg down') });
  const failure = async (name) => phaseFailure((await phase(name).run(ctx)).stats);
  assert.equal(await failure('invalidate-catalog'), 'rebuild: pg down');
  assert.equal(await failure('invalidate-enrichment'), 'rebuild: pg down; frontend revalidation: all 3 items failed');
  assert.deepEqual([...ctx.invalidated], ['catalog', 'enrichment', 'detail']);
  // Without a change nothing was asked of the frontend: no failure, and no word that it works again (alerts.js).
  assert.deepEqual((await phase('invalidate-catalog').run(context())).stats, { invalidated: 0, checked: 0 });
});

test('the default intervals fit the cycle: both backfills run in every one, the hero refreshes every hour', async () => {
  const { config } = await import('../src/config.js');
  let at = 1e12;
  const { phase } = build({
    config: { backfillIntervalMs: config.backfillIntervalMs, mdblistBackfillIntervalMs: config.mdblistBackfillIntervalMs },
    passes: { backfill: async () => [], 'mdblist-backfill': async () => ({}) },
    now: () => at
  });
  // A phase starts earlier in its cycle than in the one before when the passes ahead of it were quicker.
  const jitter = 2 * 60 * 1000;
  for (const name of ['backfill', 'mdblist-backfill']) {
    await phase(name).run(context());
    at += config.syncIntervalMs - jitter;
    assert.equal(phase(name).when(context()), true, name);
  }
  const hour = 4 * config.syncIntervalMs;
  assert.ok(config.heroTrendingRefreshMs <= hour - jitter, 'due in the cycle an hour later');
  assert.ok(config.heroTrendingRefreshMs > hour - config.syncIntervalMs, 'and not in the one before');
});
