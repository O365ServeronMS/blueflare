import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../testkit/db.js';

// Gate: TEST_DATABASE_URL (testkit/db.js): a database of its own, emptied before each dbTest.
const { dbTest, pool } = await openDb('tmdb-identity');

const identity = await import('../src/tmdbIdentity.js');
const { chooseSurvivor, mergeGuard, needsSeasonCount, resolveSeason, validateIdentity } = identity;

// ---- pure rules ------------------------------------------------------------------------------

test('validateIdentity accepts only positive ids and movie|tv', () => {
  assert.deepEqual(validateIdentity({ tmdbId: '12', mediaType: 'tv' }), { id: 12, mediaType: 'tv' });
  assert.equal(validateIdentity({ tmdbId: 0, mediaType: 'tv' }), null);
  assert.equal(validateIdentity({ tmdbId: 5, mediaType: 'person' }), null);
});

test('movies never have a season; series need an evident one and are never guessed', () => {
  assert.deepEqual(resolveSeason({ title: 'X', canonical_slug: 'x' }, 'movie'), { season: null });
  assert.deepEqual(resolveSeason({ title: 'X (Phần 3)', canonical_slug: 'x' }, 'tv', 5), { season: 3 });
  assert.deepEqual(resolveSeason({ title: 'X', canonical_slug: 'x-phan-2-2024' }, 'tv', 4), { season: 2 });
  assert.deepEqual(resolveSeason({ title: 'X', canonical_slug: 'x', tmdb_season_number: 4 }, 'tv'), { season: 4 });
  assert.deepEqual(resolveSeason({ title: 'X', canonical_slug: 'x' }, 'tv', 1), { season: 1 });
  assert.equal(resolveSeason({ title: 'X', canonical_slug: 'x' }, 'tv', 6).blocked, 'season-unknown');
  assert.equal(resolveSeason({ title: 'X', canonical_slug: 'x' }, 'tv').blocked, 'season-unknown');
  assert.equal(resolveSeason({ title: 'X (Phần 9)', canonical_slug: 'x' }, 'tv', 3).blocked, 'season-out-of-range');
  assert.equal(needsSeasonCount({ title: 'X', canonical_slug: 'x' }, 'tv'), true);
  assert.equal(needsSeasonCount({ title: 'X (Phần 2)', canonical_slug: 'x' }, 'tv'), false);
  assert.equal(needsSeasonCount({ title: 'X', canonical_slug: 'x' }, 'movie'), false);
});

const row = (over) => ({ id: 'id-' + Math.random(), providers: [], created_at: '2024-01-01T00:00:00Z', ...over });

test('survivor: a slug of no other season, then most providers, then KKPhim, then fuller metadata, then oldest', () => {
  const two = row({ id: 'a', providers: ['kkphim', 'nguonc'] });
  const one = row({ id: 'b', providers: ['kkphim'] });
  assert.deepEqual([chooseSurvivor([one, two]).survivor.id, chooseSurvivor([one, two]).reason], ['a', 'more-providers']);
  const nguonc = row({ id: 'c', providers: ['nguonc'] });
  assert.deepEqual([chooseSurvivor([nguonc, one]).survivor.id, chooseSurvivor([nguonc, one]).reason], ['b', 'has-kkphim']);
  const full = row({ id: 'd', providers: ['kkphim'], overview: 'x', actors: ['a'], year: 2000 });
  assert.deepEqual([chooseSurvivor([one, full]).survivor.id, chooseSurvivor([one, full]).reason], ['d', 'fuller-metadata']);
  const older = row({ id: 'e', providers: ['kkphim'], created_at: '2020-01-01T00:00:00Z' });
  assert.deepEqual([chooseSurvivor([one, older]).survivor.id, chooseSurvivor([one, older]).reason], ['e', 'oldest-row']);
  assert.equal(chooseSurvivor([one, older, two]).drops.length, 2);
  // Before all of them: a page whose slug names another season would keep a wrong address.
  const stale = row({ id: 'f', providers: ['kkphim', 'nguonc'], canonical_slug: 'ca-do-phan-3' });
  const named = row({ id: 'g', providers: ['nguonc'], canonical_slug: 'ca-do-phan-1-2025' });
  assert.deepEqual([chooseSurvivor([stale, named], 1).survivor.id, chooseSurvivor([stale, named], 1).reason], ['g', 'slug-season']);
  assert.equal(chooseSurvivor([stale, named]).survivor.id, 'f', 'without a season the slug says nothing');
});

test('an inferred identity is not folded into a row with another imdb id or a distant year', () => {
  assert.equal(mergeGuard({ imdb_id: 'tt1' }, { imdb_id: 'tt2' }, 'inferred'), 'imdb-differs');
  assert.equal(mergeGuard({ year: 2000 }, { year: 2003 }, 'inferred'), 'year-differs');
  assert.equal(mergeGuard({ year: 2000 }, { year: 2001 }, 'inferred'), null);
  assert.equal(mergeGuard({ year: 2000 }, { year: 2010 }, 'provider'), null);
  assert.equal(mergeGuard({ title: 'Cá Đỏ (Phần 1)' }, { title: 'Cá Đỏ (Phần 3)' }, 'inferred'), 'season-differs');
  assert.equal(mergeGuard({ title: 'Cá Đỏ (Phần 1)' }, { title: 'Cá Đỏ (Phần 1)' }, 'inferred'), null);
  assert.equal(mergeGuard({ title: 'Cá Đỏ (Phần 1)' }, { title: 'Cá Đỏ' }, 'inferred'), null);
  assert.equal(mergeGuard({ title: 'Cá Đỏ (Phần 1)' }, { title: 'Cá Đỏ (Phần 3)' }, 'provider'), null);
});

test('promoteVerifiedMatches: off does nothing; dry-run counts plans and pages by lastId', async () => {
  const calls = [];
  const rows = [
    { id: 'a', tmdb_match_id: '5', tmdb_match_media_type: 'movie', title: 'A', canonical_slug: 'a' },
    { id: 'b', tmdb_match_id: '6', tmdb_match_media_type: 'tv', title: 'B', canonical_slug: 'b' }
  ];
  const outcomes = { a: { action: 'planned', plan: 'merge' }, b: { action: 'blocked', reason: 'season-unknown' } };
  const assign = async (id, input, options) => { calls.push({ id, input, options }); return outcomes[id]; };
  const list = async () => rows;
  assert.equal((await identity.promoteVerifiedMatches({ mode: 'off', assign, list })).checked, 0);
  const stats = await identity.promoteVerifiedMatches({ mode: 'dry-run', limit: 10, assign, list, seasonsFor: async () => 4 });
  assert.equal(stats.checked, 2);
  assert.equal(stats.planned.merge, 1);
  assert.equal(stats.blocked, 1);
  assert.deepEqual(stats.reasons, { 'season-unknown': 1 });
  assert.equal(stats.lastId, 'b');
  assert.equal(calls[1].input.numberOfSeasons, 4);
  assert.equal(calls[0].input.numberOfSeasons, null);
  assert.equal(calls[1].options.mode, 'dry-run');
});

test('promoteVerifiedMatches: a failed season lookup defers the row, a 404 is an answer, and three failures in a row stop the asking', async () => {
  const row = (id) => ({ id, tmdb_match_id: '6', tmdb_match_media_type: 'tv', title: id.toUpperCase(), canonical_slug: id });
  const run = async (rows, seasonsFor) => {
    const assigned = [];
    const assign = async (id, input) => { assigned.push([id, input.numberOfSeasons]); return { action: 'blocked', reason: 'season-unknown' }; };
    return { stats: await identity.promoteVerifiedMatches({ mode: 'apply', assign, list: async () => rows, seasonsFor }), assigned };
  };
  const answers = [Object.assign(new Error('TMDB returned HTTP 503'), { status: 503 }), Object.assign(new Error('TMDB returned HTTP 404'), { status: 404 }), 2];
  let n = 0;
  const mixed = await run(['a', 'b', 'c'].map(row), async () => { const answer = answers[n++]; if (answer instanceof Error) throw answer; return answer; });
  assert.deepEqual(mixed.assigned, [['b', null], ['c', 2]], 'the failed row never reaches assign, so no block is logged for it');
  assert.deepEqual([mixed.stats.deferred, mixed.stats.blocked], [1, 2]);

  let calls = 0;
  const film = { id: 'film', tmdb_match_id: '5', tmdb_match_media_type: 'movie', title: 'F', canonical_slug: 'film' };
  const down = await run([...['a', 'b', 'c', 'd', 'e'].map(row), film], async () => { calls += 1; throw new Error('timeout'); });
  assert.equal(calls, 3);
  assert.equal(down.stats.deferred, 5);
  assert.deepEqual(down.assigned, [['film', null]], 'rows that need no lookup still go on');
});

// ---- database (throwaway DB) -----------------------------------------------------------------

let seq = 0;

async function movie(over = {}) {
  seq += 1;
  const slug = over.slug || 'film-' + seq;
  const values = {
    title: 'Film ' + seq, normalized_title: 'film ' + seq, media_type: 'single', display_type: 'phim-le', year: 2020, ...over
  };
  delete values.slug;
  const columns = ['canonical_slug', ...Object.keys(values)];
  const result = await pool.query(
    `INSERT INTO movies (${columns.join(',')}) VALUES (${columns.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING *`,
    [slug, ...Object.values(values)]
  );
  return result.rows[0];
}
async function source(movieId, provider, slug) {
  const { rows } = await pool.query(
    'INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata) VALUES ($1,$2,$3,$3,1,$4::jsonb) RETURNING id',
    [movieId, provider, provider + ':' + slug, '{}']);
  return rows[0].id;
}
async function user() {
  seq += 1;
  return (await pool.query('INSERT INTO users (email, password_hash) VALUES ($1,$2) RETURNING id', [`u${seq}@t.test`, 'x'])).rows[0].id;
}
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const count = async (sql, params) => Number((await one(sql, params)).n);

dbTest('assign writes the identity as pending and logs it; dry-run writes nothing', async () => {
  const m = await movie({ tmdb_identity_status: 'ineligible' });
  const dry = await identity.assignTmdbIdentity(m.id, { tmdbId: 100, mediaType: 'movie' }, { mode: 'dry-run' });
  assert.equal(dry.action, 'planned');
  assert.equal(dry.plan, 'assign');
  assert.equal((await one('SELECT tmdb_id FROM movies WHERE id=$1', [m.id])).tmdb_id, null);
  assert.equal(await count('SELECT count(*) n FROM tmdb_identity_changes'), 0);
  assert.equal((await identity.planTmdbIdentity(m.id, { tmdbId: 100, mediaType: 'movie' })).action, 'assign');

  const result = await identity.assignTmdbIdentity(m.id, { tmdbId: 100, mediaType: 'movie' }, { evidence: { tier: 1 } });
  assert.equal(result.action, 'assigned');
  assert.deepEqual(result.slugs, [m.canonical_slug]);
  const after = await one('SELECT * FROM movies WHERE id=$1', [m.id]);
  assert.deepEqual([Number(after.tmdb_id), after.tmdb_media_type, after.tmdb_season_number, after.tmdb_id_source, after.tmdb_identity_status],
    [100, 'movie', null, 'inferred', 'pending']);
  assert.equal((await identity.assignTmdbIdentity(m.id, { tmdbId: 100, mediaType: 'movie' })).action, 'noop');
  const other = await identity.assignTmdbIdentity(m.id, { tmdbId: 101, mediaType: 'movie' });
  assert.deepEqual([other.action, other.reason], ['blocked', 'row-has-other-identity']);

  const undone = await identity.undoTmdbIdentity(result.changeId);
  assert.equal(undone.action, 'undone');
  const reverted = await one('SELECT * FROM movies WHERE id=$1', [m.id]);
  assert.deepEqual([reverted.tmdb_id, reverted.tmdb_id_source, reverted.tmdb_identity_status], [null, null, 'ineligible']);
  assert.equal((await identity.undoTmdbIdentity(result.changeId)).reason, 'already-undone');
});

dbTest('undo refuses an identity that changed since it was written: another id, type or season', async () => {
  const m = await movie({ media_type: 'tv', display_type: 'phim-bo', title: 'Film (Phần 2)' });
  const { changeId } = await identity.assignTmdbIdentity(m.id, { tmdbId: 100, mediaType: 'tv' });
  const held = await one('SELECT tmdb_id, tmdb_media_type, tmdb_season_number FROM movies WHERE id=$1', [m.id]);
  assert.deepEqual([Number(held.tmdb_id), held.tmdb_media_type, held.tmdb_season_number], [100, 'tv', 2]);
  for (const change of ['tmdb_id=101', "tmdb_media_type='movie'", 'tmdb_season_number=3']) {
    await pool.query('UPDATE movies SET ' + change + ' WHERE id=$1', [m.id]);
    assert.deepEqual(await identity.undoTmdbIdentity(changeId), { action: 'noop', reason: 'identity-changed-since' }, change);
    await pool.query('UPDATE movies SET tmdb_id=100, tmdb_media_type=$2, tmdb_season_number=2 WHERE id=$1', [m.id, 'tv']);
  }
  assert.equal((await identity.undoTmdbIdentity(changeId)).action, 'undone', 'with the identity it wrote, undo works');
});

dbTest('undoing two seasons that share an imdb id does not hit the imdb unique index', async () => {
  const one1 = await movie({ media_type: 'series', title: 'Show 1', tmdb_identity_status: 'ineligible' });
  const two = await movie({ media_type: 'series', title: 'Show 2', tmdb_identity_status: 'ineligible' });
  const first = await identity.assignTmdbIdentity(one1.id, { tmdbId: 300, mediaType: 'tv', season: 1 });
  const second = await identity.assignTmdbIdentity(two.id, { tmdbId: 300, mediaType: 'tv', season: 2 });
  assert.deepEqual([first.action, second.action], ['assigned', 'assigned']);
  // Seasons share the series imdb id; the index only covers season-less rows.
  await pool.query("UPDATE movies SET imdb_id='tt0001' WHERE id = ANY($1::uuid[])", [[one1.id, two.id]]);
  assert.equal((await identity.undoTmdbIdentity(first.changeId)).action, 'undone');
  const undone = await identity.undoTmdbIdentity(second.changeId);
  assert.equal(undone.action, 'undone');
  assert.equal(undone.imdbCleared, 'tt0001');
  const after = await one('SELECT imdb_id, tmdb_id, tmdb_season_number FROM movies WHERE id=$1', [two.id]);
  assert.deepEqual([after.imdb_id, after.tmdb_id, after.tmdb_season_number], [null, null, null]);
  assert.equal((await one('SELECT imdb_id FROM movies WHERE id=$1', [one1.id])).imdb_id, 'tt0001');
});

dbTest('a series with no evident season is blocked, logged once and left alone', async () => {
  const m = await movie({ media_type: 'series', title: 'Archer' });
  const input = { tmdbId: 200, mediaType: 'tv', numberOfSeasons: 5 };
  const first = await identity.assignTmdbIdentity(m.id, input);
  assert.deepEqual([first.action, first.reason], ['blocked', 'season-unknown']);
  await identity.assignTmdbIdentity(m.id, input);
  assert.equal(await count("SELECT count(*) n FROM tmdb_identity_changes WHERE kind='blocked'"), 1);
  assert.equal((await one('SELECT tmdb_id FROM movies WHERE id=$1', [m.id])).tmdb_id, null);
  const marked = await movie({ media_type: 'series', title: 'Archer (Phần 2)', slug: 'archer-phan-2' });
  assert.equal((await identity.assignTmdbIdentity(marked.id, input)).action, 'assigned');
  assert.equal((await one('SELECT tmdb_season_number s FROM movies WHERE id=$1', [marked.id])).s, 2);
});

dbTest('two rows of one page merge: sources, favorites, history, aliases, reviews move; undo restores', async () => {
  const holder = await movie({ slug: 'dune', tmdb_id: 300, tmdb_media_type: 'movie', tmdb_id_source: 'provider', tmdb_identity_status: 'verified', created_at: '2024-02-01' });
  const target = await movie({ slug: 'dune-nguonc', overview: 'only on target', created_at: '2024-01-01' });
  const holderSource = await source(holder.id, 'kkphim', 'dune');
  const targetSource = await source(target.id, 'nguonc', 'dune-nguonc');
  await pool.query("INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ('dune-old', $1)", [target.id]);
  const [u1, u2, u3] = [await user(), await user(), await user()];
  // u1 favorited both, u2 only the target; history: u1 newer on target, u3 only on holder
  await pool.query('INSERT INTO user_favorites (user_id, movie_id) VALUES ($1,$2),($1,$3),($4,$3)', [u1, holder.id, target.id, u2]);
  await pool.query("INSERT INTO user_history (user_id, movie_id, watched_at, episode_key) VALUES ($1,$2,'2024-03-01','h'),($1,$3,'2024-04-01','t'),($4,$2,'2024-03-05','h3')", [u1, holder.id, target.id, u3]);
  await pool.query("INSERT INTO movie_reviews (movie_id, tmdb_review_id, content, content_hash) VALUES ($1,'r1','a','h1'),($2,'r1','a','h1'),($2,'r2','b','h2')", [holder.id, target.id]);

  const dry = await identity.assignTmdbIdentity(target.id, { tmdbId: 300, mediaType: 'movie' }, { mode: 'dry-run' });
  assert.deepEqual([dry.action, dry.plan], ['planned', 'merge']);
  assert.equal(await count('SELECT count(*) n FROM movies'), 2);

  const result = await identity.assignTmdbIdentity(target.id, { tmdbId: 300, mediaType: 'movie' });
  assert.equal(result.action, 'merged');
  // equal provider count (1 each), one has kkphim -> the KKPhim holder survives
  assert.equal(result.survivorId, holder.id);
  assert.equal(result.dropId, target.id);
  assert.equal(await count('SELECT count(*) n FROM movies'), 1);
  const survivor = await one('SELECT * FROM movies WHERE id=$1', [holder.id]);
  assert.equal(survivor.overview, 'only on target');
  assert.equal(survivor.primary_provider, 'nguonc');
  assert.equal(await count('SELECT count(*) n FROM movie_provider_sources WHERE movie_id=$1', [holder.id]), 2);
  assert.deepEqual((await pool.query("SELECT slug FROM movie_slug_aliases WHERE movie_id=$1 ORDER BY slug", [holder.id])).rows.map((r) => r.slug), ['dune-nguonc', 'dune-old']);
  assert.equal(await count('SELECT count(*) n FROM user_favorites WHERE movie_id=$1', [holder.id]), 2); // u1 once, u2
  const history = (await pool.query('SELECT user_id, episode_key FROM user_history WHERE movie_id=$1', [holder.id])).rows;
  assert.equal(history.length, 2);
  assert.equal(history.find((h) => h.user_id === u1).episode_key, 't'); // newer one wins
  assert.equal(await count('SELECT count(*) n FROM movie_reviews WHERE movie_id=$1', [holder.id]), 2); // r1 not duplicated, r2 moved

  const undone = await identity.undoTmdbIdentity(result.changeId);
  assert.equal(undone.action, 'undone');
  assert.equal(await count('SELECT count(*) n FROM movies'), 2);
  const back = await one('SELECT * FROM movies WHERE id=$1', [target.id]);
  assert.equal(back.canonical_slug, 'dune-nguonc');
  assert.equal(back.tmdb_id, null);
  const restoredHolder = await one('SELECT * FROM movies WHERE id=$1', [holder.id]);
  assert.equal(restoredHolder.overview, null);
  assert.equal(restoredHolder.primary_provider, holder.primary_provider);
  assert.equal(await count('SELECT count(*) n FROM movie_provider_sources WHERE movie_id=$1', [target.id]), 1);
  assert.equal((await one('SELECT movie_id FROM movie_provider_sources WHERE id=$1', [targetSource])).movie_id, target.id);
  assert.equal((await one('SELECT movie_id FROM movie_provider_sources WHERE id=$1', [holderSource])).movie_id, holder.id);
  assert.equal(await count("SELECT count(*) n FROM movie_slug_aliases WHERE slug='dune-nguonc'"), 0);
  assert.equal(await count("SELECT count(*) n FROM movie_slug_aliases WHERE slug='dune-old' AND movie_id=$1", [target.id]), 1);
  assert.deepEqual((await pool.query('SELECT user_id FROM user_favorites WHERE movie_id=$1 ORDER BY user_id', [target.id])).rows.map((r) => r.user_id).sort(), [u1, u2].sort());
  assert.equal(await count('SELECT count(*) n FROM user_favorites WHERE movie_id=$1', [holder.id]), 1);
  assert.equal((await one('SELECT episode_key FROM user_history WHERE movie_id=$1 AND user_id=$2', [holder.id, u1])).episode_key, 'h');
  assert.equal((await one('SELECT episode_key FROM user_history WHERE movie_id=$1 AND user_id=$2', [target.id, u1])).episode_key, 't');
  assert.equal(await count('SELECT count(*) n FROM movie_reviews WHERE movie_id=$1', [target.id]), 1); // r2 is back; the duplicate r1 was dropped with the row (re-fetchable)
  // the restored title is not promoted again
  await pool.query("UPDATE movies SET tmdb_match_status='verified', tmdb_match_id=300, tmdb_match_media_type='movie' WHERE id=$1", [target.id]);
  assert.equal((await identity.listPromotionCandidates(10)).length, 0);
});

dbTest('the row that lacks the id survives when it has more providers; the identity moves to it', async () => {
  const holder = await movie({ slug: 'solo', tmdb_id: 400, tmdb_media_type: 'movie', tmdb_id_source: 'provider', tmdb_identity_status: 'verified', created_at: '2024-02-01' });
  const target = await movie({ slug: 'both', created_at: '2024-01-01' });
  await source(holder.id, 'nguonc', 'solo');
  await source(target.id, 'kkphim', 'both');
  await source(target.id, 'nguonc', 'both-n');
  const result = await identity.assignTmdbIdentity(target.id, { tmdbId: 400, mediaType: 'movie' });
  assert.deepEqual([result.action, result.survivorId, result.slugs], ['merged', target.id, ['both', 'solo']]);
  const survivor = await one('SELECT * FROM movies WHERE id=$1', [target.id]);
  assert.deepEqual([Number(survivor.tmdb_id), survivor.tmdb_id_source, survivor.tmdb_identity_status], [400, 'provider', 'verified']);
  await identity.undoTmdbIdentity(result.changeId);
  assert.equal((await one('SELECT tmdb_id FROM movies WHERE id=$1', [target.id])).tmdb_id, null);
  assert.equal(Number((await one('SELECT tmdb_id FROM movies WHERE id=$1', [holder.id])).tmdb_id), 400);
});

dbTest('undo restores a merged row whose image asset was purged since: the asset id goes null, the source url stays', async () => {
  const asset = async (url) => (await one('INSERT INTO image_assets (source_url) VALUES ($1) RETURNING id', [url])).id;
  const keptAsset = await asset('https://img.test/kept.jpg');
  const goneAsset = await asset('https://img.test/gone.jpg');
  const holder = await movie({ slug: 'purged-holder', tmdb_id: 500, tmdb_media_type: 'movie', tmdb_id_source: 'provider', tmdb_identity_status: 'verified',
    created_at: '2024-02-01', thumb_source_url: 'https://img.test/gone.jpg', thumb_asset_id: goneAsset });
  const target = await movie({ slug: 'purged-target', created_at: '2024-01-01', thumb_source_url: 'https://img.test/kept.jpg', thumb_asset_id: keptAsset });
  await source(holder.id, 'nguonc', 'purged-holder');
  await source(target.id, 'kkphim', 'purged-target');
  await source(target.id, 'nguonc', 'purged-target-n');
  const result = await identity.assignTmdbIdentity(target.id, { tmdbId: 500, mediaType: 'movie' });
  assert.deepEqual([result.action, result.survivorId], ['merged', target.id]);
  // nothing references the dropped row's asset any more, so an orphan purge deletes it
  await pool.query('DELETE FROM image_assets WHERE id=$1', [goneAsset]);
  const undone = await identity.undoTmdbIdentity(result.changeId);
  assert.equal(undone.action, 'undone');
  const back = await one('SELECT thumb_asset_id, thumb_source_url FROM movies WHERE id=$1', [holder.id]);
  assert.deepEqual([back.thumb_asset_id, back.thumb_source_url], [null, 'https://img.test/gone.jpg']);
  assert.equal((await one('SELECT thumb_asset_id FROM movies WHERE id=$1', [target.id])).thumb_asset_id, keptAsset);
});

dbTest('undo of a merge after a later migration, without the rows of a deleted account, its reviews due at once', async () => {
  const { listTmdbReviewCandidates } = await import('../src/repository.js');
  const checked = { reviews_checked_at: new Date(), reviews_next_retry_at: new Date(Date.now() + 90 * 86400000) };
  const holder = await movie({ slug: 'later-holder', tmdb_id: 550, tmdb_media_type: 'movie', tmdb_id_source: 'provider', tmdb_identity_status: 'verified', ...checked });
  const target = await movie({ slug: 'later-target' });
  await source(holder.id, 'nguonc', 'later-holder');
  await source(target.id, 'kkphim', 'later-target');
  await source(target.id, 'nguonc', 'later-target-n');
  const [stays, leaves] = [await user(), await user()];
  await pool.query('INSERT INTO user_favorites (user_id, movie_id) VALUES ($1,$3),($2,$3)', [stays, leaves, holder.id]);
  await pool.query("INSERT INTO user_history (user_id, movie_id, episode_key) VALUES ($1,$3,'a'),($2,$3,'b')", [stays, leaves, holder.id]);
  const merged = await identity.assignTmdbIdentity(target.id, { tmdbId: 550, mediaType: 'movie' });
  assert.deepEqual([merged.action, merged.dropId], ['merged', holder.id]);
  await pool.query('UPDATE movies SET reviews_checked_at=$2, reviews_next_retry_at=$3 WHERE id=$1', [target.id, checked.reviews_checked_at, checked.reviews_next_retry_at]);
  await pool.query('DELETE FROM users WHERE id=$1', [leaves]);

  const tables = ['movies', 'user_favorites', 'user_history'];
  for (const table of tables) await pool.query(`ALTER TABLE ${table} ADD COLUMN later smallint NOT NULL DEFAULT 7`);
  try {
    const undone = await identity.undoTmdbIdentity(merged.changeId);
    assert.deepEqual([undone.action, undone.userRowsSkipped, undone.slugs], ['undone', 2, ['later-target', 'later-holder']]);
    for (const table of tables) {
      const { rows } = await pool.query(`SELECT DISTINCT later FROM ${table}`);
      assert.deepEqual(rows, [{ later: 7 }], table);
    }
  } finally {
    for (const table of tables) await pool.query(`ALTER TABLE ${table} DROP COLUMN later`);
  }
  for (const table of ['user_favorites', 'user_history']) {
    assert.deepEqual((await pool.query(`SELECT user_id, movie_id FROM ${table}`)).rows, [{ user_id: stays, movie_id: holder.id }], table);
  }
  assert.deepEqual((await listTmdbReviewCandidates(10)).map((r) => r.id), [holder.id]);
  const survivor = await one('SELECT tmdb_id, reviews_next_retry_at FROM movies WHERE id=$1', [target.id]);
  assert.deepEqual(survivor, { tmdb_id: null, reviews_next_retry_at: null }, 'its reviews were those of the identity it gave back');
});

dbTest('undo of an assign keeps the reviews fetched for the reversed identity away from the summary model until a new fetch', async () => {
  const { listReviewSummaryCandidates, listTmdbReviewCandidates, recordTmdbReviews, recordTmdbReviewsFailure } = await import('../src/repository.js');
  const review = (id) => ({ tmdbReviewId: id, author: 'x', authorUsername: 'x', rating: 9, content: 'A long review of one film. '.repeat(40), createdAt: null, url: null, hasSpoiler: false, score: 50, contentHash: id });
  const read = async () => (await listReviewSummaryCandidates(10)).map((r) => [r.tmdb_id, r.reviews.map((x) => x.tmdb_review_id)]);
  const m = await movie({ slug: 'undo-reviews' });
  await source(m.id, 'nguonc', 'undo-reviews');
  await identity.assignTmdbIdentity(m.id, { tmdbId: 111, mediaType: 'movie' }, { source: 'provider', mode: 'apply' });
  const wrong = await identity.assignTmdbIdentity(m.id, { tmdbId: 222, mediaType: 'movie' }, { source: 'provider', mode: 'apply', replace: true });
  await recordTmdbReviews(m.id, [review('of-222')]);
  assert.deepEqual(await read(), [['222', ['of-222']]]);

  assert.equal((await identity.undoTmdbIdentity(wrong.changeId)).action, 'undone');
  assert.deepEqual((await listTmdbReviewCandidates(10)).map((r) => r.id), [m.id], 'due at once');
  assert.deepEqual(await read(), []);
  await recordTmdbReviewsFailure(m.id);
  assert.deepEqual(await read(), [], 'a failed fetch does not make them the reviews of 111');
  await recordTmdbReviews(m.id, [review('of-111')]);
  assert.deepEqual(await read(), [['111', ['of-111']]]);
});

dbTest('undo of an assign whose snapshotted tmdb asset was purged since restores the identity with that asset null', async () => {
  const oldAsset = (await one('INSERT INTO image_assets (source_url) VALUES ($1) RETURNING id', ['https://img.test/old-tmdb.jpg'])).id;
  const m = await movie({ slug: 'purged-before', tmdb_identity_status: 'ineligible', tmdb_thumb_asset_id: oldAsset });
  const result = await identity.assignTmdbIdentity(m.id, { tmdbId: 600, mediaType: 'movie' });
  assert.equal(result.action, 'assigned');
  // the image refresh for the new id replaces the asset; the old one is then an orphan and gets purged
  await pool.query('UPDATE movies SET tmdb_thumb_asset_id=NULL WHERE id=$1', [m.id]);
  await pool.query('DELETE FROM image_assets WHERE id=$1', [oldAsset]);
  const undone = await identity.undoTmdbIdentity(result.changeId);
  assert.equal(undone.action, 'undone');
  const back = await one('SELECT tmdb_id, tmdb_identity_status, tmdb_thumb_asset_id FROM movies WHERE id=$1', [m.id]);
  assert.deepEqual([back.tmdb_id, back.tmdb_identity_status, back.tmdb_thumb_asset_id], [null, 'ineligible', null]);
});

dbTest('three rows converge on one page one call at a time, and the second tv season stays separate', async () => {
  const a = await movie({ slug: 'a', media_type: 'series', title: 'Show (Phần 1)', created_at: '2024-01-01' });
  const b = await movie({ slug: 'b', media_type: 'series', title: 'Show (Phần 1) b', created_at: '2024-01-02', tmdb_season_number: 1 });
  const c = await movie({ slug: 'c-phan-1', media_type: 'series', title: 'Show c', created_at: '2024-01-03' });
  const s2 = await movie({ slug: 'show-phan-2', media_type: 'series', title: 'Show (Phần 2)', created_at: '2024-01-04' });
  await source(a.id, 'kkphim', 'a');
  await source(b.id, 'nguonc', 'b');
  await source(c.id, 'nguonc', 'c');
  await source(s2.id, 'kkphim', 's2');
  const input = { tmdbId: 500, mediaType: 'tv', numberOfSeasons: 2 };
  assert.equal((await identity.assignTmdbIdentity(a.id, input)).action, 'assigned');
  const second = await identity.assignTmdbIdentity(b.id, input);
  assert.equal(second.action, 'merged');
  const third = await identity.assignTmdbIdentity(c.id, input);
  assert.equal(third.action, 'merged');
  assert.equal(await count('SELECT count(*) n FROM movie_provider_sources WHERE movie_id=$1', [a.id]), 3);
  assert.equal((await identity.assignTmdbIdentity(s2.id, input)).action, 'assigned');
  assert.equal(await count('SELECT count(*) n FROM movies WHERE tmdb_id=500'), 2);
  assert.deepEqual((await pool.query('SELECT tmdb_season_number FROM movies WHERE tmdb_id=500 ORDER BY 1')).rows.map((r) => r.tmdb_season_number), [1, 2]);
});

dbTest('inferred identity is not folded into a row with a different imdb id', async () => {
  await movie({ slug: 'h', tmdb_id: 600, tmdb_media_type: 'movie', imdb_id: 'tt1', tmdb_id_source: 'provider' });
  const t = await movie({ slug: 't', imdb_id: 'tt2' });
  const result = await identity.assignTmdbIdentity(t.id, { tmdbId: 600, mediaType: 'movie' });
  assert.deepEqual([result.action, result.reason], ['blocked', 'imdb-differs']);
  assert.equal(await count('SELECT count(*) n FROM movies'), 2);
});

dbTest('a unique-index race returns conflict and leaves the data untouched', async () => {
  const t = await movie({ slug: 'race' });
  // Simulate a sync inserting the holder between the plan and the write: make the first plan
  // see no holder by hiding the row from it, then let the real index refuse the write.
  const realQuery = pool.connect.bind(pool);
  const holder = await movie({ slug: 'late', tmdb_id: 700, tmdb_media_type: 'movie' });
  const patched = new Map();
  pool.connect = async (...args) => {
    const result = realQuery(...args);
    if (args.length) return result; // pool.query() goes through the callback form
    const client = await result;
    if (!patched.has(client)) {
      const original = client.query;
      patched.set(client, original);
      const query = original.bind(client);
      client.query = (sql, ...rest) => (typeof sql === 'string' && sql.startsWith('SELECT * FROM movies WHERE tmdb_id=$1')
        ? Promise.resolve({ rows: [], rowCount: 0 })
        : query(sql, ...rest));
    }
    return client;
  };
  try {
    const result = await identity.assignTmdbIdentity(t.id, { tmdbId: 700, mediaType: 'movie' });
    assert.equal(result.action, 'conflict');
    assert.match(result.reason, /^unique:movies_tmdb_movie_identity_idx/);
  } finally {
    pool.connect = realQuery;
    for (const [client, original] of patched) client.query = original;
  }
  assert.equal((await one('SELECT tmdb_id FROM movies WHERE id=$1', [t.id])).tmdb_id, null);
  assert.equal(await count('SELECT count(*) n FROM movies WHERE id=$1', [holder.id]), 1);
  assert.equal(await count("SELECT count(*) n FROM tmdb_identity_changes WHERE kind='conflict'"), 1);
});

dbTest('promoteVerifiedMatches applies a small batch, skips blocked titles on the next call', async () => {
  const ok = await movie({ slug: 'ok', tmdb_match_status: 'verified', tmdb_match_id: 800, tmdb_match_media_type: 'movie' });
  const bad = await movie({ slug: 'bad', media_type: 'series', title: 'Bad', tmdb_match_status: 'verified', tmdb_match_id: 801, tmdb_match_media_type: 'tv' });
  const dry = await identity.promoteVerifiedMatches({ mode: 'dry-run', seasonsFor: async () => 3 });
  assert.equal(dry.checked, 2);
  assert.equal(dry.planned.assign, 1);
  assert.equal(await count('SELECT count(*) n FROM tmdb_identity_changes'), 0);
  const stats = await identity.promoteVerifiedMatches({ mode: 'apply', limit: 10, seasonsFor: async () => 3 });
  assert.deepEqual([stats.assigned, stats.blocked, stats.reasons['season-unknown']], [1, 1, 1]);
  assert.deepEqual(stats.slugs, ['ok']);
  assert.equal(Number((await one('SELECT tmdb_id FROM movies WHERE id=$1', [ok.id])).tmdb_id), 800);
  assert.equal((await identity.listPromotionCandidates(10)).length, 0);
  assert.equal(bad.id.length > 0, true);
});

dbTest('merge keeps the dropped row score when the survivor has none, and a self-fetched tmdb score wins', async () => {
  const holder = await movie({ slug: 'rt-holder', tmdb_id: 410, tmdb_media_type: 'movie', tmdb_id_source: 'provider', tmdb_identity_status: 'verified',
    ratings: JSON.stringify({ tmdb: 3.1, tmdb_count: 2, imdb: null }) });
  const target = await movie({ slug: 'rt-target',
    ratings: JSON.stringify({ imdb: 8.2, imdb_count: 50, tmdb: 7.4, tmdb_count: 120, tmdb_src: 'movie:410' }) });
  await source(holder.id, 'kkphim', 'rt-holder');
  await source(target.id, 'nguonc', 'rt-target');
  const result = await identity.assignTmdbIdentity(target.id, { tmdbId: 410, mediaType: 'movie' });
  assert.equal(result.action, 'merged');
  const survivor = await one('SELECT ratings FROM movies WHERE id=$1', [result.survivorId]);
  assert.deepEqual(survivor.ratings, { imdb: 8.2, imdb_count: 50, tmdb: 7.4, tmdb_count: 120, tmdb_src: 'movie:410' });
});

dbTest('merge drops a stale self-fetched score on the survivor instead of re-writing it', async () => {
  const holder = await movie({ slug: 'st-holder', tmdb_id: 411, tmdb_media_type: 'movie', tmdb_id_source: 'provider', tmdb_identity_status: 'verified',
    ratings: JSON.stringify({ tmdb: 9.9, tmdb_count: 500, tmdb_src: 'tv:999' }) });
  const target = await movie({ slug: 'st-target', ratings: JSON.stringify({ imdb: 7.0, imdb_count: 10 }) });
  await source(holder.id, 'kkphim', 'st-holder');
  await source(target.id, 'nguonc', 'st-target');
  const result = await identity.assignTmdbIdentity(target.id, { tmdbId: 411, mediaType: 'movie' });
  assert.equal(result.action, 'merged');
  const survivor = await one('SELECT ratings FROM movies WHERE id=$1', [result.survivorId]);
  assert.equal(survivor.ratings.tmdb, undefined);
  assert.equal(survivor.ratings.tmdb_src, undefined);
  assert.equal(survivor.ratings.imdb, 7);
});

dbTest('provider options: replace ignores the stored season, respectPin, holder-pinned before merge-disabled, pin on apply and undo', async () => {
  const opts = { source: 'provider', mode: 'dry-run', replace: true, guard: true, respectPin: true };
  // replace: a stored season 3 is ignored; the title marker (Phần 2) decides.
  const series = await movie({ media_type: 'series', title: 'Show (Phần 2)', slug: 'show-phan-2', tmdb_id: 500, tmdb_media_type: 'tv', tmdb_season_number: 3 });
  const planned = await identity.assignTmdbIdentity(series.id, { tmdbId: 501, mediaType: 'tv' }, opts);
  assert.deepEqual([planned.action, planned.plan], ['planned', 'assign']);
  assert.equal((await identity.planTmdbIdentity(series.id, { tmdbId: 501, mediaType: 'tv' }, { replace: true })).season, 2);
  // Without replace the held tuple blocks.
  assert.equal((await identity.assignTmdbIdentity(series.id, { tmdbId: 501, mediaType: 'tv' }, { mode: 'dry-run' })).reason, 'row-has-other-identity');
  // respectPin: a pinned row is refused.
  await pool.query('UPDATE movies SET tmdb_identity_pinned=true WHERE id=$1', [series.id]);
  assert.equal((await identity.assignTmdbIdentity(series.id, { tmdbId: 501, mediaType: 'tv' }, opts)).reason, 'pinned');

  // A pinned holder is reported as holder-pinned even when merging is disabled (not would-merge).
  const holder = await movie({ slug: 'h', tmdb_id: 600, tmdb_media_type: 'movie', tmdb_identity_pinned: true });
  const target = await movie({ slug: 't' });
  const refused = await identity.assignTmdbIdentity(target.id, { tmdbId: 600, mediaType: 'movie' }, { ...opts, allowMerge: false });
  assert.equal(refused.reason, 'holder-pinned');
  await pool.query('UPDATE movies SET tmdb_identity_pinned=NULL WHERE id=$1', [holder.id]);
  const waiting = await identity.assignTmdbIdentity(target.id, { tmdbId: 600, mediaType: 'movie' }, { ...opts, allowMerge: false });
  assert.deepEqual([waiting.reason, waiting.holderSlug], ['merge-disabled', 'h']);

  // A row pinned without an id was taken off the holder's row by hand: no pass folds it back, a free id is still fine.
  const split = await movie({ slug: 'split', tmdb_identity_pinned: true });
  assert.equal((await identity.assignTmdbIdentity(split.id, { tmdbId: 600, mediaType: 'movie' }, { mode: 'apply' })).reason, 'pinned');
  assert.equal(await count('SELECT count(*) n FROM movies WHERE id=$1', [split.id]), 1);
  assert.equal((await identity.assignTmdbIdentity(split.id, { tmdbId: 601, mediaType: 'movie' }, { mode: 'dry-run' })).action, 'planned');

  // pin: true pins the written row; undo pins it as well.
  const free = await movie({ slug: 'free' });
  const written = await identity.assignTmdbIdentity(free.id, { tmdbId: 700, mediaType: 'movie' }, { mode: 'apply', pin: true });
  assert.equal(written.action, 'assigned');
  assert.equal((await one('SELECT tmdb_identity_pinned p FROM movies WHERE id=$1', [free.id])).p, true);
  const loose = await movie({ slug: 'loose' });
  const change = await identity.assignTmdbIdentity(loose.id, { tmdbId: 701, mediaType: 'movie' }, { mode: 'apply' });
  assert.equal((await one('SELECT tmdb_identity_pinned p FROM movies WHERE id=$1', [loose.id])).p, null);
  assert.equal((await identity.undoTmdbIdentity(change.changeId)).action, 'undone');
  assert.equal((await one('SELECT tmdb_identity_pinned p FROM movies WHERE id=$1', [loose.id])).p, true);
});

dbTest('two rows the catalog audit split are not folded back either way round; a third holder, an undone split and a free id still go through', async () => {
  // catalogAudit.js logs an applied move_source with the row the source left (before) and the row it landed on (after).
  const split = async (from, to, status = 'applied') => {
    const { rows: [run] } = await pool.query("INSERT INTO catalog_audit_runs (mode) VALUES ('apply') RETURNING id");
    await pool.query("INSERT INTO catalog_audit_actions (run_id, group_key, action, status, before, after) VALUES ($1,'g','move_source',$2,$3,$4)",
      [run.id, status, { sourceId: 1, movieId: from.id }, { movieId: to.id }]);
  };
  const assign = async (row, tmdbId) => {
    const result = await identity.assignTmdbIdentity(row.id, { tmdbId, mediaType: 'movie' });
    return result.action === 'blocked' ? result.action + ':' + result.reason : result.action;
  };
  const held = (slug, tmdbId) => movie({ slug, tmdb_id: tmdbId, tmdb_media_type: 'movie' });

  // The row left behind kept the id and the new page is matched to it, or the moved record brought the id along.
  const left = await held('left', 900);
  const page = await movie({ slug: 'page' });
  await split(left, page);
  assert.equal(await assign(page, 900), 'blocked:audit-split');
  const bare = await movie({ slug: 'bare' });
  await split(bare, await held('landed', 901));
  assert.equal(await assign(bare, 901), 'blocked:audit-split');
  assert.equal(await count('SELECT count(*) n FROM movies'), 4);

  await held('third', 902);
  assert.equal(await assign(page, 902), 'merged', 'a third row holding the id is not the split pair');
  const undone = await held('undone', 903);
  const back = await movie({ slug: 'back' });
  await split(undone, back, 'undone');
  assert.equal(await assign(back, 903), 'merged', 'an undone split may fold back');
  assert.equal(await assign(bare, 904), 'assigned');
});

dbTest('migration 040 pins rows settled by the catalog audit or an undo, and nothing else', async () => {
  const { readFile } = await import('node:fs/promises');
  const sql = await readFile(new URL('../migrations/040_backfill_identity_pins.sql', import.meta.url), 'utf8');
  const audited = await movie({ slug: 'audited' });
  const restored = await movie({ slug: 'restored' });
  const undone = await movie({ slug: 'undone' });
  const plain = await movie({ slug: 'plain' });
  const log = (id, reason, extra = '') => pool.query(
    `INSERT INTO tmdb_identity_changes (movie_id, kind, source, tmdb_id, media_type, reason${extra ? ', undone_at' : ''}) VALUES ($1, 'assign', 'inferred', 1, 'movie', $2${extra ? ', now()' : ''})`,
    [id, reason]);
  await log(audited.id, 'catalog-audit:set_season');
  await log(restored.id, 'undone');
  await log(undone.id, null, 'undone');
  await log(plain.id, 'provider:providers-agree');
  await pool.query(sql);
  const pins = (await pool.query("SELECT canonical_slug, tmdb_identity_pinned p FROM movies WHERE canonical_slug IN ('audited','restored','undone','plain') ORDER BY 1")).rows;
  assert.deepEqual(pins.map((r) => [r.canonical_slug, r.p]), [['audited', true], ['plain', null], ['restored', true], ['undone', true]]);
});

dbTest('two sources that both name the season join their pages whatever year or title the pages carry; anything less stays blocked', async () => {
  let id = 5000;
  const pair = async ({ page = {}, holder = {}, nguonc = {}, kkphim = {}, extra = null, flip = false } = {}) => {
    id += 1;
    const tv = { media_type: 'tv', display_type: 'series' };
    const mine = await movie({ ...tv, slug: 'opm-' + id + '-phan-3', title: 'One Punch Man (Phần 3)', year: 2025, ...page });
    const theirs = await movie({ ...tv, slug: 'dam-' + id + '-phan-3', title: 'Đấm Phát (Phần 3)', year: 2015,
      tmdb_id: id, tmdb_media_type: 'tv', tmdb_season_number: 3, ...holder });
    const live = async (row, provider, slug, meta) => pool.query('UPDATE movie_provider_sources SET metadata=$2::jsonb WHERE id=$1',
      [await source(row.id, provider, slug + '-' + id), { tmdb_id: id, tmdb_type: 'tv', episode_total: '12', title: 'X (Phần 3)', ...meta }]);
    await live(flip ? theirs : mine, 'nguonc', 'n', nguonc);
    await live(flip ? mine : theirs, 'kkphim', 'k', { tmdb_season: 3, ...kkphim });
    if (extra) await live(theirs, 'kkphim', 'k2', extra);
    if (flip) await pool.query('UPDATE movie_provider_sources SET availability=false WHERE id=$1', [await source(mine.id, 'nguonc', 'old-' + id)]);
    const result = await identity.assignTmdbIdentity(mine.id, { tmdbId: id, mediaType: 'tv', season: 3 }, { source: 'provider', guard: true });
    return result.action === 'merged' ? result.survivorSlug.replace(/-\d{4}-/, ':') : result.reason;
  };
  assert.equal(await pair(), 'dam:phan-3');
  const [kept, merge] = [await one("SELECT * FROM movies WHERE tmdb_id=5001"), await one("SELECT id FROM tmdb_identity_changes WHERE kind='merge'")];
  assert.deepEqual([kept.title, kept.year], ['Đấm Phát (Phần 3)', 2025], 'NguonC dates the season, KKPhim the show');
  assert.equal((await identity.undoTmdbIdentity(merge.id)).action, 'undone');
  assert.equal((await one("SELECT year FROM movies WHERE tmdb_id=5001")).year, 2015);
  await pair({ flip: true, page: { year: 2015 }, holder: { year: 2025 } });
  assert.equal((await one("SELECT year FROM movies WHERE tmdb_id=5002")).year, 2025, 'a page that only kept a dead NguonC source does not date the season');
  assert.equal(await pair({ holder: { slug: 'dam-5003-phan-1', title: 'Đấm Phát (Phần 1)' } }), 'opm:phan-3', 'a stale title does not block, a stale slug does not survive');
  assert.equal(await pair({ kkphim: { title: 'X (Phần 1)' } }), 'year-differs', 'the KKPhim record itself is another season');
  assert.equal(await pair({ kkphim: { title: 'X' } }), 'year-differs', 'the season rests on the claim alone');
  assert.equal(await pair({ kkphim: { tmdb_season: 2 } }), 'year-differs');
  assert.equal(await pair({ nguonc: { tmdb_id: 1 } }), 'year-differs');
  assert.equal(await pair({ kkphim: { episode_total: '72' } }), 'year-differs');
  assert.equal(await pair({ extra: { title: 'X (Phần 3)' } }), 'year-differs', 'a page holding two KKPhim sources is a mix-up of its own');
  assert.equal(await pair({ page: { imdb_id: 'tt0000001' }, holder: { imdb_id: 'tt0000002' } }), 'imdb-differs');
});
