#!/usr/bin/env node
// Read-only check of the live site, for scripts/deploy.sh: once before a deploy, once after. No accounts,
// no credentials, no provider or model call, about 150 small requests.
//
//   node scripts/prod-check.mjs --out result.json [--no-browser]     exit 0 when it ran, whatever it found
//   node scripts/prod-check.mjs --failing [before.json] after.json   prints what fails now (and did not before)
//
// Only the comparison may roll a deploy back. Of 53 runs of the old checklist, 4 advised a rollback, each for
// something older than the deploy or for the seconds of the restart itself. So a check fails only when it
// fails twice, and counts only when it did not fail before.
// The names are public (commit status, issue); a security check shows up as "bảo mật" and nothing more.
import http from 'node:http';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] === '--failing') {
  const failed = (file) => JSON.parse(readFileSync(file, 'utf8')).checks.filter((c) => c.status === 'FAIL');
  const before = new Set(argv.length > 2 ? failed(argv[1]).map((c) => c.id) : []);
  const now = failed(argv.at(-1)).filter((c) => !before.has(c.id));
  const names = [...new Set(now.map((c) => (c.secret ? 'bảo mật' : c.name)))];
  if (names.length) console.log(names.slice(0, 5).join(', ') + (names.length > 5 ? ` và ${names.length - 5} mục khác` : ''));
  process.exit(0);
}
const out = argv[argv.indexOf('--out') + 1];
if (!argv.includes('--out') || !out) { console.error('usage: prod-check.mjs --out <file> [--no-browser]'); process.exit(2); }

class Skip extends Error {}
const TARGETS = {
  web: { host: '127.0.0.1', port: 3100, lib: http },
  api: { host: '127.0.0.1', port: 3200, lib: http },
  phim: { host: 'phim.bluesia.net', port: 443, lib: https },
  img: { host: 'img.bluesia.net', port: 443, lib: https },
  // Caddy itself, past Cloudflare; its certificate is for Cloudflare only.
  caddy: { host: '127.0.0.1', port: 443, lib: https, servername: 'phim.bluesia.net', rejectUnauthorized: false, vhost: 'phim.bluesia.net' }
};
function ask(target, url, { method = 'GET', headers = {}, body } = {}) {
  const { lib, vhost, ...to } = TARGETS[target];
  return new Promise((resolve, reject) => {
    const req = lib.request({ ...to, path: url, method, agent: false, headers: { 'user-agent': 'blueflare-prod-check', ...(vhost ? { host: vhost } : {}), ...headers } }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part));
      // Cloudflare allows 10 /api/auth/* requests a minute from one address: that proves nothing either way.
      if (res.statusCode === 429) reject(new Skip(`${target}${url} -> 429, rate limited`));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
      res.on('error', reject);
    });
    req.setTimeout(15_000, () => req.destroy(new Error('no answer in 15 s')));
    req.on('error', (error) => reject(new Error(`${method} ${target}${url}: ${error.message}`)));
    req.end(body);
  });
}
const run = (cmd, args, ms = 20_000) => new Promise((resolve) => execFile(cmd, args, { timeout: ms, maxBuffer: 32e6 }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr })));
const skip = (why) => { throw new Skip(why); };
const must = (ok, why) => { if (!ok) throw new Error(why); };
const count = (text, needle) => text.split(needle).length - 1;
// Cloudflare may still hold the page of the version before: a query it has not seen goes to the origin.
const fresh = (url) => url + (url.includes('?') ? '&' : '?') + '_check=' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const json = async (url) => { const r = await ask('api', url); must(r.status === 200, `${url} -> ${r.status}`); return JSON.parse(r.text); };
async function page(target, url, ...needles) {
  const r = await ask(target, target === 'phim' ? fresh(url) : url);
  must(r.status === 200, `${target}${url} -> ${r.status}`);
  // Next answers 200 for notFound() and error.tsx, and every page embeds the not-found text: look for content.
  for (const needle of needles) must(r.text.includes(needle), `${target}${url} has no ${needle} (${r.text.length} bytes)`);
  return r;
}

const checks = [];
const check = (id, name, fn) => checks.push({ id, name, fn });
const secure = (id, what, fn) => checks.push({ id, name: what, fn, secret: true });
const LINK = 'href="/movie/';
// Shared by several checks; a failure is not kept, so the second try asks again.
const once = (fn) => { let kept; return () => (kept ??= fn().catch((error) => { kept = undefined; throw error; })); };
const sample = once(async () => {
  const [films, series] = await Promise.all(['phim-le', 'phim-bo'].map((type) => json(`/api/list?type=${type}&page=1`)));
  const slugs = [films.data.items[0].slug, films.data.items[1].slug, series.data.items[0].slug];
  return { slugs, films, movies: await Promise.all(slugs.map((slug) => json('/api/movie/' + slug))) };
});

check('home', 'trang chủ', async () => { const r = await page('web', '/', '<h1'); must(count(r.text, LINK) >= 10, `only ${count(r.text, LINK)} movie links`); });
for (const n of [1, 2, 3]) check('list-' + n, 'danh sách phim', async () => { const r = await page('web', `/list/phim-le?page=${n}`, '<h1'); must(count(r.text, LINK) >= 10, `only ${count(r.text, LINK)} movie links`); });
for (const type of ['phim-bo', 'hoat-hinh', 'tv-shows', 'phim-moi-cap-nhat']) check('list-' + type, 'danh sách phim', () => page('web', '/list/' + type, '<h1', LINK));
check('paging', 'phân trang', () => page('web', '/list/phim-le?page=2', 'href="/list/phim-le'));
check('sort', 'sắp theo điểm', () => page('web', '/list/phim-le?sort=rating', '<h1', LINK));
check('search', 'tìm kiếm', () => page('web', '/search?q=a', '<h1', LINK));
check('auth-pages', 'đăng nhập, đăng ký', () => Promise.all(['/login', '/signup'].map((url) => page('web', url, '<form'))));
check('movie', 'trang phim', async () => { const { slugs } = await sample(); await Promise.all(slugs.map((slug) => page('web', '/movie/' + slug, '<h1'))); });
check('person', 'trang diễn viên', async () => {
  const cast = (await sample()).movies.map((m) => m.movie.people?.cast?.[0]?.slug).find(Boolean) ?? skip('no credits in the sample');
  await page('web', '/person/' + cast, '<h1');
});
check('not-found', 'trang không tồn tại', async () => { const r = await ask('web', '/movie/zz-does-not-exist-123'); must(r.status < 500 && !r.text.includes('<h1'), `${r.status}, or it shows a movie`); });
check('public', 'site qua Cloudflare', async () => { const { slugs } = await sample(); await Promise.all(['/', '/list/phim-le?page=2', '/movie/' + slugs[0]].map((url) => page('phim', url, '<h1', LINK))); });
check('assets', 'file JS/CSS', async () => {
  const { slugs } = await sample();
  const pages = await Promise.all(['/', '/list/phim-le', '/movie/' + slugs[0], '/login', '/search?q=a'].map((url) => ask('web', url)));
  const files = [...new Set(pages.flatMap((r) => r.text.match(/\/_next\/static\/[\w./~-]+\.(?:js|css|woff2)/g) ?? []))];
  must(files.length >= 10, `only ${files.length} files referenced`);
  const got = await pool(files.flatMap((file) => [['web', file], ['phim', file]]), 8, async ([target, file]) => [target, file, await ask(target, file)]);
  const bad = got.filter(([, file, r]) => r.status !== 200 || !r.text.length || (/\.(js|css)$/.test(file) && /html/.test(r.headers['content-type'])));
  must(!bad.length, bad.slice(0, 3).map(([target, file, r]) => `${target}${file} -> ${r.status}`).join('; '));
});
check('images', 'ảnh', async () => {
  const html = (await ask('web', '/')).text;
  const urls = ['m', 'd'].map((kind) => html.match(new RegExp(`/i/${kind}/[0-9a-f-]{36}\\.webp`))?.[0]);
  must(urls.every(Boolean), 'home shows no image of one variant');
  for (const url of urls) { const r = await ask('img', url); must(r.status === 200 && r.headers['content-type'] === 'image/webp', `${url} -> ${r.status} ${r.headers['content-type']}`); }
});
// A visitor between two versions asks for files that are gone; a 404 that is kept hides the file when it comes back.
check('gone', 'hạn lưu 404 trên Cloudflare', async () => {
  const id = randomUUID();
  for (const [target, url] of [['phim', `/_next/static/chunks/${id}.js`], ['img', `/i/m/${id}.webp`]]) {
    const r = await ask(target, url);
    const kept = r.headers['cache-control'] ?? '';
    must(r.status === 404 && !(Number(kept.match(/max-age=(\d+)/)?.[1]) > 60), `${target}${url} -> ${r.status} ${kept}`);
  }
});
check('health', 'API health', async () => { const h = await json('/api/health'); must(h.status === 'ok', `status ${h.status}`); });
check('home-data', 'API trang chủ', async () => { const d = await json('/api/home-data'); for (const key of ['heroMovies', 'newMovies', 'phimLe', 'phimBo', 'hoatHinh']) must((d[key]?.items ?? d[key])?.length > 0, `${key} is empty`); });
check('movie-api', 'API phim', async () => {
  const { movies } = await sample();
  for (const m of movies) {
    must(m.movie?.slug && m.movie.name && Array.isArray(m.episodes) && Array.isArray(m.sources), 'a field is missing');
    const s = m.movie.reviewSummary;
    must(s === null || (typeof s === 'object' && 'label' in s && 'why' in s), 'reviewSummary has another shape');
  }
  must(movies.some((m) => m.sources.length), 'no sample movie has a source');
});
check('cards', 'API thẻ phim', async () => { const { slugs } = await sample(); const [a, b] = await Promise.all([`${slugs[0]},${slugs[1]}`, `${slugs[1]},${slugs[0]}`].map((s) => json('/api/cards?slugs=' + s))); must(a.items.length === 2 && JSON.stringify(a) === JSON.stringify(b), 'wrong number, or the order changes the body'); });
check('search-api', 'API tìm kiếm', async () => { const { films } = await sample(); const word = films.data.items[0].name.split(/\s+/)[0]; const r = await json('/api/search?keyword=' + encodeURIComponent(word)); must((r.data?.items ?? r.items ?? []).length > 0, `nothing for "${word}"`); });

// Refusals and leaks. A refused request must stay refused; nothing here tries to get in.
const SECRET = /TMDB_API_KEY|MDBLIST|TURNSTILE_SECRET|WORKER_CONTROL_TOKEN|postgres:\/\/|BEGIN [A-Z ]*PRIVATE KEY|ADMIN_EMAILS/i;
const refused = (r, allowed, what) => must(allowed.includes(r.status), `${what} -> ${r.status}`);
secure('revalidate', 'revalidate without its secret', async () => { for (const target of ['web', 'phim', 'caddy']) refused(await ask(target, '/api/internal/revalidate', { method: 'POST' }), [401, 403, 404], target); });
secure('img-host', 'account routes on the image host', async () => { for (const url of ['/api/auth/session', '/api/me', '/api/me/favorites']) refused(await ask('img', url), [404], url); });
secure('no-session', 'account routes without a session', async () => {
  const seen = await Promise.all(['/api/me/favorites', '/api/me/admin/users', '/api/me/admin/users/00000000-0000-0000-0000-000000000000', '/api/me/does-not-exist', '/api/me/../auth/session'].map(async (url) => [url, await ask('phim', url)]));
  for (const [url, r] of seen) { refused(r, url.includes('..') ? [400, 401, 403, 404] : [401, 403, 404, 405], url); must(!/at .*\.(js|ts):\d+|node_modules|pg_/i.test(r.text), url + ' shows internals'); }
  const cc = seen[0][1].headers['cache-control'] ?? ''; must(/no-store|private/.test(cc) && !/public/.test(cc), `cache-control ${cc}`);
  refused(await ask('phim', '/api/me/favorites', { headers: { 'x-forwarded-for': '1.2.3.4' } }), [401], 'forged X-Forwarded-For');
});
secure('foreign-writes', 'writes from another origin or without a cookie', async () => {
  refused(await ask('phim', '/api/me/import', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' }), [401, 403, 404], 'POST import');
  refused(await ask('phim', '/api/me/favorites', { method: 'DELETE' }), [401, 403, 404, 405], 'DELETE favorites');
  refused(await ask('phim', '/', { method: 'PUT' }), [400, 401, 403, 404, 405], 'PUT /');
});
secure('authdirect', 'login past Cloudflare', async () => refused(await ask('caddy', '/api/auth/session'), [403], '@authdirect'));
secure('headers', 'response headers', async () => {
  const { headers: h } = await ask('phim', fresh('/'));
  must(h['x-content-type-options'] === 'nosniff' && h['x-frame-options'] === 'DENY' && h['referrer-policy'], 'a security header is missing');
  must(!h['set-cookie'], '/ sets a cookie');
});
secure('files', 'private files', async () => {
  for (const [target, r] of await pool(['web', 'phim', 'img'].flatMap((t) => ['/.git/HEAD', '/backups/', '/data/images/', '/docker-compose.yml', '/package.json', '/..%2f..%2fetc/passwd'].map((u) => [t, u])), 6, async ([t, u]) => [t + u, await ask(t, u)]))
    must(r.status < 500 && !(r.status === 200 && /^ref: |root:x:|"dependencies"|^services:/m.test(r.text)), `${target} -> ${r.status}`);
});
secure('leaks', 'secrets or addresses in a page', async () => {
  for (const url of ['/', '/login', '/signup', '/admin']) { const { text } = await ask('web', url); must(!SECRET.test(text), url + ' names a secret'); if (url === '/admin') must(!/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/i.test(text), 'an address on /admin'); }
});
secure('injection', 'odd input', async () => {
  const xss = await ask('web', '/search?q=' + encodeURIComponent('<script>alert(1337)</script>')); must(!xss.text.includes('<script>alert(1337)</script>'), 'search echoes a script');
  const urls = ['/movie/%27%20OR%201%3D1--', '/person/%27%3B%20SELECT%201--', '/list/phim-le?page=-1', '/list/phim-le?page=abc', '/list/phim-le?page=99999999999999999999', '/list/phim-le?page=1&page=2', '/list/constructor', '/search?q=%00', '/search?q=' + 'a'.repeat(4000)];
  for (const [url, r] of await pool(urls, 4, async (url) => [url, await ask('web', url)])) must(r.status < 500 && !/syntax error|PostgresError|SQLSTATE|ECONNREFUSED/i.test(r.text), `${url.slice(0, 40)} -> ${r.status}`);
});
secure('redirect', 'redirect to another site', async () => {
  for (const url of ['/login?returnTo=https://evil.example/x', '/login?returnTo=//evil.example', '/signup?returnTo=javascript:alert(1)']) {
    const r = await ask('web', url); must(!/evil\.example|^javascript:/i.test(r.headers.location ?? ''), url); must(!/(?:href|action)="(?:https?:)?\/\/evil\.example|(?:href|action)="javascript:/i.test(r.text), url);
  }
  const r = await ask('web', '/', { headers: { 'x-forwarded-host': 'evil.example' } }); must(!r.text.includes('evil.example'), 'forged host in the page');
});
secure('cors', 'other origins', async () => { for (const [t, u] of [['img', '/api/cards?slugs=x'], ['phim', '/api/me/favorites']]) { const { headers: h } = await ask(t, u, { headers: { origin: 'https://evil.example' } }); must(!/evil/.test(h['access-control-allow-origin'] ?? '') && !(h['access-control-allow-origin'] === '*' && h['access-control-allow-credentials'] === 'true'), t + u); } });
secure('image-abuse', 'image route', async () => { for (const url of ['/i/m/not-a-uuid.webp', '/i/x/00000000-0000-0000-0000-000000000000.webp', '/i/m/..%2f..%2fetc%2fpasswd', '/i/m?url=https://evil.example/a.png&sig=deadbeef']) refused(await ask('img', url), [400, 403, 404], url); });
secure('ports', 'ports open to the network', async () => {
  const { ok, stdout } = await run('ss', ['-Hltn']); if (!ok) skip('no ss');
  const open = stdout.split('\n').map((l) => l.trim().split(/\s+/)[3] ?? '').filter((a) => /:(3100|3200|3300|5432|5678|6379)$/.test(a) && !/^(127\.|\[::1\])/.test(a)); must(!open.length, open.join(' '));
});
const inspect = once(async () => {
  const ids = (await run('docker', ['ps', '-q', '--filter', 'name=blueflare-'])).stdout.split(/\s+/).filter(Boolean);
  const { ok, stdout } = await run('docker', ['inspect', '--format', '{{.Name}}|{{.RestartCount}}|{{.HostConfig.Privileged}}|{{.HostConfig.PidMode}}|{{.HostConfig.NetworkMode}}|{{.Config.User}}|{{range .Mounts}}{{.Source}} {{end}}|{{.State.StartedAt}}', ...ids]);
  if (!ok) skip('docker does not answer');
  return stdout.trim().split('\n').map((line) => { const [name, restarts, priv, pid, net, user, mounts, started] = line.split('|'); return { name: name.replace('/blueflare-', ''), restarts: Number(restarts), priv, pid, net, user, mounts, started }; });
});
secure('containers', 'container rights', async () => { for (const c of await inspect()) { must(c.priv !== 'true' && c.pid !== 'host' && c.net !== 'host' && !/docker\.sock|(^| )\/( |$)/.test(c.mounts), c.name); if (['frontend', 'api', 'worker'].includes(c.name)) must(c.user && !/^(0|root)\b/.test(c.user), c.name + ' runs as root'); } });
for (const name of ['frontend', 'api', 'worker']) {
  check('restarts-' + name, `${name} tự khởi động lại`, async () => { const c = (await inspect()).find((x) => x.name === name); must(c, name + ' is not running'); must(c.restarts === 0, `${c.restarts} restarts`); });
  // Errors of the code itself. A refused or cut connection is a neighbour restarting, not this.
  check('log-' + name, `lỗi code trong log ${name}`, async () => {
    const { stdout, stderr } = await run('docker', ['logs', '--since', '2h', 'blueflare-' + name]);
    const hits = (stdout + stderr).split('\n').filter((l) => /\b(TypeError|ReferenceError|SyntaxError|RangeError)\b|ERR_MODULE_NOT_FOUND|Cannot find module|(relation|column) .* does not exist|EACCES|EROFS/.test(l) && !/fetch failed|terminated|aborted|ECONN|UND_ERR/.test(l));
    must(!hits.length, `${hits.length} lines, first: ${hits[0]?.slice(0, 200)}`);
  });
}

async function pool(items, size, fn) {
  const results = []; let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const i = next++; results[i] = await fn(items[i]); } }));
  return results;
}
async function attempt(c) {
  const from = performance.now();
  try { await c.fn(); return { status: 'PASS', detail: '', ms: Math.round(performance.now() - from) }; }
  catch (error) { return { status: error instanceof Skip ? 'SKIP' : 'FAIL', detail: String(error.message).slice(0, 400), ms: Math.round(performance.now() - from) }; }
}

// The browser opens the same pages in a container of its own, off the host network.
async function browser(slug) {
  const image = readFileSync(path.join(import.meta.dirname, 'e2e.sh'), 'utf8').match(/PLAYWRIGHT_IMAGE:-([^}]+)}/)[1];
  const file = path.join(import.meta.dirname, 'lib/browser-check.mjs');
  const skipAll = (why) => ['home', 'list', 'movie', 'mobile'].map((id) => ({ id: 'browser-' + id, name: 'trình duyệt', status: 'SKIP', detail: why, ms: 0 }));
  if (argv.includes('--no-browser')) return skipAll('--no-browser');
  if (!(await run('docker', ['image', 'inspect', image])).ok) return skipAll('the Playwright image is not here');
  const free = Number(readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/)?.[1]) / 1024;
  if (free < 1200) return skipAll(`only ${Math.round(free)} MiB available`);
  const r = await run('docker', ['run', '--rm', '--init', '--memory', '1g', '--cpus', '2', '--shm-size', '256m', '--pids-limit', '300', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--read-only', '--tmpfs', '/tmp:mode=1777', '--user', 'pwuser', '-e', 'HOME=/tmp', '-e', 'SLUG=' + slug, '-v', file + ':/check.mjs:ro', image, 'node', '/check.mjs'], 90_000);
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return skipAll('it did not run: ' + (r.stderr || r.stdout).trim().split('\n').at(-1)?.slice(0, 200)); }
}

const started = performance.now();
const results = new Map();
const report = (c, r) => results.set(c.id, { id: c.id, name: c.name, ...(c.secret ? { secret: true } : {}), ...r });
const slug = await sample().then((s) => s.slugs[s.movies.findIndex((m) => m.sources.length)] ?? s.slugs[0], () => '');
const web = browser(slug);
await pool(checks, 6, async (c) => report(c, await attempt(c)));
for (const r of await web) results.set(r.id, r);
const failed = checks.filter((c) => results.get(c.id).status === 'FAIL');
const browserFailed = [...results.values()].some((r) => r.id.startsWith('browser-') && r.status === 'FAIL');
if (failed.length || browserFailed) {
  await new Promise((resolve) => setTimeout(resolve, 5000));
  await pool(failed, 3, async (c) => { report(c, await attempt(c)); });
  if (browserFailed) for (const r of await browser(slug)) results.set(r.id, r);
}
const all = [...results.values()];
for (const r of all) if (r.status !== 'PASS') console.log(`${r.status} ${r.id}: ${r.detail}`);
console.log(`production check: ${['PASS', 'FAIL', 'SKIP'].map((s) => all.filter((r) => r.status === s).length + ' ' + s).join(', ')} in ${((performance.now() - started) / 1000).toFixed(1)} s`);
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), checks: all }, null, 1), { mode: 0o600 });
