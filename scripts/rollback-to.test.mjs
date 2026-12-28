// scripts/rollback.sh --to <release tag>: the real script against a fake docker that keeps image tags and
// containers as files, so each case can say exactly which image every tag names afterwards. An image without
// a tag is gone, as on the VPS.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROLLBACK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rollback.sh');
const SERVICES = ['frontend', 'api', 'worker', 'backup'];
const FAKE_DOCKER = `#!/usr/bin/env bash
last=\${!#}
image() { if [[ $1 == sha256:* ]]; then grep -qF "\${1#sha256:}" "$FAKE"/tags/* && echo "\${1#sha256:}"; else cat "$FAKE/tags/$1" 2>/dev/null; fi; }
case "$1 $2" in
  "image inspect")
    id=$(image "$last") || exit 1
    case "$*" in *revision*) ;; *Created*) echo 2026-12-28T00:00:00Z ;; *) echo "sha256:$id" ;; esac ;;
  "inspect --format")
    case $3 in
      '{{.Image}}') echo "sha256:$(cat "$FAKE/containers/$last")" ;;
      '{{.State.Status}}'*) if [[ -f $FAKE/sick ]]; then echo running/unhealthy/0; else echo running/healthy/0; fi ;;
      *) exit 1 ;;
    esac ;;
  "tag "*)
    if [[ -f $FAKE/cut-after ]]; then # the operator's connection drops after this many tags
      left=$(cat "$FAKE/cut-after"); (( left > 0 )) || exit 137; echo $((left - 1)) >"$FAKE/cut-after"
    fi
    id=$(image "$2") || exit 1; printf %s "$id" >"$FAKE/tags/$3" ;;
  "rmi "*) rm "$FAKE/tags/$2" ;;
  "compose up") [[ ! -f $FAKE/up-fails ]] || exit 1; for a in "$@"; do if [[ -f $FAKE/containers/blueflare-$a ]]; then cp "$FAKE/tags/blueflare-$a:latest" "$FAKE/containers/blueflare-$a"; fi; done ;;
esac
`;
const FAKE_CURL = `#!/usr/bin/env bash
case "$*" in *revalidate*) printf 401 ;; *http_code*) printf 200 ;; */api/list*) echo '{"data":{"items":[{"slug":"x"}]}}' ;; *127.0.0.1:3100*) echo '<h1>x</h1><a href="/movie/x">' ;; *) echo '{"movie":{}}' ;; esac
`;

let work;
const at = (...parts) => path.join(work, ...parts);
const id = (service, name) => `${service}-${name}`.padEnd(12, '0'); // img_id prints 12 characters
const setTag = (service, tag, name) => writeFileSync(at('tags', `blueflare-${service}:${tag}`), id(service, name));
const read = (dir) => Object.fromEntries(readdirSync(at(dir)).sort().map((file) => [file, readFileSync(at(dir, file), 'utf8')]));
const image = (service, tag) => read('tags')[`blueflare-${service}:${tag}`];

beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'rollback-to-'));
  for (const dir of ['tags', 'containers', 'bin']) mkdirSync(at(dir));
  for (const [name, body] of [['docker', FAKE_DOCKER], ['curl', FAKE_CURL], ['sleep', '#!/bin/sh\n']]) {
    writeFileSync(at('bin', name), body);
    chmodSync(at('bin', name), 0o755);
  }
  writeFileSync(at('.last-deploy'), 'rev=\nprev_rev=\nservices=api\nat=\n');
  for (const service of SERVICES) {
    for (const [tag, name] of [['latest', 'new'], ['prev', 'old'], ['v5.0.0', 'v5']]) setTag(service, tag, name);
    writeFileSync(at('containers', 'blueflare-' + service), id(service, 'new'));
  }
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function run(...args) {
  const r = spawnSync('bash', [ROLLBACK, ...args], {
    encoding: 'utf8', timeout: 30_000,
    env: { PATH: at('bin') + ':' + process.env.PATH, HOME: work, FAKE: work, BLUEFLARE_STACK_DIR: work },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

test('--to moves all four services to the release, keeps what ran as :prev, and a plain rollback returns', () => {
  const r = run('--to', 'v5.0.0');
  assert.equal(r.status, 0, r.out);
  for (const service of SERVICES) {
    assert.equal(image(service, 'latest'), id(service, 'v5'));
    assert.equal(image(service, 'prev'), id(service, 'new'));
    assert.equal(image(service, 'v5.0.0'), id(service, 'v5'), 'the release tag itself never moves');
    assert.equal(read('containers')['blueflare-' + service], id(service, 'v5'));
  }
  assert.match(readFileSync(at('.last-deploy'), 'utf8'), /^services=frontend api worker backup$/m);
  const all = (name) => { for (const service of SERVICES) assert.equal(read('containers')['blueflare-' + service], id(service, name)); };
  const back = run();
  assert.equal(back.status, 0, back.out);
  all('new');
  // Once more brings nothing back; what was taken off is one command away.
  const again = run();
  assert.deepEqual([again.status, /nothing to do/.test(again.out)], [0, true], again.out);
  all('new');
  assert.equal(run('--to', 'undone').status, 0);
  all('v5');
});

test('--to changes nothing when one service has no image of that release', () => {
  rmSync(at('tags', 'blueflare-backup:v5.0.0'));
  const before = [read('tags'), read('containers')];
  const r = run('--to', 'v5.0.0');
  assert.notEqual(r.status, 0);
  assert.match(r.out, /no such image: blueflare-backup:v5\.0\.0 \(nothing was changed\)/);
  assert.deepEqual([read('tags'), read('containers')], before);
});

test('--dry-run --to shows the release images and changes nothing', () => {
  const before = [read('tags'), read('containers')];
  const r = run('--dry-run', '--to', 'v5.0.0');
  assert.equal(r.status, 0, r.out);
  for (const service of SERVICES) assert.match(r.out, new RegExp(`${service} .*:latest ${id(service, 'new')} .*:v5\\.0\\.0 ${id(service, 'v5')}`));
  assert.deepEqual([read('tags'), read('containers')], before);
});

test('--to leaves a service that already runs the release alone, its :prev included', () => {
  for (const service of ['backup', 'frontend']) {
    setTag(service, 'latest', 'v5');
    writeFileSync(at('containers', 'blueflare-' + service), id(service, 'v5'));
  }
  const r = run('--to', 'v5.0.0', 'api', 'backup', 'frontend');
  assert.equal(r.status, 0, r.out);
  assert.equal(image('backup', 'prev'), id('backup', 'old'));
  assert.equal(image('api', 'latest'), id('api', 'v5'));
  assert.equal(image('worker', 'latest'), id('worker', 'new'), 'not named');
  assert.doesNotMatch(r.out, /ACTION \(by hand\)/, 'the frontend did not move: nothing to purge');
  rmSync(at('.deploy-hold'));
  const again = run('--to', 'v5.0.0', 'api');
  assert.equal(again.status, 0);
  assert.match(again.out, /nothing to do/);
  assert.ok(!existsSync(at('.deploy-hold')), 'nothing was taken off: the next deploy needs nobody');
  assert.equal(image('api', 'prev'), id('api', 'new'));
});

test('--to run again finishes what was cut off, at any step, and still goes back to what ran before', () => {
  const finish = (label) => {
    const r = run('--to', 'v5.0.0');
    assert.equal(r.status, 0, label + r.out);
    for (const service of SERVICES) {
      assert.equal(read('containers')['blueflare-' + service], id(service, 'v5'), label + ' ' + service);
      assert.equal(image(service, 'prev'), id(service, 'new'), label + ' ' + service);
    }
    assert.match(readFileSync(at('.last-deploy'), 'utf8'), /^services=frontend api worker backup$/m);
    assert.match(r.out, /ACTION \(by hand\)/);
  };
  for (let tags = 0; tags < 2 * SERVICES.length; tags += 1) {
    for (const service of SERVICES) {
      setTag(service, 'latest', 'new');
      setTag(service, 'prev', 'old');
      writeFileSync(at('containers', 'blueflare-' + service), id(service, 'new'));
    }
    writeFileSync(at('cut-after'), String(tags));
    assert.notEqual(run('--to', 'v5.0.0').status, 0);
    rmSync(at('cut-after'));
    finish(`cut after ${tags} tags:`);
  }
  for (const service of SERVICES) {
    setTag(service, 'latest', 'new');
    writeFileSync(at('containers', 'blueflare-' + service), id(service, 'new'));
  }
  writeFileSync(at('up-fails'), '');
  assert.notEqual(run('--to', 'v5.0.0').status, 0);
  rmSync(at('up-fails'));
  finish('recreate failed:');
});

test('--to keeps the image that ran as :prev, not a :latest that was built and never started', () => {
  setTag('api', 'latest', 'unborn');
  setTag('api', 'running', 'new'); // deploy.sh holds it during a build
  assert.equal(run('--to', 'v5.0.0', 'api').status, 0);
  assert.equal(image('api', 'prev'), id('api', 'new'));
});

test('--to: a failed health gate names the command that rolls forward', () => {
  writeFileSync(at('sick'), '');
  const r = run('--to', 'v5.0.0', 'api', 'worker');
  assert.notEqual(r.status, 0);
  assert.match(r.out, /To roll forward again: scripts\/rollback\.sh api worker/);
});

test('--to needs a release tag', () => {
  for (const args of [['--to'], ['--to', 'latest'], ['--to', 'prev'], ['--to', '--dry-run'], ['--to', 'a b']]) {
    const r = run(...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.out, /--to needs a release tag/);
  }
});
