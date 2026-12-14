import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildListSnapshots,
  createSnapshotScheduler,
  discardSnapshotMeta,
  listSnapshotName,
  parseSnapshotMeta,
  ratingSnapshotName,
  readSnapshotPage,
  refreshSearchIndex,
  resetSearchIndex,
  searchIndexState,
  searchSnapshotPage,
  setListSnapshotEnabled,
  SNAPSHOT_MAX_AGE_MS,
  SNAPSHOT_META_KEY,
  snapshotKey
} from '../src/listSnapshot.js';

// src/listSnapshot.js without Valkey or Postgres: a fake client that records every MULTI.
// The real swap script, real Valkey and the SQL equivalence are in list-snapshot-db.test.js.

const NOW = 1_800_000_000_000;
const tick = () => new Promise((resolve) => setImmediate(resolve));

function meta(overrides = {}) {
  return JSON.stringify({ gen: 100, builtAt: NOW - 1000, counts: {}, searchHash: 'h1', ...overrides });
}

/** Strings and lists in a Map; `multi()` replies like node-redis (RESP2) and records its commands. */
function fakeValkey({ strings = {}, lists = {}, failExec = false } = {}) {
  const state = { strings: new Map(Object.entries(strings)), lists: new Map(Object.entries(lists)) };
  const multis = [];
  const gets = [];
  const run = ([op, key, a, b]) => {
    if (op === 'get') return state.strings.has(key) ? state.strings.get(key) : null;
    if (op === 'lLen') return (state.lists.get(key) || []).length;
    if (op === 'lRange') {
      const list = state.lists.get(key) || [];
      return list.slice(a, b + 1);
    }
    throw new Error('unexpected ' + op);
  };
  return {
    state,
    multis,
    gets,
    async get(key) {
      gets.push(key);
      if (failExec) throw new Error('valkey down');
      return run(['get', key]);
    },
    multi() {
      const ops = [];
      const builder = {
        get: (key) => { ops.push(['get', key]); return builder; },
        lLen: (key) => { ops.push(['lLen', key]); return builder; },
        lRange: (key, start, stop) => { ops.push(['lRange', key, start, stop]); return builder; },
        async exec() {
          multis.push(ops);
          if (failExec) throw Object.assign(new Error('MultiErrorReply'), { name: 'MultiErrorReply' });
          return ops.map(run);
        }
      };
      return builder;
    }
  };
}

const ids = (count, prefix = 'id') => Array.from({ length: count }, (_, i) => prefix + String(i + 1).padStart(3, '0'));

test('listSnapshotName: own LIST_TYPE_FILTERS keys only; anything else is the unfiltered list', () => {
  assert.equal(listSnapshotName('phim-le'), 'list:phim-le');
  assert.equal(listSnapshotName('tv-shows'), 'list:tv-shows');
  for (const type of ['phim-moi-cap-nhat', 'nope', undefined, 'constructor', '__proto__', '']) {
    assert.equal(listSnapshotName(type), 'list:phim-moi-cap-nhat', String(type));
  }
  assert.equal(ratingSnapshotName('phim-bo'), 'rating:phim-bo');
  assert.equal(snapshotKey('list:phim-le'), 'catalog:snapshot:list:phim-le');
});

test('parseSnapshotMeta: rejects missing, broken and incomplete meta', () => {
  assert.equal(parseSnapshotMeta(null), null);
  assert.equal(parseSnapshotMeta('{oops'), null);
  assert.equal(parseSnapshotMeta('"x"'), null);
  assert.equal(parseSnapshotMeta(JSON.stringify({ gen: 1, counts: {} })), null);
  assert.equal(parseSnapshotMeta(JSON.stringify({ gen: 1, builtAt: 2 })), null);
  assert.deepEqual(parseSnapshotMeta(meta()).counts, {});
});

test('readSnapshotPage: meta, LLEN and LRANGE in one MULTI; page math like the SQL', async () => {
  const key = snapshotKey('list:phim-le');
  const client = fakeValkey({ strings: { [SNAPSHOT_META_KEY]: meta({ counts: { 'list:phim-le': 50 } }) }, lists: { [key]: ids(50) } });
  const page2 = await readSnapshotPage('list:phim-le', 2, 24, { client, now: () => NOW });
  assert.deepEqual(page2, { ids: ids(50).slice(24, 48), page: 2, totalItems: 50, totalPages: 3 });
  assert.equal(client.multis.length, 1);
  assert.deepEqual(client.multis[0], [['get', SNAPSHOT_META_KEY], ['lLen', key], ['lRange', key, 24, 47]]);
  const last = await readSnapshotPage('list:phim-le', 3, 24, { client, now: () => NOW });
  assert.deepEqual(last.ids, ids(50).slice(48));
});

test('readSnapshotPage: a page past the end runs a second full MULTI for the last page', async () => {
  const key = snapshotKey('rating:phim-bo');
  const client = fakeValkey({ strings: { [SNAPSHOT_META_KEY]: meta({ counts: { 'rating:phim-bo': 40 } }) }, lists: { [key]: ids(40) } });
  const result = await readSnapshotPage('rating:phim-bo', 9, 16, { client, now: () => NOW });
  assert.deepEqual(result, { ids: ids(40).slice(32), page: 3, totalItems: 40, totalPages: 3 });
  assert.equal(client.multis.length, 2);
  assert.deepEqual(client.multis[1], [['get', SNAPSHOT_META_KEY], ['lLen', key], ['lRange', key, 32, 47]]);
});

test('readSnapshotPage: list shrinking between the two rounds falls back to SQL', async () => {
  const key = snapshotKey('list:phim-le');
  const client = fakeValkey({ strings: { [SNAPSHOT_META_KEY]: meta({ counts: { 'list:phim-le': 60 } }) }, lists: { [key]: ids(60) } });
  const multi = client.multi.bind(client);
  let calls = 0;
  client.multi = () => {
    calls += 1;
    if (calls === 2) client.state.lists.set(key, ids(10)); // a swap between the rounds
    return multi();
  };
  assert.equal(await readSnapshotPage('list:phim-le', 5, 24, { client, now: () => NOW }), null);
});

test('readSnapshotPage: counts 0 is an empty page without SQL; LLEN 0 with counts > 0 is SQL', async () => {
  const client = fakeValkey({ strings: { [SNAPSHOT_META_KEY]: meta({ counts: { 'rating:tv-shows': 0, 'list:phim-le': 12 } }) } });
  assert.deepEqual(await readSnapshotPage('rating:tv-shows', 4, 24, { client, now: () => NOW }), { ids: [], page: 1, totalItems: 0, totalPages: 1 });
  assert.equal(await readSnapshotPage('list:phim-le', 1, 24, { client, now: () => NOW }), null, 'key gone');
  assert.equal(await readSnapshotPage('list:hoat-hinh', 1, 24, { client, now: () => NOW }), null, 'name missing from counts');
});

test('readSnapshotPage: no meta, broken meta, Valkey error, disabled -> null (SQL)', async () => {
  const key = snapshotKey('list:phim-le');
  assert.equal(await readSnapshotPage('list:phim-le', 1, 24, { client: fakeValkey({ lists: { [key]: ids(3) } }), now: () => NOW }), null);
  assert.equal(await readSnapshotPage('list:phim-le', 1, 24, {
    client: fakeValkey({ strings: { [SNAPSHOT_META_KEY]: '{broken' }, lists: { [key]: ids(3) } }), now: () => NOW
  }), null);
  assert.equal(await readSnapshotPage('list:phim-le', 1, 24, { client: fakeValkey({ failExec: true }), now: () => NOW }), null);
  const unavailable = { multi() { throw new Error('valkey unavailable'); } };
  assert.equal(await readSnapshotPage('list:phim-le', 1, 24, { client: unavailable, now: () => NOW }), null);
  const healthy = fakeValkey({ strings: { [SNAPSHOT_META_KEY]: meta({ counts: { 'list:phim-le': 3 } }) }, lists: { [key]: ids(3) } });
  setListSnapshotEnabled(false);
  try {
    assert.equal(await readSnapshotPage('list:phim-le', 1, 24, { client: healthy, now: () => NOW }), null);
    assert.equal(healthy.multis.length, 0);
  } finally {
    setListSnapshotEnabled(true);
  }
  assert.equal((await readSnapshotPage('list:phim-le', 1, 24, { client: healthy, now: () => NOW })).totalItems, 3);
});

test('readSnapshotPage: a snapshot older than SNAPSHOT_MAX_AGE_MS goes to SQL with one warning per gen', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const key = snapshotKey('list:phim-le');
  const old = (gen) => fakeValkey({
    strings: { [SNAPSHOT_META_KEY]: meta({ gen, builtAt: NOW - SNAPSHOT_MAX_AGE_MS - 1000, counts: { 'list:phim-le': 3 } }) },
    lists: { [key]: ids(3) }
  });
  assert.equal(await readSnapshotPage('list:phim-le', 1, 24, { client: old(7001), now: () => NOW }), null);
  assert.equal(await readSnapshotPage('list:phim-le', 2, 24, { client: old(7001), now: () => NOW }), null);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /list snapshot stale gen=7001 age=\d+s → SQL/);
  await readSnapshotPage('list:phim-le', 1, 24, { client: old(7002), now: () => NOW });
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(SNAPSHOT_MAX_AGE_MS, 50 * 60 * 1000, 'sync interval 15 min + heartbeat TTL 35 min');
});

// ---- scheduler ------------------------------------------------------------------------------------

function controlledBuild() {
  const runs = [];
  const build = () => new Promise((resolve, reject) => runs.push({ resolve, reject }));
  return { runs, build };
}

test('scheduler: a request during build #1 resolves only after build #2; waiters share #2', async () => {
  const { runs, build } = controlledBuild();
  const request = createSnapshotScheduler({ build });
  const first = request();
  await tick();
  assert.equal(runs.length, 1);
  let secondDone = false;
  const second = request().then((value) => { secondDone = true; return value; });
  const third = request();
  await tick();
  assert.equal(runs.length, 1, 'no second build while the first runs');
  runs[0].resolve('one');
  assert.equal(await first, 'one');
  await tick();
  assert.equal(runs.length, 2, 'the queued build starts when the first ends');
  assert.equal(secondDone, false, 'not resolved by the build that was already running');
  runs[1].resolve('two');
  assert.equal(await second, 'two');
  assert.equal(await third, 'two');
  const fourth = request();
  await tick();
  assert.equal(runs.length, 3, 'idle again: a new request starts at once');
  runs[2].resolve('three');
  assert.equal(await fourth, 'three');
});

test('scheduler: minGapMs delays the next start; a smaller gap from a later waiter pulls it in', async () => {
  const { runs, build } = controlledBuild();
  let clock = 0;
  const timers = [];
  const request = createSnapshotScheduler({
    build,
    now: () => clock,
    setTimer: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timer.cleared = true; }
  });
  const first = request({ minGapMs: 30000 });
  await tick();
  assert.equal(runs.length, 1, 'nothing ran before: no wait');
  runs[0].resolve(true);
  await first;
  clock = 5000;
  const gapped = request({ minGapMs: 30000 });
  await tick();
  assert.equal(runs.length, 1);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 25000, 'starts 30 s after the previous start');
  clock = 30000;
  timers[0].fn();
  await tick();
  assert.equal(runs.length, 2);
  runs[1].resolve(true);
  assert.equal(await gapped, true);

  clock = 31000;
  const offCycle = request({ minGapMs: 30000 });
  await tick();
  assert.equal(timers.length, 2);
  const inCycle = request({ minGapMs: 0 });
  await tick();
  assert.equal(timers[1].cleared, true, 'the 30 s wait is cancelled');
  assert.equal(runs.length, 3, 'a minGapMs 0 waiter starts the shared build now');
  runs[2].resolve(true);
  assert.equal(await offCycle, true);
  assert.equal(await inCycle, true);
});

test('scheduler: a failing build resolves false, logs, and never rejects', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const request = createSnapshotScheduler({ build: async () => { throw new Error('pg down'); } });
  assert.equal(await request(), false);
  assert.match(warn.mock.calls[0].arguments[0], /list snapshot failed: pg down/);
  const sync = createSnapshotScheduler({ build: () => { throw new Error('sync throw'); } });
  assert.equal(await sync(), false);
});

// ---- search index -----------------------------------------------------------------------------------

function searchStore({ gen = 1, builtAt = NOW - 1000, hash = 'h1', rows = [['a1', 'nha trang', ''], ['a2', 'ha noi', 'hanoi'], ['a3', 'sai gon', '']] } = {}) {
  return {
    [SNAPSHOT_META_KEY]: meta({ gen, builtAt, searchHash: hash, counts: { search: rows.length } }),
    [snapshotKey('search:ids')]: rows.map((row) => row[0]).join('\n'),
    [snapshotKey('search:titles')]: rows.map((row) => row[1]).join('\n'),
    [snapshotKey('search:origs')]: rows.map((row) => row[2]).join('\n')
  };
}

test('search index: loads, filters in list order, clamps pages; same hash never reloads', async () => {
  resetSearchIndex();
  const client = fakeValkey({ strings: searchStore() });
  await refreshSearchIndex({ client });
  assert.deepEqual(searchIndexState(), { gen: 1, builtAt: NOW - 1000, hash: 'h1', size: 3 });
  assert.deepEqual(searchSnapshotPage('ha', 1, 24, NOW), { ids: ['a1', 'a2'], page: 1, totalItems: 2, totalPages: 1 });
  assert.deepEqual(searchSnapshotPage('hanoi', 1, 24, NOW).ids, ['a2'], 'original title matches');
  assert.deepEqual(searchSnapshotPage('', 1, 24, NOW).ids, ['a1', 'a2', 'a3'], 'empty query matches every row');
  assert.deepEqual(searchSnapshotPage('zz', 1, 24, NOW), { ids: [], page: 1, totalItems: 0, totalPages: 1 });
  assert.deepEqual(searchSnapshotPage('a', 2, 2, NOW), { ids: ['a3'], page: 2, totalItems: 3, totalPages: 2 });
  assert.deepEqual(searchSnapshotPage('a', 9, 2, NOW).page, 2, 'past the end is the last page');
  assert.equal(client.multis.length, 1);

  // A new gen with the same hash (the AI loop rebuilt, titles unchanged): only builtAt moves.
  client.state.strings.set(SNAPSHOT_META_KEY, meta({ gen: 2, builtAt: NOW, searchHash: 'h1', counts: { search: 3 } }));
  await refreshSearchIndex({ client });
  assert.equal(client.multis.length, 1, 'no reload');
  assert.deepEqual(searchIndexState(), { gen: 2, builtAt: NOW, hash: 'h1', size: 3 });

  // Concurrent refreshes share one load.
  const store = searchStore({ gen: 3, hash: 'h2' });
  for (const [key, value] of Object.entries(store)) client.state.strings.set(key, value);
  await Promise.all([refreshSearchIndex({ client }), refreshSearchIndex({ client })]);
  assert.equal(client.multis.length, 2);
  assert.equal(searchIndexState().hash, 'h2');
});

test('search index: Valkey error keeps it, but its age still sends search to SQL', async (t) => {
  t.mock.method(console, 'warn', () => {});
  resetSearchIndex();
  await refreshSearchIndex({ client: fakeValkey({ strings: searchStore({ gen: 9001 }) }) });
  assert.ok(searchIndexState());
  await refreshSearchIndex({ client: fakeValkey({ failExec: true }) });
  assert.equal(searchIndexState().gen, 9001, 'kept through a Valkey error');
  assert.ok(searchSnapshotPage('ha', 1, 24, NOW));
  assert.equal(searchSnapshotPage('ha', 1, 24, NOW + SNAPSHOT_MAX_AGE_MS + 1), null, 'too old: SQL even with Valkey down');
});

test('search index: missing meta, missing column or mismatched lengths drop it; an empty catalog is empty', async () => {
  resetSearchIndex();
  const client = fakeValkey({ strings: searchStore() });
  await refreshSearchIndex({ client });
  client.state.strings.delete(SNAPSHOT_META_KEY);
  await refreshSearchIndex({ client });
  assert.equal(searchIndexState(), null);
  assert.equal(searchSnapshotPage('ha', 1, 24, NOW), null);

  const short = searchStore({ hash: 'h3' });
  short[snapshotKey('search:origs')] = 'only-one-line';
  await refreshSearchIndex({ client: fakeValkey({ strings: short }) });
  assert.equal(searchIndexState(), null, 'three arrays of different lengths');

  const missing = searchStore({ hash: 'h4' });
  delete missing[snapshotKey('search:titles')];
  await refreshSearchIndex({ client: fakeValkey({ strings: missing }) });
  assert.equal(searchIndexState(), null);

  await refreshSearchIndex({ client: fakeValkey({ strings: { [SNAPSHOT_META_KEY]: meta({ searchHash: 'e', counts: { search: 0 } }) } }) });
  assert.deepEqual(searchIndexState(), { gen: 100, builtAt: NOW - 1000, hash: 'e', size: 0 });
  assert.deepEqual(searchSnapshotPage('a', 3, 24, NOW), { ids: [], page: 1, totalItems: 0, totalPages: 1 });

  setListSnapshotEnabled(false);
  assert.equal(searchIndexState(), null, 'disabling drops the index');
  await refreshSearchIndex({ client });
  assert.equal(searchIndexState(), null, 'and keeps it unloaded');
  setListSnapshotEnabled(true);
});

// ---- build ------------------------------------------------------------------------------------------

/** A pg pool whose one client answers the build's queries from canned id lists. */
function fakePool({ fail = null } = {}) {
  const log = [];
  let released = null;
  const client = {
    async query(query) {
      const text = typeof query === 'string' ? query : query.text;
      const values = typeof query === 'string' ? [] : query.values;
      log.push(text);
      if (fail && text.includes(fail)) throw new Error('boom: ' + fail);
      if (text.startsWith('BEGIN') || text === 'ROLLBACK') return { rows: [] };
      if (text.includes('clock_timestamp')) return { rows: [{ gen: '1765700000000123' }] };
      if (text.includes('picked')) return { rows: ids(3, values[0] + '-r').map((id) => [id]) };
      if (text.includes('normalized_title')) {
        return { rows: [['m1', 'mot', ''], ['m2', 'hai\ndong', 'two'], ...ids(2498, 'x').map((id) => [id, 't', ''])] };
      }
      if (values?.[0] === 'tvshows') return { rows: [] };
      return { rows: ids(4, values[0] + '-').map((id) => [id]) };
    },
    release(error) { released = { error: error || null }; }
  };
  return { log, client, get released() { return released; }, connect: async () => client };
}

function fakeWriter({ evalReply = 1, evalError = null } = {}) {
  const pipeline = [];
  const evals = [];
  const deleted = [];
  return {
    pipeline,
    evals,
    deleted,
    multi() {
      const builder = {
        set: (...args) => { pipeline.push(['set', ...args]); return builder; },
        rPush: (...args) => { pipeline.push(['rPush', ...args]); return builder; },
        expire: (...args) => { pipeline.push(['expire', ...args]); return builder; },
        execAsPipeline: async () => []
      };
      return builder;
    },
    async sendCommand(args) {
      evals.push(args);
      if (evalError) throw evalError;
      return evalReply;
    },
    async del(keys) { deleted.push(...keys); return keys.length; }
  };
}

test('buildListSnapshots: one REPEATABLE READ pass, batched temp writes, one swap with every pair', async (t) => {
  const logged = t.mock.method(console, 'log', () => {});
  const pool = fakePool();
  const valkey = fakeWriter();
  const result = await buildListSnapshots({ pool, valkey });
  assert.equal(result.outcome, 1);
  assert.equal(result.gen, 1765700000000123);
  assert.equal(pool.log[0], 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  assert.match(pool.log[1], /clock_timestamp/, 'gen is the first statement of the snapshot');
  assert.equal(pool.log.at(-1), 'ROLLBACK');
  assert.deepEqual(pool.released, { error: null });
  assert.deepEqual(result.counts, {
    search: 2500,
    'list:phim-moi-cap-nhat': 2500,
    'list:phim-le': 4,
    'list:phim-bo': 4,
    'list:hoat-hinh': 4,
    'list:tv-shows': 0,
    'rating:phim-le': 3,
    'rating:phim-bo': 3,
    'rating:tv-shows': 3
  });

  // 2500 ids: three RPUSH batches of at most 1000, the TTL right after the first one.
  const allOps = valkey.pipeline.filter((op) => op[1].endsWith(':list:phim-moi-cap-nhat'));
  assert.deepEqual(allOps.map((op) => op[0]), ['rPush', 'expire', 'rPush', 'rPush']);
  assert.deepEqual(allOps.filter((op) => op[0] === 'rPush').map((op) => op[2].length), [1000, 1000, 500]);
  assert.equal(allOps[1][2], 600);
  assert.ok(!valkey.pipeline.some((op) => op[1].endsWith(':list:tv-shows')), 'an empty list writes nothing');
  const titles = valkey.pipeline.find((op) => op[0] === 'set' && op[1].endsWith(':search:titles'));
  assert.deepEqual(titles[3], { EX: 600 });
  assert.equal(titles[2].split('\n').length, 2500, 'a line break inside a title does not add an entry');
  assert.equal(titles[2].split('\n')[1], 'hai\u0000dong');

  const [command, script, numKeys, ...rest] = valkey.evals[0];
  assert.equal(command, 'EVAL');
  assert.match(script, /pcall\(cjson\.decode/);
  assert.equal(Number(numKeys), 1 + 2 * 11);
  const keys = rest.slice(0, Number(numKeys));
  const args = rest.slice(Number(numKeys));
  assert.equal(keys[0], SNAPSHOT_META_KEY);
  assert.ok(keys.slice(1).every((key, i) => (i % 2 === 0 ? key.startsWith('catalog:snapshot:tmp:') : !key.includes(':tmp:'))));
  assert.equal(args[0], '1765700000000123');
  const storedMeta = JSON.parse(args[1]);
  assert.equal(storedMeta.gen, 1765700000000123);
  assert.match(storedMeta.searchHash, /^[0-9a-f]{40}$/);
  assert.equal(args[2], '11');
  const tvShows = keys.indexOf(snapshotKey('list:tv-shows'));
  assert.deepEqual(args.slice(1 + tvShows, 3 + tvShows), ['L', '0'], 'the empty list is passed with n = 0');
  const idsPair = keys.indexOf(snapshotKey('search:ids'));
  assert.equal(args[1 + idsPair], 'S');
  assert.equal(Number(args[2 + idsPair]), Buffer.byteLength(valkey.pipeline.find((op) => op[1].endsWith(':search:ids'))[2]), 'STRLEN counts bytes');
  assert.match(logged.mock.calls.at(-1).arguments[0], /list snapshot gen=1765700000000123 ms=\d+ counts=search=2500,list:phim-moi-cap-nhat=2500/);
});

test('buildListSnapshots: refused swaps are logged; a Valkey failure removes the temp keys; a pg failure releases the client with the error', async (t) => {
  const logged = t.mock.method(console, 'log', () => {});
  const warned = t.mock.method(console, 'warn', () => {});
  assert.equal((await buildListSnapshots({ pool: fakePool(), valkey: fakeWriter({ evalReply: 0 }) })).outcome, 0);
  assert.match(logged.mock.calls.at(-1).arguments[0], /skipped: a newer snapshot/);
  assert.equal((await buildListSnapshots({ pool: fakePool(), valkey: fakeWriter({ evalReply: -1 }) })).outcome, -1);
  assert.match(warned.mock.calls.at(-1).arguments[0], /temp key was missing/);

  const broken = fakeWriter({ evalError: new Error('NOSCRIPT') });
  await assert.rejects(buildListSnapshots({ pool: fakePool(), valkey: broken }), /NOSCRIPT/);
  assert.equal(broken.deleted.length, 11);
  assert.ok(broken.deleted.every((key) => key.startsWith('catalog:snapshot:tmp:')));

  const failing = fakePool({ fail: 'picked' });
  await assert.rejects(buildListSnapshots({ pool: failing, valkey: fakeWriter() }), /boom: picked/);
  assert.equal(failing.log.at(-1), 'ROLLBACK');
  assert.match(failing.released.error.message, /boom/);
});

test('discardSnapshotMeta deletes only the meta key', async () => {
  const deleted = [];
  await discardSnapshotMeta({ valkey: { del: async (key) => { deleted.push(key); return 1; } } });
  assert.deepEqual(deleted, ['catalog:snapshot:meta']);
});
