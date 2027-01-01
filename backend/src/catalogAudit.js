/**
 * Weekly catalog audit, the fifth worker loop. One run:
 *   1. load every ready row and flag suspicious groups (catalogAuditExtract.js),
 *   2. fetch TMDB /tv facts for the tv ids in groups the model looks at,
 *   3. propose: deterministic rules (orphans, aliases/slugs naming another season) and the model
 *      (AI role DEDUPE) for the groups that need judgement,
 *   4. gate every proposed action (catalogAuditGate.js),
 *   5. hold what passed against the records themselves, asking the model twice (catalogAuditCheck.js),
 *   6. gate again with those answers and, in apply mode, write (catalogAuditApply.js) under the
 *      catalog lock so it never overlaps a sync cycle. Nothing slow runs under the lock.
 * Every proposal lands in catalog_audit_actions (dry-run/applied/blocked/failed) for the report
 * and undo scripts. Never on a request path. The model never writes: it only names actions on ids
 * of its group, and the gate decides.
 */
import { createHash } from 'node:crypto';
import { config } from './config.js';
import { pool } from './db.js';
import { getAi, AiError } from './ai/index.js';
import { createTmdbClient } from './tmdbMatchAi.js';
import { analyseCatalog, groupForModel, loadCatalog, loadHiddenTuples, loadRows, needsModel, tvFacts } from './catalogAuditExtract.js';
import { ACTIONS, createState, deterministicActions, gateProposal } from './catalogAuditGate.js';
import { applyAuditAction } from './catalogAuditApply.js';
import { CHECKED_ACTIONS, draftCheck, secondLook, UNSETTLED_GATES } from './catalogAuditCheck.js';
import { retryDelayMs, waitFor } from './workerLoop.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const VIETNAM_OFFSET_MS = 7 * HOUR_MS;
const MAX_FAILED_TRIES = 3;
// Every AI role shares one 9router quota, with no second provider. When it is out the run waits here: a 'partial'
// run finishes the slot, so the groups left would wait a week.
const AI_WAIT_MAX_MS = 6 * HOUR_MS; // per run; longer than ChatGPT's 5-hour quota window
const MAX_PACK_TIMEOUTS = 3; // a pack that keeps timing out is given up, not the run

// ---- schedule ------------------------------------------------------------------------------

/** Start of the most recent weekly slot (day 0 = Sunday, hour in Vietnam time) at or before `now`. */
export function lastSlot(now, day = 0, hour = 3) {
  const local = new Date(now + VIETNAM_OFFSET_MS);
  const slot = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour) - VIETNAM_OFFSET_MS;
  let at = slot - ((local.getUTCDay() - day + 7) % 7) * DAY_MS;
  if (at > now) at -= 7 * DAY_MS;
  return at;
}

export const nextSlot = (now, day, hour) => lastSlot(now, day, hour) + 7 * DAY_MS;

/**
 * True when the current slot has no finished run in the current mode and fewer than MAX_FAILED_TRIES failed ones.
 * Only a run of the same mode finishes the slot, so switching dry-run to apply redoes it at once.
 */
export async function runDue(now = Date.now(), { db = pool, settings = config } = {}) {
  const slot = new Date(lastSlot(now, settings.catalogAuditDay, settings.catalogAuditHour));
  const result = await db.query(
    // a 'partial' stopped by shutdown (written before such runs became 'failed') counts as a failed try
    "SELECT count(*) FILTER (WHERE (status='done' OR (status='partial' AND summary->>'stopped' IS DISTINCT FROM 'stopping')) AND summary->>'mode'=$2)::int AS finished, " +
    "count(*) FILTER (WHERE status='failed' OR (status='partial' AND summary->>'stopped'='stopping'))::int AS failed " +
    'FROM catalog_audit_runs WHERE started_at >= $1', [slot, settings.catalogAuditMode]);
  const { finished, failed } = result.rows[0];
  return finished === 0 && failed < MAX_FAILED_TRIES;
}

// ---- catalog lock --------------------------------------------------------------------------

/** In-process mutex: the sync cycle and the audit's writes take turns. */
export function createLock() {
  let tail = Promise.resolve();
  return {
    run(task) {
      const result = tail.then(() => task());
      tail = result.catch(() => {});
      return result;
    }
  };
}

export const catalogLock = createLock();

// ---- model ---------------------------------------------------------------------------------

export const AUDIT_SYSTEM_PROMPT = [
  'You clean the catalog of a Vietnamese streaming site so every row maps to exactly one TheMovieDB (TMDB) page: one movie, or one season of a series.',
  'You get groups of suspicious catalog rows. Each row lists its provider records ("sources") from two providers: kkphim (often carries a TMDB id and season) and nguonc.',
  'Field notes: "season" is the season the row stands for; each source has the season it describes and "signals" (how many of its TMDB season, title, original title and slug agree). "flags" name what looked wrong. "tmdb" at group level lists real TMDB seasons (n, first-air year, episodes).',
  'Propose the fixes for each group with these actions only:',
  '- set_season {movieId, season}: the row\'s TMDB season is wrong; its own titles/slug and most sources name another season.',
  '- move_source {sourceId}: the source describes another season or another work than its row; it will be re-attached to the right row automatically.',
  '- merge_rows {keepId, dropId}: two rows are the same movie or the same season (one has a TMDB id, the other not).',
  '- fix_alias {slug, toMovieId}: an alias slug naming season N belongs to the group\'s row of season N.',
  '- rename_slug {movieId}: the row\'s canonical slug names another season than the row.',
  '- report {movieId, note}: something is wrong that none of the actions fixes (e.g. a series stored as a movie, or a wrong TMDB id); a human will look.',
  '- none {}: the group is fine.',
  'A row whose tmdb says "pinned" was settled before: neither set_season nor move_source on it, report instead.',
  'Rules: use only ids that appear in the group. Order matters: fix seasons before moving sources. Prefer the evidence of several agreeing signals; never move a source that agrees with its row. When unsure, answer none. Every action has a short English "reason".',
  'Answer only a JSON object {"groups":[{"key":"<group key>","actions":[{"type":"...", ...params, "reason":"..."}]}]} with one entry per group. No markdown.'
].join('\n');

const actionKey = (a) => JSON.stringify(a, ['type', 'movieId', 'slug', 'sourceId']);
const refusal = (message) => Object.assign(new Error(message), { permanent: true });
const clip = (text, n) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * Validate the model's answer against the groups it was sent: unknown keys, action types and ids
 * outside the group are dropped (never the whole answer); a missing groups list is a refusal.
 */
export function parseAuditAnswer(data, groups) {
  const list = Array.isArray(data?.groups) ? data.groups : Array.isArray(data) ? data : null;
  if (!list) throw refusal('model returned no groups list');
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const out = new Map();
  for (const entry of list) {
    const group = byKey.get(entry?.key);
    if (!group || out.has(group.key)) continue;
    const rowIds = new Set(group.rows.map((r) => r.id));
    const sourceIds = new Set(group.rows.flatMap((r) => r.sources.map((s) => Number(s.id))));
    const aliases = new Set(group.rows.flatMap((r) => r.aliases));
    const actions = [];
    for (const raw of Array.isArray(entry.actions) ? entry.actions : []) {
      const type = String(raw?.type || '');
      if (!ACTIONS.includes(type) || type === 'none') continue;
      const action = { type, reason: clip(raw.reason, 200) || null };
      const idOk = (name) => rowIds.has(raw[name]) && (action[name] = raw[name], true);
      let ok = true;
      if (['set_season', 'rename_slug', 'clear_tmdb', 'report', 'hide_row'].includes(type)) ok = idOk('movieId');
      if (type === 'set_season') { action.season = Number(raw.season); ok = ok && Number.isInteger(action.season); }
      if (type === 'report') action.note = clip(raw.note, 300) || null;
      if (type === 'merge_rows') ok = idOk('keepId') && idOk('dropId');
      if (type === 'move_source') { action.sourceId = Number(raw.sourceId); ok = sourceIds.has(action.sourceId); }
      if (type === 'fix_alias') { action.slug = String(raw.slug || ''); ok = aliases.has(action.slug) && idOk('toMovieId'); }
      if (ok) actions.push(action);
    }
    out.set(group.key, actions);
  }
  return out;
}

/** Completion ceiling for one DEDUPE request. 2000 + 600/group truncated every 8-group pack (reasoning models spend it thinking). */
export function auditMaxTokens(groupCount) {
  return Math.min(32768, 8192 + 800 * groupCount);
}

/** One DEDUPE request for a batch of model-shaped groups. Returns Map key -> actions and the model name. */
export async function proposeBatch(ai, groups, { signal, estTokens } = {}) {
  const messages = [
    { role: 'system', content: AUDIT_SYSTEM_PROMPT },
    { role: 'user', content: 'Catalog groups (JSON):\n' + JSON.stringify(groups) }
  ];
  const result = await ai.json('DEDUPE', messages, {
    temperature: 0, maxTokens: auditMaxTokens(groups.length), estTokens, signal,
    accept: (data) => parseAuditAnswer(data, groups)
  });
  return { proposals: result.value, model: result.model };
}

/** Split model-shaped groups into requests under the token budget and group count. */
export function packGroups(groups, { maxGroups = 8, maxTokens = 16000, charsPerToken = 3 } = {}) {
  const packs = [];
  let current = [];
  let tokens = 0;
  for (const group of groups) {
    const size = Math.ceil(JSON.stringify(group).length / charsPerToken);
    if (current.length && (current.length >= maxGroups || tokens + size > maxTokens)) { packs.push(current); current = []; tokens = 0; }
    current.push(group);
    tokens += size;
  }
  if (current.length) packs.push(current);
  return packs;
}

// ---- group memory --------------------------------------------------------------------------

// Bump to invalidate every remembered group (e.g. after the prompt or the gate changed meaning).
export const AUDIT_MEMORY_VERSION = '2';

/**
 * Hash of what the model would be shown for a group, stable across runs: order-free (rows, sources,
 * aliases, flags, detectors are sorted) and without live usage counts (favorites/history only as
 * "has any"), which move every week without changing the question.
 */
export function groupHash(shaped) {
  const byId = (a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);
  const rows = shaped.rows.map((r) => ({
    ...r,
    users: { favorites: r.users.favorites > 0, history: r.users.history > 0 },
    flags: [...r.flags].sort(),
    aliases: [...r.aliases].sort(),
    sources: [...r.sources].sort(byId)
  })).sort(byId);
  const stable = { ...shaped, detectors: [...shaped.detectors].sort(), rows };
  return createHash('sha256').update(AUDIT_MEMORY_VERSION + '\n' + JSON.stringify(stable)).digest('hex');
}

export const MEMORY_SQL = {
  fresh: 'SELECT group_hash FROM catalog_audit_group_memory WHERE decided_at > now() - make_interval(days => $1)',
  upsert: 'INSERT INTO catalog_audit_group_memory (group_hash, group_key, outcome, run_id) VALUES ($1,$2,$3,$4) ' +
    'ON CONFLICT (group_hash) DO UPDATE SET group_key=EXCLUDED.group_key, outcome=EXCLUDED.outcome, run_id=EXCLUDED.run_id, decided_at=now()',
  prune: 'DELETE FROM catalog_audit_group_memory WHERE decided_at < now() - make_interval(days => $1)'
};

// ---- one run -------------------------------------------------------------------------------

async function startRun(db, mode) {
  await db.query("UPDATE catalog_audit_runs SET status='failed', finished_at=now(), error='interrupted' WHERE status='running'");
  return (await db.query('INSERT INTO catalog_audit_runs (mode) VALUES ($1) RETURNING id', [mode])).rows[0].id;
}

async function recordAction(db, runId, group, verdict, extra = {}) {
  const { action } = verdict;
  const { type, reason, ...params } = action;
  await db.query(
    'INSERT INTO catalog_audit_actions (run_id, group_key, detectors, action, params, reason, status, gate, before, after, slugs, identity_change_id, model) ' +
    'VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13)',
    [runId, group.key, group.detectors, type, JSON.stringify(params), reason ?? null, extra.status, extra.gate ?? null,
      JSON.stringify(extra.before ?? null), JSON.stringify(extra.after ?? verdict.detail ?? null), extra.slugs ?? verdict.detail?.slugs ?? group.rows.map((r) => r.canonical_slug),
      extra.identityChangeId ?? null, extra.model ?? null]
  );
}

async function fetchFacts(groups, client, isStopping) {
  const ids = new Set();
  for (const group of groups) for (const row of group.rows) if (row.tmdb_media_type === 'tv' && row.tmdb_id !== null) ids.add(Number(row.tmdb_id));
  const facts = new Map();
  for (const id of ids) {
    if (isStopping()) break;
    try {
      const fact = tvFacts(await client.get('/tv/' + id, { language: '' }));
      if (fact) facts.set(id, fact);
    } catch { /* a group without facts simply fails set_season's gate */ }
  }
  return facts;
}

/** The actions of one group its gate lets through that need the second look, each with its question. */
function draftsOf(state, actions, rules) {
  const drafts = [];
  gateProposal(state, actions, rules, (action, now, leaving, found) => {
    const draft = draftCheck(action, now, leaving, found);
    if (draft) drafts.push({ action, draft });
    return null;
  });
  return drafts;
}

/** What a recorded action keeps of the second look, beside what undo reads. */
const withCheck = (outcome, verdict) => (verdict.detail?.check && outcome.after ? { ...outcome, after: { ...outcome.after, check: verdict.detail.check } } : outcome);

/**
 * One audit run. deps: { db, ai, tmdb, providers (Map name -> provider), upsert, onChanged(slugs),
 * isStopping, log, lock }. Returns the summary stored on the run row.
 */
export async function runCatalogAudit(deps = {}) {
  const settings = deps.config ?? config;
  const db = deps.db ?? pool;
  const mode = settings.catalogAuditMode;
  const isStopping = deps.isStopping ?? (() => false);
  const log = deps.log ?? ((message) => console.log(message));
  const warn = deps.warn ?? ((message) => console.warn(message));
  const lock = deps.lock ?? catalogLock;
  const sleep = deps.sleep ?? waitFor;
  const runId = await startRun(db, mode);
  const summary = { mode, counts: null, groups: 0, modelGroups: 0, requests: 0, check: null, statuses: {}, actions: {}, gates: {}, model: null, stopped: null, refusedPacks: 0, failedPacks: 0, aiWaitMs: 0,
    memoryMode: 'off', memorySkipped: 0, memoryWouldSkip: 0, memoryWouldSkipApplied: 0, memoryRemembered: 0 };
  const memoryMode = ['dry-run', 'apply'].includes(settings.catalogAuditMemoryMode) ? settings.catalogAuditMemoryMode : 'off';
  const memoryDays = Math.max(1, Math.floor(settings.catalogAuditMemoryDays ?? 28));
  summary.memoryMode = memoryMode;
  const hashes = new Map(); // group key -> hash, for the groups shown (or skipped) this run
  const answered = new Set(); // group keys the model really answered
  const wouldSkip = new Set(); // dry-run: remembered groups that were asked anyway
  const appliedIn = new Set(); // group keys with an applied action this run
  const tally = (verdict, status, gate) => {
    summary.statuses[status] = (summary.statuses[status] || 0) + 1;
    summary.actions[verdict.action.type] = (summary.actions[verdict.action.type] || 0) + 1;
    if (gate) summary.gates[gate] = (summary.gates[gate] || 0) + 1;
  };
  const changed = new Set();
  let applied = 0;
  // One request, waiting out an unavailable model.
  const waitOut = async (ask) => {
    for (let timeouts = 0; ;) {
      try {
        return await ask();
      } catch (error) {
        if (!(error instanceof AiError) || error.kind !== 'unavailable' || isStopping()) throw error;
        if (error.attempts.some((a) => a.reason === 'timeout') && ++timeouts >= MAX_PACK_TIMEOUTS) {
          throw new AiError(error.message, { kind: 'failed', attempts: error.attempts, role: error.role });
        }
        const ms = Math.max(1000, error.retryAfterMs ?? 60000);
        if (summary.aiWaitMs + ms > AI_WAIT_MAX_MS) throw error;
        summary.aiWaitMs += ms;
        log('[worker] catalog audit run=' + runId + ' waiting ' + Math.ceil(ms / 1000) + 's for the model: ' + String(error.message).slice(0, 200));
        await sleep(ms, deps.signal);
        if (isStopping()) throw error;
      }
    }
  };
  /** `ask` each pack in turn. A refused or failed one is counted and skipped; a dead model ends the asking. */
  const askPacks = async (packs, ask) => {
    let failedRun = 0; // consecutive packs the AI module gave up on
    for (const pack of packs) {
      if (isStopping()) { summary.stopped = 'stopping'; break; }
      try {
        await waitOut(() => ask(pack));
        failedRun = 0;
      } catch (error) {
        if (error instanceof AiError && error.kind === 'content') { summary.refusedPacks += 1; failedRun = 0; continue; }
        if (error instanceof AiError && error.kind === 'unavailable') { summary.stopped = isStopping() ? 'stopping' : 'ai-unavailable'; break; }
        if (error instanceof AiError && error.kind === 'failed') {
          summary.failedPacks += 1;
          warn('[worker] catalog audit run=' + runId + ' pack failed: ' + String(error.message).slice(0, 200));
          if (++failedRun >= 3) { summary.stopped = 'ai-failed'; break; }
          continue;
        }
        throw error;
      }
    }
  };
  try {
    const startedAt = Date.now();
    const catalog = await loadCatalog(db, { isStopping });
    const hiddenTuples = await loadHiddenTuples(db);
    const { groups, counts, family, holderOf } = analyseCatalog(catalog, { providerIds: settings.providerTmdbMode === 'apply', hiddenTuples });
    summary.counts = counts;
    summary.groups = groups.length;
    if (isStopping()) summary.stopped = 'stopping'; // the catalog was read in part, maybe down to no group at all
    log('[worker] catalog audit run=' + runId + ' mode=' + mode + ' rows=' + catalog.length + ' groups=' + groups.length +
      ' loadMs=' + (Date.now() - startedAt));

    // Proposals: deterministic first, then the model for the groups that need judgement.
    const proposals = new Map(groups.map((g) => {
      const actions = deterministicActions(g, family);
      return [g.key, { actions, rules: actions.length, model: null }];
    }));
    const modelGroups = groups.filter(needsModel);
    summary.modelGroups = modelGroups.length;
    const ai = deps.ai ?? getAi();
    let facts = new Map();
    let tmdb = null;
    if (modelGroups.length && ai.available('DEDUPE')) {
      await ai.ready();
      tmdb = deps.tmdb ?? (settings.tmdbEnabled && settings.tmdbApiKey ? createTmdbClient({ concurrency: 2 }) : null);
      if (tmdb) facts = await fetchFacts(modelGroups, tmdb, isStopping);
      let shaped = modelGroups.map((g) => groupForModel(g, facts));
      if (memoryMode !== 'off') {
        for (const g of shaped) hashes.set(g.key, groupHash(g));
        let fresh = new Set();
        try {
          fresh = new Set((await db.query(MEMORY_SQL.fresh, [memoryDays])).rows.map((r) => r.group_hash));
        } catch (error) { warn('[worker] catalog audit memory unreadable: ' + String(error.message).slice(0, 200)); }
        const remembered = shaped.filter((g) => fresh.has(hashes.get(g.key)));
        if (memoryMode === 'apply') { summary.memorySkipped = remembered.length; shaped = shaped.filter((g) => !fresh.has(hashes.get(g.key))); }
        else { summary.memoryWouldSkip = remembered.length; for (const g of remembered) wouldSkip.add(g.key); }
      }
      const packs = packGroups(shaped, { maxGroups: settings.catalogAuditBatch, maxTokens: settings.catalogAuditBatchTokens });
      await askPacks(packs, async (pack) => {
        const { proposals: answer, model } = await proposeBatch(ai, pack, { signal: deps.signal });
        summary.requests += 1;
        summary.model = model;
        for (const [key, actions] of answer) {
          const entry = proposals.get(key);
          // Deterministic fixes first (a refused model action then cannot hold them back), the model's after, minus duplicates.
          const seen = new Set(entry.actions.map(actionKey));
          entry.actions = [...entry.actions, ...actions.filter((a) => !seen.has(actionKey(a)))];
          entry.model = model;
          entry.modelActions = actions.length;
          answered.add(key);
        }
      });
    } else if (modelGroups.length) {
      summary.stopped = 'ai-off';
    }

    // The second look: outside the lock, for it fetches records and may wait for the model.
    const stateOf = (rows) => createState(rows, { facts, holderOf, family });
    const look = await secondLook(groups.map((group) => {
      const proposal = proposals.get(group.key);
      const wanted = proposal.actions.some((a) => CHECKED_ACTIONS.has(a.type));
      return { key: group.key, drafts: wanted ? draftsOf(stateOf(group.rows), proposal.actions, proposal.rules) : [] };
    }), { ai, providers: deps.providers ?? new Map(), tmdb, askPacks, signal: deps.signal, isStopping });
    summary.check = look.stats;
    // A provider or TMDB that did not answer leaves the run as empty as a dead model does: not a week to call good.
    if (look.stats.unanswered * 2 > look.stats.cases) summary.stopped ??= 'check-unanswered';

    // Remember a group the model answered once nothing came of it: no valid action ('none'), or only
    // actions the pure gate refused ('blocked'). Anything applied, failed, dry-run or cut short is not a settled "nothing".
    const remember = async (group, proposal, results) => {
      if (memoryMode === 'off' || !answered.has(group.key) || !hashes.has(group.key)) return;
      if (results.some((r) => r.status !== 'blocked' || r.gate === 'earlier-action-failed' || UNSETTLED_GATES.has(r.gate))) return;
      const outcome = proposal.modelActions === 0 ? 'none' : 'blocked';
      try {
        await db.query(MEMORY_SQL.upsert,
        [hashes.get(group.key), group.key, outcome, runId]);
        summary.memoryRemembered += 1;
      } catch (error) { warn('[worker] catalog audit memory not saved: ' + String(error.message).slice(0, 200)); }
    };

    // Gate and record (apply mode writes under the lock; each group is re-read first).
    for (const group of groups) {
      if (isStopping()) { summary.stopped = 'stopping'; break; }
      const proposal = proposals.get(group.key);
      if (!proposal.actions.length) { await remember(group, proposal, []); continue; }
      if (mode !== 'apply') {
        const results = [];
        for (const verdict of gateProposal(stateOf(group.rows), proposal.actions, proposal.rules, look.verify(group.key))) {
          const status = verdict.ok ? 'dry-run' : 'blocked';
          results.push({ status, gate: verdict.gate });
          tally(verdict, status, verdict.gate);
          await recordAction(db, runId, group, verdict, { status, gate: verdict.gate, model: proposal.model });
        }
        await remember(group, proposal, results);
        continue;
      }
      const results = [];
      await lock.run(async () => {
        const fresh = (await loadRows(db, group.rows.map((r) => r.id))).filter((r) => r.catalog_state === 'ready');
        let broken = false;
        for (const verdict of gateProposal(stateOf(fresh), proposal.actions, proposal.rules, look.verify(group.key))) {
          let outcome;
          if (!verdict.ok) outcome = { status: 'blocked', gate: verdict.gate };
          else if (broken) outcome = { status: 'blocked', gate: 'earlier-action-failed' };
          else if (applied >= settings.catalogAuditMaxActions) outcome = { status: 'dry-run', gate: 'over-cap' };
          else {
            outcome = withCheck(await applyAuditAction(verdict, { ...deps, runId }), verdict);
            if (outcome.status === 'applied') { applied += 1; appliedIn.add(group.key); for (const slug of outcome.slugs || []) changed.add(slug); }
            // the state the next action was gated on did not happen
            if (outcome.status !== 'applied') broken = true;
          }
          results.push({ status: outcome.status, gate: outcome.gate });
          tally(verdict, outcome.status, outcome.gate);
          await recordAction(db, runId, group, verdict, { ...outcome, model: proposal.model });
        }
      });
      await remember(group, proposal, results);
      if (changed.size >= 50 && deps.onChanged) { await flush(deps, changed, log); }
    }
    if (deps.onChanged) await flush(deps, changed, log);
    if (memoryMode !== 'off') {
      summary.memoryWouldSkipApplied = [...wouldSkip].filter((key) => appliedIn.has(key)).length;
      await db.query(MEMORY_SQL.prune, [2 * memoryDays])
        .catch((error) => warn('[worker] catalog audit memory prune failed: ' + String(error.message).slice(0, 200)));
    }
    // A shutdown is not a finished run: 'failed' lets runDue redo the slot after the restart (deploys stop the worker).
    const status = summary.stopped === 'stopping' ? 'failed' : summary.stopped ? 'partial' : 'done';
    await db.query('UPDATE catalog_audit_runs SET status=$2, finished_at=now(), groups=$3, summary=$4::jsonb, error=$5 WHERE id=$1',
      [runId, status, summary.groups, JSON.stringify(summary), status === 'failed' ? 'interrupted' : null]);
    log('[worker] catalog audit run=' + runId + ' ' + status + ' statuses=' + JSON.stringify(summary.statuses) +
      ' requests=' + summary.requests + (summary.refusedPacks || summary.failedPacks ? ' refusedPacks=' + summary.refusedPacks + ' failedPacks=' + summary.failedPacks : '') + (summary.aiWaitMs ? ' aiWaitMs=' + summary.aiWaitMs : '') + (summary.stopped ? ' stopped=' + summary.stopped : '') +
      (summary.check.cases ? ' check=' + JSON.stringify(summary.check) : '') +
      (memoryMode !== 'off' ? ' memory=' + memoryMode + ' memorySkipped=' + summary.memorySkipped + ' memoryWouldSkip=' + summary.memoryWouldSkip +
        ' memoryWouldSkipApplied=' + summary.memoryWouldSkipApplied + ' memoryRemembered=' + summary.memoryRemembered : ''));
    return { runId, status, summary };
  } catch (error) {
    await db.query("UPDATE catalog_audit_runs SET status='failed', finished_at=now(), summary=$2::jsonb, error=$3 WHERE id=$1",
      [runId, JSON.stringify(summary), String(error.message).slice(0, 500)]).catch(() => {});
    throw error;
  }
}

/**
 * Apply one group's recorded, not yet applied actions (`dry-run`, e.g. over the run cap) of its latest
 * run, re-gated on the current rows and given the second look; stops at the first action that does not apply. Used by
 * scripts/catalog-audit-apply.mjs. deps: { db, ai, tmdb, providers, upsert, lock }. Returns `{ results, slugs }`.
 */
export async function applyRecordedGroup(groupKey, deps = {}) {
  const db = deps.db ?? pool;
  const recorded = (await db.query(
    'SELECT * FROM catalog_audit_actions WHERE group_key=$1 AND run_id=(SELECT max(run_id) FROM catalog_audit_actions WHERE group_key=$1) ' +
    "AND status='dry-run' ORDER BY id", [groupKey])).rows;
  if (!recorded.length) return { results: [], slugs: [] };
  const catalog = await loadCatalog(db);
  const hiddenTuples = await loadHiddenTuples(db);
  const { family, holderOf } = analyseCatalog(catalog, { providerIds: (deps.config ?? config).providerTmdbMode === 'apply', hiddenTuples });
  const slugs = new Set(recorded.flatMap((a) => a.slugs || []));
  const ids = new Set(recorded.map((a) => a.params.movieId).filter(Boolean));
  const rows = catalog.filter((r) => ids.has(r.id) || slugs.has(r.canonical_slug));
  const facts = deps.tmdb ? await fetchFacts([{ rows }], deps.tmdb, () => false) : new Map();
  const actions = recorded.map((a) => ({ type: a.action, ...a.params, reason: a.reason }));
  const stateOf = (now) => createState(now, { facts, holderOf, family });
  const askPacks = async (packs, ask) => { for (const pack of packs) await ask(pack); };
  const look = await secondLook([{ key: groupKey, drafts: draftsOf(stateOf(rows), actions, 0) }],
    { ai: deps.ai ?? getAi(), providers: deps.providers, tmdb: deps.tmdb, askPacks });
  const results = [];
  const changed = new Set();
  await (deps.lock ?? catalogLock).run(async () => {
    // Read again: the providers and the model took their time, and a sync may have passed.
    const fresh = (await loadRows(db, rows.map((r) => r.id))).filter((r) => r.catalog_state === 'ready');
    const verdicts = gateProposal(stateOf(fresh), actions, 0, look.verify(groupKey));
    let broken = false;
    let waiting = false;
    for (const [i, verdict] of verdicts.entries()) {
      // No answer, no decision: this one and what was built on it stay recorded for the next try.
      waiting ||= !verdict.ok && UNSETTLED_GATES.has(verdict.gate);
      if (waiting) { results.push({ id: Number(recorded[i].id), action: verdict.action.type, status: 'dry-run', gate: verdict.gate ?? null }); continue; }
      let outcome;
      if (!verdict.ok) outcome = { status: 'blocked', gate: verdict.gate };
      else if (broken) outcome = { status: 'blocked', gate: 'earlier-action-failed' };
      else outcome = withCheck(await applyAuditAction(verdict, { ...deps, runId: recorded[i].run_id }), verdict);
      if (outcome.status !== 'applied') broken = true;
      for (const slug of outcome.slugs || []) changed.add(slug);
      await db.query('UPDATE catalog_audit_actions SET status=$2, gate=$3, before=$4::jsonb, after=$5::jsonb, slugs=$6, identity_change_id=$7 WHERE id=$1',
        [recorded[i].id, outcome.status, outcome.gate ?? null, JSON.stringify(outcome.before ?? null), JSON.stringify(outcome.after ?? verdict.detail ?? null),
          outcome.slugs?.length ? outcome.slugs : recorded[i].slugs, outcome.identityChangeId ?? null]);
      results.push({ id: Number(recorded[i].id), action: verdict.action.type, status: outcome.status, gate: outcome.gate ?? null });
    }
  });
  return { results, slugs: [...changed] };
}

async function flush(deps, changed, log) {
  if (!changed.size) return;
  const slugs = [...changed];
  changed.clear();
  await Promise.resolve(deps.onChanged(slugs)).catch((error) => log('[worker] catalog audit invalidation failed: ' + error.message));
}

// ---- loop ----------------------------------------------------------------------------------

/**
 * Runs until `signal` aborts: at start (catch-up) and at each weekly slot, one run when due.
 * Sleeps at most an hour at a time so a changed clock or a long outage is noticed.
 * `onAsk(error | null)` hears every hour whether the database could say if a run is due. `onTurn(error | null, after)`
 * hears only a run: finished, failed, or given up on the model; `after` 1 asks to be told at once, because that one is
 * not tried again before the next slot. An idle hour says nothing about the last run: it may be a week given up.
 */
export async function runCatalogAuditLoop(options = {}) {
  const { signal, onTurn = () => {}, onAsk = () => {}, sleep = waitFor } = options;
  const settings = options.config ?? config;
  const warn = options.warn ?? ((message) => console.warn(message));
  const now = options.now ?? (() => Date.now());
  let failures = 0;
  while (!signal?.aborted) {
    let delay = HOUR_MS;
    let due = false;
    try {
      if (settings.catalogAuditMode !== 'off') {
        due = await runDue(now(), { db: options.db, settings });
        onAsk(null);
      }
      if (due) {
        const { status, summary } = await runCatalogAudit({ ...options, isStopping: () => Boolean(signal?.aborted) });
        // Silent: a shutdown ('stopping', redone after the restart) and no model configured ('ai-off', a setting).
        if (!summary.stopped) onTurn(null);
        else if (status === 'partial' && summary.stopped !== 'ai-off') onTurn(new Error((summary.stopped === 'check-unanswered' ? 'thẩm tra không có câu trả lời cho phần lớn đề xuất' : 'model không dùng được') + ', lượt tuần này bỏ dở (' + summary.stopped + ')'), 1);
      }
      failures = 0;
      delay = Math.min(HOUR_MS, Math.max(60000, nextSlot(now(), settings.catalogAuditDay, settings.catalogAuditHour) - now()));
    } catch (error) {
      failures += 1;
      (due ? onTurn : onAsk)(error);
      delay = retryDelayMs(failures, 5 * 60000, HOUR_MS);
      warn('[worker] catalog audit failed: ' + String(error.message).slice(0, 200));
    }
    await sleep(delay, signal);
  }
}
