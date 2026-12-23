import assert from 'node:assert/strict';
import test from 'node:test';

// Runs only against a throwaway database (TEST_DATABASE_URL, name must contain "test").
const TEST_DB = process.env.TEST_DATABASE_URL || '';
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
const dbTest = TEST_DB && /test/i.test(new URL(TEST_DB).pathname) ? test : test.skip;
test.after(async () => { if (TEST_DB) await (await import('../src/db.js')).pool.end(); });

const PREFIX = 'retrywin-';

dbTest('TMDB lookup and match: only a new title is asked again, a failed or unasked one always', async () => {
  const { pool, migrate } = await import('../src/db.js');
  const { listTmdbLookupCandidates, listTmdbMatchCandidates } = await import('../src/repository.js');
  await migrate();
  const cleanup = () => pool.query('DELETE FROM movies WHERE canonical_slug LIKE $1', [PREFIX + '%']);
  await cleanup();
  const thisYear = new Date().getUTCFullYear();
  const add = (slug, { year = 2010, age = 200, lookup, match, checked = 60 }) => pool.query(
    'INSERT INTO movies (canonical_slug, title, original_title, normalized_title, media_type, display_type, year, catalog_state, ready_at, created_at, ' +
    'tmdb_lookup_status, tmdb_lookup_checked_at, tmdb_match_status, tmdb_match_checked_at, actors) ' +
    "VALUES ($1,$1,$1,$1,'movie','single',$2,'ready',now(), now() - $3 * interval '1 day', $4, CASE WHEN $4::text IS NULL THEN NULL ELSE now() - $6 * interval '1 day' END, " +
    "$5, CASE WHEN $5::text IS NULL THEN NULL ELSE now() - $6 * interval '1 day' END, '[\"A\",\"B\"]'::jsonb)",
    [PREFIX + slug, year, age, lookup ?? null, match ?? null, checked]);
  try {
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
  } finally { await cleanup(); }
});
