// scripts/autodeploy.sh: which request of deploy.yml it deploys, which it refuses, and that each gets one true answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  base, button, byHand, change, commit, deployed, fault, fixed, git, held, inFake, inRepo, push, repo, revertLast, run, runs, stack, state,
  SOURCE, tagged, tick, ticks, waiting, write,
} from './lib/deploy-sandbox.mjs';

const settled = (r) => r.st.filter((line) => /state=(success|failure)/.test(line));

test('a code change: acknowledged, deployed from this checkout, green after the first worker cycle, answered once', () => {
  base();
  const sha = change('backend/src/a.js');
  const request = push(sha);
  waiting(request);
  const first = tick();
  assert.equal(state(), sha, first.out);
  assert.ok(first.calls.includes('SRC=' + repo));
  assert.deepEqual(first.st.map((line) => line.match(/state=(\w+)/)[1]), ['pending', 'pending']);
  const second = tick();
  assert.equal(second.st.length, 1);
  assert.match(second.end, new RegExp(`${sha} state=success .*đang chạy trên .*runs/${request.id}/attempts/1$`));
  const third = tick();
  assert.deepEqual([third.built, third.st], [false, []]);
});

test('docs only: green at once, nothing built', () => {
  base();
  const sha = commit('docs');
  waiting(push(sha));
  const r = tick();
  assert.match(r.end, /state=success .*đã kiểm, không có gì phải build/);
  assert.ok(!r.built);
  assert.equal(state(), sha);
});

test('green always means checked, also when nothing was built: what fails on the site is named in red', () => {
  base();
  waiting(push(change('backend/src/a.js')));
  ticks(2);
  fault('check-always-bad');
  waiting(push(commit('docs')));
  assert.match(tick().end, /state=failure .*đã deploy, nhưng vẫn lỗi như trước: trang phim/);
  waiting(button(git('rev-parse', 'HEAD')));
  assert.match(tick().end, /state=failure .*đã deploy, nhưng vẫn lỗi như trước: trang phim/);
  // A check that cannot run proves nothing: tried again for a while.
  fixed('check-always-bad');
  fault('check-cannot-run');
  const docs = commit('docs');
  waiting(push(docs));
  assert.deepEqual(settled(tick()), []);
  fixed('check-cannot-run');
  assert.match(tick().end, new RegExp(`${docs} state=success .*đã kiểm, không có gì phải build`));
  fault('check-cannot-run');
  waiting(push(commit('docs')));
  assert.match(tick({ AUTODEPLOY_LATER_SECONDS: '-1' }).end, /state=failure .*đã deploy, nhưng không kiểm được/);
});

test('the browser part of the check was left out: the answer says so, after a build and without one', () => {
  base();
  fault('no-browser');
  waiting(push(change('backend/src/a.js')));
  assert.match(ticks(2).end, /state=success .*đã kiểm cả chu kỳ worker đầu tiên; chưa mở thử bằng trình duyệt/);
  waiting(push(commit('docs')));
  assert.match(tick().end, /state=success .*không có gì phải build; chưa mở thử bằng trình duyệt/);
  fixed('no-browser');
  waiting(push(commit('docs')));
  assert.doesNotMatch(tick().end, /trình duyệt/);
});

test('trouble that passes by itself: nothing changes, one acknowledgement, a later tick deploys', () => {
  for (const trouble of ['health-bad', 'check-cannot-run', 'ci-unreadable-once']) {
    const live = base();
    const sha = change('backend/src/a.js');
    fault(trouble);
    waiting(push(sha));
    const first = tick();
    assert.ok(!first.built && !settled(first).length, trouble + first.out);
    assert.equal(state(), live);
    if (!trouble.endsWith('once')) fixed(trouble);
    const rest = ticks(2);
    assert.match(rest.end, /state=success/, trouble + rest.out);
    assert.ok(!rest.st.some((line) => line.includes('đã nhận')), 'acknowledged twice');
    assert.equal(state(), sha);
  }
});

test('trouble that does not pass: red after a while, and the answer names it', () => {
  const live = base();
  fault('health-bad');
  waiting(push(change('backend/src/a.js')));
  tick();
  const r = tick({ AUTODEPLOY_LATER_SECONDS: '-1' });
  assert.match(r.end, /state=failure .*chưa deploy, site giữ nguyên: api\/health is already 503/);
  assert.equal(state(), live);
});

test('several requests: the newest ships, each gets its answer, never a step back', () => {
  base();
  const [a, b, c] = ['a', 'b', 'c'].map((name) => change(`backend/src/${name}.js`));
  waiting(push(a), push(b), push(c));
  tick();
  assert.equal(state(), c);
  const rest = ticks(2);
  assert.ok(!rest.built);
  for (const sha of [a, b]) assert.match(settled(rest).join('\n'), new RegExp(`${sha} state=success .*đã nằm trong bản đang chạy`));
  assert.match(settled(rest).join('\n'), new RegExp(`${c} state=success .*đang chạy trên`));
  assert.equal(state(), c);
});

test('refused: a commit that is not on main, a red CI; not even read: a forged title, a run of a pull request', () => {
  const live = base();
  git('checkout', '-q', '-b', 'evil');
  write('backend/src/e.js');
  git('add', '-A');
  git('commit', '-qm', 'e');
  const evil = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  waiting(button(evil));
  assert.match(tick().end, /state=failure .*commit không nằm trên main/);
  waiting(button(live, { display_title: 'deploy $(touch /tmp/pwn)' }));
  assert.deepEqual(tick().st, []);
  const sha = change('backend/src/a.js');
  waiting(push(sha, { event: 'pull_request' }));
  assert.deepEqual(tick().st, []);
  fault('ci-red');
  waiting(button(sha));
  const r = tick();
  assert.match(r.end, /state=failure .*chưa deploy, site giữ nguyên: CI failure/);
  assert.ok(!r.built);
  assert.equal(state(), live);
});

test('main was rewritten without the live version: refused', () => {
  base();
  const sha = change('backend/src/a.js');
  waiting(push(sha));
  ticks(2);
  git('checkout', '-q', '-f', '-B', 'main', sha + '~1');
  write('backend/src/a.js');
  git('add', '-A');
  git('commit', '-qm', 'rewritten');
  git('push', '-qf', 'origin', 'main');
  waiting(push(git('rev-parse', 'HEAD')));
  assert.match(tick().end, /state=failure .*main bị viết lại/);
  assert.equal(state(), sha);
});

test('what a person must allow: a migration, also one renamed away, and the tools; by the button it ships', () => {
  base();
  write('backend/migrations/099_x.sql', 'select 1;\n'.repeat(30));
  const live = commit('migration');
  deployed(live);
  git('mv', 'backend/migrations/099_x.sql', 'backend/src/099_x.sql');
  const renamed = commit('rename');
  waiting(push(renamed));
  assert.match(tick().end, /state=failure .*cần bạn bấm Run workflow: có backend\/migrations\/099_x.sql/);
  assert.equal(state(), live);
  waiting(button(renamed));
  ticks(2);
  assert.equal(state(), renamed);
  // The answer names the first file in the order of their names, so each of these comes before the ones already refused.
  for (const file of ['scripts/deploy.sh.new', 'infra/compose.yml.new', 'infra/backup/x.sh', '.github/workflows/x.yml']) {
    waiting(push(change(file)));
    assert.match(tick().end, new RegExp('state=failure .*Run workflow: có ' + file));
  }
  assert.equal(state(), renamed);
});

/** The answer to a push of what `edit` changes on top of a live version with `before`. */
function asksFor(before, edit) {
  base();
  before();
  deployed(commit('before'));
  edit();
  const sha = commit('edit');
  waiting(push(sha));
  const r = tick();
  if (state() === sha) return 'ships';
  return r.end.match(/description=cần bạn bấm Run workflow: có (.*) target_url/)?.[1] ?? r.out;
}
const nothing = () => {};

test('a test that goes away needs a person, a moved one too; a changed or a new one does not, nor a text', () => {
  const test_ = 'export const a = 1;\n'.repeat(30);
  const files = ['backend/src/a.spec.js', 'backend/src/a.test.js', 'backend/test/kit.js', 'frontend/e2e/__screenshots__/a.png', 'frontend/e2e/a.spec.ts', 'frontend/lib/a.test.ts', 'frontend/test/kit.ts', 'scripts/a.test.mjs'];
  const all = (text) => () => { for (const file of files) write(file, text); };
  assert.equal(asksFor(all(test_), () => git('rm', '-q', ...files)), files[0] + ' và 7 file khác');
  assert.equal(asksFor(nothing, all(test_)), 'ships', 'new');
  assert.equal(asksFor(all(test_), all(test_ + '//')), 'ships', 'changed');
  assert.equal(asksFor(() => write('backend/test/a.test.js', test_), () => git('mv', 'backend/test/a.test.js', 'backend/test/b.test.js')), 'backend/test/a.test.js');
  assert.equal(asksFor(() => write('backend/test/README.md', test_), () => git('rm', '-q', 'backend/test/README.md')), 'ships');
});

test('a lowered number in the coverage baseline needs a person, a raised one does not', () => {
  const baseline = (value) => () => write('coverage-baseline.json', typeof value === 'string' ? value : JSON.stringify(value));
  const old = { backend: { total: 90, files: { 'a.js': 80, 'b.js': 100 } }, frontend: { total: 94, files: {} } };
  const edited = (edit) => { const copy = structuredClone(old); edit(copy); return asksFor(baseline(old), baseline(copy)); };
  assert.equal(edited((b) => { b.backend.files['a.js'] = 79.99; b.backend.total = 95; }), 'coverage-baseline.json');
  assert.equal(edited((b) => { b.frontend.total = 93; }), 'coverage-baseline.json');
  assert.equal(edited((b) => { b.backend.files['a.js'] = 81; b.backend.files['c.js'] = 0; }), 'ships');
  assert.equal(edited((b) => { delete b.backend.files['b.js']; }), 'coverage-baseline.json', 'without a number the file is not compared any more');
  assert.equal(asksFor(baseline(old), baseline('{')), 'coverage-baseline.json');
  assert.equal(asksFor(baseline(old), () => git('rm', '-q', 'coverage-baseline.json')), 'coverage-baseline.json');
  assert.equal(asksFor(nothing, baseline(old)), 'ships', 'the first one');
});

test('another default of a *_MODE or a *_PER_DAY needs a person, another line of config.js does not', () => {
  const file = 'backend/src/config.js';
  const old = readFileSync(path.join(SOURCE, file), 'utf8');
  const edited = (from, to) => { assert.ok(old.includes(from), from); return asksFor(() => write(file, old), () => write(file, old.replace(from, to))); };
  assert.equal(edited("jobMode('CATALOG_AUDIT_MODE', 'dry-run')", "jobMode('CATALOG_AUDIT_MODE', 'apply')"), file);
  assert.equal(edited("integer('STALE_DELETE_MAX_PER_DAY', 50, 0)", "integer('STALE_DELETE_MAX_PER_DAY', 5000, 0)"), file);
  assert.equal(edited("  staleSourceMode: jobMode('STALE_SOURCE_MODE', 'apply'),\n", ''), file);
  assert.equal(edited("integer('MERGE_BATCH_LIMIT', 50, 1)", "integer('MERGE_BATCH_LIMIT', 60, 1)"), 'ships');
});

test('several files need a person: the migration is named first, then one other, then how many more', () => {
  const [ci, migration] = ['.github/workflows/ci.yml', 'backend/migrations/947_drop.sql'];
  const files = (...names) => asksFor(nothing, () => { write('frontend/lib/x.js'); for (const name of names) write(name); });
  assert.equal(files(ci, migration, 'infra/backup/x.sh', 'scripts/x.sh'), `${migration}, ${ci} và 2 file khác`);
  assert.equal(files(ci, migration), `${migration}, ${ci}`);
  assert.equal(files(migration, 'backend/migrations/948_x.sql'), `${migration} và 1 file khác`);
  assert.equal(files(ci, 'infra/backup/x.sh', 'scripts/x.sh'), `${ci} và 2 file khác`);
});

test('a file name with accents is like any other', () => {
  base();
  const sha = change('frontend/public/ảnh bìa.svg');
  waiting(push(sha));
  tick();
  assert.equal(state(), sha);
});

test('a commit with more file names than a pipe holds is answered like any other', () => {
  const live = base();
  write('.github/workflows/a.yml');
  for (let i = 0; i < 1500; i += 1) write(`frontend/components/some/longer/path/component-${i}.tsx`);
  waiting(push(commit('big')));
  const r = tick();
  assert.equal(r.status, 0, r.out);
  assert.match(r.end, /state=failure .*Run workflow: có .github\/workflows\/a.yml/);
  assert.equal(state(), live);
});

test('a file moved from one service to another rebuilds both', () => {
  base();
  write('backend/src/moved.js', 'export const a = 1;\n'.repeat(30));
  deployed(commit('file'));
  write('frontend/lib/x.js');
  git('mv', 'backend/src/moved.js', 'frontend/lib/moved.js');
  commit('move');
  const r = byHand();
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls.find((call) => call.startsWith('compose build')), / frontend api worker$/);
});

test('the site is down already: a push waits, the button deploys what may be the fix', () => {
  const live = base();
  fault('sick-rev', live);
  const sha = change('backend/src/a.js');
  waiting(push(sha));
  assert.ok(!tick().built);
  assert.equal(state(), live);
  fault('api-down');
  waiting(button(sha));
  const r = tick();
  assert.equal(r.status, 0, r.out);
  assert.equal(state(), sha);
});

test('a file that a deploy only copies is named in the answer', () => {
  base();
  const sha = change('infra/cloudflare/cloudflare-cache-rule.json');
  waiting(push(sha));
  assert.match(tick().end, /state=success .*còn phải áp tay: infra\/cloudflare\/cloudflare-cache-rule.json/);
  assert.equal(state(), sha);
});

test('a deploy that was interrupted: said once; what it left behind is replaced by the next one, never called live', () => {
  const live = base();
  const sha = change('backend/src/a.js');
  const request = push(sha);
  waiting(request);
  mkdirSync(inFake('records'));
  fault(`records/${request.id}.1`, `sha=${sha}\nphase=deploying\nlive=${live}\n`);
  for (const file of ['run/api', 'run/worker', 'tag/api:latest', 'tag/worker:latest']) fault(file, sha);
  assert.match(tick().end, /state=failure .*CẦN XEM NGAY: VPS bị ngắt giữa lúc deploy/);
  assert.deepEqual(tick().st, []);
  const revert = revertLast();
  waiting(push(revert));
  assert.ok(tick().built);
  assert.deepEqual([state(), runs('api'), runs()], [revert, revert, revert]);
  // The same when only the image was built: the next compose up would start it.
  fault('tag/worker:latest', sha);
  const docs = commit('docs');
  waiting(push(docs));
  ticks(2);
  assert.deepEqual([state(), runs(), tagged('worker', 'latest')], [docs, docs, docs]);
});

test('somebody deploys by hand meanwhile: the tick waits, and a second one by hand is refused', async () => {
  const live = base();
  const sha = change('backend/src/a.js');
  waiting(push(sha));
  const other = spawn('flock', [path.join(stack, '.deploy.lock'), '/bin/sleep', '4']);
  const over = new Promise((done) => { other.on('close', done); });
  await new Promise((done) => { setTimeout(done, 400); });
  const r = tick();
  assert.ok(!r.built && !settled(r).length, r.out);
  assert.equal(byHand().status, 75);
  assert.equal(run('rollback.sh').status, 75);
  assert.equal(state(), live);
  await over;
  assert.match(ticks(2).end, /state=success/);
  assert.equal(state(), sha);
});

test('git cleans up in the background after the fetch: the locks are free as soon as the script has ended', () => {
  base();
  // Two loose objects under 17/ are enough to start it; the hook stands for one that takes long, and calls it off.
  const objects = ['a', 'b'].map((name) => '.git/objects/17/' + name.repeat(38)), hook = '.git/hooks/pre-auto-gc';
  for (const object of objects) write(object, '');
  write(hook, '#!/bin/sh\n: >"$FAKE/gc-runs"\n/bin/sleep 2\nexit 1\n');
  chmodSync(inRepo(hook), 0o755);
  git('config', 'gc.auto', '1');
  git('config', 'maintenance.strategy', 'gc'); // newer git defaults to one that never asks this hook
  const free = (lock) => spawnSync('flock', ['-n', lock, 'true']).status === 0;
  waiting(push(change('.github/workflows/x.yml')));
  const refused = tick();
  const tickLock = free(inFake('records/.lock')), started = existsSync(inFake('gc-runs'));
  waiting(button(change('backend/src/a.js')));
  const r = tick();
  const deployLock = free(path.join(stack, '.deploy.lock'));
  git('config', 'gc.auto', '0');
  git('config', '--unset', 'maintenance.strategy');
  for (const file of [...objects, hook]) rmSync(inRepo(file));
  assert.match(refused.end, /bấm Run workflow: có /);
  assert.ok(r.built, r.out);
  assert.ok(started, 'it did not start: this test proves nothing');
  assert.deepEqual({ tickLock, deployLock }, { tickLock: true, deployLock: true });
});

test('an older checkout is refused by hand too', () => {
  base();
  const sha = change('backend/src/a.js');
  waiting(push(sha));
  ticks(2);
  git('checkout', '-q', '-f', '-B', 'main', sha + '~1');
  const r = byHand();
  assert.equal(r.status, 1);
  assert.match(r.out, /take production back/);
  assert.equal(state(), sha);
});

test('in a checkout that is not its own it refuses, and unpushed work survives', () => {
  base();
  const sha = change('backend/src/a.js');
  write('notes.md', 'mine');
  git('add', '-A');
  git('commit', '-qm', 'unpushed');
  const mine = git('rev-parse', 'HEAD');
  rmSync(inRepo('.git/blueflare-autodeploy'));
  waiting(push(sha));
  const r = tick();
  writeFileSync(inRepo('.git/blueflare-autodeploy'), '');
  assert.equal(r.status, 1);
  assert.equal(git('rev-parse', 'main'), mine);
});

test('the log of a deploy is private; an answer is cut between characters under any locale', () => {
  base();
  waiting(push(change('backend/migrations/999_' + 'x'.repeat(100) + '.sql')));
  const r = tick({ LC_ALL: 'C' });
  assert.match(r.end, /bấm Run workflow: có /);
  assert.ok(!r.end.includes('\ufffd'));
  const request = button(change('backend/src/a.js'));
  waiting(request);
  tick();
  assert.equal(statSync(inFake('records', `${request.id}.1.log`)).mode & 0o077, 0);
});

test('deploy.sh dies without a word: never "site giữ nguyên", and the next push waits for a person', () => {
  const live = base();
  const real = readFileSync(inRepo('scripts/deploy.sh'), 'utf8');
  write('scripts/deploy.sh', '#!/usr/bin/env bash\necho half way\nexit 1\n');
  waiting(button(commit('broken tool')));
  const r = tick();
  assert.match(r.end, /state=failure .*CẦN XEM NGAY: deploy.sh dừng bất thường/);
  assert.ok(held());
  assert.equal(state(), live);
  write('scripts/deploy.sh', real);
  commit('tool back');
});

test('the n8n part fails, also on a commit that is live: not "chưa deploy"', () => {
  base();
  const workflow = inRepo('infra/n8n/workflows/blueflare-sync-cycle.json');
  const json = JSON.parse(readFileSync(workflow, 'utf8'));
  writeFileSync(workflow, JSON.stringify({ ...json, meta: { edit: 1 } }));
  const sha = commit('workflow');
  fault('import-fails');
  const request = button(sha);
  waiting(request);
  assert.match(tick().end, /state=failure .*đã deploy, riêng phần n8n lỗi/);
  assert.equal(state(), sha);
  waiting({ ...request, run_attempt: 2 });
  assert.match(tick().end, /state=failure .*đã deploy, riêng phần n8n lỗi/);
  fixed('import-fails');
  waiting({ ...request, run_attempt: 3 });
  const r = tick();
  assert.match(r.end, /state=success/);
  assert.equal(runs(), git('rev-parse', sha + '~1'), 'no container was touched');
});
