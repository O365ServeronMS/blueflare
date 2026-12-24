import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { REPORTS, compareSide, main, normalizeSummary, raiseSide } from './coverage-ratchet.mjs';

const summary = (total, files) => ({
  total: { lines: { total: 100, covered: total, pct: total } },
  ...Object.fromEntries(Object.entries(files).map(([file, pct]) => [file, { lines: { pct } }]))
});

function repo() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ratchet-'));
  const write = (side, data, mtime) => {
    const dir = path.join(root, REPORTS[side].reports);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'coverage-summary.json');
    writeFileSync(file, JSON.stringify(data));
    if (mtime) utimesSync(file, mtime / 1000, mtime / 1000);
  };
  const run = (...argv) => {
    const lines = [];
    const code = main([...argv, '--root', root], { log: (line) => lines.push(line) });
    return { code, out: lines.join('\n') };
  };
  return { root, write, run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('normalizeSummary makes absolute and package-relative keys repo-relative and drops Unknown', () => {
  const root = '/repo';
  const side = normalizeSummary({
    total: { lines: { pct: 71.234 } },
    '/repo/backend/src/a.js': { lines: { pct: 50 } },
    'src/b.js': { lines: { pct: 'Unknown' } },
    'lib/c.ts': { lines: { pct: 80 } }
  }, { root, sideDir: '/repo/backend' });
  assert.deepEqual(side, { total: 71.23, files: { 'backend/lib/c.ts': 80, 'backend/src/a.js': 50 } });
});

test('compareSide fails only on drops beyond 0.5 pt; new files are reported, removed ignored', () => {
  const baseline = { total: 70, files: { 'a.js': 50, 'b.js': 90, 'gone.js': 10 } };
  assert.deepEqual(compareSide('backend', baseline, { total: 69.5, files: { 'a.js': 49.5, 'b.js': 95 } }).failures, []);
  const result = compareSide('backend', baseline, { total: 69.4, files: { 'a.js': 49.4, 'b.js': 90, 'new.js': 12 } });
  assert.equal(result.failures.length, 2);
  assert.match(result.failures[0], /total 70% -> 69.4%/);
  assert.match(result.failures[1], /a\.js 50% -> 49.4%/);
  assert.deepEqual(result.newFiles, ['new.js 12%']);
});

test('raiseSide never lowers without allowDrop and refuses real drops', () => {
  const baseline = { total: 70, files: { 'a.js': 50, 'b.js': 60 } };
  const raised = raiseSide(baseline, { total: 72, files: { 'a.js': 49.8, 'b.js': 40, 'c.js': 5 } });
  assert.deepEqual(raised.side, { total: 72, files: { 'a.js': 50, 'b.js': 60, 'c.js': 5 } });
  assert.deepEqual(raised.refused, ['b.js 60% -> 40%']);
  const dropped = raiseSide(baseline, { total: 60, files: { 'b.js': 40 } }, { allowDrop: true });
  assert.deepEqual(dropped, { side: { total: 60, files: { 'b.js': 40 } }, refused: [] });
});

test('check passes with a notice when there is no baseline or no summary', () => {
  const r = repo();
  try {
    let result = r.run('check');
    assert.equal(result.code, 0);
    assert.match(result.out, /no coverage summary/);
    assert.match(result.out, /no coverage-baseline\.json/);
    r.write('backend', summary(50, { [path.join(r.root, 'backend/src/a.js')]: 50 }));
    result = r.run('check');
    assert.equal(result.code, 0);
  } finally {
    r.cleanup();
  }
});

test('update writes a baseline; check fails on a drop and skips a stale summary', () => {
  const r = repo();
  try {
    const file = path.join(r.root, 'backend/src/a.js');
    r.write('backend', summary(60, { [file]: 60 }));
    r.write('frontend', summary(40, { 'lib/x.ts': 40 }));
    assert.equal(r.run('update').code, 0);
    const baseline = JSON.parse(readFileSync(path.join(r.root, 'coverage-baseline.json'), 'utf8'));
    assert.deepEqual(baseline, {
      backend: { total: 60, files: { 'backend/src/a.js': 60 } },
      frontend: { total: 40, files: { 'frontend/lib/x.ts': 40 } }
    });

    r.write('backend', summary(58, { [file]: 58 }));
    let result = r.run('check');
    assert.equal(result.code, 1);
    assert.match(result.out, /DROP > 0.5 pt: backend total 60% -> 58%/);
    assert.match(result.out, /backend\/src\/a\.js 60% -> 58%/);

    // A summary written before this run started belongs to an earlier run: skipped.
    r.write('backend', summary(10, { [file]: 10 }), Date.now() - 60000);
    r.write('frontend', summary(40, { 'lib/x.ts': 40 }));
    result = r.run('check', '--since', String(Date.now() - 1000));
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /backend: coverage summary is older than this run/);

    // update refuses to lower a number unless --allow-drop.
    r.write('backend', summary(58, { [file]: 58 }));
    assert.equal(r.run('update').code, 1);
    assert.equal(r.run('update', '--allow-drop').code, 0);
    assert.equal(JSON.parse(readFileSync(path.join(r.root, 'coverage-baseline.json'), 'utf8')).backend.total, 58);
  } finally {
    r.cleanup();
  }
});

test('worker-cycle is a side of its own: each tier checks and updates only what it measured', () => {
  const r = repo();
  try {
    const file = path.join(r.root, 'backend/src/worker.js');
    const baseline = () => JSON.parse(readFileSync(path.join(r.root, 'coverage-baseline.json'), 'utf8'));
    r.write('backend', summary(60, { [file]: 0 }));
    r.write('worker-cycle', summary(84, { [file]: 84 }));
    assert.equal(r.run('update').code, 0);
    assert.deepEqual(baseline()['worker-cycle'], { total: 84, files: { 'backend/src/worker.js': 84 } });
    assert.equal(baseline().backend.files['backend/src/worker.js'], 0);

    r.write('worker-cycle', summary(70, { [file]: 70 }));
    const fast = r.run('check', '--sides', 'backend,frontend');
    assert.equal(fast.code, 0, fast.out);
    assert.doesNotMatch(fast.out, /worker-cycle/);
    const full = r.run('check', '--sides', 'worker-cycle');
    assert.equal(full.code, 1);
    assert.match(full.out, /worker-cycle total 84% -> 70%/);
    assert.doesNotMatch(full.out, /frontend/);

    r.write('backend', summary(65, { [file]: 0 }));
    assert.equal(r.run('update', '--sides', 'backend').code, 0);
    assert.deepEqual([baseline().backend.total, baseline()['worker-cycle'].total], [65, 84]);
    assert.throws(() => r.run('check', '--sides', 'worker'), /unknown side "worker"/);
  } finally {
    r.cleanup();
  }
});
