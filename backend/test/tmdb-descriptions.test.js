import assert from 'node:assert/strict';
import test from 'node:test';
import { createAi } from '../src/ai/index.js';
import { roleRoutes, readAiConfig, rolePaidCap } from '../src/ai/config.js';
import {
  acceptDescriptions, cleanDescription, DESCRIPTION_MAX_CHARS, descriptionMessages, isShortDescription, pickOverview
} from '../src/tmdbDescriptions.js';
import { syncTmdbDescriptions } from '../src/tmdbDescriptionsSync.js';
import { fetchTmdbOverviews } from '../src/tmdb.js';

// src/tmdbDescriptions.js (pure rules) and src/tmdbDescriptionsSync.js (the pass, everything injected).

const VI = 'Một người thợ sửa đồng hồ già tìm lại con gái sau hai mươi năm xa cách ở thành phố biển.';
const EN = 'An old watchmaker looks for his daughter in a seaside town after twenty years apart.';
const ES = 'Un viejo relojero busca a su hija en un pueblo costero tras veinte años de separación, sin rendirse jamás.';
const body = (overviews, extra = {}) => ({
  ...extra,
  translations: { translations: Object.entries(overviews).map(([iso, overview]) => ({ iso_639_1: iso, data: { overview } })) }
});

test('isShortDescription: empty, placeholder in heavy markup and stubs, not a real text', () => {
  for (const value of [null, '', '<p></p>', '&nbsp;', 'Mùa 2 của Blue Lock.',
    '<p><span style="font-size: 11pt; font-family: Arial, sans-serif; white-space: pre-wrap;">Phim chưa có nội dung.</span></p>']) {
    assert.equal(isShortDescription(value), true, String(value));
  }
  assert.equal(isShortDescription('<p>' + VI + '</p>'), false);
});

test('cleanDescription: Vietnamese plain text only', () => {
  assert.equal(cleanDescription('<p>' + VI + '</p>'), VI);
  assert.equal(cleanDescription(VI.normalize('NFD')) !== null, true, 'decomposed accents count');
  assert.equal(cleanDescription(EN), null);
  assert.equal(cleanDescription(ES), null, 'accents of other languages are not Vietnamese');
  assert.equal(cleanDescription('Quá ngắn để dùng được.'), null);
  assert.equal(cleanDescription(VI + ' Xem tại https://example.com'), null);
  assert.equal(cleanDescription(VI.repeat(Math.ceil(DESCRIPTION_MAX_CHARS / VI.length) + 1)), null);
  assert.equal(cleanDescription(undefined), null);
});

test('pickOverview: Vietnamese, then English, then the original language, then the longest', () => {
  assert.deepEqual(pickOverview(body({ en: EN, vi: VI })), { language: 'vi', text: VI });
  assert.deepEqual(pickOverview(body({ es: ES, en: EN })), { language: 'en', text: EN });
  assert.deepEqual(pickOverview(body({ vi: EN, en: EN })), { language: 'en', text: EN }, 'an English text filed as vi is not used');
  const fr = 'Un vieil horloger cherche sa fille.. dans une ville au bord de la mer.';
  assert.equal(pickOverview(body({ es: ES, fr }, { original_language: 'fr' })).language, 'fr');
  assert.equal(pickOverview(body({ es: ES, fr }, { original_language: 'ja' })).language, 'es');
  assert.equal(pickOverview(body({ en: 'Too short.', vi: '' })), null);
  assert.equal(pickOverview({}), null);
  assert.equal(pickOverview(null), null);
});

test('acceptDescriptions: keeps the good answers, drops the unfit, throws when none is left', () => {
  const texts = acceptDescriptions({ results: [
    { id: 1, text: VI }, { id: 1, text: VI + ' Lần hai.' }, { id: 2, text: EN }, { id: 9, text: VI }, { id: 0, text: VI }, null
  ] }, 3);
  assert.deepEqual([...texts], [[0, VI]]);
  assert.throws(() => acceptDescriptions({ results: [{ id: 1, text: EN }] }, 1), /no usable description/);
  assert.throws(() => acceptDescriptions({ fake: true }, 1), /no usable description/);
});

test('fetchTmdbOverviews: one request with every translation; an incomplete identity never reaches TMDB', async () => {
  const urls = [];
  const options = (status, answer) => ({
    apiKey: 'k', baseUrl: 'https://tmdb.invalid/3',
    fetchImpl: async (url) => { urls.push(new URL(url)); return { ok: status === 200, status, json: async () => answer }; }
  });
  assert.equal(pickOverview(await fetchTmdbOverviews({ mediaType: 'tv', tmdbId: 7 }, options(200, body({ vi: VI })))).text, VI);
  assert.equal(urls[0].pathname, '/3/tv/7');
  assert.equal(urls[0].searchParams.get('append_to_response'), 'translations');
  await assert.rejects(fetchTmdbOverviews({ mediaType: 'movie', tmdbId: 7 }, options(404, {})), (error) => error.status === 404);
  for (const identity of [{ mediaType: 'person', tmdbId: 7 }, { mediaType: 'tv', tmdbId: 0 }, null]) {
    await assert.rejects(fetchTmdbOverviews(identity, options(200, {})), /identity is incomplete/);
  }
  assert.equal(urls.length, 2);
});

test('role DESCRIBE: the ChatGPT combo of 9router, never OpenRouter, under its own cap', () => {
  const cfg = readAiConfig({ NINEROUTER_BASE_URL: 'http://r/v1', NINEROUTER_API_KEY: 'a', OPENROUTER_API_KEY: 'b' }, { warn() {} });
  assert.deepEqual(roleRoutes(cfg, 'DESCRIBE').map((route) => [route.provider.name, route.models.map((model) => model.id)]), [['9router', ['ChatGPT']]]);
  assert.equal(rolePaidCap(cfg, 'DESCRIBE'), 100000);
});

// ---- the pass ----------------------------------------------------------------------------------

const settings = { tmdbDescriptionsLimit: 10, tmdbDescriptionsRefreshMs: 2000, tmdbDescriptionsRetryMs: 1000 };
const candidate = (id, slugs = ['phim-' + id]) => ({ media_type: 'movie', tmdb_id: String(id), slugs, title: 'Phim ' + id, original_title: 'Film ' + id, year: 2020 });

function harness({ bodies, answer, record, signal, aiBudgetMs }) {
  const stored = [];
  const failed = [];
  const requests = [];
  const ai = createAi({
    env: { NINEROUTER_BASE_URL: 'http://r/v1', NINEROUTER_API_KEY: 'a', AI_RETRIES: '0' },
    warn() {},
    transport: async (url, init) => {
      const sent = JSON.parse(init.body);
      requests.push({ url, body: sent, movies: JSON.parse(sent.messages.find((message) => message.role === 'user').content) });
      const { status = 200, content } = await answer(requests.at(-1).movies, init);
      return { ok: status < 400, status, headers: { get: () => null }, text: async () => JSON.stringify(status < 400 ? { choices: [{ message: { content }, finish_reason: 'stop' }] } : { error: { message: 'down' } }) };
    }
  });
  const deps = {
    config: settings, ai, signal, aiBudgetMs,
    listCandidates: async (limit) => { assert.equal(limit, 10); return Object.keys(bodies).map((id) => bodies[id].candidate ?? candidate(Number(id))); },
    fetchOverviews: async ({ mediaType, tmdbId }) => {
      assert.equal(mediaType, 'movie');
      const value = bodies[tmdbId];
      if (value.status) throw Object.assign(new Error('TMDB returned HTTP ' + value.status), { status: value.status });
      return value.body;
    },
    record: record ?? (async (identity, result, options) => { assert.equal(options.refreshMs, 2000); stored.push([identity.tmdbId, result]); }),
    recordFailure: async (identity, message, options) => { assert.equal(options.retryMs, 1000); failed.push([identity.tmdbId, message]); }
  };
  return { deps, stored, failed, requests };
}

const translateAll = (movies) => ({ content: JSON.stringify({ results: movies.map((movie) => ({ id: movie.id, text: VI })) }) });

async function quiet(run) {
  const { log, warn } = console;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  console.warn = console.log;
  try { return { result: await run(), lines }; } finally { Object.assign(console, { log, warn }); }
}

test('pass: TMDB Vietnamese text costs no model call; the rest goes in one call; empty and 404 are recorded', async () => {
  const h = harness({
    bodies: {
      1: { body: body({ vi: VI, en: EN }) },
      2: { body: body({ en: EN }), candidate: candidate(2, ['phim-2', 'phim-2-phan-2']) },
      3: { body: body({}) },
      4: { status: 404 },
      5: { status: 500 },
      6: { body: body({ es: ES }) }
    },
    answer: translateAll
  });
  const { result, lines } = await quiet(() => syncTmdbDescriptions(h.deps));
  assert.deepEqual(result, {
    slugs: ['phim-1', 'phim-2', 'phim-2-phan-2', 'phim-6'],
    stats: { checked: 6, tmdb: 1, ai: 2, empty: 1, not_found: 1, error: 1 }
  });
  assert.deepEqual(h.stored, [
    [1, { status: 'ok', content: VI, origin: 'tmdb', language: 'vi' }],
    [3, { status: 'empty' }],
    [4, { status: 'not_found' }],
    [2, { status: 'ok', content: VI, origin: 'ai', language: 'en', model: 'ChatGPT' }],
    [6, { status: 'ok', content: VI, origin: 'ai', language: 'es', model: 'ChatGPT' }]
  ]);
  assert.deepEqual(h.failed, [[5, 'TMDB returned HTTP 500']]);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].body.model, 'ChatGPT');
  assert.deepEqual(h.requests[0].movies.map((movie) => [movie.id, movie.title, movie.language, movie.overview]), [[1, 'Phim 2', 'en', EN], [2, 'Phim 6', 'es', ES]]);
  assert.equal(lines.at(-1), '[worker] tmdb descriptions checked=6 tmdb=1 ai=2 empty=1 not_found=1 error=1 changed=4');
  assert.ok(!lines.join('\n').includes(EN), 'no prompt text in the log');
});

test('pass: a title the model skipped or answered badly fails alone', async () => {
  const h = harness({
    bodies: { 1: { body: body({ en: EN }) }, 2: { body: body({ en: EN }) }, 3: { body: body({ en: EN }) } },
    answer: () => ({ content: JSON.stringify({ results: [{ id: 1, text: VI }, { id: 2, text: EN }] }) })
  });
  const { result } = await quiet(() => syncTmdbDescriptions(h.deps));
  assert.deepEqual(result.slugs, ['phim-1']);
  assert.deepEqual(h.failed, [[2, 'no usable answer'], [3, 'no usable answer']]);
});

test('pass: a model outage backs every waiting title off and does not throw', async () => {
  const h = harness({ bodies: { 1: { body: body({ en: EN }) }, 2: { body: body({ vi: VI }) } }, answer: () => ({ status: 503 }) });
  const { result } = await quiet(() => syncTmdbDescriptions(h.deps));
  assert.deepEqual(result.slugs, ['phim-2']);
  assert.equal(result.stats.error, 1);
  assert.deepEqual(h.failed.map(([id]) => id), [1]);
});

test('pass: a failed write is a failed title', async () => {
  const h = harness({ bodies: { 1: { body: body({ vi: VI }) } }, answer: translateAll, record: async () => { throw new Error('db down'); } });
  const { result } = await quiet(() => syncTmdbDescriptions(h.deps));
  assert.deepEqual(result, { slugs: [], stats: { checked: 1, tmdb: 0, ai: 0, empty: 0, not_found: 0, error: 1 } });
  assert.deepEqual(h.failed, [[1, 'db down']]);
});

const hang = (movies, init) => new Promise((resolve, reject) => {
  init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
});

test('pass: the time budget ends a hanging model call; SIGTERM ends it without blaming the titles', async () => {
  // The unref'd AbortSignal.timeout alone would not keep the test process alive.
  const alive = setInterval(() => {}, 1000);
  try {
    const slow = harness({ bodies: { 1: { body: body({ en: EN }) } }, answer: hang, aiBudgetMs: 20 });
    assert.equal((await quiet(() => syncTmdbDescriptions(slow.deps))).result.stats.error, 1);
    assert.equal(slow.failed.length, 1);

    const controller = new AbortController();
    const stopped = harness({
      bodies: { 1: { body: body({ en: EN }) } }, signal: controller.signal,
      answer: (movies, init) => { setImmediate(() => controller.abort()); return hang(movies, init); }
    });
    const { result } = await quiet(() => syncTmdbDescriptions(stopped.deps));
    assert.deepEqual([result.slugs, result.stats.error, stopped.failed, stopped.stored], [[], 0, [], []]);
  } finally {
    clearInterval(alive);
  }
});

test('pass: nothing due means no TMDB and no model call', async () => {
  const h = harness({ bodies: {}, answer: translateAll });
  const { result, lines } = await quiet(() => syncTmdbDescriptions(h.deps));
  assert.deepEqual([result.slugs, result.stats.checked, lines, h.requests], [[], 0, [], []]);
});

test('descriptionMessages: the overview travels as JSON data, ids are positions', () => {
  const [system, user] = descriptionMessages([{ ...candidate(7), source: { language: 'en', text: EN } }]);
  assert.equal(system.role, 'system');
  assert.deepEqual(JSON.parse(user.content), [{ id: 1, title: 'Phim 7', original_title: 'Film 7', year: 2020, language: 'en', overview: EN }]);
});
