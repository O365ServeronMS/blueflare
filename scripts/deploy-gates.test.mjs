// scripts/deploy.sh around the build and the health gate: the database dump before a migration, the disk and the heavy
// test lock before a build, and the new cache version for every api that was replaced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  base, button, byHand, change, commit, compose, env, fault, fixed, git, held, inRepo, push, run, runs, SOURCE, stack, state, tick, waiting, write,
} from './lib/deploy-sandbox.mjs';

const at = (r, pattern) => { const index = r.calls.findIndex((call) => pattern.test(call)); assert.ok(index >= 0, pattern + '\n' + r.calls.join('\n')); return index; };
const backups = () => path.join(stack, 'backups/postgres');
const dumps = () => (existsSync(backups()) ? readdirSync(backups()).sort() : []);
const DUMP = /^exec blueflare-postgres .*pg_dump/;

test('a migration the database does not have: dumped before anything changes; the three newest of these dumps stay, and every other file', () => {
  base();
  const sha = change('backend/migrations/901_a.sql');
  mkdirSync(backups(), { recursive: true });
  const others = ['blueflare-20200101T000000Z.dump', 'pre-migration-notes.txt', 'pre-migration-20200101T000000Z-abc.dump.old'];
  const older = ['20260101T000000Z-aaaaaaa', '20260102T000000Z-bbbbbbb', '20260103T000000Z-ccccccc'].map((name) => `pre-migration-${name}.dump`);
  for (const name of [...others, ...older]) writeFileSync(path.join(backups(), name), 'x');
  const dry = byHand('--dry-run');
  assert.match(dry.out, /WOULD DUMP the database .*901_a\.sql/);
  assert.equal(dumps().length, 6);
  assert.ok(!dry.calls.some((call) => DUMP.test(call)));

  const r = byHand();
  assert.equal(r.status, 0, r.out);
  const mine = dumps().filter((name) => name.endsWith(`Z-${sha.slice(0, 7)}.dump`));
  assert.equal(mine.length, 1);
  assert.match(mine[0], /^pre-migration-\d{8}T\d{6}Z-[0-9a-f]{7}\.dump$/);
  assert.deepEqual(dumps(), [...others, ...older.slice(1), ...mine].sort());
  assert.equal(statSync(path.join(backups(), mine[0])).mode & 0o777, 0o600);
  assert.equal(readFileSync(path.join(backups(), mine[0]), 'utf8'), 'PGDMP\n');
  assert.ok(at(r, DUMP) < at(r, /^compose build/));

  // It is applied now: the next deploy has nothing to dump for. Nor has one that starts neither the api nor the worker.
  fault('migrations', '901_a.sql');
  change('backend/src/a.js');
  assert.ok(!byHand().calls.some((call) => DUMP.test(call)));
  fixed('migrations');
  change('frontend/lib/a.js');
  assert.ok(!byHand().calls.some((call) => DUMP.test(call)));
});

test('a dump that fails, cannot be read back or does not fit: nothing changes, also with --force and --fix', () => {
  for (const [name, text, reason] of [['dump-fails', '', /pg_dump failed/], ['dump-bad', '', /cannot be read back/], ['db-down', '', /the database does not answer/], ['disk', '669', /669 MiB/]]) {
    const live = base();
    compose('with ' + name);
    change('backend/migrations/902_a.sql');
    const before = readFileSync(path.join(stack, 'compose.yml'), 'utf8');
    fault(name, text);
    const r = byHand('--fix');
    assert.equal(r.status, 1, name + r.out);
    assert.match(r.out, new RegExp('ABORT: .*' + reason.source + '.*nothing was changed'), name);
    assert.ok(!r.calls.some((call) => /^compose (up|build)/.test(call)), r.calls.join('\n'));
    assert.equal(readFileSync(path.join(stack, 'compose.yml'), 'utf8'), before);
    assert.deepEqual([state(), runs(), held(), dumps()], [live, live, false, []]);
  }
  // A registry that is down has autodeploy try again every minute: without a dump each time, which would push out older ones.
  base();
  compose('new n8n');
  const waits = change('backend/migrations/903_a.sql');
  fault('pull-fails');
  waiting(button(waits));
  for (let i = 0; i < 2; i += 1) assert.match(tick().out, /later: pulling the n8n image failed/);
  assert.deepEqual(dumps(), []);
  // A database that does not say what it has: only the commits tell, and without a migration in them nothing is held up.
  base();
  fault('db-down');
  const sha = change('backend/src/a.js');
  assert.equal(byHand().status, 0);
  assert.equal(state(), sha);
});

test('too little disk for a build: it waits, by the same number as the Telegram alert; --force and a deploy without a build do not', () => {
  const gib = Number(readFileSync(path.join(SOURCE, 'backend/src/opsSignals.js'), 'utf8').match(/DISK_FREE_MIN_BYTES = (\d+) \* GIB/)[1]);
  const live = base();
  const sha = change('backend/src/a.js');
  fault('disk', String(gib * 1024 - 1));
  waiting(push(sha));
  const r = tick();
  assert.match(r.out, /later: only \d+ MiB of disk/);
  assert.deepEqual([r.built, state()], [false, live]);
  fault('disk', String(gib * 1024));
  assert.ok(tick().built);
  assert.equal(state(), sha);
  fault('disk', '1000');
  const docs = commit('docs');
  assert.equal(run('deploy.sh', ['--skip-ci', '--skip-tests']).status, 0);
  assert.equal(state(), docs);
  change('backend/src/a.js');
  assert.equal(run('deploy.sh', ['--skip-ci', '--skip-tests']).status, 75);
  assert.equal(byHand().status, 0, '--force');
});

test('heavy tests are running: a build waits for them, then comes back later; a repair and a dry run do not wait', async (t) => {
  const live = base();
  const sha = change('backend/src/a.js');
  const lock = env().BF_TEST_HEAVY_LOCK;
  /** Heavy tests that hold the lock until `script` ends or stop() is called, which resolves to true when they had ended by themselves. */
  const hold = (script) => {
    const other = spawn('flock', ['-o', lock, 'bash', '-c', script, '-', lock], { detached: true });
    const over = new Promise((done) => { other.on('close', (code) => done(code === 0)); });
    while (spawnSync('flock', ['-n', lock, 'true']).status === 0) spawnSync('/bin/sleep', ['0.05']);
    const stop = () => { try { process.kill(-other.pid); } catch { /* it has ended */ } return over; };
    t.after(stop); // else a failed assertion leaves it, and this file waits for it instead of saying so
    return stop;
  };
  const deploy = (args = [], seconds = '0') => run('deploy.sh', ['--skip-ci', '--skip-tests', ...args], { DEPLOY_HEAVY_SECONDS: seconds });
  let stop = hold('sleep 600');
  const dry = deploy(['--dry-run']);
  assert.equal(dry.status, 0, dry.out);
  assert.doesNotMatch(dry.out, /heavy tests/);
  const busy = deploy([], '1');
  assert.equal(busy.status, 75, busy.out);
  assert.match(busy.out, /ABORT: .*heavy tests/);
  assert.deepEqual([busy.built, state()], [false, live]);
  for (const flag of ['--fix', '--force']) {
    const repair = deploy([flag]);
    assert.equal(repair.status, 0, flag + repair.out);
    assert.doesNotMatch(repair.out, /heavy tests/);
    change('backend/src/a.js');
  }
  assert.equal(await stop(), false, 'the tests still ran');

  // Tests that end as soon as somebody waits for the lock: it does wait, holds the lock while it builds and no longer.
  stop = hold('until grep -q -- "-> FLOCK .*:$(stat -c %i "$1") " /proc/locks; do sleep 0.05; done');
  const r = deploy([], '60');
  assert.equal(r.status, 0, r.out);
  assert.equal(await stop(), true, 'did not wait');
  assert.equal(r.calls.filter((call) => call === 'heavy held').length, 1);
  assert.equal(r.calls[at(r, /^heavy held$/) - 1], 'SRC=' + inRepo());

  // Nothing to build, nothing to wait for.
  commit('docs');
  stop = hold('sleep 600');
  assert.equal(deploy().status, 0);
  await stop();
  assert.notEqual(state(), sha);
});

test('a new compose.yml whose `compose up` fails goes back like one that fails the health gate', () => {
  const live = base();
  const before = readFileSync(path.join(stack, 'compose.yml'), 'utf8');
  compose('new');
  const bad = change('backend/src/a.js');
  fault('up-fails');
  const r = byHand();
  assert.equal(r.status, 10, r.out);
  assert.equal(readFileSync(path.join(stack, 'compose.yml'), 'utf8'), before);
  assert.deepEqual([state(), runs(), held()], [live, live, true]);
  assert.equal(readFileSync(path.join(stack, '.deploy-hold'), 'utf8'), `rev=${bad}\n`);
});

test('an api that was replaced starts a new cache version at once, on the way there and on every way back', () => {
  const BUMP = /^exec blueflare-valkey .*catalog:version/;
  // Between the two it answers with what the other version cached, and a new frontend keeps that for up to an hour.
  const atOnce = (r, n) => {
    const [up, bump] = [r.calls.findLastIndex((call) => /^compose .*\bup\b/.test(call)), bumps(r)[n]];
    assert.ok(up >= 0 && up < bump, r.calls.join('\n'));
    assert.doesNotMatch(r.calls.slice(up, bump).join('\n'), /State\.Status|^smoke$/m);
  };
  const bumps = (r) => r.calls.map((call, index) => (BUMP.test(call) ? index : -1)).filter((index) => index >= 0);
  const good = base();
  change('backend/src/a.js');
  const there = byHand();
  assert.equal(there.status, 0, there.out);
  assert.equal(bumps(there).length, 1);
  atOnce(there, 0);

  const back = run('rollback.sh');
  assert.equal(back.status, 0, back.out);
  assert.equal(runs('api'), good);
  assert.equal(bumps(back).length, 1);
  atOnce(back, 0);

  const bad = change('backend/src/a.js');
  fault('bad-rev', bad);
  const failed = byHand();
  assert.equal(failed.status, 10, failed.out);
  assert.equal(bumps(failed).length, 2);
  atOnce(failed, 1);

  // Without an api nothing changes in what is cached; and a Valkey that does not answer fails nothing.
  fixed('bad-rev');
  assert.equal(byHand('worker').status, 0);
  assert.equal(bumps(byHand('frontend')).length, 0);
  fault('valkey-down');
  const without = byHand('api');
  assert.equal(without.status, 0, without.out);
  assert.match(without.out, /WARNING .*cache version/);
});
