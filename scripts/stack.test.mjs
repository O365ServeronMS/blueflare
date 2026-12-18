// scripts/lib/stack.sh rev helpers that scripts/rollback.sh records the running rev with:
// oldest_rev against a throwaway git repo, img_rev against a fake `docker`. Each case runs in a
// bash child under `set -euo pipefail`, as the scripts do.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'stack.sh');
let dir;
const revs = {};

function git(...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

// History: a <- b <- c on main, and d on a branch off a (diverged from b and c).
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'stack-test-'));
  git('init', '-q', '-b', 'main');
  const commit = (name) => {
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', name);
    revs[name] = git('rev-parse', 'HEAD');
  };
  commit('a'); commit('b'); commit('c');
  git('checkout', '-q', '-b', 'side', revs.a);
  commit('d');
});
after(() => rmSync(dir, { recursive: true, force: true }));

function bash(script, env = {}) {
  const r = spawnSync('bash', ['-c', `set -euo pipefail; source "${LIB}"; ROOT="${dir}"; ${script}`], {
    encoding: 'utf8', env: { ...process.env, ...env },
  });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr };
}

const oldest = (...names) => bash(`oldest_rev ${names.map((n) => `'${revs[n] ?? n}'`).join(' ')}`);

test('oldest_rev picks the ancestor of all, in any order', () => {
  assert.deepEqual(oldest('c', 'a', 'b'), { status: 0, out: revs.a, err: '' });
  assert.equal(oldest('b', 'c').out, revs.b);
  assert.equal(oldest('c').out, revs.c);
  assert.equal(oldest('c', 'c').out, revs.c);
});

test('oldest_rev is empty, not a failure, when it cannot tell', () => {
  for (const args of [[], [''], ['c', ''], ['c', '0123456789abcdef0123456789abcdef01234567'], ['c', 'd'], ['d', 'b']]) {
    const r = oldest(...args);
    assert.equal(r.status, 0, `${args}: ${r.err}`);
    assert.equal(r.out, '', `${args}`);
  }
});

function imgRev(label, exit = 0) {
  const bin = mkdtempSync(path.join(tmpdir(), 'stack-docker-'));
  try {
    const fake = path.join(bin, 'docker');
    writeFileSync(fake, `#!/usr/bin/env bash\nprintf '%s\\n' '${label}'\nexit ${exit}\n`);
    chmodSync(fake, 0o755);
    return bash('img_rev blueflare-api:prev; echo "rc=$?"', { PATH: `${bin}:${process.env.PATH}` });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test('img_rev prints a full sha label and nothing for anything else', () => {
  const sha = 'bc36dbd7b13706b025adea34763988f5f6e06651';
  assert.equal(imgRev(sha).out, `${sha}\nrc=0`);
  assert.equal(imgRev('unknown').out, 'rc=0');
  assert.equal(imgRev('<no value>').out, 'rc=0');
  assert.equal(imgRev('', 1).out, 'rc=0');
});
