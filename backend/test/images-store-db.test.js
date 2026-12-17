import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fsPromises, { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { after, before, mock, test } from 'node:test';

// src/images.js (the image cache origin) and src/imageStore.js in-process, against a per-file
// database and the HTTPS fake upstream. Covers the two variants, the sharded on-disk layout,
// temporary files, the failure memo and the legacy signed `?url=&sig=` form.
const TEST_DB = process.env.TEST_DATABASE_URL || '';
const enabled = Boolean(TEST_DB && /test/i.test(new URL(TEST_DB).pathname));
const dbTest = enabled ? test : test.skip;

const SECRET = 'images-store-test-only-signing-secret-0123456789';
const PUBLIC_BASE = 'http://images.test.invalid';

let database;
let fake;
let images;
let storeModule;
let pool;
let sharp;
let cacheDir;
let server;
let origin;
let thumbBytes;

async function addAsset(sourceUrl) {
  const result = await pool.query('INSERT INTO image_assets (source_url) VALUES ($1) RETURNING id', [sourceUrl]);
  return result.rows[0].id;
}

async function get(pathAndQuery, headers = {}, method = 'GET') {
  const response = await fetch(origin + pathAndQuery, { headers, method });
  const body = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body };
}

async function filesUnder(directory) {
  const out = [];
  async function walk(current) {
    let entries = [];
    try { entries = await readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(path.relative(cacheDir, full));
    }
  }
  await walk(directory);
  return out.sort();
}

function imageHandler(file) {
  return (request, response) => {
    const bytes = readFileSync(path.join(fakeImagesDir(), file));
    response.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': bytes.length });
    response.end(bytes);
  };
}

let imagesDirPath;
const fakeImagesDir = () => imagesDirPath;

before(async () => {
  if (!enabled) return;
  const stack = await import('../testkit/stack.js');
  const upstream = await import('../testkit/fakeUpstream.js');
  database = await stack.createTestDatabase(TEST_DB, 'images-store');
  fake = await upstream.startFakeUpstream();
  imagesDirPath = upstream.imagesDir;
  thumbBytes = readFileSync(path.join(upstream.imagesDir, 'thumb-01.jpg'));
  // The fake's HTTPS cert is signed by a test CA; trust it in this process only.
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(upstream.caFile, 'utf8')]);

  cacheDir = await mkdtemp(path.join(os.tmpdir(), 'bf-test-images-store-'));
  Object.assign(process.env, {
    DATABASE_URL: database.url,
    IMAGE_CACHE_DIR: cacheDir,
    IMAGE_ALLOWED_HOSTS: 'localhost',
    IMAGE_DEAD_HOSTS: 'dead.localhost',
    IMAGE_SIGNING_SECRET: SECRET,
    PUBLIC_BASE_URL: PUBLIC_BASE,
    REQUEST_TIMEOUT_MS: '5000'
  });
  images = await import('../src/images.js');
  storeModule = await import('../src/imageStore.js');
  ({ pool } = await import('../src/db.js'));
  sharp = (await import('sharp')).default;

  server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://local');
    try {
      const handled = await images.serveSignedImage(request, response, url.pathname, url.searchParams);
      if (!handled) response.writeHead(404, { 'x-test': 'not-handled' }).end();
    } catch (error) {
      response.writeHead(500, { 'x-test-error': encodeURIComponent(error.message) }).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  if (!enabled) return;
  const steps = [
    () => server && new Promise((resolve) => server.close(resolve)),
    () => pool?.end(),
    () => fake?.close(),
    () => database?.drop(),
    () => cacheDir && rm(cacheDir, { recursive: true, force: true })
  ];
  for (const step of steps) await Promise.resolve().then(step).catch(() => {});
});

// ---- imageStore -----------------------------------------------------------------------------

dbTest('imageStore: sharded write target, legacy flat fallback, sharded file wins', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'bf-test-store-unit-'));
  try {
    const store = storeModule.createLocalImageStore(base);
    const hash = 'ab' + 'c'.repeat(62);
    assert.equal(await store.find('m', hash), null);

    const target = await store.prepareWrite('m', hash);
    assert.equal(target.filename, path.join(base, 'm', 'ab', hash + '.webp'));
    assert.equal(target.legacyFilename, path.join(base, 'm', hash + '.webp'));
    assert.equal(target.temporary, path.join(base, 'm', 'ab', hash + '.' + process.pid + '.tmp'));
    assert.deepEqual(await readdir(path.join(base, 'm')), ['ab'], 'prepareWrite creates the shard directory');

    await writeFile(target.legacyFilename, 'legacy');
    assert.equal(await store.find('m', hash), target.legacyFilename);
    assert.equal(await store.find('d', hash), null, 'variants do not share files');
    await writeFile(target.filename, 'sharded');
    assert.equal(await store.find('m', hash), target.filename);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// ---- /i/{m,d}/<uuid>.webp ------------------------------------------------------------------

dbTest('asset miss builds the portrait variant into its shard, leaves no tmp file, then serves from disk', async () => {
  const id = await addAsset(fake.imageBaseUrl + '/thumb-01.jpg');
  fake.reset();
  const first = await get('/i/m/' + id + '.webp');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'image/webp');
  assert.equal(first.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(first.headers.get('etag'), '"v3-m-' + id + '"');
  assert.equal(Number(first.headers.get('content-length')), first.body.length);
  const meta = await sharp(first.body).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 480, 720]);

  assert.deepEqual(await filesUnder(path.join(cacheDir, 'm', id.slice(0, 2))), [path.join('m', id.slice(0, 2), id + '.webp')]);
  assert.equal(fake.calls({ prefix: '/img/' }).length, 1);
  assert.equal(fake.calls({ prefix: '/img/' })[0].headers['user-agent'], 'BlueflareImageCache/1.0');

  const second = await get('/i/m/' + id + '.webp');
  assert.equal(second.status, 200);
  assert.ok(second.body.equals(first.body));
  assert.equal(fake.calls({ prefix: '/img/' }).length, 1, 'disk hit: no upstream call');

  const notModified = await get('/i/m/' + id + '.webp', { 'if-none-match': '"v3-m-' + id + '"' });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);

  const head = await get('/i/m/' + id + '.webp', {}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('content-length')), first.body.length);
});

dbTest('landscape variant is 1280x720 and cached separately from the portrait one', async () => {
  const id = await addAsset(fake.imageBaseUrl + '/thumb-02.jpg');
  const portrait = await get('/i/m/' + id + '.webp');
  const landscape = await get('/i/d/' + id + '.webp');
  assert.equal(landscape.status, 200);
  const meta = await sharp(landscape.body).metadata();
  assert.deepEqual([meta.width, meta.height], [1280, 720]);
  assert.equal(landscape.headers.get('etag'), '"v3-d-' + id + '"');
  assert.notEqual(portrait.headers.get('etag'), landscape.headers.get('etag'));
  assert.ok((await filesUnder(path.join(cacheDir, 'd'))).includes(path.join('d', id.slice(0, 2), id + '.webp')));
});

dbTest('an uppercase uuid resolves to the same lowercase asset and file', async () => {
  const id = await addAsset(fake.imageBaseUrl + '/thumb-03.jpg');
  const response = await get('/i/m/' + id.toUpperCase() + '.webp');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('etag'), '"v3-m-' + id + '"');
  assert.ok((await filesUnder(path.join(cacheDir, 'm'))).includes(path.join('m', id.slice(0, 2), id + '.webp')));
});

dbTest('unknown asset 404s; malformed ids, a third variant and traversal are not handled', async () => {
  fake.reset();
  assert.equal((await get('/i/m/2f1c3b6e-1111-4222-8333-444455556666.webp')).status, 404);
  for (const bad of [
    '/i/x/2f1c3b6e-1111-4222-8333-444455556666.webp',
    '/i/m/00000000-0000-0000-0000-000000000000.webp',
    '/i/m/2f1c3b6e-1111-4222-8333-444455556666.png',
    '/i/m/../../etc/passwd',
    '/i/m/..%2F..%2Fetc%2Fpasswd.webp',
    '/i/m/2f1c3b6e-1111-4222-8333-444455556666.webp/extra'
  ]) {
    const response = await get(bad);
    assert.equal(response.status, 404, bad);
  }
  assert.deepEqual(fake.calls({ prefix: '/img/' }), []);
});

dbTest('a file at the legacy flat path is served without an upstream fetch', async () => {
  const id = await addAsset(fake.imageBaseUrl + '/never-fetched.jpg');
  const webp = await sharp(thumbBytes).resize(480, 720).webp().toBuffer();
  await mkdir(path.join(cacheDir, 'm'), { recursive: true });
  await writeFile(path.join(cacheDir, 'm', id + '.webp'), webp);
  fake.reset();
  const response = await get('/i/m/' + id + '.webp');
  assert.equal(response.status, 200);
  assert.ok(response.body.equals(webp));
  assert.deepEqual(fake.calls({ prefix: '/img/' }), []);
});

/** Run `fn` with `fs/promises.<name>` wrapped; the ESM named imports of src/ follow via syncBuiltinESMExports. */
async function withFsHook(name, wrap, fn) {
  const original = fsPromises[name];
  const hooked = mock.method(fsPromises, name, wrap(original));
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    hooked.mock.restore();
    syncBuiltinESMExports();
  }
}

dbTest('a cached file the sweep unlinks after the existence check is rebuilt (miss path), not a crash or 500', async () => {
  const id = await addAsset(fake.imageBaseUrl + '/thumb-05.jpg');
  const first = await get('/i/m/' + id + '.webp');
  assert.equal(first.status, 200);
  const file = path.join(cacheDir, 'm', id.slice(0, 2), id + '.webp');
  fake.reset();
  let unlinked = 0;
  const response = await withFsHook('access', (original) => async (target, ...rest) => {
    await original(target, ...rest);
    if (target === file && !unlinked) { unlinked += 1; await rm(target); }
  }, () => get('/i/m/' + id + '.webp'));
  assert.equal(unlinked, 1);
  assert.equal(response.status, 200);
  assert.ok(response.body.equals(first.body));
  assert.equal(fake.calls({ prefix: '/img/' }).length, 1, 'rebuilt from the source');
});

dbTest('a file unlinked after open still streams all its bytes', async () => {
  const id = await addAsset(fake.imageBaseUrl + '/thumb-06.jpg');
  const first = await get('/i/m/' + id + '.webp');
  const file = path.join(cacheDir, 'm', id.slice(0, 2), id + '.webp');
  fake.reset();
  let opened = 0;
  const response = await withFsHook('open', (original) => async (target, ...rest) => {
    const handle = await original(target, ...rest);
    if (target === file) { opened += 1; await rm(target); }
    return handle;
  }, () => get('/i/m/' + id + '.webp'));
  assert.equal(opened, 1);
  assert.equal(response.status, 200);
  assert.ok(response.body.equals(first.body));
  assert.deepEqual(fake.calls({ prefix: '/img/' }), [], 'served from the open handle');
});

dbTest('a client gone before the body closes the file handle instead of leaving it to GC (Node 26 crash)', async () => {
  const id = await addAsset(fake.imageBaseUrl + '/thumb-07.jpg');
  assert.equal((await get('/i/m/' + id + '.webp')).status, 200);
  const file = path.join(cacheDir, 'm', id.slice(0, 2), id + '.webp');
  const { Writable } = await import('node:stream');
  for (const method of ['GET', 'HEAD']) {
    const handles = [];
    const response = new Writable({ write(chunk, encoding, callback) { callback(); } });
    response.writeHead = () => response;
    response.destroy(); // the socket closed while the asset row and the file were looked up
    const handled = await withFsHook('open', (original) => async (target, ...rest) => {
      const handle = await original(target, ...rest);
      if (target === file) handles.push(handle);
      return handle;
    }, () => images.serveSignedImage({ method, headers: {} }, response, '/i/m/' + id + '.webp', new URLSearchParams()));
    assert.equal(handled, true, method);
    assert.equal(handles.length, 1, method + ' opened the cached file');
    for (let i = 0; i < 50 && handles[0].fd !== -1; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(handles[0].fd, -1, method + ' closed the handle explicitly');
  }
});

dbTest('concurrent misses for one asset fetch the source once', async () => {
  fake.reset(); // reset() also restores the default routes, so it goes before setRoute
  fake.setRoute('GET', '/img/slow.jpg', (request, response) => new Promise((resolve) => {
    setTimeout(() => { imageHandler('thumb-04.jpg')(request, response); resolve(); }, 300);
  }));
  const id = await addAsset(fake.imageBaseUrl + '/slow.jpg');
  const results = await Promise.all(Array.from({ length: 5 }, () => get('/i/m/' + id + '.webp')));
  for (const result of results) assert.equal(result.status, 200);
  assert.equal(fake.calls({ prefix: '/img/slow.jpg' }).length, 1);
});

dbTest('upstream 404 answers 404 no-store, writes nothing and is remembered (no refetch)', async () => {
  fake.reset();
  fake.setRoute('GET', '/img/gone.jpg', (request, response) => response.writeHead(404).end());
  const id = await addAsset(fake.imageBaseUrl + '/gone.jpg');
  const first = await get('/i/m/' + id + '.webp');
  assert.equal(first.status, 404);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const second = await get('/i/m/' + id + '.webp');
  assert.equal(second.status, 404);
  assert.equal(fake.calls({ prefix: '/img/gone.jpg' }).length, 1, 'the failure memo answers the repeat');
  assert.deepEqual((await filesUnder(cacheDir)).filter((file) => file.includes(id)), []);
  // The memo is per variant: the landscape variant still tries once.
  assert.equal((await get('/i/d/' + id + '.webp')).status, 404);
  assert.equal(fake.calls({ prefix: '/img/gone.jpg' }).length, 2);
});

dbTest('upstream 429 answers 503 with Retry-After; 500 answers 502', async () => {
  fake.setRoute('GET', '/img/limited.jpg', (request, response) => response.writeHead(429).end());
  fake.setRoute('GET', '/img/broken.jpg', (request, response) => response.writeHead(500).end());
  const limited = await get('/i/m/' + await addAsset(fake.imageBaseUrl + '/limited.jpg') + '.webp');
  assert.equal(limited.status, 503);
  assert.equal(limited.headers.get('retry-after'), '60');
  const broken = await get('/i/m/' + await addAsset(fake.imageBaseUrl + '/broken.jpg') + '.webp');
  assert.equal(broken.status, 502);
  assert.equal(broken.headers.get('retry-after'), null);
});

dbTest('an undecodable source fails the request and removes its temporary file', async () => {
  fake.setRoute('GET', '/img/garbage.jpg', (request, response) => response.writeHead(200, { 'content-type': 'image/jpeg' }).end('not an image'));
  const id = await addAsset(fake.imageBaseUrl + '/garbage.jpg');
  const response = await get('/i/m/' + id + '.webp');
  assert.equal(response.status, 500);
  const leftovers = (await filesUnder(cacheDir)).filter((file) => file.includes(id));
  assert.deepEqual(leftovers, [], 'neither the variant nor the .tmp file is left behind');
});

dbTest('a dead or non-allowed source host is never fetched', async () => {
  fake.reset();
  const dead = await get('/i/m/' + await addAsset('https://dead.localhost/img/x.jpg') + '.webp');
  assert.equal(dead.status, 404, 'dead host: 410 from the policy, memoised as gone');
  const foreign = await get('/i/m/' + await addAsset('https://example.com/img/x.jpg') + '.webp');
  assert.equal(foreign.status, 500);
  assert.match(decodeURIComponent(foreign.headers.get('x-test-error')), /not allowed/);
  const plain = await get('/i/m/' + await addAsset(fake.httpUrl.replace('127.0.0.1', 'localhost') + '/img/thumb-01.jpg') + '.webp');
  assert.equal(plain.status, 500, 'http: source refused');
  assert.deepEqual(fake.calls({ prefix: '/img/' }), []);
});

// ---- legacy signed form --------------------------------------------------------------------

function legacyV1(variant, url) {
  return 'v1.' + createHmac('sha256', SECRET).update(variant + '\n' + url).digest('hex');
}

dbTest('signedImageUrl: empty in, empty out; https only; fragment dropped; v2 signature', async () => {
  assert.equal(images.signedImageUrl('', 'm'), '');
  assert.throws(() => images.signedImageUrl('http://localhost/a.jpg', 'm'), /HTTPS/);
  const source = fake.imageBaseUrl + '/thumb-05.jpg';
  const signed = new URL(images.signedImageUrl(source + '#frag', 'd'));
  const hash = createHash('sha256').update(source).digest('hex');
  assert.equal(signed.origin, PUBLIC_BASE);
  assert.equal(signed.pathname, '/i/d/' + hash + '.webp');
  assert.equal(signed.searchParams.get('url'), source);
  assert.equal(signed.searchParams.get('sig'),
    'v2.' + createHmac('sha256', SECRET).update('v2\nd\n' + source).digest('hex'));
});

dbTest('legacy signed URL: valid v2 and v1 signatures serve the sharded hash file; bad ones 403', async () => {
  const source = fake.imageBaseUrl + '/thumb-06.jpg';
  const signed = new URL(images.signedImageUrl(source, 'm'));
  const hash = signed.pathname.match(/([a-f0-9]{64})/)[1];
  fake.reset();

  const ok = await get(signed.pathname + signed.search);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('etag'), '"v2-m-' + hash + '"');
  assert.deepEqual((await sharp(ok.body).metadata()).width, 480);
  assert.ok((await filesUnder(path.join(cacheDir, 'm', hash.slice(0, 2)))).includes(path.join('m', hash.slice(0, 2), hash + '.webp')));

  const v1 = await get(signed.pathname + '?url=' + encodeURIComponent(source) + '&sig=' + legacyV1('m', source));
  assert.equal(v1.status, 200);
  assert.equal(fake.calls({ prefix: '/img/' }).length, 1, 'v1 hit the same cached file');

  const wrongVariant = await get(signed.pathname.replace('/i/m/', '/i/d/') + signed.search);
  assert.equal(wrongVariant.status, 403, 'a signature is bound to its variant');
  const tampered = await get(signed.pathname + '?url=' + encodeURIComponent(source) + '&sig=v2.' + '0'.repeat(64));
  assert.equal(tampered.status, 403);
  const noSig = await get(signed.pathname + '?url=' + encodeURIComponent(source));
  assert.equal(noSig.status, 403);
  const otherHash = await get('/i/m/' + 'a'.repeat(64) + '.webp' + signed.search);
  assert.equal(otherHash.status, 403, 'path hash must match the url');
  const foreign = new URL(images.signedImageUrl('https://example.com/x.jpg', 'm'));
  assert.equal((await get(foreign.pathname + foreign.search)).status, 403, 'host not allowed');
  assert.equal((await get(signed.pathname + '?url=' + encodeURIComponent('http://localhost/x.jpg'))).status, 403,
    'non-https url is refused like a bad signature, before any lookup');
  assert.equal(fake.calls({ prefix: '/img/' }).length, 1);
});
