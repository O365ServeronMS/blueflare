// Order snapshot of the catalog lists in Valkey, and the in-RAM search index the API builds from it.
//
// The worker (and the catalog scripts) build it: one REPEATABLE READ pass over Postgres reads the
// ordered ids of every list, every rating list and the search columns, writes them to temporary
// keys, and one Lua script swaps them in only when this read is newer than the stored one.
// Readers (`listCanonical`, `listByRating`, search) page through the snapshot and fetch only the
// page's rows by id; anything doubtful (no meta, too old, key gone, Valkey error) answers null and
// the caller runs its SQL. Keys live outside `response:v*`, so a cache version bump keeps them.
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { redis } from './cache.js';
import { config } from './config.js';
import { pool } from './db.js';
import {
  LIST_ORDER_SQL,
  LIST_TYPE_FILTERS,
  RATING_ORDER_SQL,
  RATING_SORT_TYPES,
  ratingPickedSql
} from './ratingSort.js';

export const SNAPSHOT_PREFIX = 'catalog:snapshot:';
export const SNAPSHOT_META_KEY = SNAPSHOT_PREFIX + 'meta';
// Two valid builds can be a whole cycle plus a slow cycle apart (workerLoop sleeps interval - elapsed,
// a cycle may run up to the heartbeat TTL): 15 + 35 = 50 min with the defaults.
export const SNAPSHOT_MAX_AGE_MS = config.syncIntervalMs + config.workerHeartbeatTtlSeconds * 1000;
export const SEARCH_POLL_MS = 5000;
const ALL_TYPE = 'phim-moi-cap-nhat';
const SEARCH_PARTS = Object.freeze(['ids', 'titles', 'origs']);
const PUSH_BATCH = 1000;
const TMP_TTL_SECONDS = 600;

const processTag = (() => {
  const entry = path.basename(process.argv[1] || '');
  if (entry === 'server.js') return 'api';
  if (entry === 'worker.js') return 'worker';
  return 'script';
})();

let enabled = true;
let warnedStaleGen = null;
let searchIndex = null;
let searchLoad = null;

/** Tests turn the snapshot off to exercise the plain SQL path. */
export function setListSnapshotEnabled(value) {
  enabled = Boolean(value);
  if (!enabled) searchIndex = null;
}

/** Own keys only: an unknown, undefined or inherited (`constructor`) type is the unfiltered list. */
export function listSnapshotName(type) {
  return 'list:' + (Object.hasOwn(LIST_TYPE_FILTERS, type) ? type : ALL_TYPE);
}

export function ratingSnapshotName(type) {
  return 'rating:' + type;
}

export const snapshotKey = (name) => SNAPSHOT_PREFIX + name;

/**
 * Drop the snapshot meta so every reader falls back to SQL until the next successful build (whose
 * swap then compares against generation 0). Used when a build that had to include a change failed.
 */
export async function discardSnapshotMeta(deps = {}) {
  const valkey = deps.valkey || await redis();
  await valkey.del(SNAPSHOT_META_KEY);
}

export function parseSnapshotMeta(raw) {
  if (typeof raw !== 'string') return null;
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!meta || typeof meta !== 'object') return null;
  if (!Number.isFinite(meta.gen) || !Number.isFinite(meta.builtAt)) return null;
  if (!meta.counts || typeof meta.counts !== 'object') return null;
  return meta;
}

function isFresh(gen, builtAt, now) {
  const age = now - builtAt;
  if (age <= SNAPSHOT_MAX_AGE_MS) return true;
  if (warnedStaleGen !== gen) {
    warnedStaleGen = gen;
    console.warn('[' + processTag + '] list snapshot stale gen=' + gen + ' age=' + Math.round(age / 1000) + 's → SQL');
  }
  return false;
}

// ---- read ---------------------------------------------------------------------------------------

async function readRound(client, key, page, limit) {
  const offset = (page - 1) * limit;
  // One MULTI: the length and the slice come from the same list, never across a swap.
  const [rawMeta, length, ids] = await client.multi()
    .get(SNAPSHOT_META_KEY)
    .lLen(key)
    .lRange(key, offset, offset + limit - 1)
    .exec();
  return { meta: parseSnapshotMeta(rawMeta), length: Number(length), ids, fetchedPage: page };
}

/** { ids, page, totalItems, totalPages }, { retryPage } when the page is past the end, or null. */
function pageFromRound(round, name, requestedPage, limit, now) {
  const { meta, length, ids, fetchedPage } = round;
  if (!meta || !isFresh(meta.gen, meta.builtAt, now)) return null;
  const expected = meta.counts[name];
  if (!Number.isInteger(expected) || expected < 0) return null;
  if (expected === 0) return { ids: [], page: 1, totalItems: 0, totalPages: 1 };
  // Valkey keeps no empty list: a zero length with a non-zero count means the key is gone.
  if (!(length > 0) || !Array.isArray(ids)) return null;
  const totalPages = Math.max(1, Math.ceil(length / limit));
  const page = Math.min(requestedPage, totalPages);
  if (page !== fetchedPage) return { retryPage: page };
  return { ids, page, totalItems: length, totalPages };
}

/**
 * One page of a snapshot list (`list:<type>` or `rating:<type>`), clamped like the SQL: a page
 * past the end is the last page. Null means "use SQL". `deps.client`/`deps.now` are for tests.
 */
export async function readSnapshotPage(name, requestedPage, limit, deps = {}) {
  if (!enabled) return null;
  const now = deps.now || Date.now;
  const key = snapshotKey(name);
  try {
    const client = deps.client || await redis();
    let result = pageFromRound(await readRound(client, key, requestedPage, limit), name, requestedPage, limit, now());
    if (result?.retryPage) {
      // Every value comes from this second round; if the list moved again in between, use SQL.
      result = pageFromRound(await readRound(client, key, result.retryPage, limit), name, requestedPage, limit, now());
      if (result?.retryPage) return null;
    }
    return result;
  } catch {
    // ValkeyUnavailable, MultiErrorReply, offline client: the SQL path answers instead.
    return null;
  }
}

// ---- search index (api process only) -------------------------------------------------------------

/**
 * Reload the in-RAM search index when the snapshot's search hash changed. Never throws. A Valkey
 * error keeps the current index (its age check still retires it); a missing or inconsistent
 * snapshot drops it, so search goes back to SQL.
 */
export function refreshSearchIndex(deps = {}) {
  if (!enabled) return Promise.resolve();
  if (searchLoad) return searchLoad;
  searchLoad = loadSearchIndex(deps).finally(() => { searchLoad = null; });
  return searchLoad;
}

async function loadSearchIndex(deps) {
  let client;
  let meta;
  try {
    client = deps.client || await redis();
    meta = parseSnapshotMeta(await client.get(SNAPSHOT_META_KEY));
  } catch {
    return;
  }
  if (!meta || !Number.isInteger(meta.counts.search)) {
    searchIndex = null;
    return;
  }
  if (searchIndex && typeof meta.searchHash === 'string' && searchIndex.hash === meta.searchHash) {
    // The AI loop rebuilds every minute or so without touching titles: keep the arrays.
    searchIndex = { ...searchIndex, gen: meta.gen, builtAt: meta.builtAt };
    return;
  }
  let replies;
  try {
    replies = await client.multi()
      .get(SNAPSHOT_META_KEY)
      .get(snapshotKey('search:ids'))
      .get(snapshotKey('search:titles'))
      .get(snapshotKey('search:origs'))
      .exec();
  } catch {
    return;
  }
  const fresh = parseSnapshotMeta(replies[0]);
  const count = fresh?.counts?.search;
  if (!fresh || !Number.isInteger(count) || count < 0) {
    searchIndex = null;
    return;
  }
  if (count === 0) {
    searchIndex = { gen: fresh.gen, builtAt: fresh.builtAt, hash: fresh.searchHash, ids: [], titles: [], origs: [] };
    return;
  }
  const columns = replies.slice(1);
  if (columns.some((value) => typeof value !== 'string')) {
    searchIndex = null;
    return;
  }
  const [ids, titles, origs] = columns.map((value) => value.split('\n'));
  if (ids.length !== count || titles.length !== count || origs.length !== count) {
    searchIndex = null;
    return;
  }
  searchIndex = { gen: fresh.gen, builtAt: fresh.builtAt, hash: fresh.searchHash, ids, titles, origs };
}

/** First load now, then a check every SEARCH_POLL_MS; unref'd, never on a request path. */
export function startSearchIndexPoller(intervalMs = SEARCH_POLL_MS) {
  const tick = () => {
    refreshSearchIndex().catch((error) => console.warn('[' + processTag + '] search index refresh failed: ' + error.message));
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function searchIndexState() {
  return searchIndex ? { gen: searchIndex.gen, builtAt: searchIndex.builtAt, hash: searchIndex.hash, size: searchIndex.ids.length } : null;
}

export function resetSearchIndex() {
  searchIndex = null;
}

/**
 * Search one page in RAM: `query` is normalizeTitle(keyword), which holds only letters, digits and
 * single spaces, so `includes` matches exactly what `LIKE '%query%'` matches. Rows keep the
 * unfiltered list order, the SQL ORDER BY. Null means "use SQL".
 */
export function searchSnapshotPage(query, requestedPage, limit, now = Date.now()) {
  const index = searchIndex;
  if (!enabled || !index) return null;
  if (!isFresh(index.gen, index.builtAt, now)) return null;
  const { titles, origs } = index;
  const matches = [];
  for (let i = 0; i < titles.length; i += 1) {
    if (titles[i].includes(query) || origs[i].includes(query)) matches.push(i);
  }
  const totalItems = matches.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / limit));
  const page = Math.min(requestedPage, totalPages);
  const ids = matches.slice((page - 1) * limit, page * limit).map((i) => index.ids[i]);
  return { ids, page, totalItems, totalPages };
}

// ---- build --------------------------------------------------------------------------------------

// A stored title with a line break would shift every later entry. `query` can contain neither
// '\n' nor NUL, so NUL matches exactly as the line break did.
const oneLine = (value) => String(value ?? '').replaceAll('\n', '\u0000');

const firstColumn = (result) => result.rows.map((row) => row[0]);

/** Every ordered list from one REPEATABLE READ snapshot of Postgres. */
async function readCatalogOrder(client) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  // The first statement fixes the snapshot; gen is its time in microseconds (< 2^53).
  const genResult = await client.query('SELECT (extract(epoch from clock_timestamp())*1e6)::bigint AS gen');
  const gen = Number(genResult.rows[0].gen);
  const builtAt = Date.now();
  const lists = {};
  // The unfiltered list and the search columns share one scan in the same order.
  const all = await client.query({
    text: "SELECT id, normalized_title, coalesce(normalized_original_title, '') FROM movies " +
      "WHERE catalog_state = 'ready' ORDER BY " + LIST_ORDER_SQL,
    rowMode: 'array'
  });
  lists[listSnapshotName(ALL_TYPE)] = firstColumn(all);
  for (const [type, [column, value]] of Object.entries(LIST_TYPE_FILTERS)) {
    const result = await client.query({
      text: "SELECT id FROM movies WHERE catalog_state = 'ready' AND " + column + ' = $1 ORDER BY ' + LIST_ORDER_SQL,
      values: [value],
      rowMode: 'array'
    });
    lists[listSnapshotName(type)] = firstColumn(result);
  }
  for (const type of RATING_SORT_TYPES) {
    const result = await client.query({
      text: ratingPickedSql(type) + 'SELECT id FROM picked ORDER BY ' + RATING_ORDER_SQL,
      values: [LIST_TYPE_FILTERS[type][1]],
      rowMode: 'array'
    });
    lists[ratingSnapshotName(type)] = firstColumn(result);
  }
  const search = {
    ids: all.rows.map((row) => row[0]).join('\n'),
    titles: all.rows.map((row) => oneLine(row[1])).join('\n'),
    origs: all.rows.map((row) => oneLine(row[2])).join('\n')
  };
  return { gen, builtAt, lists, search, searchCount: all.rows.length };
}

// Phase 1 only reads, so a refused swap leaves every real key and the meta untouched (Valkey does
// not roll back commands a failing script already ran). Phase 2 renames; RENAME carries the temp
// key's TTL, hence PERSIST. An empty list has no key in Valkey: its real key is deleted.
// KEYS: meta, then tmp/real pairs. ARGV: gen, meta JSON, pair count, then kind ('L'|'S') and n per pair.
export const SWAP_SCRIPT = `
local gen = tonumber(ARGV[1])
local count = tonumber(ARGV[3])
local function dropTemps()
  for i = 1, count do redis.call('DEL', KEYS[2 * i]) end
end
local current = 0
local raw = redis.call('GET', KEYS[1])
if raw then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' and tonumber(decoded.gen) then current = tonumber(decoded.gen) end
end
if gen <= current then
  dropTemps()
  return 0
end
for i = 1, count do
  local kind = ARGV[2 + 2 * i]
  local n = tonumber(ARGV[3 + 2 * i])
  if n > 0 then
    local have
    if kind == 'L' then have = redis.call('LLEN', KEYS[2 * i]) else have = redis.call('STRLEN', KEYS[2 * i]) end
    if have ~= n then
      dropTemps()
      return -1
    end
  end
end
for i = 1, count do
  local n = tonumber(ARGV[3 + 2 * i])
  if n > 0 then
    redis.call('RENAME', KEYS[2 * i], KEYS[2 * i + 1])
    redis.call('PERSIST', KEYS[2 * i + 1])
  else
    redis.call('DEL', KEYS[2 * i + 1])
  end
end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

/** Run the swap script: 1 swapped, 0 a newer snapshot is already in place, -1 a temp key was missing. */
export async function swapSnapshot(valkey, pairs, gen, metaJson) {
  const keys = [SNAPSHOT_META_KEY];
  const args = [String(gen), metaJson, String(pairs.length)];
  for (const pair of pairs) {
    keys.push(pair.tmp, pair.real);
    args.push(pair.kind, String(pair.n));
  }
  return Number(await valkey.sendCommand(['EVAL', SWAP_SCRIPT, String(keys.length), ...keys, ...args]));
}

function snapshotPairs(tmpPrefix, built) {
  const pairs = [];
  for (const [name, list] of Object.entries(built.lists)) {
    pairs.push({ name, kind: 'L', tmp: tmpPrefix + name, real: snapshotKey(name), n: list.length, list });
  }
  for (const part of SEARCH_PARTS) {
    const name = 'search:' + part;
    const value = built.search[part];
    // STRLEN counts bytes.
    pairs.push({ name, kind: 'S', tmp: tmpPrefix + name, real: snapshotKey(name), n: Buffer.byteLength(value), value });
  }
  return pairs;
}

async function writeTemps(valkey, pairs) {
  const pipeline = valkey.multi();
  for (const pair of pairs) {
    if (!pair.n) continue;
    if (pair.kind === 'S') {
      pipeline.set(pair.tmp, pair.value, { EX: TMP_TTL_SECONDS });
      continue;
    }
    for (let start = 0; start < pair.list.length; start += PUSH_BATCH) {
      pipeline.rPush(pair.tmp, pair.list.slice(start, start + PUSH_BATCH));
      // Right after the first batch: a crash mid-write never leaves a temp key without a TTL.
      if (start === 0) pipeline.expire(pair.tmp, TMP_TTL_SECONDS);
    }
  }
  await pipeline.execAsPipeline();
}

function formatCounts(counts) {
  return Object.entries(counts).map(([name, n]) => name + '=' + n).join(',');
}

/**
 * Read every list order from Postgres and swap it into Valkey. Resolves { outcome, gen, ms, counts }
 * (outcome as swapSnapshot); throws on a Postgres or Valkey error after removing its temp keys.
 */
export async function buildListSnapshots(deps = {}) {
  const db = deps.pool || pool;
  const started = Date.now();
  const client = await db.connect();
  let built;
  let failure;
  try {
    built = await readCatalogOrder(client);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    if (failure) client.release(failure);
    else client.release();
  }

  const valkey = deps.valkey || await redis();
  const pairs = snapshotPairs(SNAPSHOT_PREFIX + 'tmp:' + randomUUID() + ':', built);
  const counts = { search: built.searchCount };
  for (const pair of pairs) if (pair.kind === 'L') counts[pair.name] = pair.n;
  const searchHash = createHash('sha1')
    .update(built.search.ids).update('\u0001')
    .update(built.search.titles).update('\u0001')
    .update(built.search.origs)
    .digest('hex');
  const meta = JSON.stringify({ gen: built.gen, builtAt: built.builtAt, counts, searchHash });
  let outcome;
  try {
    await writeTemps(valkey, pairs);
    outcome = await swapSnapshot(valkey, pairs, built.gen, meta);
  } catch (error) {
    await valkey.del(pairs.map((pair) => pair.tmp)).catch(() => {});
    throw error;
  }
  const ms = Date.now() - started;
  const tag = '[' + processTag + '] list snapshot gen=' + built.gen + ' ms=' + ms;
  if (outcome === 1) console.log(tag + ' counts=' + formatCounts(counts));
  else if (outcome === 0) console.log(tag + ' skipped: a newer snapshot is already stored');
  else console.warn(tag + ' skipped: a temp key was missing before the swap (expired or evicted)');
  return { outcome, gen: built.gen, ms, counts };
}

/**
 * Single-flight per process. `request({ minGapMs })` resolves with the result of a build that
 * *starts after* the request: while one runs, the request waits for the next run, because the
 * running one may have read Postgres before the caller's change committed. Requests that arrive
 * while a run is queued share it. A run starts no sooner than the previous start + the smallest
 * minGapMs among its waiters. `build` errors resolve false (logged), never reject.
 */
export function createSnapshotScheduler({ build, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let running = false;
  let lastStartedAt = -Infinity;
  let queued = null;

  function launch() {
    const entry = queued;
    queued = null;
    running = true;
    lastStartedAt = now();
    Promise.resolve()
      .then(build)
      .catch((error) => {
        console.warn('[' + processTag + '] list snapshot failed: ' + (error?.message || error));
        return false;
      })
      .then((result) => {
        running = false;
        entry.resolve(result);
        schedule();
      });
  }

  function schedule() {
    if (running || !queued) return;
    if (queued.timer) {
      clearTimer(queued.timer);
      queued.timer = null;
    }
    const wait = lastStartedAt + queued.gapMs - now();
    if (wait <= 0) {
      launch();
      return;
    }
    queued.timer = setTimer(() => {
      if (queued) queued.timer = null;
      schedule();
    }, wait);
  }

  return function request({ minGapMs = 0 } = {}) {
    const gapMs = Math.max(0, Number(minGapMs) || 0);
    // schedule() may launch at once and clear `queued`: keep the entry's promise first.
    if (queued) {
      const { promise } = queued;
      if (gapMs < queued.gapMs) {
        queued.gapMs = gapMs;
        schedule();
      }
      return promise;
    }
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    queued = { promise, resolve, gapMs, timer: null };
    schedule();
    return promise;
  };
}

/**
 * The process-wide scheduler: resolves true when the stored snapshot is now at least as new as this
 * read (swapped, or a newer one already there), false otherwise.
 */
export const requestSnapshotBuild = createSnapshotScheduler({
  build: async () => (await buildListSnapshots()).outcome >= 0
});
