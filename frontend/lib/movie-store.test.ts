// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { MovieCard } from "@/lib/types";

type Store = typeof import("@/lib/movie-store");
type Call = { method: string; url: string; body?: unknown; credentials?: RequestCredentials; signal?: AbortSignal | null };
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
    const call: Call = { method, url, credentials: init.credentials, signal: init.signal, body: init.body ? JSON.parse(String(init.body)) : undefined };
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

  test("clearHistory and removeFromList write the guest keys", async () => {
    mockFetch(guest);
    const store = await loadStore();
    await store.recordHistory(card("a"));
    await store.clearHistory();
    expect(stored("blueflare:history")).toEqual([]);
    await store.toggleFavorite(card("y"));
    await store.toggleFavorite(card("z"));
    await store.removeFromList("favorites", "y");
    expect(stored("blueflare:favorites").map((m: MovieCard) => m.slug)).toEqual(["z"]);
  });

  test("a network failure on /api/me falls back to guest mode after two more tries", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => { throw new TypeError("offline"); });
    vi.stubGlobal("fetch", fetchMock);
    const store = await loadStore();
    const done = store.refreshAccountStore();
    await vi.advanceTimersByTimeAsync(4_000);
    await done;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(store.parseSnapshot(store.getSnapshot("favorites")).mode).toBe("guest");
  });
});

describe("the API fails while someone may be signed in", () => {
  /** /api/me answers `status()`; the account's first import is long done. */
  function account(status: () => number) {
    const accountFavorites: string[] = [];
    mockFetch({
      "GET /api/me": () => (status() === 200 ? json(200, { user: { id: 1 }, imported: true }) : json(status(), {})),
      "GET /api/me/favorites": () => json(200, { items: accountFavorites.map((slug) => ({ slug, savedAt: 1 })) }),
      "GET /api/me/history": () => json(200, { items: [] }),
      "PUT /api/me/favorites/*": () => json(200, {}),
      "POST /api/me/import": (call) => {
        accountFavorites.push(...(call.body as { favorites: { slug: string }[] }).favorites.map((item) => item.slug));
        return json(200, { ok: true });
      },
      "GET /api/cards": () => json(503, {}),
    });
  }
  const imports = () => calls.filter((call) => call.url === "/api/me/import");
  const modeOf = (store: Store) => store.parseSnapshot(store.getSnapshot("favorites")).mode;

  test("a 502 keeps a signed-in user signed in: the next favorite goes to the account", async () => {
    let status = 200;
    account(() => status);
    const store = await loadStore();
    await store.refreshAccountStore();
    status = 502;
    await store.refreshAccountStore();
    expect(modeOf(store)).toBe("user");
    await store.toggleFavorite(card("a"));
    expect(calls.at(-1)).toMatchObject({ method: "PUT", url: "/api/me/favorites/a" });
    expect(localStorage.getItem("blueflare:favorites")).toBeNull();
    status = 401;
    await store.refreshAccountStore();
    expect(modeOf(store)).toBe("guest");
  });

  test("signed in, but the lists cannot be loaded: still the account, not a guest", async () => {
    mockFetch({
      "GET /api/me": () => json(200, { user: { id: 1 }, imported: true }),
      "GET /api/me/favorites": () => { throw new TypeError("offline"); },
      "GET /api/me/history": () => json(503, {}),
      "PUT /api/me/favorites/*": () => json(200, {}),
    });
    const store = await loadStore();
    await store.toggleFavorite(card("a"));
    expect(modeOf(store)).toBe("user");
    expect(calls.at(-1)).toMatchObject({ method: "PUT", url: "/api/me/favorites/a" });
  });

  test("what was saved during the failure reaches the account later; older guest entries stay in the browser", async () => {
    vi.useFakeTimers();
    localStorage.setItem("blueflare:favorites", JSON.stringify([{ ...card("someone-else"), savedAt: 1 }]));
    let status = 502;
    account(() => status);
    let store = await loadStore();
    const loading = store.refreshAccountStore();
    await vi.advanceTimersByTimeAsync(4_000);
    await loading;
    expect(modeOf(store)).toBe("guest");
    vi.useRealTimers();
    const saving = store.toggleFavorite(card("a")); // start() asks once more; the state is already known
    await saving;
    expect(stored("blueflare:favorites").map((m: MovieCard) => m.slug)).toEqual(["a", "someone-else"]);

    // The session had expired as well: a guest in between, then a login on a new page.
    status = 401;
    await store.refreshAccountStore();
    await store.toggleFavorite(card("as-guest"));
    status = 200;
    store = await loadStore();
    await store.refreshAccountStore();
    expect(imports().map((call) => (call.body as { favorites: { slug: string }[] }).favorites.map((item) => item.slug))).toEqual([["a"]]);
    expect(store.parseSnapshot(store.getSnapshot("favorites")).items.map((m) => m.slug)).toEqual(["a"]);
    expect(stored("blueflare:favorites").map((m: MovieCard) => m.slug)).toEqual(["as-guest", "someone-else"]);
    expect(localStorage.getItem("blueflare:unsynced")).toBeNull();
    await store.refreshAccountStore();
    expect(imports()).toHaveLength(1);
  });

  test("history saved during the failure is imported with its episode; a full storage changes and throws nothing", async () => {
    vi.useFakeTimers();
    let status = 502;
    account(() => status);
    let store = await loadStore();
    const loading = store.refreshAccountStore();
    await vi.advanceTimersByTimeAsync(4_000);
    await loading;
    vi.useRealTimers();
    const ep = { server: "S", key: "tap-2", name: "Tập 2" };
    await store.recordHistory(card("h"), ep);
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    await expect(store.toggleFavorite(card("lost"))).resolves.toBeUndefined();
    full.mockRestore();
    expect(stored("blueflare:unsynced")).toEqual({ history: ["h"] });

    status = 200;
    store = await loadStore();
    await store.refreshAccountStore();
    expect(imports()).toHaveLength(1);
    expect(imports()[0].body).toMatchObject({ favorites: [], history: [{ slug: "h", ep: { serverName: "S", episodeKey: "tap-2", episodeName: "Tập 2" } }] });
    expect(localStorage.getItem("blueflare:history")).toBeNull();
  });

  test("what is saved while the import request runs is kept and sent with the next one", async () => {
    vi.useFakeTimers();
    let status = 502;
    account(() => status);
    const store = await loadStore();
    const loading = store.refreshAccountStore();
    await vi.advanceTimersByTimeAsync(4_000);
    await loading;
    vi.useRealTimers();
    await store.recordHistory(card("a"), { server: "S", key: "tap-1", name: "Tập 1" });

    let answer!: () => void;
    const inFlight = new Promise<void>((resolve) => { answer = resolve; });
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await send(input, init);
      if (String(input) === "/api/me/import" && imports().length === 1) await inFlight;
      return response;
    }));
    status = 200;
    const refreshing = store.refreshAccountStore();
    await vi.waitFor(() => expect(imports()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 5)); // a later savedAt
    await store.toggleFavorite(card("z"));
    await store.recordHistory(card("a"), { server: "S", key: "tap-2", name: "Tập 2" });
    answer();
    await refreshing;
    expect(stored("blueflare:favorites").map((m: MovieCard) => m.slug)).toEqual(["z"]);
    expect(stored("blueflare:unsynced")).toEqual({ favorites: ["z"], history: ["a"] });

    await store.refreshAccountStore();
    expect(imports()).toHaveLength(2);
    expect(imports()[1].body).toMatchObject({ favorites: [{ slug: "z" }], history: [{ slug: "a", ep: { episodeKey: "tap-2" } }] });
    for (const key of ["favorites", "history", "unsynced"]) expect(localStorage.getItem(`blueflare:${key}`)).toBeNull();
  });

  test("a guest list of a plain guest is still never imported into an account that has imported before", async () => {
    let status = 401;
    account(() => status);
    let store = await loadStore();
    await store.toggleFavorite(card("someone-else"));
    status = 200;
    store = await loadStore();
    await store.refreshAccountStore();
    expect(imports()).toHaveLength(0);
    expect(stored("blueflare:favorites").map((m: MovieCard) => m.slug)).toEqual(["someone-else"]);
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

  const wire = (slug: string) => ({ slug, name: slug, thumb_url: `https://img.test/i/m/${slug}.webp`, poster_url: `https://img.test/i/d/${slug}.webp` });
  const deletes = () => calls.filter((c) => c.method === "DELETE").map((c) => c.url);
  const shown = (store: Store) => store.parseSnapshot(store.getSnapshot("favorites")).items.map((m) => m.slug);

  /** An account with four favorites, two of them hidden titles: /api/cards has no card for those. */
  async function withHiddenFavorites() {
    mockFetch({
      ...me(),
      "GET /api/me/favorites": () => json(200, { items: ["a", "hidden-1", "b", "hidden-2"].map((slug, i) => ({ slug, savedAt: 9 - i })) }),
      "GET /api/me/history": () => json(200, { items: [{ slug: "h", savedAt: 1 }] }),
      "DELETE /api/me/history": () => json(200, {}),
      "DELETE /api/me/history/*": () => json(200, {}),
      "DELETE /api/me/favorites/*": () => json(200, {}),
      "GET /api/cards": () => json(200, { items: [wire("a"), wire("b"), wire("h")] }),
    });
    const store = await loadStore();
    await store.refreshAccountStore();
    await vi.waitFor(() => expect(shown(store)).toEqual(["a", "b"]));
    return store;
  }

  test("removing one movie sends exactly one DELETE; entries the page cannot show stay in the account", async () => {
    const store = await withHiddenFavorites();
    await store.removeFromList("favorites", "a");
    expect(deletes()).toEqual(["/api/me/favorites/a"]);
    expect(shown(store)).toEqual(["b"]);
    expect(store.isInList("favorites", "hidden-1")).toBe(true);

    await store.removeFromList("history", "h");
    expect(deletes().at(-1)).toBe("/api/me/history/h");
    await store.clearHistory();
    expect(deletes().at(-1)).toBe("/api/me/history");
    expect(deletes()).toHaveLength(3);
  });

  test("a favorite without a cached card counts as saved, so the button never offers to save it", async () => {
    const store = await withHiddenFavorites();
    expect(store.isInList("favorites", "hidden-1")).toBe(true);
    await store.toggleFavorite(card("hidden-1"));
    expect(deletes()).toEqual(["/api/me/favorites/hidden-1"]);
    expect(store.isInList("favorites", "hidden-1")).toBe(false);
  });

  test("a save clicked before the account list arrives stays a save", async () => {
    mockFetch({
      ...me(),
      "GET /api/me/favorites": () => json(200, { items: [{ slug: "a", savedAt: 1 }] }),
      "GET /api/me/history": () => json(200, { items: [] }),
      "GET /api/cards": () => json(503, {}),
    });
    const store = await loadStore();
    await store.toggleFavorite(card("a")); // the heart was still empty; the account already has it
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(store.isInList("favorites", "a")).toBe(true);
  });

  test("the writes of one list are sent one after another, whether the one before worked or not; the other list does not wait", async () => {
    const answers: ((response: Response | Promise<Response>) => void)[] = [];
    const held = () => new Promise<Response>((resolve) => answers.push(resolve));
    mockFetch({
      ...me(),
      "GET /api/me/favorites": () => json(200, { items: [] }),
      "GET /api/me/history": () => json(200, { items: [] }),
      "PUT /api/me/favorites/*": held,
      "DELETE /api/me/favorites/*": held,
      "PUT /api/me/history/*": () => json(200, {}),
      "GET /api/cards": () => json(503, {}),
    });
    const store = await loadStore();
    await store.refreshAccountStore();
    const sent = () => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url}`);
    const clicks: Promise<void>[] = [];
    for (const [slug, save] of [["a", true], ["a", false], ["b", true]] as const) {
      clicks.push(store.toggleFavorite(card(slug), save));
      await new Promise((resolve) => setTimeout(resolve)); // each click is its own event
    }
    await store.recordHistory(card("c"));
    expect(store.isInList("favorites", "b")).toBe(true); // the page does not wait
    expect(sent()).toEqual(["PUT /api/me/favorites/a", "PUT /api/me/history/c"]);
    answers[0](Promise.reject(new TypeError("fetch failed")));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(sent()[2]).toBe("DELETE /api/me/favorites/a");
    answers[1](json(200, {}));
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[2](json(200, {}));
    await Promise.all(clicks);
    expect(sent()).toHaveLength(4);
    expect([store.isInList("favorites", "a"), store.isInList("favorites", "b")]).toEqual([false, true]);
  });

  test("a write that gets no answer is given up after a while, so the next one is sent and the list is read again", async () => {
    const lost = ({ signal }: Call) => new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
    mockFetch({
      ...me(),
      "GET /api/me/favorites": () => json(200, { items: calls.some((c) => c.url.endsWith("/b")) ? [{ slug: "b", savedAt: 2 }, { slug: "other-device", savedAt: 1 }] : [] }),
      "GET /api/me/history": () => json(200, { items: [] }),
      "PUT /api/me/favorites/a": lost,
      "PUT /api/me/favorites/b": () => json(200, {}),
      "GET /api/cards": () => json(503, {}),
    });
    const store = await loadStore();
    await store.refreshAccountStore();
    vi.useFakeTimers();
    const clicks = ["a", "b"].map((slug) => store.toggleFavorite(card(slug)));
    const sent = () => calls.filter((c) => c.method === "PUT").map((c) => c.url);
    await vi.advanceTimersByTimeAsync(20_000); // longer than the account proxy needs to give its answer
    expect(sent()).toEqual(["/api/me/favorites/a"]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sent()).toEqual(["/api/me/favorites/a", "/api/me/favorites/b"]);
    await Promise.all(clicks);
    await store.refreshAccountStore();
    expect([store.isInList("favorites", "b"), store.isInList("favorites", "other-device")]).toEqual([true, true]);
  });

  test("a list answer that overlaps a write is dropped, whichever of the two ends first; the next one counts", async () => {
    let items = [{ slug: "old", savedAt: 1 }];
    const gate = { read: Promise.resolve(), write: Promise.resolve() };
    mockFetch({
      ...me(),
      "GET /api/me/favorites": async () => { const seen = items; await gate.read; return json(200, { items: seen }); },
      "GET /api/me/history": () => json(200, { items: [] }),
      "PUT /api/me/favorites/*": async () => { await gate.write; return json(200, {}); },
      "GET /api/cards": () => json(503, {}),
    });
    const hold = (side: "read" | "write") => { let open!: () => void; gate[side] = new Promise<void>((resolve) => { open = resolve; }); return open; };
    const reads = () => calls.filter((c) => c.url === "/api/me/favorites").length;
    const store = await loadStore();
    const unsubscribe = store.subscribeMovieStore(() => {}); // a mounted heart: the first load is over before any click
    await vi.waitFor(() => expect(store.isInList("favorites", "old")).toBe(true));

    // The read starts first and lands after the write is done.
    const answer = hold("read");
    let refreshing = store.refreshAccountStore();
    await vi.waitFor(() => expect(reads()).toBe(2));
    await store.toggleFavorite(card("new"));
    answer();
    await refreshing;
    expect(store.isInList("favorites", "new")).toBe(true);

    // The write starts first and is still running when the read lands.
    gate.read = Promise.resolve();
    const written = hold("write");
    const writing = store.toggleFavorite(card("newer"));
    refreshing = store.refreshAccountStore();
    await refreshing;
    expect(store.isInList("favorites", "newer")).toBe(true);
    written();
    await writing;

    items = [{ slug: "newer", savedAt: 3 }, { slug: "other-device", savedAt: 2 }];
    await store.refreshAccountStore();
    expect(store.isInList("favorites", "other-device")).toBe(true);
    expect(store.isInList("favorites", "new")).toBe(false);
    unsubscribe();
  });
});
