import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

// src/meRepository.js against a per-file database: users, sessions (cap + expiry housekeeping),
// favorites, history with the last-watched episode, the localStorage import merge, the admin
// reads, and the cascades from deleting a user or a movie.
const TEST_DB = process.env.TEST_DATABASE_URL || '';
const enabled = Boolean(TEST_DB && /test/i.test(new URL(TEST_DB).pathname));
const dbTest = enabled ? test : test.skip;

let database;
let pool;
let me;
let MAX_SESSIONS;
let seq = 0;

async function addMovie(slug, state = 'ready') {
  await pool.query(
    'INSERT INTO movies (canonical_slug, title, normalized_title, media_type, display_type, catalog_state) ' +
    "VALUES ($1, $1, $1, 'movie', 'single', $2)",
    [slug, state]
  );
  return slug;
}

async function newUser(label = 'user') {
  seq += 1;
  const user = await me.createUser(label + '-' + seq + '@me-repo.test', 'hash-' + seq);
  assert.ok(user?.id);
  return user;
}

const count = async (sql, params) => (await pool.query(sql, params)).rows[0].n;

before(async () => {
  if (!enabled) return;
  const stack = await import('../testkit/stack.js');
  database = await stack.createTestDatabase(TEST_DB, 'me-repository');
  process.env.DATABASE_URL = database.url;
  ({ pool } = await import('../src/db.js'));
  me = await import('../src/meRepository.js');
  ({ MAX_SESSIONS_PER_USER: MAX_SESSIONS } = await import('../src/auth.js'));
  for (const slug of ['me-a', 'me-b', 'me-c', 'me-d', 'me-e']) await addMovie(slug);
  await addMovie('me-hidden', 'unavailable');
});

after(async () => {
  if (!enabled) return;
  await pool?.end().catch(() => {});
  await database?.drop().catch(() => {});
});

dbTest('createUser: duplicate email (case-insensitive) returns null; lookup is by lower(email)', async () => {
  const user = await me.createUser('dup@me-repo.test', 'h1');
  assert.equal(user.email, 'dup@me-repo.test');
  assert.equal(await me.createUser('dup@me-repo.test', 'h2'), null);
  // The column CHECK keeps emails lowercase; the API lowercases before calling.
  await assert.rejects(me.createUser('Dup@me-repo.test', 'h3'), { code: '23514' });
  const found = await me.findUserByEmail('dup@me-repo.test');
  assert.deepEqual(found, { id: user.id, email: 'dup@me-repo.test', password_hash: 'h1' });
  assert.equal(await me.findUserByEmail('nobody@me-repo.test'), null);
});

dbTest('sessions: find/renew/delete, expired rows pruned, at most MAX_SESSIONS_PER_USER newest kept', async () => {
  const user = await newUser('sessions');
  const other = await newUser('other-sessions');
  const future = new Date(Date.now() + 86400000);
  await me.createSession(other.id, 'other-token', future);
  await pool.query("INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, 'expired', now() - interval '1 minute')", [user.id]);

  await me.createSession(user.id, 'tok-0', future);
  assert.equal(await me.findSession('expired'), null, 'expired rows are pruned on the next write');
  const session = await me.findSession('tok-0');
  assert.equal(session.user_id, user.id);
  assert.equal(session.email, user.email);
  assert.equal(session.imported_at, null);
  assert.ok(!('password_hash' in session));

  const later = new Date(Date.now() + 2 * 86400000);
  assert.equal(await me.renewSession(session.id, later), 1);
  assert.equal(await me.renewSession('00000000-0000-0000-0000-000000000000', later), 0);
  const renewed = await me.findSession('tok-0');
  assert.equal(renewed.expires_at.getTime(), later.getTime());
  assert.ok(renewed.renewed_at >= session.renewed_at);

  for (let index = 1; index <= MAX_SESSIONS + 2; index += 1) await me.createSession(user.id, 'tok-' + index, future);
  const kept = (await pool.query('SELECT token_hash FROM sessions WHERE user_id=$1', [user.id])).rows.map((row) => row.token_hash);
  assert.equal(kept.length, MAX_SESSIONS);
  assert.ok(!kept.includes('tok-0') && !kept.includes('tok-1') && !kept.includes('tok-2'), 'oldest dropped: ' + kept);
  assert.ok(kept.includes('tok-' + (MAX_SESSIONS + 2)));
  assert.ok(await me.findSession('other-token'), 'another user is untouched');

  await me.deleteSession('tok-' + (MAX_SESSIONS + 2));
  assert.equal(await me.findSession('tok-' + (MAX_SESSIONS + 2)), null);
  await me.deleteSession('never-existed');
});

dbTest('favorites: ready titles only, idempotent, newest first, limit, remove', async () => {
  const user = await newUser('fav');
  assert.equal(await me.addFavorite(user.id, 'me-a'), true);
  assert.equal(await me.addFavorite(user.id, 'me-a'), true, 'repeat is still true (exists)');
  assert.equal(await me.addFavorite(user.id, 'me-hidden'), false);
  assert.equal(await me.addFavorite(user.id, 'me-missing'), false);
  await pool.query("UPDATE user_favorites SET created_at=now() - interval '1 hour' WHERE user_id=$1", [user.id]);
  assert.equal(await me.addFavorite(user.id, 'me-b'), true);

  assert.deepEqual((await me.listFavorites(user.id)).map((row) => row.slug), ['me-b', 'me-a']);
  assert.deepEqual((await me.listFavorites(user.id, 1)).map((row) => row.slug), ['me-b']);
  assert.ok((await me.listFavorites(user.id))[0].at instanceof Date);
  assert.equal(await count('SELECT count(*)::int AS n FROM user_favorites WHERE user_id=$1', [user.id]), 2);

  await me.removeFavorite(user.id, 'me-a');
  await me.removeFavorite(user.id, 'me-missing');
  assert.deepEqual((await me.listFavorites(user.id)).map((row) => row.slug), ['me-b']);
  assert.equal(await me.movieExists('me-a'), true);
  assert.equal(await me.movieExists('me-hidden'), false);
});

dbTest('a favorite or history row of a title that is later hidden stays listed', async () => {
  const user = await newUser('hidden-later');
  await addMovie('me-will-hide');
  await me.addFavorite(user.id, 'me-will-hide');
  await me.touchHistory(user.id, 'me-will-hide');
  await pool.query("UPDATE movies SET catalog_state='unavailable' WHERE canonical_slug='me-will-hide'");
  assert.deepEqual((await me.listFavorites(user.id)).map((row) => row.slug), ['me-will-hide']);
  assert.deepEqual((await me.listHistory(user.id)).map((row) => row.slug), ['me-will-hide']);
  assert.equal(await me.touchHistory(user.id, 'me-will-hide'), false, 'no new touches on a hidden title');
});

dbTest('history: a plain touch keeps the stored episode; a given episode replaces all three fields', async () => {
  const user = await newUser('history');
  assert.equal(await me.touchHistory(user.id, 'me-a'), true);
  assert.deepEqual((await me.listHistory(user.id))[0], {
    slug: 'me-a', at: (await me.listHistory(user.id))[0].at, serverName: null, episodeKey: null, episodeName: null
  });

  const ep1 = { serverName: 'Vietsub #1', episodeKey: 'tap-1', episodeName: 'Tập 1' };
  assert.equal(await me.touchHistory(user.id, 'me-a', ep1), true);
  let row = (await me.listHistory(user.id))[0];
  assert.deepEqual([row.serverName, row.episodeKey, row.episodeName], ['Vietsub #1', 'tap-1', 'Tập 1']);

  const before = row.at;
  assert.equal(await me.touchHistory(user.id, 'me-a'), true);
  row = (await me.listHistory(user.id))[0];
  assert.deepEqual([row.serverName, row.episodeKey, row.episodeName], ['Vietsub #1', 'tap-1', 'Tập 1'], 'plain touch keeps the episode');
  assert.ok(row.at >= before, 'watched_at moves forward');

  assert.equal(await me.touchHistory(user.id, 'me-a', { episodeKey: 'tap-2' }), true);
  row = (await me.listHistory(user.id))[0];
  assert.deepEqual([row.serverName, row.episodeKey, row.episodeName], [null, 'tap-2', null], 'a new episode replaces all three');

  assert.equal(await me.touchHistory(user.id, 'me-hidden'), false);
  assert.equal(await me.touchHistory(user.id, 'me-missing', ep1), false);
});

dbTest('history: newest first, limit, remove one, clear all (only this user)', async () => {
  const user = await newUser('history-order');
  const other = await newUser('history-other');
  for (const slug of ['me-a', 'me-b', 'me-c']) await me.touchHistory(user.id, slug);
  await me.touchHistory(other.id, 'me-a');
  await pool.query(
    "UPDATE user_history SET watched_at = CASE m.canonical_slug WHEN 'me-a' THEN now() - interval '3 hours' " +
    "WHEN 'me-b' THEN now() - interval '1 hour' ELSE now() - interval '2 hours' END FROM movies m " +
    'WHERE m.id=user_history.movie_id AND user_history.user_id=$1', [user.id]
  );
  assert.deepEqual((await me.listHistory(user.id)).map((row) => row.slug), ['me-b', 'me-c', 'me-a']);
  assert.deepEqual((await me.listHistory(user.id, 2)).map((row) => row.slug), ['me-b', 'me-c']);
  await me.removeHistory(user.id, 'me-c');
  assert.deepEqual((await me.listHistory(user.id)).map((row) => row.slug), ['me-b', 'me-a']);
  await me.clearHistory(user.id);
  assert.deepEqual(await me.listHistory(user.id), []);
  assert.deepEqual((await me.listHistory(other.id)).map((row) => row.slug), ['me-a']);
});

dbTest('importUserData: unknown/hidden slugs skipped, repeat-safe, favorites keep first date, history keeps newest + its episode', async () => {
  const user = await newUser('import');
  const t = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000);
  const first = await me.importUserData(user.id,
    [{ slug: 'me-a', at: t(10) }, { slug: 'me-hidden', at: t(9) }, { slug: 'me-missing', at: t(8) }],
    [
      { slug: 'me-b', at: t(5), ep: { serverName: 'S1', episodeKey: 'tap-5', episodeName: 'Tập 5' } },
      { slug: 'me-c', at: t(4) },
      { slug: 'me-missing', at: t(1) }
    ]);
  assert.deepEqual(first, { favorites: 1, history: 2 });
  const importedAt = (await pool.query('SELECT imported_at FROM users WHERE id=$1', [user.id])).rows[0].imported_at;
  assert.ok(importedAt instanceof Date);

  // Repeat with a newer favorite date, an older history entry for me-b and a newer one for me-c.
  const second = await me.importUserData(user.id,
    [{ slug: 'me-a', at: t(1) }],
    [
      { slug: 'me-b', at: t(7), ep: { serverName: 'S0', episodeKey: 'tap-1', episodeName: 'Tập 1' } },
      { slug: 'me-c', at: t(2), ep: { serverName: 'S2', episodeKey: 'tap-9', episodeName: 'Tập 9' } }
    ]);
  assert.deepEqual(second, { favorites: 1, history: 2 });

  const favorites = await me.listFavorites(user.id);
  assert.deepEqual(favorites.map((row) => row.slug), ['me-a']);
  assert.ok(Math.abs(favorites[0].at.getTime() - t(10).getTime()) < 5000, 'first saved date kept');

  const history = Object.fromEntries((await me.listHistory(user.id)).map((row) => [row.slug, row]));
  assert.deepEqual([history['me-b'].episodeKey, history['me-b'].serverName], ['tap-5', 'S1'], 'older import keeps newer episode');
  assert.ok(Math.abs(history['me-b'].at.getTime() - t(5).getTime()) < 5000);
  assert.deepEqual([history['me-c'].episodeKey, history['me-c'].episodeName], ['tap-9', 'Tập 9'], 'newer import brings its episode');
  assert.ok(Math.abs(history['me-c'].at.getTime() - t(2).getTime()) < 5000);

  const stamp = (await pool.query('SELECT imported_at FROM users WHERE id=$1', [user.id])).rows[0].imported_at;
  assert.equal(stamp.getTime(), importedAt.getTime(), 'imported_at is set once');
  assert.deepEqual(await me.importUserData(user.id, [], []), { favorites: 0, history: 0 });
});

dbTest('importUserData resolves a slug a merge turned into an alias, and two slugs of one movie make one row', async () => {
  const survivor = (await pool.query(
    "INSERT INTO movies (canonical_slug, title, normalized_title, media_type, display_type) VALUES ('me-survivor', 's', 's', 'movie', 'single') RETURNING id"
  )).rows[0].id;
  await pool.query("INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ('me-merged-away', $1)", [survivor]);
  const hiddenId = (await pool.query("SELECT id FROM movies WHERE canonical_slug='me-hidden'")).rows[0].id;
  await pool.query("INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ('me-alias-of-hidden', $1)", [hiddenId]);
  const t = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000);

  const user = await newUser('import-alias');
  assert.deepEqual(await me.importUserData(user.id,
    [{ slug: 'me-merged-away', at: t(6) }, { slug: 'me-alias-of-hidden', at: t(6) }],
    [{ slug: 'me-merged-away', at: t(2), ep: { serverName: 'S', episodeKey: 'tap-3', episodeName: 'Tập 3' } }]),
  { favorites: 1, history: 1 });
  assert.deepEqual((await me.listFavorites(user.id)).map((row) => row.slug), ['me-survivor']);
  const [watched] = await me.listHistory(user.id);
  assert.deepEqual([watched.slug, watched.episodeKey], ['me-survivor', 'tap-3']);

  const both = await newUser('import-both');
  assert.deepEqual(await me.importUserData(both.id,
    [{ slug: 'me-survivor', at: t(5) }, { slug: 'me-merged-away', at: t(9) }],
    [
      { slug: 'me-survivor', at: t(3), ep: { serverName: 'S', episodeKey: 'tap-1', episodeName: 'Tập 1' } },
      { slug: 'me-merged-away', at: t(1), ep: { serverName: 'S', episodeKey: 'tap-7', episodeName: 'Tập 7' } }
    ]),
  { favorites: 1, history: 1 });
  const favorites = await me.listFavorites(both.id);
  assert.equal(favorites.length, 1);
  assert.ok(Math.abs(favorites[0].at.getTime() - t(9).getTime()) < 5000, 'earliest saved date kept');
  const history = await me.listHistory(both.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].episodeKey, 'tap-7', 'the newest entry carries its episode');

  // The newest of two slugs has no episode: the row keeps the newest date and the newest episode.
  const mixed = await newUser('import-mixed');
  await me.importUserData(mixed.id, [], [
    { slug: 'me-survivor', at: t(1) },
    { slug: 'me-merged-away', at: t(4), ep: { serverName: 'S', episodeKey: 'tap-4', episodeName: 'Tập 4' } },
    { slug: 'me-survivor', at: t(8), ep: { serverName: 'S', episodeKey: 'tap-2', episodeName: 'Tập 2' } }
  ]);
  const [row] = await me.listHistory(mixed.id);
  assert.equal(row.episodeKey, 'tap-4', 'an entry without an episode does not erase one');
  assert.ok(Math.abs(row.at.getTime() - t(1).getTime()) < 5000, 'newest watched date kept');
});

dbTest('importUserData rolls back as a whole when a statement fails', async () => {
  const user = await newUser('import-fail');
  await assert.rejects(me.importUserData(user.id,
    [{ slug: 'me-a', at: new Date() }],
    [{ slug: 'me-b', at: 'not a timestamp' }]));
  assert.deepEqual(await me.listFavorites(user.id), []);
  assert.equal((await pool.query('SELECT imported_at FROM users WHERE id=$1', [user.id])).rows[0].imported_at, null);
});

dbTest('deleting a user cascades to sessions, favorites and history; deleting a movie drops only its user rows', async () => {
  const user = await newUser('cascade');
  await me.createSession(user.id, 'cascade-token', new Date(Date.now() + 86400000));
  await me.addFavorite(user.id, 'me-d');
  await me.touchHistory(user.id, 'me-d', { serverName: 's', episodeKey: 'k', episodeName: 'n' });
  await me.addFavorite(user.id, 'me-e');
  await me.touchHistory(user.id, 'me-e');

  // A movie hard-delete (stale sources / merges) takes its user rows with it.
  await pool.query("DELETE FROM movies WHERE canonical_slug='me-e'");
  assert.deepEqual((await me.listFavorites(user.id)).map((row) => row.slug), ['me-d']);
  assert.deepEqual((await me.listHistory(user.id)).map((row) => row.slug), ['me-d']);

  assert.equal(await me.adminDeleteUser(user.id), true);
  assert.equal(await me.adminDeleteUser(user.id), false);
  assert.equal(await me.findSession('cascade-token'), null);
  assert.equal(await count('SELECT count(*)::int AS n FROM user_favorites WHERE user_id=$1', [user.id]), 0);
  assert.equal(await count('SELECT count(*)::int AS n FROM user_history WHERE user_id=$1', [user.id]), 0);
  assert.equal(await me.movieExists('me-d'), true, 'the movie survives its user');
});

dbTest('deleting a user takes its rows out of the undo log of deleted movies, and only its rows', async () => {
  const [gone, stays] = [await newUser('log-gone'), await newUser('log-stays')];
  const row = (user, extra = {}) => ({ user_id: user.id, movie_id: crypto.randomUUID(), ...extra });
  const [favorite, watched] = [row(stays), row(stays, { episode_key: 'k' })];
  const log = async (favorites, history) => (await pool.query(
    "INSERT INTO movie_deletions (movie_id, slug, movie_row, favorites, history) VALUES (gen_random_uuid(), 'me-logged', '{}', $1, $2) RETURNING id",
    [JSON.stringify(favorites), JSON.stringify(history)]
  )).rows[0].id;
  const mixed = await log([row(gone), favorite], [row(gone), watched]);
  const historyOnly = await log([], [row(gone)]);
  const untouched = await log([favorite], [watched]);

  assert.equal(await me.adminDeleteUser(gone.id), true);
  const kept = async (id) => (await pool.query('SELECT favorites, history FROM movie_deletions WHERE id=$1', [id])).rows[0];
  assert.deepEqual(await kept(mixed), { favorites: [favorite], history: [watched] });
  assert.deepEqual(await kept(historyOnly), { favorites: [], history: [] });
  assert.deepEqual(await kept(untouched), { favorites: [favorite], history: [watched] });
});

dbTest('admin: overview counts, search escapes LIKE wildcards, paging, no password hashes, revoke sessions', async () => {
  const a = await me.createUser('admin_under@me-repo.test', 'secret-hash');
  const b = await me.createUser('adminxunder@me-repo.test', 'secret-hash');
  const c = await me.createUser('pct%sign@me-repo.test', 'secret-hash');
  await me.createSession(a.id, 'admin-a-1', new Date(Date.now() + 86400000));
  await me.createSession(a.id, 'admin-a-2', new Date(Date.now() + 86400000));
  await me.addFavorite(a.id, 'me-a');
  await me.touchHistory(a.id, 'me-a');

  const overview = await me.adminOverview();
  const users = await count('SELECT count(*)::int AS n FROM users');
  assert.equal(overview.users, users);
  assert.equal(overview.new_7d, users);
  assert.equal(overview.active_sessions, await count('SELECT count(*)::int AS n FROM sessions WHERE expires_at > now()'));

  const underscore = await me.adminListUsers({ q: 'admin_under' });
  assert.deepEqual(underscore.rows.map((row) => row.id), [a.id], '_ is literal, so adminxunder does not match');
  assert.equal(underscore.total, 1);
  const row = underscore.rows[0];
  assert.deepEqual([row.sessions, row.favorites, row.history], [2, 1, 1]);
  assert.ok(row.last_active instanceof Date);
  assert.ok(!('password_hash' in row));
  assert.deepEqual((await me.adminListUsers({ q: '%' })).rows.map((r) => r.id), [c.id], '% is literal');
  assert.equal((await me.adminListUsers({ q: "o'brien\\" })).total, 0, 'quotes and backslashes are safe');
  assert.equal((await me.adminListUsers({ q: 'ADMINXUNDER' })).rows[0].id, b.id, 'case-insensitive');

  const page1 = await me.adminListUsers({ limit: 2, offset: 0 });
  const page2 = await me.adminListUsers({ limit: 2, offset: 2 });
  assert.equal(page1.total, users);
  assert.equal(page1.rows.length, 2);
  assert.ok(page1.rows.every((r) => !page2.rows.some((s) => s.id === r.id)), 'pages do not overlap');

  assert.deepEqual(await me.adminFindUser(a.id), { id: a.id, email: a.email });
  assert.equal(await me.adminFindUser('00000000-0000-4000-8000-000000000000'), null);
  assert.equal(await me.adminRevokeSessions(a.id), 2);
  assert.equal(await me.adminRevokeSessions(a.id), 0);
});
