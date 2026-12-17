import http from "node:http";
import zlib from "node:zlib";
import fs from "node:fs";
import nodePath from "node:path";
import { fork } from "node:child_process";
import { pathToFileURL } from "node:url";

const REVALIDATE_PATH = "/api/internal/revalidate";
const MAX_REVALIDATE_BODY = 64 * 1024;
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "upgrade"];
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

function sendBuffered(upstream, req, body) {
  return new Promise((resolve) => {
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
async function fanOutRevalidate(upstreams, req, res) {
  let body;
  try {
    body = await readBody(req, MAX_REVALIDATE_BODY);
  } catch {
    res.writeHead(413, { "content-type": "application/json", "cache-control": "no-store" });
    res.end('{"error":"Payload Too Large"}');
    return;
  }
  const results = await Promise.all(upstreams.map((upstream) => sendBuffered(upstream, req, body)));
  const failed = results.find((result) => result.status < 200 || result.status >= 300);
  const chosen = failed || results[0];
  const headers = stripHopByHop(chosen.headers);
  delete headers["transfer-encoding"];
  headers["content-length"] = chosen.body.length;
  res.writeHead(chosen.status, headers);
  res.end(chosen.body);
}

function proxy(upstream, req, res) {
  upstream.inflight += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    upstream.inflight -= 1;
  };
  const proxyReq = http.request(
    { host: upstream.host, port: upstream.port, method: req.method, path: req.url, headers: stripHopByHop(req.headers), agent: upstream.agent },
    (proxyRes) => {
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
  proxyReq.on("error", () => {
    release();
    if (res.headersSent) {
      res.destroy();
      return;
    }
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

export function createBalancer(upstreams, { precompressed = new Map() } = {}) {
  let cursor = 0;
  return http.createServer((req, res) => {
    const path = (req.url || "").split("?")[0];
    if (servePrecompressed(precompressed, req, res, path)) return;
    if (req.method === "POST" && path === REVALIDATE_PATH) {
      if (upstreams.some((upstream) => !upstream.up)) {
        res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store", "retry-after": "2" });
        res.end('{"error":"worker restarting"}');
        return;
      }
      void fanOutRevalidate(upstreams, req, res);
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
    proxy(upstream, req, res);
  });
}

export function makeUpstream(port, host = "127.0.0.1") {
  return { host, port, up: false, inflight: 0, agent: new http.Agent({ keepAlive: true }) };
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
  let stopping = false;

  const start = (index, attempt) => {
    const upstream = upstreams[index];
    const child = fork(serverEntry, [], { env: { ...process.env, PORT: String(upstream.port), HOSTNAME: "127.0.0.1", KEEP_ALIVE_TIMEOUT: "65000" } });
    children.set(index, child);
    const gone = () => stopping || children.get(index) !== child || child.exitCode !== null || child.signalCode !== null;
    void waitUntilListening(upstream, gone).then((ok) => {
      if (ok && !gone()) upstream.up = true;
    });
    child.on("exit", (code, signal) => {
      upstream.up = false;
      if (stopping) return;
      const delay = Math.min(10_000, 500 * 2 ** attempt);
      console.error(`frontend worker ${index} exited (${signal || code}); restarting in ${delay}ms`);
      setTimeout(() => start(index, attempt + 1), delay).unref?.();
    });
    setTimeout(() => {
      if (upstream.up) attempt = 0;
    }, 30_000).unref();
  };

  upstreams.forEach((_, index) => start(index, 0));

  const staticDir = nodePath.resolve(process.env.FRONTEND_STATIC_DIR || ".next/static");
  const precompressed = indexPrecompressed(staticDir);
  const server = createBalancer(upstreams, { precompressed });
  server.keepAliveTimeout = 65_000;
  server.listen(publicPort, process.env.HOSTNAME || "0.0.0.0", () => {
    console.log(`frontend balancer on :${publicPort} -> ${count} workers (${basePort}..${basePort + count - 1}); ${precompressed.size} precompressed static files`);
  });

  const shutdown = () => {
    stopping = true;
    for (const child of children.values()) child.kill("SIGTERM");
    server.close();
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
