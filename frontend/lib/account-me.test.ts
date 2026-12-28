import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fetchMe, loginState, resetMeForTests } from "@/lib/account-me";

const replies: Response[] = [];
let fetchMock: ReturnType<typeof vi.fn>;

function stub(make: () => Response | Promise<Response>) {
  fetchMock = vi.fn(async () => {
    const res = await make();
    replies.push(res);
    return res;
  });
  vi.stubGlobal("fetch", fetchMock);
}

beforeEach(() => {
  resetMeForTests();
  replies.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchMe", () => {
  test("callers on one page load share a single request", async () => {
    stub(() => new Response(JSON.stringify({ user: { id: 1 }, admin: true }), { status: 200 }));
    const [a, b] = await Promise.all([fetchMe(), fetchMe()]);
    const c = await fetchMe();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ ok: true, status: 200, body: { user: { id: 1 }, admin: true } });
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  test("fresh asks again", async () => {
    stub(() => new Response("{}", { status: 200 }));
    await fetchMe();
    await fetchMe({ fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("a 401 body is read to the end, so the request finishes", async () => {
    stub(() => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
    expect(await fetchMe()).toEqual({ ok: false, status: 401, body: null });
    expect(replies[0].bodyUsed).toBe(true);
  });

  test.each([["a network failure", 0], ["a 502", 502]])("%s is reported, not thrown, and not cached", async (_name, status) => {
    let fail = true;
    stub(() => {
      if (!fail) return new Response("{}", { status: 200 });
      if (!status) throw new TypeError("offline");
      return new Response("{}", { status });
    });
    expect(await fetchMe()).toEqual({ ok: false, status, body: null });
    fail = false;
    expect((await fetchMe()).ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("retry asks again after 1 s and 3 s, shared by every caller, and stops at the first real answer", async () => {
    vi.useFakeTimers();
    const statuses = [502, 502, 200];
    stub(() => new Response(JSON.stringify({ user: { id: 1 } }), { status: statuses.shift() }));
    const nav = fetchMe({ retry: true });
    const store = fetchMe({ retry: true });
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await nav).body).toEqual({ user: { id: 1 } });
    expect(await store).toBe(await nav);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  test("a guest is never asked twice", async () => {
    stub(() => new Response("{}", { status: 401 }));
    expect((await fetchMe({ retry: true })).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

test.each([
  ["user", { ok: true, status: 200, body: { user: { id: 1 } } }],
  ["guest", { ok: true, status: 200, body: { user: null } }],
  ["guest", { ok: false, status: 401, body: null }],
  ["unknown", { ok: true, status: 200, body: null }],
  ["unknown", { ok: false, status: 502, body: null }],
  ["unknown", { ok: false, status: 429, body: null }],
  ["unknown", { ok: false, status: 0, body: null }],
] as const)("loginState: %s for %j", (expected, me) => {
  expect(loginState(me)).toBe(expected);
});
