import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { access, readFile, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { call, httpEnabled, openHttpContext } from '../testkit/http-helpers.js';

// HTTP contract of the image cache origin `/i/{m,d}/<image_assets.id>.webp` (root CLAUDE.md
// "Images", backend/SYNC.md) and the legacy `?url=&sig=` form images.js keeps for compatibility.
// Gated on TEST_DATABASE_URL and TEST_REDIS_URL (httpEnabled); verify.sh selects DB files by that name.
const dbTest = httpEnabled ? test : test.skip;
const IMMUTABLE = 'public, max-age=31536000, immutable';

let ctx;
let SEED;
const get = (path, options) => call(ctx.api.url, path, options);
const extra = {};

before(async () => {
  if (!httpEnabled) return;
  ctx = await openHttpContext('http-images', {
    // The hourly cache sweep, every second here; the 8 GiB ceiling evicts nothing.
    env: { IMAGE_CACHE_SWEEP_START_DELAY_MS: '1000', IMAGE_CACHE_SWEEP_INTERVAL_MS: '1000' },
    prepare: async ({ stack, fake, seed }) => {
      // Extra assets owned by this file: a source the upstream answers 404 for, a host outside
      // IMAGE_ALLOWED_HOSTS (the 127.0.0.1 literal), and sources the tests below turn into redirects.
      const rows = {
        missing: fake.imageBaseUrl + '/does-not-exist.jpg',
        foreign: 'https://127.0.0.1:' + fake.httpsPort + '/img/thumb-01.jpg',
        redirectOut: fake.imageBaseUrl + '/redirect-out.jpg',
        redirectIn: fake.imageBaseUrl + '/redirect-in.jpg',
        redirectLoop: fake.imageBaseUrl + '/redirect-loop.jpg'
      };
      for (const [name, url] of Object.entries(rows)) {
        extra[name] = seed.seedUuid('http-images:' + name);
        await stack.pool.query('INSERT INTO image_assets (id, source_url) VALUES ($1, $2)', [extra[name], url]);
      }
    }
  });
  SEED = ctx.SEED;
});

after(async () => {
  await ctx?.close();
});

/** A raw request whose path is sent byte for byte (fetch would normalise `..`). */
function rawGet(path) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: ctx.api.port, path, method: 'GET' }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end();
  });
}

function legacyUrl(variant, upstreamUrl, { version = 'v2', secret = ctx.kit.IMAGE_SIGNING_SECRET, hash } = {}) {
  const normalized = new URL(upstreamUrl).toString();
  const digest = hash || createHash('sha256').update(normalized).digest('hex');
  const payload = version === 'v2' ? 'v2\n' + variant + '\n' + normalized : variant + '\n' + normalized;
  const sig = version + '.' + createHmac('sha256', secret).update(payload).digest('hex');
  return '/i/' + variant + '/' + digest + '.webp?url=' + encodeURIComponent(normalized) + '&sig=' + encodeURIComponent(sig);
}

dbTest('/i/m and /i/d: 200 image/webp in the two fixed sizes, immutable, built once then served from disk', async () => {
  for (const [variant, width, height] of [['m', 480, 720], ['d', 1280, 720]]) {
    const assetId = SEED.assetId('poster-03.png');
    ctx.fake.reset();
    const first = await get('/i/' + variant + '/' + assetId + '.webp');
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('content-type'), 'image/webp');
    assert.equal(first.headers.get('cache-control'), IMMUTABLE);
    assert.equal(first.headers.get('etag'), '"v3-' + variant + '-' + assetId + '"');
    assert.equal(Number(first.headers.get('content-length')), first.buffer.length);
    const meta = await sharp(first.buffer).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['webp', width, height]);
    const [source, ...more] = ctx.fake.calls({ prefix: '/img/' });
    assert.deepEqual([source.listener, source.path, source.headers.host, more.length],
      ['https', '/img/poster-03.png', 'localhost:' + ctx.fake.httpsPort, 0]);

    const second = await get('/i/' + variant + '/' + assetId + '.webp');
    assert.equal(second.status, 200);
    assert.equal(second.headers.get('cache-control'), IMMUTABLE);
    assert.ok(second.buffer.equals(first.buffer));
    assert.equal(ctx.fake.calls({ prefix: '/img/' }).length, 1, 'second request is a disk hit');
  }
});

dbTest('/i/: conditional GET answers 304 and HEAD has headers but no body', async () => {
  const assetId = SEED.assetId('thumb-05.jpg');
  const first = await get('/i/m/' + assetId + '.webp');
  const etag = first.headers.get('etag');
  const notModified = await get('/i/m/' + assetId + '.webp', { headers: { 'if-none-match': etag } });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.buffer.length, 0);

  const head = await get('/i/m/' + assetId + '.webp', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'image/webp');
  assert.equal(head.buffer.length, 0);
});

dbTest('/i/: an upper-case asset id is the same asset', async () => {
  const assetId = SEED.assetId('thumb-04.jpg');
  const result = await get('/i/m/' + assetId.toUpperCase() + '.webp');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('etag'), '"v3-m-' + assetId + '"');
});

dbTest('/i/: unknown asset, bad variant, bad id and a third variant are 404 and never cached as immutable', async () => {
  const known = SEED.assetId('thumb-02.jpg');
  const paths = [
    '/i/m/' + ctx.seed.seedUuid('not-in-image-assets') + '.webp',
    '/i/x/' + known + '.webp',
    '/i/t/' + known + '.webp',
    '/i/m/' + known + '.jpg',
    '/i/m/' + known,
    '/i/m/not-a-uuid.webp',
    '/i/m/' + known.replace(/-/g, '') + '.webp',
    '/i/',
    '/i/m/'
  ];
  for (const path of paths) {
    const result = await get(path);
    assert.equal(result.status, 404, path);
    assert.notEqual(result.headers.get('cache-control'), IMMUTABLE, path);
    assert.equal(result.headers.get('content-type') === 'image/webp', false, path);
    assert.equal(result.headers.get('x-blueflare-cache'), null, path);
  }
});

dbTest('/i/: path traversal attempts are 404 and never read outside the cache', async () => {
  const known = SEED.assetId('thumb-02.jpg');
  for (const path of [
    '/i/m/../../../../etc/passwd',
    '/i/m/..%2F..%2F..%2Fetc%2Fpasswd.webp',
    '/i/m/%2e%2e/%2e%2e/etc/passwd',
    '/i/m/' + known + '.webp/../../../etc/passwd',
    '/i/m/..\\..\\etc\\passwd.webp',
    '/i/m/' + known.slice(0, 30) + '/../x.webp'
  ]) {
    const result = await rawGet(path);
    assert.equal(result.status, 404, path + ' -> ' + result.status);
    assert.doesNotMatch(result.text, /root:|\[boot loader\]/, path);
  }
});

dbTest('/i/: a source that answers 404 maps to 404 no-store and is remembered (one upstream call)', async () => {
  ctx.fake.reset();
  const first = await get('/i/m/' + extra.missing + '.webp');
  assert.equal(first.status, 404);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const second = await get('/i/m/' + extra.missing + '.webp');
  assert.equal(second.status, 404);
  assert.equal(second.headers.get('cache-control'), 'no-store');
  assert.equal(ctx.fake.calls({ prefix: '/img/does-not-exist' }).length, 1);
});

dbTest('/i/: a source host outside IMAGE_ALLOWED_HOSTS is never fetched', async () => {
  ctx.fake.reset();
  const result = await get('/i/m/' + extra.foreign + '.webp');
  assert.ok(result.status >= 400, String(result.status));
  assert.equal(result.headers.get('content-type') === 'image/webp', false);
  assert.equal(ctx.fake.calls({ prefix: '/img/' }).length, 0);
});

/** A route answering `status` with `location`, counted in fake.calls like any other. */
function redirectTo(location, status = 302) {
  return (request, response) => {
    response.writeHead(status, { location });
    response.end();
  };
}

// An allowed source host must not be able to send the API anywhere else: before the fix fetch
// followed the redirect to plain http on 127.0.0.1 (inside Docker: postgres, valkey, frontend...).
dbTest('/i/: a source redirecting outside IMAGE_ALLOWED_HOSTS is refused before the second request', async () => {
  ctx.fake.reset();
  ctx.fake.setRoute('GET', '/img/redirect-out.jpg', redirectTo(ctx.fake.httpUrl + '/internal-probe'));
  const result = await get('/i/m/' + extra.redirectOut + '.webp');
  assert.equal(result.status, 502);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(ctx.fake.calls({ prefix: '/img/redirect-out.jpg' }).length, 1);
  assert.deepEqual(ctx.fake.calls({ prefix: '/internal-probe' }), []);
  assert.deepEqual(ctx.fake.calls({ listener: 'http' }), []);
});

dbTest('/i/: a redirect to an allowed https host is followed; a loop stops after 3 redirects', async () => {
  ctx.fake.reset();
  ctx.fake.setRoute('GET', '/img/redirect-in.jpg', redirectTo('/img/poster-03.png', 301));
  const result = await get('/i/d/' + extra.redirectIn + '.webp');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-type'), 'image/webp');
  const meta = await sharp(result.buffer).metadata();
  assert.deepEqual([meta.width, meta.height], [1280, 720]);
  assert.equal(ctx.fake.calls({ prefix: '/img/redirect-in.jpg' }).length, 1);
  assert.equal(ctx.fake.calls({ prefix: '/img/poster-03.png' }).length, 1);

  ctx.fake.setRoute('GET', '/img/redirect-loop.jpg', redirectTo(ctx.fake.imageBaseUrl + '/redirect-loop.jpg'));
  const loop = await get('/i/m/' + extra.redirectLoop + '.webp');
  assert.equal(loop.status, 502);
  assert.equal(ctx.fake.calls({ prefix: '/img/redirect-loop.jpg' }).length, 4, 'first request + 3 redirects');
});

dbTest('/i/ legacy ?url=&sig=: v2 and v1 signatures serve the image', async () => {
  const upstream = ctx.fake.imageBaseUrl + '/thumb-06.jpg';
  for (const [variant, version] of [['m', 'v2'], ['d', 'v1']]) {
    const result = await get(legacyUrl(variant, upstream, { version }));
    assert.equal(result.status, 200, variant + ' ' + version);
    assert.equal(result.headers.get('content-type'), 'image/webp');
    assert.equal(result.headers.get('cache-control'), IMMUTABLE);
    assert.match(result.headers.get('etag'), /^"v2-/);
  }
  // Second request is a disk hit.
  ctx.fake.reset();
  const again = await get(legacyUrl('m', upstream));
  assert.equal(again.status, 200);
  assert.equal(ctx.fake.calls({ prefix: '/img/' }).length, 0);
});

dbTest('/i/ legacy ?url=&sig=: a wrong secret, a tampered hash or a foreign host is 403', async () => {
  const upstream = ctx.fake.imageBaseUrl + '/thumb-07.jpg';
  const wrongSecret = await get(legacyUrl('m', upstream, { secret: 'not-the-secret-not-the-secret-0123456789' }));
  assert.equal(wrongSecret.status, 403);
  const otherHash = await get(legacyUrl('m', upstream, { hash: 'a'.repeat(64) }));
  assert.equal(otherHash.status, 403);
  // Signature for variant d replayed on m.
  const dUrl = legacyUrl('d', upstream);
  const replayed = await get(dUrl.replace('/i/d/', '/i/m/'));
  assert.equal(replayed.status, 403);
  const foreign = await get(legacyUrl('m', 'https://example.com/a.jpg'));
  assert.equal(foreign.status, 403);
  const noSig = await get(legacyUrl('m', upstream).replace(/&sig=.*$/, ''));
  assert.equal(noSig.status, 403);
});

// Regression: was a 5xx before the fix.
dbTest('/i/ legacy ?url=&sig=: a missing or non-https url is a 4xx, not a 5xx', async () => {
  if (!httpEnabled) return;
  const hash = 'b'.repeat(64);
  for (const query of ['', '?sig=v2.x', '?url=not-a-url&sig=v2.x', '?url=' + encodeURIComponent('http://localhost/a.jpg') + '&sig=v2.x']) {
    const result = await get('/i/m/' + hash + '.webp' + query);
    assert.ok(result.status >= 400 && result.status < 500, query + ' -> ' + result.status);
  }
});

dbTest('the api sweeps its image cache on its own: a stale .tmp goes, a fresh .tmp and the images stay', async () => {
  const image = '/i/m/' + SEED.assetId('thumb-01.jpg') + '.webp';
  assert.equal((await get(image)).status, 200);
  const stale = path.join(ctx.api.imageCacheDir, 'stale.webp.tmp');
  const fresh = path.join(ctx.api.imageCacheDir, 'fresh.webp.tmp');
  await writeFile(stale, 'x');
  await writeFile(fresh, 'x');
  const old = new Date(Date.now() - 2 * 3600_000);
  await utimes(stale, old, old);

  const gone = () => access(stale).then(() => false, () => true);
  const deadline = Date.now() + 10_000;
  while (!(await gone()) && Date.now() < deadline) await delay(100);
  assert.equal(await gone(), true, 'stale .tmp still there:\n' + ctx.api.tail());
  assert.equal(await readFile(fresh, 'utf8'), 'x');

  ctx.fake.reset();
  const again = await get(image);
  assert.equal(again.status, 200);
  assert.equal(ctx.fake.calls({ prefix: '/img/' }).length, 0, 'the image is still on disk');
});
