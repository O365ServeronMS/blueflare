import assert from 'node:assert/strict';
import test from 'node:test';
import { aiLoopEnabled, runTmdbMatchAiLoop, tmdbMatchAiTick } from '../src/tmdbMatchAiLoop.js';
import { AiError, createAi } from '../src/ai/index.js';
import { createQuotaLedger } from '../src/aiQuotaLedger.js';
import { createAlerts } from '../src/alerts.js';

const blockedFor = (message, retryAfterMs) => new AiError(message, { kind: 'unavailable', retryAfterMs });

const settings = (over = {}) => ({
  tmdbEnabled: true, tmdbApiKey: 't', tmdbMatchAiMode: 'dry-run',
  tmdbMatchAiLimit: 100, tmdbMatchAiRetryMs: 1, tmdbMatchAiErrorRetryMs: 1, tmdbMatchAiBatchMax: 3, tmdbMatchConcurrency: 2,
  tmdbMatchAiLoop: true, tmdbMatchAiLoopMs: 60000,tmdbMatchAiFreshMs: 1000, ...over
});
const movie = (n) => ({ id: 'id' + n, canonical_slug: 's' + n, title: 'Mây Họa Ánh Trăng', original_title: 'Moonlight Drawn By Clouds', year: 2016, media_type: 'tv', countries: [], actors: [], episode_total: '18', duration: '60' });
const detail = { id: 1, name: 'Moonlight Drawn By Clouds', original_name: 'Moonlight Drawn By Clouds', first_air_date: '2016-08-22', number_of_seasons: 1, number_of_episodes: 18, episode_run_time: [60] };
const client = (empty = false) => ({ get: async (path) => (path.startsWith('/search/') ? { results: empty ? [] : [{ id: 1, name: detail.name, first_air_date: '2016-08-22', vote_count: 5 }] } : detail) });
const picks = async () => new Map(Array.from({ length: 10 }, (_, i) => ['m' + i, { chosenId: 'tv:1', confidence: 0.9, reasons: [] }]));

/** AI module stand-in (role MATCH) that counts its requests. */
function fakeAi({ fail, available = true } = {}) {
  const state = { calls: 0 };
  return {
    state, available: () => available, ready: async () => {},
    json: async () => { if (fail) throw fail; state.calls += 1; return { value: await picks(), model: 'm', provider: 'fake', key: 'k1', usage: null }; }
  };
}

function harness({ lists = {}, config = {}, rotationFail, empty = false, aiAvailable = true } = {}) {
  const calls = [];
  const runs = [];
  const logs = [];
  const queues = { priority: [...(lists.priority ?? [])], all: [...(lists.all ?? [])] };
  const rotation = fakeAi({ fail: rotationFail, available: aiAvailable });
  const deps = {
    config: settings(config), ai: rotation, client: client(empty), state: {}, log: (m) => logs.push(m), warn: (m) => logs.push(m),
    now: () => 5_000_000,
    list: async (args) => { calls.push(args.scope); return (queues[args.scope] ?? []).splice(0, args.limit); },
    record: async (run) => { runs.push(run); }
  };
  return { deps, calls, runs, logs, rotation };
}

test('the loop flag defaults on and only an explicit false hands the pass back to the sync cycle', () => {
  assert.equal(aiLoopEnabled({}), true);
  assert.equal(aiLoopEnabled({ tmdbMatchAiLoop: true }), true);
  assert.equal(aiLoopEnabled({ tmdbMatchAiLoop: false }), false);
});

test('tick is off without AI, keys or mode', async () => {
  for (const config of [{ tmdbMatchAiMode: 'off' }, { noAi: true }]) {
    const h = harness({ config, aiAvailable: !config.noAi, lists: { priority: [movie(1)] } });
    assert.equal((await tmdbMatchAiTick(h.deps)).status, 'off');
    assert.deepEqual(h.calls, []);
  }
});

test('tick serves new films and retries (priority) before the backlog, one batch per tick', async () => {
  const h = harness({ lists: { priority: [movie(1), movie(2)], all: [movie(3)] } });
  const tick = await tmdbMatchAiTick(h.deps);
  assert.deepEqual([tick.status, tick.requests], ['worked', 1]);
  assert.deepEqual(h.calls, ['priority']);
  assert.deepEqual(h.runs.map((r) => r.movieId), ['id1', 'id2']);
  assert.equal(h.rotation.state.calls, 1);
});

test('tick falls through to the backlog once the priority scope is empty', async () => {
  const h = harness({ lists: { all: [movie(1)] } });
  const tick = await tmdbMatchAiTick(h.deps);
  assert.equal(tick.status, 'worked');
  assert.deepEqual(h.calls, ['priority', 'all']);
});

test('films that need no model are finished without a request and the tick keeps going until it makes one or the list is empty', async () => {
  const noCandidates = harness({ empty: true, lists: { priority: [movie(1), movie(2), movie(3), movie(4), movie(5)] } });
  const tick = await tmdbMatchAiTick(noCandidates.deps);
  assert.equal(tick.requests, 0);
  assert.equal(noCandidates.runs.length, 5);
  assert.deepEqual(noCandidates.calls.filter((c) => c === 'priority').length, 3, '3 + 2 listed, then an empty listing');
  assert.equal(noCandidates.rotation.state.calls, 0, 'no request spent');
});

test('a blocked AI module ends the tick with its retry time and records nothing', async () => {
  const h = harness({ rotationFail: blockedFor('quota', 90_000), lists: { priority: [movie(1)] } });
  const tick = await tmdbMatchAiTick(h.deps);
  assert.deepEqual([tick.status, tick.retryAfterMs], ['blocked', 90_000]);
  assert.equal(h.runs.length, 0);
});

test('apply mode: changed slugs reach onChanged', async () => {
  const h = harness({ config: { tmdbMatchAiMode: 'apply' }, lists: { priority: [movie(1)] } });
  h.deps.assign = async () => ({ action: 'merged', slugs: ['kk', 's1'] });
  const ctrl = new AbortController();
  const changed = [];
  await runTmdbMatchAiLoop({
    ...h.deps, signal: ctrl.signal, onChanged: (slugs) => changed.push(...slugs),
    sleep: async () => ctrl.abort()
  });
  assert.deepEqual(changed.sort(), ['kk', 's1']);
});

test('loop: wakes at the configured interval, idles slower, backs off after blocked, and logs a state change once', async () => {
  const h = harness({ rotationFail: blockedFor('blocked', 3_600_000), lists: { priority: [movie(1)] } });
  const ctrl = new AbortController();
  const delays = [];
  await runTmdbMatchAiLoop({
    ...h.deps, signal: ctrl.signal,
    sleep: async (ms) => { delays.push(ms); ctrl.abort(); }
  });
  assert.deepEqual(delays, [900_000], 'blocked: waits (capped at 15 min) instead of every minute');
  assert.equal(h.logs.filter((m) => /loop: blocked/.test(m)).length, 1);

  const idle = harness();
  const c2 = new AbortController();
  const d2 = [];
  await runTmdbMatchAiLoop({ ...idle.deps, signal: c2.signal, sleep: async (ms) => { d2.push(ms); c2.abort(); } });
  assert.deepEqual(d2, [300_000], 'empty backlog: 5x the interval');

  const busy = harness({ lists: { priority: [movie(1)] } });
  const c3 = new AbortController();
  const d3 = [];
  await runTmdbMatchAiLoop({ ...busy.deps, signal: c3.signal, sleep: async (ms) => { d3.push(ms); c3.abort(); } });
  assert.deepEqual(d3, [2_000], 'backlog left: short pause, the AI module spaces the requests');
});

test('loop: a failing tick is logged and retried with growing delay, never thrown', async () => {
  const h = harness({ lists: { priority: [movie(1)] } });
  h.deps.list = async () => { throw new Error('db down'); };
  const ctrl = new AbortController();
  const delays = [];
  await runTmdbMatchAiLoop({ ...h.deps, signal: ctrl.signal, sleep: async (ms) => { delays.push(ms); if (delays.length === 3) ctrl.abort(); } });
  assert.deepEqual(delays, [60_000, 120_000, 240_000]);
  assert.ok(h.logs.some((m) => /tick failed: db down/.test(m)));
});

test('loop: SIGTERM semantics - an aborted signal stops it at once, and mid-tick it finishes the current batch but starts no further sweep', async () => {
  const pre = harness({ lists: { priority: [movie(1)] } });
  const aborted = new AbortController();
  aborted.abort();
  await runTmdbMatchAiLoop({ ...pre.deps, signal: aborted.signal, sleep: async () => assert.fail('must not sleep') });
  assert.deepEqual(pre.calls, [], 'no tick after the abort');

  const mid = harness({ empty: true, lists: { priority: Array.from({ length: 20 }, (_, i) => movie(i + 1)) } });
  const ctrl = new AbortController();
  const baseList = mid.deps.list;
  mid.deps.list = async (args) => { const rows = await baseList(args); ctrl.abort(); return rows; }; // SIGTERM arrives while listing
  await runTmdbMatchAiLoop({ ...mid.deps, signal: ctrl.signal, sleep: async () => {} });
  assert.equal(mid.calls.length, 1, 'no second sweep after the stop request');
});

/** `turns` turns of the loop with the real AI module and the real alerts on one virtual clock; `reply(n)` answers the n-th model call. */
async function listen({ turns, reply, env = {}, tmdb = client(), films = Infinity, config = {} }) {
  let clock = Date.UTC(2026, 11, 24, 1);
  const now = () => clock;
  const wait = async (ms) => { clock += ms; };
  const quiet = () => {};
  const heard = [];
  const sent = [];
  let calls = 0;
  let listed = 0;
  const ai = createAi({
    env: { NINEROUTER_BASE_URL: 'http://9router.invalid/v1', NINEROUTER_API_KEY: 'k', ...env },
    ledger: createQuotaLedger({ now, warn: quiet }), now, sleep: wait, warn: quiet,
    transport: async () => reply(calls += 1)
  });
  const alerts = createAlerts({ send: async (text) => { sent.push(text); }, load: async () => null, save: async () => {}, orchestrator: 'internal', now, logger: { warn: quiet, error: quiet } });
  const ctrl = new AbortController();
  let turn = 0;
  await runTmdbMatchAiLoop({
    config: settings(config), ai, client: tmdb, state: {}, now, log: quiet, warn: quiet, record: async () => {}, signal: ctrl.signal,
    list: async ({ limit }) => Array.from({ length: Math.min(limit, 2, films - listed) }, () => movie(listed += 1)),
    onTurn: (error) => { heard.push(error ? 'failed' : 'worked'); alerts.loopTurn('tmdb-ai-match', 'Vòng AI ghép TMDB', error); },
    sleep: async (ms) => { await alerts.flush(); await wait(ms); if ((turn += 1) >= turns) ctrl.abort(); }
  });
  return { heard, sent, calls };
}
const http = (status, body = {}) => new Response(JSON.stringify(body), { status });
const answered = (content, usage) => http(200, { choices: [{ message: { content }, finish_reason: 'stop' }], ...(usage && { usage }) });
const ranked = JSON.stringify({ results: ['m0', 'm1'].map((id) => ({ id, chosenId: 'none', confidence: 0.9, reasons: [] })) });

test('alerts: a turn in which nothing worked because of the model or TMDB is heard; Telegram speaks at the third', async () => {
  const refuses = () => { throw new TypeError('fetch failed'); };
  for (const [label, options, detail] of [
    ['9router is down', { reply: refuses, turns: 5 }, /network error/],
    ['9router answers 500', { reply: () => http(500), turns: 4 }, /http 500/],
    ['the key is rejected', { reply: () => http(401), turns: 12 }, /http 401/],
    ['no answer is JSON', { reply: () => answered('xin lỗi'), turns: 3 }, /2 of 2 films failed/],
    ['TMDB is down', { reply: () => assert.fail('no model call'), tmdb: { get: async () => { throw new Error('TMDB HTTP 500'); } }, turns: 3 }, /100 of 100 films failed/]
  ]) {
    const { heard, sent } = await listen(options);
    assert.deepEqual([...new Set(heard)], ['failed'], label);
    assert.ok(heard.length >= 3, label + ': heard ' + heard.length);
    assert.equal(sent.length, 1, label);
    assert.match(sent[0], /⚠️ Vòng AI ghép TMDB lỗi 3 lượt liền/, label);
    assert.match(sent[0], detail, label);
  }
  const back = await listen({ reply: (call) => (call <= 3 ? refuses() : answered(ranked)), turns: 6 });
  assert.deepEqual(back.heard.slice(0, 4), ['failed', 'failed', 'failed', 'worked']);
  assert.match(back.sent[1], /✅ Vòng AI ghép TMDB/);
});

test('alerts: a used-up quota, an empty backlog and a loop that is off say nothing, neither good nor bad', async () => {
  const daily = () => http(429, { error: { message: 'Rate limit exceeded: free-models-per-day' } });
  assert.deepEqual(await listen({ reply: daily, turns: 8 }), { heard: [], sent: [], calls: 1 });
  // 9router answers its own 503 while every ChatGPT account waits for its limit; the 429 stays between the two of them.
  const locked = () => http(503, { error: { message: '[codex/gpt-5] The usage limit has been reached (reset after 4h 12m)' } });
  const waits = await listen({ reply: locked, turns: 8 });
  assert.deepEqual([waits.heard, waits.sent], [[], []]);
  assert.ok(waits.calls > 1);
  // The cap of the role: one answer uses it up, the turns after it wait for the next UTC day.
  const capped = await listen({ reply: () => answered(ranked, { prompt_tokens: 10, completion_tokens: 500 }), env: { AI_PAID_DAILY_OUTPUT_TOKENS_MATCH: '100' }, turns: 8 });
  assert.deepEqual(capped, { heard: ['worked'], sent: [], calls: 1 });
  assert.deepEqual((await listen({ reply: daily, films: 0, turns: 4 })).heard, []);
  assert.deepEqual((await listen({ reply: daily, config: { tmdbMatchAiMode: 'off' }, turns: 4 })).heard, []);
  // Failed films leave the listing for hours: the idle turns between two failures must not hide the second.
  const idle = await listen({ reply: () => http(400, { error: { message: 'boom' } }), films: 2, turns: 5 });
  assert.deepEqual(idle.heard, ['failed']);
});

test('alerts: a turn that a stop cuts off says nothing', async () => {
  const heard = [];
  const ctrl = new AbortController();
  await runTmdbMatchAiLoop({
    ...harness({ lists: { priority: [movie(1)] } }).deps, signal: ctrl.signal, sleep: async () => {},
    client: { get: async () => { ctrl.abort(); throw new Error('TMDB HTTP 500'); } }, onTurn: (error) => { heard.push(error?.message ?? 'worked'); }
  });
  assert.deepEqual(heard, []);
});

test('alerts: a turn that threw is over with the next one that lists films, also when there is nothing to do', async () => {
  const heard = [];
  const ctrl = new AbortController();
  let turn = 0;
  await runTmdbMatchAiLoop({
    ...harness().deps, signal: ctrl.signal, onTurn: (error) => { heard.push(error?.message ?? 'worked'); },
    list: async () => { if (turn === 1 || turn === 3) throw new Error('pg away'); return []; },
    sleep: async () => { if ((turn += 1) >= 6) ctrl.abort(); }
  });
  assert.deepEqual(heard, ['pg away', 'worked', 'pg away', 'worked'], 'and the idle turns around them say nothing');
});

test('alerts: one film that works makes the turn a good one', async () => {
  const good = client();
  const tmdb = { get: async (path, ...rest) => { if (path.includes('Hỏng')) throw new Error('TMDB HTTP 500'); return good.get(path, ...rest); } };
  const h = harness({ lists: { priority: [movie(1), { ...movie(2), title: 'Hỏng', original_title: 'Hỏng' }] } });
  const tick = await tmdbMatchAiTick({ ...h.deps, client: { get: (path, ...rest) => tmdb.get(decodeURIComponent(path), ...rest) } });
  assert.deepEqual([tick.status, tick.checked, tick.errors, tick.failure], ['worked', 2, 1, null]);
});
