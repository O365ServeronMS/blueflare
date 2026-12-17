// Runs the real balancer entry point (`node cluster.mjs`) with a fake worker
// entry, so main(): forking, readiness, restart and revalidation fan-out are
// exercised as they run in the container.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

const CLUSTER = resolve(__dirname, "cluster.mjs");
const FAKE_WORKER = resolve(__dirname, "__fixtures__/fake-worker.mjs");
const WORKERS = 2;

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };

let child: ChildProcess;
let output = "";
let publicPort = 0;
let basePort = 0;
let logDir = "";
let staticDir = "";
const STATIC_JS = "console.log(1);".repeat(200);

function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = net.createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

function ephemeralPort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = net.createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => done(port));
    });
  });
}

/** A run of `count` consecutive free ports (the cluster uses basePort..basePort+n-1). */
async function freeRun(count: number): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const start = await ephemeralPort();
    if (start + count >= 65535) continue;
    const checks = await Promise.all(Array.from({ length: count }, (_, i) => portFree(start + i)));
    if (checks.every(Boolean)) return start;
  }
  throw new Error("no free port run");
}

function request(method: string, path: string, body?: string, extraHeaders: Record<string, string> = {}): Promise<Reply & { raw: Buffer }> {
  return new Promise((done, fail) => {
    const req = http.request({ host: "127.0.0.1", port: publicPort, method, path, agent: false, headers: { ...(body ? { "content-type": "application/json" } : {}), ...extraHeaders } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString(), raw: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

async function until<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what} (${String(last)})\n${output.slice(-4000)}`);
}

function workerLog(index: number): { method: string; url: string; body: string }[] {
  const file = join(logDir, `${basePort + index}.log`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function clearLogs() {
  for (let i = 0; i < WORKERS; i += 1) rmSync(join(logDir, `${basePort + i}.log`), { force: true });
}

/** Both workers are up once the balancer has routed traffic to each of them and revalidation is accepted. */
async function waitForAllWorkers() {
  await until("both workers up", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < WORKERS * 2; i += 1) {
      const reply = await request("GET", "/__ready");
      if (reply.status === 200) seen.add(String(reply.headers["x-fake-port"]));
    }
    const revalidate = await request("POST", "/api/internal/revalidate", "{}");
    return seen.size === WORKERS && revalidate.status === 200 ? true : undefined;
  });
  clearLogs();
}

beforeAll(async () => {
  logDir = mkdtempSync(join(tmpdir(), "bf-cluster-test-"));
  staticDir = mkdtempSync(join(tmpdir(), "bf-cluster-static-"));
  mkdirSync(join(staticDir, "chunks"));
  writeFileSync(join(staticDir, "chunks", "app.js"), STATIC_JS);
  writeFileSync(join(staticDir, "chunks", "app.js.br"), brotliCompressSync(STATIC_JS));
  publicPort = await freeRun(1);
  basePort = await freeRun(WORKERS);
  child = spawn(process.execPath, [CLUSTER], {
    env: {
      ...process.env,
      PORT: String(publicPort),
      HOSTNAME: "127.0.0.1",
      FRONTEND_WORKERS: String(WORKERS),
      FRONTEND_WORKER_BASE_PORT: String(basePort),
      FRONTEND_SERVER_ENTRY: FAKE_WORKER,
      FAKE_WORKER_LOG_DIR: logDir,
      FRONTEND_STATIC_DIR: staticDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  await waitForAllWorkers();
}, 30_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
  if (logDir) rmSync(logDir, { recursive: true, force: true });
  if (staticDir) rmSync(staticDir, { recursive: true, force: true });
});

beforeEach(() => {
  clearLogs();
  for (let i = 0; i < WORKERS; i += 1) rmSync(join(logDir, `fail-${basePort + i}`), { force: true });
});

describe("cluster.mjs as a process", () => {
  test("indexes FRONTEND_STATIC_DIR at start and serves its .br files itself", async () => {
    expect(output).toContain("1 precompressed static files");
    const reply = await request("GET", "/_next/static/chunks/app.js", undefined, { "accept-encoding": "br" });
    expect(reply.status).toBe(200);
    expect(reply.headers["content-encoding"]).toBe("br");
    expect(brotliDecompressSync(reply.raw).toString()).toBe(STATIC_JS);
    expect([...workerLog(0), ...workerLog(1)]).toHaveLength(0);
  });

  test("spreads sequential requests across equally idle workers, query intact", async () => {
    for (let i = 0; i < 10; i += 1) {
      const reply = await request("GET", `/list/phim-le?page=${i}`);
      expect(reply.status).toBe(200);
    }
    const [a, b] = [workerLog(0), workerLog(1)];
    expect([a.length, b.length]).toEqual([5, 5]);
    expect([...a, ...b].map((entry) => entry.url).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `/list/phim-le?page=${i}`).sort());
  });

  test("replays a revalidation POST to every worker with the same body", async () => {
    const payload = JSON.stringify({ tags: ["home", "movie:abc"] });
    const reply = await request("POST", "/api/internal/revalidate?x=1", payload);
    expect(reply.status).toBe(200);
    for (const index of [0, 1]) {
      expect(workerLog(index)).toEqual([{ method: "POST", url: "/api/internal/revalidate?x=1", body: payload }]);
    }
  });

  test("answers non-2xx when one worker fails the revalidation", async () => {
    writeFileSync(join(logDir, `fail-${basePort + 1}`), "");
    const reply = await request("POST", "/api/internal/revalidate", JSON.stringify({ tags: ["home"] }));
    expect(reply.status).toBe(500);
    expect(workerLog(0)).toHaveLength(1);
    expect(workerLog(1)).toHaveLength(1);
  });

  test("a non-POST revalidate is not replayed: one worker answers it (the route rejects it)", async () => {
    const reply = await request("GET", "/api/internal/revalidate");
    expect(reply.status).toBe(405);
    expect(workerLog(0).length + workerLog(1).length).toBe(1);
  });

  test("answers 503 to revalidation while a worker restarts, then recovers", async () => {
    const exited = await request("GET", "/__exit");
    expect(exited.status).toBe(200);
    const deadPort = JSON.parse(exited.body).port as number;

    const refused = await until("503 while a worker is down", async () => {
      const reply = await request("POST", "/api/internal/revalidate", JSON.stringify({ tags: ["home"] }));
      return reply.status === 503 ? reply : undefined;
    }, 5_000);
    expect(refused.headers["retry-after"]).toBe("2");
    expect(refused.headers["cache-control"]).toBe("no-store");
    expect(output).toMatch(/frontend worker \d exited/);

    // The balancer restarts the worker after a back-off; revalidation works again.
    await until("worker restarted", async () => {
      const reply = await request("POST", "/api/internal/revalidate", JSON.stringify({ tags: ["home"] }));
      return reply.status === 200 ? true : undefined;
    });
    const index = deadPort - basePort;
    expect(workerLog(index).at(-1)).toMatchObject({ method: "POST", url: "/api/internal/revalidate" });
  }, 30_000);

  test("SIGTERM stops the balancer and its workers", async () => {
    const exit = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
    child.kill("SIGTERM");
    expect(await exit).toBe(0);
    for (let i = 0; i < WORKERS; i += 1) {
      await until(`worker ${i} port closed`, async () => ((await portFree(basePort + i)) ? true : undefined), 5_000);
    }
    expect(await portFree(publicPort)).toBe(true);
  }, 15_000);
});
