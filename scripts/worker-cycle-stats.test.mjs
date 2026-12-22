// scripts/worker-cycle-stats.mjs: what it reads off the worker log, and the comparison verdicts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeLog, compare, percentile } from './worker-cycle-stats.mjs';

const at = (minute) => new Date(Date.UTC(2026, 11, 20, 0, minute)).toISOString().replace('Z', '000000Z');
const out = [
  `${at(0)} [worker] nguonc head imported=0 skippedUnchanged=30 detailFailures=0 durationMs=100`,
  `${at(0)} [worker] resource invalidation changed=3 home precomputed`,
  `${at(0)} [worker] list snapshot gen=1797912325023074 ms=613 counts=search=41468`,
  `${at(15)} [worker] nguonc head imported=0 skippedUnchanged=30 detailFailures=0 durationMs=300`,
  `${at(15)} [worker] tmdb recommendations checked=1 ok=1 empty=0 not_found=0 error=0`
].join('\n');
const err = [
  `${at(1)} [worker] nguonc detail failed for phim-a Provider returned HTTP 404`,
  `${at(2)} [worker] nguonc detail failed for phim-b-2 Provider returned HTTP 500`,
  `${at(15)} [worker] no canonical changes; existing cache remains active`
].join('\n');

test('analyzeLog: cycles, gaps, durations per pass, warnings by kind', () => {
  assert.deepEqual(analyzeLog(out, err), {
    firstLineAt: '2026-12-20T00:00:00.000Z',
    cycles: 2,
    gapSeconds: { n: 1, p50: 900, p95: 900, max: 900 },
    passes: { 'list snapshot': { n: 1, p50: 613, p95: 613, max: 613 }, 'nguonc head': { n: 2, p50: 100, p95: 300, max: 300 } },
    warnings: { '[worker] nguonc detail failed for …': 2 }
  });
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([], 50), null);
});

test('compare: 5 % of the cycles, +10 % or +1 s per pass, new warnings, executions', () => {
  const base = {
    hours: 48, cycles: 192, passes: { fast: { n: 1, p95: 100 }, slow: { n: 1, p95: 20000 } }, warnings: { a: 1 },
    worker: { restarts: 0 }, health: { status: 'ok' }, hostAvailableMiB: 2900, n8n: null
  };
  assert.ok(compare(base, { ...base, cycles: 183, passes: { fast: { p95: 1100 }, slow: { p95: 22000 } }, n8n: { executions: { success: 99, error: 1 } } }).every(([ok]) => ok));
  const bad = compare(base, {
    ...base, cycles: 181, passes: { fast: { p95: 1101 } }, warnings: { b: 1 }, worker: { restarts: 1 }, health: { status: 'degraded' },
    hostAvailableMiB: 2000, n8n: { executions: { success: 98, error: 2 } }
  });
  assert.deepEqual(bad.map(([ok]) => ok), [false, false, null, false, false, false, false, false]);
});
