// scripts/autodeploy.sh after the web part passed: it watches the new worker until its first cycle is done, and rolls
// back what breaks later. One deploy at a time: what comes meanwhile waits, or replaces what is watched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  ago, applied, base, beat, button, buttonAgain, byHand, change, commit, compose, cycleDone, cycleRuns, cyclesCut, fault, fixed, held, inFake, push,
  run, runs, SOURCE, state, tagged, tick, ticks, waiting,
} from './lib/deploy-sandbox.mjs';

/** A code change went live and its worker is watched: [the rev before, the new one]. */
function watched(request = push) {
  const live = base();
  const sha = change('backend/src/a.js');
  cycleDone(60);
  waiting(request(sha));
  const r = tick();
  assert.match(r.end, /state=pending .*đang chờ worker chạy xong chu kỳ đầu/, r.out);
  assert.equal(state(), sha);
  waiting();
  return [live, sha];
}
const TOO_LATE = { AUTODEPLOY_WORKER_SECONDS: '-1' };

test('cycles cut off twice in a row: rolled back; once is not enough', () => {
  const [live, bad] = watched();
  assert.deepEqual(tick().st, []);
  cyclesCut(1);
  assert.deepEqual(tick().st, []);
  cyclesCut(2);
  const r = tick();
  assert.match(r.end, new RegExp(`${bad} state=failure .*đã lùi về ${live.slice(0, 7)}, site ổn. Lỗi: chu kỳ worker bị ngắt`), r.out);
  assert.deepEqual([state(), runs(), runs('api')], [live, live, live]);
  assert.ok(held());
  assert.deepEqual(tick().st, []);
});

test('the streak goes on from the worker before: only what this version adds is held against it', () => {
  const after = (before, ...then) => {
    base();
    cyclesCut(before);
    const sha = change('backend/src/a.js');
    waiting(push(sha));
    tick();
    waiting();
    assert.equal(runs(), sha);
    return [sha, ...then.map((step) => { step(); return tick(); })];
  };
  // One cycle was lost before the deploy, and one hiccup after it: no reason to go back.
  let [sha, one, two] = after(1, () => cyclesCut(2), () => cyclesCut(3));
  assert.deepEqual(one.st, []);
  assert.match(two.end, new RegExp(`${sha} state=failure .*đã lùi về .*chu kỳ worker bị ngắt`));
  // The repair of a worker that kept failing: it is given its first cycle.
  let good;
  [sha, one, good] = after(5, () => beat({ status: 'running', failure_streak: 5, last_cycle_started_at: ago(20) }), () => cycleDone());
  assert.deepEqual(one.st, []);
  assert.match(good.end, new RegExp(`${sha} state=success .*đã kiểm cả chu kỳ worker đầu tiên`));
  // It repairs nothing: red, but the version before was no better.
  [sha, one] = after(5, () => cyclesCut(7));
  assert.match(one.end, new RegExp(`${sha} state=failure .*chu kỳ worker bị ngắt, nhưng worker đã lỗi từ trước deploy nên không lùi`));
  assert.equal(runs(), sha);
});

test('the streak that a version taken off leaves to the worker put back is no trouble of that one: a bad repair goes back too', () => {
  const repaired = (putBack, then) => {
    const [live] = watched();
    cyclesCut(2);
    assert.match(tick().end, /đã lùi về/);
    putBack();
    const repair = change('backend/src/a.js');
    waiting(button(repair));
    tick();
    waiting();
    assert.equal(runs(), repair);
    then();
    return [tick().end, runs(), live, repair];
  };
  // The button is pressed before the worker that runs again has ended a cycle.
  for (const status of ['starting', 'running']) {
    const [said, now, live] = repaired(() => beat({ status, failure_streak: 2, last_cycle_started_at: ago(5) }), () => cyclesCut(4));
    assert.match(said, new RegExp(`state=failure .*đã lùi về ${live.slice(0, 7)}, site ổn. Lỗi: chu kỳ worker bị ngắt`));
    assert.equal(now, live);
  }
  // It has failed a cycle of its own: then it is in trouble.
  const [said, now, , repair] = repaired(() => cyclesCut(3), () => cyclesCut(5));
  assert.match(said, /state=failure .*nhưng worker đã lỗi từ trước deploy nên không lùi/);
  assert.equal(now, repair);
});

test('no cycle at all in time: rolled back', () => {
  const [live] = watched();
  assert.match(tick(TOO_LATE).end, /state=failure .*đã lùi về .*worker không hoàn thành chu kỳ nào/);
  assert.equal(runs(), live);
});

test('the worker or the api restarts by itself: rolled back', () => {
  for (const service of ['worker', 'api']) {
    const [live] = watched();
    fault('restarts-' + service, '1');
    assert.match(tick().end, new RegExp(`state=failure .*đã lùi về .*${service} tự khởi động lại`));
    assert.equal(state(), live);
  }
});

test('the worker was in trouble before the deploy: red, but the new version is not blamed', () => {
  for (const before of [() => cyclesCut(5), () => cycleDone(3 * 3600), () => cycleRuns(3 * 3600)]) {
    base();
    const sha = change('backend/src/a.js');
    before();
    waiting(push(sha));
    tick();
    waiting();
    assert.match(tick(TOO_LATE).end, /state=failure .*nhưng worker đã lỗi từ trước deploy nên không lùi/);
    assert.deepEqual([state(), runs()], [sha, sha]);
  }
});

test('the worker fails since before and a commit replaces nothing: not green', () => {
  base();
  cyclesCut(3);
  const sha = commit('docs');
  waiting(push(sha));
  const r = tick();
  assert.match(r.end, /state=failure .*đã deploy, nhưng vẫn lỗi như trước: worker/);
  assert.equal(state(), sha);
});

test('a cycle that runs, one that was cut off and a worker that just started are no trouble', () => {
  for (const [before, streak] of [[() => cycleRuns(), 0], [() => cyclesCut(1), 1], [() => beat({ status: 'starting', failure_streak: 0 }), 0]]) {
    const live = base();
    before();
    const docs = commit('docs');
    waiting(push(docs));
    assert.match(tick().end, /state=success/);
    waiting(push(change('backend/src/a.js')));
    before();
    tick();
    waiting();
    cyclesCut(streak + 2);
    assert.match(tick().end, /state=failure .*đã lùi về/, 'rolled back as ever');
    assert.equal(runs(), live);
  }
});

test('no tick falls between two long cycles: that the next one has begun is enough', () => {
  const [, sha] = watched();
  cycleRuns(30);
  assert.deepEqual(tick().st, []);
  assert.deepEqual(tick().st, []);
  cycleRuns(5);
  assert.match(tick().end, new RegExp(`${sha} state=success .*đã kiểm cả chu kỳ worker đầu tiên`));
});

/** A code change goes live while the live worker reports `before`; its own worker then reports `after`. */
function phasesOf(before, after, also = () => {}) {
  base();
  also();
  const sha = change('backend/src/a.js');
  cycleDone(60, before);
  waiting(push(sha));
  tick();
  waiting();
  assert.equal(runs(), sha);
  after();
  return [sha, tick()];
}

test('the first cycle ends, but phases fail in it that did not before: red with their names, and the version stays', () => {
  // Between two cycles, and when the next one has begun already.
  for (const after of [() => cycleDone(-5, ['image-prewarm', 'mdblist-ratings']), () => { cycleRuns(30, []); tick(); cycleRuns(5, ['image-prewarm', 'mdblist-ratings']); }]) {
    const [sha, r] = phasesOf(['mdblist-ratings'], after);
    assert.match(r.end, new RegExp(`${sha} state=failure description=bước worker mới lỗi: image-prewarm; đã deploy và vẫn đang chạy. Xem Telegram hoặc log worker `));
    assert.deepEqual([state(), runs(), held()], [sha, sha, false]);
    assert.deepEqual(tick().st, []);
  }
});

// deploy.yml closes the open issues on an answer that begins with this.
const CLOSES = readFileSync(path.join(SOURCE, '.github/workflows/deploy.yml'), 'utf8').match(/startsWith\(steps\.vps\.outputs\.text, '([^']+)'\)/)[1];

test('no phase fails after the deploy, or a worker that does not report them: green, and it closes the open issues', () => {
  for (const [before, after] of [[['tmdb-match'], []], [undefined, undefined], [[], 'x'], [[], null]]) {
    const [sha, r] = phasesOf(before, () => cycleDone(-5, after));
    assert.match(r.end, new RegExp(`${sha} state=success description=${CLOSES} .*đã kiểm cả chu kỳ worker đầu tiên`), JSON.stringify([before, after]) + r.out);
  }
});

test('a phase that failed before the deploy too: green, but it is named and closes no issue, also when the worker stays', () => {
  const [sha, r] = phasesOf(['image-prewarm', 'tmdb-match'], () => cycleDone(-5, ['tmdb-match']));
  assert.match(r.end, new RegExp(`${sha} state=success description=đã deploy, đã kiểm cả chu kỳ worker đầu tiên; bước worker vẫn lỗi như trước: tmdb-match `), r.out);
  const docs = commit('docs');
  waiting(push(docs));
  const same = tick();
  assert.match(same.end, new RegExp(`${docs} state=success description=đã deploy, đã kiểm, .*; bước worker vẫn lỗi như trước: tmdb-match `), same.out);
  for (const { end } of [r, same]) assert.ok(!end.includes('description=' + CLOSES), end);
});

test('many new failing phases: three names and a number, only names that look like one, and what else there is to say', () => {
  const failing = ['nguonc-head', '$(id) <b>', 'tmdb-identity-promote', 'A', 'invalidate-enrichment', 'backfill', 'tmdb-images'];
  const [, r] = phasesOf(undefined, () => cycleDone(-5, failing), () => { fault('check-always-bad'); fault('no-browser'); });
  assert.match(r.out, /failure: bước worker mới lỗi: nguonc-head, tmdb-identity-promote, invalidate-enrichment và 2 bước khác; đã deploy và vẫn đang chạy; vẫn lỗi như trước: trang phim; chưa mở thử bằng trình duyệt\. Xem Telegram hoặc log worker\n/);
  assert.match(r.end, /description=bước worker mới lỗi: nguonc-head, .* và 2 bước khác; đã deploy và vẫn đang chạy/, 'within the 138 characters');
});

test('a second push waits until the first one has passed; the waiting run hears of it once', () => {
  const [, first] = watched();
  const second = change('backend/src/b.js');
  waiting(push(second));
  const r = tick();
  assert.ok(!r.built);
  assert.match(r.end, new RegExp(`${second} state=pending .*đang chờ worker của bản trước`));
  assert.deepEqual(tick().st, []);
  cycleDone();
  const passed = tick();
  assert.match(passed.st[0], new RegExp(`${first} state=success`));
  assert.equal(state(), second, passed.out);
});

test('a docs-only commit by the button does not end the watch: the worker that fails later still goes back', () => {
  const [live, bad] = watched();
  const docs = commit('docs');
  waiting(button(docs));
  assert.match(tick().end, new RegExp(`${docs} state=pending .*đang chờ worker của bản trước`));
  cyclesCut(3);
  const r = tick();
  assert.match(r.st[0], new RegExp(`${bad} state=failure .*đã lùi về`));
  assert.match(r.st[1], new RegExp(`${docs} state=failure .*bản này đã phải lùi sau lúc bạn bấm`));
  assert.deepEqual([state(), runs()], [live, live]);
});

test('a deploy that leaves the worker alone does not end its watch, by the button or by hand', () => {
  for (const deploy of [(sha) => { waiting(button(sha)); tick(); waiting(); }, () => byHand()]) {
    const [live, first] = watched();
    const front = change('frontend/lib/a.js');
    deploy(front);
    assert.deepEqual([state(), runs('frontend'), runs()], [front, front, first]);
    cyclesCut(3);
    assert.match(tick().end, new RegExp(`${first} state=failure .*đã lùi về ${live.slice(0, 7)}`));
    assert.deepEqual([runs(), runs('api'), runs('frontend')], [live, live, front]);
  }
});

test('the button pressed twice, and the worker fails later: the second press does not deploy it again', () => {
  const [live, bad] = watched(button);
  cyclesCut(3);
  waiting(button(bad));
  const r = tick();
  assert.ok(!r.built, r.out);
  assert.deepEqual([state(), runs()], [live, live]);
  assert.match(r.end, /bản này đã phải lùi/);
});

test('the button does not wait for the check of the version before: other code may be its fix', () => {
  const [, first] = watched();
  const second = change('backend/src/b.js');
  waiting(button(second));
  tick();
  assert.equal(state(), second);
  waiting();
  cycleDone();
  assert.match(ticks(2).st.join('\n'), new RegExp(`${second} state=success .*đã kiểm cả chu kỳ worker đầu tiên(.|\n)*${first} state=success .*bản mới hơn đã thay`));
});

test('the version put in its place goes back: the one before it runs again and is watched on', () => {
  for (const good of [true, false]) {
    const [, first] = watched();
    cycleRuns(50);
    assert.deepEqual(tick().st, [], 'its first cycle has begun');
    waiting(button(change('backend/src/b.js')));
    const second = tick();
    assert.ok(!second.st.some((line) => line.includes(first)), 'nothing is known about it yet');
    waiting();
    cyclesCut(3);
    const r = tick();
    assert.match(r.end, new RegExp(`state=failure .*đã lùi về ${first.slice(0, 7)}`));
    assert.equal(r.st.length, 1);
    assert.equal(runs(), first);
    cycleRuns();
    assert.deepEqual(tick().st, [], 'the watch starts over: this is another first cycle, not the one after it');
    if (good) cycleDone(); else cyclesCut(2);
    const last = tick();
    assert.match(last.end, new RegExp(first + (good ? ' state=success .*đã kiểm cả chu kỳ worker đầu tiên' : ' state=failure .*CẦN XEM NGAY: chu kỳ worker bị ngắt, không tự lùi được')));
  }
});

test('replaced by hand while it is watched: a newer version, or back to the old one', () => {
  watched();
  const newer = change('backend/src/b.js');
  assert.equal(byHand().status, 0);
  assert.match(tick().end, /state=success .*bản mới hơn đã thay/);
  assert.equal(state(), newer);

  const [live] = watched();
  const r = run('rollback.sh');
  assert.equal(r.status, 0, r.out);
  assert.equal(state(), live);
  assert.match(tick().end, /state=failure .*đã bị lùi bằng tay/);
});

test('another deploy left its own :prev: the watch does not roll back onto something else', () => {
  const [, sha] = watched();
  const bad = change('backend/src/b.js');
  fault('bad-rev', bad);
  assert.equal(byHand().status, 10);
  assert.deepEqual([runs(), tagged('worker', 'prev')], [sha, sha]);
  cyclesCut(3);
  const r = tick();
  assert.match(r.end, /state=failure .*CẦN XEM NGAY: chu kỳ worker bị ngắt, không tự lùi được vì ảnh của bản trước không còn/);
  assert.equal(runs(), sha);
});

test('only compose.yml changed: watched too, but there is no image to go back to', () => {
  for (const trouble of ['worker', 'api']) {
    base();
    compose('watched ' + trouble);
    const sha = commit('compose');
    cycleDone(60);
    waiting(button(sha));
    assert.match(tick().end, /state=pending .*đang chờ worker/);
    waiting();
    if (trouble === 'worker') cyclesCut(3); else fault('restarts-api', '3');
    const r = tick();
    assert.match(r.end, /state=failure .*CẦN XEM NGAY: .*Chỉ đổi compose.yml nên không tự lùi: Revert rồi bấm Run workflow/);
    assert.equal(state(), sha);
  }
});

test('code and compose.yml changed: only the images go back, the answer says so, and the button puts compose.yml back too', () => {
  const live = base();
  compose('kept-by-the-rollback');
  const sha = change('backend/src/a.js');
  cycleDone(60);
  waiting(button(sha));
  tick();
  waiting();
  cyclesCut(3);
  assert.match(tick().end, /state=failure .*đã lùi về .*\(compose.yml vẫn là bản mới\)/);
  assert.equal(runs(), live);
  assert.match(applied(), /kept-by-the-rollback/);
  waiting(buttonAgain(live));
  assert.match(tick().end, /state=pending .*đang chờ worker/);
  assert.doesNotMatch(applied(), /kept-by-the-rollback/);
  // Nothing was built, so there is no image to go back to, whatever the deploy before had built.
  waiting();
  cyclesCut(2);
  assert.match(tick().end, /state=failure .*CẦN XEM NGAY: .*Chỉ đổi compose.yml nên không tự lùi/);
  assert.equal(runs(), live);
});

test('the rollback of the watch fails: said loudly', () => {
  watched();
  cyclesCut(3);
  fault('recreate-fails');
  assert.match(tick().end, /state=failure .*CẦN XEM NGAY: chu kỳ worker bị ngắt, và lùi về bản cũ không thành công/);
  assert.ok(held());
});

test('a container replaced by neither a deploy nor a rollback: not green', () => {
  const [, sha] = watched();
  fault('run/worker', 'f'.repeat(40) + '\n');
  assert.match(tick().end, /state=failure .*CẦN XEM NGAY: container bị thay ngoài deploy/);
  assert.equal(state(), sha);
  assert.ok(held());
});

test('the button on the live commit after an unclear end: checked again, and the hold is gone', () => {
  const [, sha] = watched();
  fault('run/worker', 'f'.repeat(40) + '\n');
  tick();
  waiting(buttonAgain(sha));
  const r = tick();
  assert.ok(r.built, r.out);
  assert.equal(runs(), sha);
  cycleDone();
  waiting();
  assert.match(tick().end, /state=success/);
  assert.ok(!held());
});

test('the deploy goes on watching while GitHub cannot be reached; the answer is sent when it can', () => {
  const [live, bad] = watched();
  fault('gh-down');
  cyclesCut(3);
  tick();
  assert.equal(runs(), live, 'rolled back all the same');
  fixed('gh-down');
  const file = readdirSync(inFake('records')).find((name) => /^\d+\.\d+$/.test(name));
  assert.match(readFileSync(inFake('records', file), 'utf8'), /phase=answer\n$/);
  fault('records/.github', 'until=0\ntries=1\n');
  assert.match(tick().end, new RegExp(`${bad} state=failure .*đã lùi về`));
});

test('the build of the next version fails while this one is watched: it can still go back', () => {
  const [live, first] = watched();
  waiting(button(change('backend/src/b.js')));
  fault('build-fails');
  assert.match(tick().end, /state=failure .*chưa deploy, site giữ nguyên: build failed/);
  assert.deepEqual([runs(), tagged('api', 'latest'), tagged('worker', 'latest'), tagged('worker', 'prev')], [first, first, first, live]);
  waiting();
  cyclesCut(3);
  assert.match(tick().end, new RegExp(`${first} state=failure .*đã lùi về ${live.slice(0, 7)}, site ổn`));
  assert.deepEqual([state(), runs(), runs('api')], [live, live, live]);
});
