import { applyKeepAlive } from './keepAlive.js';
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import {
  cacheVersion,
  closeCache,
  getOrBuild,
  readWorkerHeartbeat,
  redisHealth
} from './cache.js';
import { config } from './config.js';
import { closeDatabase, migrate, postgresHealth } from './db.js';
import { formatSweepStats, sweepImageCache } from './imageCacheSweep.js';
import { serveSignedImage } from './images.js';
import { setLearnedDeadHosts } from './imageHostRegistry.js';
import { loadImageHostHealth, providerHealth } from './repository.js';
import { metricsSnapshot, observeCache, observeRequest } from './observability.js';
import { assessWorkerHeartbeat } from './workerHealth.js';
import {
  buildCards,
  buildCountry,
  buildGenre,
  buildHome,
  buildList,
  buildMovie,
  buildPerson,
  buildRecommendations,
  buildSearch,
  buildTaxonomy,
  cardsCacheKey,
  parseCardSlugs,
  buildReviews,
  reviewsLimit
} from './viewmodels.js';
import { reviewsCacheKey } from './reviewOrder.js';
import { listCacheKey, listSort } from './ratingSort.js';
import { normalizeCreditRole } from './people.js';
import { createAccountHandler, isAccountPath } from './meApi.js';

// Account routes are per-user and never cached: no Valkey, no getOrBuild.
const handleAccountRoute = createAccountHandler();

function page(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  // Keep the API bounded against arbitrary cache keys while allowing the
  // catalog's currently available deep pages (for example page 1220).
  return Math.min(10000, Math.floor(parsed));
}

function normalizeKeyPart(value, maxLength = 160) {
  return String(value || '').trim().toLowerCase().slice(0, maxLength);
}

// A slug path segment with a malformed %-escape names nothing. decodeURIComponent would throw
// and surface as a 503; answer it like an unknown slug instead.
function decodedSlug(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function slugNotFound(request, response, error) {
  json(response, request, 404, { error }, { 'cache-control': 'public, max-age=30, stale-while-revalidate=60' });
}

function normalizeKeyword(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 120);
}

function allowedOrigin(origin) {
  if (!origin) return null;
  if (config.allowedOrigins.includes(origin)) return origin;
  try {
    const url = new URL(origin);
    if (
      url.protocol === 'https:' &&
      (url.hostname === 'bluesia.net' || url.hostname.endsWith('.bluesia.net'))
    ) return origin;
    if (
      url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    ) return origin;
  } catch {
    return null;
  }
  return null;
}

function corsHeaders(request) {
  const origin = allowedOrigin(request.headers.origin);
  return origin ? {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-allow-headers': 'Accept, Content-Type',
    'access-control-max-age': '86400',
    vary: 'Origin'
  } : {};
}

function json(response, request, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    ...corsHeaders(request),
    'content-length': Buffer.byteLength(body),
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    ...headers
  });
  response.end(body);
}

async function cachedJson(request, response, key, builder, ttl) {
  const result = await getOrBuild(key, builder, { ttl });
  observeCache(result.cacheStatus);
  json(response, request, 200, result.data, {
    'cache-control': 'public, max-age=60, stale-while-revalidate=' +
      config.responseCacheStaleSeconds + ', stale-if-error=' + config.responseCacheStaleSeconds,
    'x-blueflare-cache': result.cacheStatus
  });
}


function validMetricsToken(request) {
  const expected = Buffer.from(config.metricsToken);
  const actual = Buffer.from(String(request.headers['x-blueflare-metrics'] || ''));
  return expected.length > 0 && expected.length === actual.length && timingSafeEqual(expected, actual);
}

function publicWorkerHeartbeat(heartbeat) {
  if (!heartbeat) return null;
  return {
    status: heartbeat.status,
    updated_at: heartbeat.updated_at,
    last_cycle_started_at: heartbeat.last_cycle_started_at,
    last_success_at: heartbeat.last_success_at,
    last_cycle_duration_ms: heartbeat.last_cycle_duration_ms,
    failure_streak: heartbeat.failure_streak,
    stage: heartbeat.stage
  };
}

async function healthPayload() {
  const [postgres, valkey, providers, version, heartbeat] = await Promise.all([
    postgresHealth().catch((error) => ({ ok: false, error: error.message })),
    redisHealth().catch((error) => ({ ok: false, error: error.message })),
    providerHealth().catch(() => []),
    cacheVersion(),
    readWorkerHeartbeat()
  ]);
  const worker = {
    heartbeat: publicWorkerHeartbeat(heartbeat),
    ...assessWorkerHeartbeat(
      heartbeat,
      config.workerHeartbeatTtlSeconds * 1000
    )
  };
  return {
    status: postgres.ok && valkey.ok && worker.ok ? 'ok' : 'degraded',
    postgres,
    valkey,
    worker,
    cacheVersion: version,
    providers,
    timestamp: new Date().toISOString()
  };
}

async function route(request, response) {
  const url = new URL(request.url || '/', 'http://blueflare.local');
  if (isAccountPath(url.pathname)) {
    await handleAccountRoute(request, response, url);
    return;
  }
  if (request.method === 'OPTIONS') {
    response.writeHead(204, corsHeaders(request));
    response.end();
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    json(response, request, 405, { error: 'Method not allowed' });
    return;
  }

  if (url.pathname.startsWith('/i/')) {
    const handled = await serveSignedImage(
      request,
      response,
      url.pathname,
      url.searchParams
    );
    if (!handled) json(response, request, 404, { error: 'Image not found' });
    return;
  }

  if (url.pathname === '/api/metrics') {
    if (!config.metricsToken) {
      json(response, request, 404, { error: 'Not found' }, { 'cache-control': 'no-store' });
      return;
    }
    if (!validMetricsToken(request)) {
      json(response, request, 401, { error: 'Unauthorized' }, { 'cache-control': 'no-store' });
      return;
    }
    json(response, request, 200, metricsSnapshot(), { 'cache-control': 'no-store' });
    return;
  }

  if (url.pathname === '/api/health' || url.pathname === '/healthz') {
    const payload = await healthPayload();
    json(response, request, payload.status === 'ok' ? 200 : 503, payload, {
      'cache-control': 'no-store'
    });
    return;
  }

  if (url.pathname === '/api/home-data') {
    await cachedJson(request, response, 'home', buildHome, 300);
    return;
  }

  if (url.pathname === '/api/list') {
    const type = normalizeKeyPart(url.searchParams.get('type') || 'phim-moi-cap-nhat', 80) || 'phim-moi-cap-nhat';
    const currentPage = page(url.searchParams.get('page'));
    const sort = listSort(type, url.searchParams.get('sort'));
    await cachedJson(request, response, listCacheKey(type, currentPage, sort), () => buildList(type, currentPage, sort), 300);
    return;
  }

  if (url.pathname === '/api/cards') {
    const parsed = parseCardSlugs(url.searchParams.get('slugs'));
    if (parsed.error) {
      json(response, request, 400, { error: parsed.error }, { 'cache-control': 'no-store' });
      return;
    }
    // Worker invalidates by exact key and cannot enumerate these, so keep the TTL short.
    await cachedJson(request, response, cardsCacheKey(parsed.slugs), () => buildCards(parsed.slugs), 60);
    return;
  }

  if (url.pathname === '/api/genre') {
    const slug = normalizeKeyPart(url.searchParams.get('slug'), 120);
    const currentPage = page(url.searchParams.get('page'));
    await cachedJson(
      request,
      response,
      'genre:' + slug + ':' + currentPage,
      () => buildGenre(slug, currentPage),
      300
    );
    return;
  }

  if (url.pathname === '/api/country') {
    const slug = normalizeKeyPart(url.searchParams.get('slug'), 120);
    const currentPage = page(url.searchParams.get('page'));
    await cachedJson(
      request,
      response,
      'country:' + slug + ':' + currentPage,
      () => buildCountry(slug, currentPage),
      300
    );
    return;
  }

  if (url.pathname === '/api/search') {
    const keyword = normalizeKeyword(url.searchParams.get('keyword'));
    const currentPage = page(url.searchParams.get('page'));
    await cachedJson(
      request,
      response,
      'search:' + keyword.toLowerCase() + ':' + currentPage,
      () => buildSearch(keyword, currentPage),
      60
    );
    return;
  }

  if (url.pathname === '/api/categories') {
    await cachedJson(
      request,
      response,
      'taxonomy:genres',
      () => buildTaxonomy('genres'),
      3600
    );
    return;
  }

  if (url.pathname === '/api/countries') {
    await cachedJson(
      request,
      response,
      'taxonomy:countries',
      () => buildTaxonomy('countries'),
      3600
    );
    return;
  }

  const movieMatch = url.pathname.match(/^\/api\/movie\/([^/]+)$/);
  if (movieMatch) {
    const slug = decodedSlug(movieMatch[1]);
    if (slug === null) return slugNotFound(request, response, 'Movie not found');
    const result = await getOrBuild(
      'movie:' + slug,
      () => buildMovie(slug),
      { ttl: 300 }
    );
    observeCache(result.cacheStatus);
    if (!result.data) {
      json(response, request, 404, { error: 'Movie not found' }, {
        'cache-control': 'public, max-age=30, stale-while-revalidate=60'
      });
      return;
    }
    json(response, request, 200, result.data, {
      'cache-control': 'public, max-age=60, stale-while-revalidate=' + config.responseCacheStaleSeconds + ', stale-if-error=' + config.responseCacheStaleSeconds,
      'x-blueflare-cache': result.cacheStatus
    });
    return;
  }

  const reviewsMatch = url.pathname.match(/^\/api\/movies\/([^/]+)\/reviews$/);
  if (reviewsMatch) {
    // Public and identical for everyone: the key is slug + page + limit only.
    const decoded = decodedSlug(reviewsMatch[1]);
    if (decoded === null) return slugNotFound(request, response, 'Movie not found');
    const slug = normalizeKeyPart(decoded, 160);
    const currentPage = page(url.searchParams.get('page'));
    const limit = reviewsLimit(url.searchParams.get('limit'));
    const result = await getOrBuild(
      reviewsCacheKey(slug, currentPage, limit),
      () => buildReviews(slug, currentPage, limit),
      { ttl: 60 }
    );
    observeCache(result.cacheStatus);
    if (!result.data) {
      json(response, request, 404, { error: 'Movie not found' }, {
        'cache-control': 'public, max-age=30, stale-while-revalidate=60'
      });
      return;
    }
    json(response, request, 200, result.data, {
      'cache-control': 'public, max-age=60, stale-while-revalidate=' + config.responseCacheStaleSeconds + ', stale-if-error=' + config.responseCacheStaleSeconds,
      'x-blueflare-cache': result.cacheStatus
    });
    return;
  }

  const personMatch = url.pathname.match(/^\/api\/person\/([^/]+)$/);
  if (personMatch) {
    const decoded = decodedSlug(personMatch[1]);
    if (decoded === null) return slugNotFound(request, response, 'Person not found');
    const slug = normalizeKeyPart(decoded, 160);
    const role = normalizeCreditRole(url.searchParams.get('role'));
    const currentPage = page(url.searchParams.get('page'));
    const result = await getOrBuild(
      'person:' + slug + ':' + role + ':' + currentPage,
      () => buildPerson(slug, currentPage, role),
      { ttl: 3600 }
    );
    observeCache(result.cacheStatus);
    if (!result.data) {
      json(response, request, 404, { error: 'Person not found' }, {
        'cache-control': 'public, max-age=30, stale-while-revalidate=60'
      });
      return;
    }
    json(response, request, 200, result.data, {
      'cache-control': 'public, max-age=60, stale-while-revalidate=' + config.responseCacheStaleSeconds + ', stale-if-error=' + config.responseCacheStaleSeconds,
      'x-blueflare-cache': result.cacheStatus
    });
    return;
  }

  const recommendationMatch = url.pathname.match(/^\/api\/recommendations\/([^/]+)$/);
  if (recommendationMatch) {
    const slug = decodedSlug(recommendationMatch[1]);
    if (slug === null) return slugNotFound(request, response, 'Movie not found');
    await cachedJson(
      request,
      response,
      'recommendations:' + slug,
      () => buildRecommendations(slug),
      3600
    );
    return;
  }

  json(response, request, 404, { error: 'Not found' });
}

await migrate();

const server = http.createServer((request, response) => {
  const started = Date.now();
  route(request, response).catch((error) => {
    console.error('[api] request failed', error);
    if (!response.headersSent) {
      json(response, request, 503, {
        error: 'Catalog temporarily unavailable'
      }, { 'cache-control': 'no-store' });
    } else {
      response.destroy(error);
    }
  }).finally(() => {
    const pathname = new URL(request.url || '/', 'http://blueflare.local').pathname;
    observeRequest(pathname, response.statusCode, Date.now() - started);
  });
});

applyKeepAlive(server);

server.listen(config.port, '0.0.0.0', () => {
  console.log('[api] listening on 0.0.0.0:' + config.port);
});

function scheduleImageHostRegistry() {
  async function refresh() {
    try {
      const rows = await loadImageHostHealth();
      setLearnedDeadHosts(rows.filter((row) => row.status === 'dead').map((row) => row.host));
    } catch (error) {
      console.warn('[api] image host registry refresh failed', error.message);
    }
  }
  refresh();
  setInterval(refresh, 5 * 60 * 1000).unref();
}

/**
 * Keep the disposable image cache under its ceiling.
 *
 * Chained timeouts rather than an interval, so a slow sweep can never overlap
 * itself, and unref'd so the caretaker never holds the process open during a
 * shutdown.
 */
function scheduleImageCacheSweep() {
  if (!config.imageCacheSweepIntervalMs) return;

  async function run() {
    try {
      const stats = await sweepImageCache(config.imageCacheDir, {
        maxBytes: config.imageCacheMaxBytes,
        targetPercent: config.imageCacheEvictTargetPercent,
        minAgeMs: config.imageCacheEvictMinAgeMs,
        tmpMaxAgeMs: config.imageCacheTmpMaxAgeMs
      });
      const line = '[api] image cache sweep ' + formatSweepStats(stats);
      if (stats.evicted || stats.tmpRemoved) console.warn(line);
      else console.log(line);
    } catch (error) {
      console.warn('[api] image cache sweep failed', error.message);
    }
    setTimeout(run, config.imageCacheSweepIntervalMs).unref();
  }

  setTimeout(run, config.imageCacheSweepStartDelayMs).unref();
}

scheduleImageHostRegistry();
scheduleImageCacheSweep();

async function shutdown(signal) {
  console.log('[api] received ' + signal + ', shutting down');
  server.close();
  await Promise.allSettled([closeCache(), closeDatabase()]);
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
