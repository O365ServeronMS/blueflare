// Test-only stand-in for the Next standalone server.js, forked by cluster.mjs
// through FRONTEND_SERVER_ENTRY. Every request is appended to
// $FAKE_WORKER_LOG_DIR/<port>.log; a file named fail-<port> in that directory
// makes the revalidate endpoint answer 500; GET /__exit kills the worker; a file
// named crash-<port> kills it (once) on the next request, before any answer;
// /__slow?ms= answers after that long, /__stream?ms= sends its headers at once and
// ends after that long; /__hang blocks the event loop for good.
// $FAKE_WORKER_BOOT_MS delays the listen; a file named crash-boot-<port> kills
// the worker (once) as it starts; one named stall-boot-<port> keeps it from listening until it is removed.
import http from "node:http";
import { appendFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const port = Number(process.env.PORT);
const dir = process.env.FAKE_WORKER_LOG_DIR;

const crashBoot = join(dir, `crash-boot-${port}`);
if (existsSync(crashBoot)) {
  rmSync(crashBoot);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString();
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ok"}');
      return;
    }
    appendFileSync(join(dir, `${port}.log`), `${JSON.stringify({ method: req.method, url: req.url, body })}\n`);
    const crash = join(dir, `crash-${port}`);
    if (existsSync(crash)) {
      rmSync(crash);
      process.exit(1);
    }
    const { pathname, searchParams } = new URL(req.url, "http://worker");
    if (pathname === "/__slow") {
      setTimeout(() => res.end("slow"), Number(searchParams.get("ms")));
      return;
    }
    if (pathname === "/__stream") {
      res.write("first ");
      setTimeout(() => res.end("last"), Number(searchParams.get("ms")));
      return;
    }
    if (pathname === "/__hang") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    if (req.url === "/__exit") {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ port }), () => process.exit(1));
      return;
    }
    let status = 200;
    if (req.url === "/api/internal/revalidate") {
      if (req.method !== "POST") status = 405;
      else if (existsSync(join(dir, `fail-${port}`))) status = 500;
    }
    res.writeHead(status, { "content-type": "application/json", "x-fake-port": String(port) });
    res.end(JSON.stringify({ port, pid: process.pid }));
  });
});

const listen = () => {
  if (existsSync(join(dir, `stall-boot-${port}`))) setTimeout(listen, 50);
  else server.listen(port, process.env.HOSTNAME || "127.0.0.1");
};
setTimeout(listen, Number(process.env.FAKE_WORKER_BOOT_MS || 0));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
