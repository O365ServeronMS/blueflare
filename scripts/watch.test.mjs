// The step of .github/workflows/watch.yml, run for real against a fake curl: when it calls the site broken, and what it says.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const workflows = path.join(import.meta.dirname, '../.github/workflows');
const yml = readFileSync(path.join(workflows, 'watch.yml'), 'utf8');
const step = yml.slice(yml.indexOf('run: |\n') + 7).replace(/^ {10}/gm, '');
const work = mkdtempSync(path.join(os.tmpdir(), 'bf-watch-'));
after(() => rmSync(work, { recursive: true, force: true }));
const bin = path.join(work, 'bin');
mkdirSync(bin);
// Answers from plan.json: { home, js, health }, each a list with one [status, body, headers] a try; the last one stays.
writeFileSync(path.join(bin, 'curl'), `#!/usr/bin/env node
const fs = require('node:fs');
const url = process.argv.at(-1);
const kind = url.endsWith('/api/health') ? 'health' : url.includes('/_next/static/') ? 'js' : 'home';
fs.appendFileSync('calls', url + '\\n');
const plan = JSON.parse(fs.readFileSync('plan.json', 'utf8'));
const nth = fs.readFileSync('calls', 'utf8').split('\\n').filter((line) => line.startsWith('https://phim.bluesia.net/?')).length - 1;
const [status, body = '', headers = ''] = plan[kind][Math.min(nth, plan[kind].length - 1)];
if (!status) { process.stdout.write('000'); process.exit(28); }
fs.writeFileSync('head', 'HTTP/2 ' + status + '\\r\\n' + headers);
fs.writeFileSync('body', body);
process.stdout.write(String(status));
`);
writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\necho "$1" >>slept\n');
for (const name of ['curl', 'sleep']) chmodSync(path.join(bin, name), 0o755);

const HOME = [200, '<a href="/movie/x">x</a><script src="/_next/static/chunks/a-1.js"></script><script src="/_next/static/chunks/b.js">'];
const health = (more = {}) => [200, JSON.stringify({ postgres: { ok: true }, valkey: { ok: true }, worker: { ok: true }, ...more })];
function look(plan) {
  for (const file of ['calls', 'slept', 'summary']) writeFileSync(path.join(work, file), '');
  writeFileSync(path.join(work, 'plan.json'), JSON.stringify({ home: [HOME], js: [[200, 'x']], health: [health()], ...plan }));
  // As GitHub starts a run step without `shell`.
  const r = spawnSync('bash', ['-e', '-c', step], { cwd: work, encoding: 'utf8', env: { PATH: bin + ':' + process.env.PATH, GITHUB_STEP_SUMMARY: 'summary' } });
  const lines = (file) => readFileSync(path.join(work, file), 'utf8').split('\n').filter(Boolean);
  return { status: r.status, out: r.stdout + r.stderr, calls: lines('calls'), slept: lines('slept').map(Number), said: lines('summary').join() };
}

test('a site that works is green after three requests, the page past the edge cache and a file it links', () => {
  const r = look({});
  assert.equal(r.status, 0, r.out);
  assert.equal(r.calls.length, 3);
  assert.match(r.calls[0], /^https:\/\/phim\.bluesia\.net\/\?_check=\d+$/);
  assert.deepEqual(r.calls.slice(1), ['https://phim.bluesia.net/_next/static/chunks/a-1.js', 'https://img.bluesia.net/api/health']);
  assert.deepEqual(r.slept, []);
});

test('broken three times: red, and it says what', () => {
  const refused = [403, 'Just a moment', 'cf-mitigated: challenge\r\n'];
  for (const [plan, said] of [
    [{ home: [[0]] }, 'trang chủ: không trả lời'],
    [{ home: [[522, 'x']] }, 'trang chủ: 522'],
    [{ home: [[200, '<h1>Đã có lỗi</h1>']] }, 'trang chủ không có phim nào'],
    [{ home: [[200, '<a href="/movie/x">']] }, 'trang chủ không có file JS nào'],
    [{ js: [[404]] }, 'file JS của trang chủ: 404'],
    [{ health: [[502, '<html>']] }, 'API: 502'],
    [{ health: [[0]] }, 'API: không trả lời'],
    [{ health: [[503, health({ worker: { ok: false, reason: 'stale' }, valkey: { ok: false } })[1]]] }, 'API báo hỏng: valkey, worker'],
    [{ health: [[200, '{}']] }, 'API báo hỏng: postgres, valkey, worker'],
    [{ home: [refused] }, 'Cloudflare chặn máy kiểm (403), chưa chắc site hỏng'],
    [{ home: [[503, 'x', 'cf-mitigated: challenge\r\n']] }, 'Cloudflare chặn máy kiểm (503), chưa chắc site hỏng'],
    [{ js: [[403]] }, 'Cloudflare chặn máy kiểm (403), chưa chắc site hỏng'],
    [{ health: [[429]] }, 'Cloudflare chặn máy kiểm (429), chưa chắc site hỏng'],
  ]) {
    const r = look(plan);
    assert.equal(r.status, 1, r.out);
    assert.equal(r.said, said);
    assert.match(r.out, new RegExp('::error title=phim\\.bluesia\\.net::'));
    assert.equal(r.slept.length, 2);
    const minutes = r.slept.reduce((sum, seconds) => sum + seconds, 0) / 60;
    assert.ok(minutes >= 4 && minutes <= 5, 'longer than the restarts of a deploy: ' + minutes);
  }
});

test('a deploy restarts things: broken twice and then fine is green', () => {
  const r = look({ home: [[502], HOME], health: [health(), health({ worker: { ok: false } }), health()] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /lần 1: trang chủ: 502\nlần 2: API báo hỏng: worker\nsite ổn/);
});

test('it holds no right, no secret and no foreign action, and cannot start a deploy', () => {
  assert.match(yml, /^permissions: \{\}$/m);
  assert.doesNotMatch(yml, /secrets\.|github\.token|\buses:|\$\{\{/);
  const [, name] = yml.match(/^name: (.+)$/m);
  const listens = readFileSync(path.join(workflows, 'deploy.yml'), 'utf8').match(/workflows: \[(.*)\]/)[1].split(/, */);
  assert.ok(!listens.includes(name), 'deploy.yml answers to it');
});
