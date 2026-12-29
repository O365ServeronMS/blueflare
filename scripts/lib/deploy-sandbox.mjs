// The sandbox of scripts/autodeploy-*.test.mjs: the real deploy scripts in a throwaway git repo with a stack directory
// of its own, against a fake docker, curl and gh. Nothing here reaches the live stack, GitHub or Docker.
import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const SOURCE = path.join(import.meta.dirname, '../..');
const SERVICES = ['frontend', 'api', 'worker', 'backup'];

// An image is the rev it was built from: tag/<service>:<tag>, run/<service> (what its container runs), cid/<service> (the
// container itself). As on the VPS (containerd image store), one that has lost its last tag is gone, even while it runs. Faults: worker-sick, n8n-up-fails, import-fails, build-fails, recreate-fails, up-fails (one time), pull-fails, restarts-<service>, valkey-down, db-down, dump-fails, dump-bad.
// migrations: what schema_migrations holds. "heavy held" among the calls: the heavy test lock was taken when that call came.
const DOCKER = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$FAKE/calls"
last=\${!#}
heavy() { flock -n "$BF_TEST_HEAVY_LOCK" true || echo "heavy held" >>"$FAKE/calls"; }
is() { [[ -f $FAKE/$1 ]] && printf '%s\\n' "$(<"$FAKE/$1")"; }
rev_of() { if [[ $1 == sha256:* ]]; then grep -qxF "\${1#sha256:}" "$FAKE"/tag/* && echo "\${1#sha256:}"; else is "tag/\${1#blueflare-}"; fi; }
start() {
  is "tag/$1:latest" >"$FAKE/run/$1" && echo "$RANDOM$RANDOM" >"$FAKE/cid/$1"; [[ ! -f $FAKE/restarts-$1 ]] || rm "$FAKE/restarts-$1"
  # A worker that starts forgets what was: no success, no failure.
  if [[ $1 == worker && -f $FAKE/health.json ]]; then printf '{"worker":{"heartbeat":{"status":"starting","updated_at":"%s.000Z","failure_streak":0}}}' "$(date -u +%FT%T)" >"$FAKE/health.json"; fi
}
case "$1 $2" in
  "inspect --format")
    case "$3 $last" in
      '{{.Id}} blueflare-n8n') is n8n-id ;;
      '{{.State.Running}} blueflare-n8n') echo true ;;
      '{{.Config.Image}} blueflare-n8n') echo n8nio/n8n:test ;;
      *Mounts*) echo blueflare_n8n-data ;;
      '{{.Name}}='*) for c in "\${@:4}"; do echo "/$c=$(is "restarts-\${c#blueflare-}" || echo 0)"; done ;;
      '{{.State.Status}}'*) if [[ $last == blueflare-worker && -f $FAKE/worker-sick ]]; then echo running/unhealthy/0; else echo running/healthy/0; fi ;;
      '{{.Image}} '*) echo "sha256:$(is "run/\${last#blueflare-}")" ;;
      '{{.Id}} '*) is "cid/\${last#blueflare-}" ;;
      *revision*) is "run/\${last#blueflare-}" ;;
    esac ;;
  "volume inspect") echo blueflare_n8n-data@1 ;;
  "image inspect")
    r=$(rev_of "$last"); [[ -n $r ]] || exit 1
    case "$*" in *revision*) echo "$r" ;; *Created*) echo 2026-12-28T00:00:00Z ;; *) echo "sha256:$r" ;; esac ;;
  "tag "*) r=$(rev_of "$2"); [[ -n $r ]] || exit 1; echo "$r" >"$FAKE/tag/\${3#blueflare-}" ;;
  "rmi "*) rm "$FAKE/tag/\${2#blueflare-}" ;;
  "compose build")
    echo "SRC=$BLUEFLARE_SRC" >>"$FAKE/calls"; heavy
    for a in "\${@:3}"; do if [[ -d $BLUEFLARE_SRC && $a =~ ^(frontend|api|worker|backup)$ ]]; then
      grep -oE '[0-9a-f]{40}' <<<"$*" >"$FAKE/tag/$a:latest"; [[ ! -f $FAKE/build-fails ]] || exit 1   # half done
    fi; done ;;
  "compose --project-directory") [[ ! -f $FAKE/pull-fails ]]; exit ;;
  "compose up")
    heavy
    [[ $last != n8n ]] || { [[ ! -f $FAKE/n8n-up-fails ]]; exit; }
    [[ $* != *--force-recreate* || ! -f $FAKE/recreate-fails ]] || exit 1
    [[ $* == *--force-recreate* || ! -f $FAKE/up-fails ]] || { rm "$FAKE/up-fails"; exit 1; }
    new=0; if [[ $* == *--force-recreate* ]] || ! cmp -s "$BLUEFLARE_STACK_DIR/compose.yml" "$FAKE/applied"; then new=1; fi
    for a in "\${@:3}"; do
      [[ $a =~ ^(frontend|api|worker|backup)$ ]] || continue
      if (( new )) || ! cmp -s "$FAKE/tag/$a:latest" "$FAKE/run/$a"; then start "$a"; fi
    done
    cp "$BLUEFLARE_STACK_DIR/compose.yml" "$FAKE/applied" ;;
  "exec blueflare-worker") if [[ $3 != node ]]; then echo n8n; fi ;;
  "exec blueflare-valkey") [[ ! -f $FAKE/valkey-down ]]; exit ;;
  "exec blueflare-postgres"|"exec -i")
    [[ ! -f $FAKE/db-down ]] || exit 1
    case "$*" in
      *schema_migrations*) is migrations ;;
      *pg_database_size*) echo 670 ;;
      *pg_dump*) if [[ -f $FAKE/dump-bad ]]; then echo garbage; else echo PGDMP; fi; [[ ! -f $FAKE/dump-fails ]]; exit ;;
      *pg_restore*) grep -q PGDMP; exit ;;
    esac ;;
  "run --rm")
    if [[ $* == *import:workflow* ]]; then
      [[ ! -f $FAKE/import-fails ]] || { echo "no such table"; exit 1; }
      echo "Successfully imported 1 workflow."
    fi ;;
esac
exit 0
`;
// What gh prints with -i, as measured: status line, headers and a blank line, then the body. runs.json is the answer about
// deploy.yml; ci-red (for the commits it names, else for all) and ci-unreadable-once are about ci.yml. gh-refuses holds "<status>[|<header>]...".
const GH = `#!/usr/bin/env bash
echo "$*" >>"$FAKE/gh-calls"
if [[ -f $FAKE/gh-hangs ]]; then exec /bin/sleep 30; fi
if [[ -f $FAKE/gh-down ]]; then echo "error connecting to api.github.com" >&2; exit 1; fi
if [[ $1 == run ]]; then
  if [[ -f $FAKE/ci-unreadable-once ]]; then rm "$FAKE/ci-unreadable-once"; echo "HTTP 502: Bad gateway" >&2; exit 1; fi
  sha=; while (( $# )); do [[ $1 == --commit ]] && sha=$2; shift; done
  c=success; if [[ -f $FAKE/ci-red ]] && { [[ ! -s $FAKE/ci-red ]] || grep -qxF "$sha" "$FAKE/ci-red"; }; then c=failure; fi
  echo '[{"databaseId":1,"status":"completed","conclusion":"'$c'","url":"https://x/1","createdAt":"2026-01-01T00:00:00Z","headSha":"'$sha'","event":"push"}]'; exit
fi
method=GET url='' filter='' known='' state='' text='' target='' include=0; shift
while (( $# )); do
  case $1 in
    -i) include=1 ;;
    -X) method=$2; shift ;;
    -H) known=\${2#If-None-Match: }; shift ;;
    --jq) filter=$2; shift ;;
    -f) case $2 in state=*) state=$2 ;; description=*) text=$2 ;; target_url=*) target=$2 ;; esac; shift ;;
    *) url=$1 ;;
  esac; shift
done
head() { if (( include )); then printf 'HTTP/2.0 %s\\n' "$1"; shift; printf '%s\\r\\n' "$@" ''; fi; }
if [[ -f $FAKE/gh-refuses ]]; then IFS='|' read -ra headers <"$FAKE/gh-refuses"; status=\${headers[0]}; head "$status" "X-Ratelimit-Limit: 5000" "\${headers[@]:1}"; echo "gh: refused (HTTP \${status%% *})" >&2; exit 1; fi
if [[ $method == POST ]]; then
  if [[ -f $FAKE/post-fails ]]; then head "502 Bad Gateway" "Server: x"; echo "gh: HTTP 502" >&2; exit 1; fi
  if [[ -f $FAKE/bytes-count && $(printf %s "\${text#description=}" | wc -c) -gt 140 ]]; then head "422 Unprocessable Entity" "Server: x"; echo "gh: Validation Failed (HTTP 422)" >&2; exit 1; fi
  echo "$url $state $text $target" >>"$FAKE/statuses"; head "201 Created" "Server: x"; echo '{}'; exit
fi
case $url in
  */runs*)
    etag="W/\\"$(sha256sum <"$FAKE/runs.json" | cut -c1-16)\\""
    if [[ $known == "$etag" ]]; then head "304 Not Modified" "Etag: $etag"; echo "unexpected end of JSON input" >&2; exit 1; fi
    head "200 OK" "Etag: $etag" "X-Ratelimit-Remaining: 4999"; jq -r "$filter" "$FAKE/runs.json" ;;
  */statuses*) jq -r "$filter" "$FAKE/st.json" ;;
esac
`;
// MiB left on every disk.
const DF = `#!/bin/sh
echo 'Filesystem 1048576-blocks Used Available Capacity Mounted on'
echo "/dev/x 90000 1 $(cat "$FAKE/disk" 2>/dev/null || echo 50000) 1% /"
`;
const TIMEOUT = `#!/bin/sh
[ -f "$FAKE/gh-hangs" ] || exec /usr/bin/timeout "$@"
[ "$1" = --foreground ] && shift
shift; exec /usr/bin/timeout 1 "$@"
`;
// Faults: health-bad, api-down (/api/health refuses the connection), page-broken; sick-rev (its api answers 503); bad-compose (a text that breaks the site once applied).
const CURL = `#!/usr/bin/env bash
case "$*" in
  *revalidate*) printf 401 ;;
  *http_code*3200/api/health*) if [[ -f $FAKE/health-bad || $(cat "$FAKE/sick-rev" 2>/dev/null) == $(cat "$FAKE/run/api") ]]; then printf 503; else printf 200; fi ;;
  */api/health) [[ ! -f $FAKE/api-down ]] || exit 7; cat "$FAKE/health.json" 2>/dev/null || echo '{"worker":{"heartbeat":{"status":"ok","failure_streak":0,"last_success_at":"2099-01-01T00:00:00.123Z"}}}' ;;
  *healthz*) echo smoke >>"$FAKE/calls"; printf 200 ;;
  *http_code*) printf 200 ;;
  */api/list*) echo '{"data":{"items":[{"slug":"x"}]}}' ;;
  *127.0.0.1:3100*) if [[ -f $FAKE/page-broken ]] || { [[ -f $FAKE/bad-compose ]] && grep -qF "$(cat "$FAKE/bad-compose")" "$FAKE/applied"; }; then echo '<title>Blueflare</title>'; else echo '<h1>x</h1><a href="/movie/x">'; fi ;;
  *) echo '{"movie":{}}' ;;
esac
`;
// Instead of the real check: bad-rev fails it, whichever service runs that rev. Faults: check-cannot-run, check-always-bad,
// check-stays-bad (once broken, for good), bad-is-secret (a security check fails, not a page), no-browser (its part is left out).
const CHECK = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const a = process.argv.slice(2), F = process.env.FAKE + '/', read = (n) => (existsSync(F + n) ? readFileSync(F + n, 'utf8').trim() : ''), has = (n) => existsSync(F + n);
if (a[0] === '--failing') await import('./prod-check.real.mjs');
else {
  if (has('check-cannot-run')) process.exit(1);
  if (has('no-browser')) console.log('SKIP browser-home: only 900 MiB available');
  const bad = read('bad-rev') && ['frontend', 'api', 'worker'].some((s) => read('run/' + s) === read('bad-rev'));
  const stays = has('check-stays-bad') && has('seen'), secret = has('bad-is-secret');
  if (bad) writeFileSync(F + 'seen', '');
  writeFileSync(a[a.indexOf('--out') + 1], JSON.stringify({ checks: [
    { id: 'movie', name: 'trang phim', status: has('check-always-bad') || stays || (bad && !secret) ? 'FAIL' : 'PASS' },
    { id: 'cors', name: 'CORS lets evil in', secret: true, status: bad && secret ? 'FAIL' : 'PASS' }] }));
}
`;

export let work, repo, stack, fake, bin;
export const inRepo = (...parts) => path.join(repo, ...parts);
export const inFake = (...parts) => path.join(fake, ...parts);
const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');

export function git(...args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
export function commit(message) {
  writeFileSync(inRepo('notes.md'), message + ' ' + Math.random()); // never an empty diff
  git('add', '-A');
  git('commit', '-q', '-m', message);
  git('push', '-q', 'origin', 'main');
  return git('rev-parse', 'HEAD');
}
export const write = (file, text = String(Math.random())) => { mkdirSync(path.dirname(inRepo(file)), { recursive: true }); writeFileSync(inRepo(file), text); };
export const change = (file) => { write(file); return commit(file); };
export const revertLast = () => { git('revert', '--no-edit', 'HEAD'); git('push', '-q', 'origin', 'main'); return git('rev-parse', 'HEAD'); };
export const compose = (text) => writeFileSync(inRepo('infra/compose.yml'), read(inRepo('infra/compose.yml')) + '# ' + text + '\n');

before(() => {
  work = mkdtempSync(path.join(tmpdir(), 'autodeploy-test-'));
  [repo, stack, fake, bin] = ['repo', 'stack', 'fake', 'bin'].map((name) => path.join(work, name));
  for (const dir of [bin, inRepo('backend/src')]) mkdirSync(dir, { recursive: true });
  for (const dir of ['scripts', 'infra']) cpSync(path.join(SOURCE, dir), inRepo(dir), { recursive: true });
  cpSync(path.join(SOURCE, 'backend/.env.example'), inRepo('backend/.env.example'));
  cpSync(inRepo('scripts/prod-check.mjs'), inRepo('scripts/prod-check.real.mjs'));
  writeFileSync(inRepo('scripts/prod-check.mjs'), CHECK);
  // How busy this machine is must not decide anything: deploy.sh reads the load and the memory from the fake.
  const real = read(inRepo('scripts/deploy.sh'));
  const sandboxed = real.replaceAll(/\/proc\/(stat|meminfo)/g, '"$FAKE/$1"');
  assert.equal(sandboxed.split('"$FAKE/').length, 4);
  writeFileSync(inRepo('scripts/deploy.sh'), sandboxed);
  for (const [name, body] of [['docker', DOCKER], ['curl', CURL], ['gh', GH], ['timeout', TIMEOUT], ['df', DF], ['sleep', '#!/bin/sh\n']]) {
    writeFileSync(path.join(bin, name), body);
    chmodSync(path.join(bin, name), 0o755);
  }
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(work, 'origin.git')]);
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@t'], ['commit.gpgsign', 'false'], ['gc.auto', '0']]) git('config', key, value);
  git('remote', 'add', 'origin', path.join(work, 'origin.git'));
  writeFileSync(inRepo('.git/blueflare-autodeploy'), '');
  commit('root');
});
after(() => rmSync(work, { recursive: true, force: true }));

export const fault = (name, body = '') => writeFileSync(inFake(name), body);
export const fixed = (name) => rmSync(inFake(name));
// Its own heavy test lock: verify.sh, which runs these tests, may hold the real one.
export const env = (extra = {}) => ({ AUTODEPLOY_STATE: inFake('records'), PATH: bin + ':' + process.env.PATH, HOME: work, BLUEFLARE_STACK_DIR: stack, BF_TEST_HEAVY_LOCK: path.join(work, 'heavy.lock'), FAKE: fake, ...extra });

/** A healthy stack that runs `rev` everywhere; nothing was ever rolled back. */
export function deployed(rev) {
  for (const dir of [stack, fake]) rmSync(dir, { recursive: true, force: true });
  for (const dir of [path.join(stack, 'deploy'), ...['tag', 'run', 'cid'].map((name) => inFake(name))]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(stack, '.env'), read(inRepo('backend/.env.example')).match(/^[A-Z][A-Z_0-9]*=/gm).map((key) => key + 'x\n').join(''));
  writeFileSync(path.join(stack, '.last-deploy'), `rev=${rev}\nprev_rev=\nservices=frontend api worker\nat=\n`);
  for (const service of SERVICES) for (const [file, text] of [[`tag/${service}:latest`, rev], [`run/${service}`, rev], [`cid/${service}`, 'first']]) fault(file, text + '\n');
  cpSync(inRepo('infra/compose.yml'), path.join(stack, 'compose.yml'));
  cpSync(inRepo('infra/compose.yml'), inFake('applied'));
  fault('n8n-id', 'n8n');
  fault('stat', 'cpu 0 0 0 0 0 0 0 0 0 0\n');
  fault('meminfo', 'MemAvailable: 8000000 kB\n');
  waiting();
  writeFileSync(path.join(stack, '.n8n-workflows'), spawnSync('bash', ['-c', 'source scripts/lib/stack.sh; source scripts/lib/n8n.sh; n8n_state'], { cwd: repo, encoding: 'utf8', env: env() }).stdout);
}
export const base = () => { git('checkout', '-q', '-f', '-B', 'main', 'origin/main'); const rev = commit('base'); deployed(rev); return rev; };

export function run(script, args = [], extra = {}) {
  for (const file of ['calls', 'statuses']) rmSync(inFake(file), { force: true });
  const r = spawnSync('bash', ['scripts/' + script, ...args], { cwd: repo, encoding: 'utf8', env: env(extra), timeout: 60_000 });
  const lines = (file) => read(inFake(file)).split('\n').filter(Boolean);
  const calls = lines('calls'), st = lines('statuses');
  return { status: r.status, out: r.stdout + r.stderr, calls, st, end: st.at(-1) ?? '', built: calls.some((call) => call.startsWith('compose build')) };
}
/** One minute of the timer. */
export const tick = (extra) => run('autodeploy.sh', [], extra);
export const ticks = (count) => { const all = Array.from({ length: count }, () => tick()); return { ...all.at(-1), st: all.flatMap((r) => r.st), end: all.flatMap((r) => r.st).at(-1) ?? '', built: all.some((r) => r.built), calls: all.flatMap((r) => r.calls) }; };
export const byHand = (...args) => run('deploy.sh', ['--skip-ci', '--skip-tests', '--force', ...args]);

let id = 100;
const time = (ms) => new Date(ms).toISOString().replace(/\.\d+Z/, 'Z'); // as GitHub writes it
/** A waiting run of deploy.yml: from CI, or from a person (`button`). */
export const push = (sha, more = {}) => { id += 1; const at = time(Date.now()); return { id, run_attempt: 1, event: 'workflow_run', display_title: 'deploy ' + sha, created_at: at, run_started_at: at, ...more }; };
export const button = (sha, more = {}) => push(sha, { event: 'workflow_dispatch', ...more });
/** Pressed a moment from now, so surely after everything that happened so far. */
export const buttonAgain = (sha) => button(sha, { run_started_at: time(Date.now() + 2000) });
export const waiting = (...runs) => fault('runs.json', JSON.stringify({ total_count: runs.length, workflow_runs: runs }));
/** The worker's heartbeat, in the shapes it really has; until one is set, it has just finished a cycle whenever asked. */
export const beat = (heartbeat) => fault('health.json', JSON.stringify({ worker: { heartbeat: { updated_at: ago(0), ...heartbeat } } }));
export const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
/** `failed_phases`: of the last complete cycle; an older worker does not send it. */
export const cycleDone = (seconds = -5, failed_phases = undefined) => beat({ status: 'ok', failure_streak: 0, last_cycle_started_at: ago(seconds + 40), last_success_at: ago(seconds), failed_phases });
export const cycleRuns = (seconds = 20, failed_phases = undefined) => beat({ status: 'running', failure_streak: 0, last_cycle_started_at: ago(seconds), failed_phases });
export const cyclesCut = (count) => beat({ status: 'degraded', failure_streak: count, stage: 'cycle' });

export const state = (key = 'rev') => read(path.join(stack, '.last-deploy')).match(new RegExp(`^${key}=(.*)$`, 'm'))[1];
export const runs = (service = 'worker') => read(inFake('run', service)).trim();
export const tagged = (service, tag) => read(inFake('tag', `${service}:${tag}`)).trim();
export const held = () => existsSync(path.join(stack, '.deploy-hold'));
export const applied = () => read(inFake('applied'));
export const record = (run_) => read(inFake('records', `${run_.id}.${run_.run_attempt}`));
export const asked = () => read(inFake('gh-calls')).split('\n').filter(Boolean).length;
/** The pause GitHub was given is over; what it was counted for is not. */
export const pauseOver = () => { const file = inFake('records/.github'); writeFileSync(file, read(file).replace(/^until=.*/m, 'until=0')); };
export const older = (file, minutes) => { const then = new Date(Date.now() - minutes * 60_000); utimesSync(file, then, then); };
