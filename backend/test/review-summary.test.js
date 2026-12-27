import assert from 'node:assert/strict';
import test from 'node:test';
import { createAi } from '../src/ai/index.js';
import { readAiConfig, rolePaidCap, roleRoutes } from '../src/ai/config.js';
import {
  acceptReviewSummaries, clipReview, opposingLead, pickReviews, reviewSummaryMessages, SCORE_MARKS, SUMMARY_LIMITS, VERDICTS, verdictLabel
} from '../src/reviewSummary.js';
import { syncReviewSummaries } from '../src/reviewSummarySync.js';

// src/reviewSummary.js (pure rules) and src/reviewSummarySync.js (the pass, everything injected).

const WHY = 'Đối thoại sắc và diễn xuất chắc tay, dù đoạn giữa hơi chùng.';
const review = (id, score, rating, content = 'Review ' + id + ' says the film is fine.') => ({ tmdb_review_id: id, score, rating, content });
const entry = (reviews = 2, extra = {}) => ({
  title: 'Phim A', original_title: 'Film A', year: 2026, genres: ['Hài'], level: 4,
  reviews: Array.from({ length: reviews }, (_, index) => ({ rating: 7, text: 'text ' + index })), ...extra
});
const answer = (id, extra = {}) => ({ id, why: WHY, yes: ['thích hài đen'], no: ['cần nhịp nhanh'], know: 'Mở đầu chậm.', ...extra });

test('verdicts: five levels, best first; every score has a rising mark for each level and its end', () => {
  assert.deepEqual(VERDICTS.map((verdict) => verdict.level), [5, 4, 3, 2, 1]);
  for (const marks of Object.values(SCORE_MARKS)) {
    assert.equal(marks.length, VERDICTS.length + 1);
    assert.ok(marks.every((mark, index) => index === 0 || mark > marks[index - 1]));
  }
  assert.deepEqual([SCORE_MARKS.imdb[3], verdictLabel(4)], [7, 'Đáng xem']);
  assert.equal(verdictLabel(5), 'Rất đáng xem');
  assert.equal(verdictLabel(null), null);
});

test('clipReview: short text untouched, a long one keeps its start and more of its end, cut between words', () => {
  assert.equal(clipReview('  a\n\nb  ', 100), 'a b');
  const words = Array.from({ length: 400 }, (_, index) => 'w' + index);
  const out = clipReview(words.join(' '), 300);
  assert.ok(out.length <= 300 && out.length > 270, String(out.length));
  const [head, tail] = out.split(' […] ');
  assert.ok(words.join(' ').startsWith(head + ' ') && words.join(' ').endsWith(' ' + tail));
  assert.ok(tail.length > head.length);
});

test('pickReviews: best by score, then the lowest rated of the rest; one budget per title', () => {
  const long = 'word '.repeat(2000);
  const all = [review('a', 90, 9, long), review('b', 80, 8, long), review('c', 70, null, long), review('d', 60, 6, long),
    review('e', 50, 1, long), review('f', 40, null, long), review('g', 30, 3, long)];
  const picked = pickReviews(all);
  assert.deepEqual(picked.map((item) => item.rating), [9, 8, null, 1, 3], 'unrated ones are never picked as the worst');
  assert.ok(picked.reduce((sum, item) => sum + item.text.length, 0) <= SUMMARY_LIMITS.titleChars);
  const [only] = pickReviews([review('a', 90, '7.5', long)]);
  assert.equal(only.rating, 7.5);
  assert.ok(only.text.length > SUMMARY_LIMITS.titleChars / 5 && only.text.length <= SUMMARY_LIMITS.reviewChars, 'a lone review gets more room');
});

test('messages: English rules with the limits, compact data without empty fields', () => {
  const [system, user] = reviewSummaryMessages([
    entry(1, { reviews: [{ rating: null, text: 'only one' }] }),
    entry(2, { original_title: 'Phim A', year: null, genres: [], level: null })
  ]);
  assert.match(system.content, /natural, blunt, specific Vietnamese/);
  assert.match(system.content, new RegExp('max ' + (SUMMARY_LIMITS.why - 20) + ' characters'));
  assert.deepEqual(JSON.parse(user.content), { titles: [
    { id: 1, title: 'Phim A', original: 'Film A', year: 2026, genres: 'Hài', verdict: 'Đáng xem', thin: true, reviews: ['only one'] },
    { id: 2, title: 'Phim A', reviews: ['7/10: text 0', '7/10: text 1'] }
  ] });
});

test('opposingLead: only when every review is rated and contradicts the level', () => {
  const lead = (level, ...ratings) => opposingLead({ level, reviews: ratings.map((rating) => ({ rating, text: 'x' })) });
  assert.equal(lead(5, 5), 'Điểm chung rất cao, nhưng ');
  assert.equal(lead(4, 2, 5), 'Điểm chung cao, nhưng ');
  assert.equal(lead(2, 7), 'Điểm chung thấp, dù ');
  assert.equal(lead(1, 10, 7), 'Điểm chung rất thấp, dù ');
  for (const args of [[5, 5, 6], [1, 7, 6], [3, 1], [3, 10], [null, 1], [null, 9], [5, null], [4, 2, null]]) assert.equal(lead(...args), undefined, String(args));
  const [title] = JSON.parse(reviewSummaryMessages([entry(1, { level: 1 })])[1].content).titles;
  assert.equal(title.lead, 'Điểm chung rất thấp, dù');
});

test('accept: after a lead "why" continues it, and never stands against the label', () => {
  const low = entry(1, { level: 1 });
  const why = (value, target = low) => acceptReviewSummaries([answer(1, { why: value }), answer(2)], [target, entry()]).get(0)?.why;
  const full = 'Điểm chung rất thấp, dù có người khen không khí rình rập và diễn xuất.';
  assert.equal(why('Có người khen không khí rình rập và diễn xuất'), full);
  assert.equal(why('Điểm chung rất thấp, dù có người khen không khí rình rập và diễn xuất.'), full, 'a repeated lead is said once');
  assert.equal(why('Phim được khen căng thẳng, diễn xuất ổn.'), undefined);
  assert.equal(why('có người khen ' + 'đ'.repeat(SUMMARY_LIMITS.why)), undefined);
  assert.equal(why(WHY, entry(1, { level: 4 })), WHY, 'no lead when they agree');
  const disliked = entry(1, { level: 4, reviews: [{ rating: 2, text: 'x' }] });
  const only = acceptReviewSummaries([answer(1, { why: 'có người chê nhịp kể lê thê, gượng gạo', yes: [] })], [disliked]).get(0);
  assert.deepEqual([only.why, only.watchIf], ['Điểm chung cao, nhưng có người chê nhịp kể lê thê, gượng gạo.', []]);
});

test('accept: cleans phrases, enforces the limits and drops repeats', () => {
  const summaries = acceptReviewSummaries({ results: [answer(1, {
    why: '  ' + WHY + ' ',
    yes: ['Xem nếu bạn thích hài đen.', 'Thích hài đen', 'nếu mê đối thoại', 'ý thứ ba bị bỏ'],
    no: ['Bỏ qua nếu bạn cần nhịp nhanh', 'x'.repeat(SUMMARY_LIMITS.item + 1), 'đọc review trước'],
    know: ''
  })] }, [entry()]);
  assert.deepEqual(summaries.get(0), {
    why: WHY, watchIf: ['thích hài đen', 'mê đối thoại'], skipIf: ['cần nhịp nhanh'], knowBefore: null
  });
});

test('accept: one review only allows one reason to skip and nothing to know first', () => {
  const result = answer(1, { no: ['cần nhịp nhanh', 'ngại phim dài'] });
  assert.deepEqual(acceptReviewSummaries([result], [entry(1)]).get(0), { why: WHY, watchIf: ['thích hài đen'], skipIf: ['cần nhịp nhanh'], knowBefore: null });
  assert.deepEqual(acceptReviewSummaries([result], [entry(2)]).get(0).skipIf, ['cần nhịp nhanh', 'ngại phim dài'], 'a bare array is taken');
});

test('accept: when no review praises the title, "why" and a reason to skip are enough', () => {
  const rated = (...ratings) => entry(1, { level: 1, reviews: ratings.map((rating) => ({ rating, text: 'x' })) });
  const accept = (target, extra) => acceptReviewSummaries([answer(1, { yes: [], ...extra }), answer(2)], [target, entry()]).get(0);
  for (const target of [rated(5), rated(1, 3), rated(null), rated(2, null), { ...rated(1), level: null }]) {
    assert.deepEqual([accept(target).watchIf, accept(target).skipIf], [[], ['cần nhịp nhanh']]);
  }
  assert.equal(accept(rated(2), { no: [] }), undefined, 'a bare sentence is not a summary');
  assert.equal(accept(rated(2), { why: '' }), undefined);
  assert.equal(accept({ ...rated(6), level: 3 }), undefined, 'someone liked it: the model left something out');
});

test('accept: an unfit answer loses only its own title; none at all throws', () => {
  const bad = [
    answer(1, { why: 'A sharp and funny film about family and money.' }),
    answer(2, { why: 'Đ'.repeat(SUMMARY_LIMITS.why + 1) }),
    answer(3, { why: 'Điểm IMDb cho thấy phim được yêu thích nhiều.' }),
    answer(4, { why: WHY + ' https://example.com' }),
    answer(5, { yes: [] }),
    answer(6, { why: undefined })
  ];
  const entries = Array.from({ length: 7 }, () => entry());
  assert.throws(() => acceptReviewSummaries({ results: bad }, entries), /no usable review summary/);
  const mixed = [...bad, answer(7), answer(7, { why: 'Câu trả lời thứ hai cho cùng một phim.' }), answer(99), { id: 'x' }, null];
  const summaries = acceptReviewSummaries({ results: mixed }, entries);
  assert.deepEqual([...summaries.keys()], [6]);
  assert.equal(summaries.get(6).why, WHY);
  for (const data of [null, {}, { results: 'x' }, []]) assert.throws(() => acceptReviewSummaries(data, entries));
});

test('role REVIEW: the ChatGPT combo of 9router, with its own paid cap', () => {
  const cfg = readAiConfig({ NINEROUTER_API_KEY: 'k', NINEROUTER_BASE_URL: 'http://r/v1' });
  assert.deepEqual(roleRoutes(cfg, 'REVIEW').map((route) => [route.provider.name, route.models[0].id]), [['9router', 'ChatGPT']]);
  assert.equal(rolePaidCap(cfg, 'REVIEW'), 200_000);
});

// ---- the pass -----------------------------------------------------------------------------------

const candidate = (id, extra = {}) => ({
  media_type: 'movie', tmdb_id: String(id), slugs: ['phim-' + id], title: 'Phim ' + id, original_title: null, year: 2026,
  genres: [], level: 4, review_count: 2, reviews: [review('a', 90, 9), review('b', 80, 2)], ...extra
});
function harness(candidates, json, extra = {}) {
  const saved = [], failed = [], calls = [];
  return {
    saved, failed, calls,
    deps: {
      config: { reviewSummaryLimit: 8, reviewSummaryRefreshMs: 1000, reviewSummaryRetryMs: 500 },
      listCandidates: async (limit) => { calls.push(['list', limit]); return candidates; },
      record: async (identity, summary, options) => { saved.push([identity, summary, options]); },
      recordFailure: async (identity, message, options) => { failed.push([identity.tmdbId, message, options.retryMs]); },
      ai: { json: async (role, messages, options) => { calls.push([role, options.maxTokens]); return json(options, messages); } },
      ...extra
    }
  };
}
const reply = (results) => async (options) => ({ value: options.accept({ results }), model: 'ChatGPT', usage: { promptTokens: 900, completionTokens: 100 } });

test('sync: one call for all titles; stores level, review count and model; returns every slug', async () => {
  const run = harness([candidate(1, { slugs: ['a-1', 'a-2'], level: null, review_count: 9 }), candidate(2)], reply([answer(1), answer(2)]));
  const result = await syncReviewSummaries(run.deps);
  assert.deepEqual(result, { slugs: ['a-1', 'a-2', 'phim-2'], stats: { checked: 2, ok: 2, error: 0, inputTokens: 900, outputTokens: 100 } });
  assert.deepEqual(run.calls, [['list', 8], ['REVIEW', 6000]]);
  assert.deepEqual(run.saved[0], [
    { mediaType: 'movie', tmdbId: 1 },
    { why: WHY, watchIf: ['thích hài đen'], skipIf: ['cần nhịp nhanh'], knowBefore: 'Mở đầu chậm.', level: null, reviewCount: 9, model: 'ChatGPT' },
    { refreshMs: 1000 }
  ]);
});

test('sync: a missing answer and a failed write back off only their own title', async () => {
  const run = harness([candidate(1), candidate(2), candidate(3)], reply([answer(1), answer(3)]));
  const record = run.deps.record;
  run.deps.record = async (identity, ...rest) => { if (identity.tmdbId === 3) throw new Error('db down'); return record(identity, ...rest); };
  const { slugs, stats } = await syncReviewSummaries(run.deps);
  assert.deepEqual([slugs, stats.ok, stats.error], [['phim-1'], 1, 2]);
  assert.deepEqual(run.failed, [[2, 'no usable answer', 500], [3, 'db down', 500]]);
});

test('sync: a failed call backs every title off; stopping leaves them due; nothing due makes no call', async () => {
  const down = harness([candidate(1), candidate(2)], async () => { throw new Error('quota'); });
  assert.deepEqual(await syncReviewSummaries(down.deps), { slugs: [], stats: { checked: 2, ok: 0, error: 2, aiError: 'quota' } });
  assert.deepEqual(down.failed.map(([id, message]) => [id, message]), [[1, 'quota'], [2, 'quota']]);

  const stop = new AbortController();
  const stopped = harness([candidate(1)], async () => { stop.abort(); throw new Error('aborted'); }, { signal: stop.signal });
  await syncReviewSummaries(stopped.deps);
  assert.deepEqual(stopped.failed, []);

  const idle = harness([], async () => assert.fail('no call expected'));
  assert.deepEqual(await syncReviewSummaries(idle.deps), { slugs: [], stats: { checked: 0, ok: 0, error: 0 } });
});

test('sync: the call is cut at the pass budget', async () => {
  const run = harness([candidate(1)], (options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('timed out')));
  }), { aiBudgetMs: 20 });
  assert.equal((await syncReviewSummaries(run.deps)).stats.error, 1);
  assert.equal(run.failed[0][1], 'timed out');
});

test('sync: through the real AI module, an answer without any usable summary is an error, not a stored text', async () => {
  const ai = createAi({
    env: { NINEROUTER_API_KEY: 'k', NINEROUTER_BASE_URL: 'http://router.test/v1' }, warn() {},
    transport: async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"results":[]}' }, finish_reason: 'stop' }], usage: {} }), { status: 200 })
  });
  const run = harness([candidate(1)], null, { ai });
  const { stats } = await syncReviewSummaries(run.deps);
  assert.equal(stats.error, 1);
  assert.match(run.failed[0][1], /no usable review summary/);
  assert.deepEqual(run.saved, []);
});

test('sync: through the real AI module, one answer with broken JSON does not cost the cycle its titles', async () => {
  let calls = 0;
  const contents = ['{"results":[{"id":1,"why":"gọi là "hay"', JSON.stringify({ results: [answer(1), answer(2)] })];
  const ai = createAi({
    env: { NINEROUTER_API_KEY: 'k', NINEROUTER_BASE_URL: 'http://router.test/v1' }, warn() {},
    transport: async () => new Response(JSON.stringify({ choices: [{ message: { content: contents[calls++] }, finish_reason: 'stop' }], usage: {} }), { status: 200 })
  });
  const run = harness([candidate(1), candidate(2)], null, { ai });
  const { stats } = await syncReviewSummaries(run.deps);
  assert.equal(calls, 2);
  assert.deepEqual([stats.ok, stats.error, stats.aiError, run.saved.length, run.failed], [2, 0, undefined, 2, []]);
});
