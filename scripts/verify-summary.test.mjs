// scripts/verify.sh's $GITHUB_STEP_SUMMARY table. verify.sh runs from a throwaway git repo holding
// only scripts/ (clean tree, so `--changed --ci` runs whitespace and coverage and skips the rest),
// with a fake `node` on PATH: coverage, the only check that runs node there, does what the test says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));

function sandbox(fakeNode) {
  const dir = mkdtempSync(path.join(tmpdir(), 'verify-summary-test-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(path.join(dir, 'bin'));
  cpSync(SCRIPTS, path.join(repo, 'scripts'), { recursive: true });
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@invalid', ...args], { cwd: repo });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'snapshot');
  writeFileSync(path.join(dir, 'bin', 'node'), '#!/usr/bin/env bash\n' + fakeNode + '\n');
  chmodSync(path.join(dir, 'bin', 'node'), 0o755);
  const summary = path.join(dir, 'summary.md');
  return {
    dir,
    repo,
    summary,
    read: () => (existsSync(summary) ? readFileSync(summary, 'utf8') : ''),
    args: [path.join(repo, 'scripts', 'verify.sh'), '--changed', '--ci'],
    env: {
      ...process.env,
      PATH: path.join(dir, 'bin') + ':' + process.env.PATH,
      GITHUB_STEP_SUMMARY: summary,
      VERIFY_LOG_DIR: path.join(dir, 'logs')
    }
  };
}

test('a finished run writes the table, the failed log (pipes escaped) and the totals', () => {
  const box = sandbox('echo "frontend: total 70.00% (baseline 80.00%) | DROP > 0.5"; exit 1');
  try {
    const result = spawnSync('bash', box.args, { env: box.env, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const md = box.read();
    assert.match(md, /^\| Check \| Result \| Time \| Note \|$/m);
    assert.match(md, /^\| `whitespace` \| PASS \| \d+s \|/m);
    assert.match(md, /^\| `coverage` \| \*\*FAIL\*\* \| \d+s \| log below \|$/m);
    assert.match(md, /^\| `shell` \| SKIP \| {2}\| no shell script changes \|$/m);
    assert.match(md, /<summary><code>coverage<\/code> failed: last 30 log lines<\/summary>/);
    assert.match(md, /^- frontend: total 70\.00% \(baseline 80\.00%\) \\\| DROP > 0\.5$/m);
    assert.match(md, /\*\*1 passed, 1 failed, 0 warnings\*\*/);
    assert.doesNotMatch(md, /RUNNING/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// A step timeout signals only the step's top shell (SIGINT), never its children, and kills it about
// 5 s later (ci-trial run 2026-12-16): the table written so far must already name the check that hung.
test('a step timeout still leaves the table, naming the check that was running', async () => {
  const box = sandbox('exec sleep 30');
  const child = spawn('bash', box.args, { env: box.env, detached: true, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  try {
    const deadline = Date.now() + 15_000;
    while (!/`coverage` \| \*\*RUNNING\*\*/.test(box.read()) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    process.kill(child.pid, 'SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 500));
    process.kill(child.pid, 'SIGKILL');
    await exited;
    const md = box.read();
    assert.match(md, /^\| `whitespace` \| PASS \| \d+s \|/m, md);
    assert.match(md, /^\| `coverage` \| \*\*RUNNING\*\* \|/m, md);
    assert.doesNotMatch(md, /passed, .* failed/);
  } finally {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is already gone */ }
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('--changed: a workflow file alone runs the script tests, which read it', () => {
  const box = sandbox('exit 0');
  try {
    mkdirSync(path.join(box.repo, '.github/workflows'), { recursive: true });
    writeFileSync(path.join(box.repo, '.github/workflows/deploy.yml'), 'name: deploy\n');
    const result = spawnSync('bash', box.args, { env: box.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(box.read(), /^\| `scripts` \| PASS \|/m);
    assert.match(box.read(), /^\| `shell` \| SKIP \|/m);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
