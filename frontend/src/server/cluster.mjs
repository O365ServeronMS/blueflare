import http from "node:http";
import zlib from "node:zlib";
import fs from "node:fs";
import nodePath from "node:path";
import { fork } from "node:child_process";
import { pathToFileURL } from "node:url";

const REVALIDATE_PATH = "/api/internal/revalidate";
const MAX_REVALIDATE_BODY = 64 * 1024;
// No page needs this long: catalog-server.ts gives up on the API after 15 s.
const HEADER_TIMEOUT_MS = 60_000;
// Below the worker's own limit (REVALIDATE_TIMEOUT_MS, 5 s), so it gets this answer and keeps the tags for a retry.
const REVALIDATE_TIMEOUT_MS = 4_000;
const PROBE_INTERVAL_MS = 15_000;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_FAILURES = 3;
// Two minutes without an answer from any worker.
const SILENT_MAX_ROUNDS = 8;
// From the start of one round to the end of the next: the interval, the probes, and 2 s for a busy event loop.
const ROUND_LIMIT_MS = PROBE_INTERVAL_MS + PROBE_TIMEOUT_MS + 2_000;
// Under Docker's 10 s stop grace. A deploy keeps the port closed for as long as this drain takes.
const SHUTDOWN_LIMIT_MS = 5_000;
// `trailer` without a chunked body makes Node's http.request throw, which would take the balancer down.
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "te", "trailer", "upgrade"];
const COMPRESSIBLE_TYPE = /^(text\/|application\/(json|javascript|manifest\+json|xml)|image\/svg\+xml)/i;
const MIN_COMPRESS_BYTES = 1024;
const STATIC_PREFIX = "/_next/static/";
const STATIC_TYPES = { ".js": "application/javascript; charset=UTF-8", ".css": "text/css; charset=UTF-8" };

// Pages carry `Cache-Control: no-transform` (next.config.ts) so Cloudflare
// never rewrites them, and that same directive makes Next's gzip, Caddy's
// `encode` and Cloudflare all skip compression: the home page left the origin
// as ~190 KB of raw HTML. The origin choosing an encoding is not a transform,
// and Cloudflare passes an origin-compressed body through untouched, so the
// balancer compresses whatever still arrives uncompressed.
export function pickEncoding(acceptEncoding = "") {
  const accepted = new Set();
  for (const part of String(acceptEncoding).toLowerCase().split(",")) {
    const [token, ...params] = part.trim().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    if (token && !(q && Number(q.slice(2)) === 0)) accepted.add(token.trim());
  }
  if (accepted.has("br")) return "br";
  if (accepted.has("gzip")) return "gzip";
  return null;
}

// Whether this response's body depends on Accept-Encoding: a text type that
// is not already encoded, not a bodyless status and not tiny. The client's
// header then only picks the encoding (or none).
function compressible(proxyRes) {
  const status = proxyRes.statusCode || 0;
  if (status < 200 || status === 204 || status === 206 || status === 304) return false;
  const headers = proxyRes.headers;
  if (headers["content-encoding"] || !COMPRESSIBLE_TYPE.test(String(headers["content-type"] || ""))) return false;
  const length = Number(headers["content-length"]);
  return !(Number.isFinite(length) && length < MIN_COMPRESS_BYTES);
}

function createEncoder(encoding) {
  // Quality 5: within 1% of q8 on the home page at ~3.5 ms for 190 KB; q11 (Node's default) is far too slow per request.
  return encoding === "br"
    ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT } })
    : zlib.createGzip({ level: 6 });
}

// Every compressible response says it varies by Accept-Encoding, the
// uncompressed ones too, so no cache hands one client's encoding to another.
function varyOnEncoding(headers) {
  const vary = String(headers.vary || "");
  if (/(^|,)\s*(accept-encoding|\*)\s*(,|$)/i.test(vary)) return headers;
  return { ...headers, vary: vary ? `${vary}, Accept-Encoding` : "Accept-Encoding" };
}

function compressedHeaders(headers, encoding) {
  const out = varyOnEncoding({ ...headers, "content-encoding": encoding });
  delete out["content-length"];
  if (typeof out.etag === "string" && !out.etag.startsWith("W/")) out.etag = `W/${out.etag}`;
  return out;
}

// Flush after every upstream chunk: the prerendered static shell (root layout)
// streams first, and a compressor that buffers would hold it back until the page ends.
function pipeCompressed(proxyRes, res, encoding) {
  const encoder = createEncoder(encoding);
  const flushKind = encoding === "br" ? zlib.constants.BROTLI_OPERATION_FLUSH : zlib.constants.Z_SYNC_FLUSH;
  encoder.on("error", () => res.destroy());
  encoder.on("drain", () => proxyRes.resume());
  // A client that goes away mid-page must not leave the native zlib state behind.
  res.on("close", () => encoder.destroy());
  encoder.pipe(res);
  proxyRes.on("data", (chunk) => {
    if (!encoder.write(chunk)) proxyRes.pause();
    encoder.flush(flushKind);
  });
  proxyRes.on("end", () => encoder.end());
  return encoder;
}

// `/_next/static` is immutable per build, and the Docker build writes a
// quality-11 `<file>.br` beside each JS/CSS file (scripts/precompress-static.mjs).
// Next only gzips them, and Cloudflare re-encodes that at roughly gzip size;
// q11 is ~14% smaller. This index lists the files that have one; the balancer
// serves them itself to br clients and leaves everything else to Next.
export function indexPrecompressed(staticDir) {
  const index = new Map();
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = nodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".br")) {
        const original = full.slice(0, -3);
        const type = STATIC_TYPES[nodePath.extname(original)];
        if (!type) continue;
        const stat = fs.statSync(full);
        const url = STATIC_PREFIX + nodePath.relative(staticDir, original).split(nodePath.sep).join("/");
        index.set(url, { file: full, type, size: stat.size, etag: `W/"br-${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"` });
      }
    }
  };
  walk(staticDir);
  return index;
}

function servePrecompressed(index, req, res, path) {
  if (!index.size || (req.method !== "GET" && req.method !== "HEAD") || !path.startsWith(STATIC_PREFIX)) return false;
  const entry = index.get(path);
  if (!entry || pickEncoding(req.headers["accept-encoding"]) !== "br") return false;
  const headers = {
    "content-type": entry.type,
    "content-encoding": "br",
    "cache-control": "public, max-age=31536000, immutable",
    vary: "Accept-Encoding",
    etag: entry.etag
  };
  if (String(req.headers["if-none-match"] || "").split(",").some((tag) => tag.trim() === entry.etag || tag.trim() === "*")) {
    res.writeHead(304, { "cache-control": headers["cache-control"], vary: headers.vary, etag: entry.etag });
    res.end();
    return true;
  }
  res.writeHead(200, { ...headers, "content-length": entry.size });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  const stream = fs.createReadStream(entry.file);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
  return true;
}

function stripHopByHop(headers) {
  const out = { ...headers };
  for (const name of HOP_BY_HOP) delete out[name];
  return out;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// At most one line per interval; the next one says how many were left out.
function throttledLog(log, intervalMs = 10_000) {
  let nextAt = 0;
  let skipped = 0;
  return (message) => {
    const now = Date.now();
    if (now < nextAt) {
      skipped += 1;
      return;
    }
    nextAt = now + intervalMs;
    log(skipped ? `${message} (${skipped} more since the last line)` : message);
    skipped = 0;
  };
}

function sendBuffered(upstream, req, body, timeoutMs) {
  return new Promise((settle) => {
    const timer = setTimeout(() => {
      settle({ status: 504, headers: {}, body: Buffer.from('{"error":"worker timeout"}') });
      proxyReq.destroy();
    }, timeoutMs);
    const resolve = (result) => {
      clearTimeout(timer);
      settle(result);
    };
    const proxyReq = http.request(
      { host: upstream.host, port: upstream.port, method: req.method, path: req.url, headers: stripHopByHop({ ...req.headers, "content-length": body.length }), agent: upstream.agent },
      (proxyRes) => {
        const chunks = [];
        proxyRes.on("data", (chunk) => chunks.push(chunk));
        proxyRes.on("end", () => resolve({ status: proxyRes.statusCode || 502, headers: proxyRes.headers, body: Buffer.concat(chunks) }));
        proxyRes.on("error", () => resolve({ status: 502, headers: {}, body: Buffer.from('{"error":"upstream"}') }));
      }
    );
    proxyReq.on("error", () => resolve({ status: 502, headers: {}, body: Buffer.from('{"error":"upstream"}') }));
    proxyReq.end(body);
  });
}

// Next's "use cache" store lives in each process, so a tag expired in one
// worker would stay stale in the others. The revalidation request is
// therefore replayed to every worker and only succeeds if all of them do.
async function fanOutRevalidate(upstreams, req, res, timeoutMs) {
  let body;
  try {
    body = await readBody(req, MAX_REVALIDATE_BODY);
  } catch {
    res.writeHead(413, { "content-type": "application/json", "cache-control": "no-store" });
    res.end('{"error":"Payload Too Large"}');
    return;
  }
  const results = await Promise.all(upstreams.map((upstream) => sendBuffered(upstream, req, body, timeoutMs)));
  const failed = results.find((result) => result.status < 200 || result.status >= 300);
  const chosen = failed || results[0];
  const headers = stripHopByHop(chosen.headers);
  delete headers["transfer-encoding"];
  headers["content-length"] = chosen.body.length;
  res.writeHead(chosen.status, headers);
  res.end(chosen.body);
}

// Safe to send a second time: no side effect, and no body that the first attempt already consumed.
function repeatable(req) {
  return (req.method === "GET" || req.method === "HEAD") && !Number(req.headers["content-length"]) && !req.headers["transfer-encoding"];
}

function proxy(upstream, req, res, options, retried = false) {
  const { upstreams, headerTimeoutMs, log, logRetry } = options;
  upstream.inflight += 1;
  let released = false;
  const headerTimer = setTimeout(() => {
    log(`frontend worker on :${upstream.port} sent no response in ${Math.round(headerTimeoutMs / 1000)}s: 504 ${req.method} ${req.url}`);
    res.writeHead(504, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end("Gateway Timeout");
    proxyReq.destroy();
  }, headerTimeoutMs);
  const release = () => {
    clearTimeout(headerTimer);
    if (released) return;
    released = true;
    upstream.inflight -= 1;
  };
  const proxyReq = http.request(
    { host: upstream.host, port: upstream.port, method: req.method, path: req.url, headers: stripHopByHop(req.headers), agent: upstream.agent },
    (proxyRes) => {
      clearTimeout(headerTimer);
      upstream.answeredAt = performance.now();
      // A 304 carries the Vary its 200 would have (RFC 9110 15.4.5).
      const varies = compressible(proxyRes) || proxyRes.statusCode === 304;
      const encoding = varies && req.method !== "HEAD" && proxyRes.statusCode !== 304 ? pickEncoding(req.headers["accept-encoding"]) : null;
      const headers = stripHopByHop(proxyRes.headers);
      res.writeHead(proxyRes.statusCode || 502, encoding ? compressedHeaders(headers, encoding) : varies ? varyOnEncoding(headers) : headers);
      const encoder = encoding ? pipeCompressed(proxyRes, res, encoding) : null;
      if (!encoder) proxyRes.pipe(res);
      proxyRes.on("end", release);
      proxyRes.on("error", () => {
        release();
        encoder?.destroy();
        res.destroy();
      });
    }
  );
  proxyReq.on("error", (error) => {
    release();
    if (res.writableEnded || res.destroyed) return; // answered with the 504 above, or the client left
    if (res.headersSent) {
      res.destroy();
      return;
    }
    // A worker that just died: another one can still answer, once.
    const other = !retried && repeatable(req) ? pickUpstream(upstreams.filter((candidate) => candidate !== upstream)) : null;
    if (other) {
      logRetry(`frontend worker on :${upstream.port} failed: retrying ${req.method} ${req.url} on :${other.port} (${error.code || error.message})`);
      proxy(other, req, res, options, true);
      return;
    }
    log(`frontend worker on :${upstream.port} failed: 502 ${req.method} ${req.url} (${error.code || error.message})`);
    res.writeHead(502, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end("Bad Gateway");
  });
  res.on("close", () => {
    release();
    proxyReq.destroy();
  });
  req.pipe(proxyReq);
}

// Least in-flight wins; ties go to the first candidate at or after `start`, so
// the caller rotating `start` spreads idle-time traffic instead of pinning it
// to worker 0.
export function pickUpstream(upstreams, start = 0) {
  let best = null;
  for (let i = 0; i < upstreams.length; i += 1) {
    const candidate = upstreams[(start + i) % upstreams.length];
    if (candidate.up && (!best || candidate.inflight < best.inflight)) best = candidate;
  }
  return best;
}

// `server.drain()` closes the port and resolves once every request has been answered. Node alone would keep the
// connections that are busy at that moment alive for keepAliveTimeout, and Caddy would keep sending requests on them.
export function createBalancer(upstreams, options = {}) {
  const {
    precompressed = new Map(),
    headerTimeoutMs = HEADER_TIMEOUT_MS,
    revalidateTimeoutMs = REVALIDATE_TIMEOUT_MS,
    log = (message) => console.error(message)
  } = options;
  const proxyOptions = { upstreams, headerTimeoutMs, log: throttledLog(log), logRetry: throttledLog(log) };
  const open = new Set(); // responses not finished yet
  let draining = false;
  let cursor = 0;
  const server = http.createServer((req, res) => {
    open.add(res);
    res.on("close", () => {
      open.delete(res);
      if (draining) server.closeIdleConnections();
    });
    if (draining) res.setHeader("connection", "close");
    const path = (req.url || "").split("?")[0];
    if (servePrecompressed(precompressed, req, res, path)) return;
    if (req.method === "POST" && path === REVALIDATE_PATH) {
      if (upstreams.some((upstream) => !upstream.up)) {
        res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store", "retry-after": "2" });
        res.end('{"error":"worker restarting"}');
        return;
      }
      void fanOutRevalidate(upstreams, req, res, revalidateTimeoutMs);
      return;
    }
    // The app defines no Server Actions; a Next-Action call is a scanner, and Next would log
    // every unknown action id as an error. Answer here, never at a worker.
    if (req.headers["next-action"] !== undefined) {
      res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store", connection: "close" });
      res.end("Not Found");
      return;
    }
    cursor = (cursor + 1) % upstreams.length;
    const upstream = pickUpstream(upstreams, cursor);
    if (!upstream) {
      res.writeHead(503, { "content-type": "text/plain", "cache-control": "no-store", "retry-after": "2" });
      res.end("No worker available");
      return;
    }
    proxy(upstream, req, res, proxyOptions);
  });
  server.drain = () => {
    draining = true;
    for (const res of open) if (!res.headersSent) res.setHeader("connection", "close");
    return new Promise((resolve) => server.close(() => resolve()));
  };
  return server;
}

export function makeUpstream(port, host = "127.0.0.1") {
  return { host, port, up: false, inflight: 0, answeredAt: -Infinity, agent: new http.Agent({ keepAlive: true }) };
}

// One bounded GET /healthz: true on a 200.
export function probeWorker(upstream, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const request = http.get({ host: upstream.host, port: upstream.port, path: "/healthz", agent: false }, (response) => {
      response.on("error", () => {});
      response.resume();
      done(response.statusCode === 200);
    });
    const timer = setTimeout(() => done(false), timeoutMs);
    const done = (alive) => {
      clearTimeout(timer);
      resolve(alive);
      if (!alive) request.destroy();
    };
    request.on("error", () => done(false));
  });
}

// A worker that hangs without exiting keeps its share of the traffic and blocks every revalidation, and
// nothing restarts it. `round()` probes the running workers ({ index, upstream, child }, only those already
// up: waitUntilListening owns a starting one) and kills one after `maxFailures` missed rounds; its exit handler
// starts it again. A round nobody answers counts for no one: then the host is probably starved, not a worker.
// Only when that goes on for SILENT_MAX_ROUNDS with all `total` workers up, no visitor got an answer either (workers
// too busy for a probe still serve pages), and this process itself was never late (a starved host delays its timers
// too), do the workers hang: `onSilent()`.
export function createWatchdog(running, options = {}) {
  const { probe = probeWorker, maxFailures = PROBE_MAX_FAILURES, total = Infinity, onSilent = () => {}, log = (message) => console.error(message) } = options;
  const failures = new WeakMap(); // per child, so a restarted worker starts from zero
  let silent = 0;
  let startedAt = -Infinity;
  return async function round() {
    const previous = startedAt;
    startedAt = performance.now();
    const workers = running();
    const alive = await Promise.all(workers.map(({ upstream }) => probe(upstream)));
    if (!alive.some(Boolean)) {
      const onTime = performance.now() - previous <= ROUND_LIMIT_MS;
      const serving = workers.some(({ upstream }) => upstream.answeredAt > previous);
      // Asked again: during the probes a worker may have been replaced, or a shutdown begun.
      const same = running().filter(({ child }) => workers.some((worker) => worker.child === child));
      silent = onTime && !serving && same.length >= total ? silent + 1 : 0;
      if (silent < SILENT_MAX_ROUNDS) return;
      log(`no frontend worker answered a visitor or ${silent} health checks in a row, and the balancer ran on time: the workers hang; exiting`);
      onSilent();
      return;
    }
    silent = 0;
    workers.forEach(({ index, child }, i) => {
      const count = alive[i] ? 0 : (failures.get(child) || 0) + 1;
      failures.set(child, count);
      if (count < maxFailures) return;
      log(`frontend worker ${index} missed ${count} health checks in a row; killing it`);
      child.kill("SIGKILL");
    });
  };
}

// Polls the worker's /healthz until it answers 200, backing off from 200 ms to
// 2 s. It never gives up on a slow worker (a worker left out would also make
// every revalidation answer 503); it stops only when `shouldStop()` says the
// child is gone or replaced. Timers are unref'd and every attempt is bounded.
export function waitUntilListening(upstream, shouldStop, options = {}) {
  const {
    intervalMs = 200,
    maxIntervalMs = 2_000,
    attemptTimeoutMs = 5_000,
    warnAfterMs = 60_000,
    log = (message) => console.error(message)
  } = options;
  const started = Date.now();
  let delay = intervalMs;
  let warned = false;
  return new Promise((resolve) => {
    const retry = () => {
      if (shouldStop()) return resolve(false);
      if (!warned && Date.now() - started > warnAfterMs) {
        warned = true;
        log(`frontend worker on :${upstream.port} not ready after ${Math.round(warnAfterMs / 1000)}s; still waiting`);
      }
      setTimeout(attempt, delay).unref?.();
      delay = Math.min(maxIntervalMs, delay * 2);
    };
    const attempt = () => {
      if (shouldStop()) return resolve(false);
      let settled = false;
      const request = http.get({ host: upstream.host, port: upstream.port, path: "/healthz", agent: false, timeout: attemptTimeoutMs }, (response) => {
        response.on("error", () => {});
        response.resume();
        if (settled) return;
        settled = true;
        if (response.statusCode === 200) {
          resolve(true);
          return;
        }
        request.destroy();
        retry();
      });
      const fail = () => {
        request.destroy();
        if (settled) return;
        settled = true;
        retry();
      };
      request.on("timeout", fail);
      request.on("error", fail);
    };
    attempt();
  });
}

function main() {
  const count = Math.max(1, Number.parseInt(process.env.FRONTEND_WORKERS || "2", 10) || 2);
  const publicPort = Number.parseInt(process.env.PORT || "3000", 10);
  const basePort = Number.parseInt(process.env.FRONTEND_WORKER_BASE_PORT || String(publicPort + 1), 10);
  const serverEntry = process.env.FRONTEND_SERVER_ENTRY || "server.js";
  const upstreams = Array.from({ length: count }, (_, index) => makeUpstream(basePort + index));
  const children = new Map();
  const restarts = new Map(); // index -> timer
  let stopping = false;

  const start = (index, attempt) => {
    const upstream = upstreams[index];
    const child = fork(serverEntry, [], { env: { ...process.env, PORT: String(upstream.port), HOSTNAME: "127.0.0.1", KEEP_ALIVE_TIMEOUT: "65000" } });
    children.set(index, child);
    const gone = () => stopping || children.get(index) !== child || child.exitCode !== null || child.signalCode !== null;
    void waitUntilListening(upstream, gone).then((ok) => {
      if (!ok || gone()) return;
      upstream.up = true;
      openPort();
    });
    child.on("exit", (code, signal) => {
      upstream.up = false;
      if (stopping) return;
      const delay = Math.min(10_000, 500 * 2 ** attempt);
      console.error(`frontend worker ${index} exited (${signal || code}); restarting in ${delay}ms`);
      // Not unref'd: until the port opens nothing else keeps the balancer alive when every worker is down.
      restarts.set(index, setTimeout(() => start(index, attempt + 1), delay));
    });
    setTimeout(() => {
      if (upstream.up) attempt = 0;
    }, 30_000).unref();
  };

  upstreams.forEach((_, index) => start(index, 0));

  const running = () => upstreams.flatMap((upstream, index) => (upstream.up && !stopping ? [{ index, upstream, child: children.get(index) }] : []));
  // Docker restarts a container that exits, never one that is only `unhealthy`.
  const giveUp = () => {
    for (const child of children.values()) child.kill("SIGKILL");
    process.exit(1);
  };
  const watchdog = createWatchdog(running, { total: count, onSilent: giveUp });
  setInterval(() => void watchdog(), PROBE_INTERVAL_MS).unref();

  const staticDir = nodePath.resolve(process.env.FRONTEND_STATIC_DIR || ".next/static");
  const precompressed = indexPrecompressed(staticDir);
  const server = createBalancer(upstreams, { precompressed });
  server.keepAliveTimeout = 65_000;
  // Not before a worker can answer: Caddy holds and redials while the port is closed, but passes a 503 on.
  let opened = false;
  const openPort = () => {
    if (opened) return;
    opened = true;
    server.listen(publicPort, process.env.HOSTNAME || "0.0.0.0", () => {
      console.log(`frontend balancer on :${publicPort} -> ${count} workers (${basePort}..${basePort + count - 1}); ${precompressed.size} precompressed static files`);
    });
  };

  const stopWorkers = () => {
    for (const child of children.values()) child.kill("SIGTERM");
  };
  // Requests first, workers after: a worker stopped earlier would fail what the balancer still has to answer.
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    for (const timer of restarts.values()) clearTimeout(timer);
    void server.drain().then(stopWorkers);
    setTimeout(() => {
      stopWorkers();
      process.exit(0);
    }, SHUTDOWN_LIMIT_MS).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
