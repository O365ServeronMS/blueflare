// infra/scripts/apply-env.sh against a fake docker and curl and a throwaway stack directory: what stops it
// before a container is touched, and that a worker which cannot start is not reported as OK.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../infra/scripts/apply-env.sh');
const TOKEN = '0123456789abcdef0123456789abcdef';
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();

// $FAKE holds: config.json (what compose resolves), started, beat, and crash-loop (every look finds one
// more restart).
const FAKE_DOCKER = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$FAKE/calls"
case "$*" in
  *'config --format json') cat "$FAKE/config.json" ;;
  *StartedAt*) cat "$FAKE/started" ;;
  *RestartCount*) [[ -f $FAKE/crash-loop ]] && echo x >>"$FAKE/crash-loop"; grep -c x "$FAKE/crash-loop" 2>/dev/null || echo 0 ;;
esac
exit 0
`;
const FAKE_CURL = `#!/usr/bin/env bash
case "$*" in
  *revalidate*) printf 200 ;;
  */api/health*) printf '{"status":"ok","worker":{"ok":true,"heartbeat":{"updated_at":"%s"}}}' "$(cat "$FAKE/beat")" ;;
esac
`;

let work;
before(() => {
  work = mkdtempSync(path.join(tmpdir(), 'apply-env-test-'));
  mkdirSync(path.join(work, 'bin'));
  for (const [name, body] of [['docker', FAKE_DOCKER], ['curl', FAKE_CURL], ['sleep', '#!/bin/sh\n']]) {
    writeFileSync(path.join(work, 'bin', name), body);
    chmodSync(path.join(work, 'bin', name), 0o755);
  }
});
after(() => rmSync(work, { recursive: true, force: true }));

function apply({ worker = {}, started = minutesAgo(1), beat = minutesAgo(0), crashLoop = false } = {}) {
  const [stack, fake] = ['stack', 'fake'].map((name) => path.join(work, name));
  for (const dir of [stack, fake]) { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir); }
  writeFileSync(path.join(stack, '.env.example'), 'POSTGRES_PASSWORD=\n');
  writeFileSync(path.join(stack, '.env'), 'POSTGRES_PASSWORD=abc\nIMAGE_SIGNING_SECRET=x\nFRONTEND_REVALIDATE_SECRET=x\n');
  writeFileSync(path.join(fake, 'config.json'), JSON.stringify({ services: { worker: { environment: worker } } }));
  writeFileSync(path.join(fake, 'started'), started);
  writeFileSync(path.join(fake, 'beat'), beat);
  if (crashLoop) writeFileSync(path.join(fake, 'crash-loop'), '');
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8', timeout: 60_000,
    env: { PATH: path.join(work, 'bin') + ':' + process.env.PATH, HOME: work, BLUEFLARE_STACK_DIR: stack, FAKE: fake }
  });
  const calls = existsSync(path.join(fake, 'calls')) ? readFileSync(path.join(fake, 'calls'), 'utf8') : '';
  return { status: r.status, out: r.stdout + r.stderr, recreated: / up -d /.test(calls) };
}

test('a worker that reported since it started passes, in both modes', () => {
  for (const [worker, mode] of [[{}, 'internal'], [{ WORKER_ORCHESTRATOR: '', WORKER_CONTROL_TOKEN: '' }, 'internal'], [{ WORKER_ORCHESTRATOR: 'n8n', WORKER_CONTROL_TOKEN: TOKEN }, 'n8n']]) {
    const r = apply({ worker });
    assert.equal(r.status, 0, r.out);
    assert.ok(r.recreated);
    assert.match(r.out, new RegExp(`the worker reports \\(${mode} mode\\)`));
  }
});

test('an orchestrator setting the worker would refuse stops it before any container is touched', () => {
  for (const worker of [{ WORKER_ORCHESTRATOR: 'N8N', WORKER_CONTROL_TOKEN: TOKEN }, { WORKER_ORCHESTRATOR: 'n8n' }, { WORKER_ORCHESTRATOR: 'n8n', WORKER_CONTROL_TOKEN: 'short-secret' }]) {
    const r = apply({ worker });
    assert.notEqual(r.status, 0, JSON.stringify(worker));
    assert.match(r.out, /FAIL: WORKER_ORCHESTRATOR/);
    assert.ok(!r.recreated);
    assert.ok(!r.out.includes('short-secret'));
  }
});

test('a heartbeat from before the worker started is not its own', () => {
  const r = apply({ beat: minutesAgo(5) });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /wrote no heartbeat since it started/);
});

test('a worker that keeps restarting fails at once, whatever the health endpoint says', () => {
  const r = apply({ crashLoop: true, started: minutesAgo(0) });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /the worker keeps restarting/);
});
