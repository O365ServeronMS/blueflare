/**
 * Catalog audit, step 3: the deterministic gate. The model (or a deterministic rule) proposes
 * actions on one group; every action is checked here against the group's data, and an action
 * that passes is simulated on an in-memory copy so the next action of the same group is
 * checked against the state the earlier ones leave behind (dry-run reports what apply would do).
 *
 * Vocabulary (params are ids from the group only):
 *   set_season  {movieId, season}     correct the TMDB season of a tv row
 *   move_source {sourceId}            re-ingest a provider record that sits on the wrong row
 *   merge_rows  {keepId, dropId}      fold a row without TMDB id into its twin that has one
 *   fix_alias   {slug, toMovieId}     re-point an alias naming another season to the row of that season
 *   rename_slug {movieId}             replace a canonical slug naming another season
 *   hide_row    {movieId}             no available source: catalog_state 'unavailable' (never deleted)
 *   clear_tmdb  {movieId}             recorded for a human, never applied: no record of a row proves its entry wrong
 *   report      {movieId, note}       needs a human (wrong movie/tv type, ...); never applied
 *   none        {}
 * Pure: no I/O.
 */
import { normalizeTitle, rowSeason, seasonInSlug, seasonInText } from './identity.js';
import { baseTitle, sourceEpisodes, sourceSeason } from './catalogAuditExtract.js';
import { sharedPeople } from './duplicateMerge.js';

export const ACTIONS = Object.freeze(['set_season', 'move_source', 'merge_rows', 'fix_alias', 'rename_slug', 'hide_row',
  'clear_tmdb', 'report', 'none']);

const has = (value) => value !== null && value !== undefined;
const int = (value) => {
  const n = Number(value);
  return has(value) && value !== '' && Number.isInteger(n) ? n : null;
};
const available = (source) => source.availability !== false;

/**
 * Mutable copy of a group. `holderOf(tmdbId, mediaType, season)` answers for rows outside the
 * group (the catalog-wide tuple index); `facts` maps a TMDB tv id to tvFacts().
 */
export function createState(rows, { facts = new Map(), holderOf = () => null, family = () => [] } = {}) {
  const byId = new Map(rows.map((row) => [row.id, {
    ...row, sources: (row.sources || []).map((s) => ({ ...s })), aliases: (row.aliases || []).map((a) => ({ ...a }))
  }]));
  const tuples = new Map();
  const tupleKey = (id, type, season) => type + ':' + id + ':' + (type === 'tv' ? (season ?? '') : '');
  for (const row of byId.values()) if (has(row.tmdb_id)) tuples.set(tupleKey(Number(row.tmdb_id), row.tmdb_media_type, row.tmdb_season_number), row.id);
  return {
    byId,
    facts,
    /** Other seasons of the row's series: the group's rows plus the catalog-wide family (`family(row)`). */
    seasonsOf(row) {
      const out = new Map();
      for (const other of [...byId.values(), ...family(row).filter((r) => !byId.has(r.id))]) {
        if (other.id !== row.id && other.media_type === row.media_type && sameBase(other, row)) out.set(other.id, other);
      }
      return [...out.values()];
    },
    holder(id, type, season, exceptId) {
      const key = tupleKey(id, type, season);
      if (tuples.has(key)) {
        const found = tuples.get(key);
        return found === exceptId ? null : found;
      }
      const outside = holderOf(id, type, season);
      return outside && outside !== exceptId && !byId.has(outside) ? outside : null;
    },
    setTuple(row, season) {
      tuples.delete(tupleKey(Number(row.tmdb_id), row.tmdb_media_type, row.tmdb_season_number));
      row.tmdb_season_number = season;
      tuples.set(tupleKey(Number(row.tmdb_id), row.tmdb_media_type, season), row.id);
    },
    sourceRow(sourceId) {
      for (const row of byId.values()) {
        const source = row.sources.find((s) => Number(s.id) === Number(sourceId));
        if (source) return { row, source };
      }
      return null;
    }
  };
}

const titleKeys = (row) => new Set([row.normalized_title, row.normalized_original_title, normalizeTitle(row.title), normalizeTitle(row.original_title)].filter(Boolean));
const sameBase = (a, b) => baseTitle(a.title) === baseTitle(b.title) ||
  (Boolean(a.original_title) && baseTitle(a.original_title) === baseTitle(b.original_title));

/** Row-level season evidence: the markers in its own title/original/slug and its sources (minus `skip`). */
function seasonEvidence(row, season, skip = new Set()) {
  let support = 0;
  const against = [];
  const markers = { title: seasonInText(row.title), original: seasonInText(row.original_title), slug: seasonInSlug(row.canonical_slug) };
  for (const [name, value] of Object.entries(markers)) {
    if (!has(value)) continue;
    if (value === season) support += 1;
    else against.push(name);
  }
  for (const source of row.sources) {
    if (skip.has(Number(source.id)) || !available(source)) continue;
    const found = sourceSeason(source);
    if (!has(found.season)) continue;
    if (found.season === season) support += 1;
    else if (found.strength >= 2 && !found.conflict) against.push('source:' + source.id);
  }
  return { support, against };
}

/** Same original title, the one name both providers copy; a row without one agrees with nobody. */
const sameOriginal = (a, b) => Boolean(a.original_title) && normalizeTitle(a.original_title) === normalizeTitle(b.original_title);
const yearGap = (a, b) => (int(a) && int(b) ? Math.abs(int(a) - int(b)) : null);

/** As many episodes declared; counted from the streams only when a record declares none, for an upload may be incomplete. */
function sameEpisodes(a, b) {
  const [x, y] = [a, b].map((source) => int(source.metadata?.episode_total));
  return x > 0 && y > 0 ? x === y : sourceEpisodes(a) === sourceEpisodes(b);
}

/** The page an existing row stands for and the record about to be written over it are one work. */
export const sameWork = (row, record) => (sameOriginal(row, { original_title: record.originalTitle }) && (yearGap(row.year, record.year) ?? 2) <= 1) ||
  sharedPeople(row, record) >= 2;

const fail = (gate) => ({ ok: false, gate });
const pass = (detail = {}) => ({ ok: true, ...detail });

function gateSetSeason(state, params, pending) {
  const row = state.byId.get(params.movieId);
  const season = int(params.season);
  if (!row) return fail('unknown-row');
  if (row.media_type !== 'tv' || row.tmdb_media_type !== 'tv' || !has(row.tmdb_id)) return fail('not-tv-with-id');
  if (!season || season < 1 || season > 99) return fail('bad-season');
  if (Number(row.tmdb_season_number) === season) return fail('already-set');
  // Markers the rename/alias steps of the same proposal fix do not count against it.
  const evidence = seasonEvidence(row, season, pending.movedSources);
  const against = evidence.against.filter((name) => !(name === 'slug' && pending.renamed.has(row.id)));
  if (against.length) return fail('contradicted:' + against.join(','));
  if (evidence.support < 2) return fail('weak-evidence');
  const facts = state.facts.get(Number(row.tmdb_id));
  if (!facts) return fail('no-tmdb-facts');
  const tmdbSeason = facts.seasons.find((s) => s.n === season);
  if (!tmdbSeason) return fail('season-not-on-tmdb');
  if (has(row.year) && has(tmdbSeason.year) && Math.abs(Number(row.year) - tmdbSeason.year) > 1) return fail('tmdb-year');
  if (state.holder(Number(row.tmdb_id), 'tv', season, row.id)) return fail('season-held');
  if (row.tmdb_identity_pinned === true) return fail('pinned');
  return pass({ slugs: [row.canonical_slug], apply: () => state.setTuple(row, season) });
}

/**
 * A season only the provider's TMDB claim names (KKPhim puts one season's number on every season of some shows):
 * the record must have aired nearer to the claimed season than to the row's, the episode count breaking a tie.
 * A season TMDB does not list yet refutes nothing.
 */
function refuseClaimedSeason(state, row, source, claimed, current) {
  const facts = state.facts.get(Number(row.tmdb_id));
  if (!facts) return 'no-tmdb-facts';
  const [theirs, ours] = [claimed, current].map((n) => facts.seasons.find((s) => s.n === n));
  if (!theirs) return null;
  const [far, near] = [theirs, ours].map((s) => yearGap(source.metadata?.year, s?.year));
  if (far === null || near === null) return 'season-no-year';
  if (far > 1 || far > near) return 'season-air-year';
  if (far < near) return null;
  const count = sourceEpisodes(source);
  return count > 0 && Math.abs(count - theirs.episodes) < Math.abs(count - ours.episodes) ? null : 'season-tie';
}

/** Of all the records of a series page, only this one has the episode count of the TMDB season the page stands for: it is the others that stray. */
function aloneFitsEntry(state, row, source, current) {
  if (row.tmdb_media_type !== 'tv' || !has(row.tmdb_id)) return false;
  const count = state.facts.get(Number(row.tmdb_id))?.seasons.find((s) => s.n === (current ?? 1))?.episodes;
  const fits = (s) => int(s.metadata?.episode_total) === count;
  return count > 1 && row.sources.filter(fits).length === 1 && fits(source);
}

function gateMoveSource(state, params) {
  const found = state.sourceRow(params.sourceId);
  if (!found) return fail('unknown-source');
  const { row, source } = found;
  if (!row.sources.some((s) => s !== source && available(s))) return fail('last-source');
  const described = sourceSeason(source);
  const current = rowSeason(row);
  const meta = source.metadata || {};
  const claimed = int(meta.tmdb_id) > 0 && has(row.tmdb_id) ? { id: int(meta.tmdb_id) === Number(row.tmdb_id), type: meta.tmdb_type === row.tmdb_media_type } : null;
  // The season rests on the claim alone: no title and no slug of the record names one.
  const claimOnly = has(described.signals.tmdb) && ['title', 'original', 'slug'].every((name) => !has(described.signals[name]));
  let basis = null;
  if (row.media_type === 'tv' && has(described.season) && !described.conflict &&
    (described.strength >= 2 || has(described.signals.tmdb)) && has(current) && described.season !== current &&
    !(claimOnly && claimed && !claimed.id)) basis = 'season'; // a season of another show says nothing about this one
  if (basis && claimOnly && row.tmdb_media_type === 'tv' && has(row.tmdb_id)) {
    const refused = refuseClaimedSeason(state, row, source, described.season, current);
    if (refused) return fail(refused);
  }
  if (!basis) {
    const names = [normalizeTitle(meta.title), normalizeTitle(meta.original_title)].filter(Boolean);
    const keys = titleKeys(row);
    if (names.length && names.every((name) => !keys.has(name) && !keys.has(baseTitle(name)))) basis = 'title';
  }
  if (!basis) return fail('belongs-here');
  if (basis === 'title') {
    // TMDB numbers films and series apart: the row's own number with the other kind is the same claim, mistyped.
    if (claimed?.id && !claimed.type) return fail('tmdb-other-kind');
    // The other provider's copy of this very record stays: they belong together.
    if (row.sources.some((s) => s !== source && s.provider_slug === source.provider_slug &&
      (yearGap(s.metadata?.year, meta.year) ?? 0) <= 1 && sameEpisodes(s, source))) return fail('twin-stays');
    if (aloneFitsEntry(state, row, source, current)) return fail('fits-the-entry');
  }
  // Pinned by the audit's own set_season whose move never got done (the loader says so), the page still waits for it.
  if (row.tmdb_identity_pinned === true && !(row.unfinished_moves || []).some((id) => Number(id) === Number(source.id))) return fail('pinned');
  const target = [...state.byId.values()].find((other) => other !== row && basis === 'season' &&
    rowSeason(other) === described.season && sameBase(other, row) && other.media_type === row.media_type);
  return pass({
    basis, expect: target?.id ?? null, slugs: [row.canonical_slug, ...(target ? [target.canonical_slug] : [])],
    apply: () => {
      row.sources = row.sources.filter((s) => s !== source);
      if (target) target.sources.push(source);
    }
  });
}

function gateMergeRows(state, params) {
  const keep = state.byId.get(params.keepId);
  const drop = state.byId.get(params.dropId);
  if (!keep || !drop || keep === drop) return fail('unknown-row');
  if (has(keep.tmdb_id) === has(drop.tmdb_id)) return fail('needs-one-tmdb-id');
  const [withId, without] = has(keep.tmdb_id) ? [keep, drop] : [drop, keep];
  if (withId.media_type !== without.media_type) return fail('type-differs');
  if (rowSeason(withId) !== rowSeason(without)) return fail('season-differs');
  if (has(withId.year) && has(without.year) && Math.abs(Number(withId.year) - Number(without.year)) > 1) return fail('year-differs');
  if (withId.imdb_id && without.imdb_id && withId.imdb_id !== without.imdb_id) return fail('imdb-differs');
  const a = titleKeys(withId);
  if (![...titleKeys(without)].some((key) => a.has(key))) return fail('title-differs');
  // A Vietnamese title alone is shared by unrelated films.
  if (!has(rowSeason(withId)) && !sameOriginal(withId, without) && sharedPeople(withId, without) < 2) return fail('only-title-agrees');
  return pass({
    withId: withId.id, without: without.id, slugs: [withId.canonical_slug, without.canonical_slug],
    apply: () => {
      withId.sources.push(...without.sources);
      withId.aliases.push({ slug: without.canonical_slug }, ...without.aliases);
      state.byId.delete(without.id);
    }
  });
}

function gateFixAlias(state, params) {
  const slug = String(params.slug || '');
  const row = [...state.byId.values()].find((r) => r.aliases.some((a) => a.slug === slug));
  if (!row) return fail('unknown-alias');
  const aliasSeason = seasonInSlug(slug);
  const current = rowSeason(row);
  if (!has(aliasSeason) || !has(current) || aliasSeason === current) return fail('alias-agrees');
  if (row.sources.some((s) => available(s) && sourceSeason(s).season === aliasSeason)) return fail('row-has-that-season');
  const siblings = state.seasonsOf(row).filter((other) => rowSeason(other) === aliasSeason);
  // Only re-pointed, never dropped: a slug that worked keeps working until its season has a row.
  const target = siblings.find((other) => other.id === params.toMovieId);
  if (!target) return fail(siblings.length ? 'target-not-that-season' : 'no-sibling');
  if (siblings.length > 1) return fail('several-siblings');
  return pass({
    slugs: [row.canonical_slug, slug, target.canonical_slug],
    apply: () => {
      row.aliases = row.aliases.filter((a) => a.slug !== slug);
      if (target.canonical_slug !== slug) (target.aliases ||= []).push({ slug });
    }
  });
}

/** The slug a renamed row should carry: its title, plus "-phan-N" when the title does not say the season. */
export function preferredSlug(row, season) {
  const slug = normalizeTitle(row.title).replace(/\s+/g, '-') || 'movie';
  return has(season) && season > 1 && !has(seasonInText(row.title)) ? slug + '-phan-' + season : slug;
}

function gateRenameSlug(state, params) {
  const row = state.byId.get(params.movieId);
  if (!row) return fail('unknown-row');
  const slugSeason = seasonInSlug(row.canonical_slug);
  const current = rowSeason(row);
  if (!has(slugSeason) || !has(current) || slugSeason === current) return fail('slug-agrees');
  const evidence = seasonEvidence(row, current);
  if (evidence.against.some((name) => name !== 'slug')) return fail('season-unclear');
  if (evidence.support < 1) return fail('weak-evidence');
  if (row.sources.some((s) => available(s) && sourceSeason(s).season === slugSeason)) return fail('row-has-that-season');
  if (seasonInSlug(preferredSlug(row, current)) === slugSeason) return fail('title-names-slug-season');
  const siblings = state.seasonsOf(row).filter((other) => rowSeason(other) === slugSeason);
  if (siblings.length > 1) return fail('several-siblings');
  const sibling = siblings[0];
  return pass({
    sibling: sibling?.id ?? null, slugs: [row.canonical_slug, ...(sibling ? [sibling.canonical_slug] : [])],
    apply: () => {
      if (sibling) (sibling.aliases ||= []).push({ slug: row.canonical_slug });
      row.canonical_slug = preferredSlug(row, current);
    }
  });
}

function gateHideRow(state, params) {
  const row = state.byId.get(params.movieId);
  if (!row) return fail('unknown-row');
  if (row.sources.some(available)) return fail('has-available-source');
  return pass({ slugs: [row.canonical_slug], apply: () => { state.byId.delete(row.id); } });
}

const GATES = {
  set_season: gateSetSeason,
  move_source: gateMoveSource,
  merge_rows: gateMergeRows,
  fix_alias: gateFixAlias,
  rename_slug: gateRenameSlug,
  hide_row: gateHideRow,
  clear_tmdb: () => fail('report-only'),
  report: () => fail('report-only'),
  none: () => fail('none')
};

/**
 * Check a group's proposal in order. Returns one verdict per action:
 * `{ action, ok, gate?, detail }`; a passed action is simulated before the next is checked.
 * Several set_season/rename_slug/move_source actions of one proposal see each other (a source the
 * proposal moves out no longer contradicts the row's new season). After a refused action of the
 * model (report and clear_tmdb aside) the rest of its actions are refused too. The first `rules` actions come from
 * deterministicActions: each stands on its own evidence, so a refused one refuses nothing else.
 * `check(action, state, movedSources)` (catalogAuditCheck.js) is asked last, before the action is simulated:
 * null to pass, or `{ gate, detail }`; a gate refuses, `detail` is kept with the verdict either way.
 */
export function gateProposal(state, actions, rules = 0, check = () => null) {
  const pending = {
    movedSources: new Set(actions.filter((a) => a.type === 'move_source').map((a) => Number(a.sourceId))),
    renamed: new Set(actions.filter((a) => a.type === 'rename_slug').map((a) => a.movieId))
  };
  let failed = false;
  return actions.map((action, index) => {
    const gate = GATES[action.type];
    if (!gate) return { action, ok: false, gate: 'unknown-action' };
    // The model proposed a later action on the premise of its earlier ones: once one fails, the rest wait.
    if (failed) return { action, ok: false, gate: 'earlier-action-failed' };
    const verdict = gate(state, action, pending);
    if (!verdict.ok) {
      if (index >= rules && !['report', 'clear_tmdb', 'none'].includes(action.type)) failed = true;
      return { action, ok: false, gate: verdict.gate };
    }
    const { apply, ok, ...detail } = verdict;
    const checked = check(action, state, pending.movedSources, detail);
    if (checked?.detail?.length) detail.check = checked.detail;
    if (checked?.gate) {
      failed = true;
      return { action, ok: false, gate: checked.gate, detail };
    }
    apply();
    return { action, ok: true, detail };
  });
}

/**
 * Deterministic proposals for detectors that need no judgement: orphan rows, aliases and slugs
 * naming another season. Rows the model also looks at (season-marker / multi-season) are left to it.
 */
export function deterministicActions(group, family = () => []) {
  const actions = [];
  for (const row of group.rows) {
    const flags = new Set(group.flagged[row.id] || []);
    if (flags.has('orphan')) actions.push({ type: 'hide_row', movieId: row.id, reason: 'no available source' });
    if (flags.has('season-marker') || flags.has('multi-season')) continue;
    const season = rowSeason(row);
    if (flags.has('slug-season')) actions.push({ type: 'rename_slug', movieId: row.id, reason: 'slug names another season' });
    if (flags.has('alias-wrong')) {
      for (const alias of row.aliases || []) {
        const aliasSeason = seasonInSlug(alias.slug);
        if (!has(aliasSeason) || aliasSeason === season) continue;
        const sibling = [...group.rows, ...family(row)].find((other) => other.id !== row.id && other.media_type === row.media_type &&
          rowSeason(other) === aliasSeason && sameBase(other, row));
        if (sibling) actions.push({ type: 'fix_alias', slug: alias.slug, toMovieId: sibling.id, reason: 'alias names season ' + aliasSeason });
      }
    }
  }
  return actions;
}
