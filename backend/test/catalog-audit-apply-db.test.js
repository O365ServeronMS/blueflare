import assert from 'node:assert/strict';
import { normalizeTitle } from '../src/identity.js';
import { openDb } from '../testkit/db.js';
import { providerRecord } from '../testkit/records.js';

// Gate: TEST_DATABASE_URL (testkit/db.js): a database of its own, emptied before each dbTest.
const { dbTest, pool } = await openDb('catalog-audit-apply');

const incoming = (slug, title = 'Auditapply ' + slug) => providerRecord(slug, { title });

const repo = await import('../src/repository.js');
const audit = await import('../src/catalogAuditApply.js');
const { assignTmdbIdentity } = await import('../src/tmdbIdentity.js');
// Stores an apply result the way catalogAudit.js does, so undoAuditAction can read it back.
const store = async (type, params, result) => {
  const { rows: [run] } = await pool.query("INSERT INTO catalog_audit_runs (mode) VALUES ('test-auditapply') RETURNING id");
  const { rows: [row] } = await pool.query(
    'INSERT INTO catalog_audit_actions (run_id, group_key, action, params, status, gate, before, after, slugs, identity_change_id) ' +
    "VALUES ($1,'g',$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",
    [run.id, type, params, result.status, result.gate ?? null, result.before ?? null, result.after ?? null,
      result.slugs ?? [], result.identityChangeId ?? null]);
  return row.id;
};
const movie = async (id) => (await pool.query('SELECT canonical_slug, catalog_state FROM movies WHERE id=$1', [id])).rows[0];
const sourcesOf = async (id) => (await pool.query('SELECT provider_slug FROM movie_provider_sources WHERE movie_id=$1 ORDER BY provider_slug', [id])).rows.map((r) => r.provider_slug);
const identityOf = async (id) => {
  const { rows: [row] } = await pool.query('SELECT tmdb_id, tmdb_media_type, tmdb_season_number, tmdb_identity_pinned FROM movies WHERE id=$1', [id]);
  return row && [row.tmdb_id === null ? null : Number(row.tmdb_id), row.tmdb_media_type, row.tmdb_season_number, row.tmdb_identity_pinned];
};
const aliasOf = async (slug) => (await pool.query('SELECT movie_id FROM movie_slug_aliases WHERE slug=$1', [slug])).rows[0]?.movie_id ?? null;

dbTest('catalog audit apply: hide_row refuses a row with a live source, hides it otherwise, undo restores it', async () => {
  const { movie: row } = await repo.upsertCanonical(incoming('auditapply-hide'));
  const action = { type: 'hide_row', movieId: row.id };

  const refused = await audit.applyAuditAction({ action });
  assert.equal(refused.status, 'blocked');
  assert.equal(refused.gate, 'has-available-source');
  assert.equal('rollback' in refused, false, 'the internal rollback flag is not returned');
  assert.equal((await movie(row.id)).catalog_state, 'ready');

  await pool.query('UPDATE movie_provider_sources SET availability=false WHERE movie_id=$1', [row.id]);
  const applied = await audit.applyAuditAction({ action });
  assert.equal(applied.status, 'applied');
  assert.deepEqual(applied.slugs, ['auditapply-hide']);
  assert.equal((await movie(row.id)).catalog_state, 'unavailable');
  assert.equal((await audit.applyAuditAction({ action })).gate, 'row-changed', 'a second apply is refused');

  const id = await store('hide_row', { movieId: row.id }, applied);
  assert.equal((await audit.undoAuditAction(id)).action, 'undone');
  assert.equal((await movie(row.id)).catalog_state, 'ready');
  const { rows: [logged] } = await pool.query('SELECT status, undone_at FROM catalog_audit_actions WHERE id=$1', [id]);
  assert.equal(logged.status, 'undone');
  assert.ok(logged.undone_at);
  assert.deepEqual(await audit.undoAuditAction(id), { action: 'noop', reason: 'status-undone', slugs: [] });
});

dbTest('catalog audit apply: fix_alias re-points an alias, drops a shadowed one, undo puts it back', async () => {
  const { movie: a } = await repo.upsertCanonical(incoming('auditapply-alias-a'));
  const { movie: b } = await repo.upsertCanonical(incoming('auditapply-alias-b'));
  await pool.query('INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ($1,$2)', ['auditapply-alias-old', a.id]);

  const moved = await audit.applyAuditAction({ action: { type: 'fix_alias', slug: 'auditapply-alias-old', toMovieId: b.id } });
  assert.equal(moved.status, 'applied');
  assert.equal(moved.after.dropped, false);
  assert.equal(await aliasOf('auditapply-alias-old'), b.id);
  assert.deepEqual(moved.slugs.sort(), ['auditapply-alias-a', 'auditapply-alias-b', 'auditapply-alias-old']);

  const id = await store('fix_alias', { slug: 'auditapply-alias-old', toMovieId: b.id }, moved);
  assert.equal((await audit.undoAuditAction(id)).action, 'undone');
  assert.equal(await aliasOf('auditapply-alias-old'), a.id);

  // An alias equal to the target's own canonical slug answers nothing: it is dropped.
  await pool.query('INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ($1,$2)', ['auditapply-alias-b', a.id]);
  const dropped = await audit.applyAuditAction({ action: { type: 'fix_alias', slug: 'auditapply-alias-b', toMovieId: b.id } });
  assert.equal(dropped.status, 'applied');
  assert.equal(dropped.after.dropped, true);
  assert.equal(await aliasOf('auditapply-alias-b'), null);

  assert.equal((await audit.applyAuditAction({ action: { type: 'fix_alias', slug: 'auditapply-alias-none', toMovieId: b.id } })).gate, 'alias-gone');
  await pool.query("UPDATE movies SET catalog_state='unavailable' WHERE id=$1", [b.id]);
  assert.equal((await audit.applyAuditAction({ action: { type: 'fix_alias', slug: 'auditapply-alias-old', toMovieId: b.id } })).gate, 'target-gone');
  assert.equal(await aliasOf('auditapply-alias-old'), a.id, 'a refused action writes nothing');
});

dbTest('catalog audit apply: rename_slug moves a slug naming the wrong season, the old slug keeps resolving, undo restores it', async () => {
  const { movie: row } = await repo.upsertCanonical(incoming('auditapply-show-phan-3', 'Auditapply Show (Phần 2)'));
  const action = { type: 'rename_slug', movieId: row.id };

  const applied = await audit.applyAuditAction({ action, detail: {} });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const newSlug = applied.after.slug;
  assert.match(newSlug, /^auditapply-show-phan-2/);
  assert.equal((await movie(row.id)).canonical_slug, newSlug);
  assert.equal(await aliasOf('auditapply-show-phan-3'), row.id, 'the old slug becomes an alias of the same row');
  assert.equal((await repo.findMovieRow('auditapply-show-phan-3'))?.id, row.id);
  assert.deepEqual(applied.slugs, ['auditapply-show-phan-3', newSlug]);
  assert.equal((await audit.applyAuditAction({ action, detail: {} })).gate, 'slug-agrees', 'a second apply is refused');

  const id = await store('rename_slug', action, applied);
  assert.equal((await audit.undoAuditAction(id)).action, 'undone');
  assert.equal((await movie(row.id)).canonical_slug, 'auditapply-show-phan-3');
  assert.equal(await aliasOf('auditapply-show-phan-3'), null);
});

dbTest('catalog audit apply: clear_tmdb drops the self-fetched score, a null provider upsert cannot bring it back, undo restores it', async () => {
  const { movie: row } = await repo.upsertCanonical(incoming('auditapply-clearvote'));
  const own = { tmdb: 7.4, tmdb_count: 120, tmdb_src: 'movie:970001', imdb: 8 };
  await pool.query(
    "UPDATE movies SET tmdb_id=970001, tmdb_media_type='movie', tmdb_id_source='inferred', ratings=$2::jsonb WHERE id=$1",
    [row.id, JSON.stringify(own)]);
  const ratingsOf = async () => (await pool.query('SELECT ratings FROM movies WHERE id=$1', [row.id])).rows[0].ratings;

  const applied = await audit.applyAuditAction({ action: { type: 'clear_tmdb', movieId: row.id } });
  assert.equal(applied.status, 'applied');
  assert.deepEqual(await ratingsOf(), { imdb: 8 }, 'old identity score gone, other scores kept');

  await repo.upsertCanonical({ ...incoming('auditapply-clearvote'), ratings: { tmdb: null, tmdb_count: 0 } });
  assert.deepEqual(await ratingsOf(), { imdb: 8 });

  const id = await store('clear_tmdb', { movieId: row.id }, applied);
  assert.equal((await audit.undoAuditAction(id)).action, 'undone');
  assert.deepEqual(await ratingsOf(), own, 'undo gives the score back with the identity');
});

dbTest('catalog audit apply: rename_slug undo refuses when the slug changed since', async () => {
  const { movie: row } = await repo.upsertCanonical(incoming('auditapply-later-phan-3', 'Auditapply Later (Phần 2)'));
  const applied = await audit.applyAuditAction({ action: { type: 'rename_slug', movieId: row.id }, detail: {} });
  assert.equal(applied.status, 'applied');
  await pool.query("UPDATE movies SET canonical_slug='auditapply-later-manual' WHERE id=$1", [row.id]);
  const id = await store('rename_slug', { movieId: row.id }, applied);
  assert.deepEqual(await audit.undoAuditAction(id), { action: 'noop', reason: 'slug-changed-since', slugs: [] });
  assert.equal((await movie(row.id)).canonical_slug, 'auditapply-later-manual');
});

dbTest('catalog audit apply: set_season rewrites the season, pins and logs it, undo gives the old one back', async () => {
  const { movie: row } = await repo.upsertCanonical(providerRecord('auditapply-season-phan-4', {
    title: 'Auditapply Season (Phần 4)', mediaType: 'tv', tmdbId: 970010, tmdbMediaType: 'tv', tmdbSeasonNumber: 3
  }));
  await pool.query('UPDATE movies SET tmdb_season_number=3 WHERE id=$1', [row.id]);
  const action = { type: 'set_season', movieId: row.id, season: 4, reason: 'title says 4' };
  const applied = await audit.applyAuditAction({ action }, { runId: 12 });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.deepEqual(await identityOf(row.id), [970010, 'tv', 4, true]);
  const { rows: [change] } = await pool.query('SELECT reason, evidence, undone_at FROM tmdb_identity_changes WHERE id=$1', [applied.identityChangeId]);
  assert.equal(change.reason, 'catalog-audit:set_season');
  assert.deepEqual(change.evidence, { pass: 'catalog-audit', runId: 12, reason: 'title says 4' });

  const id = await store('set_season', action, applied);
  assert.equal((await audit.undoAuditAction(id)).action, 'undone');
  assert.equal((await identityOf(row.id))[2], 3);

  const { movie: film } = await repo.upsertCanonical(incoming('auditapply-season-film'));
  assert.equal((await audit.applyAuditAction({ action: { type: 'set_season', movieId: film.id, season: 2 } })).gate, 'row-changed');
  assert.deepEqual((await identityOf(film.id)).slice(0, 3), [null, null, null], 'a row without a tv id is not touched');
});

for (const [mediaType, season, title] of [['movie', null, 'Auditapply Twin'], ['tv', 2, 'Auditapply Twin (Season 2)']]) dbTest('catalog audit apply: merge_rows folds the ' + mediaType + ' row without an id into its twin with sources and user rows, undo splits them again', async () => {
  const film = { title, originalTitle: title, year: 2020, mediaType };
  const { movie: holder } = await repo.upsertCanonical(providerRecord('auditapply-twin-kk', { ...film, tmdbId: 970020, tmdbMediaType: mediaType, tmdbSeasonNumber: season }));
  const { rows: [other] } = await pool.query(
    "INSERT INTO movies (canonical_slug, title, original_title, normalized_title, normalized_original_title, year, media_type, display_type, catalog_state) " +
    "VALUES ('auditapply-twin-nc', $1, $1, $2, $2, 2020, $3, $4, 'ready') RETURNING id",
    [title, normalizeTitle(title), mediaType, season ? 'series' : 'single']);
  await pool.query("INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata) VALUES ($1,'nguonc','nc-twin','auditapply-twin-nc',10,'{}')", [other.id]);
  const { rows: [user] } = await pool.query("INSERT INTO users (email, password_hash) VALUES ('auditapply@test.invalid','x') RETURNING id");
  await pool.query('INSERT INTO user_favorites (user_id, movie_id) VALUES ($1,$2)', [user.id, other.id]);
  const favorites = async () => (await pool.query('SELECT movie_id FROM user_favorites WHERE user_id=$1', [user.id])).rows.map((r) => r.movie_id);

  const params = { keepId: holder.id, dropId: other.id };
  const applied = await audit.applyAuditAction({ action: { type: 'merge_rows', ...params }, detail: { withId: holder.id, without: other.id } });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  const { keepId, dropId, dropSlug } = applied.before;
  assert.deepEqual([keepId, dropId].sort(), [holder.id, other.id].sort());
  assert.equal(await movie(dropId), undefined, 'the dropped row is gone');
  assert.deepEqual(await sourcesOf(keepId), ['auditapply-twin-kk', 'auditapply-twin-nc']);
  assert.deepEqual(await favorites(), [keepId]);
  assert.equal(await aliasOf(dropSlug), keepId, 'the dropped slug still answers');
  assert.deepEqual((await identityOf(keepId)).slice(0, 3), [970020, mediaType, season]);
  assert.deepEqual([...applied.slugs].sort(), ['auditapply-twin-kk', 'auditapply-twin-nc']);

  const id = await store('merge_rows', params, applied);
  const undone = await audit.undoAuditAction(id);
  assert.equal(undone.action, 'undone', JSON.stringify(undone));
  assert.deepEqual(await sourcesOf(holder.id), ['auditapply-twin-kk']);
  assert.deepEqual(await sourcesOf(other.id), ['auditapply-twin-nc']);
  assert.deepEqual(await favorites(), [other.id]);
  assert.deepEqual([(await identityOf(holder.id))[0], (await identityOf(other.id))[0]], [970020, null]);
});

dbTest('catalog audit apply: merge_rows refuses a twin that lost its id or is another film, writing nothing', async () => {
  const { movie: a } = await repo.upsertCanonical(incoming('auditapply-refuse-a', 'Auditapply Refuse A'));
  const { movie: b } = await repo.upsertCanonical(incoming('auditapply-refuse-b', 'Auditapply Refuse B'));
  const merge = () => audit.applyAuditAction({ action: { type: 'merge_rows', keepId: a.id, dropId: b.id }, detail: { withId: a.id, without: b.id } });
  assert.equal((await merge()).gate, 'row-changed');
  await pool.query("UPDATE movies SET tmdb_id=970030, tmdb_media_type='movie', imdb_id='tt9700301' WHERE id=$1", [a.id]);
  await pool.query("UPDATE movies SET imdb_id='tt9700302' WHERE id=$1", [b.id]);
  const refused = await merge();
  assert.equal(refused.status, 'blocked');
  assert.match(refused.gate, /^identity:blocked:/);
  assert.deepEqual([await sourcesOf(a.id), await sourcesOf(b.id)], [['auditapply-refuse-a'], ['auditapply-refuse-b']]);
});

// ---- move_source ---------------------------------------------------------------------------

const seasonRecord = (provider, slug, season, over = {}) => {
  const title = 'Auditapply Move (Phần ' + season + ')';
  return providerRecord(slug, { provider, title, mediaType: 'tv', year: 2020 + season, metadata: { title, year: 2020 + season }, ...over });
};

/** A season-2 row that also holds KKPhim's season-3 record, and what each provider answers now. */
async function mixedSeasons({ answer = seasonRecord('kkphim', 'auditapply-move-kk3', 3) } = {}) {
  const own = seasonRecord('nguonc', 'auditapply-move-phan-2', 2);
  const { movie: row } = await repo.upsertCanonical(own);
  const stray = seasonRecord('kkphim', 'auditapply-move-kk3', 3);
  const { rows: [source] } = await pool.query(
    'INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata) VALUES ($1,$2,$3,$4,20,$5) RETURNING id',
    [row.id, stray.provider, stray.providerMovieId, stray.providerSlug, stray.metadata]);
  const asked = [];
  const provider = (name, normalized) => [name, { detail: async (slug) => { asked.push(name + ':' + slug); return { normalized }; } }];
  const deps = { providers: new Map([provider('nguonc', own), provider('kkphim', answer)]), upsert: repo.upsertCanonical };
  const move = (detail = { basis: 'season', expect: null }, extra = {}) =>
    audit.applyAuditAction({ action: { type: 'move_source', sourceId: Number(source.id) }, detail }, { ...deps, ...extra });
  return { row, source, move, asked };
}

dbTest('catalog audit apply: move_source re-ingests the record onto the row of its season and refreshes the one it left', async () => {
  const { movie: third } = await repo.upsertCanonical(seasonRecord('nguonc', 'auditapply-move-phan-3', 3));
  const { row, source, move, asked } = await mixedSeasons();
  const applied = await move({ basis: 'season', expect: third.id });
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.deepEqual([applied.after.movieId, applied.after.created, applied.after.refreshed.length, applied.after.fill], [third.id, false, 1, null]);
  assert.deepEqual(await sourcesOf(third.id), ['auditapply-move-kk3', 'auditapply-move-phan-3']);
  assert.deepEqual(await sourcesOf(row.id), ['auditapply-move-phan-2']);
  assert.deepEqual(asked, ['kkphim:auditapply-move-kk3', 'nguonc:auditapply-move-phan-2'], 'the record, then what stays on the row');
  assert.deepEqual(applied.slugs, ['auditapply-move-phan-2', 'auditapply-move-phan-3']);

  const id = await store('move_source', { sourceId: Number(source.id) }, applied);
  assert.equal((await audit.undoAuditAction(id)).action, 'undone');
  assert.deepEqual(await sourcesOf(row.id), ['auditapply-move-kk3', 'auditapply-move-phan-2']);
  assert.equal((await movie(third.id)).catalog_state, 'ready', 'a row that existed before stays visible');
});

dbTest('catalog audit apply: move_source makes a page for a season without one; undo hides that page again', async () => {
  const { row, source, move } = await mixedSeasons();
  const applied = await move();
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(applied.after.created, true);
  assert.notEqual(applied.after.movieId, row.id);
  assert.deepEqual(await sourcesOf(applied.after.movieId), ['auditapply-move-kk3']);

  const id = await store('move_source', { sourceId: Number(source.id) }, applied);
  assert.equal((await audit.undoAuditAction(id)).action, 'undone');
  assert.deepEqual(await sourcesOf(row.id), ['auditapply-move-kk3', 'auditapply-move-phan-2']);
  assert.equal((await movie(applied.after.movieId)).catalog_state, 'unavailable', 'no ready row is left without a source');
});

dbTest('catalog audit apply: move_source puts the record back when it lands on another season than the one it was moved for', async () => {
  const { row, move } = await mixedSeasons({ answer: seasonRecord('kkphim', 'auditapply-move-kk3', 5) });
  const failed = await move();
  assert.deepEqual([failed.status, failed.gate, failed.slugs], ['failed', 'landed-wrong-row', []]);
  assert.deepEqual(await sourcesOf(row.id), ['auditapply-move-kk3', 'auditapply-move-phan-2']);
  assert.equal((await movie(failed.after.movieId)).catalog_state, 'unavailable', 'the page made on the way is hidden');
});

const SHOW = 970040;
const withTmdb = (season) => seasonRecord('kkphim', 'auditapply-move-kk3', season, { tmdbId: SHOW, tmdbMediaType: 'tv', tmdbSeasonNumber: season });
const tuple = async (id) => (await identityOf(id)).slice(0, 3);
const undoMove = async (source, applied) => {
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal((await audit.undoAuditAction(await store('move_source', { sourceId: Number(source.id) }, applied))).action, 'undone');
};

/** A film's page that also holds KKPhim's record of another film, moved out because its title is another. */
async function strayFilm(answer) {
  const own = providerRecord('auditapply-film', { provider: 'nguonc', title: 'Auditapply Film', originalTitle: 'Auditapply Film' });
  const { movie: row } = await repo.upsertCanonical(own);
  const { rows: [source] } = await pool.query(
    "INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata) VALUES ($1,'kkphim',$2,$3,20,'{}') RETURNING id",
    [row.id, answer.providerMovieId, answer.providerSlug]);
  const deps = { providers: new Map([['kkphim', { detail: async () => ({ normalized: answer }) }], ['nguonc', { detail: async () => ({ normalized: own }) }]]), upsert: repo.upsertCanonical };
  return { row, source, move: () => audit.applyAuditAction({ action: { type: 'move_source', sourceId: Number(source.id) }, detail: { basis: 'title', expect: null } }, deps) };
}
const pageOf = async (id) => (await pool.query('SELECT title, original_title, year, overview, actors, tmdb_id::int AS tmdb_id, updated_at FROM movies WHERE id=$1', [id])).rows[0];

dbTest('catalog audit apply: a record moved as another work never writes over a page of a third one', async () => {
  // The record claims the film's id, and so finds its page; neither the original title nor the cast is that film's.
  const film = { tmdbId: 970070, tmdbMediaType: 'movie', imdbId: null };
  const { movie: third } = await repo.upsertCanonical(providerRecord('auditapply-heaven', { title: 'Auditapply Heaven', originalTitle: 'Auditapply Heaven', overview: 'its own', actors: ['A B', 'C D'], ...film }));
  const stray = providerRecord('auditapply-oath', { title: 'Auditapply Oath', originalTitle: 'Auditapply Oath', overview: 'another', actors: ['C D', 'E F'], ...film });
  const original = await pageOf(third.id);
  const { row, move } = await strayFilm(stray);
  const refused = await move();
  assert.deepEqual([refused.status, refused.gate, refused.after, refused.slugs], ['failed', 'landed-wrong-row', { movieId: third.id, slug: 'auditapply-heaven', written: false }, []]);
  assert.deepEqual(await pageOf(third.id), original, 'not even touched');
  assert.deepEqual([await sourcesOf(row.id), await sourcesOf(third.id)], [['auditapply-film', 'auditapply-oath'], ['auditapply-heaven']]);
});

dbTest('catalog audit apply: undoing a move onto an existing page of the same work gives the page its own content back', async () => {
  const film = { tmdbId: 970070, tmdbMediaType: 'movie' };
  const { movie: home } = await repo.upsertCanonical(providerRecord('auditapply-heaven', { title: 'Auditapply Heaven', originalTitle: 'Heaven', year: 2017, overview: 'its own', actors: ['A B', 'C D'], duration: '100', ...film }));
  const stray = providerRecord('auditapply-heaven-2', { title: 'Auditapply Heaven 2', originalTitle: 'Heaven', year: 2018, overview: 'another', actors: ['A B'], duration: '110', ...film });
  const original = await pageOf(home.id);
  const { row, source, move } = await strayFilm(stray);
  const applied = await move();
  assert.deepEqual([applied.status, applied.after.movieId, applied.after.created], ['applied', home.id, false], JSON.stringify(applied));
  assert.notDeepEqual(await pageOf(home.id), original);
  assert.deepEqual(applied.after.overwrote.title, ['Auditapply Heaven', 'Auditapply Heaven 2']);
  await pool.query("UPDATE movies SET overview='from a later sync' WHERE id=$1", [home.id]);
  assert.equal((await audit.undoAuditAction(await store('move_source', { sourceId: Number(source.id) }, applied))).action, 'undone');
  const { updated_at: later, ...now } = await pageOf(home.id);
  const { updated_at: earlier, ...then } = original;
  assert.deepEqual(now, { ...then, overview: 'from a later sync' });
  assert.deepEqual(await sourcesOf(row.id), ['auditapply-film', 'auditapply-heaven-2']);
});

dbTest('catalog audit apply: a page whose old image is gone keeps the new one, and the move is still undone', async () => {
  const film = { tmdbId: 970070, tmdbMediaType: 'movie', originalTitle: 'Heaven' };
  const { movie: home } = await repo.upsertCanonical(providerRecord('auditapply-heaven', { title: 'Auditapply Heaven', year: 2017, thumbUrl: 'https://a.test/old.jpg', ...film }));
  const { rows: [old] } = await pool.query("INSERT INTO image_assets (source_url) VALUES ('https://a.test/auditapply-old.jpg') RETURNING id");
  await pool.query('UPDATE movies SET thumb_asset_id=$2 WHERE id=$1', [home.id, old.id]);
  const { row, source, move } = await strayFilm(providerRecord('auditapply-heaven-2', { title: 'Auditapply Heaven 2', year: 2018, thumbUrl: 'https://a.test/new.jpg', ...film }));
  const applied = await move();
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  applied.after.overwrote.thumb_asset_id ??= [old.id, null];
  applied.after.overwrote.thumb_asset_id[0] = old.id;
  await pool.query('UPDATE movies SET thumb_asset_id=$2 WHERE id=$1', [home.id, applied.after.overwrote.thumb_asset_id[1]]);
  await pool.query('DELETE FROM image_assets WHERE id=$1', [old.id]);
  assert.equal((await audit.undoAuditAction(await store('move_source', { sourceId: Number(source.id) }, applied))).action, 'undone');
  assert.deepEqual([(await pageOf(home.id)).title, await sourcesOf(row.id)], ['Auditapply Heaven', ['auditapply-film', 'auditapply-heaven-2']]);
});

dbTest('catalog audit apply: undoing a move onto a hidden page hides it again, unless it has gained a source of its own', async () => {
  const film = { tmdbId: 970070, tmdbMediaType: 'movie' };
  for (const gained of [false, true]) {
    const slug = 'auditapply-heaven-' + gained;
    const id = { tmdbId: film.tmdbId + Number(gained), tmdbMediaType: 'movie' };
    const { movie: home } = await repo.upsertCanonical(providerRecord(slug, { title: 'Auditapply Heaven', originalTitle: 'Heaven', year: 2017, actors: ['A B', 'C D'], ...id }));
    await pool.query("UPDATE movies SET catalog_state='unavailable' WHERE id=$1", [home.id]);
    await pool.query('UPDATE movie_provider_sources SET availability=false WHERE movie_id=$1', [home.id]);
    const { source, move } = await strayFilm(providerRecord(slug + '-2', { title: 'Auditapply Heaven 2', originalTitle: 'Heaven', year: 2018, actors: ['A B'], ...id }));
    const applied = await move();
    const state = async () => (await pool.query('SELECT catalog_state FROM movies WHERE id=$1', [home.id])).rows[0].catalog_state;
    assert.deepEqual([applied.status, applied.after.movieId, await state()], ['applied', home.id, 'ready'], JSON.stringify(applied));
    if (gained) await pool.query('UPDATE movie_provider_sources SET availability=true WHERE movie_id=$1', [home.id]);
    assert.equal((await audit.undoAuditAction(await store('move_source', { sourceId: Number(source.id) }, applied))).action, 'undone');
    assert.equal(await state(), gained ? 'ready' : 'unavailable');
    await pool.query("DELETE FROM movies WHERE canonical_slug='auditapply-film'");
  }
});

dbTest('catalog audit apply: a page move_source made gives up its TMDB season when the move is undone or lands wrong', async () => {
  const { source, move } = await mixedSeasons({ answer: withTmdb(3) });
  const applied = await move();
  assert.deepEqual(await tuple(applied.after.movieId), [SHOW, 'tv', 3]);
  await undoMove(source, applied);
  assert.deepEqual(await tuple(applied.after.movieId), [null, null, null], 'a hidden row would still block the season');
  const { rows: [change] } = await pool.query('SELECT kind, reason, tmdb_id, before FROM tmdb_identity_changes WHERE movie_id=$1', [applied.after.movieId]);
  assert.deepEqual([change.kind, change.reason, change.tmdb_id, change.before.tmdb_season_number], ['assign', 'catalog-audit:undo_move_source', null, 3]);

  await pool.query('DELETE FROM movies');
  const wrong = await (await mixedSeasons({ answer: withTmdb(5) })).move();
  assert.equal(wrong.gate, 'landed-wrong-row');
  assert.deepEqual([await tuple(wrong.after.movieId), (await movie(wrong.after.movieId)).catalog_state], [[null, null, null], 'unavailable']);
});

dbTest('catalog audit apply: undoing move_source gives an existing row the exact identity it had', async () => {
  const { movie: third } = await repo.upsertCanonical(seasonRecord('nguonc', 'auditapply-move-phan-3', 3));
  const { movie: sibling } = await repo.upsertCanonical(seasonRecord('nguonc', 'auditapply-move-other', 9));
  await pool.query("UPDATE movies SET tmdb_id=$2, tmdb_media_type='tv', tmdb_id_source='inferred', tmdb_identity_status='verified', imdb_id='tt9700401', " +
    "ratings='{\"imdb\":7}' WHERE id=$1", [third.id, SHOW]);
  const identity = async () => (await pool.query(
    'SELECT tmdb_id::int AS id, tmdb_season_number AS season, tmdb_id_source AS source, tmdb_identity_status AS status, tmdb_identity_pinned AS pinned, ratings, imdb_id AS imdb ' +
    'FROM movies WHERE id=$1', [third.id])).rows[0];
  const original = await identity();
  const { source, move } = await mixedSeasons({ answer: withTmdb(3) });
  const applied = await move({ basis: 'season', expect: third.id });
  assert.deepEqual([(await identity()).season, (await identity()).status], [3, 'pending'], 'the record filled the empty season');
  // While this row was season 3, a season-less row could take the shared imdb id (movies_imdb_identity_idx).
  await pool.query("UPDATE movies SET imdb_id='tt9700401' WHERE id=$1", [sibling.id]);
  await pool.query("UPDATE movies SET ratings=ratings || $2::jsonb WHERE id=$1", [third.id, { tmdb: 8, tmdb_count: 10, tmdb_src: 'movie:1' }]);
  await undoMove(source, applied);
  assert.deepEqual(await identity(), { ...original, imdb: null }, 'back to what it was, without the imdb id now held elsewhere or a score of another title');
});

dbTest('catalog audit apply: undoing move_source leaves an identity that was pinned or changed since', async () => {
  for (const [slug, change, expected] of [
    ['pinned', 'tmdb_identity_pinned=true', [SHOW, 'tv', 3, true]],
    ['changed', 'tmdb_season_number=4', [SHOW, 'tv', 4, false]]
  ]) {
    await pool.query('DELETE FROM movies');
    const { row, source, move } = await mixedSeasons({ answer: withTmdb(3) });
    const applied = await move();
    await pool.query('UPDATE movies SET ' + change + ' WHERE id=$1', [applied.after.movieId]);
    await undoMove(source, applied);
    assert.deepEqual(await sourcesOf(row.id), ['auditapply-move-kk3', 'auditapply-move-phan-2'], slug + ': the source still goes back');
    const now = await identityOf(applied.after.movieId);
    assert.deepEqual([...now.slice(0, 3), Boolean(now[3])], expected, slug);
  }
});

dbTest('catalog audit apply: a move logged before the fill was kept can still be undone', async () => {
  const { row, source, move } = await mixedSeasons({ answer: withTmdb(3) });
  const applied = await move();
  delete applied.after.fill;
  await undoMove(source, applied);
  assert.deepEqual(await sourcesOf(row.id), ['auditapply-move-kk3', 'auditapply-move-phan-2']);
  assert.deepEqual(await tuple(applied.after.movieId), [SHOW, 'tv', 3], 'what the row held before is not known: left alone');
});

dbTest('catalog audit apply: the row a NguonC record moves off takes its title, year and episodes from the KKPhim record left on it', async () => {
  const kk = (season) => seasonRecord('kkphim', 'auditapply-lead-kk' + season, season,
    { episodeCurrent: 'Hoàn Tất (' + season + '0/' + season + '0)', tmdbId: 970060, tmdbMediaType: 'tv', tmdbSeasonNumber: season });
  const stray = seasonRecord('nguonc', 'auditapply-lead-phan-4', 4, { episodeCurrent: 'Hoàn tất (23/23)' });
  const { movie: row } = await repo.upsertCanonical(kk(1));
  const { rows: [source] } = await pool.query(
    "INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata) VALUES ($1,'nguonc',$2,$3,10,'{}') RETURNING id",
    [row.id, stray.providerMovieId, stray.providerSlug]);
  await repo.upsertCanonical(stray);
  const lead = async (id) => (await pool.query('SELECT title, year, episode_current, primary_provider FROM movies WHERE id=$1', [id])).rows[0];
  assert.deepEqual(await lead(row.id), { title: 'Auditapply Move (Phần 4)', year: 2024, episode_current: 'Hoàn tất (23/23)', primary_provider: 'nguonc' },
    'the stray NguonC record wrote its season over the row');

  const answer = (record) => [record.provider, { detail: async () => ({ normalized: record }) }];
  const deps = { providers: new Map([answer(stray), answer(kk(1))]), upsert: repo.upsertCanonical };
  const applied = await audit.applyAuditAction({ action: { type: 'move_source', sourceId: Number(source.id) }, detail: { basis: 'season' } }, deps);
  assert.deepEqual([applied.status, applied.after?.refreshed.length], ['applied', 1], JSON.stringify(applied));
  assert.deepEqual(await sourcesOf(row.id), ['auditapply-lead-kk1']);
  assert.deepEqual(await lead(row.id), { title: 'Auditapply Move (Phần 1)', year: 2021, episode_current: 'Hoàn Tất (10/10)', primary_provider: 'kkphim' });
});

dbTest('catalog audit apply: the page a move_source split off is not folded back into the row it left by a later identity match', async () => {
  // A work-basis move: the OVA's record leaves the series' page, which keeps the TMDB id, for a page of its own.
  const series = providerRecord('auditapply-split-series', {
    title: 'Auditapply Split', mediaType: 'tv', tmdbId: 970050, tmdbMediaType: 'tv', tmdbSeasonNumber: 1 });
  const ova = providerRecord('auditapply-split-ova', { provider: 'nguonc', title: 'Auditapply Split Hitori', mediaType: 'tv' });
  const { movie: row } = await repo.upsertCanonical(series);
  const { rows: [source] } = await pool.query(
    "INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata) VALUES ($1,'nguonc',$2,$3,10,'{}') RETURNING id",
    [row.id, ova.providerMovieId, ova.providerSlug]);
  const answer = (normalized) => ({ detail: async () => ({ normalized }) });
  const deps = { providers: new Map([['nguonc', answer(ova)], ['kkphim', answer(series)]]), upsert: repo.upsertCanonical };
  const applied = await audit.applyAuditAction({ action: { type: 'move_source', sourceId: Number(source.id) }, detail: { basis: 'work' } }, deps);
  assert.deepEqual([applied.status, applied.after?.created], ['applied', true], JSON.stringify(applied));
  await store('move_source', { sourceId: Number(source.id) }, applied);

  // The AI match later finds the series' id for the OVA page.
  const matched = await assignTmdbIdentity(applied.after.movieId, { tmdbId: 970050, mediaType: 'tv', numberOfSeasons: 1 }, { evidence: {} });
  assert.deepEqual([matched.action, matched.reason], ['blocked', 'audit-split']);
  assert.deepEqual([await sourcesOf(row.id), await sourcesOf(applied.after.movieId)], [['auditapply-split-series'], ['auditapply-split-ova']]);
});

dbTest('catalog audit apply: move_source refuses a gone source, a last source and a provider that is off', async () => {
  const { row, source, move } = await mixedSeasons();
  assert.match((await move(undefined, { providers: new Map() })).gate, /^error:provider kkphim not enabled/);
  assert.deepEqual(await sourcesOf(row.id), ['auditapply-move-kk3', 'auditapply-move-phan-2'], 'a failed fetch moves nothing');
  await pool.query("UPDATE movie_provider_sources SET availability=false WHERE provider='nguonc' AND movie_id=$1", [row.id]);
  assert.equal((await move()).gate, 'last-source');
  await pool.query('DELETE FROM movie_provider_sources WHERE id=$1', [source.id]);
  assert.equal((await move()).gate, 'source-gone');
  assert.equal((await audit.applyAuditAction({ action: { type: 'report', movieId: row.id } })).gate, 'not-applicable');
});
