import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fetchMe, resetMeForTests } from "@/lib/account-me";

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

  test("a network failure is not cached", async () => {
    let fail = true;
    stub(() => {
      if (fail) throw new TypeError("offline");
      return new Response("{}", { status: 200 });
    });
    await expect(fetchMe()).rejects.toThrow("offline");
    fail = false;
    expect((await fetchMe()).ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
