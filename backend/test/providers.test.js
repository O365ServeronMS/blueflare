import http from 'node:http';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  isControlledFuzzyMatch,
  mediaFamily,
  normalizeTitle
} from '../src/identity.js';
import { normalizeKkphim, normalizeNguonc } from '../src/normalize.js';
import { signedImageUrl } from '../src/images.js';
import { fetchJson } from '../src/http.js';
import { fetchTrendingMovieIds } from '../src/tmdb.js';
import { mergedMovie } from '../src/repository.js';
import { MovieProvider } from '../src/providers/MovieProvider.js';
import { NguoncProvider } from '../src/providers/NguoncProvider.js';
import { KkphimProvider } from '../src/providers/KkphimProvider.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

function fixture(name) {
  return JSON.parse(readFileSync(join(fixtures, name), 'utf8'));
}

test('NguonC detail normalizes as the primary provider', () => {
  const movie = normalizeNguonc(fixture('nguonc-detail.json'));
  assert.equal(movie.provider, 'nguonc');
  assert.equal(movie.priority, 10);
  assert.equal(movie.mediaType, 'tv');
  assert.equal(movie.displayType, 'series');
  assert.equal(movie.genres[0].slug, 'chinh-kich');
  assert.equal(movie.countries[0].slug, 'trung-quoc');
  assert.equal(movie.streams[0].server_name, 'NguonC · Vietsub #1');
  assert.match(movie.streams[0].server_data[0].link_embed, /^https:/);
});

test('KKPhim detail preserves strong IDs and HLS fallback', () => {
  const payload = fixture('kkphim-detail.json');
  const movie = normalizeKkphim(payload);
  assert.equal(movie.provider, 'kkphim');
  assert.equal(movie.priority, 20);
  assert.equal(movie.tmdbId, 273119);
  assert.equal(movie.imdbId, 'tt31886947');
  assert.equal(movie.tmdbMediaType, 'tv');
  assert.equal(movie.tmdbSeasonNumber, 1);
  assert.equal(movie.streams[0].server_name, 'KKPhim · Vietsub');
  assert.match(movie.streams[0].server_data[0].link_m3u8, /\.m3u8$/);
  assert.equal(movie.thumbSourceUrl, payload.movie.poster_url);
  assert.equal(movie.posterSourceUrl, payload.movie.thumb_url);
});

test('identity normalization is Unicode and punctuation stable', () => {
  assert.equal(normalizeTitle('  Trọng—Khí! '), 'trong khi');
  assert.equal(mediaFamily('hoathinh'), 'tv');
  assert.equal(
    isControlledFuzzyMatch(
      {
        title: 'Nhân Ngư',
        original_title: 'Ren Yu',
        year: 2026,
        media_type: 'tv'
      },
      {
        title: 'Nhan Ngu',
        originalTitle: 'Ren Yu',
        year: 2026,
        mediaType: 'tv'
      }
    ),
    true
  );
});

test('NguonC fields remain primary while KKPhim fills missing identifiers', () => {
  const primary = normalizeNguonc(fixture('nguonc-detail.json'));
  const fallback = normalizeKkphim(fixture('kkphim-detail.json'));
  const current = {
    title: primary.title,
    original_title: primary.originalTitle,
    normalized_title: primary.normalizedTitle,
    normalized_original_title: primary.normalizedOriginalTitle,
    media_type: primary.mediaType,
    display_type: primary.displayType,
    year: primary.year,
    tmdb_id: null,
    imdb_id: null,
    overview: primary.overview,
    thumb_source_url: primary.thumbSourceUrl,
    poster_source_url: primary.posterSourceUrl,
    quality: primary.quality,
    language: primary.language,
    status: primary.status,
    episode_current: primary.episodeCurrent,
    episode_total: primary.episodeTotal,
    duration: primary.duration,
    actors: primary.actors,
    directors: primary.directors,
    genres: primary.genres,
    countries: primary.countries,
    ratings: {},
    primary_provider: 'nguonc',
    provider_updated_at: primary.providerUpdatedAt
  };
  const merged = mergedMovie(current, fallback);
  assert.equal(merged.title, primary.title);
  assert.equal(merged.overview, primary.overview);
  // The TMDB tuple is written whole by fillTmdbIdentity, never as a lone tmdb_id column.
  assert.equal(merged.tmdbId, null);

  assert.equal(merged.imdbId, fallback.imdbId);
  assert.equal(merged.primaryProvider, 'nguonc');
});
test('KKPhim stream remains available when the primary stream is empty', () => {
  const primary = normalizeNguonc(fixture('nguonc-detail.json'));
  const fallback = normalizeKkphim(fixture('kkphim-detail.json'));
  primary.streams = [];
  const sources = [
    { provider: primary.provider, priority: primary.priority, streams: primary.streams },
    { provider: fallback.provider, priority: fallback.priority, streams: fallback.streams }
  ];
  const selected = sources.find((source) => source.streams.some(
    (server) => server.server_data.length > 0
  ));
  assert.equal(selected.provider, 'kkphim');
  assert.equal(primary.title, 'Trọng Khí');
});

test('provider list schema drift is not treated as an empty catalog', () => {
  const nguonc = new NguoncProvider();
  const kkphim = new KkphimProvider();
  assert.throws(() => nguonc.listItems({ unexpected: [] }), { name: 'ProviderSchemaError' });
  assert.throws(() => kkphim.listItems({ unexpected: [] }), { name: 'ProviderSchemaError' });
});

test('provider abstraction resolves normalized stream arrays', async () => {
  const provider = new MovieProvider('fixture', 99);
  provider.detail = async () => ({ normalized: { streams: [{ server_name: 'Fixture' }] } });
  const streams = await provider.resolveStreams('fixture');
  assert.deepEqual(streams, [{ server_name: 'Fixture' }]);
});

test('signed image URLs use the v2 canonical pipeline signature', () => {
  const url = new URL(signedImageUrl('https://phimimg.com/example.jpg', 'd'));
  assert.match(url.searchParams.get('sig'), /^v2\./);
  assert.match(url.pathname, /^\/i\/d\/[a-f0-9]{64}\.webp$/);
});


test('provider HTTP retries transient failures but not permanent 4xx', async () => {
  let calls = 0;
  const server = http.createServer((request, response) => {
    calls += 1;
    if (request.url === '/transient' && calls === 1) {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'busy' }));
      return;
    }
    if (request.url === '/transient') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'missing' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const recovered = await fetchJson('http://127.0.0.1:' + port + '/transient', { retries: 1, timeoutMs: 1000 });
    assert.equal(recovered.data.ok, true);
    assert.equal(calls, 2);
    await assert.rejects(
      fetchJson('http://127.0.0.1:' + port + '/missing', { retries: 2, timeoutMs: 1000 }),
      (error) => error?.status === 404
    );
    assert.equal(calls, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('fetchJson: a long Retry-After never holds the caller; it ends the retries only on 429 and 503', async () => {
  const calls = {};
  const server = http.createServer((request, response) => {
    const [, status, retryAfter, failures] = request.url.split('/');
    calls[request.url] = (calls[request.url] ?? 0) + 1;
    const failed = calls[request.url] <= Number(failures);
    response.writeHead(failed ? Number(status) : 200, { 'content-type': 'application/json', ...(failed ? { 'retry-after': retryAfter } : {}) });
    response.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = (path) => fetchJson('http://127.0.0.1:' + server.address().port + path, { retries: 2, timeoutMs: 1000 });
  const startedAt = Date.now();
  try {
    // NguonC, 2026-12-25: 502s held a cycle for exactly 60 s a retry, 120 s per title.
    assert.equal((await get('/502/60/2')).data.ok, true);
    assert.equal(calls['/502/60/2'], 3);
    for (const path of ['/429/60/9', '/503/3600/9']) {
      await assert.rejects(get(path), (error) => error.status === Number(path.slice(1, 4)) && error.message.includes('Retry-After ' + path.split('/')[2] + ' s'));
      assert.equal(calls[path], 1, path);
    }
    assert.ok(Date.now() - startedAt < 5000, 'took ' + (Date.now() - startedAt) + ' ms');
    // A short one is respected.
    const shortAt = Date.now();
    await get('/429/1/1');
    assert.ok(Date.now() - shortAt >= 1000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('TMDB weekly trending client preserves rank and removes duplicate IDs', async () => {
  const requestedPages = [];
  const ids = await fetchTrendingMovieIds({
    apiKey: 'test-key',
    baseUrl: 'https://tmdb.test/3',
    language: 'vi-VN',
    pages: 2,
    fetchImpl: async (url) => {
      requestedPages.push({ path: url.pathname, page: url.searchParams.get('page'), language: url.searchParams.get('language') });
      const page = url.searchParams.get('page');
      return {
        ok: true,
        json: async () => ({ results: page === '1' ? [{ id: 8 }, { id: 4 }, { id: 8 }] : [{ id: 2 }, { id: 4 }] })
      };
    }
  });
  assert.deepEqual(ids, [8, 4, 2]);
  assert.deepEqual(requestedPages, [
    { path: '/3/trending/movie/week', page: '1', language: 'vi-VN' },
    { path: '/3/trending/movie/week', page: '2', language: 'vi-VN' }
  ]);
});
