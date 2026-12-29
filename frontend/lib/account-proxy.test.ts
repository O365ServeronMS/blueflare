import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BODY_LIMIT_BYTES, clientIp, handleAuthCredentials, handleLogout, handleMe, isCloudflareAddress, resolveMePath
} from "@/lib/account-proxy";

const ORIGIN = "https://phim.bluesia.net";
const TOKEN = "t".repeat(43);
const fetchMock = vi.fn();

function req(method: string, url: string, headers: Record<string, string> = {}, body?: string) {
  return new Request(`http://127.0.0.1:3100${url}`, {
    method,
    headers: { host: "phim.bluesia.net", "x-forwarded-proto": "https", ...headers },
    body
  });
}
const sameOrigin = { origin: ORIGIN, "content-type": "application/json" };
const json = (status: number, payload: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("INTERNAL_CATALOG_URL", "http://api:3200");
  vi.stubEnv("NODE_ENV", "production");
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("origin check", () => {
  it("rejects missing and mismatched Origin on writes without calling the API", async () => {
    for (const headers of [{} as Record<string, string>, { origin: "https://evil.example" }, { origin: "http://phim.bluesia.net" }]) {
      const res = await handleAuthCredentials(req("POST", "/api/auth/login", headers, "{}"), "login");
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "bad_origin" });
    }
    expect((await handleMe(req("PUT", "/api/me/favorites/x", { cookie: `bf_session=${TOKEN}` }), ["favorites", "x"])).status).toBe(403);
    expect((await handleLogout(req("POST", "/api/auth/logout"))).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not require Origin on GET", async () => {
    fetchMock.mockResolvedValue(json(200, { user: { id: "1", email: "a@b.c" }, imported: false }));
    const res = await handleMe(req("GET", "/api/me", { cookie: `bf_session=${TOKEN}` }), []);
    expect(res.status).toBe(200);
  });
});

describe("login/register cookie", () => {
  it("sets the session cookie and keeps the token out of the body", async () => {
    const expiresAt = "2026-10-30T00:00:00.000Z";
    fetchMock.mockResolvedValue(json(200, { token: TOKEN, expiresAt, user: { id: "u1", email: "a@b.c" } }));
    const res = await handleAuthCredentials(req("POST", "/api/auth/login", sameOrigin, '{"email":"a@b.c","password":"x"}'), "login");
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ user: { id: "u1", email: "a@b.c" } });
    expect(text).not.toContain(TOKEN);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toContain(`bf_session=${TOKEN}`);
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Expires=Fri, 30 Oct 2026 00:00:00 GMT"]) {
      expect(cookie).toContain(attr);
    }
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps 201 and omits Secure outside production", async () => {
    vi.stubEnv("NODE_ENV", "development");
    fetchMock.mockResolvedValue(json(201, { token: TOKEN, expiresAt: "2026-10-30T00:00:00.000Z", user: { id: "u1", email: "a@b.c" } }));
    const res = await handleAuthCredentials(req("POST", "/api/auth/register", sameOrigin, "{}"), "register");
    expect(res.status).toBe(201);
    expect(res.headers.get("set-cookie")).not.toContain("Secure");
  });

  it("passes errors and Retry-After through without a cookie", async () => {
    fetchMock.mockResolvedValue(json(429, { error: "rate_limited" }, { "retry-after": "120" }));
    const res = await handleAuthCredentials(req("POST", "/api/auth/login", sameOrigin, "{}"), "login");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("120");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual({ error: "rate_limited" });
  });

  it("passes 503 busy with Retry-After, uncached, on register", async () => {
    fetchMock.mockResolvedValue(json(503, { error: "busy" }, { "retry-after": "5", "cache-control": "public, max-age=60" }));
    const res = await handleAuthCredentials(req("POST", "/api/auth/register", sameOrigin, "{}"), "register");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual({ error: "busy" });
  });

  it("rejects bodies over 32 KB", async () => {
    const res = await handleAuthCredentials(req("POST", "/api/auth/login", sameOrigin, "x".repeat(33 * 1024)), "login");
    expect(res.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("logout", () => {
  it("calls the API with Bearer, clears the cookie, returns 204", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const res = await handleLogout(req("POST", "/api/auth/logout", { origin: ORIGIN, cookie: `bf_session=${TOKEN}` }));
    expect(res.status).toBe(204);
    expect(res.headers.get("set-cookie")).toMatch(/bf_session=;.*Max-Age=0/);
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("clears the cookie even when the API is down or there is no cookie", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error("down"));
    const res = await handleLogout(req("POST", "/api/auth/logout", { origin: ORIGIN, cookie: `bf_session=${TOKEN}` }));
    expect(res.status).toBe(204);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    fetchMock.mockClear();
    await handleLogout(req("POST", "/api/auth/logout", { origin: ORIGIN }));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("/api/me", () => {
  it("returns 401 without a cookie and does not call the API", async () => {
    const res = await handleMe(req("GET", "/api/me"), []);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("clears the cookie when the API answers 401", async () => {
    fetchMock.mockResolvedValue(json(401, { error: "unauthorized" }));
    const res = await handleMe(req("GET", "/api/me/favorites", { cookie: `bf_session=${TOKEN}` }), ["favorites"]);
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("strips client-supplied auth and forwarding headers", async () => {
    fetchMock.mockResolvedValue(json(200, { items: [] }));
    await handleMe(req("GET", "/api/me/favorites", {
      cookie: `bf_session=${TOKEN}`,
      authorization: "Bearer attacker",
      forwarded: "for=6.6.6.6",
      "x-forwarded-for": "6.6.6.6, 173.245.48.5",
      "cf-connecting-ip": "203.0.113.9",
      "x-real-ip": "6.6.6.6"
    }), ["favorites"]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://api:3200/api/me/favorites");
    const names = Object.keys(init.headers).map((n) => n.toLowerCase()).sort();
    expect(names).toEqual(["accept", "authorization", "x-forwarded-for"]);
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.headers["X-Forwarded-For"]).toBe("203.0.113.9");
  });

  it("encodes slugs", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const put = await handleMe(req("PUT", "/api/me/favorites/a", { ...sameOrigin, cookie: `bf_session=${TOKEN}` }), ["favorites", "a b/../?x"]);
    expect(put.status).toBe(404);
    const ok = await handleMe(req("PUT", "/api/me/favorites/x", { ...sameOrigin, cookie: `bf_session=${TOKEN}` }), ["favorites", "phim mới?"]);
    expect(ok.status).toBe(204);
    expect(fetchMock.mock.calls[0][0]).toBe(`http://api:3200/api/me/favorites/${encodeURIComponent("phim mới?")}`);
    await handleMe(req("PUT", "/api/me/history/x", { ...sameOrigin, cookie: `bf_session=${TOKEN}` }, '{"serverName":"S","episodeKey":"tap-1","episodeName":"Tập 1"}'), ["history", "x"]);
    expect(fetchMock.mock.calls[1][1].body).toBe('{"serverName":"S","episodeKey":"tap-1","episodeName":"Tập 1"}');
    expect(fetchMock.mock.calls[1][1].method).toBe("PUT");
  });
});

describe("/api/me session renewal (x-session-expires)", () => {
  const future = () => new Date(Date.now() + 30 * 86_400_000);
  const me = (method = "GET", path = "/api/me/favorites", segments = ["favorites"]) =>
    handleMe(req(method, path, { ...sameOrigin, cookie: `bf_session=${TOKEN}` }), segments);

  it("re-issues the cookie with the same token and the new Expires on a renewed 200", async () => {
    const expires = future();
    fetchMock.mockResolvedValue(json(200, { items: [] }, { "x-session-expires": expires.toISOString() }));
    const res = await me();
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie") || "";
    expect(cookie).toContain(`bf_session=${TOKEN}`);
    expect(cookie).toContain(`Expires=${expires.toUTCString()}`);
    expect(cookie).toContain("HttpOnly");
    expect(res.headers.get("x-session-expires")).toBeNull();
    expect(await res.json()).toEqual({ items: [] });
  });

  it("re-issues the cookie on a renewed 204 and on a renewed 4xx answered after auth", async () => {
    const expires = future();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204, headers: { "x-session-expires": expires.toISOString() } }));
    const put = await me("PUT", "/api/me/favorites/x", ["favorites", "x"]);
    expect(put.status).toBe(204);
    expect(put.headers.get("set-cookie")).toContain(`Expires=${expires.toUTCString()}`);
    fetchMock.mockResolvedValueOnce(json(404, { error: "not_found" }, { "x-session-expires": expires.toISOString() }));
    const missing = await me("PUT", "/api/me/favorites/x", ["favorites", "x"]);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("set-cookie")).toContain(`bf_session=${TOKEN}`);
  });

  it("sets no cookie when the header is absent, malformed or in the past", async () => {
    for (const headers of [{} as Record<string, string>, { "x-session-expires": "not-a-date" }, { "x-session-expires": new Date(Date.now() - 1000).toISOString() }]) {
      fetchMock.mockResolvedValueOnce(json(200, { items: [] }, headers));
      const res = await me();
      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("clears the cookie on 401 even if the header is present", async () => {
    fetchMock.mockResolvedValue(json(401, { error: "unauthorized" }, { "x-session-expires": future().toISOString() }));
    const res = await me();
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(res.headers.get("set-cookie")).not.toContain(TOKEN);
  });
});

describe("body limit on chunked bodies", () => {
  const CHUNK = 8 * 1024;
  // 1 MB offered in 8 KB chunks, no Content-Length; counts what the proxy pulled.
  function chunkedBody() {
    const state = { pulled: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.pulled >= 1024 * 1024) return controller.close();
        state.pulled += CHUNK;
        controller.enqueue(new Uint8Array(CHUNK).fill(120));
      },
      cancel() { state.cancelled = true; }
    }, { highWaterMark: 0 });
    return { stream, state };
  }
  function streamReq(url: string) {
    const { stream, state } = chunkedBody();
    const request = new Request(`http://127.0.0.1:3100${url}`, {
      method: url.startsWith("/api/me") ? "PUT" : "POST",
      headers: { host: "phim.bluesia.net", "x-forwarded-proto": "https", ...sameOrigin, cookie: `bf_session=${TOKEN}` },
      body: stream,
      duplex: "half"
    } as RequestInit);
    expect(request.headers.get("content-length")).toBeNull();
    return { request, state };
  }

  it("answers 413 on /api/me without buffering past the limit", async () => {
    const { request, state } = streamReq("/api/me/history/x");
    const res = await handleMe(request, ["history", "x"]);
    expect(res.status).toBe(413);
    expect(state.pulled).toBeLessThanOrEqual(BODY_LIMIT_BYTES + 2 * CHUNK);
    expect(state.cancelled).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 413 on login without buffering past the limit", async () => {
    const { request, state } = streamReq("/api/auth/login");
    const res = await handleAuthCredentials(request, "login");
    expect(res.status).toBe(413);
    expect(state.pulled).toBeLessThanOrEqual(BODY_LIMIT_BYTES + 2 * CHUNK);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still forwards a chunked body under the limit intact", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const text = '{"episodeKey":"tập-1"}';
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 17)); // splits the multi-byte "ậ"
        controller.enqueue(bytes.slice(17));
        controller.close();
      }
    });
    const request = new Request("http://127.0.0.1:3100/api/me/history/x", {
      method: "PUT",
      headers: { host: "phim.bluesia.net", "x-forwarded-proto": "https", ...sameOrigin, cookie: `bf_session=${TOKEN}` },
      body: stream,
      duplex: "half"
    } as RequestInit);
    expect((await handleMe(request, ["history", "x"])).status).toBe(204);
    expect(fetchMock.mock.calls[0][1].body).toBe(text);
  });
});

describe("an api that restarts", () => {
  const headers = { ...sameOrigin, cookie: `bf_session=${TOKEN}` };
  const put = (body?: string) => handleMe(req("PUT", "/api/me/history/phim-x", headers, body), ["history", "phim-x"]);
  const failure = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });
  let lines: string[];
  let server: http.Server | undefined;

  beforeEach(() => {
    // Away from the clocks of the other describes: the log throttle is module state.
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout"], now: Date.parse("2029-01-01T00:00:00Z") });
    lines = [];
    vi.spyOn(console, "error").mockImplementation((...args) => { lines.push(args.map(String).join(" ")); });
  });
  afterEach(() => {
    vi.useRealTimers();
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  it("over real sockets: a PUT waits out a closed port and a connection dropped before the answer, then lands with its body", async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    const listen = (port: number) => new Promise<number>((resolve) => server!.listen(port, "127.0.0.1", () => resolve((server!.address() as AddressInfo).port)));
    const seen: string[] = [];
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        seen.push(`${request.method} ${request.url} ${Buffer.concat(chunks)}`);
        if (seen.length === 1) request.socket.destroy();
        else response.writeHead(204).end();
      });
    });
    const port = await listen(0);
    await new Promise((resolve) => server!.close(resolve));
    vi.stubEnv("INTERNAL_CATALOG_URL", `http://127.0.0.1:${port}`);
    const body = '{"episodeKey":"tap-1","episodeName":"1"}';
    const answer = put(body);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await listen(port);
    expect((await answer).status).toBe(204);
    expect(seen).toEqual([`PUT /api/me/history/phim-x ${body}`, `PUT /api/me/history/phim-x ${body}`]);
    expect(lines).toEqual([]);
  });

  it.each([["PUT", ["favorites", "phim-x"]], ["DELETE", ["favorites", "phim-x"]], ["DELETE", ["history"]]] as [string, string[]][])(
    "%s %j: gives up within 8 s, with one 502 and one log line", async (method, segments) => {
      const codes = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "EHOSTUNREACH", "UND_ERR_SOCKET"];
      fetchMock.mockImplementation(async () => { throw failure(codes[fetchMock.mock.calls.length % codes.length]); });
      const started = performance.now();
      const answer = handleMe(req(method, `/api/me/${segments.join("/")}`, headers), segments);
      await vi.runAllTimersAsync();
      expect((await answer).status).toBe(502);
      const waited = performance.now() - started;
      expect(waited).toBeGreaterThan(7_000);
      expect(waited).toBeLessThanOrEqual(8_000);
      expect(fetchMock.mock.calls.length).toBeGreaterThan(10);
      expect(lines).toHaveLength(1);
      // One deadline for all the tries, so the answer never takes longer than a call without them.
      expect(new Set(fetchMock.mock.calls.map(([, init]) => init.signal)).size).toBe(1);
    });

  it("never sends again what is not safe to repeat, or what may have been answered", async () => {
    const once = async (call: () => Promise<Response>, status: number) => {
      fetchMock.mockClear();
      expect((await call()).status).toBe(status);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    };
    fetchMock.mockImplementation(async () => { throw failure("ECONNREFUSED"); });
    await once(() => handleMe(req("POST", "/api/me/import", headers, "{}"), ["import"]), 502);
    await once(() => handleMe(req("GET", "/api/me/favorites", headers), ["favorites"]), 502);
    await once(() => handleAuthCredentials(req("POST", "/api/auth/login", headers, "{}"), "login"), 502);
    await once(() => handleLogout(req("POST", "/api/auth/logout", headers)), 204);
    for (const error of [new DOMException("The operation was aborted due to timeout", "TimeoutError"), failure("UND_ERR_HEADERS_TIMEOUT"), new TypeError("bad url")]) {
      fetchMock.mockImplementation(async () => { throw error; });
      await once(() => put(), 502);
    }
    for (const status of [404, 500, 503]) {
      fetchMock.mockImplementation(async () => json(status, { error: "x" }));
      await once(() => put(), status);
    }
  });
});

describe("failed API calls leave a log line", () => {
  const ID = "00000000-0000-4000-8000-000000000001";
  const SECRETS = [TOKEN, ID, "a@b.c", "hunter2", "phim-rieng-tu", "tim-kiem", "203.0.113.9"];
  const headers = { ...sameOrigin, cookie: `bf_session=${TOKEN}`, "x-forwarded-for": "173.245.48.5", "cf-connecting-ip": "203.0.113.9" };
  const login = () => handleAuthCredentials(req("POST", "/api/auth/login", headers, '{"email":"a@b.c","password":"hunter2"}'), "login");
  // A refused PUT or DELETE is tried again for seconds: run those pauses at once.
  const me = async (method: string, segments: string[], query = "") => {
    const answer = handleMe(req(method, `/api/me/${segments.join("/")}${query}`, headers), segments);
    await vi.runAllTimersAsync();
    return answer;
  };
  // What Node's fetch throws; the message quotes the URL to prove that it is not logged.
  const refused = () => Object.assign(new TypeError(`fetch failed: http://api:3200/api/me/favorites/phim-rieng-tu ${TOKEN}`), { cause: { code: "ECONNREFUSED" } });
  let clock = Date.parse("2030-01-01T00:00:00Z");
  let lines: string[];

  beforeEach(() => {
    // The throttle is module state: start each test an hour after the last one.
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout"], now: clock += 3_600_000 });
    lines = [];
    vi.spyOn(console, "error").mockImplementation((...args) => { lines.push(args.map(String).join(" ")); });
  });
  afterEach(() => { vi.useRealTimers(); });

  it("names the method, the route shape and the error code, and nothing private", async () => {
    fetchMock.mockImplementation(async () => { throw refused(); });
    expect((await login()).status).toBe(502);
    expect((await handleLogout(req("POST", "/api/auth/logout", headers))).status).toBe(204);
    for (const [method, segments, query] of [
      ["GET", []], ["PUT", ["favorites", "phim-rieng-tu"]], ["DELETE", ["history", "phim-rieng-tu"]], ["DELETE", ["history"]],
      ["GET", ["admin", "users"], "?q=tim-kiem"], ["DELETE", ["admin", "users", ID]], ["DELETE", ["admin", "users", ID, "sessions"]]
    ] as [string, string[], string?][]) expect((await me(method, segments, query)).status).toBe(502);
    expect(lines).toEqual([
      "POST route=/api/auth/login", "POST route=/api/auth/logout", "GET route=/api/me", "PUT route=/api/me/favorites/:slug",
      "DELETE route=/api/me/history/:slug", "DELETE route=/api/me/history", "GET route=/api/me/admin/users",
      "DELETE route=/api/me/admin/users/:id", "DELETE route=/api/me/admin/users/:id/sessions"
    ].map((shape) => `[account] api call failed method=${shape} code=ECONNREFUSED`));
    for (const secret of SECRETS) expect(lines.join("\n")).not.toContain(secret);
  });

  it("names a timeout and survives a thrown value that is not an error", async () => {
    fetchMock.mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    fetchMock.mockRejectedValueOnce(undefined);
    expect((await me("GET", ["favorites"])).status).toBe(502);
    expect((await me("GET", ["favorites"])).status).toBe(502);
    expect(lines.map((line) => line.split("code=")[1])).toEqual(["TimeoutError", "unknown"]);
  });

  it("logs an answer it cannot use: no session after login, or a body that is not JSON", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { user: { email: "a@b.c" } }));
    expect((await login()).status).toBe(502);
    fetchMock.mockResolvedValueOnce(new Response("<html>a@b.c</html>", { status: 200 }));
    expect((await login()).status).toBe(502);
    fetchMock.mockResolvedValueOnce(new Response("<html>phim-rieng-tu</html>", { status: 500 }));
    const res = await me("PUT", ["favorites", "phim-rieng-tu"]);
    expect([res.status, await res.json()]).toEqual([500, { error: "upstream_error" }]);
    expect(lines).toEqual([
      "[account] api call failed method=POST route=/api/auth/login code=NO_SESSION",
      "[account] api call failed method=POST route=/api/auth/login code=SyntaxError",
      "[account] api call failed method=PUT route=/api/me/favorites/:slug code=NOT_JSON_500"
    ]);
  });

  it("stays silent on answers the API meant to give", async () => {
    fetchMock.mockResolvedValueOnce(json(401, { error: "invalid_credentials" }));
    await login();
    fetchMock.mockResolvedValueOnce(json(429, { error: "rate_limited" }));
    await me("GET", ["favorites"]);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await me("PUT", ["favorites", "phim-rieng-tu"]);
    expect(lines).toEqual([]);
  });

  it("prints one line a minute per route and code, then says how many it skipped", async () => {
    fetchMock.mockImplementation(async () => { throw refused(); });
    const calls = Array.from({ length: 50 }, (_, i) => handleMe(req("PUT", `/api/me/favorites/phim-${i}`, headers), ["favorites", `phim-${i}`]));
    await vi.runAllTimersAsync();
    await Promise.all(calls);
    expect(lines).toHaveLength(1);
    await me("DELETE", ["favorites", "phim-1"]);
    expect(lines).toHaveLength(2);
    vi.setSystemTime(clock + 60_000);
    await me("PUT", ["favorites", "phim-1"]);
    expect(lines[2]).toBe("[account] api call failed method=PUT route=/api/me/favorites/:slug code=ECONNREFUSED skipped=49");
    vi.setSystemTime(clock + 120_000);
    await me("PUT", ["favorites", "phim-1"]);
    expect(lines[3]).not.toContain("skipped");
  });

  it("has no catch that drops the error", () => {
    expect(readFileSync(new URL("./account-proxy.ts", import.meta.url), "utf8")).not.toMatch(/catch\s*\{/);
  });
});

describe("path allow-list", () => {
  it("accepts only contract shapes", () => {
    expect(resolveMePath([])).toEqual({ path: "/api/me", route: "/api/me", methods: ["GET"] });
    expect(resolveMePath(["import"])?.methods).toEqual(["POST"]);
    expect(resolveMePath(["history", "abc"])?.methods).toEqual(["PUT", "DELETE"]);
    expect(resolveMePath(["history"])?.methods).toEqual(["GET", "DELETE"]);
    expect(resolveMePath(["progress"])).toBeNull();
    const id = "00000000-0000-4000-8000-000000000001";
    expect(resolveMePath(["admin", "users"])).toEqual({ path: "/api/me/admin/users", route: "/api/me/admin/users", methods: ["GET"] });
    expect(resolveMePath(["admin", "users", id])?.methods).toEqual(["DELETE"]);
    expect(resolveMePath(["admin", "users", id, "sessions"])?.methods).toEqual(["DELETE"]);
    for (const bad of [["admin"], ["admin", "users", "x"], ["admin", "users", id, "other"], ["admin", "other"], ["admin", "users", id, "sessions", "z"]]) {
      expect(resolveMePath(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(resolveMePath(["continue-watching"])).toBeNull();
    for (const bad of [
      ["internal", "revalidate"], ["admin"], ["favorites", "a", "b"], ["history", ".."], ["favorites", ""],
      ["import", "x"], ["constructor"], ["__proto__"], ["favorites", "a/b"], ["favorites", "a\nb"]
    ]) expect(resolveMePath(bad), JSON.stringify(bad)).toBeNull();
  });

  it("answers 404 for unknown paths and 405 for wrong methods without calling the API", async () => {
    const cookie = { ...sameOrigin, cookie: `bf_session=${TOKEN}` };
    expect((await handleMe(req("GET", "/x", cookie), ["internal", "revalidate"])).status).toBe(404);
    const res = await handleMe(req("DELETE", "/x", cookie), ["favorites"]);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("client ip", () => {
  it("trusts CF-Connecting-IP only when the Caddy-written peer is Cloudflare", () => {
    expect(clientIp(req("GET", "/", { "x-forwarded-for": "173.245.48.5", "cf-connecting-ip": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(req("GET", "/", { "x-forwarded-for": "2606:4700::1", "cf-connecting-ip": "2001:db8::5" }))).toBe("2001:db8::5");
    expect(clientIp(req("GET", "/", { "x-forwarded-for": "198.51.100.7", "cf-connecting-ip": "203.0.113.9" }))).toBe("198.51.100.7");
    expect(clientIp(req("GET", "/", { "x-forwarded-for": "1.2.3.4, 198.51.100.7" }))).toBe("198.51.100.7");
    expect(clientIp(req("GET", "/", { "cf-connecting-ip": "203.0.113.9" }))).toBe("");
    expect(isCloudflareAddress("8.8.8.8")).toBe(false);
  });
});
