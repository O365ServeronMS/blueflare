import assert from 'node:assert/strict';
import test from 'node:test';

// The database tests run only against a throwaway database (TEST_DATABASE_URL, name must contain "test").
const TEST_DB = process.env.TEST_DATABASE_URL || '';
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
const dbTest = TEST_DB && /test/i.test(new URL(TEST_DB).pathname) ? test : test.skip;
test.after(async () => { if (TEST_DB) await (await import('../src/db.js')).pool.end(); });

const { applySplitStep, loadSplitState, ownContent, plannedPlaces, resolveSplitPlan, undoSplitEntry } = await import('../tools/split-mixed-rows.mjs');

const stateRow = (slug, keys, extra = {}) => ({ id: slug, slug, ready: true, sources: keys.map((key) => ({ key, available: true })), ...extra });

test('resolveSplitPlan: a rename frees the old slug for the film it names, a later entry may join a page made earlier', () => {
  const plan = [
    { row: 'field', rename: 'risk', keep: ['kkphim:risk'], out: [{ sources: ['kkphim:field'], slug: 'field' }] },
    { row: 'mixed', keep: ['kkphim:mixed'], out: [{ sources: ['kkphim:field-2'], into: 'field', pin: true }] },
    { row: 'old', rename: 'new', keep: ['kkphim:new'], out: [] }
  ];
  const state = {
    rows: [stateRow('field', ['kkphim:risk', 'kkphim:field']), stateRow('mixed', ['kkphim:mixed', 'kkphim:field-2']), stateRow('old', ['kkphim:new'])],
    aliases: [{ slug: 'risk', row: 'field' }]
  };
  const { steps, errors } = resolveSplitPlan(plan, state);
  assert.deepEqual(errors, []);
  assert.deepEqual(steps.map((s) => [s.row, s.slug, s.aliasOld, s.pin]), [['field', 'risk', false, false], ['mixed', 'mixed', false, false], ['old', 'new', true, false]]);
  assert.deepEqual(steps[1].groups, [{ sources: ['kkphim:field-2'], slug: 'field', into: 'field', pin: true, aliases: [] }]);
});

test('resolveSplitPlan: refuses a plan the database does not match', () => {
  const state = {
    rows: [stateRow('a', ['kkphim:a', 'kkphim:b']), stateRow('taken', ['kkphim:t']), stateRow('hidden', ['kkphim:h'], { ready: false }),
      { ...stateRow('dead', []), sources: [{ key: 'kkphim:dead', available: false }, { key: 'kkphim:x', available: true }] }],
    aliases: []
  };
  const reason = (entry) => resolveSplitPlan([entry], state).errors[0]?.reason;
  assert.match(reason({ row: 'gone', keep: ['kkphim:a'], out: [] }), /missing or not ready/);
  assert.match(reason({ row: 'hidden', keep: ['kkphim:h'], out: [] }), /missing or not ready/);
  assert.match(reason({ row: 'a', keep: ['kkphim:a'], out: [] }), /not in the plan: kkphim:b/);
  assert.match(reason({ row: 'a', keep: ['kkphim:a', 'kkphim:b'], out: [{ sources: ['kkphim:c'], slug: 'c' }] }), /not on the row: kkphim:c/);
  assert.match(reason({ row: 'a', keep: ['kkphim:a', 'kkphim:b'], out: [{ sources: ['kkphim:b'], slug: 'b' }] }), /listed twice/);
  assert.match(reason({ row: 'a', keep: ['kkphim:a'], out: [{ sources: ['kkphim:b'], slug: 'taken' }] }), /slug taken: taken/);
  assert.match(reason({ row: 'a', keep: ['kkphim:a'], out: [{ sources: ['kkphim:b'], slug: 'a' }] }), /slug taken: a/);
  assert.match(reason({ row: 'a', keep: ['kkphim:a'], out: [{ sources: ['kkphim:b'], into: 'nowhere' }] }), /page to join is missing/);
  assert.match(reason({ row: 'dead', keep: ['kkphim:dead'], out: [{ sources: ['kkphim:x'], slug: 'x' }] }), /nothing available stays/);
});

test('plannedPlaces: follows a page a later entry renames', () => {
  const { steps, errors } = resolveSplitPlan([
    { row: 'sin-2-2026', keep: ['kkphim:sin-2'], out: [{ sources: ['kkphim:sin'], into: 'sin-2' }] },
    { row: 'sin-2', rename: 'sin', keep: ['kkphim:sin'], out: [] },
    { row: 'sin-2-2026', rename: 'sin-2', keep: ['kkphim:sin-2'], out: [] }
  ], { rows: [stateRow('sin-2-2026', ['kkphim:sin-2', 'kkphim:sin']), stateRow('sin-2', [])], aliases: [] });
  assert.deepEqual(errors, []);
  assert.deepEqual([...plannedPlaces(steps)], [['kkphim:sin-2', 'sin-2'], ['kkphim:sin', 'sin']]);
});

test('ownContent: NguonC wins except for a year one early, KKPhim fills its gaps, an empty list is not an answer', () => {
  const content = Object.fromEntries(ownContent([
    { provider: 'kkphim', title: 'K', year: 2024, overview: 'từ KKPhim', actors: ['A'] },
    { provider: 'nguonc', title: 'N', year: 2023, overview: '', actors: [] }
  ]));
  assert.deepEqual([content.title, content.overview, content.actors, content.genres, content.primary_provider, content.duration, content.year],
    ['N', 'từ KKPhim', '["A"]', '[]', 'nguonc', null, 2024]);
});

// ---- database --------------------------------------------------------------------------------

const PREFIX = 'splitmix-';
const TMDB = 92000001;
const record = (slug, title, originalTitle, year, overrides = {}) => ({
  provider: 'kkphim', providerMovieId: 'kk-' + PREFIX + slug, providerSlug: PREFIX + slug, priority: 20,
  title, originalTitle, normalizedTitle: title.toLowerCase(), normalizedOriginalTitle: originalTitle.toLowerCase(),
  mediaType: 'movie', displayType: 'single', year, tmdbId: null, tmdbMediaType: null, tmdbSeasonNumber: null, imdbId: null,
  overview: 'Nội dung ' + title, thumbSourceUrl: null, posterSourceUrl: null, quality: 'HD', language: null, status: null,
  episodeCurrent: 'Full', episodeTotal: '1', duration: null, actors: ['Diễn viên ' + title], directors: [], genres: [], countries: [],
  ratings: {}, metadata: {}, streams: [], providerUpdatedAt: null, ...overrides
});
const ids = { tmdbId: TMDB, tmdbMediaType: 'movie', imdbId: 'tt92000001' };
const DETAILS = {
  risk: record('risk', 'Cuộc Đào Tẩu', 'Flight Risk', 2025, ids),
  field: record('field', 'Cánh Đồng Hoang', 'The Wild Field', 1979, ids),
  moon: record('moon', 'Hai Nguyệt', 'Moon', 1998, ids)
};
const kk = (slug) => 'kkphim:' + PREFIX + slug;

/** One row holding three films (the state the first import left), and the page the third one already has elsewhere. */
async function withMixedRow(run) {
  const { pool, migrate } = await import('../src/db.js');
  const { upsertCanonical } = await import('../src/repository.js');
  const { rewriteTmdbIdentity } = await import('../src/tmdbIdentity.js');
  await migrate();
  const cleanup = () => pool.query(
    "DELETE FROM movies WHERE canonical_slug LIKE $1 OR canonical_slug LIKE 'undone-%' OR canonical_slug LIKE 'undoing-%'", [PREFIX + '%']);
  await cleanup();
  try {
    const row = (await upsertCanonical(DETAILS.risk)).movie;
    const page = (await upsertCanonical(record('moon-page', 'Hai Nguyệt', 'Moon', 1998, { provider: 'nguonc', providerMovieId: 'nc-moon' }))).movie;
    await pool.query("UPDATE movies SET canonical_slug=$2, title='Cánh Đồng Hoang', year=1979, overview='của phim khác' WHERE id=$1", [row.id, PREFIX + 'field']);
    for (const slug of ['field', 'moon']) {
      await pool.query(
        "INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata) VALUES ($1,'kkphim',$2,$3,20,'{}')",
        [row.id, DETAILS[slug].providerMovieId, DETAILS[slug].providerSlug]);
    }
    const plan = [{
      row: PREFIX + 'field', rename: PREFIX + 'risk', keep: [kk('risk')],
      out: [{ sources: [kk('field')], slug: PREFIX + 'field' }, { sources: [kk('moon')], into: PREFIX + 'moon-page', pin: true }]
    }];
    const recorded = [];
    const deps = {
      pool, upsert: upsertCanonical, record: (entry) => recorded.push(entry), forget: (entry) => recorded.splice(recorded.indexOf(entry), 1),
      detail: async (key) => DETAILS[key.slice(('kkphim:' + PREFIX).length)],
      clearIdentity: (client, movieId) => rewriteTmdbIdentity(client, movieId, null, { reason: 'split-mixed-rows' })
    };
    const picture = async () => (await pool.query(
      'SELECT m.canonical_slug AS slug, m.title, m.year, m.overview, m.tmdb_id::text AS tmdb, m.imdb_id AS imdb, m.catalog_state AS state, ' +
      'm.tmdb_identity_pinned AS pin, (SELECT array_agg(s.provider_slug ORDER BY s.provider_slug) FROM movie_provider_sources s WHERE s.movie_id=m.id) AS sources ' +
      "FROM movies m WHERE m.canonical_slug LIKE $1 ORDER BY m.canonical_slug", [PREFIX + '%'])).rows;
    const steps = async (entries) => {
      const { steps: resolved, errors } = resolveSplitPlan(entries, await loadSplitState(pool, entries));
      assert.deepEqual(errors, []);
      return resolved;
    };
    await run({ pool, row, page, plan, deps, recorded, picture, steps });
  } finally { await cleanup(); }
}

dbTest('apply: each film ends on its own page with its own content, undo puts the row back', async () => {
  await withMixedRow(async ({ row, page, plan, deps, recorded, picture, steps, pool }) => {
    const before = await picture();
    const [step] = await steps(plan);
    const result = await applySplitStep(step, deps);
    assert.equal(result.status, 'applied', result.reason);
    assert.deepEqual(result.slugs.sort(), ['field', 'moon', 'moon-page', 'risk'].map((slug) => PREFIX + slug), 'every slug a page answers to');
    const after = Object.fromEntries((await picture()).map((r) => [r.slug.slice(PREFIX.length), r]));
    assert.deepEqual(Object.keys(after), ['field', 'moon-page', 'risk']);
    assert.deepEqual([after.risk.title, after.risk.year, after.risk.overview, after.risk.tmdb, after.risk.imdb, after.risk.sources],
      ['Cuộc Đào Tẩu', 2025, 'Nội dung Cuộc Đào Tẩu', String(TMDB), 'tt92000001', [PREFIX + 'risk']]);
    assert.deepEqual([after.field.title, after.field.year, after.field.overview, after.field.tmdb, after.field.imdb, after.field.state],
      ['Cánh Đồng Hoang', 1979, 'Nội dung Cánh Đồng Hoang', null, null, 'ready']);
    assert.deepEqual([after['moon-page'].tmdb, after['moon-page'].imdb, after['moon-page'].pin], [null, null, true]);
    assert.deepEqual(after['moon-page'].sources, [PREFIX + 'moon', PREFIX + 'moon-page']);
    const { rows: [kept] } = await pool.query('SELECT id FROM movies WHERE canonical_slug=$1', [PREFIX + 'risk']);
    assert.equal(kept.id, row.id, 'the row keeps its id, so favorites and history stay with it');

    const slugs = await undoSplitEntry(JSON.parse(JSON.stringify(recorded[0])), { pool });
    assert.deepEqual(slugs.sort(), ['field', 'moon', 'moon-page', 'risk'].map((slug) => PREFIX + slug));
    assert.deepEqual(await picture(), before);
    assert.equal((await pool.query('SELECT canonical_slug FROM movies WHERE id=$1', [page.id])).rows[0].canonical_slug, PREFIX + 'moon-page');
    const { rows: made } = await pool.query('SELECT catalog_state FROM movies WHERE id = ANY($1::uuid[])', [recorded[0].created]);
    assert.deepEqual(made, [{ catalog_state: 'unavailable' }]);
  });
});

dbTest('clear: an id that fits no film of the row goes, and a re-ingest does not bring it back', async () => {
  await withMixedRow(async ({ plan, deps, picture, steps }) => {
    const entry = { row: plan[0].row, keep: [kk('field')], clear: true, out: [
      { sources: [kk('risk')], slug: PREFIX + 'risk' }, { sources: [kk('moon')], into: PREFIX + 'moon-page' }] };
    const [step] = await steps([entry]);
    assert.equal((await applySplitStep(step, deps)).status, 'applied');
    const after = Object.fromEntries((await picture()).map((r) => [r.slug.slice(PREFIX.length), r]));
    assert.deepEqual([after.field.title, after.field.tmdb, after.field.imdb, after.field.pin], ['Cánh Đồng Hoang', null, null, true]);
    assert.deepEqual([after.risk.tmdb, after.risk.imdb], [String(TMDB), 'tt92000001'], 'the film the id names gets it');
  });
});

dbTest('a failed re-ingest puts the entry back, a missing detail or a moved source writes nothing', async () => {
  await withMixedRow(async ({ plan, deps, recorded, picture, steps, pool }) => {
    const before = await picture();
    const [step] = await steps(plan);
    const broken = { ...deps, upsert: async (incoming) => { if (incoming.year === 1979) throw new Error('boom'); return deps.upsert(incoming); } };
    const failed = await applySplitStep(step, broken);
    assert.deepEqual([failed.status, /boom/.test(failed.reason)], ['undone', true]);
    assert.deepEqual(await picture(), before);
    assert.deepEqual(recorded, [], 'an entry that was not applied is not left to undo');

    const silent = { ...deps, detail: async (key) => { if (key === kk('moon')) throw new Error('503'); return deps.detail(key); } };
    assert.equal((await applySplitStep(step, silent)).status, 'skipped');
    await pool.query('DELETE FROM movie_provider_sources WHERE provider_slug=$1', [PREFIX + 'moon']);
    await assert.rejects(applySplitStep(step, deps), /sources changed/);
    assert.deepEqual((await picture()).map((r) => r.slug), before.map((r) => r.slug));
  });
});
