import assert from 'node:assert/strict';
import test from 'node:test';
import { createAlerts, cycleSignals, telegramSender } from '../src/alerts.js';

// src/alerts.js: what a finished cycle reports, when it becomes a message, and how it is sent.

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2026-12-24T12:35:00Z'); // 19:35 in Vietnam

const phase = (name, extra = {}) => ({ name, stats: { checked: 8 }, ...extra });
const failing = (name, failure = 'boom') => phase(name, { failure });
const outcome = (results = [], { driver = 'n8n', ...extra } = {}) => ({
  cycle: { id: 'c', driver, startedAt: T0, results }, kind: null, error: null, phase: null, flushed: 0, endedAt: T0, ...extra
});

function harness({ orchestrator = 'n8n', stored = null, ...extra } = {}) {
  const run = { sent: [], logged: [], saved: stored, clock: T0 };
  const alerts = createAlerts({
    send: async (text) => { run.sent.push(text); },
    load: async () => run.saved && JSON.parse(run.saved),
    save: async (state) => { run.saved = JSON.stringify(state); },
    orchestrator, now: () => run.clock,
    logger: { warn: (...args) => run.logged.push(args.join(' ')), error: (...args) => run.logged.push('ERROR ' + args.join(' ')) },
    ...extra
  });
  run.alerts = alerts;
  /** One cycle, `gapMs` after the previous one. */
  run.cycle = async (value, gapMs = HOUR / 4) => {
    alerts.cycleEnded(value);
    await alerts.flush();
    run.clock += gapMs;
    return run.sent.splice(0);
  };
  return run;
}

test('signals: failed, fine, or nothing to say (skipped, nothing due, stopping)', () => {
  const of = (...args) => Object.fromEntries(cycleSignals(...args).map(({ key, failed }) => [key, failed]));
  const results = [failing('a'), phase('b'), phase('c', { skipped: 'not-due' }), phase('d', { stats: { checked: 0 } }), phase('e', { stats: {} })];
  assert.deepEqual(of(outcome(results), 'n8n'), { 'phase:a': true, 'phase:b': false, 'phase:e': false, cycle: false, n8n: false });
  assert.deepEqual(of(outcome([], { driver: 'internal' }), 'internal'), { cycle: false });
  assert.deepEqual(of(outcome([], { driver: 'internal' }), 'n8n'), { cycle: false, n8n: true }, 'the fallback is running');
  const error = new Error('x');
  assert.deepEqual(of(outcome([], { kind: 'stopping', error }), 'n8n'), {});
  assert.deepEqual(of(outcome([phase('a'), phase('b', { skipped: 'stopping' })], { driver: 'internal' }), 'internal'), { 'phase:a': false }, 'a cycle that a stop cut short did not complete');
  assert.deepEqual(of(outcome([], { kind: 'n8n-idle', error }), 'n8n'), { cycle: true }, 'an aborted n8n cycle does not prove n8n works');
});

test('a phase is reported at its third failure in a row, daily while it lasts, and once when it is over', async () => {
  const run = harness();
  const bad = () => run.cycle(outcome([failing('review-summaries', 'bad JSON'), phase('tmdb-reviews')]));
  assert.deepEqual([await bad(), await bad()], [[], []]);
  assert.deepEqual(await bad(), ['FilmBluesia\n⚠️ Bước review-summaries lỗi 3 chu kỳ liền, từ 19:35 24/12: bad JSON']);
  assert.deepEqual(run.logged, ['[worker] ALERT ⚠️ Bước review-summaries lỗi 3 chu kỳ liền, từ 19:35 24/12: bad JSON']);
  assert.deepEqual([await bad(), await bad()], [[], []]);
  run.clock += 24 * HOUR;
  assert.match((await bad())[0], /⚠️ Bước review-summaries vẫn lỗi 6 chu kỳ liền/);
  assert.deepEqual(await run.cycle(outcome([phase('review-summaries', { stats: { checked: 0 } })])), [], 'nothing due says nothing');
  assert.deepEqual(await run.cycle(outcome([phase('review-summaries')])), ['FilmBluesia\n✅ Bước review-summaries đã chạy lại bình thường (lỗi từ 19:35 24/12)']);
  assert.deepEqual(await run.cycle(outcome([phase('review-summaries')])), []);
  assert.deepEqual(JSON.parse(run.saved), {});
});

test('the delete guard is reported at once, and over at the next pass that retires normally', async () => {
  const run = harness();
  const stale = (stats) => outcome([phase('stale-sources', { stats: { checked: 20, wouldMark: 0, guarded: 0, capped: 0, ...stats } })]);
  const [text] = await run.cycle(stale({ wouldMark: 18, guarded: 18 }));
  assert.match(text, /⚠️ Chặn xoá phim hàng loạt lỗi: nhà cung cấp không trả lời cả phim đang sống, giữ lại 18 nguồn/);
  assert.deepEqual(await run.cycle(stale({})), [], 'a pass with nothing to retire says nothing either way');
  assert.match((await run.cycle(stale({ wouldMark: 2 })))[0], /✅ Chặn xoá phim hàng loạt/);
  assert.match((await run.cycle(stale({ wouldMark: 90, capped: 40 })))[0], /chạm giới hạn xoá trong ngày, giữ lại 40 phim/);
});

test('what `watch` sees goes out with the cycle; a watch that fails or hangs costs nothing else', async () => {
  let watched = async () => [{ key: 'disk', name: 'Dung lượng đĩa', failed: true, detail: 'chỉ còn 3.1 GB trống', after: 1 }];
  const run = harness({ watch: () => watched() });
  assert.match((await run.cycle(outcome([])))[0], /⚠️ Dung lượng đĩa lỗi: chỉ còn 3.1 GB trống/);
  watched = async () => { throw new Error('x'); };
  assert.deepEqual(await run.cycle(outcome([])), []);
  assert.match((await run.cycle(outcome([], { driver: 'internal' })))[0], /n8n/, 'the cycle still reports');
});

test('a loop outside the cycle is reported at its third failed turn in a row', async () => {
  const run = harness();
  const alerts = createAlerts({ send: async (text) => { run.sent.push(text); }, load: async () => null, save: async () => {}, now: () => T0, logger: { warn() {}, error() {} } });
  const turn = async (error) => { alerts.loopTurn('catalog-audit', 'Vòng audit danh mục', error); await alerts.flush(); return run.sent.splice(0); };
  assert.deepEqual([await turn(new Error('a')), await turn(new Error('b'))], [[], []]);
  assert.match((await turn(new Error('c')))[0], /Vòng audit danh mục lỗi 3 lượt liền, từ .*: c/);
  assert.match((await turn(null))[0], /✅ Vòng audit danh mục/);
  // A turn that is not tried again for a week asks to be told at once.
  alerts.loopTurn('catalog-audit', 'Vòng audit danh mục', new Error('d'), 1);
  await alerts.flush();
  assert.deepEqual(run.sent, ['FilmBluesia\n⚠️ Vòng audit danh mục lỗi: d']);
});

test('a good cycle in between starts the count again', async () => {
  const run = harness();
  for (const failure of [true, true, false, true, true]) {
    assert.deepEqual(await run.cycle(outcome([failure ? failing('a') : phase('a')])), []);
  }
  assert.equal((await run.cycle(outcome([failing('a')]))).length, 1);
});

test('a fatal cycle is reported at once, a transient one when it repeats; one message per cycle', async () => {
  const run = harness();
  const fatal = outcome([], { kind: 'fatal', phase: 'mdblist-ratings', error: new Error('worker cycle exceeded') });
  assert.deepEqual(await run.cycle(fatal), ['FilmBluesia\n⚠️ Chu kỳ đồng bộ lỗi: dừng ở mdblist-ratings (fatal): worker cycle exceeded']);
  assert.match((await harness().cycle({ ...fatal, phase: null }))[0], /lỗi: dừng \(fatal\): worker cycle exceeded/);
  // The process restarts with the stored state: a crash loop stays one message.
  const restarted = harness({ stored: run.saved });
  assert.deepEqual(await restarted.cycle(fatal), []);
  assert.match((await restarted.cycle(outcome()))[0], /✅ Chu kỳ đồng bộ đã chạy lại/);

  const flaky = harness();
  const transient = outcome([], { kind: 'transient', phase: 'head', error: new Error('ECONNREFUSED') });
  assert.deepEqual([await flaky.cycle(transient), await flaky.cycle(transient)], [[], []]);
  assert.equal((await flaky.cycle(transient)).length, 1);

  const both = harness();
  for (let i = 0; i < 2; i += 1) await both.cycle(outcome([failing('a'), failing('b')]));
  const [message, ...others] = await both.cycle(outcome([failing('a'), failing('b')]));
  assert.deepEqual([message.split('\n').length, others], [3, []]);
});

test('a worker that keeps dying inside its cycle is reported by the third process in a row, and over after a good cycle', async () => {
  let stored = null;
  const sent = [];
  for (let i = 0; i < 4; i += 1) {
    const run = harness({ stored, send: async (text) => { sent.push([i, text]); } });
    run.alerts.cycleCut();
    await run.alerts.flush();
    stored = run.saved;
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 2);
  assert.match(sent[0][1], /⚠️ Chu kỳ đồng bộ lỗi 3 chu kỳ liền, từ 19:35 24\/12: worker chết giữa chu kỳ/);
  assert.match((await harness({ stored }).cycle(outcome()))[0], /✅ Chu kỳ đồng bộ đã chạy lại/);
});

test('n8n: reported when the worker drives itself, over when n8n completes a cycle', async () => {
  const run = harness();
  assert.match((await run.cycle(outcome([], { driver: 'internal' })))[0], /⚠️ n8n lỗi: không hoàn tất chu kỳ nào, worker đang tự chạy/);
  assert.deepEqual(await run.cycle(outcome([], { driver: 'internal' })), []);
  assert.match((await run.cycle(outcome()))[0], /✅ n8n đã chạy lại/);
});

test('a message that could not be sent is tried again; without a channel or a store it still counts and logs', async () => {
  let down = true;
  const sent = [];
  const run = harness({ send: async (text) => { if (down) throw new Error('telegram HTTP 500: '); sent.push(text); } });
  for (let i = 0; i < 3; i += 1) await run.cycle(outcome([failing('a')]));
  assert.equal(run.logged.at(-1), '[worker] alert not sent telegram HTTP 500: ');
  down = false;
  await run.cycle(outcome([failing('a')]));
  assert.match(sent[0], /lỗi 4 chu kỳ liền/);

  const broken = async () => { throw new Error('valkey unavailable'); };
  const logOnly = harness({ send: null, load: broken, save: broken });
  for (let i = 0; i < 5; i += 1) await logOnly.cycle(outcome([failing('a')]));
  assert.deepEqual(logOnly.logged.length, 1, 'logged once');
});

test('error texts lose the query strings of their URLs and are cut', async () => {
  const run = harness();
  const error = new Error('GET https://api.example.org/3/movie?api_key=SECRET&x=1 failed\n' + 'y'.repeat(900));
  const [message] = await run.cycle(outcome([], { kind: 'fatal', phase: 'a', error }));
  assert.match(message, /https:\/\/api\.example\.org\/3\/movie failed y+/);
  assert.ok(!message.includes('SECRET') && message.length < 400);
});

test('telegram: posts the text to the chat; no error ever holds the token', async () => {
  const calls = [];
  const settings = { alertTelegramBotToken: '1:TOKEN', alertTelegramChatId: '-100' };
  const sender = (transport) => telegramSender(settings, { transport });
  await sender(async (url, init) => { calls.push([url, init.method, JSON.parse(init.body)]); return Response.json({ ok: true }); })('hi');
  assert.deepEqual(calls, [['https://api.telegram.org/bot1:TOKEN/sendMessage', 'POST', { chat_id: '-100', text: 'hi' }]]);
  const failures = [
    [async () => Response.json({ ok: false, description: 'Bad Request: chat not found' }, { status: 400 }), 'telegram HTTP 400: Bad Request: chat not found'],
    [async () => new Response('<html>', { status: 502 }), 'telegram HTTP 502: '],
    [async (url) => { throw Object.assign(new TypeError('fetch failed ' + url), { cause: { code: 'ENOTFOUND' } }); }, 'telegram unreachable: ENOTFOUND']
  ];
  for (const [transport, message] of failures) await assert.rejects(sender(transport)('hi'), { message });

  const warnings = [];
  const logger = { warn: (line) => warnings.push(line) };
  assert.equal(telegramSender({ alertTelegramBotToken: '', alertTelegramChatId: '' }, { logger }), null);
  assert.deepEqual(warnings, []);
  assert.equal(telegramSender({ alertTelegramBotToken: '1:TOKEN', alertTelegramChatId: '' }, { logger }), null);
  assert.match(warnings[0], /only logged/);
  assert.ok(!warnings[0].includes('1:TOKEN'));
});
