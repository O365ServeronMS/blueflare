import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

// The list order snapshot (src/listSnapshot.js) against real Postgres and Valkey: every snapshot
// read returns exactly what the SQL returns for the same database state, the Lua swap's
// compare-and-set, the fallbacks, plus the latency rewrites of 2026-12-14 that need a real planner
// (jit off, findMovie plan guard and slug precedence, one-query listPersonMovies).
// Gated on TEST_DATABASE_URL + TEST_REDIS_URL; own database, own Valkey logical database (/12),
// so the FLUSHDB of other files never races it.
const TEST_DB = process.env.TEST_DATABASE_URL || '';
const TEST_REDIS = process.env.TEST_REDIS_URL || '';
const enabled = Boolean(TEST_DB && TEST_REDIS && /test/i.test(new URL(TEST_DB).pathname));
const dbTest = enabled ? test : test.skip;
const VALKEY_DB = 12;

let database;
let db;
let repo;
let views;
let snap;
let cache;
let direct;
let SEED;
let identity;

function valkeyUrl() {
  const url = new URL(TEST_REDIS);
  url.pathname = '/' + VALKEY_DB;
  return url.toString();
}

const shape = (result) => ({
  ids: result.rows.map((row) => row.id),
  page: result.page,
  limit: result.limit,
  totalItems: result.totalItems,
  totalPages: result.totalPages
});

/** Run `fn` on the SQL path, then on the snapshot path; returns both results and the SQL texts the snapshot run issued. */
async function bothWays(fn) {
  snap.setListSnapshotEnabled(false);
  let sql;
  try {
    sql = await fn();
  } finally {
    snap.setListSnapshotEnabled(true);
  }
  await snap.refreshSearchIndex();
  const texts = [];
  const original = db.pool.query;
  db.pool.query = function recorded(text, ...rest) {
    texts.push(typeof text === 'string' ? text : text.text);
    return original.call(this, text, ...rest);
  };
  let fromSnapshot;
  try {
    fromSnapshot = await fn();
  } finally {
    db.pool.query = original;
  }
  return { sql, fromSnapshot, texts };
}

async function rebuild() {
  const result = await snap.buildListSnapshots();
  assert.equal(result.outcome, 1, 'snapshot swapped');
  snap.resetSearchIndex();
  await snap.refreshSearchIndex();
  return result;
}

async function insertMovie(slug, fields = {}) {
  const row = {
    title: slug, media_type: 'tv', display_type: 'series', tmdb_id: null, tmdb_season_number: null,
    catalog_state: 'ready', hours: 0, original: slug, ...fields
  };
  const result = await db.pool.query(
    'INSERT INTO movies (canonical_slug, title, normalized_title, original_title, normalized_original_title, media_type, display_type, ' +
    'tmdb_id, tmdb_media_type, tmdb_season_number, catalog_state, catalog_sort_at) ' +
    "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, timestamptz '2026-06-01T00:00:00Z' + make_interval(hours => $12)) RETURNING id",
    [slug, row.title, identity.normalizeTitle(row.title), row.original, row.original === null ? null : identity.normalizeTitle(row.original),
      row.media_type, row.display_type, row.tmdb_id, row.tmdb_id ? row.media_type : null, row.tmdb_season_number, row.catalog_state, row.hours]
  );
  return result.rows[0].id;
}

async function insertSource(movieId, provider, providerSlug, metadata = {}) {
  await db.pool.query(
    'INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, availability, metadata, streams) ' +
    "VALUES ($1,$2,$3,$4,10,true,$5::jsonb,'[]'::jsonb)",
    [movieId, provider, 'snap-' + providerSlug + '-' + provider, providerSlug, JSON.stringify(metadata)]
  );
}

before(async () => {
  if (!enabled) return;
  const stack = await import('../testkit/stack.js');
  const seed = await import('../testkit/seed.js');
  SEED = seed.SEED;
  database = await stack.createTestDatabase(TEST_DB, 'list-snapshot');
  process.env.DATABASE_URL = database.url;
  process.env.REDIS_URL = valkeyUrl();
  process.env.PUBLIC_BASE_URL = 'http://snapshot.test.invalid';
  db = await import('../src/db.js');
  repo = await import('../src/repository.js');
  views = await import('../src/viewmodels.js');
  snap = await import('../src/listSnapshot.js');
  cache = await import('../src/cache.js');
  identity = await import('../src/identity.js');
  direct = await stack.redisClient(valkeyUrl());
  await direct.flushDb();
  await seed.seedCatalog(db.pool, { imageBaseUrl: 'https://localhost:9/img' });

  // Slug precedence rows (findMovie): a shared provider slug resolved by season, a canonical slug
  // that is also another row's provider slug, two provider-only candidates, a hidden row.
  const seasonOne = await insertMovie('snapprio-s1', { tmdb_id: 97990001, tmdb_season_number: 1, hours: -1 });
  const seasonTwo = await insertMovie('snapprio-s2', { tmdb_id: 97990001, tmdb_season_number: 2, hours: -5000 });
  await insertSource(seasonOne, 'nguonc', 'snapprio-shared');
  await insertSource(seasonTwo, 'kkphim', 'snapprio-shared', { tmdb_season: '2' });
  await insertMovie('snapprio-canon', { hours: -6000 });
  await insertSource(await insertMovie('snapprio-newer', { hours: -2 }), 'nguonc', 'snapprio-canon');
  await insertSource(await insertMovie('snapprio-old', { hours: -7000 }), 'nguonc', 'snapprio-both');
  await insertSource(await insertMovie('snapprio-new', { hours: -3 }), 'kkphim', 'snapprio-both');
  await insertSource(await insertMovie('snapprio-hidden', { catalog_state: 'unavailable' }), 'nguonc', 'snapprio-hidden-src');
  // Search: a ready row whose original title is NULL.
  await insertMovie('snapsearch-null-orig', { title: 'Tìm Kiếm Không Tên Gốc', original: null, media_type: 'movie', display_type: 'single', hours: -4 });
  await rebuild();
});

after(async () => {
  if (!enabled) return;
  await cache?.closeCache().catch(() => {});
  await db?.pool.end().catch(() => {});
  if (direct?.isOpen) await direct.quit().catch(() => {});
  await database?.drop().catch(() => {});
});

// ---- 3.1 / 3.2 ----------------------------------------------------------------------------------

dbTest('pool sessions run with jit=off', async () => {
  assert.equal((await db.pool.query('SHOW jit')).rows[0].jit, 'off');
});

dbTest('findMovie and the id-only lookup never seq-scan movies or movie_provider_sources', async () => {
  const client = await db.pool.connect();
  try {
    await client.query('SET enable_seqscan = off');
    for (const [label, sql] of [['findMovie', repo.FIND_MOVIE_SQL], ['id-only', repo.FIND_MOVIE_ID_SQL]]) {
      for (const slug of ['seed-le-two-sources', 'seed-le-two-sources-kk', 'missing']) {
        const plan = (await client.query('EXPLAIN ' + sql, [slug])).rows.map((row) => row['QUERY PLAN']).join('\n');
        assert.doesNotMatch(plan, /Seq Scan on movies\b/, label + ' ' + slug + '\n' + plan);
        assert.doesNotMatch(plan, /Seq Scan on movie_provider_sources\b/, label + ' ' + slug + '\n' + plan);
      }
    }
  } finally {
    await client.query('RESET enable_seqscan').catch(() => {});
    client.release();
  }
});

dbTest('findMovie precedence: season match, then canonical slug, then newest; id-only agrees on every slug', async () => {
  const slugOf = async (slug) => (await repo.findMovie(slug))?.movie.canonical_slug ?? null;
  assert.equal(await slugOf('snapprio-shared'), 'snapprio-s2', 'the source whose tmdb_season matches its row wins over a newer row');
  assert.equal(await slugOf('snapprio-canon'), 'snapprio-canon', 'a canonical match wins over a newer provider-slug match');
  assert.equal(await slugOf('snapprio-both'), 'snapprio-new', 'two provider-slug candidates: the newest');
  assert.equal(await slugOf('snapprio-hidden-src'), null, 'a hidden row never answers');
  assert.equal(await slugOf('snapprio-hidden'), null);
  for (const slug of ['snapprio-shared', 'snapprio-canon', 'snapprio-both', 'snapprio-hidden-src', 'seed-le-two-sources',
    'seed-le-two-sources-kk', SEED.alias.slug, 'seed-le-hidden', 'missing', '%', "o'brien"]) {
    const found = await repo.findMovie(slug);
    assert.equal(await repo.findMovieIdBySlug(slug), found ? found.movie.id : null, slug);
  }
});

// ---- 3.3 list snapshot ----------------------------------------------------------------------------

dbTest('list snapshot = SQL: every type (and unknown/undefined/constructor) x pages x limit 16/24', async () => {
  for (const type of [...SEED.listTypes, 'nope', undefined, 'constructor']) {
    for (const limit of [16, 24]) {
      snap.setListSnapshotEnabled(false);
      const { totalPages } = await repo.listCanonical({ type, page: 1, limit });
      snap.setListSnapshotEnabled(true);
      const pages = [...new Set([1, 2, Math.ceil(totalPages / 2), totalPages, totalPages + 1, 10000])];
      for (const page of pages) {
        const { sql, fromSnapshot, texts } = await bothWays(() => repo.listCanonical({ type, page, limit }));
        assert.deepEqual(shape(fromSnapshot), shape(sql), String(type) + ' p' + page + ' l' + limit);
        assert.ok(!texts.some((text) => /count\(\*\)/.test(text)), 'served by the snapshot, not SQL: ' + String(type));
      }
    }
  }
  assert.ok(await snap.readSnapshotPage('list:phim-le', 1, 24), 'the snapshot answers');
});

dbTest('list snapshot: buildList and buildHome payloads byte-identical to SQL', async () => {
  for (const type of [...SEED.listTypes, 'nope']) {
    for (const page of [1, 2, 9999]) {
      const { sql, fromSnapshot } = await bothWays(() => views.buildList(type, page));
      assert.equal(JSON.stringify(fromSnapshot), JSON.stringify(sql), type + ' p' + page);
    }
  }
  const home = await bothWays(() => views.buildHome());
  assert.equal(JSON.stringify(home.fromSnapshot), JSON.stringify(home.sql));
});

dbTest('rating snapshot = listByRating SQL: pages, past the end, payloads; unsupported type still throws', async () => {
  const { RATING_SORT_TYPES } = await import('../src/ratingSort.js');
  for (const type of RATING_SORT_TYPES) {
    for (const limit of [16, 24]) {
      snap.setListSnapshotEnabled(false);
      const { totalPages } = await repo.listByRating({ type, page: 1, limit });
      snap.setListSnapshotEnabled(true);
      for (const page of [...new Set([1, 2, totalPages, totalPages + 1, 500])]) {
        const { sql, fromSnapshot, texts } = await bothWays(() => repo.listByRating({ type, page, limit }));
        assert.deepEqual(shape(fromSnapshot), shape(sql), type + ' p' + page + ' l' + limit);
        assert.deepEqual(fromSnapshot.rows.map((row) => [row.rating_source, row.rating_value]), sql.rows.map((row) => [row.rating_source, row.rating_value]));
        assert.ok(!texts.some((text) => /picked/.test(text)), 'served by the snapshot');
      }
    }
    for (const page of [1, 2, 999]) {
      const { sql, fromSnapshot } = await bothWays(() => views.buildList(type, page, 'rating'));
      assert.equal(JSON.stringify(fromSnapshot), JSON.stringify(sql), type + ' rating p' + page);
    }
  }
  await assert.rejects(repo.listByRating({ type: 'phim-moi-cap-nhat', page: 1 }), /unsupported type/);
  await assert.rejects(repo.listByRating({ type: 'constructor', page: 1 }), /unsupported type/);
});

dbTest('rating snapshot: a type with no scored row is an empty list; its key is deleted, not left behind', async () => {
  const before = await direct.lLen(snap.snapshotKey('rating:tv-shows'));
  await db.pool.query("UPDATE movies SET ratings = '{}'::jsonb WHERE display_type = 'tvshows' AND ratings <> '{}'::jsonb RETURNING id");
  try {
    await rebuild();
    assert.equal(await direct.exists(snap.snapshotKey('rating:tv-shows')), 0);
    assert.equal(JSON.parse(await direct.get(snap.SNAPSHOT_META_KEY)).counts['rating:tv-shows'], 0);
    for (const page of [1, 3]) {
      const { sql, fromSnapshot } = await bothWays(() => repo.listByRating({ type: 'tv-shows', page, limit: 24 }));
      assert.deepEqual(shape(fromSnapshot), shape(sql));
      assert.deepEqual(shape(fromSnapshot), { ids: [], page: 1, limit: 24, totalItems: 0, totalPages: 1 });
    }
  } finally {
    // Restore the seed's scores for the files' later tests.
    const seed = await import('../testkit/seed.js');
    for (const row of seed.SEED_MOVIES.filter((movie) => movie.display_type === 'tvshows')) {
      await db.pool.query('UPDATE movies SET ratings = $2::jsonb WHERE canonical_slug = $1', [row.slug, JSON.stringify(row.ratings)]);
    }
    await rebuild();
  }
  assert.equal(await direct.lLen(snap.snapshotKey('rating:tv-shows')), before);
});

// ---- 3.4 search -------------------------------------------------------------------------------------

dbTest('search in RAM = LIKE SQL: empty, 1-2 chars, accents, several words, no match, digits, symbols, NULL original title', async () => {
  assert.ok(snap.searchIndexState(), 'the index loaded from the snapshot');
  const keywords = ['', 'a', 'o', 'ng', 'Hành', 'vương quốc', 'Bóng Đêm', 'ĐÊM', 'zzzqqqxx', '2', '20', '%_!', 'không tên gốc', 'kiem khong', 'seed'];
  for (const keyword of keywords) {
    for (const page of [1, 2, 99]) {
      const { sql, fromSnapshot, texts } = await bothWays(() => repo.listCanonical({ keyword, page, limit: 24 }));
      assert.deepEqual(shape(fromSnapshot), shape(sql), JSON.stringify(keyword) + ' p' + page);
      if (keyword) assert.ok(!texts.some((text) => /LIKE/.test(text)), 'served from RAM: ' + keyword);
    }
    const payload = await bothWays(() => views.buildSearch(keyword, 1));
    assert.equal(JSON.stringify(payload.fromSnapshot), JSON.stringify(payload.sql), JSON.stringify(keyword));
  }
  const nullOriginal = await repo.listCanonical({ keyword: 'tim kiem khong ten', page: 1, limit: 24 });
  assert.deepEqual(nullOriginal.rows.map((row) => row.canonical_slug), ['snapsearch-null-orig']);
  // A keyword with a type filter is not what the index holds: SQL.
  const typed = await bothWays(() => repo.listCanonical({ keyword: 'a', type: 'phim-le', page: 1, limit: 24 }));
  assert.deepEqual(shape(typed.fromSnapshot), shape(typed.sql));
  assert.ok(typed.texts.some((text) => /LIKE/.test(text)));
});

// ---- Lua swap ---------------------------------------------------------------------------------------

async function realState() {
  const names = ['list:phim-le', 'list:phim-bo', 'rating:phim-le', 'search:ids'];
  const state = { meta: await direct.get(snap.SNAPSHOT_META_KEY) };
  for (const name of names) {
    const key = snap.snapshotKey(name);
    state[name] = name.startsWith('search:') ? await direct.get(key) : await direct.lRange(key, 0, -1);
  }
  return state;
}

async function tempList(name, values, ttl = 600) {
  const tmp = 'catalog:snapshot:tmp:test:' + name;
  await direct.del(tmp);
  if (values.length) await direct.rPush(tmp, values);
  if (ttl) await direct.expire(tmp, ttl);
  return { name, kind: 'L', tmp, real: snap.snapshotKey(name), n: values.length };
}

dbTest('Lua swap: an older gen never replaces a newer snapshot; its temp keys are dropped', async () => {
  const { gen } = await rebuild();
  const before = await realState();
  const pair = await tempList('list:phim-le', ['x1', 'x2']);
  const meta = JSON.stringify({ gen: gen - 1, builtAt: Date.now(), counts: { 'list:phim-le': 2 }, searchHash: 'x' });
  assert.equal(await snap.swapSnapshot(direct, [pair], gen - 1, meta), 0);
  assert.equal(await snap.swapSnapshot(direct, [await tempList('list:phim-le', ['x1'])], gen, meta), 0, 'equal gen loses too');
  assert.deepEqual(await realState(), before);
  assert.equal(await direct.exists(pair.tmp), 0);
});

dbTest('Lua swap: one missing temp key leaves every real key and the meta untouched', async () => {
  const { gen } = await rebuild();
  const before = await realState();
  const present = await tempList('list:phim-le', ['y1', 'y2']);
  const missing = { name: 'list:phim-bo', kind: 'L', tmp: 'catalog:snapshot:tmp:test:gone', real: snap.snapshotKey('list:phim-bo'), n: 3 };
  const text = { name: 'search:ids', kind: 'S', tmp: 'catalog:snapshot:tmp:test:search', real: snap.snapshotKey('search:ids'), n: 5 };
  await direct.set(text.tmp, 'a\nbcd', { EX: 600 });
  const meta = JSON.stringify({ gen: gen + 1, builtAt: Date.now(), counts: {}, searchHash: 'y' });
  assert.equal(await snap.swapSnapshot(direct, [present, text, missing], gen + 1, meta), -1);
  assert.deepEqual(await realState(), before);
  assert.equal(await direct.exists([present.tmp, text.tmp]), 0, 'temp keys removed');
  // A string temp key of the wrong byte length is refused the same way.
  await direct.set(text.tmp, 'abc', { EX: 600 });
  assert.equal(await snap.swapSnapshot(direct, [text], gen + 1, meta), -1);
  assert.deepEqual(await realState(), before);
});

dbTest('Lua swap: real keys lose the temp TTL, an empty list deletes its real key, a broken meta counts as gen 0', async () => {
  const { gen } = await rebuild();
  const filled = await tempList('list:phim-le', ['z1', 'z2', 'z3']);
  const emptied = { name: 'rating:phim-le', kind: 'L', tmp: 'catalog:snapshot:tmp:test:empty', real: snap.snapshotKey('rating:phim-le'), n: 0 };
  assert.ok(await direct.exists(emptied.real));
  const meta = JSON.stringify({ gen: gen + 10, builtAt: Date.now(), counts: { 'list:phim-le': 3, 'rating:phim-le': 0 }, searchHash: 'z' });
  assert.equal(await snap.swapSnapshot(direct, [filled, emptied], gen + 10, meta), 1);
  assert.deepEqual(await direct.lRange(filled.real, 0, -1), ['z1', 'z2', 'z3']);
  assert.equal(await direct.ttl(filled.real), -1, 'no TTL carried over from the temp key');
  assert.equal(await direct.exists(emptied.real), 0);
  assert.equal(await direct.get(snap.SNAPSHOT_META_KEY), meta);

  await direct.set(snap.SNAPSHOT_META_KEY, 'not json');
  assert.equal(await snap.swapSnapshot(direct, [await tempList('list:phim-le', ['w1'])], 5, meta), 1, 'unparseable meta: gen 0');
  await direct.set(snap.SNAPSHOT_META_KEY, JSON.stringify({ gen: 'abc' }));
  assert.equal(await snap.swapSnapshot(direct, [await tempList('list:phim-le', ['w2'])], 6, meta), 1);
  await direct.del(snap.SNAPSHOT_META_KEY);
  // The real build (gen = now in µs) replaces all of the above.
  await rebuild();
  assert.equal(await direct.lLen(snap.snapshotKey('rating:phim-le')) > 0, true);
});

// ---- fallbacks --------------------------------------------------------------------------------------

dbTest('fallback to SQL: no meta, stale meta (one warning per gen), list key gone; counts 0 is an empty page', async (t) => {
  const sqlOf = async (options) => {
    snap.setListSnapshotEnabled(false);
    try { return shape(await repo.listCanonical(options)); } finally { snap.setListSnapshotEnabled(true); }
  };
  const expected = await sqlOf({ type: 'phim-le', page: 2, limit: 24 });
  await rebuild();
  const meta = JSON.parse(await direct.get(snap.SNAPSHOT_META_KEY));

  await direct.del(snap.SNAPSHOT_META_KEY);
  assert.equal(await snap.readSnapshotPage('list:phim-le', 2, 24), null);
  assert.deepEqual(shape(await repo.listCanonical({ type: 'phim-le', page: 2, limit: 24 })), expected);

  const warn = t.mock.method(console, 'warn', () => {});
  const staleMeta = { ...meta, gen: meta.gen + 1, builtAt: Date.now() - snap.SNAPSHOT_MAX_AGE_MS - 60000 };
  await direct.set(snap.SNAPSHOT_META_KEY, JSON.stringify(staleMeta));
  assert.deepEqual(shape(await repo.listCanonical({ type: 'phim-le', page: 2, limit: 24 })), expected);
  assert.deepEqual(shape(await repo.listCanonical({ type: 'phim-le', page: 2, limit: 24 })), expected);
  assert.equal(warn.mock.calls.filter((call) => /list snapshot stale gen=/.test(call.arguments[0])).length, 1);

  await direct.set(snap.SNAPSHOT_META_KEY, JSON.stringify(meta));
  await direct.del(snap.snapshotKey('list:phim-le'));
  assert.equal(await snap.readSnapshotPage('list:phim-le', 2, 24), null, 'LLEN 0 while counts says otherwise');
  assert.deepEqual(shape(await repo.listCanonical({ type: 'phim-le', page: 2, limit: 24 })), expected);

  await direct.set(snap.SNAPSHOT_META_KEY, JSON.stringify({ ...meta, counts: { ...meta.counts, 'list:phim-le': 0 } }));
  assert.deepEqual(shape(await repo.listCanonical({ type: 'phim-le', page: 3, limit: 24 })),
    { ids: [], page: 1, limit: 24, totalItems: 0, totalPages: 1 });
  await rebuild();
});

dbTest('a row hidden after the build drops off its snapshot page until the next build', async () => {
  await rebuild();
  const first = await repo.listCanonical({ type: 'phim-le', page: 1, limit: 24 });
  const victim = first.rows[3];
  await db.pool.query("UPDATE movies SET catalog_state='unavailable' WHERE id=$1", [victim.id]);
  try {
    const after = await repo.listCanonical({ type: 'phim-le', page: 1, limit: 24 });
    assert.equal(after.rows.length, 23);
    assert.ok(!after.rows.some((row) => row.id === victim.id));
    assert.equal(after.totalItems, first.totalItems, 'counts are the snapshot\'s until the next build');
    await rebuild();
    const rebuilt = await repo.listCanonical({ type: 'phim-le', page: 1, limit: 24 });
    assert.equal(rebuilt.rows.length, 24);
    assert.equal(rebuilt.totalItems, first.totalItems - 1);
  } finally {
    await db.pool.query("UPDATE movies SET catalog_state='ready' WHERE id=$1", [victim.id]);
    await rebuild();
  }
});

dbTest('requestSnapshotBuild: the process scheduler builds, swaps and resolves true', async () => {
  await direct.del(snap.SNAPSHOT_META_KEY);
  assert.equal(await snap.requestSnapshotBuild({ minGapMs: 0 }), true);
  const meta = JSON.parse(await direct.get(snap.SNAPSHOT_META_KEY));
  assert.equal(meta.counts['list:phim-moi-cap-nhat'], await direct.lLen(snap.snapshotKey('list:phim-moi-cap-nhat')));
  assert.equal((await direct.keys('catalog:snapshot:tmp:*')).filter((key) => !key.includes(':test:')).length, 0, 'no temp keys left');
});

// ---- 3.5 person ---------------------------------------------------------------------------------------

/** listPersonMovies as it was before 2026-12-14 (count query + page query), the reference. */
async function legacyPersonMovies(personId, { role = 'all', page: requested = 1, limit = 24 } = {}) {
  const values = [personId];
  let roleFilter = '';
  if (role !== 'all') {
    values.push(role);
    roleFilter = ' AND c.role=$2';
  }
  const image = (a) => 'COALESCE(' + a + '.tmdb_thumb_asset_id, ' + a + '.thumb_asset_id, ' + a + '.poster_asset_id) IS NOT NULL';
  const playable = (a) => 'EXISTS (SELECT 1 FROM movie_provider_sources source WHERE source.movie_id=' + a + '.id AND source.availability=true ' +
    "AND jsonb_typeof(source.streams)='array' AND jsonb_array_length(source.streams)>0)";
  const hits = 'WITH joined AS (' +
    '  SELECT c.media_type AS credit_media_type, c.tmdb_id AS credit_tmdb_id, m.* FROM movie_credits c ' +
    '  JOIN movies m ON m.tmdb_id=c.tmdb_id AND m.tmdb_media_type=c.media_type ' +
    '  WHERE c.person_id=$1' + roleFilter + " AND m.catalog_state='ready' AND m.canonical_slug<>'' AND " + image('m') + ' AND ' + playable('m') +
    '  UNION ALL ' +
    '  SELECT c.media_type, c.tmdb_id, m.* FROM movie_credits c ' +
    "  JOIN movies m ON m.tmdb_match_status='verified' AND m.tmdb_id IS NULL AND m.tmdb_match_id=c.tmdb_id AND m.tmdb_match_media_type=c.media_type " +
    '  WHERE c.person_id=$1' + roleFilter + " AND m.catalog_state='ready' AND m.canonical_slug<>'' AND " + image('m') + ' AND ' + playable('m') +
    '), hits AS (SELECT DISTINCT ON (credit_media_type, credit_tmdb_id) * FROM joined ' +
    'ORDER BY credit_media_type, credit_tmdb_id, tmdb_season_number DESC NULLS LAST, catalog_sort_at DESC NULLS LAST) ';
  const totalItems = (await db.pool.query(hits + 'SELECT count(*)::integer AS count FROM hits', values)).rows[0].count;
  const totalPages = Math.max(1, Math.ceil(totalItems / limit));
  const page = Math.min(requested, totalPages);
  const rows = (await db.pool.query(hits + 'SELECT * FROM hits ORDER BY catalog_sort_at DESC NULLS LAST, year DESC NULLS LAST, canonical_slug ASC ' +
    'LIMIT $' + (values.length + 1) + ' OFFSET $' + (values.length + 2), [...values, limit, (page - 1) * limit])).rows;
  return { rows, page, limit, totalItems, totalPages };
}

dbTest('listPersonMovies in one query returns exactly the old two-query result, past-the-end pages included', async () => {
  let compared = 0;
  for (const person of SEED.people) {
    const found = await repo.findPersonBySlug(person.slug);
    if (!found) continue;
    for (const role of ['all', 'cast', 'director']) {
      for (const limit of [5, 24]) {
        for (const page of [1, 2, 3, 99]) {
          const expected = await legacyPersonMovies(found.id, { role, page, limit });
          const actual = await repo.listPersonMovies(found.id, { role, page, limit });
          assert.deepEqual(actual, expected, person.slug + ' ' + role + ' p' + page + ' l' + limit);
          compared += expected.rows.length;
        }
      }
    }
  }
  assert.ok(compared > 20, 'the seed has credited rows to compare');
});
