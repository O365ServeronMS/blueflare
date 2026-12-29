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

/** The state in which the lane retires sources: two 404s 22 days apart, last listed before the first one. */
const markDead = (movieId) => pool.query(
  "UPDATE movie_provider_sources SET not_found_count=2, first_not_found_at=now()-interval '22 days', last_seen_at=now()-interval '23 days' WHERE movie_id=$1", [movieId]);

/** A movie with two dead sources (kkphim, nguonc), an alias, and one user's favorite and history. */
async function heldMovie(slug, { dead = true } = {}) {
  const { upsertCanonical } = await import('../src/repository.js');
  const { movie } = await upsertCanonical(providerRecord(slug));
  await pool.query(
    'INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata, streams, availability, last_success_at) ' +
    "VALUES ($1, 'nguonc', $2, $3, 10, '{}', '[]', true, now() - interval '20 days')", [movie.id, slug + '-nid', slug + '-n']);
  await pool.query('INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ($1, $2)', [slug + '-old', movie.id]);
  const { rows: [user] } = await pool.query("INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [slug + '@test.invalid']);
  await pool.query('INSERT INTO user_favorites (user_id, movie_id) VALUES ($1, $2)', [user.id, movie.id]);
  await pool.query("INSERT INTO user_history (user_id, movie_id, server_name, episode_key, episode_name) VALUES ($1, $2, 'S', 'tap-1', '1')", [user.id, movie.id]);
  if (dead) await markDead(movie.id);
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

dbTest('retire: once its NguonC source is retired, the KKPhim record leads the row until NguonC comes back', async () => {
  const { upsertCanonical } = await import('../src/repository.js');
  const { retireSources } = await import('../src/movieDeletion.js');
  const film = { originalTitle: 'Retire Lead', year: 2016 };
  const nguonc = providerRecord('retire-lead-nc', { ...film, provider: 'nguonc', title: 'Retire Lead NC', episodeCurrent: 'Trailer' });
  const kkphim = providerRecord('retire-lead-kk', { ...film, title: 'Retire Lead KK', episodeCurrent: 'Full' });
  const { movie } = await upsertCanonical(nguonc);
  assert.equal((await upsertCanonical(kkphim)).movie.id, movie.id);
  const row = async () => (await pool.query('SELECT title, year, episode_current, primary_provider FROM movies WHERE id=$1', [movie.id])).rows[0];
  const lead = { title: 'Retire Lead NC', year: 2016, episode_current: 'Trailer', primary_provider: 'nguonc' };

  // A live NguonC source keeps the lead: KKPhim fills nothing it already has, whatever it sends.
  await upsertCanonical({ ...kkphim, year: 2018 });
  assert.deepEqual(await row(), lead);

  const nguoncId = await sourceId('retire-lead-nc');
  await pool.query("UPDATE movie_provider_sources SET not_found_count=2, first_not_found_at=now()-interval '22 days', last_seen_at=now()-interval '23 days' WHERE id=$1", [nguoncId]);
  assert.deepEqual((await retireSources(movie.id, [nguoncId])).marked, [String(nguoncId)]);
  await upsertCanonical({ ...kkphim, year: 2018 });
  assert.deepEqual(await row(), { title: 'Retire Lead KK', year: 2018, episode_current: 'Full', primary_provider: 'kkphim' });

  await upsertCanonical({ ...nguonc, episodeCurrent: 'FULL' });
  assert.deepEqual(await row(), { ...lead, episode_current: 'FULL' }, 'NguonC back takes the lead again');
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
  await upsertCanonical(providerRecord('retire-e', { providerMovieId: 'another-film' })); // same slug, another provider id
  const refused = await undoMovieDeletion(await lastId());
  assert.equal(refused.action, 'noop');
  assert.match(refused.reason, /^unique:/);
  assert.equal(await count('movies', back.movie.id), 0);
});

dbTest('control sample: only live, recently answered sources of that provider', async () => {
  const { listControlSources } = await import('../src/repository.js');
  const { movie, ids } = await heldMovie('retire-f', { dead: false });
  const day = 24 * 60 * 60 * 1000;
  assert.deepEqual((await listControlSources('kkphim', 14 * day, [], 5)).map((r) => r.provider_slug), ['retire-f']);
  assert.deepEqual(await listControlSources('nguonc', 14 * day, [], 5), [], 'last answered 20 days ago');
  assert.deepEqual(await listControlSources('kkphim', 14 * day, [ids[0]], 5), []);
  await pool.query('UPDATE movie_provider_sources SET not_found_count=1 WHERE movie_id=$1', [movie.id]);
  assert.deepEqual(await listControlSources('kkphim', 14 * day, [], 5), []);
});

const DAY = 24 * 60 * 60 * 1000;
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const lastDeletion = async () => (await one('SELECT max(id) AS id FROM movie_deletions')).id;
const gone = () => Object.assign(new Error('HTTP 404'), { status: 404 });

/** One pass of the lane in apply, on the real repository functions. */
async function lane(provider) {
  const r = await import('../src/repository.js');
  const d = await import('../src/movieDeletion.js');
  const { mapLimit } = await import('../src/concurrency.js');
  const { refreshStaleSources } = await import('../src/staleSources.js');
  return refreshStaleSources({
    mode: 'apply', providers: [provider], log: { log() {}, warn() {} },
    deps: {
      listStale: r.listStaleSources, mapLimit, upsert: r.upsertCanonical, recordNotFound: r.recordSourceNotFound,
      listControls: r.listControlSources, retire: d.retireSources, deletionsToday: d.countDeletionsToday,
      countNoSource: r.countMoviesWithoutAvailableSource, countUnseen: r.countUnseenSince, defer: r.deferStaleSource, countDeferred: r.countDeferredStale
    },
    settings: { staleMs: 14 * DAY, batch: 150, maxDeletesPerDay: 50, concurrency: 2 }
  });
}
/** Due for its second 404: the first one was 22 days ago, a day after the list last showed it. */
const dueForSecond404 = (id) => pool.query(
  "UPDATE movie_provider_sources SET last_success_at=now()-interval '30 days', not_found_count=1, first_not_found_at=now()-interval '22 days', " +
  "last_seen_at=now()-interval '23 days', stale_next_check_at=NULL WHERE id=$1", [id]);

dbTest('lane: a title the list has shown since its first 404 stays; off the list, two new 404s delete it', async () => {
  const { touchSourcesSeen, upsertCanonical } = await import('../src/repository.js');
  const { movie } = await upsertCanonical(providerRecord('listed'));
  for (const i of [0, 1, 2]) await upsertCanonical(providerRecord('listed-ok-' + i, { title: 'Ok ' + i }));
  const id = await sourceId('listed');
  const state = () => one('SELECT availability, not_found_count AS n, first_not_found_at > now() - interval \'1 minute\' AS restarted, ' +
    'stale_next_check_at > now() AS deferred FROM movie_provider_sources WHERE id=$1', [id]);
  // The detail endpoint is broken for part of the catalog: the control titles answer.
  const provider = { name: 'kkphim', detail: async (slug) => { if (slug.startsWith('listed-ok')) return { normalized: {} }; throw gone(); } };

  await dueForSecond404(id);
  await touchSourcesSeen('kkphim', ['listed']);
  const kept = await lane(provider);
  assert.deepEqual([kept.listed, kept.wouldMark, kept.marked, kept.deleted], [1, 0, 0, 0]);
  assert.deepEqual(await state(), { availability: true, n: 1, restarted: true, deferred: true }, 'this 404 is the first of a new pair');

  const later = (days) => pool.query('UPDATE movie_provider_sources SET stale_next_check_at=NULL, ' +
    "first_not_found_at=first_not_found_at-$2::int * interval '1 day', last_seen_at=last_seen_at-$2::int * interval '1 day' WHERE id=$1", [id, days]);
  // 15 days on the backfill may not have shown every listed title again: not enough, although no page showed this one.
  await later(15);
  const early = await lane(provider);
  assert.deepEqual([early.listed, early.deleted], [0, 0]);

  await later(7);
  const taken = await lane(provider);
  assert.deepEqual([taken.listed, taken.deleted, await count('movies', movie.id)], [0, 1, 0]);
});

dbTest('retire: a source with fewer than two 404s, or listed since the first, is left alone', async () => {
  const { retireSources } = await import('../src/movieDeletion.js');
  const { movie, ids } = await heldMovie('retire-g');
  await pool.query('UPDATE movie_provider_sources SET not_found_count=0, first_not_found_at=NULL WHERE id=$1', [ids[0]]);
  await pool.query('UPDATE movie_provider_sources SET last_seen_at=now() WHERE id=$1', [ids[1]]);
  assert.equal(await retireSources(movie.id, ids), null);
  await pool.query("UPDATE movie_provider_sources SET last_seen_at=now()-interval '23 days' WHERE id=$1", [ids[1]]);
  assert.deepEqual(await retireSources(movie.id, ids), { slug: movie.canonical_slug, marked: [String(ids[1])], deleted: false, capped: false });
});

dbTest('lane: a source refreshed under its new slug in the same pass is not deleted for the 404 of the old one', async () => {
  const { upsertCanonical } = await import('../src/repository.js');
  const film = { provider: 'nguonc', providerMovieId: 'P6', title: 'Six', originalTitle: 'Six' };
  const { movie } = await upsertCanonical(providerRecord('six-old', film));
  await dueForSecond404(await sourceId('six-old'));
  await upsertCanonical(providerRecord('six-new', { provider: 'nguonc', providerMovieId: 'six-new', title: 'Six b', originalTitle: 'Six b', year: 1990 }));
  await pool.query("UPDATE movie_provider_sources SET last_success_at=now()-interval '29 days' WHERE provider_slug='six-new'");
  for (const i of [0, 1, 2]) await upsertCanonical(providerRecord('six-ok-' + i, { provider: 'nguonc', title: 'Ok ' + i }));
  const provider = {
    name: 'nguonc',
    detail: async (slug) => {
      if (slug === 'six-old') throw gone();
      if (slug !== 'six-new') return { normalized: {} };
      await new Promise((resolve) => { setTimeout(resolve, 200); }); // after the 404 of six-old was recorded
      return { normalized: providerRecord('six-new', film) };
    }
  };
  const stats = await lane(provider);
  assert.deepEqual([stats.wouldMark, stats.refreshed, stats.deleted, await count('movies', movie.id)], [1, 1, 0, 1]);
});

dbTest('undo: columns that later migrations added take their default, in every table', async () => {
  const { retireSources, undoMovieDeletion } = await import('../src/movieDeletion.js');
  const { movie, ids } = await heldMovie('undo-new-column');
  await retireSources(movie.id, ids);
  const tables = ['movies', 'movie_provider_sources', 'movie_slug_aliases', 'user_favorites', 'user_history'];
  for (const table of tables) await pool.query(`ALTER TABLE ${table} ADD COLUMN later smallint NOT NULL DEFAULT 7`);
  try {
    assert.equal((await undoMovieDeletion(await lastDeletion())).action, 'undone');
    for (const table of tables) {
      const { rows } = await pool.query(`SELECT later FROM ${table}`);
      assert.deepEqual(rows, Array(table === 'movie_provider_sources' ? 2 : 1).fill({ later: 7 }), table);
    }
  } finally {
    for (const table of tables) await pool.query(`ALTER TABLE ${table} DROP COLUMN later`);
  }
});

dbTest('undo: the reviews the delete took are due at once', async () => {
  const { retireSources, undoMovieDeletion } = await import('../src/movieDeletion.js');
  const { listTmdbReviewCandidates } = await import('../src/repository.js');
  const { movie, ids } = await heldMovie('undo-reviews');
  await pool.query("UPDATE movies SET tmdb_id=5, tmdb_media_type='movie', reviews_checked_at=now(), reviews_next_retry_at=now()+interval '90 days' WHERE id=$1", [movie.id]);
  await retireSources(movie.id, ids);
  await undoMovieDeletion(await lastDeletion());
  assert.deepEqual((await listTmdbReviewCandidates(10)).map((r) => r.id), [movie.id]);
  assert.equal((await one('SELECT reviews_checked_at FROM movies WHERE id=$1', [movie.id])).reviews_checked_at, null);
});

dbTest('undo: when the sync has created the film again, its user rows and old links go to the new row', async () => {
  const { retireSources, undoMovieDeletion } = await import('../src/movieDeletion.js');
  const { findMovie, upsertCanonical } = await import('../src/repository.js');
  const { movie, userId, ids } = await heldMovie('back');
  const { rows: [other] } = await pool.query("INSERT INTO users (email, password_hash) VALUES ('back-2@test.invalid', 'x') RETURNING id");
  await pool.query("INSERT INTO user_history (user_id, movie_id, episode_key) VALUES ($1, $2, 'tap-2')", [other.id, movie.id]);
  await pool.query("INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ('back-taken', $1)", [movie.id]);
  await retireSources(movie.id, ids);
  const { movie: taker } = await upsertCanonical(providerRecord('back-taken', { title: 'Phim khác', year: 1990 }));
  // The provider lists it again under another slug, with the id it had.
  const again = (await upsertCanonical(providerRecord('back-again', { providerMovieId: 'kkphim-back' }))).movie;
  await pool.query("INSERT INTO user_history (user_id, movie_id, episode_key) VALUES ($1, $2, 'tap-9')", [userId, again.id]);

  const id = await lastDeletion();
  assert.deepEqual(await undoMovieDeletion(id), { action: 'attached', movieId: again.id, slugs: ['back-again', 'back'] });
  assert.equal(await count('movies', movie.id), 0, 'the deleted row itself stays gone');
  assert.deepEqual((await pool.query('SELECT user_id FROM user_favorites WHERE movie_id=$1', [again.id])).rows, [{ user_id: userId }]);
  const { rows } = await pool.query('SELECT user_id, episode_key FROM user_history WHERE movie_id=$1 ORDER BY episode_key', [again.id]);
  assert.deepEqual(rows, [{ user_id: other.id, episode_key: 'tap-2' }, { user_id: userId, episode_key: 'tap-9' }], 'what the user has now wins');
  for (const slug of ['back', 'back-old']) assert.equal((await findMovie(slug))?.movie.id, again.id, slug);
  assert.equal((await findMovie('back-taken'))?.movie.id, taker.id);
  assert.equal((await one("SELECT count(*)::int AS n FROM movie_slug_aliases WHERE slug='back-taken'")).n, 0, 'an old link another film has as its own by now');
  assert.deepEqual(await undoMovieDeletion(id), { action: 'noop', reason: 'already-undone' });
});

dbTest('undo: nothing is attached to a row with another id of the same provider, or when two rows hold the sources', async () => {
  const { retireSources, undoMovieDeletion } = await import('../src/movieDeletion.js');
  const { upsertCanonical } = await import('../src/repository.js');
  const nguonc = (slug, id) => providerRecord(slug, { provider: 'nguonc', providerMovieId: id, title: 'Khác ' + slug, year: 1980 });
  const untouched = async (id) => {
    assert.equal((await one('SELECT count(*)::int AS n FROM user_favorites')).n, 0);
    assert.equal((await one('SELECT undone_at FROM movie_deletions WHERE id=$1', [id])).undone_at, null);
  };

  const first = await heldMovie('mixed');
  await retireSources(first.movie.id, first.ids);
  const { movie } = await upsertCanonical(providerRecord('mixed'));
  await upsertCanonical(nguonc('mixed-x', 'another-nguonc-id'));
  await pool.query("UPDATE movie_provider_sources SET movie_id=$1 WHERE provider='nguonc'", [movie.id]);
  let id = await lastDeletion();
  assert.deepEqual(await undoMovieDeletion(id), { action: 'noop', reason: 'provider-id-differs' });
  await untouched(id);

  const second = await heldMovie('split');
  await retireSources(second.movie.id, second.ids);
  await upsertCanonical(providerRecord('split'));
  await upsertCanonical(nguonc('split-n', 'split-nid'));
  id = await lastDeletion();
  assert.deepEqual(await undoMovieDeletion(id), { action: 'noop', reason: 'sources-on-several-movies' });
  await untouched(id);
});
