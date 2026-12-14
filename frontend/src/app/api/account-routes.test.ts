// The account routes are thin wrappers: every method must reach the same-origin
// proxy in lib/account-proxy.ts (which owns cookies, Origin and client IP), with
// the catch-all path segments passed through unchanged.
import { beforeEach, describe, expect, test, vi } from "vitest";

const proxy = vi.hoisted(() => ({
  handleAuthCredentials: vi.fn(async () => new Response("creds")),
  handleLogout: vi.fn(async () => new Response("logout")),
  handleMe: vi.fn(async () => new Response("me")),
}));
vi.mock("@/lib/account-proxy", () => proxy);

import * as login from "./auth/login/route";
import * as logout from "./auth/logout/route";
import * as register from "./auth/register/route";
import * as me from "./me/route";
import * as mePath from "./me/[...path]/route";
import * as healthz from "../healthz/route";

const req = (method: string, path: string) => new Request(`http://localhost${path}`, { method });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("/api/auth/*", () => {
  test("login and register forward the request with their action", async () => {
    const a = req("POST", "/api/auth/login");
    const b = req("POST", "/api/auth/register");
    expect(await (await login.POST(a)).text()).toBe("creds");
    await register.POST(b);
    expect(proxy.handleAuthCredentials.mock.calls).toEqual([[a, "login"], [b, "register"]]);
  });

  test("logout forwards to the logout handler", async () => {
    const r = req("POST", "/api/auth/logout");
    await logout.POST(r);
    expect(proxy.handleLogout).toHaveBeenCalledWith(r);
  });

  test("auth routes accept POST only", () => {
    for (const mod of [login, logout, register]) {
      expect(Object.keys(mod).sort()).toEqual(["POST"]);
    }
  });
});

describe("/api/me/*", () => {
  test("/api/me forwards an empty path", async () => {
    const r = req("GET", "/api/me");
    await me.GET(r);
    expect(proxy.handleMe).toHaveBeenCalledWith(r, []);
    expect(Object.keys(me)).toEqual(["GET"]);
  });

  test.each(["GET", "PUT", "POST", "DELETE"] as const)("%s on the catch-all forwards the awaited segments", async (method) => {
    const r = req(method, "/api/me/favorites/a%2Fb");
    const response = await mePath[method](r, { params: Promise.resolve({ path: ["favorites", "a/b"] }) });
    expect(await response.text()).toBe("me");
    expect(proxy.handleMe).toHaveBeenCalledWith(r, ["favorites", "a/b"]);
  });

  test("the catch-all exposes exactly GET, PUT, POST and DELETE", () => {
    expect(Object.keys(mePath).sort()).toEqual(["DELETE", "GET", "POST", "PUT"]);
  });
});

describe("/healthz", () => {
  test("answers 200 ok and is never cached", async () => {
    const res = healthz.GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ status: "ok", service: "blueflare-frontend" });
  });
});
