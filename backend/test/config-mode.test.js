import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { jobMode } from '../src/config.js';

// The *_MODE job switches (src/config.js): two of them default to 'apply', and one of those deletes movies.

const KEY = 'BF_TEST_JOB_MODE';

function read(t, value, fallback) {
  const warn = t.mock.method(console, 'warn', () => {});
  if (value === undefined) delete process.env[KEY]; else process.env[KEY] = value;
  try {
    return [jobMode(KEY, fallback), warn.mock.callCount()];
  } finally {
    delete process.env[KEY];
    warn.mock.restore();
  }
}

test('jobMode: unset or empty takes the default, the three values pass, anything else warns and is off', (t) => {
  for (const fallback of ['off', 'dry-run', 'apply']) {
    assert.deepEqual(read(t, undefined, fallback), [fallback, 0]);
    assert.deepEqual(read(t, '', fallback), [fallback, 0]);
    for (const value of ['off', 'dry-run', 'apply']) assert.deepEqual(read(t, value, fallback), [value, 0]);
    for (const typo of ['dryrun', 'Off', 'APPLY', 'false', '0', ' apply']) assert.deepEqual(read(t, typo, fallback), ['off', 1], typo);
  }
});

test('config: a typo in any *_MODE key switches that job off, and the warning names the key', async (t) => {
  const source = await readFile(new URL('../src/config.js', import.meta.url), 'utf8');
  const keys = [...source.matchAll(/jobMode\('([A-Z_]+)'/g)].map((match) => match[1]);
  assert.ok(keys.length >= 9 && keys.includes('STALE_SOURCE_MODE') && keys.includes('MERGE_DUPLICATES_MODE'), keys.join());
  assert.doesNotMatch(source, /process\.env\.[A-Z_]+_MODE\b/, 'every *_MODE key goes through jobMode');

  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const warn = t.mock.method(console, 'warn', () => {});
  try {
    for (const key of keys) process.env[key] = 'dryrun';
    const { config } = await import('../src/config.js?typo');
    const modes = Object.entries(config).filter(([name]) => name.endsWith('Mode'));
    assert.equal(modes.length, keys.length);
    for (const [name, value] of modes) assert.equal(value, 'off', name);
    const warned = warn.mock.calls.map((call) => String(call.arguments[0]));
    for (const key of keys) assert.ok(warned.some((line) => line.startsWith('[config] ' + key + '="dryrun"')), key);
  } finally {
    for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});
