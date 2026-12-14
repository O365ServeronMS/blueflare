#!/usr/bin/env node
// Latency benchmark for the API origin and the Next SSR pages.
//
// Read-only: sequential GETs only, at most MAX_REQUESTS requests and MAX_RUNTIME_MS of wall time,
// never touches Valkey or PostgreSQL directly. Like any visitor it does create response cache
// keys. Cold API samples come from keys nobody has asked for yet (random deep pages, slugs taken
// from them, random search keywords); each sample is classified by `x-blueflare-cache`.
//
//   node scripts/latency-bench.mjs [--api URL] [--next URL] [--out DIR] [--compare FILE.json]
//                                  [--skip-next] [--seed N]
//
// Writes <out>/latency-<ts>.json and .md (default out: ~/.claude/reports/blueflare).
// `--compare old.json` also prints the p50/p95 difference per cell.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const MAX_REQUESTS = 1000;
const MAX_RUNTIME_MS = 180_000;
const COLD_N = 20;
const WARM_API_N = 100;
const NEXT_WARM_N = 20;
const NEXT_WARM_PRIME = 3;
const NEXT_COLD_N = 12;
const STALE_PAUSE_MS = 200;
const LIST_TYPES = ['phim-moi-cap-nhat', 'phim-le', 'phim-bo', 'hoat-hinh', 'tv-shows'];
const RATING_TYPES = ['phim-le', 'phim-bo', 'tv-shows'];
// People with the most credits (spec A1): their pages are the slowest person builds.
const HEAVY_PEOPLE = ['nguoi-119143', 'nguoi-9705', 'nguoi-1072774'];

function parseArgs(argv) {
  const args = {
    api: 'http://127.0.0.1:3200',
    next: 'http://127.0.0.1:3100',
    out: path.join(homedir(), '.claude/reports/blueflare'),
    compare: null,
    skipNext: false,
    seed: Date.now() % 2147483647
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--api') args.api = argv[++i];
    else if (flag === '--next') args.next = argv[++i];
    else if (flag === '--out') args.out = argv[++i];
    else if (flag === '--compare') args.compare = argv[++i];
    else if (flag === '--skip-next') args.skipNext = true;
    else if (flag === '--seed') args.seed = Number(argv[++i]);
    else if (flag === '--help' || flag === '-h') {
      console.log('usage: node scripts/latency-bench.mjs [--api URL] [--next URL] [--out DIR] [--compare FILE.json] [--skip-next] [--seed N]');
      process.exit(0);
    } else {
      console.error('unknown argument: ' + flag);
      process.exit(2);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

// Small deterministic PRNG (mulberry32) so a run can be repeated with --seed.
let seedState = args.seed >>> 0;
function random() {
  seedState = (seedState + 0x6D2B79F5) >>> 0;
  let t = seedState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const randInt = (min, max) => min + Math.floor(random() * (max - min + 1));
const pick = (list) => list[Math.floor(random() * list.length)];
function shuffle(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const started = performance.now();
let requestCount = 0;
class BudgetExceeded extends Error {}

async function get(url) {
  if (requestCount >= MAX_REQUESTS) throw new BudgetExceeded('request budget of ' + MAX_REQUESTS + ' reached');
  if (performance.now() - started > MAX_RUNTIME_MS) throw new BudgetExceeded('runtime budget of ' + MAX_RUNTIME_MS + ' ms reached');
  requestCount += 1;
  const t0 = performance.now();
  const response = await fetch(url, { method: 'GET', headers: { 'user-agent': 'blueflare-latency-bench' } });
  const body = Buffer.from(await response.arrayBuffer());
  const ms = performance.now() - t0;
  return { status: response.status, ms, body, cache: response.headers.get('x-blueflare-cache') };
}

async function getJson(url) {
  const result = await get(url);
  let data = null;
  try { data = JSON.parse(result.body.toString('utf8')); } catch { data = null; }
  return { ...result, data };
}

function readSteal() {
  try {
    const line = readFileSync('/proc/stat', 'utf8').split('\n').find((row) => row.startsWith('cpu '));
    const fields = line.trim().split(/\s+/).slice(1).map(Number);
    return { total: fields.reduce((sum, value) => sum + value, 0), steal: fields[7] || 0 };
  } catch {
    return null;
  }
}

// cells[name] = { warm: [], cold: [], other: {header: count}, statuses: {code: count}, sizes: [] }
const cells = new Map();
function cell(name) {
  if (!cells.has(name)) cells.set(name, { warm: [], cold: [], other: {}, statuses: {}, html: [], rsc: [] });
  return cells.get(name);
}

const COLD_HEADERS = new Set(['POSTGRES']);
const WARM_HEADERS = new Set(['VALKEY-HIT']);

/**
 * One API sample, classified by x-blueflare-cache. 404s carry no cache header; those count as
 * cold only when the caller knows the key is fresh (`assumeColdWithoutHeader`).
 */
async function apiSample(name, url, { assumeColdWithoutHeader = false } = {}) {
  const result = await getJson(url);
  const target = cell(name);
  target.statuses[result.status] = (target.statuses[result.status] || 0) + 1;
  const header = result.cache;
  if (header && COLD_HEADERS.has(header)) target.cold.push(result.ms);
  else if (header && WARM_HEADERS.has(header)) target.warm.push(result.ms);
  else if (!header && assumeColdWithoutHeader) target.cold.push(result.ms);
  else {
    const label = header || 'none';
    target.other[label] = (target.other[label] || 0) + 1;
    if (header === 'VALKEY-STALE-SERVED') await sleep(STALE_PAUSE_MS);
  }
  return result;
}

const RSC_PATTERN = /<script>self\.__next_f\.push\(([\s\S]*?)\)<\/script>/g;
function rscBytes(html) {
  let total = 0;
  for (const match of html.matchAll(RSC_PATTERN)) total += Buffer.byteLength(match[1]);
  return total;
}

async function nextSample(name, url, bucket) {
  const result = await get(url);
  const target = cell(name);
  target.statuses[result.status] = (target.statuses[result.status] || 0) + 1;
  target[bucket].push(result.ms);
  target.html.push(result.body.length);
  target.rsc.push(rscBytes(result.body.toString('utf8')));
  return result;
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index];
}
function stats(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (value) => Math.round(value * 10) / 10;
  return { n: sorted.length, p50: round(quantile(sorted, 0.5)), p95: round(quantile(sorted, 0.95)), max: round(sorted[sorted.length - 1]) };
}
const median = (values) => (values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : null);

function randomToken(length) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[Math.floor(random() * alphabet.length)];
  return out;
}

const api = (route) => args.api + route;
const nextUrl = (route) => args.next + route;
const enc = encodeURIComponent;

async function discover() {
  // One page-1 request per type tells the page count; it is also a warm-or-cold list sample.
  const totals = {};
  for (const type of LIST_TYPES) {
    const result = await apiSample('list:' + type + ':p1', api('/api/list?type=' + type + '&page=1'));
    totals[type] = result.data?.data?.params?.pagination?.totalPages || 1;
  }
  const ratingTotals = {};
  for (const type of RATING_TYPES) {
    const result = await apiSample('list-rating:' + type + ':p1', api('/api/list?type=' + type + '&sort=rating&page=1'));
    ratingTotals[type] = result.data?.data?.params?.pagination?.totalPages || 1;
  }
  return { totals, ratingTotals };
}

function deepPages(total, count) {
  // Half shallow (past the prewarmed 1..3), half deep; distinct, so every key is new to this run.
  const pages = new Set();
  const shallowMax = Math.min(total, 20);
  let guard = 0;
  while (pages.size < count && guard < count * 20) {
    guard += 1;
    const deep = pages.size % 2 === 1 || shallowMax < 4;
    const value = deep ? randInt(Math.max(4, Math.floor(total / 2)), Math.max(4, total)) : randInt(4, Math.max(4, shallowMax));
    pages.add(Math.min(value, Math.max(total, 1)));
    if (total < 4) break;
  }
  return [...pages];
}

async function runApiCold(discovered, slugPool) {
  const { totals, ratingTotals } = discovered;
  const listItems = [];
  for (const type of LIST_TYPES) {
    for (const pageNumber of deepPages(totals[type], COLD_N)) {
      const result = await apiSample('list:' + type, api('/api/list?type=' + type + '&page=' + pageNumber));
      for (const item of result.data?.data?.items || []) listItems.push(item);
    }
  }
  for (const type of RATING_TYPES) {
    for (const pageNumber of deepPages(ratingTotals[type], COLD_N)) {
      await apiSample('list-rating:' + type, api('/api/list?type=' + type + '&sort=rating&page=' + pageNumber));
    }
  }

  // Slugs from the deep pages: rarely visited, so their movie/reviews/recommendation keys are cold.
  const slugs = shuffle([...new Set(listItems.map((item) => item.slug).filter(Boolean))]);
  slugPool.push(...slugs);
  const takeSlugs = (count) => slugPool.splice(0, count);

  const people = new Set();
  for (const slug of takeSlugs(COLD_N)) {
    const result = await apiSample('movie', api('/api/movie/' + enc(slug)));
    for (const person of result.data?.movie?.people?.cast || []) if (person.slug) people.add(person.slug);
  }
  for (let i = 0; i < COLD_N; i += 1) {
    await apiSample('movie-404', api('/api/movie/bench-missing-' + randomToken(12)), { assumeColdWithoutHeader: true });
  }
  for (const slug of takeSlugs(COLD_N)) {
    await apiSample('reviews', api('/api/movies/' + enc(slug) + '/reviews?page=1&limit=10'));
  }
  for (const slug of takeSlugs(COLD_N)) {
    await apiSample('recommendations', api('/api/recommendations/' + enc(slug)));
  }

  const titles = listItems.map((item) => String(item.name || '')).filter((name) => name.length >= 3);
  for (let i = 0; i < COLD_N; i += 1) {
    const words = pick(titles).split(/\s+/).filter(Boolean);
    const start = randInt(0, Math.max(0, words.length - 1));
    const keyword = words.slice(start, start + randInt(1, 2)).join(' ');
    await apiSample('search', api('/api/search?keyword=' + enc(keyword) + '&page=' + randInt(1, 3)));
  }
  // 1–2 character keywords cannot use the trigram index. A random page keeps each key new.
  for (let i = 0; i < COLD_N; i += 1) {
    const keyword = randomToken(randInt(1, 2));
    await apiSample('search-short', api('/api/search?keyword=' + enc(keyword) + '&page=' + randInt(1, 40)));
  }

  for (const slug of shuffle([...people]).slice(0, COLD_N)) {
    await apiSample('person', api('/api/person/' + enc(slug)));
  }
  // Heavy people: role all/cast on random pages (person keys live an hour; page keeps them new).
  for (let i = 0; i < COLD_N; i += 1) {
    const slug = HEAVY_PEOPLE[i % HEAVY_PEOPLE.length];
    const role = i % 2 === 0 ? 'all' : 'cast';
    await apiSample('person-heavy', api('/api/person/' + slug + '?role=' + role + '&page=' + randInt(1, 30)));
  }

  const cardPool = shuffle(listItems.map((item) => item.slug).filter(Boolean));
  for (let i = 0; i < COLD_N; i += 1) {
    const chosen = shuffle(cardPool).slice(0, 20);
    await apiSample('cards', api('/api/cards?slugs=' + enc(chosen.join(','))));
  }
}

async function runApiWarm(movieSlug) {
  const routes = [
    ['warm:home-data', api('/api/home-data')],
    ['warm:list-p1', api('/api/list?type=phim-moi-cap-nhat&page=1')],
    ['warm:movie', api('/api/movie/' + enc(movieSlug))]
  ];
  for (const [name, url] of routes) {
    await getJson(url); // prime
    for (let i = 0; i < WARM_API_N; i += 1) await apiSample(name, url);
  }
}

async function runNext(discovered, slugPool, peoplePool) {
  const { totals, ratingTotals } = discovered;
  const coldMovies = slugPool.splice(0, NEXT_COLD_N);
  const warmMovie = slugPool.shift();
  const warmPerson = peoplePool[0] || HEAVY_PEOPLE[0];
  const warmPages = [
    ['next:/', '/'],
    ['next:/list/[type]', '/list/phim-le'],
    ['next:/list/[type]?sort=rating', '/list/phim-le?sort=rating'],
    ['next:/movie/[slug]', '/movie/' + enc(warmMovie)],
    ['next:/person/[slug]', '/person/' + enc(warmPerson)]
  ];
  for (const [name, route] of warmPages) {
    // Every Next worker keeps its own "use cache" store: prime each a few times first.
    for (let i = 0; i < NEXT_WARM_PRIME; i += 1) await get(nextUrl(route));
    for (let i = 0; i < NEXT_WARM_N; i += 1) await nextSample(name, nextUrl(route), 'warm');
  }

  for (const slug of coldMovies) await nextSample('next:/movie/[slug]', nextUrl('/movie/' + enc(slug)), 'cold');
  const seenListPages = new Set();
  for (let i = 0; i < NEXT_COLD_N; i += 1) {
    const type = pick(LIST_TYPES);
    const pageNumber = randInt(4, Math.max(4, totals[type]));
    if (seenListPages.has(type + pageNumber)) continue;
    seenListPages.add(type + pageNumber);
    await nextSample('next:/list/[type]', nextUrl('/list/' + type + '?page=' + pageNumber), 'cold');
  }
  for (let i = 0; i < NEXT_COLD_N; i += 1) {
    const type = pick(RATING_TYPES);
    const pageNumber = randInt(2, Math.max(2, ratingTotals[type]));
    await nextSample('next:/list/[type]?sort=rating', nextUrl('/list/' + type + '?sort=rating&page=' + pageNumber), 'cold');
  }
  for (const slug of peoplePool.slice(1, 1 + NEXT_COLD_N)) {
    await nextSample('next:/person/[slug]', nextUrl('/person/' + enc(slug)), 'cold');
  }
}

function buildReport(meta) {
  const rows = [];
  for (const [name, data] of cells) {
    rows.push({
      name,
      warm: stats(data.warm),
      cold: stats(data.cold),
      other: data.other,
      statuses: data.statuses,
      htmlBytes: median(data.html),
      rscBytes: median(data.rsc)
    });
  }
  return { ...meta, cells: rows };
}

function fmt(value) {
  return value === null || value === undefined ? '-' : String(value);
}

function markdown(report) {
  const lines = [];
  lines.push('# Latency bench ' + report.startedAt);
  lines.push('');
  lines.push('API `' + report.api + '`, Next `' + report.next + '`, seed ' + report.seed + ', ' + report.requests + ' requests in ' + Math.round(report.durationMs / 1000) + ' s, CPU steal ' + report.stealPercent + '%' + (report.noisy ? ' **(noisy: steal > 10%)**' : '') + (report.aborted ? ' **aborted: ' + report.aborted + '**' : ''));
  lines.push('');
  lines.push('Times in ms (total time incl. body). Cold = `x-blueflare-cache: POSTGRES` (404 routes: fresh random slug, no header). Warm = `VALKEY-HIT` (API) or primed (Next).');
  lines.push('');
  lines.push('| Cell | cold n | cold p50 | cold p95 | cold max | warm n | warm p50 | warm p95 | warm max | excluded | HTML B | RSC B |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of report.cells) {
    const other = Object.entries(row.other).map(([key, count]) => key + '=' + count).join(' ');
    lines.push('| ' + [
      row.name,
      fmt(row.cold?.n), fmt(row.cold?.p50), fmt(row.cold?.p95), fmt(row.cold?.max),
      fmt(row.warm?.n), fmt(row.warm?.p50), fmt(row.warm?.p95), fmt(row.warm?.max),
      other || '-', fmt(row.htmlBytes), fmt(row.rscBytes)
    ].join(' | ') + ' |');
  }
  return lines.join('\n') + '\n';
}

function compareTable(previous, current) {
  const before = new Map(previous.cells.map((row) => [row.name, row]));
  const lines = ['| Cell | bucket | p50 before → after | p95 before → after | n before/after |', '| --- | --- | --- | --- | --- |'];
  for (const row of current.cells) {
    const old = before.get(row.name);
    for (const bucket of ['cold', 'warm']) {
      const a = old?.[bucket];
      const b = row[bucket];
      if (!a && !b) continue;
      const diff = (key) => (a && b ? fmt(a[key]) + ' → ' + fmt(b[key]) + ' (' + (b[key] - a[key] >= 0 ? '+' : '') + (Math.round((b[key] - a[key]) * 10) / 10) + ')' : fmt(a?.[key]) + ' → ' + fmt(b?.[key]));
      lines.push('| ' + row.name + ' | ' + bucket + ' | ' + diff('p50') + ' | ' + diff('p95') + ' | ' + fmt(a?.n) + '/' + fmt(b?.n) + ' |');
    }
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const startedAt = new Date().toISOString();
  const stealBefore = readSteal();
  const slugPool = [];
  let aborted = null;
  let discovered = null;
  try {
    discovered = await discover();
    await runApiCold(discovered, slugPool);
    const warmSlug = slugPool.shift();
    if (warmSlug) await runApiWarm(warmSlug);
    if (!args.skipNext) {
      const peoplePool = [];
      for (const slug of slugPool.splice(0, 6)) {
        const result = await getJson(api('/api/movie/' + enc(slug)));
        for (const person of result.data?.movie?.people?.cast || []) if (person.slug) peoplePool.push(person.slug);
      }
      await runNext(discovered, slugPool, shuffle([...new Set(peoplePool)]));
    }
  } catch (error) {
    if (!(error instanceof BudgetExceeded)) throw error;
    aborted = error.message;
  }
  const stealAfter = readSteal();
  let stealPercent = null;
  if (stealBefore && stealAfter && stealAfter.total > stealBefore.total) {
    stealPercent = Math.round(((stealAfter.steal - stealBefore.steal) / (stealAfter.total - stealBefore.total)) * 1000) / 10;
  }
  const report = buildReport({
    startedAt,
    api: args.api,
    next: args.skipNext ? null : args.next,
    seed: args.seed,
    requests: requestCount,
    durationMs: Math.round(performance.now() - started),
    stealPercent,
    noisy: stealPercent !== null && stealPercent > 10,
    aborted
  });

  mkdirSync(args.out, { recursive: true });
  const stamp = startedAt.replace(/[:.]/g, '-');
  const jsonPath = path.join(args.out, 'latency-' + stamp + '.json');
  const mdPath = path.join(args.out, 'latency-' + stamp + '.md');
  let md = markdown(report);
  if (args.compare) {
    const previous = JSON.parse(readFileSync(args.compare, 'utf8'));
    md += '\n## Compared with ' + path.basename(args.compare) + '\n\n' + compareTable(previous, report);
  }
  writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n');
  writeFileSync(mdPath, md);
  process.stdout.write(md);
  if (report.noisy) console.warn('WARNING: CPU steal ' + stealPercent + '% > 10%: measurements are noisy');
  console.log('\nreport: ' + jsonPath + '\n        ' + mdPath);
}

main().catch((error) => {
  console.error('latency-bench failed:', error);
  process.exit(1);
});
