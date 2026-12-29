import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

// A write that changes movies returns `slugs`; its caller hands the whole array to invalidation. A caller that picked
// the slug fields itself once read a name the function never returned, so merged-away pages stayed cached.

// Where the fields are made, or read back for the undo log.
const OWNERS = new Set(['tmdbIdentity.js', 'catalogAuditApply.js', 'duplicateMergeRepository.js']);

test('no caller collects changed slugs by field name', async () => {
  const src = new URL('../src/', import.meta.url);
  const files = (await readdir(src, { recursive: true })).filter((file) => file.endsWith('.js') && !OWNERS.has(file));
  assert.ok(files.includes('tmdbMatchAiSync.js') && files.includes('worker.js'));
  for (const file of files) {
    const found = (await readFile(new URL(file, src), 'utf8')).match(/\.(?:survivor|dropped|kept|previous)Slug\b/);
    assert.equal(found, null, file + ' reads ' + found + ': use the `slugs` array of the result');
  }
});
