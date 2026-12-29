// When scripts/deploy.sh and scripts/rollback.sh touch n8n: the real scripts in a throwaway git repo
// with its own stack directory, against a fake docker and curl that record every call. Nothing here
// reaches the live stack.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = 'infra/n8n/workflows/blueflare-sync-cycle.json';
const IMPORT = 'import:workflow --input=/workflows/blueflare-sync-cycle.json';
const PUBLISH = 'publish:workflow --id=blueflare-sync-cycle';

// State files in $FAKE: n8n-id (the container exists), n8n-volume (its creation time), worker-mode, rev-<tag> and
// rev-running-worker (a worker image is the rev it was built from; build, tag and recreate move them), and the faults
// worker-sick, n8n-sick, recreate-fails (after as many as it holds), pull-fails, n8n-up-fails, import-fails. cycle: what the worker answers
// about its open cycle, one line per question (a phase name; empty or no line: none open; `down`: no answer).
const FAKE_DOCKER = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$FAKE/calls"
last=\${!#}
worker_rev() { case $1 in sha256:*built) ;; sha256:*) grep -qsxF "\${1#sha256:}" "$FAKE"/rev-{latest,prev,running,undone} && echo "\${1#sha256:}" ;; blueflare-worker:*) cat "$FAKE/rev-\${1#*:}" 2>/dev/null ;; esac; }
case "$1 $2" in
  "inspect --format")
    if [[ $last == blueflare-n8n ]]; then
      [[ -f $FAKE/n8n-id ]] || exit 1
      [[ $3 == '{{.State.Status}}'* && -f $FAKE/n8n-sick ]] && { echo running/unhealthy/0; exit; }
      case $3 in '{{.Id}}') cat "$FAKE/n8n-id"; exit ;; '{{.State.Running}}') echo true; exit ;; '{{.Config.Image}}') echo n8nio/n8n:test; exit ;; *Mounts*) echo blueflare_n8n-data; exit ;; esac
    fi
    case $3 in
      '{{.State.Status}}'*) if [[ $last == blueflare-worker && -f $FAKE/worker-sick ]]; then echo running/unhealthy/0; else echo running/healthy/0; fi ;;
      '{{.Image}}') if [[ $last == blueflare-worker ]]; then echo "sha256:$(cat "$FAKE/rev-running-worker")"; else echo sha256:111111111111built; fi ;;
      *revision*) if [[ $last == blueflare-worker ]]; then cat "$FAKE/rev-running-worker"; fi ;;
    esac ;;
  "volume inspect") echo "blueflare_n8n-data@$(cat "$FAKE/n8n-volume" 2>/dev/null)" ;;
  "image inspect")
    rev=$(worker_rev "$last")
    [[ -n $rev || $last == *built || ! $last =~ ^(blueflare-worker|sha256): ]] || exit 1
    case "$*" in
      *revision*) echo "$rev" ;;
      *) echo "sha256:\${rev:-111111111111built}" ;;
    esac ;;
  "tag "*) if [[ $3 == blueflare-worker:* ]]; then rev=$(worker_rev "$2"); echo "$rev" >"$FAKE/rev-\${3#*:}"; fi ;;
  "rmi blueflare-worker:"*) rm "$FAKE/rev-\${2#*:}" ;;
  "compose --project-directory") [[ ! -f $FAKE/pull-fails ]]; exit ;;
  "compose build") [[ " $* " == *" worker "* ]] && grep -oE '[0-9a-f]{40}' <<<"$*" >"$FAKE/rev-latest"; exit 0 ;;
  "compose up")
    if [[ $* == *--force-recreate* && -f $FAKE/recreate-fails ]]; then
      left=$(cat "$FAKE/recreate-fails"); (( left > 0 )) || exit 1; echo $((left - 1)) >"$FAKE/recreate-fails"
    fi
    [[ $* == *--force-recreate*worker* ]] && cp "$FAKE/rev-latest" "$FAKE/rev-running-worker"
    if [[ $last == n8n ]]; then
      [[ -f $FAKE/n8n-up-fails ]] && { echo "port is already allocated" >&2; exit 1; }
      echo "id-$RANDOM" >"$FAKE/n8n-id"
    fi
    exit 0 ;;
  "exec blueflare-worker")
    if [[ $3 == node ]]; then
      phase=$(head -n 1 "$FAKE/cycle" 2>/dev/null); sed -i 1d "$FAKE/cycle" 2>/dev/null
      [[ $phase == down ]] && exit 1
      echo "$phase"; exit 0
    fi
    cat "$FAKE/worker-mode" 2>/dev/null || exit 1 ;;
  "run --rm")
    if [[ $* == *import:workflow* ]]; then
      [[ -f $FAKE/import-fails ]] && { echo "no such table"; exit 1; }
      echo "Successfully imported 1 workflow."
    fi ;;
esac
exit 0
`;
const FAKE_CURL = `#!/usr/bin/env bash
case "$*" in
  *revalidate*) printf 401 ;;
  *http_code*) printf 200 ;;
  */api/list*) echo '{"data":{"items":[{"slug":"x"}]}}' ;;
  *127.0.0.1:3100*) [[ -f $FAKE/page-broken ]] && echo '<title>Blueflare</title>' || echo '<h1>x</h1><a href="/movie/x">' ;;
  *) echo '{"movie":{}}' ;;
esac
`;

let work, repo, stack, fake, bin;
const inRepo = (...parts) => path.join(repo, ...parts);

function git(...args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
function commit(message) {
  writeFileSync(inRepo('notes.md'), message + ' ' + Math.random()); // never an empty diff
  git('add', '-A');
  git('commit', '-q', '-m', message);
  git('push', '-q', 'origin', 'main');
  return git('rev-parse', 'HEAD');
}

before(() => {
  work = mkdtempSync(path.join(tmpdir(), 'deploy-n8n-test-'));
  [repo, stack, fake, bin] = ['repo', 'stack', 'fake', 'bin'].map((name) => path.join(work, name));
  for (const dir of [bin, inRepo('backend/src'), path.join(work, 'origin.git')]) mkdirSync(dir, { recursive: true });
  for (const dir of ['scripts', 'infra']) cpSync(path.join(SOURCE, dir), inRepo(dir), { recursive: true });
  cpSync(path.join(SOURCE, 'backend/.env.example'), inRepo('backend/.env.example'));
  for (const [name, body] of [['docker', FAKE_DOCKER], ['curl', FAKE_CURL], ['sleep', '#!/bin/sh\n']]) {
    writeFileSync(path.join(bin, name), body);
    chmodSync(path.join(bin, name), 0o755);
  }
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(work, 'origin.git')]);
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@t'], ['commit.gpgsign', 'false']]) git('config', key, value);
  git('remote', 'add', 'origin', path.join(work, 'origin.git'));
});
after(() => rmSync(work, { recursive: true, force: true }));

/** A stack where `rev` is deployed; `live`: with the current stack files and a running n8n. */
function deployed(rev, { live = true, imported = live } = {}) {
  for (const dir of [stack, fake]) { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir); }
  mkdirSync(path.join(stack, 'deploy'));
  const keys = readFileSync(inRepo('backend/.env.example'), 'utf8').match(/^[A-Z][A-Z_0-9]*=/gm);
  writeFileSync(path.join(stack, '.env'), keys.map((key) => key + 'x\n').join(''));
  writeFileSync(path.join(stack, '.last-deploy'), `rev=${rev}\nprev_rev=\nservices=worker\nat=\n`);
  for (const name of ['rev-latest', 'rev-running-worker']) fault(name, rev);
  if (!live) return;
  cpSync(inRepo('infra/compose.yml'), path.join(stack, 'compose.yml'));
  writeFileSync(path.join(fake, 'n8n-id'), 'id-before');
  writeFileSync(path.join(fake, 'worker-mode'), 'n8n');
  if (imported) writeFileSync(path.join(stack, '.n8n-workflows'), sh('n8n_state').stdout);
}
const fault = (name, body = '') => writeFileSync(path.join(fake, name), body);
const fixed = (name) => rmSync(path.join(fake, name));
const env = (extra = {}) => ({ PATH: bin + ':' + process.env.PATH, HOME: work, BLUEFLARE_STACK_DIR: stack, BF_TEST_HEAVY_LOCK: path.join(work, 'heavy.lock'), FAKE: fake, ...extra });
const sh = (script) => spawnSync('bash', ['-c', `source scripts/lib/stack.sh; source scripts/lib/n8n.sh; ${script}`], { cwd: repo, encoding: 'utf8', env: env() });
function run(script, args, extra) {
  rmSync(path.join(fake, 'calls'), { force: true });
  const r = spawnSync('bash', ['scripts/' + script, ...args], { cwd: repo, encoding: 'utf8', env: env(extra), timeout: 60_000 });
  const calls = existsSync(path.join(fake, 'calls')) ? readFileSync(path.join(fake, 'calls'), 'utf8').trim().split('\n') : [];
  return { status: r.status, out: r.stdout + r.stderr, calls, cli: calls.filter((call) => call.startsWith('run ')).map((call) => call.split('n8nio/n8n:test ')[1]) };
}
const deploy = (args = [], extra = {}) => run('deploy.sh', ['--skip-ci', '--skip-tests', '--no-check', '--force', ...args], extra);
const state = () => readFileSync(path.join(stack, '.last-deploy'), 'utf8').match(/^rev=(.*)$/m)[1];
const marker = () => existsSync(path.join(stack, '.n8n-workflows'));
const owed = () => existsSync(path.join(stack, '.n8n-reconcile'));
const UP_N8N = 'compose up -d --no-build n8n';
const UNPUBLISH = 'unpublish:workflow --id=blueflare-sync-cycle';
function editCompose() {
  writeFileSync(inRepo('infra/compose.yml'), readFileSync(inRepo('infra/compose.yml'), 'utf8') + '# ' + Math.random() + '\n');
  return commit('compose');
}
/** Commit an edit of the workflow (its hash changes, not its id). */
function editWorkflow() {
  const json = JSON.parse(readFileSync(inRepo(WORKFLOW), 'utf8'));
  json.meta = { edit: Number(json.meta?.edit ?? 0) + 1 };
  writeFileSync(inRepo(WORKFLOW), JSON.stringify(json));
  return commit('workflow');
}
function editWorker() {
  writeFileSync(inRepo('backend/src/x.js'), String(Math.random()));
}

test('only a workflow changed: copied to the stack, imported and published, no container touched', () => {
  const base = commit('base');
  deployed(base);
  const head = editWorkflow();
  const r = deploy();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.cli, [IMPORT, PUBLISH]);
  assert.ok(!r.calls.some((call) => /^compose (up|build|pull)/.test(call)), r.calls.join('\n'));
  assert.deepEqual(readFileSync(path.join(stack, 'deploy/n8n/workflows/blueflare-sync-cycle.json')), readFileSync(inRepo(WORKFLOW)));
  assert.equal(state(), head);
  // The next deploy finds them imported.
  commit('docs');
  const again = deploy();
  assert.equal(again.status, 0, again.out);
  assert.deepEqual(again.cli, []);
});

test('DEPLOY_N8N_PUBLISH=0 imports without publishing, and warns when that stops a live schedule', () => {
  deployed(git('rev-parse', 'HEAD'));
  editWorkflow();
  const r = deploy([], { DEPLOY_N8N_PUBLISH: '0' });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.cli, [IMPORT]);
  assert.match(r.out, /WARNING DEPLOY_N8N_PUBLISH=0 .* stops the live schedule/);
});

test('--dry-run prints the plan and runs nothing', () => {
  deployed(git('rev-parse', 'HEAD'));
  const before = state();
  editWorkflow();
  const r = deploy(['--dry-run']);
  assert.equal(r.status, 0, r.out);
  assert.ok(r.out.includes('WOULD RUN n8n ' + IMPORT + '\nWOULD RUN n8n ' + PUBLISH), r.out);
  assert.match(r.out, /WOULD UPDATE: .*n8n\/workflows\/blueflare-sync-cycle\.json/);
  assert.deepEqual(r.cli, []);
  assert.ok(!r.calls.some((call) => call.startsWith('compose')), r.calls.join('\n'));
  assert.ok(!existsSync(path.join(stack, 'deploy/n8n')));
  assert.equal(state(), before);
});

test('first deploy: pull first, n8n only after the health gate, import only once n8n is healthy', () => {
  deployed(git('rev-parse', 'HEAD'), { live: false });
  editWorker();
  const head = commit('worker');
  const r = deploy([], { DEPLOY_N8N_PUBLISH: '0' });
  assert.equal(r.status, 0, r.out);
  const at = (pattern) => { const index = r.calls.findIndex((call) => pattern.test(call)); assert.ok(index >= 0, pattern + '\n' + r.calls.join('\n')); return index; };
  const order = [/^compose .*pull .*n8n$/, /^compose build/, /^compose up -d --no-build postgres /, /State\.Status.*blueflare-worker$/, /^compose up -d --no-build n8n$/, /State\.Status.*blueflare-n8n$/, /^run .*import:workflow/].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), r.calls.join('\n'));
  assert.deepEqual(r.cli, [IMPORT]);
  assert.equal(state(), head);
  assert.ok(marker());
  assert.ok(!owed());
});

test('the worker is replaced only once its open cycle has ended', () => {
  const asks = (calls) => calls.filter((call) => call.startsWith('exec blueflare-worker node'));
  const RECREATE = /^compose up .*--force-recreate .*worker/;
  deployed(git('rev-parse', 'HEAD'));
  editWorker();
  commit('worker');
  fault('cycle', 'stale-sources\nend\n\n');
  const r = deploy();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /cycle is open \(at stale-sources\)/);
  assert.equal(asks(r.calls).length, 3);
  assert.ok(r.calls.findLastIndex((call) => call.startsWith('exec blueflare-worker node')) < r.calls.findIndex((call) => RECREATE.test(call)), r.calls.join('\n'));

  // A worker that does not answer (or answers no more) holds nothing up.
  deployed(git('rev-parse', 'HEAD'));
  editWorker();
  commit('worker again');
  fault('cycle', 'backfill\ndown\n');
  const down = deploy();
  assert.equal(down.status, 0, down.out);
  assert.match(down.out, /WARNING the worker does not say whether a cycle is open/);
  assert.ok(down.calls.some((call) => RECREATE.test(call)));

  // Nor does a cycle that does not end in time; and a worker in internal mode is not asked.
  fault('cycle', 'review-summaries\n'.repeat(1000));
  const late = sh('wait_cycle_end 1');
  assert.equal(late.status, 0, late.stderr);
  assert.match(late.stdout, /WARNING the cycle is still open \(at review-summaries\) after 1 s/);
  fault('worker-mode', 'internal');
  assert.equal(sh('wait_cycle_end').stdout, '');
});

test('a compose.yml change reconciles every service the file defines', () => {
  const compose = readFileSync(inRepo('infra/compose.yml'), 'utf8');
  const defined = compose.split(/^services:$/m)[1].split(/^\S/m)[0].match(/^ {2}[a-z0-9-]+(?=:$)/gm).map((line) => line.trim());
  deployed(git('rev-parse', 'HEAD'));
  editCompose();
  const { calls } = deploy();
  const up = calls.filter((call) => call.startsWith('compose up -d --no-build ')).flatMap((call) => call.split(' ').slice(4));
  // image-cache-init is a dependency of the api.
  assert.deepEqual([...up, 'image-cache-init'].sort(), defined.sort());
});

test('n8n is no part of the health gate: sick or unable to start, it fails the script and rolls nothing back', () => {
  for (const [name, message, commands] of [['n8n-sick', /n8n import failed/, []], ['n8n-up-fails', /n8n did not start/, [/docker compose up -d --no-build n8n/]]]) {
    deployed(git('rev-parse', 'HEAD'));
    editWorker();
    const head = editCompose();
    fault(name);
    const r = deploy();
    assert.notEqual(r.status, 0, name);
    assert.match(r.out, message);
    for (const command of commands) assert.match(r.out, command);
    assert.doesNotMatch(r.out, /back on their previous images/);
    assert.equal(state(), head);
    assert.equal(readFileSync(path.join(fake, 'rev-latest'), 'utf8').trim(), head, 'the new worker stays');
    assert.deepEqual(r.cli, []);
    // The same HEAD again: only the n8n part.
    fixed(name);
    const recorded = readFileSync(path.join(stack, '.last-deploy'), 'utf8');
    const again = deploy();
    assert.deepEqual([again.status, ...again.cli], [0, IMPORT, PUBLISH], again.out);
    assert.ok(!again.calls.some((call) => /^compose (build|up .*(api|worker))/.test(call)), again.calls.join('\n'));
    assert.equal(readFileSync(path.join(stack, '.last-deploy'), 'utf8'), recorded, 'rollback.sh still finds what the deploy rebuilt');
    assert.match(deploy().out, /is already deployed\n$/);
  }
});

test('a failed pull of the n8n image leaves the stack as it was, and the next deploy reconciles n8n', () => {
  deployed(git('rev-parse', 'HEAD'));
  const composeBefore = readFileSync(path.join(stack, 'compose.yml'), 'utf8');
  const before = state();
  const head = editCompose();
  fault('pull-fails');
  const r = deploy();
  assert.notEqual(r.status, 0);
  assert.match(r.out, /pulling the n8n image failed; nothing was changed/);
  assert.ok(r.calls.some((call) => call.includes(`--project-directory ${stack} -f ${inRepo('infra/compose.yml')} pull`)), r.calls.join('\n'));
  assert.equal(readFileSync(path.join(stack, 'compose.yml'), 'utf8'), composeBefore);
  assert.ok(!existsSync(path.join(stack, 'deploy/n8n')));
  assert.ok(!r.calls.some((call) => /^compose (up|build)/.test(call)));
  assert.equal(state(), before);
  fixed('pull-fails');
  const again = deploy();
  assert.equal(again.status, 0, again.out);
  assert.ok(again.calls.includes(UP_N8N));
  assert.equal(state(), head);
});

test('a deploy that fails after the sync still owes n8n its new compose.yml', () => {
  deployed(git('rev-parse', 'HEAD'));
  editWorker();
  editCompose();
  fault('worker-sick');
  const r = deploy();
  assert.notEqual(r.status, 0);
  assert.ok(!r.calls.includes(UP_N8N));
  assert.ok(owed());
  fixed('worker-sick');
  const again = deploy(); // the stack's compose.yml is current by now
  assert.equal(again.status, 0, again.out);
  assert.ok(again.calls.includes(UP_N8N));
  assert.ok(!owed());
});

test('the workflows are not imported for a worker that runs other code', () => {
  const old = git('rev-parse', 'HEAD');
  deployed(old);
  editWorker();
  editWorkflow();
  const named = deploy(['frontend']);
  assert.equal(named.status, 0, named.out);
  assert.match(named.out, /the worker does not run HEAD's code/);
  assert.deepEqual(named.cli, []);
  // The same HEAD without a name: the worker is what it still lacks.
  const rest = deploy();
  assert.match(rest.calls.find((call) => call.startsWith('compose build')), / worker$/);
  assert.deepEqual(rest.cli, [IMPORT, PUBLISH]);
});

test('nor for a worker whose new image was built but never started', () => {
  deployed(git('rev-parse', 'HEAD'));
  editWorker();
  fault('rev-latest', editWorkflow());
  const r = deploy(['frontend']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /the worker does not run HEAD's code/);
  assert.deepEqual(r.cli, []);
});

test('an n8n volume created again outside a deploy gets the workflows on the next one', () => {
  deployed(git('rev-parse', 'HEAD'));
  assert.match(deploy().out, /is already deployed\n$/);
  fault('n8n-volume', 'later');
  const r = deploy();
  assert.deepEqual([r.status, ...r.cli], [0, IMPORT, PUBLISH], r.out);
  assert.match(deploy().out, /is already deployed\n$/);
});

test('the worker fails its health gate: rolled back, and n8n keeps the workflow of the old worker', () => {
  deployed(git('rev-parse', 'HEAD'));
  const before = state();
  editWorker();
  editWorkflow();
  fault('worker-sick');
  const r = deploy();
  assert.notEqual(r.status, 0);
  assert.match(r.out, /putting api worker back on their previous images/);
  assert.deepEqual(r.cli, []);
  assert.equal(state(), before);
  // The fixed redeploy imports, although the stack already holds the new file.
  fixed('worker-sick');
  const again = deploy();
  assert.deepEqual([again.status, ...again.cli], [0, IMPORT, PUBLISH], again.out);
});

test('the rollback goes back to healthy code wherever an earlier deploy was cut off', () => {
  const good = git('rev-parse', 'HEAD');
  editWorker();
  const cut = commit('cut off');
  const cases = {
    'after the build': { running: good, latest: cut, prev: good },
    'after the build, before the tags': { running: good, latest: cut, prev: git('rev-parse', good + '~1'), held: good },
    'after the recreate': { running: cut, latest: cut, prev: good },
    'in its own rollback, before the recreate': { running: cut, latest: good, prev: good },
    'after the recreate, of a version that a rollback had taken off': { running: cut, latest: cut, prev: good, off: cut },
  };
  for (const next of ['the same HEAD', 'a later HEAD']) {
    if (next === 'a later HEAD') { editWorker(); commit('later'); }
    for (const [name, { running, latest, prev, held, off }] of Object.entries(cases)) {
      deployed(good);
      if (off) for (const [file, text] of [['.last-deploy', `rev=${good}\nprev_rev=${off}\nservices=worker\nat=\n`], ['.deploy-hold', `rev=${off}\n`]]) writeFileSync(path.join(stack, file), text);
      for (const [file, rev] of [['rev-running-worker', running], ['rev-latest', latest], ['rev-prev', prev], ['rev-running', held]]) if (rev) fault(file, rev);
      fault('worker-sick');
      const r = deploy();
      assert.notEqual(r.status, 0);
      assert.equal(readFileSync(path.join(fake, 'rev-running-worker'), 'utf8').trim(), good, `${name}, then ${next}\n${r.out}`);
    }
  }
});

test('a recreate that fails before the health gate rolls back like a failed gate', () => {
  const good = git('rev-parse', 'HEAD');
  deployed(good);
  editWorker();
  const bad = commit('worker');
  fault('recreate-fails', '0');
  const r = deploy();
  assert.match(r.out, /putting api worker back on their previous images/, r.out);
  assert.ok([10, 11].includes(r.status), `status ${r.status}\n${r.out}`);
  for (const [tag, rev] of [['latest', good], ['undone', bad]]) assert.equal(readFileSync(path.join(fake, 'rev-' + tag), 'utf8').trim(), rev, tag);
  assert.equal(state(), good);
  assert.equal(readFileSync(path.join(stack, '.deploy-hold'), 'utf8'), `rev=${bad}\n`);
});

test('a recreate that fails during the rollback still reports the failed deploy', () => {
  deployed(git('rev-parse', 'HEAD'));
  const before = state();
  editWorker();
  commit('worker');
  fault('worker-sick');
  fault('recreate-fails', '1');
  const r = deploy();
  assert.notEqual(r.status, 0);
  assert.match(r.out, /recreate failed during the rollback/);
  assert.match(r.out, /:3200\/api\/health -> 200/, 'the smoke after the rollback ran');
  assert.match(r.out, /failed its health gate/);
  assert.equal(state(), before);
});

test('a failed import fails the deploy, keeps the services, says what to run, and is tried again', () => {
  deployed(git('rev-parse', 'HEAD'));
  editWorker();
  const head = editWorkflow();
  fault('import-fails');
  const r = deploy();
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.cli, [IMPORT], 'never publishes what was not imported');
  assert.match(r.out, /no such table/);
  for (const command of [IMPORT, PUBLISH, UNPUBLISH]) assert.ok(r.out.includes('    scripts/n8n-cli.sh ' + command + '\n'), r.out);
  assert.doesNotMatch(r.out, /back on their previous images/);
  assert.equal(state(), head);
  fixed('import-fails');
  const again = deploy(); // HEAD unchanged
  assert.deepEqual([again.status, ...again.cli], [0, IMPORT, PUBLISH], again.out);
});

test('rollback: a worker of another workflow version gets the workflow unpublished; the same version keeps it', () => {
  const old = git('rev-parse', 'HEAD');
  editWorker();
  const same = commit('worker only');
  deployed(same);
  fault('rev-prev', old);
  assert.deepEqual(run('rollback.sh', ['worker']).cli, [], 'same workflow at both revs');
  assert.ok(marker());

  deployed(editWorkflow());
  fault('rev-prev', same);
  const r = run('rollback.sh', ['worker']);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.cli, [UNPUBLISH]);
  assert.ok(!marker(), 'the next deploy imports again');
  assert.deepEqual(run('rollback.sh', ['--dry-run', 'worker']).cli, []);
});

test('rollback: the workflow is unpublished also when the health gate or the recreate fails', () => {
  const old = git('rev-parse', 'HEAD');
  editWorker();
  const head = editWorkflow();
  for (const name of ['worker-sick', 'recreate-fails']) {
    deployed(head);
    fault('rev-prev', old);
    fault(name);
    const r = run('rollback.sh', ['worker']);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /rollback failed its health gate/);
    assert.deepEqual(r.cli, [UNPUBLISH], name);
    assert.equal(state(), head);
    // .last-deploy still names HEAD: a deploy of it brings back what is missing, the worker or only its workflow.
    fixed(name);
    const again = deploy();
    assert.deepEqual(again.cli, [IMPORT, PUBLISH], again.out);
    assert.equal(readFileSync(path.join(fake, 'rev-running-worker'), 'utf8').trim(), head);
  }
});
