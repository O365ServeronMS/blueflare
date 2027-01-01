import assert from 'node:assert/strict';
import { openDb } from '../testkit/db.js';
import { providerRecord } from '../testkit/records.js';

// runCatalogAudit in apply mode, end to end on a real database: detectors, a scripted model, the gate,
// the writes under the lock, the action log, and the leftovers scripts/catalog-audit-apply.mjs applies.
// Gate: TEST_DATABASE_URL (testkit/db.js): a database of its own, emptied before each dbTest.
const { dbTest, pool } = await openDb('catalog-audit-run');
const { upsertCanonical } = await import('../src/repository.js');
const { CHECK_SYSTEM_PROMPT } = await import('../src/catalogAuditCheck.js');
const { applyRecordedGroup, runCatalogAudit } = await import('../src/catalogAudit.js');
const { undoAuditAction } = await import('../src/catalogAuditApply.js');

const SHOW = 203857;
const record = (provider, season, tmdb = null) => {
  const title = 'Nhà Ngoại Giao (Phần ' + season + ')';
  const originalTitle = 'The Diplomat (Season ' + season + ')';
  const year = 2022 + season;
  return providerRecord('nha-ngoai-giao-phan-' + season, {
    provider, title, originalTitle, mediaType: 'tv', year, ...(tmdb ? { tmdbId: SHOW, tmdbMediaType: 'tv', tmdbSeasonNumber: tmdb } : {}),
    metadata: { title, original_title: originalTitle, year, type: 'series', ...(tmdb ? { tmdb_id: SHOW, tmdb_type: 'tv', tmdb_season: tmdb } : {}) }
  });
};

/** The bug the audit was built for: the season-4 row holds TMDB season 3 and KKPhim's season-3 record. */
async function diplomat() {
  const s3 = (await upsertCanonical(record('nguonc', 3))).movie;
  const s4 = (await upsertCanonical(record('nguonc', 4))).movie;
  const kk3 = record('kkphim', 3, 3);
  await pool.query("UPDATE movies SET tmdb_id=$2, tmdb_media_type='tv', tmdb_season_number=3, tmdb_id_source='provider' WHERE id=$1", [s4.id, SHOW]);
  const { rows: [source] } = await pool.query(
    'INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, metadata) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [s4.id, 'kkphim', kk3.providerMovieId, kk3.providerSlug, kk3.priority, kk3.metadata]);
  return { s3, s4, kk3: Number(source.id) };
}

const picture = async () => (await pool.query(
  'SELECT m.canonical_slug AS slug, m.tmdb_season_number AS season, m.catalog_state AS state, ' +
  "(SELECT array_agg(s.provider || ':' || s.provider_slug ORDER BY s.provider) FROM movie_provider_sources s WHERE s.movie_id=m.id) AS sources " +
  'FROM movies m ORDER BY 1')).rows.map((r) => [r.slug, r.season, r.state, r.sources]);
const logged = async () => (await pool.query('SELECT id, action, status, gate, model, slugs FROM catalog_audit_actions ORDER BY id')).rows;

const tmdb = {
  get: async (path) => {
    assert.equal(path.split('?')[0], '/tv/' + SHOW);
    return { id: SHOW, name: 'The Diplomat', seasons: [1, 2, 3, 4].map((n) => ({ season_number: n, air_date: 2022 + n + '-04-20', episode_count: 8 })) };
  }
};

/** Run dependencies: a model that answers `actions` for its first group and `check` to the second look, providers that answer their record. */
const agree = (c) => ({ answer: c.ask === 'season' ? 4 : 'other-part' });
function harness(actions, { check = agree, kkphim = async () => ({ normalized: record('kkphim', 3, 3) }), config = {} } = {}) {
  const calls = { changed: [], locked: 0, inLock: false };
  const deps = {
    tmdb, upsert: upsertCanonical, log: () => {}, warn: () => {},
    config: { catalogAuditMode: 'apply', catalogAuditBatch: 8, catalogAuditBatchTokens: 16000, catalogAuditMaxActions: 500, tmdbEnabled: false, ...config },
    lock: { run: async (task) => { calls.locked += 1; calls.inLock = true; try { return await task(); } finally { calls.inLock = false; } } },
    onChanged: async (slugs) => { calls.changed.push([...slugs].sort()); },
    providers: new Map([
      ['nguonc', { detail: async (slug) => ({ normalized: record('nguonc', Number(slug.at(-1))) }) }],
      ['kkphim', { detail: kkphim }]
    ]),
    ai: {
      available: () => true, ready: async () => {},
      json: async (role, messages, options) => {
        const sent = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('\n') + 1));
        if (messages[0].content === CHECK_SYSTEM_PROMPT) {
          assert.equal(calls.inLock, false, 'the model is never asked under the catalog lock');
          return { value: options.accept({ cases: sent.map((c) => ({ cid: c.cid, facts: 'f', ...check(c) })) }), model: 'scripted' };
        }
        const [group] = sent;
        return { value: options.accept({ groups: [{ key: group.key, actions }] }), model: 'scripted' };
      }
    }
  };
  return { deps, calls };
}
const fixes = ({ s4, kk3 }) => [{ type: 'set_season', movieId: s4.id, season: 4, reason: 'titles say 4' }, { type: 'move_source', sourceId: kk3, reason: 'season 3' }];

const BROKEN = [
  ['nha-ngoai-giao-phan-3', null, 'ready', ['nguonc:nha-ngoai-giao-phan-3']],
  ['nha-ngoai-giao-phan-4', 3, 'ready', ['kkphim:nha-ngoai-giao-phan-3', 'nguonc:nha-ngoai-giao-phan-4']]
];
const FIXED = [
  ['nha-ngoai-giao-phan-3', 3, 'ready', ['kkphim:nha-ngoai-giao-phan-3', 'nguonc:nha-ngoai-giao-phan-3']],
  ['nha-ngoai-giao-phan-4', 4, 'ready', ['nguonc:nha-ngoai-giao-phan-4']]
];

dbTest('an apply run fixes the mixed seasons under the lock, logs each write and invalidates both pages', async () => {
  const show = await diplomat();
  assert.deepEqual(await picture(), BROKEN);
  const { deps, calls } = harness(fixes(show));
  const { status, summary } = await runCatalogAudit(deps);
  assert.deepEqual([status, summary.statuses], ['done', { applied: 2 }], JSON.stringify(await logged()));
  assert.deepEqual(await picture(), FIXED);
  assert.equal(calls.locked, 1, 'one group, one turn of the catalog lock');
  assert.deepEqual(calls.changed, [['nha-ngoai-giao-phan-3', 'nha-ngoai-giao-phan-4']]);
  assert.deepEqual((await logged()).map((a) => [a.action, a.status, a.model]), [['set_season', 'applied', 'scripted'], ['move_source', 'applied', 'scripted']]);
  const { rows: [run] } = await pool.query('SELECT status, groups, finished_at FROM catalog_audit_runs');
  assert.deepEqual([run.status, run.groups, run.finished_at !== null], ['done', 1, true]);
});

// The moved record fills TMDB season 3 on the row it lands on. Unless undoing the move takes that back too, season 3
// is held twice when set_season is undone (movies_tmdb_tv_season_identity_idx).
dbTest('undoing a run newest action first gives the rows back their seasons and sources', async () => {
  await runCatalogAudit(harness(fixes(await diplomat())).deps);
  for (const { id } of (await logged()).reverse()) assert.equal((await undoAuditAction(id)).action, 'undone');
  assert.deepEqual(await picture(), BROKEN);
});

dbTest('the run cap leaves the rest as dry-run; applyRecordedGroup applies exactly that rest, once', async () => {
  const show = await diplomat();
  const { deps } = harness(fixes(show), { config: { catalogAuditMaxActions: 1 } });
  await runCatalogAudit(deps);
  assert.deepEqual((await logged()).map((a) => [a.action, a.status, a.gate]), [['set_season', 'applied', null], ['move_source', 'dry-run', 'over-cap']]);

  const { rows: [{ group_key: key }] } = await pool.query('SELECT DISTINCT group_key FROM catalog_audit_actions');
  const rest = await applyRecordedGroup(key, deps);
  assert.deepEqual(rest.results.map((r) => [r.action, r.status]), [['move_source', 'applied']], JSON.stringify(rest));
  assert.deepEqual(rest.slugs.sort(), ['nha-ngoai-giao-phan-3', 'nha-ngoai-giao-phan-4']);
  assert.deepEqual(await picture(), FIXED);
  assert.deepEqual(await applyRecordedGroup(key, deps), { results: [], slugs: [] }, 'nothing is left to apply');
});

dbTest('a write that fails stops its group: a later action is not tried on a state that never happened', async () => {
  const show = await diplomat();
  // The season-3 alias may leave the season-4 page only once the season-3 source has left it.
  await pool.query('INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ($1,$2)', ['the-diplomat-phan-3', show.s4.id]);
  const actions = [...fixes(show), { type: 'fix_alias', slug: 'the-diplomat-phan-3', toMovieId: show.s3.id }];
  let asked = 0;
  const { deps, calls } = harness(actions, { kkphim: async () => {
    if (asked++) throw new Error('KKPhim returned HTTP 503'); // the second look read it, the write no longer can
    return { normalized: record('kkphim', 3, 3) };
  } });
  await runCatalogAudit(deps);
  const rows = await logged();
  assert.deepEqual(rows.map((a) => [a.action, a.status]), [['set_season', 'applied'], ['move_source', 'failed'], ['fix_alias', 'blocked']]);
  assert.match(rows[1].gate, /HTTP 503/);
  assert.equal(rows[2].gate, 'earlier-action-failed');
  assert.deepEqual(await picture(), [BROKEN[0], ['nha-ngoai-giao-phan-4', 4, 'ready', BROKEN[1][3]]]);
  const { rows: [alias] } = await pool.query("SELECT movie_id FROM movie_slug_aliases WHERE slug='the-diplomat-phan-3'");
  assert.equal(alias.movie_id, show.s4.id);
  assert.deepEqual(calls.changed, [['nha-ngoai-giao-phan-4']], 'only the page that changed');
});

dbTest('the second look decides: a refused or unanswered write leaves the pages as they were, its answers logged', async () => {
  const show = await diplomat();
  for (const [check, gate] of [[(c) => (c.ask === 'season' ? { answer: null } : agree(c)), 'check:season-none'], [() => ({ cid: 'other' }), 'check-unanswered']]) {
    const { deps, calls } = harness(fixes(show), { check });
    const { summary } = await runCatalogAudit(deps);
    assert.deepEqual([await picture(), calls.changed, summary.statuses], [BROKEN, [], { blocked: 2 }]);
    const { rows } = await pool.query('SELECT gate, after FROM catalog_audit_actions ORDER BY id DESC LIMIT 2');
    assert.deepEqual(rows.reverse().map((a) => a.gate), [gate, 'earlier-action-failed']);
    assert.equal(rows[0].after.check?.length, gate === 'check-unanswered' ? undefined : 1);
  }
});

dbTest('a page that changed while the model was asked is not written on the old answer', async () => {
  const show = await diplomat();
  const { deps } = harness(fixes(show), { check: (c) => agree(c) });
  const ask = deps.ai.json;
  deps.ai.json = async (role, messages, options) => {
    if (messages[0].content === CHECK_SYSTEM_PROMPT) await pool.query("UPDATE movie_provider_sources SET metadata=metadata || '{\"year\":2027}' WHERE provider='nguonc'");
    return ask(role, messages, options);
  };
  await runCatalogAudit(deps);
  assert.deepEqual((await logged()).map((a) => [a.action, a.status, a.gate]), [['set_season', 'blocked', 'check-stale'], ['move_source', 'blocked', 'earlier-action-failed']]);
  assert.deepEqual(await picture(), BROKEN);
});

dbTest('a season fixed in a run whose move then failed: the next run still makes the move, until someone undoes it', async () => {
  const show = await diplomat();
  let down = false;
  const provider = async () => { if (down) throw new Error('KKPhim returned HTTP 503'); return { normalized: record('kkphim', 3, 3) }; };
  const first = harness(fixes(show), { kkphim: provider, check: (c) => { down = true; return agree(c); } });
  await runCatalogAudit(first.deps);
  assert.deepEqual((await logged()).map((a) => [a.action, a.status]), [['set_season', 'applied'], ['move_source', 'failed']]);
  down = false;
  const again = harness([{ type: 'move_source', sourceId: show.kk3, reason: 'r' }], { kkphim: provider });
  await runCatalogAudit(again.deps);
  const moved = (await logged()).at(-1);
  assert.deepEqual([moved.action, moved.status], ['move_source', 'applied'], moved.gate);
  assert.equal((await undoAuditAction(moved.id)).action, 'undone');
  await runCatalogAudit(again.deps);
  assert.deepEqual([(await logged()).at(-1).status, (await logged()).at(-1).gate], ['blocked', 'pinned']);
});

dbTest('a move left unanswered is asked again on the pinned page, and once refused no more', async () => {
  const show = await diplomat();
  await runCatalogAudit(harness(fixes(show), { check: (c) => (c.ask === 'season' ? { answer: 4 } : { cid: 'other' }) }).deps);
  for (const gate of ['check:same', 'pinned']) {
    await runCatalogAudit(harness([{ type: 'move_source', sourceId: show.kk3, reason: 'r' }], { check: () => ({ answer: 'same' }) }).deps);
    assert.equal((await logged()).at(-1).gate, gate);
  }
});

dbTest('a move to the page of another season is refused when the model says the record is another work', async () => {
  const show = await diplomat();
  const { deps } = harness(fixes(show), { check: (c) => (c.ask === 'season' ? { answer: 4 } : { answer: 'other-work' }) });
  await runCatalogAudit(deps);
  assert.deepEqual((await logged()).map((a) => [a.status, a.gate]), [['applied', null], ['blocked', 'check:other-work']]);
});

dbTest('a recorded group is gated on the rows as they are after the model answered, and waits when it did not', async () => {
  const show = await diplomat();
  const capped = harness(fixes(show), { config: { catalogAuditMaxActions: 0 } });
  await runCatalogAudit(capped.deps);
  const { rows: [{ group_key: key }] } = await pool.query('SELECT group_key FROM catalog_audit_actions LIMIT 1');
  const statuses = async () => (await logged()).map((a) => a.status);
  assert.deepEqual(await statuses(), ['dry-run', 'dry-run']);

  const offline = harness([], { check: () => ({ cid: 'other' }) });
  assert.deepEqual((await applyRecordedGroup(key, offline.deps)).results.map((r) => [r.status, r.gate]), [['dry-run', 'check-unanswered'], ['dry-run', 'earlier-action-failed']]);
  const pinning = harness([]);
  const ask = pinning.deps.ai.json;
  pinning.deps.ai.json = async (...args) => { await pool.query('UPDATE movies SET tmdb_identity_pinned=true WHERE id=$1', [show.s4.id]); return ask(...args); };
  const late = (await applyRecordedGroup(key, pinning.deps)).results;
  assert.deepEqual(late.map((r) => [r.status, r.gate]), [['blocked', 'pinned'], ['blocked', 'earlier-action-failed']]);
  assert.deepEqual(await picture(), BROKEN);
});

dbTest('a run left running by a killed worker is closed as interrupted when the next one starts', async () => {
  await pool.query("INSERT INTO catalog_audit_runs (mode) VALUES ('apply')");
  await runCatalogAudit(harness([]).deps);
  const { rows } = await pool.query('SELECT status, error FROM catalog_audit_runs ORDER BY id');
  assert.deepEqual(rows, [{ status: 'failed', error: 'interrupted' }, { status: 'done', error: null }]);
});
