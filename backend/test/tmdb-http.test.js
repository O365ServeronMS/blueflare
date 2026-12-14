import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import { after, before, beforeEach, test } from 'node:test';
import { respond, startFakeUpstream } from '../testkit/fakeUpstream.js';
import {
  fetchTmdb,
  fetchTmdbCredits,
  fetchTmdbRecommendations,
  fetchTmdbReviews,
  fetchTrendingMovieIds,
  fetchVerifiedTmdbImages,
  searchTmdbIdByTitle,
  searchTmdbImagesByTitle
} from '../src/tmdb.js';

// src/tmdb.js over real HTTPS against the in-process fake upstream (no fetchImpl stub): request
// building, query encoding, HTTP error/timeout/malformed-body mapping, multi-request flows.
// The fake's certificate is signed by the committed test CA, trusted for this process only.
let fake;
let options;

before(async () => {
  fake = await startFakeUpstream();
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(fake.caFile, 'utf8')]);
  options = {
    apiKey: 'test-tmdb-key',
    baseUrl: fake.httpsUrl + '/tmdb/3/',
    imageBaseUrl: fake.httpsUrl + '/tmdb-img/',
    language: 'vi-VN',
    timeoutMs: 1000
  };
});

after(async () => {
  await fake?.close();
});

beforeEach(() => fake.reset());

const tmdbCalls = () => fake.calls({ prefix: '/tmdb/3/' });

test('fetchTmdb: path under the base URL, api_key and language set, JSON body returned', async () => {
  fake.setRoute('GET', '/tmdb/3/movie/550', respond.json({ id: 550, title: 'Fight Club' }));
  assert.deepEqual(await fetchTmdb('/movie/550?append_to_response=credits', options), { id: 550, title: 'Fight Club' });
  const [call] = tmdbCalls();
  assert.equal(call.listener, 'https');
  assert.equal(call.method, 'GET');
  assert.deepEqual(call.query, { append_to_response: 'credits', api_key: 'test-tmdb-key', language: 'vi-VN' });

  await fetchTmdb('/movie/550', { ...options, language: '  ' });
  assert.equal(tmdbCalls()[1].query.language, undefined, 'blank language is omitted');
});

test('fetchTmdb: non-2xx maps to an error carrying the status', async () => {
  for (const status of [401, 404, 429, 500, 503]) {
    fake.setRoute('GET', '/tmdb/3/movie/' + status, respond.status(status));
    await assert.rejects(fetchTmdb('/movie/' + status, options), (error) => {
      assert.equal(error.status, status);
      assert.equal(error.message, 'TMDB returned HTTP ' + status);
      return true;
    });
  }
  // Unrouted paths are the fake's default 404.
  await assert.rejects(fetchTmdb('/tv/1', options), { status: 404 });
});

test('fetchTmdb: a never-answering server aborts at timeoutMs (floor 1 s)', async () => {
  fake.setRoute('GET', '/tmdb/3/movie/hang', respond.hang());
  const started = Date.now();
  await assert.rejects(fetchTmdb('/movie/hang', { ...options, timeoutMs: 10 }), { name: 'TimeoutError' });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 900 && elapsed < 5000, 'aborted after ' + elapsed + ' ms');
});

test('fetchTmdb: a malformed 200 body rejects instead of returning garbage', async () => {
  fake.setRoute('GET', '/tmdb/3/movie/bad', respond.malformed('{"id": 1,'));
  await assert.rejects(fetchTmdb('/movie/bad', options), SyntaxError);
});

test('fetchTmdb: no key or a non-https base URL fails before any request', async () => {
  await assert.rejects(fetchTmdb('/movie/1', { ...options, apiKey: '  ' }), /API key is not configured/);
  await assert.rejects(fetchTmdb('/movie/1', { ...options, baseUrl: fake.httpUrl + '/tmdb/3' }), /must use HTTPS/);
  await assert.rejects(fetchTrendingMovieIds({ ...options, apiKey: '' }), /API key/);
  assert.deepEqual(fake.calls(), []);
});

test('searchTmdbImagesByTitle: endpoint by catalog family, title encoded, image URLs on the https image base', async () => {
  const title = 'Hạ Cánh & Nơi Anh #1?';
  fake.setRoute('GET', '/tmdb/3/search/movie', respond.json({ results: [
    { id: 7, title, poster_path: '/p.jpg', backdrop_path: '//evil.example/b.jpg', release_date: '2020-01-01' }
  ] }));
  for (const mediaType of ['single', 'movie', 'phim-le']) {
    const result = await searchTmdbImagesByTitle({ title, mediaType, year: 2020 }, options);
    assert.deepEqual(result, {
      status: 'matched',
      match: { tmdbId: 7, thumbSourceUrl: fake.httpsUrl + '/tmdb-img/w500/p.jpg', posterSourceUrl: null }
    }, mediaType);
  }
  for (const call of tmdbCalls()) assert.equal(call.query.query, title, 'query survives encoding');

  fake.reset();
  fake.setRoute('GET', '/tmdb/3/search/tv', respond.json({ results: [] }));
  assert.deepEqual(await searchTmdbImagesByTitle({ title: 'X', mediaType: 'series' }, options), { match: null, status: 'unmatched' });
  assert.equal(tmdbCalls()[0].path, '/tmdb/3/search/tv');

  assert.deepEqual(await searchTmdbImagesByTitle({ title: '   ' }, options), { match: null, status: 'unmatched' });
  assert.equal(tmdbCalls().length, 1, 'a blank title makes no request');
});

test('searchTmdbImagesByTitle: a non-https image base is refused', async () => {
  fake.setRoute('GET', '/tmdb/3/search/movie', respond.json({ results: [{ id: 7, title: 'A', poster_path: '/p.jpg' }] }));
  await assert.rejects(searchTmdbImagesByTitle({ title: 'A', mediaType: 'movie' }, { ...options, imageBaseUrl: 'http://img.test' }), /must use HTTPS/);
});

test('searchTmdbIdByTitle: season suffix and comma alias fallbacks, alias only when the year agrees', async () => {
  fake.setRoute('GET', '/tmdb/3/search/tv', (request, response, ctx) => {
    const byQuery = {
      'Bóng Đêm (Phần 2)': [],
      'Bóng Đêm': [{ id: 41, name: 'Bóng Đêm', first_air_date: '2019-05-01' }],
      'Go For It, Nakamura!': [],
      'Go For It': [{ id: 42, name: 'Go For It', first_air_date: '1984-01-01' }]
    };
    respond.json({ results: byQuery[ctx.query.get('query')] ?? [] })(request, response);
  });
  assert.deepEqual(await searchTmdbIdByTitle({ title: 'Bóng Đêm (Phần 2)', mediaType: 'tv' }, options), { tmdbId: 41, status: 'matched' });
  assert.deepEqual(tmdbCalls().map((call) => call.query.query), ['Bóng Đêm (Phần 2)', 'Bóng Đêm']);

  fake.reset();
  fake.setRoute('GET', '/tmdb/3/search/tv', (request, response, ctx) => {
    const results = ctx.query.get('query') === 'Go For It' ? [{ id: 42, name: 'Go For It', first_air_date: '1984-01-01' }] : [];
    respond.json({ results })(request, response);
  });
  assert.deepEqual(await searchTmdbIdByTitle({ title: 'Go For It, Nakamura!', mediaType: 'tv', year: 2022 }, options),
    { tmdbId: null, status: 'unmatched' }, 'year disagrees: the alias does not count');
  assert.deepEqual(await searchTmdbIdByTitle({ title: 'Go For It, Nakamura!', mediaType: 'tv', year: 1985 }, options),
    { tmdbId: 42, status: 'matched' }, 'within one year');
  const before = tmdbCalls().length;
  await searchTmdbIdByTitle({ title: 'Go For It, Nakamura!', mediaType: 'tv' }, options);
  assert.equal(tmdbCalls().length - before, 1, 'no year: the alias is not even tried');
});

test('fetchVerifiedTmdbImages: movie and tv/season requests, identity mismatches are coded errors', async () => {
  fake.setRoute('GET', '/tmdb/3/movie/10', respond.json({ id: 10, poster_path: '/m.jpg', backdrop_path: '/mb.jpg' }));
  assert.deepEqual(await fetchVerifiedTmdbImages({ tmdbId: '10', mediaType: 'movie' }, options), {
    tmdbId: 10, mediaType: 'movie', seasonNumber: null,
    thumbSourceUrl: fake.httpsUrl + '/tmdb-img/w500/m.jpg', posterSourceUrl: fake.httpsUrl + '/tmdb-img/w1280/mb.jpg'
  });
  fake.setRoute('GET', '/tmdb/3/movie/11', respond.json({ id: 12 }));
  await assert.rejects(fetchVerifiedTmdbImages({ tmdbId: 11, mediaType: 'movie' }, options), { code: 'TMDB_ID_MISMATCH' });

  fake.setRoute('GET', '/tmdb/3/tv/20', respond.json({ id: 20, backdrop_path: '/sb.jpg' }));
  fake.setRoute('GET', '/tmdb/3/tv/20/season/0', respond.json({ season_number: 0, poster_path: '/s0.jpg' }));
  fake.setRoute('GET', '/tmdb/3/tv/20/season/3', respond.json({ season_number: 2 }));
  const specials = await fetchVerifiedTmdbImages({ tmdbId: 20, mediaType: 'tv', seasonNumber: 0 }, options);
  assert.equal(specials.seasonNumber, 0, 'season 0 (specials) is a valid season');
  assert.equal(specials.thumbSourceUrl, fake.httpsUrl + '/tmdb-img/w500/s0.jpg');
  assert.equal(specials.posterSourceUrl, fake.httpsUrl + '/tmdb-img/w1280/sb.jpg');
  await assert.rejects(fetchVerifiedTmdbImages({ tmdbId: 20, mediaType: 'tv', seasonNumber: 3 }, options), { code: 'TMDB_SEASON_MISMATCH' });

  fake.reset();
  for (const identity of [{ tmdbId: 0, mediaType: 'movie' }, { tmdbId: 1, mediaType: 'person' }, { tmdbId: 'x', mediaType: 'tv' }, null]) {
    await assert.rejects(fetchVerifiedTmdbImages(identity, options), /identity is incomplete/);
  }
  await assert.rejects(fetchVerifiedTmdbImages({ tmdbId: 1, mediaType: 'tv', seasonNumber: -1 }, options), /season identity is incomplete/);
  assert.deepEqual(fake.calls(), []);
});

test('fetchTmdbRecommendations: both lists deduplicated and validated; a 404 keeps its status', async () => {
  fake.setRoute('GET', '/tmdb/3/movie/5/recommendations', respond.json({ results: [{ id: 3 }, { id: 3 }, { id: -1 }, { id: '4' }, {}] }));
  fake.setRoute('GET', '/tmdb/3/movie/5/similar', respond.json({ results: null }));
  assert.deepEqual(await fetchTmdbRecommendations({ tmdbId: 5, mediaType: 'movie' }, options), { recommended: [3, 4], similar: [] });
  assert.deepEqual(tmdbCalls().map((call) => call.query.page), ['1', '1']);
  await assert.rejects(fetchTmdbRecommendations({ tmdbId: 6, mediaType: 'tv' }, options), { status: 404 });
});

test('fetchTmdbCredits: one append_to_response request carries credits and the vote', async () => {
  fake.setRoute('GET', '/tmdb/3/tv/30', respond.json({
    vote_average: 8.25, vote_count: '1200',
    credits: { cast: [{ id: 1, name: 'A', character: 'X', order: 0, profile_path: '/a.jpg' }], crew: [{ id: 2, name: 'D', job: 'Director' }] }
  }));
  const credits = await fetchTmdbCredits({ tmdbId: 30, mediaType: 'tv' }, options);
  assert.deepEqual(credits.vote, { average: 8.25, count: 1200 });
  assert.equal(credits.cast[0].profileSourceUrl, fake.httpsUrl + '/tmdb-img/w500/a.jpg');
  assert.deepEqual(credits.directors.map((person) => person.name), ['D']);
  assert.equal(tmdbCalls()[0].query.append_to_response, 'credits');
});

test('fetchTmdbReviews: en-US by default, follows total_pages up to two pages', async () => {
  fake.setRoute('GET', '/tmdb/3/movie/40/reviews', (request, response, ctx) => {
    const page = Number(ctx.query.get('page'));
    respond.json({ total_pages: 5, results: [{ id: 'r' + page }] })(request, response);
  });
  const { language: _language, ...noLanguage } = options;
  assert.deepEqual((await fetchTmdbReviews({ tmdbId: 40, mediaType: 'movie' }, noLanguage)).map((r) => r.id), ['r1', 'r2']);
  assert.deepEqual(tmdbCalls().map((call) => [call.query.page, call.query.language]), [['1', 'en-US'], ['2', 'en-US']]);
  fake.reset();
  fake.setRoute('GET', '/tmdb/3/movie/40/reviews', respond.json({ total_pages: 1, results: [] }));
  await fetchTmdbReviews({ tmdbId: 40, mediaType: 'movie' }, options);
  assert.equal(tmdbCalls()[0].query.language, 'vi-VN', 'an explicit language wins');

  fake.reset();
  fake.setRoute('GET', '/tmdb/3/movie/41/reviews', respond.json({ total_pages: 1, results: [{ id: 'only' }] }));
  assert.deepEqual((await fetchTmdbReviews({ tmdbId: 41, mediaType: 'movie' }, options)).map((r) => r.id), ['only']);
  assert.equal(tmdbCalls().length, 1, 'stops at the last page');
  await assert.rejects(fetchTmdbReviews({ tmdbId: 42, mediaType: 'movie' }, options), { status: 404 });
});

test('fetchTrendingMovieIds: pages in order, ids deduplicated across pages, bad bodies rejected', async () => {
  fake.setRoute('GET', '/tmdb/3/trending/movie/week', (request, response, ctx) => {
    const page = Number(ctx.query.get('page'));
    respond.json({ results: page === 1 ? [{ id: 9 }, { id: 8 }, { id: 0 }] : [{ id: 8 }, { id: 7 }, { id: 1.5 }] })(request, response);
  });
  assert.deepEqual(await fetchTrendingMovieIds({ ...options, pages: 2 }), [9, 8, 7]);
  assert.deepEqual(tmdbCalls().map((call) => [call.query.page, call.query.language, call.query.api_key]),
    [['1', 'vi-VN', 'test-tmdb-key'], ['2', 'vi-VN', 'test-tmdb-key']]);

  fake.reset();
  fake.setRoute('GET', '/tmdb/3/trending/movie/week', respond.json({ results: 'nope' }));
  await assert.rejects(fetchTrendingMovieIds({ ...options, pages: 1 }), /no results array/);
  fake.setRoute('GET', '/tmdb/3/trending/movie/week', respond.status(500));
  await assert.rejects(fetchTrendingMovieIds({ ...options, pages: 1 }), { status: 500 });
});
