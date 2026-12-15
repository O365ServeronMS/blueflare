import assert from 'node:assert/strict';
import test from 'node:test';

// Runs only against a throwaway database (TEST_DATABASE_URL, name must contain "test").
const TEST_DB = process.env.TEST_DATABASE_URL || '';
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
const dbTest = TEST_DB && /test/i.test(new URL(TEST_DB).pathname) ? test : test.skip;

dbTest('listAiMatchCandidates: priority keeps new films and retries, all keeps the backlog, cast first', async () => {
  const { pool, migrate } = await import('../src/db.js');
  const { listAiMatchCandidates, META_KEY_SQL } = await import('../src/tmdbMatchAiSync.js');
  await migrate();
  await pool.query('DELETE FROM tmdb_match_ai_runs');
  await pool.query("DELETE FROM movies WHERE canonical_slug LIKE 'ailist-%'");
  const insert = (slug, { created = 'now()', actors = '[]', run = null } = {}) => pool.query(
    "INSERT INTO movies (canonical_slug, title, normalized_title, original_title, year, media_type, catalog_state, actors, created_at) " +
    "VALUES ($1, $1, $1, 'Orig ' || $1, 2020, 'tv', 'ready', $2::jsonb, " + created + ') RETURNING id', [slug, actors]
  ).then(async (r) => {
    if (run) await pool.query("INSERT INTO tmdb_match_ai_runs (run_id, mode, movie_id, status, outcome, created_at, meta_key) SELECT gen_random_uuid(), 'dry-run', m.id, 'error', $2, now() - interval '7 hours', " + META_KEY_SQL + ' FROM movies m WHERE m.id=$1', [r.rows[0].id, run]);
    return r.rows[0].id;
  });
  await insert('ailist-old', { created: "now() - interval '30 days'" });
  await insert('ailist-old-cast', { created: "now() - interval '30 days'", actors: '["A One","B Two"]' });
  await insert('ailist-new', {});
  await insert('ailist-retry', { created: "now() - interval '30 days'", run: 'error' });
  // Three real answers on the current metadata give a title up; on an older title they do not count.
  const tried = (id, key) => pool.query("INSERT INTO tmdb_match_ai_runs (run_id, mode, movie_id, status, outcome, created_at, meta_key) " +
    "SELECT gen_random_uuid(), 'dry-run', m.id, 'rejected', 'none', now() - interval '30 days', " + key + ' FROM movies m, generate_series(1, 3) WHERE m.id=$1', [id]);
  await tried(await insert('ailist-giveup', { created: "now() - interval '30 days'" }), META_KEY_SQL);
  await tried(await insert('ailist-renamed', { created: "now() - interval '30 days'" }), "md5('old title')");
  // Priority means the newest run errored, not any run ever: an old error followed by an answer is backlog.
  const runAt = (id, status, outcome, ago) => pool.query("INSERT INTO tmdb_match_ai_runs (run_id, mode, movie_id, status, outcome, created_at, meta_key) " +
    "SELECT gen_random_uuid(), 'dry-run', m.id, $2, $3, now() - $4::interval, " + META_KEY_SQL + ' FROM movies m WHERE m.id=$1', [id, status, outcome, ago]);
  const errThenNone = await insert('ailist-err-then-none', { created: "now() - interval '30 days'" });
  await runAt(errThenNone, 'error', 'error', '8 hours');
  await runAt(errThenNone, 'rejected', 'none', '7 hours');
  const noneThenErr = await insert('ailist-none-then-err', { created: "now() - interval '30 days'" });
  await runAt(noneThenErr, 'rejected', 'none', '8 hours');
  await runAt(noneThenErr, 'error', 'error', '7 hours');
  const base = { mode: 'dry-run', limit: 50, retryMs: 3600000, errorRetryMs: 3600000, freshMs: 3 * 86400000 };
  const all = (await listAiMatchCandidates({ ...base, scope: 'all' })).map((r) => r.canonical_slug).filter((s) => s.startsWith('ailist-'));
  assert.equal(all[0], 'ailist-old-cast', 'a cast of two or more goes first');
  assert.deepEqual(all.sort(), ['ailist-err-then-none', 'ailist-new', 'ailist-none-then-err', 'ailist-old', 'ailist-old-cast', 'ailist-renamed', 'ailist-retry']);
  const priority = (await listAiMatchCandidates({ ...base, scope: 'priority' })).map((r) => r.canonical_slug).filter((s) => s.startsWith('ailist-'));
  assert.deepEqual(priority.sort(), ['ailist-new', 'ailist-none-then-err', 'ailist-retry']);
  await pool.query('DELETE FROM tmdb_match_ai_runs');
  await pool.query("DELETE FROM movies WHERE canonical_slug LIKE 'ailist-%'");
});

dbTest('listAiMatchCandidates: title stands in for a missing original_title; verified-but-skipped runs count toward the give-up limit', async () => {
  const { pool, migrate } = await import('../src/db.js');
  const { listAiMatchCandidates, META_KEY_SQL } = await import('../src/tmdbMatchAiSync.js');
  await migrate();
  await pool.query('DELETE FROM tmdb_match_ai_runs');
  await pool.query("DELETE FROM movies WHERE canonical_slug LIKE 'ailist2-%'");
  const insert = (slug, original, title = slug) => pool.query(
    "INSERT INTO movies (canonical_slug, title, normalized_title, original_title, year, media_type, catalog_state, actors, created_at) " +
    "VALUES ($1, $2, $1, $3, 2020, 'tv', 'ready', '[]'::jsonb, now() - interval '30 days') RETURNING id", [slug, title, original]
  ).then((r) => r.rows[0].id);
  const skipped = (id, n) => pool.query(
    "INSERT INTO tmdb_match_ai_runs (run_id, mode, movie_id, status, outcome, created_at, meta_key) " +
    "SELECT gen_random_uuid(), 'apply', m.id, 'skipped', 'verified', now() - interval '30 days', " + META_KEY_SQL +
    ' FROM movies m, generate_series(1, $2::int) WHERE m.id=$1', [id, n]);
  await insert('ailist2-notitle-orig', '');
  await insert('ailist2-empty-both', '', '');
  await skipped(await insert('ailist2-skip-two', 'Orig two'), 2);
  await skipped(await insert('ailist2-skip-three', 'Orig three'), 3);
  const rows = await listAiMatchCandidates({ mode: 'apply', limit: 50, retryMs: 3600000, errorRetryMs: 3600000, scope: 'all' });
  const slugs = rows.map((r) => r.canonical_slug).filter((s) => s.startsWith('ailist2-')).sort();
  assert.deepEqual(slugs, ['ailist2-notitle-orig', 'ailist2-skip-two']);
  await pool.query('DELETE FROM tmdb_match_ai_runs');
  await pool.query("DELETE FROM movies WHERE canonical_slug LIKE 'ailist2-%'");
  await pool.end();
});
