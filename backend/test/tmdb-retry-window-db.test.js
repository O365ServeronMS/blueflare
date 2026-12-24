import assert from 'node:assert/strict';
import { openDb } from '../testkit/db.js';

// Gate: TEST_DATABASE_URL (testkit/db.js): a database of its own, emptied before each dbTest.
const { dbTest, pool } = await openDb('tmdb-retry-window');

const PREFIX = 'retrywin-';

dbTest('TMDB lookup and match: only a new title is asked again, a failed or unasked one always', async () => {
  const { listTmdbLookupCandidates, listTmdbMatchCandidates } = await import('../src/repository.js');
  const thisYear = new Date().getUTCFullYear();
  const add = (slug, { year = 2010, age = 200, lookup, match, checked = 60 }) => pool.query(
    'INSERT INTO movies (canonical_slug, title, original_title, normalized_title, media_type, display_type, year, catalog_state, ready_at, created_at, ' +
    'tmdb_lookup_status, tmdb_lookup_checked_at, tmdb_match_status, tmdb_match_checked_at, actors) ' +
    "VALUES ($1,$1,$1,$1,'movie','single',$2,'ready',now(), now() - $3 * interval '1 day', $4, CASE WHEN $4::text IS NULL THEN NULL ELSE now() - $6 * interval '1 day' END, " +
    "$5, CASE WHEN $5::text IS NULL THEN NULL ELSE now() - $6 * interval '1 day' END, '[\"A\",\"B\"]'::jsonb)",
    [PREFIX + slug, year, age, lookup ?? null, match ?? null, checked]);
  await add('old', { lookup: 'unmatched', match: 'none' });
  await add('old-error', { lookup: 'error', match: 'error' });
  await add('never', {});
  await add('new-row', { age: 40, lookup: 'unmatched', match: 'unverifiable' });
  await add('new-film', { year: thisYear, lookup: 'ambiguous', match: 'none' });
  await add('last-year', { year: thisYear - 1, lookup: 'unmatched', match: 'none' });
  await add('asked-today', { age: 40, lookup: 'unmatched', match: 'none', checked: 0 });
  const expected = ['last-year', 'never', 'new-film', 'new-row', 'old-error'];
  for (const list of [listTmdbLookupCandidates, listTmdbMatchCandidates]) {
    const slugs = (await list(1000)).map((row) => row.canonical_slug).filter((slug) => slug.startsWith(PREFIX));
    assert.deepEqual(slugs.map((slug) => slug.slice(PREFIX.length)).sort(), expected, list.name);
  }
});
