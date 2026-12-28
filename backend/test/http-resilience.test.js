import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { call, httpEnabled, openHttpContext } from '../testkit/http-helpers.js';

// The API when PostgreSQL stops answering, and on SIGTERM with a request in flight. Its database
// connections go through a TCP proxy this file can freeze: open sockets stay open and silent, as with a
// stalled host. Gated on TEST_DATABASE_URL and TEST_REDIS_URL (httpEnabled).
const dbTest = httpEnabled ? test : test.skip;

function freezableProxy(target) {
  const sockets = new Set();
  let frozen = false;
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {}).on('close', () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
      if (frozen) socket.pause();
    }
    client.on('data', (chunk) => upstream.write(chunk));
    upstream.on('data', (chunk) => client.write(chunk));
    if (frozen) for (const socket of [client, upstream]) socket.pause();
  });
  return {
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    freeze() { frozen = true; for (const socket of sockets) socket.pause(); },
    thaw() { frozen = false; for (const socket of sockets) socket.resume(); },
    close() { for (const socket of sockets) socket.destroy(); return new Promise((resolve) => server.close(resolve)); }
  };
}

let ctx;
let proxy;
let api;

before(async () => {
  if (!httpEnabled) return;
  ctx = await openHttpContext('http-resilience');
  const url = new URL(ctx.stack.databaseUrl);
  proxy = freezableProxy({ hostname: url.hostname, port: url.port });
  url.port = String(await proxy.listen());
  api = await ctx.kit.spawnApi({ databaseUrl: url.href, redisUrl: ctx.stack.redisUrl, fake: ctx.fake });
});

after(async () => {
  proxy?.thaw();
  await api?.stop({ graceMs: 3000 }).catch(() => {});
  await proxy?.close();
  await ctx?.close();
});

const timed = async (path, options) => {
  const started = Date.now();
  const result = await call(api.url, path, options);
  return { ...result, ms: Date.now() - started };
};

dbTest('a frozen database: health says so in time, reads end with 503, and both recover by themselves', { timeout: 60000 }, async () => {
  assert.equal((await timed('/api/cards?slugs=warm-up-1')).status, 200);
  proxy.freeze();
  // More readers than warm connections (4), so that some wait for a client that already hangs and some for a new one.
  const [health, ...reads] = await Promise.all([
    timed('/api/health', { timeoutMs: 20000 }),
    ...Array.from({ length: 6 }, (_, i) => timed('/api/movie/frozen-' + i, { timeoutMs: 20000 }))
  ]);
  assert.equal(health.status, 503);
  assert.deepEqual([health.body.postgres.ok, health.body.valkey.ok], [false, true]);
  assert.match(health.body.postgres.error, /no answer in 3000 ms/);
  assert.ok(health.ms < 4500, 'health answered after ' + health.ms + ' ms');
  for (const read of reads) {
    assert.equal(read.status, 503);
    assert.ok(read.ms < 16000, 'a read ended after ' + read.ms + ' ms');
  }
  proxy.thaw();
  await ctx.kit.waitFor(async () => (await timed('/api/health')).body.postgres.ok, { timeoutMs: 15000, what: 'postgres ok again' });
  assert.equal((await timed('/api/movie/frozen-1')).status, 404);
});

dbTest('SIGTERM: a request in flight is answered, then the process exits at once', { timeout: 30000 }, async () => {
  proxy.freeze();
  const inFlight = timed('/api/movie/in-flight', { timeoutMs: 15000 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const signalled = Date.now();
  api.child.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await assert.rejects(fetch(api.url + '/healthz'), 'no new connection is accepted');
  assert.equal(api.exit, null, 'still waiting for the open request');
  proxy.thaw();
  assert.equal((await inFlight).status, 404, 'the answer of an unknown slug, not a cut connection');
  const exit = await api.exited;
  assert.deepEqual([exit.code, exit.signal], [0, null]);
  // The answered socket stays keep-alive for 65 s on the client side; it must not hold the exit.
  assert.ok(Date.now() - signalled < 3500, 'exited after ' + (Date.now() - signalled) + ' ms');
});
