// Test-only stand-in for the Next standalone server.js, forked by cluster.mjs
// through FRONTEND_SERVER_ENTRY. Every request is appended to
// $FAKE_WORKER_LOG_DIR/<port>.log; a file named fail-<port> in that directory
// makes the revalidate endpoint answer 500; GET /__exit kills the worker.
import http from "node:http";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const port = Number(process.env.PORT);
const dir = process.env.FAKE_WORKER_LOG_DIR;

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

server.listen(port, process.env.HOSTNAME || "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
