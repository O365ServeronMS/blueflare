// In-process stand-in for every host a spawned API/worker may call: NguonC, KKPhim, TMDB, MDBList,
// the frontend revalidate endpoint and image sources. One HTTP and one HTTPS listener, each on
// 127.0.0.1 and ::1 under the same port (Node resolves `localhost` to ::1 first).
//
// The HTTPS certificate in testkit/certs/ is TEST-ONLY (see certs/generate.sh); spawned processes
// trust it through NODE_EXTRA_CA_CERTS=<caFile>. Any request no route answers is a 404 and lands
// in unexpectedCalls(), so a test can prove a process made no call it should not have.
//
//   const fake = await startFakeUpstream();
//   fake.env()                         // NGUONC_BASE_URL, KKPHIM_BASE_URL, TMDB_*, MDBLIST_BASE_URL, ...
//   fake.setRoute('GET', '/nguonc/api/film/x', respond.status(500));
//   fake.calls({ prefix: '/tmdb/' })   // recorded requests
//   await fake.close();
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const certsDir = path.join(here, 'certs');
export const caFile = path.join(certsDir, 'ca.pem');
export const imagesDir = path.join(here, 'images');
export const fixturesDir = path.resolve(here, '../test/fixtures');

const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.png': 'image/png' };

function fixture(name) {
  return JSON.parse(readFileSync(path.join(fixturesDir, name), 'utf8'));
}

/** Handler factories. A handler is (request, response, ctx) => void|Promise. */
export const respond = Object.freeze({
  json(body, status = 200, headers = {}) {
    return (request, response) => {
      const text = JSON.stringify(body);
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
      response.end(text);
    };
  },
  status(status, body = { status: 'error', message: 'fake ' + status }) {
    return respond.json(body, status);
  },
  // A 200 whose body is not JSON: exercises the parse-failure path.
  malformed(text = '{"status":"success","items":[') {
    return (request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(text);
    };
  },
  // Accepts the request and never answers; close() destroys the socket.
  hang() {
    return () => {};
  },
  delay(ms, handler) {
    return (request, response, ctx) => new Promise((resolve) => {
      const timer = setTimeout(() => resolve(handler(request, response, ctx)), ms);
      response.on('close', () => { clearTimeout(timer); resolve(); });
    });
  }
});

/** A provider list payload with no items (pages past the fixture). */
function emptyList(provider) {
  return provider === 'nguonc'
    ? { status: 'success', paginate: { current_page: 1, total_page: 1, total_items: 0, items_per_page: 10 }, items: [] }
    : { status: true, msg: 'done', items: [], pagination: { totalItems: 0, totalItemsPerPage: 10, currentPage: 1, totalPages: 1 } };
}

function listHandler(provider, file) {
  return (request, response, ctx) => {
    const page = Number(ctx.query.get('page') || 1);
    respond.json(page === 1 ? fixture(file) : emptyList(provider))(request, response, ctx);
  };
}

async function serveImage(request, response, ctx) {
  const name = path.basename(ctx.path);
  const type = IMAGE_TYPES[path.extname(name)];
  if (!type || !/^[a-z0-9-]+\.(jpg|png)$/.test(name)) return respond.status(404)(request, response, ctx);
  try {
    const bytes = await readFile(path.join(imagesDir, name));
    response.writeHead(200, { 'content-type': type, 'content-length': bytes.length });
    response.end(bytes);
  } catch {
    respond.status(404)(request, response, ctx);
  }
}

/**
 * Default routes. Paths are prefixed per upstream so one server can stand in for all of them:
 * /nguonc, /kkphim (http), /tmdb/3, /tmdb-img, /mdblist (https), /revalidate (http), /img (https).
 */
function defaultRoutes(state) {
  const routes = new Map();
  const add = (method, pathname, handler) => routes.set(method + ' ' + pathname, handler);
  const nguoncList = listHandler('nguonc', 'nguonc-list.json');
  const kkphimList = listHandler('kkphim', 'kkphim-list.json');
  add('GET', '/nguonc/api/films/phim-moi-cap-nhat', nguoncList);
  add('GET', '/nguonc/api/films/danh-sach/*', nguoncList);
  add('GET', '/nguonc/api/film/trong-khi', respond.json(fixture('nguonc-detail.json')));
  add('GET', '/nguonc/api/film/*', respond.status(404));
  add('GET', '/kkphim/danh-sach/phim-moi-cap-nhat-v3', kkphimList);
  add('GET', '/kkphim/v1/api/danh-sach/*', kkphimList);
  add('GET', '/kkphim/phim/nhan-ngu-2026', respond.json(fixture('kkphim-detail.json')));
  add('GET', '/kkphim/phim/*', respond.status(404, { status: false, msg: 'Movie not found', movie: null }));
  // TMDB and MDBList answer 404 unless a test installs a route; calls are recorded either way.
  for (const method of ['GET', 'POST']) {
    add(method, '/tmdb/3/*', respond.status(404, { success: false, status_code: 34 }));
    add(method, '/tmdb-img/*', respond.status(404));
    add(method, '/mdblist/*', respond.status(404, { error: 'not found' }));
  }
  add('POST', '/revalidate', (request, response) => {
    respond.json(state.revalidateBody, state.revalidateStatus)(request, response);
  });
  add('GET', '/img/*', serveImage);
  add('HEAD', '/img/*', serveImage);
  return routes;
}

function findRoute(routes, method, pathname) {
  const exact = routes.get(method + ' ' + pathname);
  if (exact) return exact;
  // Longest wildcard prefix wins, so a test's '/nguonc/api/film/*' beats nothing but its own exact routes.
  let best = null;
  let bestLength = -1;
  for (const [key, handler] of routes) {
    if (!key.endsWith('/*')) continue;
    const [routeMethod, routePath] = key.split(' ');
    const prefix = routePath.slice(0, -1);
    if (routeMethod === method && pathname.startsWith(prefix) && prefix.length > bestLength) {
      best = handler;
      bestLength = prefix.length;
    }
  }
  return best;
}

function readBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', () => resolve(''));
  });
}

async function listenPair(createServer, handler) {
  // ::1 first on port 0, then 127.0.0.1 on the same port; retry when that port is taken on v4.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const v6 = createServer(handler);
    const v6Port = await new Promise((resolve) => {
      v6.once('error', () => resolve(null));
      v6.listen(0, '::1', () => resolve(v6.address().port));
    });
    if (v6Port === null) {
      // No IPv6 loopback on this host: one IPv4 listener. `localhost` then resolves to 127.0.0.1.
      const v4 = createServer(handler);
      await new Promise((resolve, reject) => { v4.once('error', reject); v4.listen(0, '127.0.0.1', resolve); });
      return { port: v4.address().port, servers: [v4] };
    }
    const v4 = createServer(handler);
    const ok = await new Promise((resolve) => {
      v4.once('error', () => resolve(false));
      v4.listen(v6Port, '127.0.0.1', () => resolve(true));
    });
    if (ok) return { port: v6Port, servers: [v6, v4] };
    await new Promise((resolve) => v6.close(resolve));
  }
  throw new Error('fakeUpstream: no port free on both 127.0.0.1 and ::1');
}

export async function startFakeUpstream() {
  const state = { revalidateStatus: 200, revalidateBody: { revalidated: true } };
  let routes = defaultRoutes(state);
  const recorded = [];
  const sockets = new Set();

  function handlerFor(listener) {
    return async (request, response) => {
      const url = new URL(request.url || '/', 'http://fake.local');
      const body = await readBody(request);
      const handler = findRoute(routes, request.method, url.pathname);
      const call = {
        listener,
        method: request.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: { ...request.headers },
        body,
        expected: Boolean(handler),
        at: Date.now()
      };
      recorded.push(call);
      const ctx = { path: url.pathname, query: url.searchParams, body, call };
      try {
        await (handler || respond.status(404, { error: 'fakeUpstream: no route' }))(request, response, ctx);
      } catch (error) {
        if (!response.headersSent) respond.status(500, { error: String(error?.message || error) })(request, response, ctx);
        else response.destroy();
      }
    };
  }

  const tls = { cert: readFileSync(path.join(certsDir, 'server.pem')), key: readFileSync(path.join(certsDir, 'server-key.pem')) };
  const plain = await listenPair((handler) => http.createServer(handler), handlerFor('http'));
  const secure = await listenPair((handler) => https.createServer(tls, handler), handlerFor('https'));
  for (const server of [...plain.servers, ...secure.servers]) {
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.on('secureConnection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
  }

  const httpUrl = 'http://127.0.0.1:' + plain.port;
  const httpsUrl = 'https://localhost:' + secure.port;

  return {
    caFile,
    httpUrl,
    httpsUrl,
    httpPort: plain.port,
    httpsPort: secure.port,
    /** Base URL of the synthetic images: https, host `localhost` (IMAGE_ALLOWED_HOSTS=localhost). */
    imageBaseUrl: httpsUrl + '/img',
    revalidateUrl: httpUrl + '/revalidate',
    /** Environment for a spawned API/worker so every external base URL lands here. */
    env() {
      return {
        NGUONC_BASE_URL: httpUrl + '/nguonc',
        KKPHIM_BASE_URL: httpUrl + '/kkphim',
        TMDB_BASE_URL: httpsUrl + '/tmdb/3',
        TMDB_IMAGE_BASE_URL: httpsUrl + '/tmdb-img',
        MDBLIST_BASE_URL: httpsUrl + '/mdblist',
        FRONTEND_REVALIDATE_URL: httpUrl + '/revalidate',
        NODE_EXTRA_CA_CERTS: caFile
      };
    },
    /** Install or replace a route. `path` may end in `/*` for a prefix match. */
    setRoute(method, pathname, handler) {
      routes.set(String(method).toUpperCase() + ' ' + pathname, handler);
    },
    removeRoute(method, pathname) {
      routes.delete(String(method).toUpperCase() + ' ' + pathname);
    },
    setRevalidateResponse(status, body = { revalidated: status < 400 }) {
      state.revalidateStatus = status;
      state.revalidateBody = body;
    },
    /** Recorded requests, oldest first. Filter by { method, prefix, listener }. */
    calls(filter = {}) {
      return recorded.filter((call) => (
        (!filter.method || call.method === filter.method) &&
        (!filter.prefix || call.path.startsWith(filter.prefix)) &&
        (!filter.listener || call.listener === filter.listener)
      ));
    },
    unexpectedCalls() {
      return recorded.filter((call) => !call.expected);
    },
    /** Revalidate POSTs as { secret, body (parsed when JSON) }. */
    revalidations() {
      return recorded.filter((call) => call.method === 'POST' && call.path === '/revalidate').map((call) => {
        let body = call.body;
        try { body = JSON.parse(call.body); } catch { /* keep text */ }
        return { secret: call.headers['x-blueflare-revalidate'], body };
      });
    },
    /** Forget recorded calls and restore the default routes. */
    reset() {
      recorded.length = 0;
      routes = defaultRoutes(state);
      state.revalidateStatus = 200;
      state.revalidateBody = { revalidated: true };
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await Promise.all([...plain.servers, ...secure.servers].map((server) => new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })));
    }
  };
}
