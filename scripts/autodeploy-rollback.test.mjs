// scripts/autodeploy.sh, deploy.sh and rollback.sh when the new version is bad: what goes back, what is said about it, and
// that no later step brings the bad version back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  applied, base, button, buttonAgain, byHand, change, commit, compose, cyclesCut, fault, fixed, held, push, revertLast, run, runs, stack,
  state, tagged, tick, ticks, waiting,
} from './lib/deploy-sandbox.mjs';

/** A version that breaks a page, asked for and not yet deployed: [the live rev, the bad one]. */
function badVersion() {
  const live = base();
  const bad = change('backend/src/a.js');
  fault('bad-rev', bad);
  waiting(push(bad));
  return [live, bad];
}
const short = (sha) => sha.slice(0, 7);
const everywhere = (sha) => { for (const service of ['api', 'worker']) assert.deepEqual([runs(service), tagged(service, 'latest')], [sha, sha], service); };

test('a page breaks: rolled back, checked again, red with the name of the check; not tried again', () => {
  const [live, bad] = badVersion();
  const r = tick();
  assert.match(r.end, new RegExp(`${bad} state=failure .*đã lùi về ${short(live)}, site ổn. Lỗi: trang phim`), r.out);
  assert.equal(state(), live);
  everywhere(live);
  assert.equal(tagged('worker', 'undone'), bad);
  assert.ok(held());
  const next = tick();
  assert.deepEqual([next.built, next.st], [false, []]);
});

test('the new api does not answer: rolled back, the old version is fine', () => {
  const live = base();
  const bad = change('backend/src/a.js');
  fault('sick-rev', bad);
  waiting(push(bad));
  assert.match(tick().end, /state=failure .*đã lùi về .*site ổn. Lỗi: không qua kiểm tra sức khoẻ/);
  everywhere(live);
});

test('still failing after the rollback: said loudly', () => {
  for (const fault_ of ['check-stays-bad', 'page-broken', 'worker-sick']) {
    const [live] = badVersion();
    fault(fault_);
    const r = tick();
    assert.match(r.end, fault_ === 'worker-sick' ? /state=failure / : /state=failure .*SITE ĐANG LỖI, lùi về/, fault_ + r.out);
    assert.equal(state(), live);
    everywhere(live);
  }
});

test('a security check fails: the public text does not say which', () => {
  badVersion();
  fault('bad-is-secret');
  const r = tick();
  assert.match(r.end, /Lỗi: bảo mật/);
  assert.ok(!r.st.join().includes('CORS'));
});

test('what failed before the deploy and still does: not rolled back, but red and named', () => {
  base();
  const sha = change('backend/src/a.js');
  fault('check-always-bad');
  waiting(push(sha));
  const r = ticks(2);
  assert.match(r.end, /state=failure .*đã deploy, nhưng vẫn lỗi như trước: trang phim/, r.out);
  assert.equal(state(), sha);
  everywhere(sha);
});

test('after a rollback a push waits for the button; then it ships and the hold is gone', () => {
  const [live] = badVersion();
  tick();
  waiting(push(commit('docs')));
  const r = tick();
  assert.match(r.end, /state=failure .*lần trước đã phải lùi bản. Bấm Run workflow/);
  assert.ok(!r.built);
  assert.equal(state(), live);
  const fix = change('backend/src/a.js');
  waiting(button(fix));
  assert.match(ticks(2).end, /state=success/);
  assert.equal(state(), fix);
  assert.ok(!held());
});

test('the record after a rollback names the version before, although its images are older', () => {
  base();
  waiting(push(change('backend/src/a.js')));
  ticks(2);
  const live = change('frontend/lib/a.js');
  waiting(push(live));
  ticks(2);
  waiting(push(change('backend/src/a.js')));
  tick();
  waiting();
  cyclesCut(3);
  assert.match(tick().end, new RegExp('đã lùi về ' + short(live)));
  assert.equal(state(), live);
  // So a revert is no change at all and goes by itself.
  waiting(push(revertLast()));
  const r = tick();
  assert.match(r.end, /state=success/);
  assert.ok(!r.built);
});

test('after a rollback a revert goes by itself, and the button on the live commit is enough too: nothing built, the hold is gone', () => {
  for (const settled of [() => push(revertLast()), () => buttonAgain(state())]) {
    badVersion();
    tick();
    const request = settled();
    waiting(request);
    const r = tick();
    assert.match(r.end, /state=success .*đang chạy trên/, r.out);
    assert.equal('deploy ' + state(), request.display_title);
    assert.ok(!held() && !r.built, request.event);
  }
});

test('the button pressed twice: the second press does not deploy what the first one had to take off', () => {
  const live = base();
  const bad = change('backend/migrations/950_x.sql');
  fault('bad-rev', bad);
  waiting(button(bad), button(bad));
  assert.match(tick().end, /state=failure .*đã lùi về/);
  const second = tick();
  assert.match(second.end, /state=failure .*bản này đã phải lùi sau lúc bạn bấm. Vẫn muốn thử lại thì bấm Run workflow lần nữa/);
  assert.ok(!second.built);
  // The same code under another commit is no news either. Pressed after the rollback, it is meant.
  const docs = commit('docs');
  waiting(button(docs, { run_started_at: '2026-01-01T00:00:00Z' }));
  assert.match(tick().end, /bản này đã phải lùi/);
  everywhere(live);
  fixed('bad-rev');
  waiting(buttonAgain(docs));
  assert.match(ticks(2).end, /state=success/);
  everywhere(docs);
});

test('deploy.sh by hand: the same check, the same rollback, its own exit status', () => {
  const [live] = badVersion();
  const r = byHand();
  assert.equal(r.status, 10, r.out);
  assert.match(r.out, /REGRESSED: trang phim/);
  everywhere(live);
  assert.equal(state(), live);
});

test('rollback.sh after a deploy that rolled back by itself: nothing to do, the bad version does not return', () => {
  const [live, bad] = badVersion();
  tick();
  const r = run('rollback.sh');
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /nothing to do/);
  everywhere(live);
  assert.equal(state(), live);
  assert.equal(tagged('worker', 'undone'), bad);
});

test('rollback.sh by hand: holds, a second one does nothing, --to undone rolls forward', () => {
  const live = base();
  const sha = change('backend/src/a.js');
  waiting(push(sha));
  ticks(2);
  assert.equal(run('rollback.sh').status, 0);
  everywhere(live);
  assert.equal(state(), live);
  assert.ok(held());
  assert.match(run('rollback.sh').out, /nothing to do/);
  everywhere(live);
  const forward = run('rollback.sh', ['--to', 'undone']);
  assert.equal(forward.status, 0, forward.out);
  everywhere(sha);
  assert.equal(state(), sha);
});

test('--to undone is for the last rollback only: after the next good deploy it finds nothing', () => {
  badVersion();
  tick();
  fixed('bad-rev');
  const fix = change('backend/src/a.js');
  waiting(button(fix));
  assert.match(ticks(2).end, /state=success/);
  const r = run('rollback.sh', ['--to', 'undone']);
  assert.equal(r.status, 1);
  assert.match(r.out, /no such image: blueflare-api:undone blueflare-worker:undone \(nothing was changed\)/);
  assert.ok(!held());
  everywhere(fix);
});

test('rollback.sh --to a release: what ran becomes :prev, and a plain rollback returns to it, the record too', () => {
  const release = base();
  for (const service of ['frontend', 'api', 'worker', 'backup']) fault(`tag/${service}:v1`, release);
  const front = change('frontend/lib/a.js');
  waiting(push(front));
  ticks(2);
  const live = change('backend/src/a.js');
  waiting(push(live));
  ticks(2);
  const now = () => [runs('frontend'), runs('api'), runs(), state()];
  const there = run('rollback.sh', ['--to', 'v1']);
  assert.equal(there.status, 0, there.out);
  assert.deepEqual(now(), [release, release, release, release]);
  assert.equal(run('rollback.sh').status, 0);
  assert.deepEqual(now(), [front, live, live, live]);
});

const stackCompose = () => readFileSync(path.join(stack, 'compose.yml'), 'utf8');

test('compose.yml changed and the check cannot run: nothing moves, and the next try still applies it', () => {
  base();
  const old = stackCompose();
  compose('new-41');
  const sha = commit('compose');
  fault('check-cannot-run');
  waiting(button(sha));
  tick();
  assert.equal(stackCompose(), old);
  fixed('check-cannot-run');
  tick();
  assert.match(applied(), /new-41/);
  assert.equal(state(), sha);
});

test('compose.yml changed and the build fails: the deploy of the fix still applies it', () => {
  base();
  compose('new-42');
  fault('build-fails');
  waiting(button(change('backend/src/a.js')));
  assert.match(tick().end, /state=failure .*chưa deploy, site giữ nguyên: build failed/);
  assert.doesNotMatch(applied(), /new-42/);
  fixed('build-fails');
  const fix = change('backend/src/a.js');
  waiting(button(fix));
  const r = tick();
  assert.equal(state(), fix);
  assert.match(applied(), /new-42/);
  assert.ok(r.calls.some((call) => /^compose up .* postgres valkey /.test(call)), 'every service gets it, not only those built');
});

test('only compose.yml changed and the site breaks: it goes back too, and the answer is true', () => {
  const live = base();
  const old = stackCompose();
  compose('breaks-43');
  fault('bad-compose', 'breaks-43');
  waiting(button(commit('compose')));
  const r = tick();
  assert.match(r.end, /state=failure .*đã lùi về/);
  assert.equal(stackCompose(), old);
  assert.doesNotMatch(applied(), /breaks-43/);
  assert.equal(state(), live);
  assert.ok(held());
});
