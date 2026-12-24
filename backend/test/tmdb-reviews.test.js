import assert from 'node:assert/strict';
import test from 'node:test';
import { pool } from '../src/db.js';
import { hasSpoilerWarning } from '../src/reviewSpoiler.js';
import { parseTmdbReviews, scoreReview, toPlainText } from '../src/tmdbReviews.js';
import { fetchTmdbReviews } from '../src/tmdb.js';
import { syncTmdbReviews } from '../src/tmdbReviewsSync.js';
import {
  recordTmdbReviews,
  recordTmdbReviewsFailure,
  listTmdbReviewCandidates
} from '../src/repository.js';

const NOW = Date.parse('2026-10-07T12:00:00Z');
const LONG = 'A thoughtful film with strong performances and a patient, confident script. '.repeat(2);

test('spoiler: positive phrases', () => {
  for (const text of [
    'SPOILER ALERT: the ending is wild. ' + LONG,
    LONG + ' This review contains spoilers.',
    'Spoilers ahead! ' + LONG,
    LONG + ' [spoiler]',
    'Warning: major spoilers. ' + LONG
  ]) assert.equal(hasSpoilerWarning(text), true, text.slice(0, 40));
});

test('spoiler: negative phrases and mid-text mentions', () => {
  for (const text of [
    'Spoiler-free review. ' + LONG,
    'No spoilers here. ' + LONG,
    LONG + ' Reviewed without spoilers.',
    'I will not give away any spoilers. ' + LONG,
    'This review contains no spoilers. ' + LONG,
    LONG.repeat(6) + ' the trailer was a spoiler in itself ' + LONG.repeat(6),
    ''
  ]) assert.equal(hasSpoilerWarning(text), false, text.slice(0, 40));
});

test('plain text: html and markdown become inert text', () => {
  const out = toPlainText('**Great** <script>alert(1)</script><b>film</b> &lt;img src=x onerror=alert(1)&gt; [link](http://x.y) &amp; more<br>next');
  assert.doesNotMatch(out, /[<>]|script|onerror=.*>|\*\*|\]\(/);
  assert.match(out, /Great film/);
  assert.match(out, /& more\nnext/);
});

test('score: weights, neutral rating, length cap and recency decay', () => {
  const base = { rating: 10, content: 'x'.repeat(1500), createdAt: new Date(NOW).toISOString() };
  assert.equal(scoreReview(base, NOW), 100);
  const noRating = scoreReview({ ...base, rating: null }, NOW);
  assert.equal(noRating, 50 * 0.6 + 25 + 15);
  assert.equal(scoreReview({ ...base, content: 'x'.repeat(9000) }, NOW), 100);
  const old = scoreReview({ ...base, createdAt: new Date(NOW - 365 * 86400000).toISOString() }, NOW);
  assert.ok(old < 100 && old > 85);
  assert.ok(scoreReview({ ...base, rating: 3 }, NOW) < scoreReview({ ...base, rating: 9 }, NOW));
  assert.equal(scoreReview({ ...base, rating: 0, content: '', createdAt: null }, NOW), 0);
});

test('parse: drops short, dedupes, truncates, caps, rejects foreign urls', () => {
  const results = [
    { id: 'a', author: 'A', content: 'too short', created_at: '2026-01-01T00:00:00Z' },
    { id: 'b', author: 'B', content: LONG + 'z'.repeat(5000), url: 'https://www.themoviedb.org/review/b', author_details: { rating: 8, username: 'bee' }, created_at: '2026-09-01T00:00:00Z' },
    { id: 'b', author: 'B', content: LONG },
    { id: 'c', author: 'C', content: LONG, url: 'javascript:alert(1)', author_details: { rating: null } },
    { id: 'd', author: 'D', content: LONG, author_details: { rating: 2 } }
  ];
  const parsed = parseTmdbReviews(results, { now: NOW, maxPerMovie: 2 });
  assert.equal(parsed.length, 2);
  const b = parsed.find((r) => r.tmdbReviewId === 'b');
  assert.equal(b.content.length <= 4000, true);
  assert.equal(b.rating, 8);
  assert.equal(b.authorUsername, 'bee');
  const all = parseTmdbReviews(results, { now: NOW, maxPerMovie: 10 });
  assert.deepEqual(all.map((r) => r.tmdbReviewId).sort(), ['b', 'c', 'd']);
  assert.equal(all.find((r) => r.tmdbReviewId === 'c').url, null);
});

test('fetchTmdbReviews: at most two pages, stops at total_pages, 404 propagates', async () => {
  const urls = [];
  const fetchImpl = (total) => async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ results: [{ id: String(urls.length) }], total_pages: total }) };
  };
  const opts = { apiKey: 'k', baseUrl: 'https://tmdb.test/3' };
  const five = await fetchTmdbReviews({ mediaType: 'tv', tmdbId: 5 }, { ...opts, fetchImpl: fetchImpl(9) });
  assert.equal(five.length, 2);
  assert.match(urls[0], /\/tv\/5\/reviews\?page=1.*language=en-US/);
  urls.length = 0;
  assert.equal((await fetchTmdbReviews({ mediaType: 'movie', tmdbId: 5 }, { ...opts, fetchImpl: fetchImpl(1) })).length, 1);
  await assert.rejects(
    fetchTmdbReviews({ mediaType: 'movie', tmdbId: 5 }, { ...opts, fetchImpl: async () => ({ ok: false, status: 404 }) }),
    (error) => error.status === 404
  );
});

function fakeClient(existingRows, removedCount = 0) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/^SELECT tmdb_review_id/.test(sql)) return { rows: existingRows };
      if (/^DELETE/.test(sql)) return { rowCount: removedCount, rows: [] };
      return { rows: [], rowCount: 0 };
    },
    release() { calls.push({ sql: 'RELEASE' }); }
  };
}

async function withClient(client, fn) {
  const original = pool.connect;
  pool.connect = async () => client;
  try { return await fn(); } finally { pool.connect = original; }
}

const parsedOne = () => parseTmdbReviews([{ id: 'r1', author: 'A', content: LONG, created_at: '2026-09-01T00:00:00Z' }], { now: NOW });

test('recordTmdbReviews: upserts, deletes the gone ones, stamps marks in one transaction', async () => {
  const reviews = parsedOne();
  const client = fakeClient([{ tmdb_review_id: 'old', content_hash: 'h' }], 1);
  const result = await withClient(client, () => recordTmdbReviews('m1', reviews, { refreshMs: 1000 }));
  assert.deepEqual(result, { changed: true, count: 1 });
  const sqls = client.calls.map((c) => c.sql.split(' ')[0]);
  assert.deepEqual(sqls.filter((s) => ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(s)), ['BEGIN', 'COMMIT']);
  const del = client.calls.find((c) => /^DELETE/.test(c.sql));
  assert.deepEqual(del.params, ['m1', ['r1']]);
  assert.match(client.calls.find((c) => /ON CONFLICT \(movie_id, tmdb_review_id\)/.test(c.sql)).sql, /DO UPDATE/);
  const stamp = client.calls.find((c) => /reviews_checked_at=now\(\)/.test(c.sql));
  assert.deepEqual(stamp.params, ['m1', 1000]);
});

test('recordTmdbReviews: identical content is not a change; empty still stamps', async () => {
  const [review] = parsedOne();
  const same = fakeClient([{ tmdb_review_id: 'r1', content_hash: review.contentHash }]);
  assert.equal((await withClient(same, () => recordTmdbReviews('m1', [review]))).changed, false);
  const empty = fakeClient([]);
  const result = await withClient(empty, () => recordTmdbReviews('m1', []));
  assert.deepEqual(result, { changed: false, count: 0 });
  assert.ok(empty.calls.some((c) => /reviews_checked_at=now\(\)/.test(c.sql)));
});

test('recordTmdbReviews: rolls back and releases on failure', async () => {
  const client = fakeClient([]);
  const original = client.query;
  client.query = async (sql, params) => {
    if (/^INSERT INTO movie_reviews/.test(sql)) throw new Error('boom');
    return original.call(client, sql, params);
  };
  await assert.rejects(withClient(client, () => recordTmdbReviews('m1', parsedOne())), /boom/);
  assert.ok(client.calls.some((c) => c.sql === 'ROLLBACK'));
  assert.equal(client.calls.at(-1).sql, 'RELEASE');
});

function capture(rows = []) {
  const calls = [];
  const original = pool.query;
  pool.query = async (sql, params) => { calls.push({ sql, params }); return { rows }; };
  return { calls, restore: () => { pool.query = original; } };
}

test('recordTmdbReviewsFailure: only moves the retry gate', async () => {
  const c = capture();
  try {
    await recordTmdbReviewsFailure('m1', { retryMs: 5000 });
    assert.match(c.calls[0].sql, /reviews_next_retry_at=/);
    assert.doesNotMatch(c.calls[0].sql, /reviews_checked_at/);
    assert.deepEqual(c.calls[0].params, ['m1', 5000]);
  } finally { c.restore(); }
});

test('listTmdbReviewCandidates: verified identity only, retry-gated, oldest first', async () => {
  const c = capture([{ id: 'a' }]);
  try {
    await listTmdbReviewCandidates(7);
    const { sql, params } = c.calls[0];
    assert.match(sql, /tmdb_match_status='verified'/);
    assert.match(sql, /reviews_next_retry_at IS NULL OR c\.reviews_next_retry_at <= now\(\)/);
    assert.match(sql, /reviews_checked_at ASC NULLS FIRST/);
    assert.deepEqual(params, [7]);
  } finally { c.restore(); }
});

const syncConfig = {
  tmdbEnabled: true, tmdbReviewsEnabled: true, tmdbApiKey: 'k', tmdbReviewsLimit: 10,
  tmdbReviewsConcurrency: 2, tmdbReviewsMaxPerMovie: 40, tmdbReviewsRefreshMs: 111, tmdbReviewsOldRefreshMs: 999, tmdbReviewsRetryMs: 222
};

test('syncTmdbReviews: 404 and empty stamp checked, other errors only back off, changed slugs returned', async () => {
  const candidates = [
    { id: 'ok', canonical_slug: 'ok', media_type: 'movie', tmdb_id: '1', year: 2024 },
    { id: 'nf', canonical_slug: 'nf', media_type: 'movie', tmdb_id: '2', year: 2025 },
    { id: 'em', canonical_slug: 'em', media_type: 'tv', tmdb_id: '3' },
    { id: 'er', canonical_slug: 'er', media_type: 'tv', tmdb_id: '4' }
  ];
  const recorded = [];
  const failed = [];
  const { slugs: changed, stats } = await syncTmdbReviews({
    config: syncConfig,
    now: NOW,
    listCandidates: async () => candidates,
    fetchReviews: async ({ tmdbId }) => {
      if (tmdbId === 1) return [{ id: 'r', content: LONG, author: 'a' }];
      if (tmdbId === 2) throw Object.assign(new Error('nf'), { status: 404 });
      if (tmdbId === 3) return [{ id: 'short', content: 'meh' }];
      throw Object.assign(new Error('down'), { status: 500 });
    },
    record: async (id, reviews, options) => {
      recorded.push({ id, n: reviews.length, refreshMs: options.refreshMs });
      return { changed: reviews.length > 0 };
    },
    recordFailure: async (id, options) => { failed.push({ id, retryMs: options.retryMs }); }
  });
  assert.deepEqual(changed, ['ok']);
  assert.deepEqual(stats, { checked: 4, ok: 1, empty: 1, not_found: 1, error: 1 });
  assert.deepEqual(recorded.sort((a, b) => a.id.localeCompare(b.id)), [
    { id: 'em', n: 0, refreshMs: 111 }, { id: 'nf', n: 0, refreshMs: 111 }, { id: 'ok', n: 1, refreshMs: 999 }
  ]);
  assert.deepEqual(failed, [{ id: 'er', retryMs: 222 }]);
});

test('syncTmdbReviews: disabled flags skip without touching TMDB', async () => {
  const list = async () => { throw new Error('must not run'); };
  assert.deepEqual(await syncTmdbReviews({ config: { ...syncConfig, tmdbReviewsEnabled: false }, listCandidates: list }), { slugs: [], stats: {} });
  assert.deepEqual(await syncTmdbReviews({ config: { ...syncConfig, tmdbEnabled: false }, listCandidates: list }), { slugs: [], stats: {} });
  assert.deepEqual(await syncTmdbReviews({ config: syncConfig, listCandidates: async () => [] }), { slugs: [], stats: { checked: 0 } });
});
