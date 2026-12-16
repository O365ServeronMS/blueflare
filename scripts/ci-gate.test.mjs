// scripts/lib/ci-gate.sh against a fake `gh` (no network). Each case runs the gate in a bash child
// under `set -euo pipefail`, as scripts/deploy.sh does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'ci-gate.sh');
const SHA = 'bc36dbd7b13706b025adea34763988f5f6e06651';
const OTHER = '0123456789abcdef0123456789abcdef01234567';
const URL = 'https://github.com/o/r/actions/runs/101';

// `run list` answers list.<n>.json for its n-th call (the last one repeats); list.exit forces a
// failure. `run view` answers view.json. Every call is appended to calls.log.
const FAKE_GH = `#!/usr/bin/env bash
d=$FAKE_GH_DIR
printf '%s\\n' "$*" >>"$d/calls.log"
if [[ $1 == run && $2 == list ]]; then
  if [[ -f $d/list.exit ]]; then echo "HTTP 502: Bad Gateway" >&2; exit "$(cat "$d/list.exit")"; fi
  n=$(( $(cat "$d/count" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$d/count"
  f=$d/list.$n.json
  [[ -f $f ]] || f=$(ls "$d"/list.*.json | sort -t. -k2 -n | tail -n 1)
  cat "$f"
elif [[ $1 == run && $2 == view ]]; then
  cat "$d/view.json"
fi
`;

const run = (over = {}) => ({
  databaseId: 101, status: 'completed', conclusion: 'success', url: URL,
  createdAt: '2026-12-16T03:18:38Z', headSha: SHA, event: 'push', ...over,
});

function gate({ lists = [[run()]], listExit, view, sha = SHA, tip = 1, dry = 0, env = {}, gh } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-gate-test-'));
  try {
    const fake = path.join(dir, 'gh');
    writeFileSync(fake, FAKE_GH);
    chmodSync(fake, 0o755);
    lists.forEach((body, i) =>
      writeFileSync(path.join(dir, `list.${i + 1}.json`), typeof body === 'string' ? body : JSON.stringify(body)));
    if (listExit !== undefined) writeFileSync(path.join(dir, 'list.exit'), String(listExit));
    if (view) writeFileSync(path.join(dir, 'view.json'), JSON.stringify(view));
    const script = `set -euo pipefail
source "$LIB"
if ci_gate "$SHA_ARG" "$TIP" "$DRY"; then echo "PASS|$CI_GATE_MSG"; else echo "FAIL|$CI_GATE_MSG"; fi`;
    const res = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        PATH: process.env.PATH, LIB, SHA_ARG: sha, TIP: String(tip), DRY: String(dry), FAKE_GH_DIR: dir,
        CI_GH: gh ?? fake, CI_POLL_SECONDS: '0', CI_NORUN_SECONDS: '0', CI_WAIT_SECONDS: '0', ...env,
      },
    });
    assert.equal(res.status, 0, `bash exited ${res.status}: ${res.stderr}`);
    const last = res.stdout.trim().split('\n').at(-1);
    const [verdict, ...msg] = last.split('|');
    const callsFile = path.join(dir, 'calls.log');
    const calls = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n') : [];
    return { verdict, msg: msg.join('|'), calls, stdout: res.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a successful run passes and reports its URL', () => {
  const r = gate();
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.msg, `CI success ${URL}`);
});

test('gh is asked about the full 40-character SHA, on main, for ci.yml', () => {
  const r = gate();
  assert.match(r.calls[0], new RegExp(`--commit ${SHA}`));
  assert.match(r.calls[0], /--branch main/);
  assert.match(r.calls[0], /--workflow ci\.yml/);
  assert.doesNotMatch(r.calls[0], /attempt/);
});

test('a short SHA is refused without calling gh', () => {
  const r = gate({ sha: 'bc36dbd' });
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.msg, /full 40-character SHA/);
  assert.equal(r.calls.length, 0);
});

test('a failed run blocks and names the failed jobs and the rerun command', () => {
  const r = gate({
    lists: [[run({ conclusion: 'failure' })]],
    view: { jobs: [{ name: 'fast-tier', conclusion: 'failure' }, { name: 'full-tier', conclusion: 'success' }] },
  });
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.msg, /CI failure for bc36dbd \(failed: fast-tier\)/);
  assert.match(r.msg, /gh run rerun 101 --failed/);
});

test('a cancelled run blocks', () => {
  const r = gate({ lists: [[run({ conclusion: 'cancelled' })]], view: { jobs: [] } });
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.msg, /^CI cancelled/);
});

test('a run in progress is polled until it succeeds', () => {
  const r = gate({
    lists: [[run({ status: 'in_progress', conclusion: '' })], [run({ status: 'in_progress', conclusion: '' })], [run()]],
    env: { CI_WAIT_SECONDS: '60' },
  });
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.calls.length, 3);
  assert.match(r.stdout, /CI in_progress, waiting/);
});

test('an unknown status keeps polling instead of failing', () => {
  const r = gate({ lists: [[run({ status: 'something_new', conclusion: '' })], [run()]], env: { CI_WAIT_SECONDS: '60' } });
  assert.equal(r.verdict, 'PASS');
});

test('a run still queued after CI_WAIT_SECONDS blocks', () => {
  const r = gate({ lists: [[run({ status: 'queued', conclusion: '' })]] });
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.msg, /CI still queued after 0s/);
});

test('no run at the tip of origin/main is waited for, then blocks', () => {
  // 2 s, not 1: $SECONDS is whole seconds, so "1 s elapsed" can come 0.1 s after the start.
  const r = gate({ lists: [[]], env: { CI_NORUN_SECONDS: '2', CI_POLL_SECONDS: '0.3' } });
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.msg, /no ci\.yml run for bc36dbd on main after 2s/);
  assert.ok(r.calls.length >= 2, `polled ${r.calls.length} times`);
});

test('a run that appears while waiting at the tip is used', () => {
  const r = gate({ lists: [[], [run()]], env: { CI_NORUN_SECONDS: '60' } });
  assert.equal(r.verdict, 'PASS');
});

test('no run for a commit below the tip blocks at once (pushed together with later commits)', () => {
  const r = gate({ lists: [[]], tip: 0, env: { CI_NORUN_SECONDS: '60' } });
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.msg, /no ci\.yml run of its own/);
  assert.equal(r.calls.length, 1);
});

test('a gh failure fails closed and points at --skip-ci', () => {
  const r = gate({ listExit: 1 });
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.msg, /cannot read the CI result.*HTTP 502.*--skip-ci/);
});

test('an unreadable answer fails closed', () => {
  for (const body of ['not json', '{"message":"Not Found"}']) {
    const r = gate({ lists: [body] });
    assert.equal(r.verdict, 'FAIL', body);
    assert.match(r.msg, /unreadable answer/, body);
  }
});

test('a missing gh fails closed', () => {
  const r = gate({ gh: '/nonexistent/gh' });
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.msg, /gh or jq is missing/);
});

test('the newest push or workflow_dispatch run of this exact SHA decides', () => {
  const newestPushPasses = gate({
    lists: [[
      run({ databaseId: 1, conclusion: 'failure', createdAt: '2026-12-16T03:00:00Z' }),
      run({ databaseId: 2, conclusion: 'failure', createdAt: '2026-12-16T05:00:00Z', event: 'pull_request' }),
      run({ databaseId: 3, conclusion: 'failure', createdAt: '2026-12-16T06:00:00Z', headSha: OTHER }),
      run({ databaseId: 4, createdAt: '2026-12-16T04:00:00Z' }),
    ]],
  });
  assert.equal(newestPushPasses.verdict, 'PASS');

  const newestDispatchFails = gate({
    lists: [[
      run({ databaseId: 1, createdAt: '2026-12-16T03:00:00Z' }),
      run({ databaseId: 2, conclusion: 'failure', createdAt: '2026-12-16T04:00:00Z', event: 'workflow_dispatch' }),
    ]],
    view: { jobs: [{ name: 'fast-tier', conclusion: 'failure' }] },
  });
  assert.equal(newestDispatchFails.verdict, 'FAIL');
});

// A concurrency group keeps one pending run: a newer run of the same SHA (by hand, or a re-run) cancels
// a pending one. The gate then fails closed on that cancelled run even though the push run passed,
// and its hint re-runs exactly the cancelled one.
test('a newest run cancelled by concurrency blocks, even after a green push run', () => {
  const r = gate({
    lists: [[
      run({ databaseId: 1, createdAt: '2026-12-16T03:00:00Z' }),
      run({ databaseId: 2, conclusion: 'cancelled', createdAt: '2026-12-16T03:05:00Z', event: 'workflow_dispatch' }),
    ]],
    view: { jobs: [] },
  });
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.msg, /^CI cancelled for bc36dbd: /);
  assert.match(r.msg, /gh run rerun 2 --failed/);
});

test('a dry run asks once and never waits', () => {
  const inProgress = gate({ lists: [[run({ status: 'in_progress', conclusion: '' })], [run()]], dry: 1, env: { CI_WAIT_SECONDS: '60' } });
  assert.equal(inProgress.verdict, 'PASS');
  assert.match(inProgress.msg, /would wait up to 60s for CI \(in_progress\)/);
  assert.equal(inProgress.calls.length, 1);

  const noRun = gate({ lists: [[]], dry: 1, env: { CI_NORUN_SECONDS: '60' } });
  assert.equal(noRun.verdict, 'PASS');
  assert.match(noRun.msg, /would wait up to 60s for the ci\.yml run/);

  const failed = gate({ lists: [[run({ conclusion: 'failure' })]], dry: 1, view: { jobs: [] } });
  assert.equal(failed.verdict, 'FAIL');
});
