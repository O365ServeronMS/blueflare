// Node must close an idle socket only after the proxy has stopped reusing it.
// Otherwise Caddy can pick a socket Node has just closed (Node's default
// keepAliveTimeout is 5 s) and answer 502. Caddy is set to `keepalive 30s`
// (infra/scripts/bootstrap-vps.sh) and Node waits 65 s, so Caddy always closes
// first. headersTimeout must stay above keepAliveTimeout, as Node requires.
export const KEEP_ALIVE_TIMEOUT_MS = 65_000;

export function applyKeepAlive(server) {
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = KEEP_ALIVE_TIMEOUT_MS + 1_000;
  return server;
}

/**
 * Stop accepting connections and wait until every running request is answered, at most `timeoutMs`; resolves
 * whether all were. Idle keep-alive sockets are closed all along: one that was busy at the start turns idle only
 * after its answer and would otherwise hold close() for KEEP_ALIVE_TIMEOUT_MS.
 */
export function drainServer(server, timeoutMs, tickMs = 100) {
  return new Promise((resolve) => {
    const finish = (drained) => {
      clearInterval(ticker);
      clearTimeout(timer);
      resolve(drained);
    };
    const ticker = setInterval(() => server.closeIdleConnections(), tickMs);
    const timer = setTimeout(() => finish(false), timeoutMs);
    server.close(() => finish(true));
    server.closeIdleConnections();
  });
}
