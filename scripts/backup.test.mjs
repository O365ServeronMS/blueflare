// infra/backup/backup.sh --once as it is, against fake pg_dump, pg_restore, psql and curl: which dumps it deletes, in a
// real directory and in a bucket that is a list of keys.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(import.meta.dirname, '../infra/backup/backup.sh');
const CURL = `#!/usr/bin/env bash
case "$*" in
  *'--request PUT'*) echo "postgres/$(basename "\${@: -1}")" >>"$FAKE/keys" ;;
  *'--request GET'*) while read -r key; do printf '<Contents><Key>%s</Key><Size>1</Size></Contents>' "$key"; done <"$FAKE/keys" ;;
  *'--request DELETE'*) echo "\${!#}" >>"$FAKE/deleted" ;;
esac
`;
let work;
const at = (...parts) => path.join(work, ...parts);
before(() => {
  work = mkdtempSync(path.join(tmpdir(), 'backup-test-'));
  mkdirSync(at('bin'));
  for (const [name, body] of [['curl', CURL], ['pg_dump', '#!/bin/sh\necho dump\n'], ['pg_restore', '#!/bin/sh\nexit 0\n'], ['psql', '#!/bin/sh\nexit 0\n']]) {
    writeFileSync(at('bin', name), body);
    chmodSync(at('bin', name), 0o755);
  }
});
after(() => rmSync(work, { recursive: true, force: true }));

/** One backup next to these local dumps and remote keys: [the local files, the keys that were deleted], without the new one. */
function backup({ local = [], remote = [], env = {} }) {
  rmSync(at('dumps'), { recursive: true, force: true });
  mkdirSync(at('dumps'));
  for (const name of local) writeFileSync(at('dumps', name), 'x');
  writeFileSync(at('keys'), remote.map((key) => key + '\n').join(''));
  writeFileSync(at('deleted'), '');
  const r = spawnSync('bash', [SCRIPT, '--once'], {
    encoding: 'utf8',
    env: {
      PATH: at('bin') + ':' + process.env.PATH, FAKE: work, BACKUP_DIR: at('dumps'), POSTGRES_USER: 'u', POSTGRES_PASSWORD: 'p', POSTGRES_DB: 'd',
      BACKUP_S3_ENDPOINT: 'https://s3.invalid', BACKUP_S3_ACCESS_KEY_ID: 'k', BACKUP_S3_SECRET_ACCESS_KEY: 's', ...env,
    },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const today = r.stdout.match(/dump (blueflare-\d{8}T\d{6}Z\.dump) /)[1];
  const files = readdirSync(at('dumps'));
  assert.ok(files.includes(today), 'the new dump stays');
  const deleted = readFileSync(at('deleted'), 'utf8').split('\n').filter(Boolean).map((url) => url.replace('https://s3.invalid/blueflare-backups/', ''));
  assert.ok(!deleted.includes('postgres/' + today));
  return [files.filter((name) => name !== today).sort(), deleted.sort()];
}
const dump = (stamp) => `blueflare-${stamp}Z.dump`;

test('local: the newest dump of each of the last days that have one; several in a day push no other day out', () => {
  // Today is one of the three days.
  const [files] = backup({ local: ['20250101T040000', '20250103T040000', '20250107T040000', '20250109T010000', '20250109T020000', '20250109T030000'].map(dump) });
  assert.deepEqual(files, ['20250107T040000', '20250109T030000'].map(dump));
  assert.deepEqual(backup({ local: [dump('20250109T010000')], env: { BACKUP_KEEP_LOCAL: '0' } })[0], [], 'the new one stays whatever the number');
});

test('local: a file of another name is not its own: neither deleted nor counted', () => {
  const others = ['blueflare-postcutover-20260903T034014Z.dump', 'pre-migration-20991229T010000Z-abcdef0.dump', 'blueflare-20250101T010000Z.dump.tmp', 'blueflare-2025.dump', 'notes.txt'];
  const [files] = backup({ local: [...others, dump('20250101T040000'), dump('20250102T040000'), dump('20250103T040000')] });
  assert.deepEqual(files, [...others, dump('20250102T040000'), dump('20250103T040000')].sort());
});

test('remote: the same rule for the keys, with its own number', () => {
  const remote = ['postgres/other.dump', 'postgres/old/' + dump('20250101T010000'), ...['20250101T010000', '20250102T010000', '20250102T020000', '20250103T010000'].map((stamp) => 'postgres/' + dump(stamp))];
  const deleted = (keep) => backup({ remote, env: { BACKUP_KEEP_REMOTE: keep } })[1];
  assert.deepEqual(deleted('3'), ['20250101T010000', '20250102T010000'].map((stamp) => 'postgres/' + dump(stamp)));
  assert.deepEqual(deleted('14'), ['postgres/' + dump('20250102T010000')]);
});
