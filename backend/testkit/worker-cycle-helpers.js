// Shared plumbing for backend/test/worker-cycle-*.test.js: the real `node src/worker.js` against a
// per-file database, a flushed Valkey and the fake upstream, driven cycle by cycle.
//
// Gate: TEST_DATABASE_URL (database name containing "test") + TEST_REDIS_URL + TEST_WORKER_CYCLE=1.
// `scripts/verify.sh --full` sets all three; the fast tier leaves TEST_WORKER_CYCLE unset, so the
// files skip there.
//
// Provider routes are answered from a mutable catalog (fixtures/worker-cycle/*.json), so a test
// changes what NguonC/KKPhim serve by editing `catalog` between cycles; fake.setRoute still wins
// for failure modes because exact routes are matched before the catalog's wildcard routes.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scenarioDir = path.resolve(here, '../test/fixtures/worker-cycle');

export function cycleTestsEnabled() {
  const db = process.env.TEST_DATABASE_URL || '';
  return Boolean(db && process.env.TEST_REDIS_URL && process.env.TEST_WORKER_CYCLE === '1' &&
    /test/i.test(new URL(db).pathname));
}

/** A deep copy of fixtures/worker-cycle/<name>.json. */
export function loadScenario(name) {
  return JSON.parse(readFileSync(path.join(scenarioDir, name + '.json'), 'utf8'));
}

// ---- provider payloads -------------------------------------------------------------------------

function nguoncCategory(entry) {
  const groups = { 1: { group: { name: 'Định dạng' }, list: [{ name: entry.format || 'Phim bộ' }] } };
  if (entry.genre) groups[2] = { group: { name: 'Thể loại' }, list: [{ name: entry.genre }] };
  groups[3] = { group: { name: 'Năm' }, list: [{ name: String(entry.year) }] };
  if (entry.country) groups[4] = { group: { name: 'Quốc gia' }, list: [{ name: entry.country }] };
  return groups;
}

function image(imageBaseUrl, name) {
  return name ? imageBaseUrl + '/' + name : '';
}

/** NguonC list items carry no id and no category (as the real API). */
export function nguoncListItem(entry, imageBaseUrl) {
  return {
    name: entry.name,
    slug: entry.slug,
    original_name: entry.original_name,
    thumb_url: image(imageBaseUrl, entry.thumb),
    poster_url: image(imageBaseUrl, entry.poster),
    modified: entry.modified,
    total_episodes: entry.episodes,
    current_episode: 'Tập ' + entry.episodes,
    quality: 'HD',
    language: 'Vietsub',
    year: String(entry.year)
  };
}

export function nguoncDetail(entry, imageBaseUrl) {
  const items = [];
  for (let index = 1; index <= (entry.streams === false ? 0 : entry.episodes || 1); index += 1) {
    items.push({ name: String(index), slug: 'tap-' + index, embed: 'https://embed.invalid/' + entry.slug + '/' + index });
  }
  const movie = {
    ...nguoncListItem(entry, imageBaseUrl),
    id: entry.id,
    description: entry.description,
    casts: entry.casts,
    director: entry.director,
    time: '45 Phút/Tập',
    category: nguoncCategory(entry),
    episodes: items.length ? [{ server_name: 'Vietsub #1', items }] : []
  };
  if (entry.imdb) movie.imdb = { id: entry.imdb };
  return { status: 'success', movie };
}

export function kkphimListItem(entry, imageBaseUrl) {
  return {
    tmdb: entry.tmdb || { id: null, type: null, season: null },
    imdb: { id: entry.imdb || null },
    modified: { time: entry.modified },
    _id: entry._id,
    name: entry.name,
    slug: entry.slug,
    origin_name: entry.origin_name,
    type: entry.type,
    poster_url: image(imageBaseUrl, entry.poster),
    thumb_url: image(imageBaseUrl, entry.thumb),
    episode_current: 'Tập ' + entry.episodes,
    quality: 'FHD',
    lang: 'Vietsub',
    year: entry.year
  };
}

export function kkphimDetail(entry, imageBaseUrl) {
  const serverData = [];
  for (let index = 1; index <= (entry.episodes || 1); index += 1) {
    serverData.push({
      name: 'Tập ' + index,
      slug: 'tap-' + index,
      filename: entry.name + ' - Tập ' + index,
      link_embed: 'https://player.invalid/' + entry.slug + '/' + index,
      link_m3u8: 'https://stream.invalid/' + entry.slug + '/' + index + '/index.m3u8'
    });
  }
  return {
    status: true,
    movie: {
      ...kkphimListItem(entry, imageBaseUrl),
      content: entry.content || '',
      status: 'ongoing',
      time: '45 phút/tập',
      episode_total: entry.episodes,
      actor: entry.actor || [],
      director: entry.director || [],
      category: entry.category || [],
      country: entry.country || []
    },
    episodes: [{ server_name: 'Vietsub', server_data: serverData }]
  };
}

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

/**
 * Serve `catalog` ({ nguonc: [entry], kkphim: [entry] }, mutable) from the fake upstream, page 1
 * only. An entry with `listed: false` is not on the list page, `detail: <status>` answers that
 * status on its detail. Also answers /revalidate the way the frontend does ({ ok, tags }), so the
 * worker counts every batch as succeeded.
 */
export function serveCatalog(fake, catalog) {
  const img = fake.imageBaseUrl;
  const listed = (provider) => (catalog[provider] || []).filter((entry) => entry.listed !== false);
  const find = (provider, slug) => (catalog[provider] || []).find((entry) => entry.slug === slug);

  fake.setRoute('GET', '/nguonc/api/films/phim-moi-cap-nhat', (request, response, ctx) => {
    const page = Number(ctx.query.get('page') || 1);
    const items = page === 1 ? listed('nguonc').map((entry) => nguoncListItem(entry, img)) : [];
    json(response, 200, {
      status: 'success',
      paginate: { current_page: page, total_page: 1, total_items: items.length, items_per_page: 24 },
      items
    });
  });
  fake.setRoute('GET', '/nguonc/api/film/*', (request, response, ctx) => {
    const entry = find('nguonc', decodeURIComponent(ctx.path.split('/').pop()));
    if (!entry || entry.detail) return json(response, entry?.detail || 404, { status: 'error', message: 'Not found' });
    json(response, 200, nguoncDetail(entry, img));
  });
  fake.setRoute('GET', '/kkphim/danh-sach/phim-moi-cap-nhat-v3', (request, response, ctx) => {
    const page = Number(ctx.query.get('page') || 1);
    const items = page === 1 ? listed('kkphim').map((entry) => kkphimListItem(entry, img)) : [];
    json(response, 200, {
      status: true,
      msg: 'done',
      items,
      pagination: { totalItems: items.length, totalItemsPerPage: 24, currentPage: page, totalPages: 1 }
    });
  });
  fake.setRoute('GET', '/kkphim/phim/*', (request, response, ctx) => {
    const entry = find('kkphim', decodeURIComponent(ctx.path.split('/').pop()));
    if (!entry || entry.detail) return json(response, entry?.detail || 404, { status: false, msg: 'Movie not found', movie: null });
    json(response, 200, kkphimDetail(entry, img));
  });
  fake.setRoute('POST', '/revalidate', (request, response, ctx) => {
    let tags = [];
    try { tags = JSON.parse(ctx.body).tags || []; } catch { /* answered as an empty batch */ }
    json(response, 200, { ok: true, tags });
  });
}

// ---- cycles ------------------------------------------------------------------------------------

/**
 * Wait until the heartbeat reports a successful cycle that started at or after `sinceMs`
 * (epoch ms). Fails at once when the worker exits. Returns the heartbeat plus parsed times.
 */
export async function waitForCycle(kit, worker, redisUrl, sinceMs, { timeoutMs = 30000 } = {}) {
  const heartbeat = await kit.waitFor(async () => {
    if (worker.exit) throw new Error('worker exited ' + JSON.stringify(worker.exit) + '\n' + worker.tail());
    const current = await kit.readHeartbeat(redisUrl);
    if (current?.status !== 'ok' || !current.last_success_at) return null;
    return Date.parse(current.last_cycle_started_at) >= sinceMs ? current : null;
  }, { timeoutMs, intervalMs: 50, what: 'a worker cycle started after ' + new Date(sinceMs).toISOString() })
    .catch((error) => { throw new Error(error.message + '\nworker log tail:\n' + worker.tail(40)); });
  return {
    ...heartbeat,
    startedMs: Date.parse(heartbeat.last_cycle_started_at),
    endedMs: Date.parse(heartbeat.last_success_at)
  };
}

/** Fake upstream calls recorded inside a cycle's [start, end] window. */
export function callsDuring(fake, cycle, filter = {}) {
  return fake.calls(filter).filter((call) => call.at >= cycle.startedMs && call.at <= cycle.endedMs + 5);
}

export function revalidationsDuring(fake, cycle) {
  return callsDuring(fake, cycle, { method: 'POST', prefix: '/revalidate' }).map((call) => ({
    secret: call.headers['x-blueflare-revalidate'],
    tags: JSON.parse(call.body).tags
  }));
}

/** The last `[worker] <provider> head imported=... skippedUnchanged=... detailFailures=...` line after log index `from`. */
export function headStats(worker, provider, from = 0) {
  const pattern = new RegExp('\\[worker\\] ' + provider + ' head imported=(\\d+) skippedUnchanged=(\\d+) detailFailures=(\\d+)');
  const lines = worker.logs().slice(from).filter((line) => pattern.test(line));
  if (!lines.length) return null;
  const [, imported, skipped, failed] = lines.at(-1).match(pattern);
  return { imported: Number(imported), skipped: Number(skipped), failed: Number(failed) };
}

/** Log lines after index `from` matching `pattern`. */
export function logLines(worker, pattern, from = 0) {
  return worker.logs().slice(from).filter((line) => pattern.test(line));
}

// ---- database ----------------------------------------------------------------------------------

export async function movieBySlug(pool, slug) {
  return (await pool.query('SELECT * FROM movies WHERE canonical_slug=$1', [slug])).rows[0] || null;
}

export async function sourcesOf(pool, provider, slug) {
  return (await pool.query(
    'SELECT s.*, m.canonical_slug FROM movie_provider_sources s JOIN movies m ON m.id=s.movie_id ' +
    'WHERE s.provider=$1 AND s.provider_slug=$2',
    [provider, slug]
  )).rows;
}

export async function providerHealth(pool, provider) {
  return (await pool.query('SELECT * FROM provider_health WHERE provider=$1', [provider])).rows[0] || null;
}

/**
 * Start fake upstream + worker on a fresh per-file stack. `env` overrides workerEnv; the default
 * here is a 1 s interval so cycles follow each other closely (the cycle deadline stays >= 60 s).
 */
export async function startCycleStack(label, { env = {}, catalog, waitForHeartbeat = true } = {}) {
  const [kit, upstream] = await Promise.all([import('./stack.js'), import('./fakeUpstream.js')]);
  const stack = await kit.openTestStack(label);
  const fake = await upstream.startFakeUpstream();
  if (catalog) serveCatalog(fake, catalog);
  const workerOptions = { databaseUrl: stack.databaseUrl, redisUrl: stack.redisUrl, fake };
  const spawn = (overrides = {}) => kit.spawnWorker({
    ...workerOptions,
    ...overrides,
    env: { SYNC_INTERVAL_MS: 1000, ...env, ...(overrides.env || {}) }
  });
  const worker = await spawn({ waitForHeartbeat });
  return { kit, upstream, stack, fake, worker, spawn };
}

/** Stop everything a startCycleStack (plus extra handles) started; every step runs. */
export async function closeCycleStack(parts = {}, extra = []) {
  const errors = [];
  for (const step of [...extra, () => parts.worker?.stop(), () => parts.fake?.close(), () => parts.stack?.close()]) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors[0];
}
