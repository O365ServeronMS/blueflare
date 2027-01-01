/**
 * Catalog audit, the second look: between the gate and the write, every move_source, merge_rows and
 * set_season the gate let through is held against what the records are (cast, runtime, plot), which
 * neither the proposing model nor the gate has seen. The model is asked for facts only (how two sides
 * relate, which season the records hold), never whether to approve: asked that, it gave reasons for one
 * answer and the other answer. Code turns the facts into a decision, and two separate askings must both
 * allow the write. Anything missing (a record, TMDB, an answer) means no write.
 *
 * Measured 2027-01-01 on graded changes, replayed by test/catalog-audit-graded.test.js. Changing the prompt or the shape
 * of a case means asking the model again on them, and on some it has not been tuned on. Tried and dropped: also asking
 * which side is the page's TMDB entry. It stopped no wrong move the gate lets by and lost five good ones.
 */
import { normalizeTitle } from './identity.js';

export const CHECKED_ACTIONS = new Set(['move_source', 'merge_rows', 'set_season']);
/** Gates that say nothing about the action: the group is not settled and is asked again next time. */
export const UNSETTLED_GATES = new Set(['check-unanswered', 'check-stale']);

const PACK_CASES = 6;
const PACK_TOKENS = 12000;
const MAX_ANSWER_TOKENS = 16384;
const PLOT_CHARS = 260;

const has = (value) => value !== null && value !== undefined && value !== '';
const clip = (text, n) => String(text ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
const tupleText = (type, id, season) => (Number(id) > 0 && type ? type + ':' + Number(id) + (has(season) ? ':S' + Number(season) : '') : null);

export const CHECK_SYSTEM_PROMPT = [
  'You compare records of a movie catalog. State only what the content proves; you do not decide any change.',
  'Each record comes from a provider (kkphim, nguonc): title, names, year, cast, director, duration, episodes, country, plot, and "claims" (the TMDB id it sent). "tmdb" holds the real TMDB data of the ids involved.',
  'A claim is NOT evidence: providers often attach the id, the season number, or even the title of an unrelated film. Describe a record by its own cast, director, plot, runtime and episode count, never by the TMDB entry it claims.',
  'The same person can be written in Vietnamese, romanised or original form, with or without a nickname. The same work can carry different titles, a year off by one, an incomplete upload, or several seasons in one record. "shared_people" counts people both sides credit, by spelling; it can miss translated names.',
  'Each case has "ask":',
  '- relation: how side_a relates to side_b. "same" = the same film, or the same season of the same series (an incomplete upload is still the same). "other-part" = same franchise but another season, sequel, film, OVA or special. "other-work" = unrelated. When shared_people is 2 or more and runtime or episodes agree, it is "same" unless the plot or season says otherwise. Seasons of one series share their cast, so compare season names, air years and episode counts there. A record can hold several seasons or arcs in one upload (its episode count is then their sum): when what it holds includes the season of the other side, the answer is "same", not "other-part".',
  '- season: which season number of the TMDB series "id" do the records hold, by air year, episode count and season name? A number, or null when the series is wrong, the records hold several seasons, or it cannot be told.',
  'Answer only a JSON object {"cases":[{"cid":"...","facts":"<the facts compared, short>","answer":"same|other-part|other-work|unsure" or a season number or null}]} with one entry per case. Write "facts" first. No markdown.'
].join('\n');

// ---- what is asked -------------------------------------------------------------------------

const sourceRef = (source) => {
  const meta = source.metadata || {};
  return {
    id: Number(source.id), provider: source.provider, slug: source.provider_slug, available: source.availability !== false,
    title: meta.title ?? null, original: meta.original_title ?? null, year: Number(meta.year) || null,
    claims: tupleText(meta.tmdb_type, meta.tmdb_id, meta.tmdb_season)
  };
};
const pageTuple = (row) => tupleText(row.tmdb_media_type, row.tmdb_id, row.tmdb_season_number);

/**
 * The question for one action, on the simulated rows right before it; null for an action that needs none.
 * `leaving`: ids of the sources the same proposal moves away, which the season of a row does not rest on.
 * `basis` and `expect` are the gate's: why a source may move, and the page it is to land on.
 * `seen` names all the question rests on: if it reads differently under the lock, the answer is void.
 */
export function draftCheck(action, state, leaving = new Set(), { basis = null, expect = null } = {}) {
  if (!CHECKED_ACTIONS.has(action.type)) return null;
  const draft = { type: action.type, basis, expect };
  if (action.type === 'move_source') {
    const { row, source } = state.sourceRow(action.sourceId);
    Object.assign(draft, { a: [sourceRef(source)], b: row.sources.filter((s) => s !== source).map(sourceRef), tuples: [pageTuple(row)] });
  } else if (action.type === 'merge_rows') {
    const [keep, drop] = [state.byId.get(action.keepId), state.byId.get(action.dropId)];
    Object.assign(draft, { a: keep.sources.map(sourceRef), b: drop.sources.map(sourceRef), tuples: [pageTuple(keep), pageTuple(drop)] });
  } else {
    const row = state.byId.get(action.movieId);
    const staying = row.sources.filter((s) => !leaving.has(Number(s.id)));
    Object.assign(draft, { a: (staying.length ? staying : row.sources).map(sourceRef), b: null, tuples: [pageTuple(row)], season: Number(action.season) });
  }
  draft.seen = JSON.stringify(draft);
  return draft;
}

const names = (record) => [...(record.cast || []), ...(record.director || [])]
  .map((name) => normalizeTitle(name).split(' ').filter(Boolean))
  .filter((words) => words.length >= 2 && !/^(?:dang cap nhat|n a)$|updating/.test(words.join(' ')));

/** People both sides credit, in any word order, a shorter name inside a longer one counting; 'unknown' when a side names nobody. */
export function peopleInCommon(a, b) {
  const [left, right] = [a.flatMap(names), b.flatMap(names)];
  if (!left.length || !right.length) return 'unknown';
  const inside = (x, y) => { const [short, long] = x.length <= y.length ? [x, y] : [y, x]; return short.every((word) => long.includes(word)); };
  // Two spellings on one side are one person: count on both sides and keep the smaller number.
  const credited = (list, others) => new Set(list.filter((words) => others.some((other) => inside(words, other))).map((words) => [...words].sort().join(' '))).size;
  return Math.min(credited(left, right), credited(right, left));
}

const nameOf = (item) => String((typeof item === 'string' ? item : item?.name) || '').trim();

/** A provider's detail answer as the model reads it. */
export function recordFacts(ref, normalized) {
  const base = { provider: ref.provider, slug: ref.slug, claims: ref.claims };
  // Retired by the provider: only what was stored is left to go by.
  if (!normalized) return { ...base, title: ref.title, original: ref.original, year: ref.year };
  const file = (normalized.streams || []).flatMap((server) => server?.server_data || server?.items || [])[0]?.filename;
  return {
    ...base, title: normalized.title, original: normalized.originalTitle, year: normalized.year, type: normalized.displayType,
    cast: (normalized.actors || []).map(nameOf).filter(Boolean).slice(0, 8), director: (normalized.directors || []).map(nameOf).filter(Boolean).slice(0, 3),
    duration: normalized.duration ?? null, country: (normalized.countries || []).map(nameOf).filter(Boolean),
    episodes: (normalized.episodeCurrent ?? '?') + ' / ' + (normalized.episodeTotal ?? '?'), plot: clip(normalized.overview, PLOT_CHARS),
    ...(file ? { file } : {})
  };
}

const yearOf = (date) => (date ? Number(String(date).slice(0, 4)) || null : null);

/** A TMDB /tv or /movie answer (with credits, alternative_titles, translations) as the model reads it. */
export function entryFacts(key, body) {
  if (!body) return { id: key, missing: true };
  const vi = (body.translations?.translations || []).find((t) => t.iso_639_1 === 'vi')?.data;
  const alt = (body.alternative_titles?.results || body.alternative_titles?.titles || []).map((t) => t.title).slice(0, 5);
  return {
    id: key, name: body.name || body.title, original: body.original_name || body.original_title, vi: vi?.name || vi?.title || undefined, alt,
    year: yearOf(body.first_air_date || body.release_date), country: body.origin_country || [], runtime: body.runtime || undefined,
    cast: (body.credits?.cast || []).slice(0, 6).map((c) => c.name),
    seasons: key.startsWith('tv:') ? (body.seasons || []).map((s) => ({ n: s.season_number, name: s.name, year: yearOf(s.air_date), episodes: s.episode_count })) : undefined
  };
}

/** Nothing but stored titles is left of a whole side, the very thing that is in doubt, and next week will not change that: a refusal. */
export const NO_RECORD = 'no-record';

const sourceKey = (ref) => ref.provider + '|' + ref.slug;
const entriesOf = (draft) => [...new Set([...draft.tuples, ...[...draft.a, ...(draft.b || [])].map((ref) => ref.claims)]
  .filter(Boolean).map((tuple) => tuple.split(':').slice(0, 2).join(':')))];

/**
 * Fetch what the drafts need: each record once, one at a time per provider (KKPhim's pacing counts against the
 * request's own timeout, so a queue of them aborts itself), and each TMDB id. Only the facts are kept: whole answers
 * of a few hundred records (streams, credits, translations) would fill the worker's heap. A key that is absent from
 * the returned maps could not be read; `null` means the provider or TMDB says there is no such record.
 */
export async function gatherEvidence(drafts, { providers, tmdb, isStopping = () => false } = {}) {
  const refs = new Map();
  const ids = new Set();
  for (const draft of drafts) {
    for (const ref of [...draft.a, ...(draft.b || [])]) refs.set(sourceKey(ref), ref);
    for (const id of entriesOf(draft)) ids.add(id);
  }
  const records = new Map();
  const entries = new Map();
  const lanes = new Map();
  for (const ref of refs.values()) lanes.set(ref.provider, [...(lanes.get(ref.provider) || []), ref]);
  const lane = async (list) => {
    for (const ref of list) {
      if (isStopping()) return;
      try {
        const { normalized } = await providers.get(ref.provider).detail(ref.slug);
        records.set(sourceKey(ref), normalized ? recordFacts(ref, normalized) : null);
      } catch (error) {
        if (error?.status === 404 || !ref.available) records.set(sourceKey(ref), null);
      }
    }
  };
  const lookups = async () => {
    for (const id of ids) {
      if (isStopping() || !tmdb) return;
      try {
        entries.set(id, entryFacts(id, await tmdb.get('/' + id.replace(':', '/') + '?append_to_response=alternative_titles,credits,translations', { language: 'en-US' })));
      } catch { /* absent: the case is not asked */ }
    }
  };
  await Promise.all([...[...lanes.values()].map(lane), lookups()]);
  return { records, entries };
}

/** The case as the model gets it: null when a record or a TMDB answer it rests on could not be read, NO_RECORD when a whole side is gone. */
export function buildCase(cid, draft, { records, entries }) {
  const ids = entriesOf(draft);
  const refs = [...draft.a, ...(draft.b || [])];
  if (!draft.a.length || (draft.b && !draft.b.length)) return null;
  if (refs.some((ref) => !records.has(sourceKey(ref))) || ids.some((id) => !entries.has(id))) return null;
  if ([draft.a, draft.b].some((list) => list && list.every((ref) => !records.get(sourceKey(ref))))) return NO_RECORD;
  const side = (list) => list.map((ref) => records.get(sourceKey(ref)) ?? recordFacts(ref, null));
  const tmdb = ids.map((id) => entries.get(id));
  if (draft.type === 'set_season') return { cid, ask: 'season', id: draft.tuples[0].split(':').slice(0, 2).join(':'), records: side(draft.a), tmdb };
  const [a, b] = [side(draft.a), side(draft.b)];
  return { cid, ask: 'relation', side_a: a, side_b: b, shared_people: peopleInCommon(a, b), tmdb };
}

// ---- what the answer allows ----------------------------------------------------------------

const minutes = (record) => Number(/^\s*(\d+)\s*(?:phút|min)/i.exec(String(record.duration ?? ''))?.[1]) || null;
const isFilm = (record) => /\/ 1$/.test(record.episodes ?? '');

/**
 * Two films with two people in common and the same length to the minute are one film under two titles, whatever
 * the titles say. The question says so too, and the model still answered by title on one of the graded cases.
 */
export function sameFilm(shaped) {
  return shaped.ask === 'relation' && shaped.side_a.every((a) => isFilm(a) && minutes(a)
    && shaped.side_b.some((b) => isFilm(b) && minutes(b) === minutes(a) && Number(peopleInCommon([a], [b])) >= 2));
}

/** Null when `answer` allows the draft's write, else the gate that refuses it. */
export function refusedBy(draft, answer) {
  if (!answer) return 'check-unanswered';
  const said = has(answer.answer) ? clip(answer.answer, 12) : 'none';
  if (draft.type === 'set_season') return Number(said) === draft.season ? null : 'check:season-' + said;
  if (draft.type === 'merge_rows') return said === 'same' ? null : 'check:' + said;
  // Moved as another season, it goes to the page of that season: no place for another work.
  return (draft.basis === 'season' ? ['other-part'] : ['other-part', 'other-work']).includes(said) ? null : 'check:' + said;
}

const refusal = (message) => Object.assign(new Error(message), { permanent: true });

/** Map cid -> { answer, facts } for the cases that were sent; anything else in the answer is dropped. */
export function parseCheckAnswer(data, cases) {
  if (!Array.isArray(data?.cases)) throw refusal('model returned no cases list');
  const sent = new Set(cases.map((c) => c.cid));
  const out = new Map();
  for (const item of data.cases) {
    if (!sent.has(item?.cid) || out.has(item.cid)) continue;
    out.set(item.cid, { answer: item.answer ?? null, facts: clip(item.facts, 300) });
  }
  return out;
}

/** Split cases into requests. */
export function packCases(cases) {
  const packs = [];
  let size = 0;
  for (const item of cases) {
    const tokens = JSON.stringify(item).length / 3;
    if (!packs.length || packs.at(-1).length >= PACK_CASES || size + tokens > PACK_TOKENS) { packs.push([]); size = 0; }
    packs.at(-1).push(item);
    size += tokens;
  }
  return packs;
}

/** One request. Returns `{ answers, model }`. */
export async function askCases(ai, cases, { signal } = {}) {
  const result = await ai.json('DEDUPE', [
    { role: 'system', content: CHECK_SYSTEM_PROMPT },
    { role: 'user', content: 'Cases (JSON):\n' + JSON.stringify(cases) }
  ], { temperature: 0, maxTokens: MAX_ANSWER_TOKENS, signal, accept: (data) => parseCheckAnswer(data, cases) });
  return { answers: result.value, model: result.served ?? result.model };
}

const actionId = (groupKey, { reason, note, ...action }) => groupKey + JSON.stringify(action);

/**
 * The second look over every group of a run. `groups`: [{ key, drafts: [{ action, draft }] }].
 * `askPacks(packs, ask)` sends each pack through `ask` and survives failures (catalogAudit.js owns the waiting).
 * Returns `{ stats, verify(groupKey) }`; `verify(key)` is the `check` gateProposal takes for that group.
 */
export async function secondLook(groups, { ai, providers, tmdb, askPacks, signal, isStopping = () => false }) {
  const asked = new Map(); // action id -> { draft, answers: [first, second] }
  for (const group of groups) for (const { action, draft } of group.drafts) asked.set(actionId(group.key, action), { draft, answers: [] });
  const stats = { cases: asked.size, allowed: 0, refused: 0, unanswered: 0, requests: 0, models: {} };
  if (asked.size) {
    const evidence = await gatherEvidence([...asked.values()].map((entry) => entry.draft), { providers, tmdb, isStopping });
    let open = [];
    let n = 0;
    for (const entry of asked.values()) {
      const shaped = buildCase('c' + (n += 1), entry.draft, evidence);
      if (!shaped) continue;
      if (shaped === NO_RECORD) entry.gate = 'check:' + NO_RECORD;
      else if (entry.draft.type === 'move_source' && sameFilm(shaped)) entry.gate = 'check:same-film';
      else open.push({ entry, shaped });
    }
    for (const round of [0, 1]) {
      if (isStopping()) break;
      const byCid = new Map(open.map((item) => [item.shaped.cid, item.entry]));
      await askPacks(packCases(open.map((item) => item.shaped)), async (pack) => {
        const { answers, model } = await askCases(ai, pack, { signal });
        stats.requests += 1;
        stats.models[model] = (stats.models[model] || 0) + 1;
        for (const [cid, answer] of answers) byCid.get(cid).answers[round] = { ...answer, model };
      });
      // The second asking, in other company, is only for what the first allowed.
      open = open.filter(({ entry }) => refusedBy(entry.draft, entry.answers[round]) === null).reverse();
    }
  }
  const verdict = ({ draft, answers, gate }) => {
    if (gate) return gate;
    const gates = [refusedBy(draft, answers[0]), refusedBy(draft, answers[1])];
    return gates[0] ?? gates[1];
  };
  for (const entry of asked.values()) {
    const gate = verdict(entry);
    stats[gate === null ? 'allowed' : UNSETTLED_GATES.has(gate) ? 'unanswered' : 'refused'] += 1;
  }
  const verify = (groupKey) => (action, state, leaving, found) => {
    const now = draftCheck(action, state, leaving, found);
    if (!now) return null;
    const entry = asked.get(actionId(groupKey, action));
    // Not asked at all: the gate let it through only on the rows as they are now.
    if (!entry) return { gate: 'check-stale' };
    const detail = entry.answers.filter(Boolean);
    return { gate: now.seen === entry.draft.seen ? verdict(entry) : 'check-stale', detail };
  };
  return { stats, verify };
}
