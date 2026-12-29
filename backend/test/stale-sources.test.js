import assert from 'node:assert/strict';
import test from 'node:test';
import { mapLimit } from '../src/concurrency.js';
import { config } from '../src/config.js';
import {
  CONFLICT_RECHECK_MS, DRY_RUN_CONFIRMED_RECHECK_MS, NOT_FOUND_MIN_GAP_MS, NOT_FOUND_RECHECK_MS, TRANSIENT_RECHECK_MS,
  formatStaleStats, isNotFound, refreshStaleSources
} from '../src/staleSources.js';
import { formatMdblistStats } from '../src/mdblistRatingsSync.js';

const quiet = { log() {}, warn() {} };
const settings = { staleMs: 1, batch: 10, concurrency: 2, maxDeletesPerDay: 50 };

/** `controls`: how many of the 5 control titles the provider still answers for. Every movie has one source unless `spare` names it. */
function harness({ rows, detail, notFoundState = { confirmed: false }, controls = 5, deletedToday = 0, spare = [] }) {
  const calls = { marked: [], recorded: [], upserts: [], deferred: [], deleted: [], retired: [], controls: [] };
  const provider = {
    name: 'kkphim',
    detail: async (slug) => {
      if (!slug.startsWith('control-')) return detail(slug);
      calls.controls.push(slug);
      if (Number(slug.slice(8)) < controls) return { normalized: { slug } };
      throw Object.assign(new Error('nf'), { status: 404 });
    }
  };
  const deps = {
    mapLimit,
    listStale: async () => rows,
    upsert: async (normalized) => {
      calls.upserts.push(normalized);
      return { changed: normalized.changed !== false, movie: { canonical_slug: 'c-' + normalized.slug } };
    },
    recordNotFound: async (id) => { calls.recorded.push(id); return notFoundState; },
    listControls: async (_provider, _windowMs, _exclude, limit) => Array.from({ length: limit }, (_, i) => ({ provider_slug: 'control-' + i })),
    deletionsToday: async () => deletedToday,
    retire: async (movieId, ids, { allowDelete }) => {
      const last = !spare.includes(movieId);
      calls.retired.push([movieId, ids, allowDelete]);
      if (last && !allowDelete) return { slug: 'slug-' + movieId, marked: [], deleted: false, capped: true };
      calls.marked.push(...ids);
      if (last) calls.deleted.push(movieId);
      return { slug: 'slug-' + movieId, marked: ids.map(String), deleted: last, capped: false };
    },
    defer: async (id, ms) => { calls.deferred.push([id, ms]); },
    countDeferred: async () => 0,
    countNoSource: async () => 1,
    countUnseen: async () => 4
  };
  return { calls, provider, deps };
}

const row = (id, slug) => ({ id, movie_id: 'm' + id, provider: 'kkphim', provider_slug: slug });

test('refreshes stale sources and collects changed slugs', async () => {
  const h = harness({
    rows: [row(1, 'a'), row(2, 'b')],
    detail: async (slug) => ({ normalized: { slug, changed: slug === 'a' } })
  });
  const stats = await refreshStaleSources({ mode: 'dry-run', providers: [h.provider], deps: h.deps, settings, log: quiet });
  assert.equal(stats.refreshed, 2);
  assert.equal(stats.unchanged, 1);
  assert.deepEqual(stats.changedSlugs, ['c-a']);
  assert.equal(stats.unseen, 4);
  assert.match(formatStaleStats(stats), /checked=2 refreshed=2/);
});

test('mode off does nothing', async () => {
  const h = harness({ rows: [row(1, 'a')], detail: async () => { throw new Error('no'); } });
  const stats = await refreshStaleSources({ mode: 'off', providers: [h.provider], deps: h.deps, settings, log: quiet });
  assert.equal(stats.checked, 0);
});

test('transient errors never count toward unavailability', async () => {
  const h = harness({
    rows: [row(1, 'a')],
    detail: async () => { throw Object.assign(new Error('HTTP 503'), { status: 503 }); },
    notFoundState: { confirmed: true }
  });
  const stats = await refreshStaleSources({ mode: 'apply', providers: [h.provider], deps: h.deps, settings, log: quiet });
  assert.equal(stats.transient, 1);
  assert.deepEqual(h.calls.recorded, []);
  assert.deepEqual(h.calls.marked, []);
});

test('dry-run records 404s but never marks unavailable', async () => {
  const h = harness({
    rows: [row(1, 'a')],
    detail: async () => { throw Object.assign(new Error('nf'), { status: 404 }); },
    notFoundState: { confirmed: true }
  });
  const stats = await refreshStaleSources({ mode: 'dry-run', providers: [h.provider], deps: h.deps, settings, log: quiet });
  assert.equal(stats.notFound, 1);
  assert.equal(stats.wouldMark, 1);
  assert.equal(stats.marked, 0);
  assert.deepEqual(h.calls.marked, []);
});

test('apply marks only confirmed 404s and reports the slug for invalidation', async () => {
  const h = harness({
    rows: [row(1, 'a')],
    detail: async () => { throw Object.assign(new Error('nf'), { status: 404 }); },
    notFoundState: { confirmed: true }
  });
  const stats = await refreshStaleSources({ mode: 'apply', providers: [h.provider], deps: h.deps, settings, log: quiet });
  assert.deepEqual(h.calls.marked, [1]);
  assert.deepEqual(stats.changedSlugs, ['slug-m1']);

  const first = harness({
    rows: [row(2, 'b')],
    detail: async () => { throw Object.assign(new Error('nf'), { status: 404 }); }
  });
  const unconfirmed = await refreshStaleSources({ mode: 'apply', providers: [first.provider], deps: first.deps, settings, log: quiet });
  assert.equal(unconfirmed.marked, 0);
  assert.equal(unconfirmed.notFound, 1);
});

const fail404 = async () => { throw Object.assign(new Error('nf'), { status: 404 }); };
const run = (h, mode, extra = {}) => refreshStaleSources({ mode, providers: [h.provider], deps: h.deps, settings: { ...settings, ...extra }, log: quiet });
const confirmed = { detail: fail404, notFoundState: { confirmed: true } };

test('apply retires the sources of one movie together, once', async () => {
  const h = harness({ ...confirmed, rows: [row(1, 'a'), { ...row(2, 'b'), movie_id: 'm1' }, row(3, 'c')], spare: ['m3'] });
  const stats = await run(h, 'apply');
  assert.deepEqual(h.calls.retired, [['m1', [1, 2], true], ['m3', [3], true]]);
  assert.deepEqual([stats.marked, stats.deleted], [3, 1]);
  assert.deepEqual(stats.changedSlugs, ['slug-m1', 'slug-m3']);
  assert.match(formatStaleStats(stats), /guarded=0 capped=0 marked=3 deleted=1/);
});

test('dry-run never deletes and a failing retire does not break apply', async () => {
  const dry = harness({ ...confirmed, rows: [row(1, 'a')] });
  const dryStats = await run(dry, 'dry-run');
  assert.deepEqual([dry.calls.retired, dry.calls.controls], [[], []]);
  assert.deepEqual([dryStats.deleted, dryStats.noSourceMovies], [0, 1]);

  const h = harness({ ...confirmed, rows: [row(1, 'a'), row(2, 'b')] });
  const retire = h.deps.retire;
  h.deps.retire = async (movieId, ...rest) => { if (movieId === 'm1') throw new Error('db down'); return retire(movieId, ...rest); };
  const stats = await run(h, 'apply');
  assert.deepEqual([stats.marked, stats.deleted, stats.changedSlugs], [1, 1, ['slug-m2']]);
  assert.deepEqual(h.calls.deferred, [[1, TRANSIENT_RECHECK_MS]]);
});

test('a 404 for a title its list has shown since the first one is counted apart and checked again later', async () => {
  for (const mode of ['dry-run', 'apply']) {
    const h = harness({ rows: [row(1, 'a')], detail: fail404, notFoundState: { confirmed: false, listed: true } });
    const stats = await run(h, mode);
    assert.deepEqual([stats.notFound, stats.listed, stats.wouldMark, h.calls.retired], [1, 1, 0, []], mode);
    assert.deepEqual(h.calls.deferred, [[1, TRANSIENT_RECHECK_MS]], mode);
    assert.match(formatStaleStats(stats), / listed=1 /);
  }
});

test('a provider that no longer answers for live titles retires nothing', async () => {
  for (const controls of [0, 2]) {
    const h = harness({ ...confirmed, rows: [row(1, 'a'), row(2, 'b')], controls });
    const stats = await run(h, 'apply');
    assert.deepEqual(h.calls.retired, []);
    assert.deepEqual([stats.guarded, stats.marked, stats.deleted], [2, 0, 0]);
    assert.deepEqual(h.calls.deferred, [[1, TRANSIENT_RECHECK_MS], [2, TRANSIENT_RECHECK_MS]]);
  }
  const none = harness({ ...confirmed, rows: [row(1, 'a')] });
  none.deps.listControls = async () => [];
  assert.equal((await run(none, 'apply')).guarded, 1, 'no title to ask for is no proof either');
  const broken = harness({ ...confirmed, rows: [row(1, 'a')] });
  broken.deps.listControls = async () => { throw new Error('db down'); };
  assert.equal((await run(broken, 'apply')).guarded, 1);
});

test('a real takedown goes through: 18 of 20 dead while the control titles answer', async () => {
  const rows = Array.from({ length: 20 }, (_, i) => row(i, 's' + i));
  const h = harness({ rows, controls: 3, notFoundState: { confirmed: true }, detail: async (slug) => (Number(slug.slice(1)) < 18 ? fail404() : { normalized: { slug } }) });
  const stats = await run(h, 'apply');
  assert.deepEqual([stats.notFound, stats.guarded, stats.marked], [18, 0, 18]);
});

test('a provider under guard does not hold back the other one', async () => {
  const h = harness({ ...confirmed, rows: [row(1, 'a'), { ...row(2, 'b'), provider: 'nguonc' }], controls: 0 });
  const other = { name: 'nguonc', detail: async (slug) => (slug.startsWith('control-') ? { normalized: { slug } } : fail404()) };
  const stats = await refreshStaleSources({ mode: 'apply', providers: [h.provider, other], deps: h.deps, settings, log: quiet });
  assert.deepEqual(h.calls.retired, [['m2', [2], true]]);
  assert.equal(stats.guarded, 1);
});

test('at most maxDeletesPerDay movies go in a day, counted inside the pass too', async () => {
  const rows = Array.from({ length: 150 }, (_, i) => row(i, 's' + i));
  const h = harness({ ...confirmed, rows, deletedToday: 10, spare: ['m149'] });
  const stats = await run(h, 'apply', { batch: 150 });
  assert.deepEqual([stats.deleted, stats.capped, stats.marked], [40, 109, 41], 'a movie with another source is still marked');
  assert.equal(h.calls.deferred.length, 109);

  const blind = harness({ ...confirmed, rows: [row(1, 'a')] });
  blind.deps.deletionsToday = async () => { throw new Error('db down'); };
  assert.deepEqual([(await run(blind, 'apply')).deleted, blind.calls.deleted], [0, []], 'an unknown count deletes nothing');
});

test('a stop before or during the retire step leaves the rest for later', async () => {
  const h = harness({ ...confirmed, rows: [row(1, 'a'), row(2, 'b')] });
  let stopping = false;
  const retire = h.deps.retire;
  h.deps.retire = async (...args) => { const result = await retire(...args); stopping = true; return result; };
  const stats = await refreshStaleSources({ mode: 'apply', providers: [h.provider], deps: h.deps, settings, isStopping: () => stopping, log: quiet });
  assert.deepEqual([stats.deleted, h.calls.deferred], [1, [[2, TRANSIENT_RECHECK_MS]]]);
});

test('isNotFound only matches HTTP 404', () => {
  assert.equal(isNotFound({ status: 404 }), true);
  assert.equal(isNotFound({ status: 500 }), false);
  assert.equal(isNotFound(new Error('x')), false);
});

test('mdblist stats line shows overdue only when known', () => {
  const base = { visible: 0, selected: 0, batches: 0, reserved: 0, spent: 0, matched: 0, partial: 0, unmatched: 0,
    tomatoes: 0, audience: 0, noId: 0, keysTried: 0, keysTotal: 0, keysDrained: 0, durationMs: 0, errors: {} };
  assert.doesNotMatch(formatMdblistStats(base), /overdue/);
  assert.match(formatMdblistStats({ ...base, overdue: 12 }), /overdue=12/);
});

test('unique violations are counted apart and the source is deferred', async () => {
  const h = harness({
    rows: [row(1, 'a'), row(2, 'b')],
    detail: async (slug) => {
      if (slug === 'a') throw Object.assign(new Error('duplicate key'), { code: '23505' });
      return { normalized: { slug } };
    }
  });
  const first = await refreshStaleSources({ mode: 'dry-run', providers: [h.provider], deps: h.deps, settings, log: quiet });
  assert.equal(first.conflicts, 1);
  assert.equal(first.transient, 0);
  assert.equal(first.refreshed, 1);
  assert.deepEqual(h.calls.deferred, [[1, CONFLICT_RECHECK_MS]]);
  assert.deepEqual(h.calls.recorded, []);
});

test('every failed attempt defers the source by its own delay', async () => {
  let h = harness({ rows: [row(1, 'a')], detail: fail404 });
  await run(h, 'dry-run');
  assert.deepEqual(h.calls.deferred, [[1, NOT_FOUND_RECHECK_MS]]);

  h = harness({ rows: [row(1, 'a')], detail: fail404, notFoundState: { confirmed: true } });
  await run(h, 'dry-run');
  assert.deepEqual(h.calls.deferred, [[1, DRY_RUN_CONFIRMED_RECHECK_MS]]);

  h = harness({ rows: [row(1, 'a')], detail: async () => { throw Object.assign(new Error('x'), { status: 503 }); } });
  await run(h, 'apply');
  assert.deepEqual(h.calls.deferred, [[1, TRANSIENT_RECHECK_MS]]);

  h = harness({ rows: [row(1, 'a')], detail: fail404 });
  h.deps.recordNotFound = async () => { throw new Error('db down'); };
  await run(h, 'apply');
  assert.deepEqual(h.calls.deferred, [[1, TRANSIENT_RECHECK_MS]]);

  h = harness({ rows: [row(1, 'a')], detail: fail404, notFoundState: { confirmed: true } });
  h.deps.retire = async () => null;
  await run(h, 'apply');
  assert.deepEqual(h.calls.deferred, [[1, TRANSIENT_RECHECK_MS]]);

  h = harness({ rows: [row(1, 'a')], detail: fail404, notFoundState: { confirmed: true } });
  await run(h, 'apply');
  assert.deepEqual(h.calls.deferred, [], 'a marked source leaves the lane on its own');

  h = harness({ rows: [row(1, 'a')], detail: async (slug) => ({ normalized: { slug } }) });
  await run(h, 'apply');
  assert.deepEqual(h.calls.deferred, []);
});

test('a failing defer does not break the run', async () => {
  const h = harness({ rows: [row(1, 'a'), row(2, 'b')], detail: fail404 });
  h.deps.defer = async () => { throw new Error('db down'); };
  const stats = await run(h, 'dry-run');
  assert.equal(stats.notFound, 2);
  assert.equal(stats.checked, 2);
});

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const cycleSettings = { staleMs: 14 * DAY, batch: 150, concurrency: 4, maxDeletesPerDay: 50 };

// In-memory stand-in for movie_provider_sources and its stale-lane queries.
function simulation({ failure }) {
  const clock = { now: Date.parse('2026-10-20T00:00:00Z') };
  const rows = [];
  for (let i = 0; i < 300; i += 1) {
    rows.push({
      id: i, provider: 'kkphim', provider_slug: 's' + i, movie_id: 'm' + i,
      last_success_at: clock.now - 30 * DAY + i, next_check_at: null, not_found_count: 0, first_nf: null
    });
  }
  const bad = new Set(rows.slice(0, 150).map((r) => r.provider_slug));
  const checked = [];
  const byId = (id) => rows.find((r) => r.id === id);
  const deps = {
    mapLimit,
    listStale: async (_p, staleMs, batch) => rows
      .filter((r) => r.last_success_at < clock.now - staleMs && (r.next_check_at == null || r.next_check_at <= clock.now))
      .sort((a, b) => a.last_success_at - b.last_success_at)
      .slice(0, batch),
    upsert: async (normalized) => {
      byId(Number(normalized.slug.slice(1))).last_success_at = clock.now;
      byId(Number(normalized.slug.slice(1))).next_check_at = null;
      return { changed: true, movie: { canonical_slug: 'c-' + normalized.slug } };
    },
    recordNotFound: async (id, gap) => {
      const r = byId(id);
      r.not_found_count += 1;
      if (r.first_nf == null) { r.first_nf = clock.now; return { confirmed: false }; }
      return { confirmed: clock.now - r.first_nf >= gap };
    },
    listControls: async () => [{ provider_slug: 's299' }],
    deletionsToday: async () => 0,
    retire: async (movieId, ids) => {
      for (const id of ids) byId(id).last_success_at = Infinity;
      return { slug: 'slug-' + movieId, marked: ids, deleted: false, capped: false };
    },
    defer: async (id, ms) => { byId(id).next_check_at = clock.now + ms; },
    countDeferred: async () => rows.filter((r) => r.next_check_at > clock.now).length,
    countNoSource: async () => 0,
    countUnseen: async () => 0
  };
  const provider = {
    name: 'kkphim',
    detail: async (slug) => {
      checked.push(slug);
      if (bad.has(slug)) throw failure();
      return { normalized: { slug } };
    }
  };
  const cycle = (mode) => refreshStaleSources({ mode, providers: [provider], deps, settings: cycleSettings, log: quiet });
  return { clock, cycle, checked, rows };
}

const notFound = () => Object.assign(new Error('nf'), { status: 404 });
const transient = () => Object.assign(new Error('HTTP 503'), { status: 503 });

for (const [label, failure] of [['404', notFound], ['transient error', transient]]) {
  test('failing sources at the head of the queue do not block the rest (' + label + ')', async () => {
    const sim = simulation({ failure });
    const perCycle = [];
    for (let i = 0; i < 3; i += 1) {
      const before = sim.checked.length;
      await sim.cycle('dry-run');
      perCycle.push(sim.checked.slice(before));
      sim.clock.now += 15 * MIN;
    }
    assert.equal(perCycle[0].length, 150);
    assert.equal(perCycle[1].length, 150);
    assert.equal(new Set([...perCycle[0], ...perCycle[1]]).size, 300, 'cycle 2 must check other rows than cycle 1');
    assert.equal(new Set(sim.checked).size, sim.checked.length, 'no row checked twice in 3 cycles');
    assert.equal(new Set(sim.checked).size, 300);
  });
}

test('the confirm gap outlasts a round of the backfill over the longest list', () => {
  const pages = 3400; // NguonC, 2026-12-29
  const walkDays = pages / (config.backfillPagesPerRun * DAY / config.syncIntervalMs);
  assert.ok(NOT_FOUND_MIN_GAP_MS / DAY > (config.sweepCycleDays + walkDays) * 1.25, 'failed pages and new titles make it longer');
});

test('404 sources come back after the confirm gap and are marked in apply mode', async () => {
  const sim = simulation({ failure: notFound });
  await sim.cycle('dry-run');
  sim.clock.now += NOT_FOUND_RECHECK_MS;
  const stats = await sim.cycle('apply');
  assert.equal(stats.notFound, 150);
  assert.equal(stats.wouldMark, 150);
  assert.equal(stats.marked, 150);
});
