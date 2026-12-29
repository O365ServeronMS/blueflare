import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import zlib from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { execFileSync } from "node:child_process";
import { createBalancer, createWatchdog, indexPrecompressed, makeUpstream, pickEncoding, pickUpstream, probeWorker, waitUntilListening } from "./cluster.mjs";

const servers: http.Server[] = [];

function listen(server: http.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function request(port: number, method: string, path: string, body?: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function fakeWorker(name: string, revalidateStatus = 200) {
  const seen: { method?: string; url?: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString() });
      const status = req.url === "/api/internal/revalidate" ? revalidateStatus : 200;
      res.writeHead(status, { "content-type": "text/plain", "x-worker": name });
      res.end(name);
    });
  });
  const port = await listen(server);
  const upstream = makeUpstream(port);
  upstream.up = true;
  return { upstream, seen };
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

describe("frontend balancer", () => {
  it("picks the least busy live upstream", () => {
    const a = makeUpstream(1);
    const b = makeUpstream(2);
    const c = makeUpstream(3);
    a.up = b.up = true;
    a.inflight = 3;
    b.inflight = 1;
    c.inflight = 0;
    expect(pickUpstream([a, b, c])).toBe(b);
    b.up = false;
    expect(pickUpstream([a, b, c])).toBe(a);
    a.up = false;
    expect(pickUpstream([a, b, c])).toBeNull();
  });

  it("breaks ties by rotating the start index", () => {
    const ups = [makeUpstream(1), makeUpstream(2), makeUpstream(3)];
    for (const u of ups) u.up = true;
    expect(pickUpstream(ups, 0)).toBe(ups[0]);
    expect(pickUpstream(ups, 1)).toBe(ups[1]);
    expect(pickUpstream(ups, 2)).toBe(ups[2]);
    ups[1].up = false;
    expect(pickUpstream(ups, 1)).toBe(ups[2]);
    ups[2].inflight = 1;
    expect(pickUpstream(ups, 1)).toBe(ups[0]);
  });

  it("spreads sequential idle traffic evenly across workers", async () => {
    const workers = await Promise.all(["a", "b", "c"].map((n) => fakeWorker(n)));
    const port = await listen(createBalancer(workers.map((w) => w.upstream)));
    for (let i = 0; i < 30; i += 1) await request(port, "GET", "/");
    expect(workers.map((w) => w.seen.length)).toEqual([10, 10, 10]);
  });

  it("answers 503 when no worker is up", async () => {
    const down = makeUpstream(1);
    const port = await listen(createBalancer([down]));
    const res = await request(port, "GET", "/");
    expect(res.status).toBe(503);
  });

  it("proxies requests with query and headers intact", async () => {
    const worker = await fakeWorker("a");
    const port = await listen(createBalancer([worker.upstream]));
    const res = await request(port, "GET", "/list/phim-le?page=2", undefined, { "x-forwarded-for": "1.2.3.4" });
    expect(res.status).toBe(200);
    expect(worker.upstream.answeredAt).toBeGreaterThan(0); // what the watchdog reads
    expect(res.body).toBe("a");
    expect(worker.seen[0].url).toBe("/list/phim-le?page=2");
  });

  it("keeps Trailer and TE to itself: they only concern this connection", async () => {
    let seen: http.IncomingHttpHeaders = {};
    const worker = http.createServer((req, res) => {
      seen = req.headers;
      req.resume().on("end", () => res.end("ok"));
    });
    const upstream = makeUpstream(await listen(worker));
    upstream.up = true;
    const port = await listen(createBalancer([upstream]));
    const headers = { "transfer-encoding": "chunked", trailer: "x-sum", te: "trailers", "x-kept": "1" };
    expect((await request(port, "POST", "/", "abc", headers)).status).toBe(200);
    expect(seen).toMatchObject({ "transfer-encoding": "chunked", "x-kept": "1" });
    expect(seen).not.toHaveProperty("trailer");
    expect(seen).not.toHaveProperty("te");
  });

  it("answers 404 to a Server Action call without reaching a worker", async () => {
    const worker = await fakeWorker("a");
    const port = await listen(createBalancer([worker.upstream]));
    const res = await request(port, "POST", "/", "[]", { "next-action": "af0b559741931f99706309b091592889c9eb529c", "content-type": "text/plain" });
    expect(res.status).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(worker.seen).toHaveLength(0);
    const plain = await request(port, "POST", "/", "[]", { "content-type": "text/plain" });
    expect(plain.status).toBe(200);
    expect(worker.seen).toHaveLength(1);
  });

  it("returns 502 when the upstream is unreachable", async () => {
    const dead = makeUpstream(1);
    dead.up = true;
    const log = vi.fn();
    const port = await listen(createBalancer([dead], { log }));
    const res = await request(port, "GET", "/list/phim-le");
    expect(res.status).toBe(502);
    await request(port, "GET", "/");
    // One line per 10 s however many requests fail.
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/failed: 502 GET \/list\/phim-le \(ECONNREFUSED\)/);
  });

  describe("a worker that fails before answering", () => {
    /** Reads the request, then drops the connection, like a worker killed mid-request. */
    async function dyingWorker() {
      const seen: string[] = [];
      const server = http.createServer((req) => {
        req.resume();
        req.on("end", () => {
          seen.push(`${req.method} ${req.url}`);
          req.socket.destroy();
        });
      });
      const upstream = makeUpstream(await listen(server));
      upstream.up = true;
      return { upstream, seen };
    }

    // The rotation starts at index 1, so the first request goes to the second upstream.
    it.each(["GET", "HEAD"])("%s is sent once more, to another live worker", async (method) => {
      const [a, dying] = [await fakeWorker("a"), await dyingWorker()];
      const log = vi.fn();
      const port = await listen(createBalancer([a.upstream, dying.upstream], { log }));
      const res = await request(port, method, "/phim/x?tap=2", undefined, { "x-forwarded-for": "1.2.3.4" });
      expect(res).toMatchObject({ status: 200, headers: { "x-worker": "a" }, body: method === "GET" ? "a" : "" });
      expect(dying.seen).toEqual([`${method} /phim/x?tap=2`]);
      expect(a.seen).toEqual([{ method, url: "/phim/x?tap=2", body: "" }]);
      expect([a.upstream.inflight, dying.upstream.inflight]).toEqual([0, 0]);
      expect(log.mock.calls).toEqual([[expect.stringMatching(/failed: retrying (GET|HEAD) \/phim\/x\?tap=2 on :\d+ \(ECONNRESET\)$/)]]);
    });

    it.each(["POST", "PUT", "DELETE", "GET"])("%s with a body gets 502 and reaches no other worker", async (method) => {
      const [a, dying] = [await fakeWorker("a"), await dyingWorker()];
      const port = await listen(createBalancer([a.upstream, dying.upstream], { log: () => {} }));
      expect((await request(port, method, "/api/me/favorites", "{}", { "content-length": "2" })).status).toBe(502);
      expect(dying.seen).toHaveLength(1);
      expect(a.seen).toHaveLength(0);
    });

    it("stops after the second worker, and never picks one that is down", async () => {
      const dying = await Promise.all([dyingWorker(), dyingWorker(), dyingWorker()]);
      const port = await listen(createBalancer(dying.map((w) => w.upstream), { log: () => {} }));
      expect((await request(port, "GET", "/")).status).toBe(502);
      expect(dying.flatMap((w) => w.seen)).toHaveLength(2);
      for (const { seen } of dying) seen.length = 0;
      dying[0].upstream.up = dying[1].upstream.up = false;
      expect((await request(port, "GET", "/")).status).toBe(502);
      expect(dying.map((w) => w.seen.length)).toEqual([0, 0, 1]);
      expect(dying.map((w) => w.upstream.inflight)).toEqual([0, 0, 0]);
    });
  });

  it("drain: a request that still arrives on a busy connection is served, then the connection closes", async () => {
    const worker = await fakeWorker("a");
    const slow = http.createServer((_req, res) => {
      res.write("first ");
      setTimeout(() => res.end("last"), 150);
    });
    const streaming = makeUpstream(await listen(slow));
    streaming.up = true;
    // The first request goes to the second upstream.
    const balancer = createBalancer([worker.upstream, streaming]);
    const port = await listen(balancer);
    let raw = "";
    const socket = net.connect(port, "127.0.0.1", () => socket.write("GET /1 HTTP/1.1\r\nhost: x\r\n\r\n"));
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    socket.on("data", (chunk) => (raw += chunk));
    await vi.waitFor(() => expect(raw).toContain("first "));
    const drained = balancer.drain();
    socket.write("GET /2 HTTP/1.1\r\nhost: x\r\n\r\n"); // Caddy saw keep-alive on the first response
    await Promise.all([drained, closed]);
    const [first, second] = raw.split(/(?=HTTP\/1\.1 )/);
    expect(first).toMatch(/connection: keep-alive[\s\S]*last/i);
    expect(second).toMatch(/^HTTP\/1\.1 200 [\s\S]*connection: close/i);
    expect(worker.seen.map((entry) => entry.url)).toEqual(["/2"]);
  });

  it("replays revalidation to every worker", async () => {
    const a = await fakeWorker("a");
    const b = await fakeWorker("b");
    const port = await listen(createBalancer([a.upstream, b.upstream]));
    const payload = JSON.stringify({ tags: ["home", "movie:x"] });
    const res = await request(port, "POST", "/api/internal/revalidate", payload, { "content-type": "application/json", "x-blueflare-revalidate": "s" });
    expect(res.status).toBe(200);
    expect(a.seen).toHaveLength(1);
    expect(b.seen).toHaveLength(1);
    expect(a.seen[0].body).toBe(payload);
    expect(b.seen[0].body).toBe(payload);
  });

  it("fails revalidation if any worker rejects it", async () => {
    const a = await fakeWorker("a");
    const b = await fakeWorker("b", 401);
    const port = await listen(createBalancer([a.upstream, b.upstream]));
    const res = await request(port, "POST", "/api/internal/revalidate", "{}", { "content-type": "application/json" });
    expect(res.status).toBe(401);
  });

  it("answers 413 to a revalidation body over 64 KiB and replays nothing", async () => {
    const a = await fakeWorker("a");
    const port = await listen(createBalancer([a.upstream]));
    const res = await request(port, "POST", "/api/internal/revalidate", "x".repeat(64 * 1024 + 1)).catch(() => null);
    // The balancer may reset the socket after answering; either way no worker saw the request.
    if (res) expect(res.status).toBe(413);
    expect(a.seen).toHaveLength(0);
  });

  it("fails revalidation with 502 when a worker marked up is unreachable", async () => {
    const a = await fakeWorker("a");
    const dead = makeUpstream(1);
    dead.up = true;
    const port = await listen(createBalancer([a.upstream, dead]));
    const res = await request(port, "POST", "/api/internal/revalidate", "{}", { "content-type": "application/json" });
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body)).toEqual({ error: "upstream" });
    expect(a.seen).toHaveLength(1);
  });

  it("cuts the client connection when the upstream dies mid-response", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
      setTimeout(() => res.socket?.destroy(), 10);
    });
    const upstream = makeUpstream(await listen(server));
    upstream.up = true;
    const port = await listen(createBalancer([upstream]));
    const outcome = await new Promise<string>((resolve) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/", agent: false }, (res) => {
        res.on("error", () => resolve("cut"));
        res.on("aborted", () => resolve("cut"));
        res.on("end", () => resolve("complete"));
        res.resume();
      });
      req.on("error", () => resolve("cut"));
    });
    expect(outcome).toBe("cut");
    expect(upstream.inflight).toBe(0);
  });

  it("refuses revalidation while a worker is down", async () => {
    const a = await fakeWorker("a");
    const b = makeUpstream(1);
    const port = await listen(createBalancer([a.upstream, b]));
    const res = await request(port, "POST", "/api/internal/revalidate", "{}");
    expect(res.status).toBe(503);
    expect(a.seen).toHaveLength(0);
  });
});

/** Accepts requests and never answers, like a stopped (SIGSTOP) worker. */
async function hungWorker() {
  const server = http.createServer(() => {});
  const upstream = makeUpstream(await listen(server));
  upstream.up = true;
  return { upstream, server };
}

describe("a worker that hangs", () => {
  it("costs a request 504 no-store after the header timeout and frees its slot", async () => {
    const { upstream, server } = await hungWorker();
    const log = vi.fn();
    const port = await listen(createBalancer([upstream], { headerTimeoutMs: 80, log }));
    const res = await request(port, "GET", "/");
    expect(res.status).toBe(504);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(upstream.inflight).toBe(0);
    expect(log.mock.calls).toEqual([[expect.stringMatching(/sent no response in 0s: 504 GET \/$/)]]);
    server.closeAllConnections();
  });

  it("a slow body is not cut: the timeout only covers the headers", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("a");
      setTimeout(() => res.end("b"), 160);
    });
    const upstream = makeUpstream(await listen(server));
    upstream.up = true;
    const port = await listen(createBalancer([upstream], { headerTimeoutMs: 80 }));
    expect(await request(port, "GET", "/")).toMatchObject({ status: 200, body: "ab" });
  });

  it("a client that leaves early is not logged as a worker failure", async () => {
    const { upstream, server } = await hungWorker();
    const log = vi.fn();
    const port = await listen(createBalancer([upstream], { headerTimeoutMs: 150, log }));
    const req = http.get({ host: "127.0.0.1", port, path: "/", agent: false });
    req.on("error", () => {});
    await vi.waitFor(() => expect(upstream.inflight).toBe(1));
    req.destroy();
    await vi.waitFor(() => expect(upstream.inflight).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(log).not.toHaveBeenCalled();
    server.closeAllConnections();
  });

  it("fails the revalidation with 504 in time, the other worker still gets it", async () => {
    const a = await fakeWorker("a");
    const { upstream, server } = await hungWorker();
    const port = await listen(createBalancer([a.upstream, upstream], { revalidateTimeoutMs: 80 }));
    const res = await request(port, "POST", "/api/internal/revalidate", "{}", { "content-type": "application/json" });
    expect(res.status).toBe(504);
    expect(a.seen).toHaveLength(1);
    server.closeAllConnections();
  });

  it("probeWorker: true for a live worker; false for a hung, refused or failing one", async () => {
    const { upstream } = await fakeWorker("a");
    expect(await probeWorker(upstream, 1_000)).toBe(true);
    const hung = await hungWorker();
    expect(await probeWorker(hung.upstream, 80)).toBe(false);
    hung.server.closeAllConnections();
    expect(await probeWorker(makeUpstream(1), 1_000)).toBe(false);
    const broken = http.createServer((_req, res) => res.writeHead(500).end());
    expect(await probeWorker(makeUpstream(await listen(broken)), 1_000)).toBe(false);
  });
});

describe("watchdog", () => {
  function setup(count = 2) {
    const workers = Array.from({ length: count }, (_, index) => ({ index, upstream: makeUpstream(index + 1), child: { kill: vi.fn() } }));
    const answers: boolean[] = workers.map(() => true);
    const up = workers.map(() => true);
    const log = vi.fn();
    const round = createWatchdog(() => workers.filter((_, index) => up[index]), { probe: async (upstream) => answers[upstream.port - 1], log });
    return { workers, answers, up, log, round };
  }

  it("kills a worker after three missed rounds in a row while another one answers", async () => {
    const { workers, answers, round, log } = setup();
    answers[1] = false;
    await round();
    await round();
    expect(workers[1].child.kill).not.toHaveBeenCalled();
    await round();
    expect(workers[1].child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(workers[0].child.kill).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith("frontend worker 1 missed 3 health checks in a row; killing it");
  });

  it("one answer resets the count", async () => {
    const { workers, answers, round } = setup();
    for (const alive of [false, false, true, false, false]) {
      answers[1] = alive;
      await round();
    }
    expect(workers[1].child.kill).not.toHaveBeenCalled();
  });

  it("never kills when nobody answers: the host is starved, and those rounds do not count later", async () => {
    const { workers, answers, round } = setup();
    answers.fill(false);
    for (let i = 0; i < 10; i += 1) await round();
    answers[0] = true;
    await round();
    await round();
    for (const { child } of workers) expect(child.kill).not.toHaveBeenCalled();
  });

  it("leaves a worker that is still starting alone, and a restarted one starts from zero", async () => {
    const { workers, answers, up, round } = setup();
    answers[1] = false;
    up[1] = false;
    for (let i = 0; i < 6; i += 1) await round(); // 90 s of starting
    expect(workers[1].child.kill).not.toHaveBeenCalled();
    up[1] = true;
    await round();
    await round();
    const fresh = { kill: vi.fn() };
    workers[1].child = fresh;
    await round();
    await round();
    expect(fresh.kill).not.toHaveBeenCalled();
    await round();
    expect(fresh.kill).toHaveBeenCalledOnce();
  });
});

describe("watchdog, when nobody answers", () => {
  function setup() {
    vi.useFakeTimers({ toFake: ["performance"] });
    const workers = [0, 1].map((index) => ({ index, upstream: makeUpstream(index + 1), child: { kill: vi.fn() } }));
    const state = { running: workers, alive: [false, false] };
    const onSilent = vi.fn();
    const log = vi.fn();
    const watchdog = createWatchdog(() => state.running, { probe: async (upstream) => state.alive[upstream.port - 1], total: 2, onSilent, log });
    // One round of the balancer's 15 s timer, whose probes take their whole 5 s and a little. `before` and `during`: how late it ran.
    let next = performance.now();
    const round = async ({ before = 0, during = 0, meanwhile = () => {} } = {}) => {
      vi.advanceTimersByTime(next - performance.now() + before);
      next = performance.now() + 15_000;
      const done = watchdog();
      vi.advanceTimersByTime(5_050 + during);
      meanwhile();
      await done;
    };
    const rounds = async (count: number) => {
      for (let i = 0; i < count; i += 1) await round();
    };
    return { workers, state, onSilent, log, round, rounds };
  }
  afterEach(() => { vi.useRealTimers(); });

  it("gives up after eight rounds in a row that ran on time, and says why", async () => {
    const { workers, onSilent, log, rounds } = setup();
    await rounds(1); // the first one has no earlier round to measure from
    await rounds(7);
    expect(onSilent).not.toHaveBeenCalled();
    await rounds(1);
    expect(onSilent).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual([[expect.stringMatching(/no frontend worker answered a visitor or 8 health checks in a row/)]]);
    for (const { child } of workers) expect(child.kill).not.toHaveBeenCalled();
  });

  it("one answer from any worker starts the count again", async () => {
    const { state, onSilent, round, rounds } = setup();
    await rounds(8);
    state.alive = [false, true];
    await round();
    state.alive = [false, false];
    await rounds(7);
    expect(onSilent).not.toHaveBeenCalled();
    await rounds(1);
    expect(onSilent).toHaveBeenCalledOnce();
  });

  it("a visitor who got a page since the last round is an answer too: workers too busy for a probe do not hang", async () => {
    const { workers, onSilent, round, rounds } = setup();
    for (let i = 0; i < 20; i += 1) await round({ meanwhile: () => { workers[i % 2].upstream.answeredAt = performance.now(); } });
    expect(onSilent).not.toHaveBeenCalled();
    await rounds(8); // the first of these still sees the page of the round before it
    expect(onSilent).not.toHaveBeenCalled();
    await rounds(1);
    expect(onSilent).toHaveBeenCalledOnce();
  });

  it.each([{ before: 4_000 }, { during: 4_000 }])("a round that itself ran late means a stalled host: the count starts again (%o)", async (late) => {
    const { onSilent, round, rounds } = setup();
    for (let i = 0; i < 4; i += 1) {
      await rounds(7);
      await round(late);
    }
    await rounds(7);
    expect(onSilent).not.toHaveBeenCalled();
    await rounds(1);
    expect(onSilent).toHaveBeenCalledOnce();
  });

  it("does not count while a worker is starting (boot, a replaced worker)", async () => {
    const { workers, state, onSilent, rounds } = setup();
    state.running = [];
    await rounds(20);
    state.running = [workers[0]];
    await rounds(20);
    expect(onSilent).not.toHaveBeenCalled();
    state.running = workers;
    await rounds(7);
    expect(onSilent).not.toHaveBeenCalled();
  });

  it("asks again after the probes: a stop or a replaced worker in the last round is no reason to give up", async () => {
    const { workers, state, onSilent, round, rounds } = setup();
    await rounds(8);
    await round({ meanwhile: () => { state.running = []; } }); // SIGTERM
    state.running = workers;
    await rounds(7);
    await round({ meanwhile: () => { state.running = [workers[0], { ...workers[1], child: { kill: vi.fn() } }]; } });
    await rounds(7);
    expect(onSilent).not.toHaveBeenCalled();
  });
});

describe("balancer compression", () => {
  const PAGE = `<!DOCTYPE html><html><body>${"<div class=\"bf-media-card\">Phim</div>".repeat(200)}</body></html>`;

  async function pageWorker(headers: http.OutgoingHttpHeaders, body = PAGE) {
    const server = http.createServer((req, res) => {
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : body);
    });
    const upstream = makeUpstream(await listen(server));
    upstream.up = true;
    return listen(createBalancer([upstream]));
  }

  function rawGet(port: number, path: string, headers: Record<string, string>, method = "GET") {
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("prefers br, falls back to gzip, honours q=0", () => {
    expect(pickEncoding("gzip, deflate, br")).toBe("br");
    expect(pickEncoding("gzip, br;q=0")).toBe("gzip");
    expect(pickEncoding("GZIP")).toBe("gzip");
    expect(pickEncoding("identity")).toBeNull();
    expect(pickEncoding("")).toBeNull();
    expect(pickEncoding(undefined)).toBeNull();
  });

  it("brotli-compresses a no-transform HTML page and keeps its other headers", async () => {
    const port = await pageWorker({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=0, s-maxage=60, no-transform",
      vary: "rsc, next-router-state-tree",
      etag: "\"abc\""
    });
    const res = await rawGet(port, "/", { "accept-encoding": "gzip, deflate, br" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["content-length"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe("public, max-age=0, s-maxage=60, no-transform");
    expect(res.headers.vary).toBe("rsc, next-router-state-tree, Accept-Encoding");
    expect(res.headers.etag).toBe("W/\"abc\"");
    expect(res.body.length).toBeLessThan(PAGE.length / 5);
    expect(zlib.brotliDecompressSync(res.body).toString()).toBe(PAGE);
  });

  it("gzips for a client without br", async () => {
    const port = await pageWorker({ "content-type": "text/x-component" });
    const res = await rawGet(port, "/", { "accept-encoding": "gzip" });
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(zlib.gunzipSync(res.body).toString()).toBe(PAGE);
  });

  it("passes through identity requests, encoded bodies, binary types, small bodies and HEAD", async () => {
    const html = { "content-type": "text/html" };
    const plain = await rawGet(await pageWorker(html), "/", {});
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers.vary).toBe("Accept-Encoding");
    expect(plain.body.toString()).toBe(PAGE);

    const pre = zlib.gzipSync(PAGE);
    const encoded = await rawGet(await pageWorker({ ...html, "content-encoding": "gzip" }, pre as unknown as string), "/", { "accept-encoding": "br" });
    expect(encoded.headers["content-encoding"]).toBe("gzip");
    expect(zlib.gunzipSync(encoded.body).toString()).toBe(PAGE);

    const image = await rawGet(await pageWorker({ "content-type": "image/webp" }), "/", { "accept-encoding": "br" });
    expect(image.headers["content-encoding"]).toBeUndefined();
    expect(image.headers.vary).toBeUndefined();

    const small = await rawGet(await pageWorker({ ...html, "content-length": "4" }, "tiny"), "/", { "accept-encoding": "br" });
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect(small.body.toString()).toBe("tiny");

    const head = await rawGet(await pageWorker(html), "/", { "accept-encoding": "br" }, "HEAD");
    expect(head.headers["content-encoding"]).toBeUndefined();
    expect(head.headers.vary).toBe("Accept-Encoding");
  });

  it("cuts a compressed response when the upstream dies, and frees the worker slot", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.write(PAGE);
      setTimeout(() => res.socket?.destroy(), 10);
    });
    const upstream = makeUpstream(await listen(server));
    upstream.up = true;
    const port = await listen(createBalancer([upstream]));
    const outcome = await new Promise<string>((resolve) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/", agent: false, headers: { "accept-encoding": "br" } }, (res) => {
        res.on("error", () => resolve("cut"));
        res.on("aborted", () => resolve("cut"));
        res.on("end", () => resolve("complete"));
        res.resume();
      });
      req.on("error", () => resolve("cut"));
    });
    expect(outcome).toBe("cut");
    expect(upstream.inflight).toBe(0);
  });

  it("a client leaving mid-stream cancels the upstream request", async () => {
    let upstreamClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.write(PAGE);
      res.on("close", () => upstreamClosed());
    });
    const upstream = makeUpstream(await listen(server));
    upstream.up = true;
    const port = await listen(createBalancer([upstream]));
    await new Promise<void>((resolve) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/", agent: false, headers: { "accept-encoding": "br" } }, (res) => {
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.on("error", () => {});
    });
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(upstream.inflight).toBe(0);
  });

  it("a 304 for a revalidated page keeps its weak ETag and says it varies by encoding", async () => {
    const server = http.createServer((req, res) => {
      if (req.headers["if-none-match"] === "W/\"abc\"") {
        res.writeHead(304, { etag: "W/\"abc\"", vary: "rsc" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html", etag: "\"abc\"", vary: "rsc" });
      res.end(PAGE);
    });
    const upstream = makeUpstream(await listen(server));
    upstream.up = true;
    const port = await listen(createBalancer([upstream]));
    const first = await rawGet(port, "/", { "accept-encoding": "br" });
    expect(first.headers.etag).toBe("W/\"abc\"");
    const again = await rawGet(port, "/", { "accept-encoding": "br", "if-none-match": String(first.headers.etag) });
    expect(again.status).toBe(304);
    expect(again.headers["content-encoding"]).toBeUndefined();
    expect(again.headers.vary).toBe("rsc, Accept-Encoding");
    expect(again.body.length).toBe(0);
  });

  it("a slow reader gets the whole compressed page (backpressure)", async () => {
    const big = PAGE.repeat(400);
    const port = await pageWorker({ "content-type": "text/html" }, big);
    const body = await new Promise<Buffer>((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/", agent: false, headers: { "accept-encoding": "gzip" } }, (res) => {
        const chunks: Buffer[] = [];
        res.pause();
        const pump = () => {
          let chunk;
          while ((chunk = res.read(4096)) !== null) chunks.push(chunk);
          if (!res.readableEnded) setTimeout(pump, 2);
        };
        res.on("end", () => resolve(Buffer.concat(chunks)));
        setTimeout(pump, 20);
      });
      req.on("error", reject);
    });
    expect(zlib.gunzipSync(body).toString()).toBe(big);
  });

  it("flushes each upstream chunk so a streamed shell is not held back", async () => {
    let finish: () => void = () => {};
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-transform" });
      res.write("<html><body><div id=shell>loading</div>");
      finish = () => res.end("<div id=page>done</div></body></html>");
    });
    const upstream = makeUpstream(await listen(server));
    upstream.up = true;
    const port = await listen(createBalancer([upstream]));
    const body = await new Promise<string>((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/", agent: false, headers: { "accept-encoding": "br" } }, (res) => {
        const decoder = zlib.createBrotliDecompress();
        let text = "";
        decoder.on("data", (chunk: Buffer) => {
          text += chunk.toString();
          // The tail is only sent once the shell has been decoded on this side.
          if (text.includes("id=shell") && !text.includes("id=page")) finish();
        });
        decoder.on("end", () => resolve(text));
        decoder.on("error", reject);
        res.pipe(decoder);
      });
      req.on("error", reject);
    });
    expect(body).toBe("<html><body><div id=shell>loading</div><div id=page>done</div></body></html>");
  });
});

// Scaled-down timings: warnAfterMs stands in for the 60 s the old code gave up at.
const FAST = { intervalMs: 5, maxIntervalMs: 20, attemptTimeoutMs: 50, warnAfterMs: 100 };

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function activeCounts() {
  const info = process.getActiveResourcesInfo();
  return { timers: info.filter((n) => n === "Timeout").length, sockets: info.filter((n) => /TCP/.test(n)).length };
}

describe("waitUntilListening", () => {
  it("keeps polling past the warn threshold and through non-200 answers, then reports up", async () => {
    const port = await freePort();
    const logs: string[] = [];
    let answers = 0;
    const waiting = waitUntilListening(makeUpstream(port), () => false, { ...FAST, log: (m: string) => logs.push(m) });
    // Nothing listens for longer than warnAfterMs; then the worker answers 503 twice, then 200.
    await new Promise((r) => setTimeout(r, 250));
    const server = http.createServer((req, res) => {
      answers += 1;
      res.writeHead(answers <= 2 ? 503 : 200);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
    expect(await waiting).toBe(true);
    expect(answers).toBe(3);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/still waiting/);
  });

  it("bounds each attempt: a hung /healthz is destroyed and retried", async () => {
    let connections = 0;
    let open = 0;
    let hang = true;
    const server = http.createServer((req, res) => {
      if (hang) return; // never answers
      res.writeHead(200);
      res.end();
    });
    server.on("connection", (socket) => {
      connections += 1;
      open += 1;
      socket.on("close", () => (open -= 1));
    });
    const port = await listen(server);
    const waiting = waitUntilListening(makeUpstream(port), () => false, FAST);
    await new Promise((r) => setTimeout(r, 200));
    expect(connections).toBeGreaterThanOrEqual(2);
    expect(open).toBeLessThanOrEqual(1);
    hang = false;
    expect(await waiting).toBe(true);
  });

  it("stops when the child exits mid-wait and leaves no pending timer or socket", async () => {
    const port = await freePort();
    const before = activeCounts();
    let gone = false;
    // warnAfterMs far away: only the stop predicate may end the wait.
    const waiting = waitUntilListening(makeUpstream(port), () => gone, { ...FAST, warnAfterMs: 60_000 });
    await new Promise((r) => setTimeout(r, 60));
    gone = true;
    expect(await waiting).toBe(false);
    await new Promise((r) => setImmediate(r));
    const after = activeCounts();
    expect(after.timers).toBeLessThanOrEqual(before.timers);
    expect(after.sockets).toBeLessThanOrEqual(before.sockets);
  });
});

describe("precompressed static files", () => {
  const JS = `self.__chunk=${JSON.stringify("x".repeat(4000))};${"function f(a){return a+1}".repeat(100)}`;

  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function staticTree() {
    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "bf-static-"));
    dirs.push(dir);
    fs.mkdirSync(nodePath.join(dir, "chunks"));
    fs.writeFileSync(nodePath.join(dir, "chunks", "app.js"), JS);
    fs.writeFileSync(nodePath.join(dir, "chunks", "tiny.js"), "1");
    fs.writeFileSync(nodePath.join(dir, "chunks", "font.woff2"), Buffer.alloc(4000));
    execFileSync(process.execPath, [nodePath.resolve(__dirname, "../../scripts/precompress-static.mjs"), dir]);
    return dir;
  }

  async function balancer(dir: string) {
    const worker = await fakeWorker("next");
    const port = await listen(createBalancer([worker.upstream], { precompressed: indexPrecompressed(dir) }));
    return { port, seen: worker.seen };
  }

  function get(port: number, path: string, headers: Record<string, string>, method = "GET") {
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("the build script writes q11 .br files only for JS/CSS of at least 1 KB", () => {
    const dir = staticTree();
    expect(fs.existsSync(nodePath.join(dir, "chunks", "app.js.br"))).toBe(true);
    expect(fs.existsSync(nodePath.join(dir, "chunks", "tiny.js.br"))).toBe(false);
    expect(fs.existsSync(nodePath.join(dir, "chunks", "font.woff2.br"))).toBe(false);
    expect([...indexPrecompressed(dir).keys()]).toEqual(["/_next/static/chunks/app.js"]);
  });

  it("serves the .br file to a br client without touching a worker, with Next's caching headers", async () => {
    const { port, seen } = await balancer(staticTree());
    const res = await get(port, "/_next/static/chunks/app.js?dpl=1", { "accept-encoding": "gzip, deflate, br, zstd" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["content-type"]).toBe("application/javascript; charset=UTF-8");
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(Number(res.headers["content-length"])).toBe(res.body.length);
    expect(zlib.brotliDecompressSync(res.body).toString()).toBe(JS);
    expect(seen).toHaveLength(0);

    const again = await get(port, "/_next/static/chunks/app.js", { "accept-encoding": "br", "if-none-match": String(res.headers.etag) });
    expect(again.status).toBe(304);
    expect(again.body.length).toBe(0);
    const listed = await get(port, "/_next/static/chunks/app.js", { "accept-encoding": "br", "if-none-match": `W/"other", ${String(res.headers.etag)}` });
    expect(listed.status).toBe(304);

    const head = await get(port, "/_next/static/chunks/app.js", { "accept-encoding": "br" }, "HEAD");
    expect(head.headers["content-encoding"]).toBe("br");
    expect(head.body.length).toBe(0);
  });

  it("leaves gzip-only clients, unknown files and other paths to Next", async () => {
    const { port, seen } = await balancer(staticTree());
    await get(port, "/_next/static/chunks/app.js", { "accept-encoding": "gzip" });
    await get(port, "/_next/static/chunks/tiny.js", { "accept-encoding": "br" });
    await get(port, "/_next/static/chunks/../../app.js", { "accept-encoding": "br" });
    await get(port, "/_next/static/chunks/app.js", { "accept-encoding": "br" }, "POST");
    expect(seen.map((entry) => entry.url)).toEqual([
      "/_next/static/chunks/app.js",
      "/_next/static/chunks/tiny.js",
      "/_next/static/chunks/../../app.js",
      "/_next/static/chunks/app.js"
    ]);
  });

  it("an empty or missing static directory changes nothing", () => {
    expect(indexPrecompressed(nodePath.join(os.tmpdir(), "bf-no-such-dir")).size).toBe(0);
  });
});
