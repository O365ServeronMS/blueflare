// scripts/autodeploy.sh when GitHub refuses, is down or hangs: it asks less and less, and no answer is lost. And the
// steps of .github/workflows/deploy.yml, run for real against a fake gh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  asked, base, change, commit, env, fake, fault, fixed, inFake, older, pauseOver, push, record, SOURCE, state, tick, ticks, waiting,
} from './lib/deploy-sandbox.mjs';

const calls = () => readFileSync(inFake('gh-calls'), 'utf8');
const pauses = (count) => Array.from({ length: count }, () => { const r = tick(); pauseOver(); return Number(r.out.match(/the next request in (\d+) s/)?.[1]); });

test('nothing to do: one request a tick, and GitHub is asked whether something changed instead of asked again', () => {
  base();
  tick();
  assert.doesNotMatch(calls(), /If-None-Match/);
  ticks(3);
  assert.equal(asked(), 4);
  assert.equal(calls().match(/If-None-Match/g).length, 3);
  // Every ten minutes in full.
  older(inFake('records/.idle'), 11);
  tick();
  assert.equal(calls().match(/If-None-Match/g).length, 3);
  const sha = commit('docs');
  waiting(push(sha));
  assert.match(tick().end, /state=success/);
});

test('GitHub refuses: no further request before the time it names, else 1, 2, 4 ... 30 minutes', () => {
  base();
  fault('gh-refuses', '403 Forbidden|Retry-After: 300');
  assert.match(tick().out, /GitHub: 403 .* the next request in 300 s/);
  ticks(5);
  assert.equal(asked(), 1);
  fault('gh-refuses', '403 Forbidden');
  fixed('records/.github');
  assert.deepEqual(pauses(7), [60, 120, 240, 480, 960, 1800, 1800]);
  fixed('gh-refuses');
  const sha = commit('docs');
  waiting(push(sha));
  assert.match(tick().end, /state=success/);
  assert.equal(state(), sha);
  // Counted from the start the next time.
  fault('gh-refuses', '403 Forbidden');
  assert.deepEqual(pauses(1), [60]);
});

test('the quota is used up: waits until the time GitHub gives', () => {
  base();
  const reset = Math.floor(Date.now() / 1000) + 900;
  fault('gh-refuses', `403 Forbidden|X-Ratelimit-Remaining: 0|X-Ratelimit-Reset: ${reset}`);
  const wait = Number(tick().out.match(/the next request in (\d+) s/)[1]);
  assert.ok(wait > 880 && wait <= 900, String(wait));
});

test('GitHub is down, hangs or sends half an answer: 8 minutes at most between two tries', () => {
  for (const [name, seconds] of [['gh-down', [60, 120, 240, 480, 480]], ['gh-hangs', [60, 120]]]) {
    base();
    fault(name);
    const from = Date.now();
    assert.deepEqual(pauses(seconds.length), seconds, name);
    assert.ok(Date.now() - from < 20_000, name + ': a call that hangs is cut off');
    fixed(name);
    const sha = commit('docs');
    waiting(push(sha));
    assert.match(tick().end, /state=success/);
  }
  base();
  fault('runs.json', '{"workflow_runs": [{"id": 1');
  assert.match(tick().out, /GitHub: 200 .*the next request in 60 s/);
  pauseOver();
  const sha = commit('docs');
  waiting(push(sha));
  assert.match(tick().end, /state=success/, 'half an answer was not remembered as "nothing waits"');
});

test('an answer that GitHub does not take: sent later, less and less often, and given up when nobody waits any more', () => {
  base();
  const request = push(change('backend/migrations/901_x.sql'));
  waiting(request);
  fault('post-fails');
  assert.equal(tick().st.length, 0);
  assert.match(record(request), /phase=answer\n$/);
  waiting();
  const before = asked();
  ticks(5);
  assert.equal(asked(), before, 'asked again within the pause');
  pauseOver();
  fixed('post-fails');
  const r = tick();
  assert.equal(r.st.length, 1);
  assert.match(r.end, /state=failure .*bấm Run workflow: có /);
  assert.deepEqual(tick().st, []);

  const lost = push(change('backend/migrations/902_x.sql'));
  waiting(lost);
  fault('post-fails');
  tick();
  waiting();
  older(inFake('records', `${lost.id}.1`), 130);
  fixed('post-fails');
  pauseOver();
  assert.match(tick().out, /nobody waits for the answer any more/);
  assert.match(record(lost), /phase=done\n$/);
  assert.deepEqual(tick().st, []);
});

test('should GitHub count bytes instead of characters, a shorter text is sent', () => {
  base();
  fault('bytes-count');
  waiting(push(change('backend/migrations/903_ghi_chú_dài_để_vượt_giới_hạn_của_github_khi_đếm_theo_byte.sql')));
  const r = tick();
  assert.match(r.end, /state=failure description=cần bạn bấm Run workflow: có backend\/migration/);
  assert.ok(Buffer.byteLength(r.end.match(/description=(.*) target_url/)[1]) <= 140);
  assert.deepEqual(tick().st, []);
});

const yml = readFileSync(path.join(SOURCE, '.github/workflows/deploy.yml'), 'utf8');
/** The shell text of a step. */
const step = (name) => { const text = yml.split('- name: ' + name)[1].split(/\n {6}- name:/)[0]; return text.slice(text.indexOf('run: |\n') + 7).replace(/^ {10}/gm, ''); };
function runStep(body, extra) {
  for (const file of ['out', 'summary', 'gh-calls']) fault(file);
  const r = spawnSync('bash', ['-eo', 'pipefail', '-c', body], {
    encoding: 'utf8',
    env: env({ PATH: inFake('b') + ':' + env().PATH, SHA: 'abcdef1234', RUN: 'https://g/runs/9/attempts/2', GH_REPO: 'o/r', GITHUB_REPOSITORY_OWNER: 'steve', GITHUB_STEP_SUMMARY: inFake('summary'), GITHUB_OUTPUT: inFake('out'), ...extra }),
  });
  return { ...r, output: readFileSync(inFake('out'), 'utf8') };
}
const status = (value, attempt = 2, more = {}) => ({ state: value, context: 'production', target_url: 'https://g/runs/9/attempts/' + attempt, description: 'mô tả ' + value, creator: { login: 'steve' }, ...more });

test('deploy.yml waits for its own answer only', () => {
  base();
  const wait = 'i=0\n' + step('Wait for the VPS').replace('SECONDS < 6000', 'i++ < 4').replace('SECONDS > 1500', 'i > 2');
  const answers = (...list) => { fault('st.json', JSON.stringify(list)); return runStep(wait); };
  assert.equal(answers(status('success')).status, 0);
  const red = answers(status('failure'), status('success', 1));
  assert.deepEqual([red.status, red.output], [1, 'text=mô tả failure\n']);
  for (const other of [status('success', 1), status('success', 2, { context: 'x' }), status('success', 2, { creator: { login: 'mallory' } })]) {
    const r = answers(other);
    assert.equal(r.status, 1);
    assert.match(r.output, /không trả lời/);
  }
  const silent = answers(status('pending'));
  assert.equal(silent.status, 1);
  assert.match(silent.output, /không báo kết quả/);
});

test('a failure opens a locked issue for the owner; a green deploy closes it and the older ones', () => {
  base();
  mkdirSync(path.join(fake, 'b'));
  writeFileSync(inFake('b/gh'), '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >>"$FAKE/gh-calls"\n[[ $2 == create ]] && echo https://github.com/o/r/issues/7\n[[ $1 == api && $2 == "repos/o/r/issues?"*"creator=github-actions%5Bbot%5D"* ]] && jq -r "${!#}" "$FAKE/issues.json"\nexit 0\n');
  chmodSync(inFake('b/gh'), 0o755);
  const told = runStep(step('Tell the owner'), { TEXT: 'đã lùi; $(touch "$FAKE/pwned") `id`' });
  assert.equal(told.status, 0, told.stderr);
  assert.match(calls(), /issue create --title \[deploy\] abcdef1: đã lùi; \$\(touch "\$FAKE\/pwned"\) `id` --assignee steve/);
  assert.match(calls(), /issue lock https:\/\/github.com\/o\/r\/issues\/7/);
  assert.throws(() => readFileSync(inFake('pwned')));
  // Its own, older ones; not that of a newer run, nor an issue of somebody else.
  const issue = (number, run, title = '[deploy] abcdef1: x') => ({ number, title, body: `- Commit: x\n- Lần chạy: https://github.com/o/r/actions/runs/${run}/attempts/1\n` });
  fault('issues.json', JSON.stringify([issue(7, 900), issue(8, 901), issue(9, 902), { number: 10, title: '[deploy] by hand', body: 'no run' }, issue(11, 800, 'a bug')]));
  const closed = runStep(step('Close what this deploy settles'), { GITHUB_RUN_ID: '901' });
  assert.equal(closed.status, 0, closed.stderr);
  assert.deepEqual(calls().match(/issue close .*/g), ['issue close 7', 'issue close 8', 'issue close 10']);
});

test('deploy.yml: no secret, no checkout, no foreign action, no text of an event inside a script, forks left out', () => {
  assert.doesNotMatch(yml, /secrets\.|\buses:|pull_request_target|contents: write/);
  assert.match(yml, /workflow_run\.event == 'push'/);
  for (const block of yml.split('run: |').slice(1)) assert.ok(!block.split(/\n {6}- name:/)[0].includes('${{'));
});
