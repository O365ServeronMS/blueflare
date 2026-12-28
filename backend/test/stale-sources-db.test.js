import assert from 'node:assert/strict';
import { openDb } from '../testkit/db.js';
import { providerRecord } from '../testkit/records.js';

// Gate: TEST_DATABASE_URL (testkit/db.js): a database of its own, emptied before each dbTest.
const { dbTest, pool } = await openDb('stale-sources');

dbTest('stale lane: defer hides a source, upsert resets it', async () => {
  const { upsertCanonical, listStaleSources, deferStaleSource, countDeferredStale } = await import('../src/repository.js');
  await upsertCanonical(providerRecord('stalelane-a'));
  const { rows: [src] } = await pool.query("SELECT id FROM movie_provider_sources WHERE provider_slug='stalelane-a'");
  await pool.query("UPDATE movie_provider_sources SET last_success_at = now() - interval '30 days' WHERE id=$1", [src.id]);
  const day = 24 * 60 * 60 * 1000;
  const mine = async () => (await listStaleSources(['kkphim'], 14 * day, 1000)).filter((r) => r.provider_slug === 'stalelane-a');
  const deferred = () => countDeferredStale(['kkphim'], 14 * day);

  assert.equal((await mine()).length, 1);
  assert.equal(await deferred(), 0);

  await deferStaleSource(src.id, 3600000);
  assert.equal((await mine()).length, 0, 'a deferred source is not listed');
  assert.equal(await deferred(), 1);

  await deferStaleSource(src.id, 0);
  assert.equal((await mine()).length, 1, 'a due source is listed again');
  assert.equal(await deferred(), 0);

  await deferStaleSource(src.id, 3600000);
  await upsertCanonical(providerRecord('stalelane-a'));
  const { rows: [after] } = await pool.query(
    'SELECT stale_next_check_at, last_success_at > now() - interval \'1 minute\' AS fresh FROM movie_provider_sources WHERE id=$1', [src.id]);
  assert.equal(after.stale_next_check_at, null, 'upsertCanonical clears the schedule');
  assert.equal(after.fresh, true);
});

const sourceId = async (slug) => (await pool.query('SELECT id FROM movie_provider_sources WHERE provider_slug=$1', [slug])).rows[0].id;
const count = async (table, movieId) => (await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${table === 'movies' ? 'id' : 'movie_id'}=$1`, [movieId])).rows[0].n;
/** Every row a deletion must bring back, as the database prints it. */
const dump = async (movieId) => (await pool.query(
  "SELECT (SELECT to_jsonb(m) FROM movies m WHERE id=$1) AS movie, " +
  "(SELECT jsonb_agg(to_jsonb(s) - 'not_found_count' - 'first_not_found_at' - 'stale_next_check_at' ORDER BY s.id) FROM movie_provider_sources s WHERE movie_id=$1) AS sources, " +
  '(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.slug) FROM movie_slug_aliases a WHERE movie_id=$1) AS aliases, ' +
  '(SELECT jsonb_agg(to_jsonb(f) ORDER BY f.user_id) FROM user_favorites f WHERE movie_id=$1) AS favorites, ' +
  '(SELECT jsonb_agg(to_jsonb(h) ORDER BY h.user_id) FROM user_history h WHERE movie_id=$1) AS history', [movieId])).rows[0];

/** A movie with two sources (kkphim, nguonc), an alias, and one user's favorite and history. */
async function heldMovie(slug) {
  const { upsertCanonical } = await import('../src/repository.js');
  const { movie } = await upsertCanonical(providerRecord(slug));
  await pool.query(
    'INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata, streams, availability, last_success_at) ' +
    "VALUES ($1, 'nguonc', $2, $3, 10, '{}', '[]', true, now() - interval '20 days')", [movie.id, slug + '-nid', slug + '-n']);
  await pool.query('INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ($1, $2)', [slug + '-old', movie.id]);
  const { rows: [user] } = await pool.query("INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [slug + '@test.invalid']);
  await pool.query('INSERT INTO user_favorites (user_id, movie_id) VALUES ($1, $2)', [user.id, movie.id]);
  await pool.query("INSERT INTO user_history (user_id, movie_id, server_name, episode_key, episode_name) VALUES ($1, $2, 'S', 'tap-1', '1')", [user.id, movie.id]);
  return { movie, userId: user.id, ids: [await sourceId(slug), await sourceId(slug + '-n')] };
}

dbTest('retire: one source of two is marked; the last ones delete the movie, its record and nothing twice', async () => {
  const { retireSources, countDeletionsToday } = await import('../src/movieDeletion.js');
  const { movie, ids } = await heldMovie('retire-a');

  assert.deepEqual(await retireSources(movie.id, [ids[0]]), { slug: movie.canonical_slug, marked: [String(ids[0])], deleted: false, capped: false });
  assert.equal(await retireSources(movie.id, [ids[0]]), null, 'already unavailable');
  assert.equal(await count('movies', movie.id), 1);

  const capped = await retireSources(movie.id, [ids[1]], { allowDelete: false });
  assert.deepEqual([capped.capped, capped.marked], [true, []]);
  assert.equal((await pool.query('SELECT availability FROM movie_provider_sources WHERE id=$1', [ids[1]])).rows[0].availability, true, 'the limit writes nothing');
  assert.equal(await countDeletionsToday(), 0);

  assert.equal((await retireSources(movie.id, [ids[1]])).deleted, true);
  for (const table of ['movies', 'movie_provider_sources', 'user_favorites', 'user_history']) assert.equal(await count(table, movie.id), 0, table);
  assert.equal(await countDeletionsToday(), 1);
  assert.equal(await retireSources(movie.id, [ids[1]]), null, 'a second call is a no-op');
});

dbTest('retire: when the delete fails, no source stays marked', async () => {
  const { retireSources } = await import('../src/movieDeletion.js');
  const { movie, ids } = await heldMovie('retire-b');
  await pool.query("CREATE FUNCTION no_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$");
  await pool.query('CREATE TRIGGER no_delete BEFORE DELETE ON movies FOR EACH ROW EXECUTE FUNCTION no_delete()');
  try {
    await assert.rejects(retireSources(movie.id, ids), /refused/);
  } finally {
    await pool.query('DROP FUNCTION no_delete() CASCADE');
  }
  const { rows } = await pool.query('SELECT availability FROM movie_provider_sources WHERE movie_id=$1', [movie.id]);
  assert.deepEqual(rows.map((r) => r.availability), [true, true]);
  assert.equal(await count('movie_deletions', movie.id), 0);
});

dbTest('undo: a deleted movie comes back as it was, once, with its 404 counters cleared', async () => {
  const { retireSources, undoMovieDeletion } = await import('../src/movieDeletion.js');
  const { movie, ids } = await heldMovie('retire-c');
  await pool.query('UPDATE movie_provider_sources SET not_found_count=2, first_not_found_at=now() WHERE movie_id=$1', [movie.id]);
  const before = await dump(movie.id);
  await retireSources(movie.id, ids);
  const { rows: [{ id }] } = await pool.query('SELECT id FROM movie_deletions WHERE movie_id=$1', [movie.id]);

  assert.deepEqual(await undoMovieDeletion(id), { action: 'undone', movieId: movie.id, slugs: [movie.canonical_slug] });
  assert.deepEqual(await dump(movie.id), before);
  const { rows } = await pool.query('SELECT not_found_count, first_not_found_at FROM movie_provider_sources WHERE movie_id=$1', [movie.id]);
  assert.deepEqual(rows, [{ not_found_count: 0, first_not_found_at: null }, { not_found_count: 0, first_not_found_at: null }]);
  assert.deepEqual(await undoMovieDeletion(id), { action: 'noop', reason: 'already-undone' });
  assert.deepEqual(await undoMovieDeletion(999999), { action: 'noop', reason: 'deletion-missing' });
});

dbTest('undo: a user who left stays gone; a slug someone else took is refused, with nothing written', async () => {
  const { retireSources, undoMovieDeletion } = await import('../src/movieDeletion.js');
  const { upsertCanonical } = await import('../src/repository.js');
  const lastId = async () => (await pool.query('SELECT max(id) AS id FROM movie_deletions')).rows[0].id;
  const gone = await heldMovie('retire-d');
  await retireSources(gone.movie.id, gone.ids);
  await pool.query('DELETE FROM users WHERE id=$1', [gone.userId]);
  assert.equal((await undoMovieDeletion(await lastId())).action, 'undone');
  assert.equal(await count('user_favorites', gone.movie.id), 0);

  const back = await heldMovie('retire-e');
  await retireSources(back.movie.id, back.ids);
  await upsertCanonical(providerRecord('retire-e')); // the provider listed it again
  const refused = await undoMovieDeletion(await lastId());
  assert.equal(refused.action, 'noop');
  assert.match(refused.reason, /^unique:/);
  assert.equal(await count('movies', back.movie.id), 0);
});

dbTest('control sample: only live, recently answered sources of that provider', async () => {
  const { listControlSources } = await import('../src/repository.js');
  const { movie, ids } = await heldMovie('retire-f');
  const day = 24 * 60 * 60 * 1000;
  assert.deepEqual((await listControlSources('kkphim', 14 * day, [], 5)).map((r) => r.provider_slug), ['retire-f']);
  assert.deepEqual(await listControlSources('nguonc', 14 * day, [], 5), [], 'last answered 20 days ago');
  assert.deepEqual(await listControlSources('kkphim', 14 * day, [ids[0]], 5), []);
  await pool.query('UPDATE movie_provider_sources SET not_found_count=1 WHERE movie_id=$1', [movie.id]);
  assert.deepEqual(await listControlSources('kkphim', 14 * day, [], 5), []);
});
