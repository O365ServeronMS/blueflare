import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import net from "node:net";
import { createBalancer, makeUpstream, pickUpstream, waitUntilListening } from "./cluster.mjs";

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
    expect(res.body).toBe("a");
    expect(worker.seen[0].url).toBe("/list/phim-le?page=2");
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
    const port = await listen(createBalancer([dead]));
    const res = await request(port, "GET", "/");
    expect(res.status).toBe(502);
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
