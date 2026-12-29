// scripts/prod-check.mjs for real, with every answer of the site made up by a preload: what a check calls a failure.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const work = mkdtempSync(path.join(os.tmpdir(), 'bf-prod-check-'));
after(() => rmSync(work, { recursive: true, force: true }));
writeFileSync(path.join(work, 'docker'), '#!/bin/sh\nexit 1\n');
chmodSync(path.join(work, 'docker'), 0o755);
// Every request gets ANSWER = [status, headers]; the pause before the second try is skipped.
writeFileSync(path.join(work, 'site.mjs'), `
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
const [status, headers] = JSON.parse(process.env.ANSWER);
for (const lib of [http, https]) lib.request = (options, answered) => Object.assign(new EventEmitter(), {
  setTimeout() {}, destroy() {}, end() { setImmediate(() => answered(Object.assign(Readable.from([Buffer.from('x')]), { statusCode: status, headers }))); }
});
const wait = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => wait(fn, ms === 5000 ? 0 : ms, ...args);
`);
/** The result of check `id` when the whole site answers `answer`. */
const result = (id, answer) => new Promise((done, fail) => {
  const out = path.join(work, Math.random() + '.json');
  execFile(process.execPath, ['--import', path.join(work, 'site.mjs'), path.join(import.meta.dirname, 'prod-check.mjs'), '--out', out, '--no-browser'],
    { env: { PATH: work + ':' + process.env.PATH, ANSWER: JSON.stringify(answer) } },
    (error, stdout, stderr) => (error ? fail(new Error(stderr)) : done(JSON.parse(readFileSync(out, 'utf8')).checks.find((c) => c.id === id)?.status)));
});

test('a 404 that Cloudflare or the browser would keep for a year fails, one that ends within a minute does not', async () => {
  const answers = [
    [404, { 'cache-control': 'private, max-age=31536000, must-revalidate' }], [404, { 'cache-control': 'max-age=31536000' }], [200, {}],
    [404, { 'cache-control': 'private, no-cache, no-store, max-age=0, must-revalidate' }], [404, {}]
  ];
  assert.deepEqual(await Promise.all(answers.map((answer) => result('gone', answer))), ['FAIL', 'FAIL', 'FAIL', 'PASS', 'PASS']);
});
