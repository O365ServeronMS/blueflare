// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { MovieCard } from "@/lib/types";

type Store = typeof import("@/lib/movie-store");
type Call = { method: string; url: string; body?: unknown; credentials?: RequestCredentials };
type Handler = (call: Call) => Response | Promise<Response>;

const card = (slug: string): MovieCard => ({ slug, name: `Phim ${slug}`, poster: `https://img.test/i/d/${slug}.webp`, thumb: `https://img.test/i/m/${slug}.webp` });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let calls: Call[] = [];

/** Routes `${METHOD} ${path}` to a handler; anything unrouted is a test failure. */
function mockFetch(routes: Record<string, Handler>) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method || "GET").toUpperCase();
    const call: Call = { method, url, credentials: init.credentials, body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const path = url.replace(/^https:\/\/img\.bluesia\.net/, "").split("?")[0];
    const handler = routes[`${method} ${path}`] ?? routes[`${method} ${path.replace(/\/[^/]+$/, "/*")}`];
    if (!handler) throw new Error(`unrouted ${method} ${url}`);
    return handler(call);
  }));
}

async function loadStore(): Promise<Store> {
  vi.resetModules();
  return import("@/lib/movie-store");
}

const guest = { "GET /api/me": () => json(401, { error: "unauthorized" }) };

function stored(key: string) {
  return JSON.parse(localStorage.getItem(key) || "null");
}

beforeEach(() => {
  localStorage.clear();
  vi.useRealTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("guest favorites and history (localStorage)", () => {
  test("toggleFavorite adds newest first under blueflare:favorites, a second toggle removes it", async () => {
    mockFetch(guest);
    const store = await loadStore();
    await store.toggleFavorite(card("a"));
    await store.toggleFavorite(card("b"));
    expect(stored("blueflare:favorites").map((m: MovieCard) => m.slug)).toEqual(["b", "a"]);
    expect(typeof stored("blueflare:favorites")[0].savedAt).toBe("number");

    await store.toggleFavorite(card("a"));
    expect(stored("blueflare:favorites").map((m: MovieCard) => m.slug)).toEqual(["b"]);
    expect(Object.keys(localStorage)).toEqual(["blueflare:favorites"]);
  });

  test("the first load shares GlobalNav's /api/me request; a focus refresh asks again", async () => {
    mockFetch(guest);
    const store = await loadStore();
    const { fetchMe } = await import("@/lib/account-me");
    const nav = fetchMe(); // GlobalNav's check on the same page
    const unsubscribe = store.subscribeMovieStore(() => {});
    await nav;
    await vi.waitFor(() => expect(store.parseSnapshot(store.getSnapshot("favorites")).mode).toBe("guest"));
    expect(calls.filter((c) => c.url === "/api/me")).toHaveLength(1);
    await store.refreshAccountStore();
    expect(calls.filter((c) => c.url === "/api/me")).toHaveLength(2);
    unsubscribe();
  });

  test("snapshot reports guest mode and the stored items", async () => {
    mockFetch(guest);
    const store = await loadStore();
    await store.toggleFavorite(card("a"));
    const { mode, items } = store.parseSnapshot(store.getSnapshot("favorites"));
    expect(mode).toBe("guest");
    expect(items.map((m) => m.slug)).toEqual(["a"]);
    expect(store.parseSnapshot(store.SERVER_SNAPSHOT)).toEqual({ mode: "loading", items: [] });
  });

  test("recordHistory dedupes, moves the movie to the head and keeps its episode on a plain visit", async () => {
    mockFetch(guest);
    const store = await loadStore();
    const ep = { server: "Vietsub #1", key: "tap-3", name: "Tập 3" };
    await store.recordHistory(card("a"), ep);
    await store.recordHistory(card("b"));
    await store.recordHistory(card("a"));
    const history = stored("blueflare:history");
    expect(history.map((m: MovieCard) => m.slug)).toEqual(["a", "b"]);
    expect(history[0].ep).toEqual(ep);
  });

  test("guest lists are capped at 100, dropping the oldest", async () => {
    mockFetch(guest);
    const store = await loadStore();
    const many = Array.from({ length: 120 }, (_, i) => ({ ...card(`m${i}`), savedAt: i }));
    store.writeGuestList("history", many);
    const history = stored("blueflare:history");
    expect(history).toHaveLength(100);
    expect(history[0].slug).toBe("m0");
    expect(history[99].slug).toBe("m99");
  });

  test("a write notifies subscribers through the update event", async () => {
    mockFetch(guest);
    const store = await loadStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribeMovieStore(listener);
    store.writeGuestList("favorites", [{ ...card("a"), savedAt: 1 }]);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    listener.mockClear();
    store.writeGuestList("favorites", []);
    expect(listener).not.toHaveBeenCalled();
  });

  test("corrupted JSON reads as an empty list and the next write repairs it", async () => {
    mockFetch(guest);
    localStorage.setItem("blueflare:favorites", "{not json");
    const store = await loadStore();
    expect(store.readGuestList("favorites")).toEqual([]);
    await store.toggleFavorite(card("a"));
    expect(stored("blueflare:favorites").map((m: MovieCard) => m.slug)).toEqual(["a"]);
  });

  test("a full storage quota neither rejects nor changes the stored list", async () => {
    // Callers fire these as `void toggleFavorite(...)`: a rejection would be an unhandled
    // promise rejection in the browser, so a guest write that cannot be stored must resolve.
    mockFetch(guest);
    localStorage.setItem("blueflare:favorites", JSON.stringify([{ ...card("old"), savedAt: 1 }]));
    const store = await loadStore();
    await store.refreshAccountStore();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    const updated = vi.fn();
    window.addEventListener("blueflare:local-movies-updated", updated);
    await expect(store.toggleFavorite(card("a"))).resolves.toBeUndefined();
    await expect(store.recordHistory(card("a"), undefined)).resolves.toBeUndefined();
    await expect(store.clearHistory()).resolves.toBeUndefined();
    window.removeEventListener("blueflare:local-movies-updated", updated);
    expect(updated).not.toHaveBeenCalled();
    expect(store.readGuestList("favorites").map((m) => m.slug)).toEqual(["old"]);
  });

  test("clearHistory and replaceList write the guest keys", async () => {
    mockFetch(guest);
    const store = await loadStore();
    await store.recordHistory(card("a"));
    await store.clearHistory();
    expect(stored("blueflare:history")).toEqual([]);
    await store.replaceList("favorites", [{ ...card("z"), savedAt: 5 }]);
    expect(stored("blueflare:favorites").map((m: MovieCard) => m.slug)).toEqual(["z"]);
  });

  test("a network failure on /api/me falls back to guest mode", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    const store = await loadStore();
    await store.refreshAccountStore();
    expect(store.parseSnapshot(store.getSnapshot("favorites")).mode).toBe("guest");
  });
});

describe("signed-in user (server lists)", () => {
  const me = (imported = true) => ({ "GET /api/me": () => json(200, { user: { id: 1 }, imported }) });

  test("imports guest lists once, then clears the guest keys", async () => {
    localStorage.setItem("blueflare:favorites", JSON.stringify([{ ...card("f"), savedAt: 2 }]));
    localStorage.setItem("blueflare:history", JSON.stringify([{ ...card("h"), savedAt: 3, ep: { server: "S", key: "k", name: "Tập 1" } }]));
    mockFetch({
      ...me(false),
      "POST /api/me/import": () => json(200, { ok: true }),
      "GET /api/me/favorites": () => json(200, { items: [{ slug: "f", savedAt: 2 }] }),
      "GET /api/me/history": () => json(200, { items: [{ slug: "h", watchedAt: 3, serverName: "S", episodeKey: "k", episodeName: "Tập 1" }] }),
    });
    const store = await loadStore();
    await store.refreshAccountStore();

    const imports = calls.filter((c) => c.url === "/api/me/import");
    expect(imports).toHaveLength(1);
    expect(imports[0].body).toEqual({
      favorites: [{ slug: "f", savedAt: 2 }],
      history: [{ slug: "h", savedAt: 3, ep: { serverName: "S", episodeKey: "k", episodeName: "Tập 1" } }],
    });
    expect(localStorage.getItem("blueflare:favorites")).toBeNull();
    expect(localStorage.getItem("blueflare:history")).toBeNull();
    expect(localStorage.getItem("blueflare:import-lock")).toBeNull();

    // Cards were cached before the import, so the server slugs resolve to full cards.
    const { mode, items } = store.parseSnapshot(store.getSnapshot("history"));
    expect(mode).toBe("user");
    expect(items).toEqual([{ ...card("h"), savedAt: 3, ep: { server: "S", key: "k", name: "Tập 1" } }]);
  });

  test("non-OK replies are read to the end, so no request stays open", async () => {
    const replies: Response[] = [];
    const keep = (res: Response) => (replies.push(res), res);
    mockFetch({ "GET /api/me": () => keep(json(401, { error: "unauthorized" })) });
    let store = await loadStore();
    await store.refreshAccountStore();
    localStorage.setItem("blueflare:favorites", JSON.stringify([{ ...card("f"), savedAt: 2 }]));
    mockFetch({
      ...me(false),
      "POST /api/me/import": () => keep(json(500, {})),
      "GET /api/me/favorites": () => keep(json(503, {})),
      "GET /api/me/history": () => json(200, { items: [] }),
    });
    store = await loadStore();
    await store.refreshAccountStore();
    expect(replies).toHaveLength(3);
    expect(replies.map((res) => res.bodyUsed)).toEqual([true, true, true]);
  });

  test("a failed import keeps the guest data for the next refresh", async () => {
    localStorage.setItem("blueflare:favorites", JSON.stringify([{ ...card("f"), savedAt: 2 }]));
    mockFetch({
      ...me(false),
      "POST /api/me/import": () => json(500, {}),
      "GET /api/me/favorites": () => json(200, { items: [] }),
      "GET /api/me/history": () => json(200, { items: [] }),
    });
    const store = await loadStore();
    await store.refreshAccountStore();
    expect(stored("blueflare:favorites").map((m: MovieCard) => m.slug)).toEqual(["f"]);
  });

  test("server lists never land in the guest keys (logout cannot leak them)", async () => {
    mockFetch({
      ...me(),
      "GET /api/me/favorites": () => json(200, { items: [{ slug: "srv", savedAt: 9 }] }),
      "GET /api/me/history": () => json(200, { items: [] }),
      "GET /api/cards": () => json(200, { items: [{ slug: "srv", name: "Server", thumb_url: "https://img.test/i/m/s.webp", poster_url: "https://img.test/i/d/s.webp" }] }),
    });
    const store = await loadStore();
    await store.refreshAccountStore();
    await vi.waitFor(() => expect(store.parseSnapshot(store.getSnapshot("favorites")).items).toHaveLength(1));
    expect(localStorage.getItem("blueflare:favorites")).toBeNull();
    expect(localStorage.getItem("blueflare:history")).toBeNull();
  });

  test("missing cards are fetched anonymously from the public /api/cards endpoint", async () => {
    mockFetch({
      ...me(),
      "GET /api/me/favorites": () => json(200, { items: [{ slug: "x y", savedAt: 9 }] }),
      "GET /api/me/history": () => json(200, { items: [] }),
      "GET /api/cards": () => json(200, { items: [{ slug: "x y", name: "XY", thumb_url: "https://img.test/i/m/x.webp", poster_url: "https://img.test/i/d/x.webp" }] }),
    });
    const store = await loadStore();
    await store.refreshAccountStore();
    await vi.waitFor(() => expect(store.parseSnapshot(store.getSnapshot("favorites")).items.map((m) => m.slug)).toEqual(["x y"]));
    const cardCall = calls.find((c) => c.url.includes("/api/cards"))!;
    expect(cardCall.url).toBe("https://img.bluesia.net/api/cards?slugs=x%20y");
    expect(cardCall.credentials).toBe("omit");
    // Account calls stay same-origin with cookies.
    expect(calls.filter((c) => c.url.startsWith("/api/me")).every((c) => c.credentials === "include")).toBe(true);
  });

  test("toggleFavorite is optimistic: PUT on add, DELETE on remove, rollback on failure", async () => {
    let putStatus = 200;
    mockFetch({
      ...me(),
      "GET /api/me/favorites": () => json(200, { items: [] }),
      "GET /api/me/history": () => json(200, { items: [] }),
      "PUT /api/me/favorites/*": () => json(putStatus, {}),
      "DELETE /api/me/favorites/*": () => json(200, {}),
    });
    const store = await loadStore();
    await store.refreshAccountStore();
    const slugs = () => store.parseSnapshot(store.getSnapshot("favorites")).items.map((m) => m.slug);

    await store.toggleFavorite(card("a/b"));
    expect(slugs()).toEqual(["a/b"]);
    expect(calls.at(-1)).toMatchObject({ method: "PUT", url: "/api/me/favorites/a%2Fb" });

    await store.toggleFavorite(card("a/b"));
    expect(slugs()).toEqual([]);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: "/api/me/favorites/a%2Fb" });

    putStatus = 500;
    await store.toggleFavorite(card("c"));
    expect(slugs()).toEqual([]);
    expect(localStorage.getItem("blueflare:favorites")).toBeNull();
  });

  test("recordHistory sends the episode only on an explicit Play", async () => {
    mockFetch({
      ...me(),
      "GET /api/me/favorites": () => json(200, { items: [] }),
      "GET /api/me/history": () => json(200, { items: [] }),
      "PUT /api/me/history/*": () => json(200, {}),
    });
    const store = await loadStore();
    await store.refreshAccountStore();
    await store.recordHistory(card("a"), { server: "", key: "tap-2", name: "Tập 2" });
    expect(calls.at(-1)!.body).toEqual({ episodeKey: "tap-2", episodeName: "Tập 2" });
    await store.recordHistory(card("a"));
    expect(calls.at(-1)!.body).toBeUndefined();
    const items = store.parseSnapshot(store.getSnapshot("history")).items;
    expect(items[0].ep).toEqual({ server: "", key: "tap-2", name: "Tập 2" });
  });

  test("clearHistory sends one DELETE; replaceList deletes only the removed slugs", async () => {
    mockFetch({
      ...me(),
      "GET /api/me/favorites": () => json(200, { items: [{ slug: "a", savedAt: 3 }, { slug: "b", savedAt: 2 }, { slug: "c", savedAt: 1 }] }),
      "GET /api/me/history": () => json(200, { items: [{ slug: "h", savedAt: 1 }] }),
      "DELETE /api/me/history": () => json(200, {}),
      "DELETE /api/me/favorites/*": () => json(200, {}),
      "GET /api/cards": () => json(503, {}),
    });
    const store = await loadStore();
    await store.refreshAccountStore();
    await store.clearHistory();
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual(["/api/me/history"]);

    await store.replaceList("favorites", [{ ...card("b"), savedAt: 2 }]);
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([
      "/api/me/history",
      "/api/me/favorites/a",
      "/api/me/favorites/c",
    ]);
  });
});
