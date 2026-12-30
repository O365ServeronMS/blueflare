import assert from 'node:assert/strict';
import test from 'node:test';
import { analyseCatalog, detectRow, groupForModel, needsModel } from '../src/catalogAuditExtract.js';
import { createState, deterministicActions, gateProposal } from '../src/catalogAuditGate.js';
import { auditMaxTokens, createLock, groupHash, lastSlot, nextSlot, packGroups, parseAuditAnswer, runCatalogAudit, runCatalogAuditLoop, runDue } from '../src/catalogAudit.js';
import { AiError } from '../src/ai/index.js';
import { normalizeTitle } from '../src/identity.js';

// ---- fixtures ------------------------------------------------------------------------------

let nextSource = 1;
const source = (provider, { title, original = null, slug, season = null, tmdbId = null, year = 2026, episodes = 8, available = true }) => ({
  id: nextSource++, provider, provider_slug: slug, availability: available, episodes,
  metadata: { title, original_title: original, year, tmdb_id: tmdbId, tmdb_type: tmdbId ? 'tv' : null, tmdb_season: season, type: 'series' }
});
const row = (over) => ({
  media_type: 'tv', display_type: 'series', year: 2026, tmdb_id: null, tmdb_media_type: null, tmdb_season_number: null,
  tmdb_id_source: null, imdb_id: null, catalog_state: 'ready', aliases: [], favorites: 0, history: 0, sources: [], ...over,
  normalized_title: normalizeTitle(over.title || '')
});

const DIPLOMAT = 203857;
const facts = new Map([[DIPLOMAT, { id: DIPLOMAT, name: 'The Diplomat', original: 'The Diplomat', seasons: [
  { n: 1, year: 2023, episodes: 8 }, { n: 2, year: 2024, episodes: 6 }, { n: 3, year: 2025, episodes: 8 }, { n: 4, year: 2026, episodes: 8 }] }]]);

/** The bug that started this: the season-4 row holds TMDB season 3 and a KKPhim record of season 3. */
function diplomat() {
  const s3 = row({
    id: 'a3', canonical_slug: 'nha-ngoai-giao-phan-3', title: 'Nhà Ngoại Giao (Phần 3)', original_title: 'The Diplomat (Season 3)', year: 2025,
    sources: [source('nguonc', { title: 'Nhà Ngoại Giao (Phần 3)', original: 'The Diplomat (Season 3)', slug: 'nha-ngoai-giao-phan-3', year: 2025 })]
  });
  const kk3 = source('kkphim', { title: 'Nhà Ngoại Giao (Phần 3)', original: 'The Diplomat (Season 3)', slug: 'nha-ngoai-giao-phan-3', season: 3, tmdbId: DIPLOMAT, year: 2025 });
  const s4 = row({
    id: 'a4', canonical_slug: 'nha-ngoai-giao-phan-4', title: 'Nhà Ngoại Giao (Phần 4)', original_title: 'The Diplomat (Season 4)',
    tmdb_id: DIPLOMAT, tmdb_media_type: 'tv', tmdb_season_number: 3, tmdb_id_source: 'provider',
    sources: [kk3, source('nguonc', { title: 'Nhà Ngoại Giao (Phần 4)', original: 'The Diplomat (Season 4)', slug: 'nha-ngoai-giao-phan-4' })]
  });
  return { s3, s4, kk3 };
}

// ---- detectors and groups ------------------------------------------------------------------

test('detectors flag the mixed-season row and its season contradiction', () => {
  const { s4, s3 } = diplomat();
  assert.deepEqual(detectRow(s4).sort(), ['multi-season', 'season-marker', 'slug-season']);
  assert.deepEqual(detectRow(s3), []);
  assert.ok(detectRow(row({ id: 'o', canonical_slug: 'o', title: 'O', sources: [source('nguonc', { title: 'O', slug: 'o', available: false })] })).includes('orphan'));
});

test('with the provider pass applying, a NguonC id mismatch and a pending season review are flagged', () => {
  const on = { providerIds: true };
  const held = row({ id: 'n1', canonical_slug: 'x', title: 'X', tmdb_id: 5, tmdb_media_type: 'tv', tmdb_season_number: 1,
    sources: [source('nguonc', { title: 'X', slug: 'x', tmdbId: 9, season: 1 })] });
  assert.ok(detectRow(held, on).includes('tmdb-mismatch'));
  const gone = { ...held, sources: [source('nguonc', { title: 'X', slug: 'x', tmdbId: 9, season: 1, available: false })] };
  assert.ok(!detectRow(gone, on).includes('tmdb-mismatch'), 'an unavailable record does not count');
  assert.ok(!detectRow({ ...held, provider_review_outcome: 'ai-confirmed' }, on).includes('tmdb-mismatch'), 'settled by the AI match');
  const queued = row({ id: 'n2', canonical_slug: 'y', title: 'Y', provider_review: 'season-disagree', sources: [source('nguonc', { title: 'Y', slug: 'y' })] });
  assert.deepEqual(detectRow(queued, on), ['provider-season']);
  assert.deepEqual(detectRow({ ...queued, provider_review: 'providers-disagree' }, on), []);
  // Before apply: NguonC claims are unreviewed, only KKPhim's count, no provider-season.
  assert.ok(!detectRow(held).includes('tmdb-mismatch'));
  assert.deepEqual(detectRow(queued), []);
  const kk = { ...held, sources: [source('kkphim', { title: 'X', slug: 'x', tmdbId: 9, season: 1 })] };
  assert.ok(detectRow(kk).includes('tmdb-mismatch'));
});

test('analyseCatalog groups the seasons of one series and needs the model for a mixed row', () => {
  const { s3, s4 } = diplomat();
  const { groups, counts, family, holderOf } = analyseCatalog([s3, s4]);
  assert.equal(counts['multi-season'], 1);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].rows.map((r) => r.id).sort(), ['a3', 'a4']);
  assert.equal(needsModel(groups[0]), true);
  assert.deepEqual(family(s4).map((r) => r.id), ['a3']);
  assert.equal(holderOf(DIPLOMAT, 'tv', 3), 'a4');
  assert.equal(holderOf(DIPLOMAT, 'tv', 4), null);
  const shaped = groupForModel(groups[0], facts);
  assert.equal(shaped.tmdb[0].seasons.length, 4);
  assert.equal(shaped.rows.find((r) => r.id === 'a4').sources.find((s) => s.provider === 'kkphim').season, 3);
});

test('analyseCatalog: a hidden row\'s tuple is visible to holderOf but joins no group', () => {
  const { s3, s4 } = diplomat();
  const hiddenTuples = [{ id: 'h4', tmdb_id: String(DIPLOMAT), tmdb_media_type: 'tv', tmdb_season_number: 4 }];
  const { groups, counts, family, holderOf } = analyseCatalog([s3, s4], { hiddenTuples });
  assert.equal(holderOf(DIPLOMAT, 'tv', 4), 'h4');
  assert.equal(holderOf(DIPLOMAT, 'tv', 3), 'a4');
  assert.equal(counts.rows, 2);
  assert.deepEqual(groups[0].rows.map((r) => r.id).sort(), ['a3', 'a4']);
  assert.deepEqual(family(s4).map((r) => r.id), ['a3']);
});

// ---- gate ----------------------------------------------------------------------------------

test('gate: fix the season, then move the other-season record out (the Diplomat sequence)', () => {
  const { s3, s4, kk3 } = diplomat();
  const { family, holderOf } = analyseCatalog([s3, s4]);
  const state = createState([s3, s4], { facts, holderOf, family });
  const verdicts = gateProposal(state, [
    { type: 'set_season', movieId: 'a4', season: 4 },
    { type: 'move_source', sourceId: kk3.id }
  ]);
  assert.deepEqual(verdicts.map((v) => [v.action.type, v.ok, v.gate ?? null]), [['set_season', true, null], ['move_source', true, null]]);
  assert.equal(verdicts[1].detail.expect, 'a3');
});

test('gate: set_season to a tuple a hidden row holds is refused season-held (not a 23505 at apply)', () => {
  const { s3, s4, kk3 } = diplomat();
  const hiddenTuples = [{ id: 'h4', tmdb_id: DIPLOMAT, tmdb_media_type: 'tv', tmdb_season_number: 4 }];
  const { family, holderOf } = analyseCatalog([s3, s4], { hiddenTuples });
  const verdicts = gateProposal(createState([s3, s4], { facts, holderOf, family }), [
    { type: 'set_season', movieId: 'a4', season: 4 },
    { type: 'move_source', sourceId: kk3.id }
  ]);
  assert.deepEqual(verdicts.map((v) => [v.ok, v.gate ?? null]), [[false, 'season-held'], [false, 'earlier-action-failed']]);
});

test('gate: set_season needs TMDB facts and refuses a season the row does not name', () => {
  const { s3, s4, kk3 } = diplomat();
  const { family, holderOf } = analyseCatalog([s3, s4]);
  const noFacts = gateProposal(createState([s3, s4], { holderOf, family }), [{ type: 'set_season', movieId: 'a4', season: 4 }, { type: 'move_source', sourceId: kk3.id }]);
  assert.equal(noFacts[0].ok, false);
  const wrong = gateProposal(createState([s3, s4], { facts, holderOf, family }), [{ type: 'set_season', movieId: 'a4', season: 2 }]);
  assert.equal(wrong[0].ok, false);
});

test('gate: a record that agrees with its row never moves, and a row keeps its last source', () => {
  const { s3, s4 } = diplomat();
  const { family, holderOf } = analyseCatalog([s3, s4]);
  const state = createState([s3, s4], { facts, holderOf, family });
  // Once a4 stands for season 4, its Phần 4 record agrees with it and stays.
  const kk3 = s4.sources[0];
  assert.deepEqual(gateProposal(state, [{ type: 'set_season', movieId: 'a4', season: 4 }, { type: 'move_source', sourceId: kk3.id }]).map((v) => v.ok), [true, true]);
  state.byId.get('a4').sources.push(source('kkphim', { title: 'Nhà Ngoại Giao (Phần 4)', slug: 'nha-ngoai-giao-phan-4', season: 4, tmdbId: DIPLOMAT }));
  const [stays] = gateProposal(state, [{ type: 'move_source', sourceId: s4.sources[1].id }]);
  assert.equal(stays.ok, false);
  assert.notEqual(stays.gate, 'last-source');
  // A proposal that contradicts itself (moving out the record its new season rests on) is refused whole.
  const contradicts = gateProposal(createState([s3, s4], { facts, holderOf, family }),
    [{ type: 'move_source', sourceId: s4.sources[1].id }, { type: 'set_season', movieId: 'a4', season: 4 }, { type: 'rename_slug', movieId: 'a4' }]);
  assert.deepEqual(contradicts.map((v) => v.gate ?? 'ok'), ['ok', contradicts[1].gate, 'earlier-action-failed']);
  assert.equal(contradicts[1].ok, false);
  const [last] = gateProposal(state, [{ type: 'move_source', sourceId: s3.sources[0].id }]);
  assert.equal(last.ok, false);
});

test('gate: report and none are recorded, never applied', () => {
  const { s3, s4 } = diplomat();
  const state = createState([s3, s4], { facts });
  assert.deepEqual(gateProposal(state, [{ type: 'report', movieId: 'a4', note: 'x' }]).map((v) => v.gate), ['report-only']);
});

/** The gate's answer to one action on `rows`: 'ok' or the refusal code. */
const verdictOf = (rows, action, options) => { const [v] = gateProposal(createState(rows, options), [action]); return v.ok ? 'ok' : v.gate; };

test('gate: merge_rows takes two rows of one work, exactly one with a TMDB id, whichever is named keep', () => {
  const twin = (over) => row({ media_type: 'movie', display_type: 'single', title: 'Hai Phượng', original_title: 'Furie', year: 2019, ...over });
  const held = { id: 'k', canonical_slug: 'hai-phuong', tmdb_id: 586592, tmdb_media_type: 'movie' };
  const rows = (keep = {}, drop = {}) => [twin({ ...held, ...keep }), twin({ id: 'n', canonical_slug: 'hai-phuong-2019', ...drop })];
  const merge = { type: 'merge_rows', keepId: 'k', dropId: 'n' };
  assert.equal(verdictOf(rows(), merge), 'ok');
  const [swapped] = gateProposal(createState(rows()), [{ ...merge, keepId: 'n', dropId: 'k' }]);
  assert.deepEqual([swapped.detail.withId, swapped.detail.without], ['k', 'n'], 'the id decides, not the model');
  for (const [keep, drop, code] of [
    [{}, { tmdb_id: 586592, tmdb_media_type: 'movie' }, 'needs-one-tmdb-id'], [{ tmdb_id: null }, {}, 'needs-one-tmdb-id'],
    [{}, { media_type: 'tv' }, 'type-differs'], [{}, { year: 2021 }, 'year-differs'], [{}, { year: 2020 }, 'ok'], [{}, { year: null }, 'ok'],
    [{}, { title: 'Hai Phượng (Phần 2)' }, 'season-differs'], [{ imdb_id: 'tt1' }, { imdb_id: 'tt2' }, 'imdb-differs'], [{ imdb_id: 'tt1' }, {}, 'ok'],
    [{}, { title: 'Cô Ba Sài Gòn', original_title: 'The Tailor' }, 'title-differs']
  ]) assert.equal(verdictOf(rows(keep, drop), merge), code, JSON.stringify([keep, drop]));
  assert.equal(verdictOf(rows(), { ...merge, dropId: 'k' }), 'unknown-row');
  assert.equal(verdictOf(rows(), { ...merge, dropId: 'elsewhere' }), 'unknown-row');
  // The merged row is gone for the next action of the proposal.
  assert.deepEqual(gateProposal(createState(rows()), [merge, { type: 'hide_row', movieId: 'n' }]).map((v) => v.gate ?? 'ok'), ['ok', 'unknown-row']);
});

test('gate: hide_row only when no source is available', () => {
  const film = (available) => [row({ id: 'h', canonical_slug: 'lac-loi', title: 'Lạc Lối', sources: [source('nguonc', { title: 'Lạc Lối', slug: 'lac-loi', available })] })];
  assert.equal(verdictOf(film(false), { type: 'hide_row', movieId: 'h' }), 'ok');
  assert.equal(verdictOf(film(true), { type: 'hide_row', movieId: 'h' }), 'has-available-source');
  assert.equal(verdictOf(film(false), { type: 'hide_row', movieId: 'x' }), 'unknown-row');
});

test('gate: clear_tmdb drops only an inferred id that every KKPhim record contradicts', () => {
  const show = (tmdbId, over = {}, available = true) => [row({
    id: 'c', canonical_slug: 'x', title: 'X', tmdb_id: 5, tmdb_media_type: 'tv', tmdb_season_number: 1, tmdb_id_source: 'inferred',
    sources: [source('kkphim', { title: 'X', slug: 'x', tmdbId, season: 1, available }), source('nguonc', { title: 'X', slug: 'x', tmdbId: 9 })], ...over
  })];
  const clear = { type: 'clear_tmdb', movieId: 'c' };
  assert.equal(verdictOf(show(9), clear), 'ok');
  assert.equal(verdictOf(show(5), clear), 'a-source-agrees');
  assert.equal(verdictOf(show(null), clear), 'no-kkphim-tuple', 'a NguonC id alone is not evidence');
  assert.equal(verdictOf(show(9, {}, false), clear), 'no-kkphim-tuple', 'nor is an unavailable record');
  assert.equal(verdictOf(show(9, { tmdb_id_source: 'provider' }), clear), 'not-inferred');
  assert.equal(verdictOf(show(9, { tmdb_id: null }), clear), 'no-tmdb-id');
  assert.equal(verdictOf(show(9), { ...clear, movieId: 'x' }), 'unknown-row');
  // The cleared tuple is free for the next action: a second clear finds nothing to drop.
  assert.deepEqual(gateProposal(createState(show(9)), [clear, clear]).map((v) => v.gate ?? 'ok'), ['ok', 'no-tmdb-id']);
});

test('gate: rename_slug needs a slug that names another season, evidence for the row, and one sibling at most', () => {
  const season = (id, slugSeason, titleSeason, over = {}) => row({
    id, canonical_slug: 'tham-tu-phan-' + slugSeason, title: 'Thám Tử (Phần ' + titleSeason + ')', tmdb_id: 77, tmdb_media_type: 'tv', tmdb_season_number: titleSeason,
    sources: [source('kkphim', { title: 'Thám Tử (Phần ' + titleSeason + ')', slug: 'tham-tu-' + id, season: titleSeason, tmdbId: 77 })], ...over
  });
  const rename = { type: 'rename_slug', movieId: 'r' };
  assert.equal(verdictOf([season('r', 3, 2)], rename), 'ok');
  assert.equal(verdictOf([season('r', 2, 2)], rename), 'slug-agrees');
  assert.equal(verdictOf([season('r', 3, 2)], { ...rename, movieId: 'x' }), 'unknown-row');
  const third = source('kkphim', { title: 'Thám Tử (Phần 3)', slug: 'tham-tu-phan-3', season: 3, tmdbId: 77 });
  assert.equal(verdictOf([season('r', 3, 2, { sources: [third] })], rename), 'season-unclear', 'its own record names the season of the slug');
  assert.equal(verdictOf([season('r', 3, 2, { title: 'Thám Tử', sources: [] })], rename), 'weak-evidence');
  const [verdict] = gateProposal(createState([season('r', 3, 2), season('s', 9, 3)]), [rename]);
  assert.equal(verdict.detail.sibling, 's', 'the old slug goes to the row of the season it names');
  assert.equal(verdictOf([season('r', 3, 2), season('s', 9, 3), season('t', 8, 3)], rename), 'several-siblings');
});

/** Season 2 sits on the slug of season 3, and season 3 has two pages: the rule's rename finds two siblings, the model merges them. */
function doubledSeason() {
  const page = (id, slug, season, tmdbId = 77) => row({
    id, canonical_slug: slug, title: 'Thám Tử (Phần ' + season + ')', year: 2020 + season,
    ...(tmdbId ? { tmdb_id: tmdbId, tmdb_media_type: 'tv', tmdb_season_number: season, tmdb_id_source: 'provider' } : {}),
    sources: [source(tmdbId ? 'kkphim' : 'nguonc', { title: 'Thám Tử (Phần ' + season + ')', slug: slug + '-' + id, season: tmdbId ? season : null, tmdbId, year: 2020 + season })]
  });
  return [page('r', 'tham-tu-phan-3', 2), page('s', 'tham-tu-phan-3-2023', 3), page('t', 'tham-tu-mua-3', 3, null)];
}
const rename = { type: 'rename_slug', movieId: 'r' };
const merge = { type: 'merge_rows', keepId: 's', dropId: 't' };
const gates = (rows, actions, rules, options) => gateProposal(createState(rows, options), actions, rules).map((v) => v.gate ?? 'ok');

test('gate: a refused rule refuses nothing else; a refused model action still refuses the model\'s later ones', () => {
  assert.deepEqual(gates(doubledSeason(), [rename, merge], 1), ['several-siblings', 'ok']);
  assert.deepEqual(gates(doubledSeason(), [rename, { type: 'hide_row', movieId: 'r' }, merge], 2), ['several-siblings', 'has-available-source', 'ok'], 'nor another rule');
  assert.deepEqual(gates(doubledSeason(), [rename, merge], 0), ['several-siblings', 'earlier-action-failed'], 'the same rename from the model');
  assert.deepEqual(gates(doubledSeason(), [rename, { ...merge, keepId: 'r' }, merge], 1), ['several-siblings', 'season-differs', 'earlier-action-failed']);
});

test('gate: a season the model corrects does not wait for the rename a rule could not do yet', () => {
  const seasons = new Map([[77, { id: 77, name: 'X', original: 'X', seasons: [1, 2, 3].map((n) => ({ n, year: 2020 + n, episodes: 8 })) }]]);
  const [held] = doubledSeason();
  // Title and record say 2, the slug 3 and the TMDB season 1: only the last stops the rename, and a week later nothing does.
  const rows = [{ ...held, tmdb_season_number: 1 }];
  assert.deepEqual(gates(rows, [rename, { type: 'set_season', movieId: 'r', season: 2 }], 1, { facts: seasons }), ['season-unclear', 'ok']);
  assert.deepEqual(gates(doubledSeason().slice(0, 1), [rename], 1), ['ok']);
});

test('gate: fix_alias re-points only to the one row of the season the alias names', () => {
  const rows = () => familyGuy().slice(0, 4).map((r) => (r.id === 'fg03' ? { ...r, aliases: [{ slug: 'family-guy-phan-2' }, { slug: 'family-guy-phan-3' }, { slug: 'family-guy-phan-30' }] } : r));
  const fix = (slug, toMovieId) => verdictOf(rows(), { type: 'fix_alias', slug, toMovieId });
  assert.equal(fix('family-guy-phan-2', 'fg02'), 'ok');
  assert.equal(fix('family-guy-phan-2', 'fg04'), 'target-not-that-season');
  assert.equal(fix('family-guy-phan-3', 'fg02'), 'alias-agrees');
  assert.equal(fix('family-guy-phan-30', 'fg02'), 'no-sibling');
  assert.equal(fix('nowhere', 'fg02'), 'unknown-alias');
  const doubled = [...rows(), { ...rows()[1], id: 'fg02b', canonical_slug: 'family-guy-phan-2-b' }];
  assert.equal(verdictOf(doubled, { type: 'fix_alias', slug: 'family-guy-phan-2', toMovieId: 'fg02' }), 'several-siblings');
});

test('gate: an action outside the vocabulary is refused, not run', () => {
  assert.equal(verdictOf([], { type: 'drop_table' }), 'unknown-action');
  assert.equal(verdictOf([], { type: 'none' }), 'none');
});

// ---- deterministic proposals ---------------------------------------------------------------

function familyGuy() {
  const rows = [];
  for (let n = 1; n <= 14; n += 1) {
    rows.push(row({ id: 'fg' + String(n).padStart(2, '0'), canonical_slug: 'family-guy-phan-' + n, title: 'Family Guy (Phần ' + n + ')', year: 1998 + n,
      tmdb_id: 1434, tmdb_media_type: 'tv', tmdb_season_number: n, tmdb_id_source: 'provider',
      sources: [source('kkphim', { title: 'Family Guy (Phần ' + n + ')', slug: 'family-guy-phan-' + n, season: n, tmdbId: 1434, year: 1998 + n })] }));
  }
  // Season 3's row carries an alias of season 12 (left over from an old merge).
  rows[2].aliases = [{ slug: 'family-guy-phan-12' }];
  return rows;
}

test('alias naming another season is re-pointed to that season, found catalog-wide (never dropped)', () => {
  const rows = familyGuy();
  const { groups, family, holderOf } = analyseCatalog(rows);
  const group = groups.find((g) => g.rows.some((r) => r.id === 'fg03'));
  assert.ok(group);
  const actions = deterministicActions(group, family);
  assert.deepEqual(actions.map((a) => [a.type, a.slug, a.toMovieId]), [['fix_alias', 'family-guy-phan-12', 'fg12']]);
  const [verdict] = gateProposal(createState(group.rows, { holderOf, family }), actions);
  assert.equal(verdict.ok, true);
  // An alias with no row of its season is left alone.
  const lonely = familyGuy().slice(0, 3);
  const g2 = analyseCatalog(lonely);
  const g = g2.groups.find((x) => x.rows.some((r) => r.id === 'fg03'));
  assert.deepEqual(deterministicActions(g, g2.family), []);
});

test('orphans are hidden and wrong slugs renamed without the model', () => {
  const orphan = row({ id: 'o1', canonical_slug: 'lac-loi', title: 'Lạc Lối', sources: [source('nguonc', { title: 'Lạc Lối', slug: 'lac-loi', available: false })] });
  const slugged = row({ id: 's2', canonical_slug: 'tham-tu-phan-3', title: 'Thám Tử (Phần 2)', tmdb_id: 77, tmdb_media_type: 'tv', tmdb_season_number: 2,
    sources: [source('kkphim', { title: 'Thám Tử (Phần 2)', slug: 'tham-tu-phan-2', season: 2, tmdbId: 77 })] });
  const { groups, family } = analyseCatalog([orphan, slugged]);
  const types = groups.flatMap((g) => deterministicActions(g, family)).map((a) => a.type).sort();
  assert.deepEqual(types, ['hide_row', 'rename_slug']);
  assert.ok(groups.every((g) => !needsModel(g)));
});

// ---- model answer --------------------------------------------------------------------------

test('parseAuditAnswer keeps valid actions and drops ids outside the group', () => {
  const { s3, s4, kk3 } = diplomat();
  const group = groupForModel(analyseCatalog([s3, s4]).groups[0], facts);
  const out = parseAuditAnswer({ groups: [
    { key: group.key, actions: [
      { type: 'set_season', movieId: 'a4', season: 4, reason: 'title says 4' },
      { type: 'move_source', sourceId: kk3.id, reason: 'season 3 record' },
      { type: 'move_source', sourceId: 99999 },
      { type: 'set_season', movieId: 'nope', season: 4 },
      { type: 'set_season', movieId: 'a4', season: 'four' },
      { type: 'drop_table' },
      { type: 'none' }
    ] },
    { key: 'unknown', actions: [{ type: 'hide_row', movieId: 'a4' }] }
  ] }, [group]);
  assert.deepEqual(out.get(group.key).map((a) => a.type), ['set_season', 'move_source']);
  assert.equal(out.size, 1);
  assert.throws(() => parseAuditAnswer({ nope: 1 }, [group]), (e) => e.permanent === true);
});

test('packGroups respects the group count and the token budget', () => {
  const groups = Array.from({ length: 5 }, (_, i) => ({ key: 'g' + i, pad: 'x'.repeat(300) }));
  assert.deepEqual(packGroups(groups, { maxGroups: 2, maxTokens: 10000 }).map((p) => p.length), [2, 2, 1]);
  assert.deepEqual(packGroups(groups, { maxGroups: 10, maxTokens: 150 }).map((p) => p.length), [1, 1, 1, 1, 1]);
});

// ---- schedule and lock ---------------------------------------------------------------------

test('the weekly slot is Sunday 03:00 Vietnam time (Saturday 20:00 UTC)', () => {
  const sunday3 = Date.UTC(2026, 9, 17, 20); // Sat 2026-10-17 20:00 UTC = Sun 2026-10-18 03:00 ICT
  assert.equal(lastSlot(sunday3), sunday3);
  assert.equal(lastSlot(sunday3 - 1), sunday3 - 7 * 86400000);
  assert.equal(lastSlot(sunday3 + 3 * 86400000), sunday3);
  assert.equal(nextSlot(sunday3 + 1, 0, 3), sunday3 + 7 * 86400000);
  // Wednesday 22:00 ICT = 15:00 UTC.
  assert.equal(new Date(lastSlot(Date.UTC(2026, 9, 20), 3, 22)).toISOString(), '2026-10-14T15:00:00.000Z');
});

test('runDue: once per slot, at most three failed tries', async () => {
  const db = (finished, failed) => ({ query: async (sql, params) => { assert.ok(params[0] instanceof Date); assert.equal(params[1], 'apply'); return { rows: [{ finished, failed }] }; } });
  const settings = { catalogAuditDay: 0, catalogAuditHour: 3, catalogAuditMode: 'apply' };
  assert.equal(await runDue(Date.now(), { db: db(0, 0), settings }), true);
  assert.equal(await runDue(Date.now(), { db: db(1, 0), settings }), false);
  assert.equal(await runDue(Date.now(), { db: db(0, 2), settings }), true);
  assert.equal(await runDue(Date.now(), { db: db(0, 3), settings }), false);
});

test('the catalog lock runs tasks one at a time and survives a failing task', async () => {
  const lock = createLock();
  const order = [];
  const slow = lock.run(async () => { order.push('a:start'); await new Promise((r) => setTimeout(r, 20)); order.push('a:end'); });
  const failing = lock.run(async () => { order.push('b'); throw new Error('boom'); });
  const last = lock.run(async () => { order.push('c'); return 3; });
  await slow;
  await assert.rejects(failing, /boom/);
  assert.equal(await last, 3);
  assert.deepEqual(order, ['a:start', 'a:end', 'b', 'c']);
});

// ---- one run (dry-run, fake db and model) --------------------------------------------------

function fakeDb(rows, memory = new Map(), hidden = []) {
  const actions = [];
  const runs = [];
  const memoryQueries = [];
  return {
    actions, runs, memory, memoryQueries,
    query: async (sql, params) => {
      if (sql.includes('catalog_audit_group_memory')) {
        memoryQueries.push(sql.split(' ')[0]);
        if (sql.startsWith('SELECT')) return { rows: [...memory].filter(([, m]) => m.daysAgo < params[0]).map(([group_hash]) => ({ group_hash })) };
        if (sql.startsWith('INSERT')) { memory.set(params[0], { key: params[1], outcome: params[2], runId: params[3], daysAgo: 0 }); return { rows: [] }; }
        if (sql.startsWith('DELETE')) { for (const [h, m] of memory) if (m.daysAgo > params[0]) memory.delete(h); return { rows: [] }; }
      }
      if (sql.startsWith('UPDATE catalog_audit_runs SET status=\'failed\', finished_at=now(), error=')) return { rows: [] };
      if (sql.startsWith('INSERT INTO catalog_audit_runs')) { runs.push({ mode: params[0] }); return { rows: [{ id: 7 }] }; }
      if (sql.includes("FROM movies WHERE catalog_state <> 'ready'")) return { rows: hidden };
      if (sql.includes('FROM movies m WHERE m.catalog_state=\'ready\'')) return { rows: params[0].startsWith('0000') ? rows : [] };
      if (sql.startsWith('INSERT INTO catalog_audit_actions')) { actions.push({ action: params[3], params: JSON.parse(params[4]), status: params[6], gate: params[7], model: params[12], slugs: params[10] }); return { rows: [] }; }
      if (sql.startsWith('UPDATE catalog_audit_runs SET status=$2')) { Object.assign(runs[0], { status: params[1], summary: JSON.parse(params[3]) }); return { rows: [] }; }
      if (sql.startsWith("UPDATE catalog_audit_runs SET status='failed'")) { Object.assign(runs[0], { status: 'failed', error: params[2] }); return { rows: [] }; }
      throw new Error('unexpected query ' + sql.slice(0, 80));
    }
  };
}

const settings = { catalogAuditMode: 'dry-run', catalogAuditBatch: 8, catalogAuditBatchTokens: 16000, catalogAuditMaxActions: 500, tmdbEnabled: false };
const tmdb = { get: async (path) => { assert.equal(path, '/tv/' + DIPLOMAT); return { id: DIPLOMAT, name: 'The Diplomat', seasons: facts.get(DIPLOMAT).seasons.map((s) => ({ season_number: s.n, air_date: s.year + '-05-01', episode_count: s.episodes })) }; } };

test('a dry-run records the gated model proposal and writes nothing', async () => {
  const { s3, s4, kk3 } = diplomat();
  const db = fakeDb([s3, s4]);
  const ai = {
    available: () => true, ready: async () => {},
    json: async (role, messages, options) => {
      assert.equal(role, 'DEDUPE');
      const sent = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('\n') + 1));
      const answer = { groups: [{ key: sent[0].key, actions: [{ type: 'set_season', movieId: 'a4', season: 4, reason: 'r' }, { type: 'move_source', sourceId: kk3.id, reason: 'r' }] }] };
      return { value: options.accept(answer), model: 'test-model' };
    }
  };
  const result = await runCatalogAudit({ db, ai, tmdb, config: settings, log: () => {} });
  assert.equal(result.status, 'done');
  assert.deepEqual(db.actions.map((a) => [a.action, a.status, a.model]), [['set_season', 'dry-run', 'test-model'], ['move_source', 'dry-run', 'test-model']]);
  assert.equal(db.runs[0].summary.requests, 1);
  assert.ok(db.actions.every((a) => a.slugs.length > 0), 'every action names its slugs');
});

test('a run gates set_season against a tuple a hidden row holds', async () => {
  const { s3, s4, kk3 } = diplomat();
  const db = fakeDb([s3, s4], new Map(), [{ id: 'h4', tmdb_id: DIPLOMAT, tmdb_media_type: 'tv', tmdb_season_number: 4 }]);
  const ai = {
    available: () => true, ready: async () => {},
    json: async (role, messages, options) => {
      const sent = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('\n') + 1));
      const answer = { groups: [{ key: sent[0].key, actions: [{ type: 'set_season', movieId: 'a4', season: 4, reason: 'r' }, { type: 'move_source', sourceId: kk3.id, reason: 'r' }] }] };
      return { value: options.accept(answer), model: 'test-model' };
    }
  };
  await runCatalogAudit({ db, ai, tmdb, config: settings, log: () => {} });
  assert.deepEqual(db.actions.map((a) => [a.action, a.gate]), [['set_season', 'season-held'], ['move_source', 'earlier-action-failed']]);
});

test('a run merges the double page the model found although the rule\'s rename is refused', async () => {
  const db = fakeDb(doubledSeason());
  const ai = {
    available: () => true, ready: async () => {},
    json: async (role, messages, options) => {
      const sent = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('\n') + 1));
      return { value: options.accept({ groups: [{ key: sent[0].key, actions: [{ ...rename, reason: 'r' }, { ...merge, reason: 'r' }] }] }), model: 'm' };
    }
  };
  await runCatalogAudit({ db, ai, tmdb: { get: async () => null }, config: settings, log: () => {} });
  assert.deepEqual(db.actions.map((a) => [a.action, a.status, a.gate ?? null]), [['rename_slug', 'blocked', 'several-siblings'], ['merge_rows', 'dry-run', null]]);
  assert.deepEqual(db.actions.map((a) => Object.keys(a.params)), [['movieId'], ['keepId', 'dropId']], 'the log holds the action, not who proposed it');
});

test('a refused answer is skipped, an unavailable model makes the run partial', async () => {
  const { s3, s4 } = diplomat();
  for (const [error, status] of [[new AiError('bad', { kind: 'content' }), 'done'], [new AiError('down', { kind: 'unavailable' }), 'partial']]) {
    const db = fakeDb([s3, s4]);
    const ai = { available: () => true, ready: async () => {}, json: async () => { throw error; } };
    const result = await runCatalogAudit({ db, ai, tmdb, config: settings, log: () => {}, sleep: async () => {} });
    assert.equal(result.status, status);
    assert.deepEqual(db.actions, []);
  }
});

test('the run waits out an unavailable model, up to 6 hours', async () => {
  const { s3, s4 } = diplomat();
  const HOUR = 60 * 60 * 1000;
  const run = async (outages, { reason = 'http 429', stopOnSleep = false } = {}) => {
    const db = fakeDb([s3, s4]);
    const sleeps = [];
    let calls = 0;
    let stopping = false;
    const ai = {
      available: () => true, ready: async () => {},
      json: async (role, messages, options) => {
        if (calls++ < outages) throw new AiError('down', { kind: 'unavailable', retryAfterMs: HOUR, attempts: [{ provider: '9router', model: 'ChatGPT', reason }] });
        const sent = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('\n') + 1));
        return { value: options.accept({ groups: sent.map((g) => ({ key: g.key, actions: [] })) }), model: 'm' };
      }
    };
    const result = await runCatalogAudit({ db, ai, tmdb, config: settings, log: () => {}, warn: () => {}, isStopping: () => stopping,
      sleep: async (ms) => { sleeps.push(ms); stopping = stopOnSleep; } });
    return { result, sleeps, calls };
  };
  const back = await run(5);
  assert.equal(back.result.status, 'done');
  assert.deepEqual(back.sleeps, Array(5).fill(HOUR));
  assert.deepEqual([back.result.summary.requests, back.result.summary.aiWaitMs], [1, 5 * HOUR]);
  const gone = await run(Infinity);
  assert.deepEqual([gone.result.status, gone.result.summary.stopped, gone.sleeps.length], ['partial', 'ai-unavailable', 6]);
  // A pack that times out three times is given up as failed; the run itself goes on.
  const slow = await run(Infinity, { reason: 'timeout' });
  assert.deepEqual([slow.result.status, slow.result.summary.failedPacks, slow.calls], ['done', 1, 3]);
  // A shutdown during the wait: failed, so the slot runs again after the restart.
  const stopped = await run(Infinity, { stopOnSleep: true });
  assert.deepEqual([stopped.result.status, stopped.result.summary.stopped, stopped.calls], ['failed', 'stopping', 1]);
});

test('a run stopped by shutdown is failed, so the slot runs again', async () => {
  const { s3, s4 } = diplomat();
  const db = fakeDb([s3, s4]);
  let stopping = false;
  const ai = { available: () => true, ready: async () => {}, json: async () => { stopping = true; throw new AiError('aborted', { kind: 'content' }); } };
  const result = await runCatalogAudit({ db, ai, tmdb, config: { ...settings, catalogAuditBatch: 1 }, isStopping: () => stopping, log: () => {} });
  assert.equal(result.status, 'failed');
  assert.equal(db.runs[0].summary.stopped, 'stopping');
});

test('AI packs that fail or are refused do not fail the run; three failed in a row stop it as partial', async () => {
  const series = (n) => {
    const t = 'Phim ' + n;
    const s3 = row({ id: 'p' + n + 'a', canonical_slug: 'phim-' + n + '-phan-3', title: t + ' (Phần 3)', original_title: 'Show ' + n + ' (Season 3)', year: 2025,
      sources: [source('nguonc', { title: t + ' (Phần 3)', original: 'Show ' + n + ' (Season 3)', slug: 'phim-' + n + '-phan-3', year: 2025 })] });
    const kk = source('kkphim', { title: t + ' (Phần 3)', original: 'Show ' + n + ' (Season 3)', slug: 'phim-' + n + '-phan-3', season: 3, tmdbId: 9000 + n, year: 2025 });
    const s4 = row({ id: 'p' + n + 'b', canonical_slug: 'phim-' + n + '-phan-4', title: t + ' (Phần 4)', original_title: 'Show ' + n + ' (Season 4)',
      tmdb_id: 9000 + n, tmdb_media_type: 'tv', tmdb_season_number: 3, tmdb_id_source: 'provider',
      sources: [kk, source('nguonc', { title: t + ' (Phần 4)', original: 'Show ' + n + ' (Season 4)', slug: 'phim-' + n + '-phan-4' })] });
    return [s3, s4];
  };
  const catalog = [1, 2, 3, 4, 5].flatMap(series);
  const answerFor = (options, messages) => {
    const sent = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('\n') + 1));
    return { value: options.accept({ groups: [{ key: sent[0].key, actions: [] }] }), model: 'm' };
  };
  const run = async (script, over = {}) => {
    const db = fakeDb(catalog);
    let n = 0;
    const ai = { available: () => true, ready: async () => {}, json: async (role, messages, options) => { const step = script[Math.min(n++, script.length - 1)]; if (step) throw step; return answerFor(options, messages); } };
    const warnings = [];
    const logs = [];
    const result = await runCatalogAudit({ db, ai, tmdb, config: { ...settings, catalogAuditBatch: 1, ...over }, log: (m) => logs.push(m), warn: (m) => warnings.push(m) });
    return { result, db, warnings, logs };
  };
  const failed = () => new AiError('boom', { kind: 'failed' });
  const refusedErr = () => new AiError('no', { kind: 'content' });
  const one = await run([refusedErr()]);
  assert.equal(one.result.status, 'done');
  assert.ok(one.result.summary.refusedPacks >= 1 && one.result.summary.failedPacks === 0);
  const some = await run([failed(), null]);
  assert.equal(some.result.status, 'done');
  assert.equal(some.result.summary.failedPacks, 1);
  assert.equal(some.warnings.length, 1);
  assert.match(some.logs.at(-1), /failedPacks=1/);
  const flood = await run([failed()]);
  assert.equal(flood.result.status, 'partial');
  assert.equal(flood.result.summary.stopped, 'ai-failed');
  assert.equal(flood.result.summary.failedPacks, 3);
});


// ---- group memory --------------------------------------------------------------------------

test('groupHash ignores order and usage counts, changes with a source', () => {
  const { s3, s4 } = diplomat();
  const shape = (rows) => groupForModel({ key: 'k', detectors: ['b', 'a'], rows, flagged: {} }, facts);
  const base = groupHash(shape([s3, s4]));
  assert.equal(groupHash(shape([s4, s3])), base, 'row order');
  assert.equal(groupHash(shape([{ ...s3, sources: [...s3.sources].reverse() }, { ...s4, sources: [...s4.sources].reverse() }])), base, 'source order');
  const used = (n) => shape([{ ...s3, favorites: n, history: n }, s4]);
  assert.equal(groupHash(used(5)), groupHash(used(7)), 'usage counts');
  assert.notEqual(groupHash(used(5)), groupHash(used(0)), 'whether anyone uses the row');
  assert.notEqual(groupHash(shape([s3, { ...s4, sources: [{ ...s4.sources[0], metadata: { ...s4.sources[0].metadata, tmdb_season: 4 } }, s4.sources[1]] }])), base, 'a changed source');
});

const noneAi = (calls) => ({
  available: () => true, ready: async () => {},
  json: async (role, messages, options) => {
    const sent = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('\n') + 1));
    calls.push(sent.map((g) => g.key));
    return { value: options.accept({ groups: sent.map((g) => ({ key: g.key, actions: [] })) }), model: 'm' };
  }
});
const memorySettings = (over) => ({ ...settings, catalogAuditMemoryMode: 'apply', catalogAuditMemoryDays: 28, ...over });

test('memory: dry-run asks every group, apply skips a remembered one, an expired one is asked again', async () => {
  const { s3, s4 } = diplomat();
  const memory = new Map();
  const first = [];
  const r1 = await runCatalogAudit({ db: fakeDb([s3, s4], memory), ai: noneAi(first), tmdb, config: memorySettings({ catalogAuditMemoryMode: 'dry-run' }), log: () => {} });
  assert.equal(first.length, 1);
  assert.equal(r1.summary.memoryRemembered, 1);
  assert.equal([...memory.values()][0].outcome, 'none');

  const second = [];
  const r2 = await runCatalogAudit({ db: fakeDb([s3, s4], memory), ai: noneAi(second), tmdb, config: memorySettings({ catalogAuditMemoryMode: 'dry-run' }), log: () => {} });
  assert.equal(second.length, 1, 'dry-run still asks');
  assert.equal(r2.summary.memoryWouldSkip, 1);
  assert.equal(r2.summary.memorySkipped, 0);
  assert.equal(r2.summary.memoryWouldSkipApplied, 0);

  const third = [];
  const r3 = await runCatalogAudit({ db: fakeDb([s3, s4], memory), ai: noneAi(third), tmdb, config: memorySettings(), log: () => {} });
  assert.equal(third.length, 0, 'apply does not send a remembered group');
  assert.equal(r3.summary.memorySkipped, 1);
  assert.equal(r3.summary.requests, 0);

  for (const m of memory.values()) m.daysAgo = 29;
  const fourth = [];
  const r4 = await runCatalogAudit({ db: fakeDb([s3, s4], memory), ai: noneAi(fourth), tmdb, config: memorySettings(), log: () => {} });
  assert.equal(fourth.length, 1, 'past DAYS it is asked again');
  assert.equal(r4.summary.memorySkipped, 0);
});

test('memory: mode off never touches the table; rows older than twice DAYS are pruned', async () => {
  const { s3, s4 } = diplomat();
  const db = fakeDb([s3, s4]);
  const calls = [];
  const off = await runCatalogAudit({ db, ai: noneAi(calls), tmdb, config: memorySettings({ catalogAuditMemoryMode: 'off' }), log: () => {} });
  assert.deepEqual(db.memoryQueries, []);
  assert.equal(off.summary.memoryRemembered, 0);
  const undefinedMode = await runCatalogAudit({ db, ai: noneAi(calls), tmdb, config: settings, log: () => {} });
  assert.deepEqual(db.memoryQueries, [], 'a config without the keys is off');
  assert.equal(undefinedMode.summary.memoryMode, 'off');

  const memory = new Map([['old', { key: 'x', outcome: 'none', runId: 1, daysAgo: 57 }], ['recent', { key: 'y', outcome: 'none', runId: 1, daysAgo: 40 }]]);
  await runCatalogAudit({ db: fakeDb([s3, s4], memory), ai: noneAi([]), tmdb, config: memorySettings(), log: () => {} });
  assert.equal(memory.has('old'), false);
  assert.equal(memory.has('recent'), true);
});

test('memory: blocked is remembered, a group with an applied or dry-run action is not', async () => {
  const { s3, s4, kk3 } = diplomat();
  const answerWith = (actions) => ({
    available: () => true, ready: async () => {},
    json: async (role, messages, options) => {
      const sent = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('\n') + 1));
      return { value: options.accept({ groups: [{ key: sent[0].key, actions }] }), model: 'm' };
    }
  });
  // set_season 1 contradicts the row's own title (Phần 4): the gate refuses it
  const bad = new Map();
  await runCatalogAudit({ db: fakeDb([s3, s4], bad), ai: answerWith([{ type: 'set_season', movieId: 'a4', season: 1, reason: 'r' }]), tmdb, config: memorySettings({ catalogAuditMode: 'dry-run' }), log: () => {} });
  assert.deepEqual([...bad.values()].map((m) => m.outcome), ['blocked']);

  const good = new Map();
  await runCatalogAudit({ db: fakeDb([s3, s4], good), ai: answerWith([{ type: 'set_season', movieId: 'a4', season: 4, reason: 'r' }, { type: 'move_source', sourceId: kk3.id, reason: 'r' }]), tmdb, config: memorySettings({ catalogAuditMode: 'dry-run' }), log: () => {} });
  assert.equal(good.size, 0, 'a group the model got an action out of is not remembered');
});

test('auditMaxTokens scales with the pack and stops at 32768', () => {
  assert.equal(auditMaxTokens(1), 8992);
  assert.equal(auditMaxTokens(8), 14592);
  assert.equal(auditMaxTokens(40), 32768);
});

// ---- loop ----------------------------------------------------------------------------------

/**
 * The loop over a fake run table, three turns long. `due`: whether a run is due per turn; `ask`: turns whose question to
 * the database fails; `rows`, `ai`: what the run finds and asks. `turns` and `asks` are what the two alerts hear.
 */
async function auditLoop({ due = [], ask = [], mode = 'dry-run', rows = [], ai = { available: () => false }, breaks = false, stopInRun = false }) {
  const stop = new AbortController();
  const seen = { sleeps: [], runs: 0, warnings: [], asked: 0, turns: [], asks: [] };
  const db = fakeDb(rows);
  const query = async (sql, params) => {
    if (sql.startsWith('INSERT INTO catalog_audit_runs')) { seen.runs += 1; if (stopInRun) stop.abort(); }
    if (breaks && sql.includes('FROM movies m')) throw new Error('bad row');
    if (!sql.includes('AS finished')) return db.query(sql, params);
    seen.asked += 1;
    if (ask.includes(seen.asked)) throw new Error('postgres is away');
    return { rows: [{ finished: due[seen.asked - 1] ? 0 : 1, failed: 0 }] };
  };
  await runCatalogAuditLoop({
    signal: stop.signal, db: { query }, config: { ...settings, catalogAuditMode: mode, catalogAuditDay: 0, catalogAuditHour: 3 }, log: () => {},
    ai, tmdb, now: () => Date.UTC(2026, 9, 14), warn: (line) => seen.warnings.push(line),
    onTurn: (error, after) => seen.turns.push(error ? [error.message, after ?? null] : null),
    onAsk: (error) => seen.asks.push(error?.message ?? null),
    sleep: async (ms) => { seen.sleeps.push(ms); if (seen.sleeps.length === 3) stop.abort(); }
  });
  return seen;
}

test('the loop runs a due slot once, sleeps an hour at most, backs off after an error and ends on abort', async () => {
  const HOUR = 3600000;
  assert.deepEqual(await auditLoop({ due: [true, false, false] }), { sleeps: [HOUR, HOUR, HOUR], runs: 1, warnings: [], asked: 3, turns: [null], asks: [null, null, null] });
  const off = await auditLoop({ mode: 'off' });
  assert.deepEqual([off.asked, off.runs, off.turns, off.asks], [0, 0, [], []]);
  const failing = await auditLoop({ ask: [1, 2] });
  assert.equal(failing.warnings.length, 2);
  assert.match(failing.warnings[0], /catalog audit failed: postgres is away/);
  assert.ok(failing.sleeps[0] < failing.sleeps[1] && failing.sleeps[1] <= HOUR, 'each failure waits longer');
  assert.equal(failing.sleeps[2], HOUR, 'a good round resets the wait');
  assert.deepEqual([failing.turns, failing.asks], [[], ['postgres is away', 'postgres is away', null]], 'a question is not a run');
});

test('the alert hears only turns that prove something: an idle hour does not clear a failed audit', async () => {
  const { s3, s4 } = diplomat();
  assert.deepEqual((await auditLoop({ due: [true, false, false], breaks: true })).turns, [['bad row', null]]);
  const blip = await auditLoop({ due: [true, false, false], ask: [2], breaks: true });
  assert.deepEqual([blip.turns, blip.asks], [[['bad row', null]], [null, 'postgres is away', null]], 'nor does a database that is back');
  assert.deepEqual((await auditLoop({ due: [false, false, false] })).turns, []);
  // A dead model ends the run, and with it the week: heard at once, not at the third time.
  const dead = { available: () => true, ready: async () => {}, json: async () => { throw new AiError('down', { kind: 'unavailable', retryAfterMs: 7 * 3600000 }); } };
  const [[message, after], ...later] = (await auditLoop({ due: [true, false, false], ask: [2], rows: [s3, s4], ai: dead })).turns;
  assert.match(message, /ai-unavailable/);
  assert.deepEqual([after, later], [1, []]);
  assert.deepEqual((await auditLoop({ due: [true, false, false], rows: [s3, s4] })).turns, [], 'no model configured is a setting, not a failure');
  assert.deepEqual((await auditLoop({ due: [true], rows: [s3, s4], ai: dead, stopInRun: true })).turns, [], 'a shutdown is neither');
});
