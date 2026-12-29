// infra/compose.yml as docker compose renders it from a full stack .env: which service gets which secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const docker = (args, env = {}) => spawnSync('docker', ['compose', ...args], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
const skip = docker(['version']).status !== 0 && 'no docker compose';

test('only the backup service can reach the offsite backups: a bad package in the api or the worker cannot delete them', { skip }, () => {
  const example = readFileSync(path.join(root, 'backend/.env.example'), 'utf8');
  const keys = [...new Set([...example.matchAll(/^(?:# )?(BACKUP_S3_[A-Z_]+)=/gm)].map(([, key]) => key))];
  assert.ok(keys.includes('BACKUP_S3_SECRET_ACCESS_KEY'), keys.join());
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-compose-'));
  try {
    const file = path.join(dir, 'env');
    writeFileSync(file, example + keys.map((key) => `\n${key}=value-of-${key}`).join('') + '\n');
    const r = docker(['--env-file', file, '-f', 'infra/compose.yml', 'config', '--format', 'json'], { BLUEFLARE_ENV_FILE: file });
    assert.equal(r.status, 0, r.stderr);
    const { services } = JSON.parse(r.stdout);
    for (const key of keys) assert.equal(services.backup.environment[key], 'value-of-' + key);
    for (const [name, service] of Object.entries(services)) {
      if (name === 'backup') continue;
      assert.deepEqual(keys.filter((key) => JSON.stringify(service).includes('value-of-' + key)), [], name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
