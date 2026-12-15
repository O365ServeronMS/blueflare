import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cacheLife = vi.fn();
const cacheTag = vi.fn();
vi.mock("next/cache", () => ({ cacheLife, cacheTag }));

const { CatalogHttpError, getListServer, getMovieServer, getPersonServer, searchServer } = await import("@/lib/catalog-server");

function reply(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  cacheLife.mockClear();
  cacheTag.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("getMovieServer", () => {
  it("returns data and the 900s profile on 200", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { movie: { name: "A", slug: "a" }, episodes: [] })));
    const movie = await getMovieServer("a");
    expect(movie?.slug).toBe("a");
    expect(cacheLife).toHaveBeenCalledWith({ stale: 900, revalidate: 900, expire: 86400 });
    expect(cacheTag).toHaveBeenCalledWith("movie:a");
  });

  it("returns null with a short profile on 404", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(404)));
    expect(await getMovieServer("x")).toBeNull();
    expect(cacheLife).toHaveBeenCalledTimes(1);
    expect(cacheLife).toHaveBeenCalledWith({ stale: 60, revalidate: 60, expire: 300 });
  });

  it("throws CatalogHttpError on 500 without cacheLife", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(500)));
    await expect(getMovieServer("x")).rejects.toMatchObject({ name: "CatalogHttpError", status: 500 });
    await expect(getMovieServer("x")).rejects.toBeInstanceOf(CatalogHttpError);
    expect(cacheLife).not.toHaveBeenCalled();
  });

  it("rejects on a network error without cacheLife", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    await expect(getMovieServer("x")).rejects.toThrow("fetch failed");
    expect(cacheLife).not.toHaveBeenCalled();
  });
});

describe("getPersonServer", () => {
  it("returns data and the long profile on 200", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { data: { items: [], person: { name: "P", slug: "p" } } })));
    const person = await getPersonServer("p");
    expect(person?.person.name).toBe("P");
    expect(cacheLife).toHaveBeenCalledWith({ stale: 900, revalidate: 3600, expire: 86400 });
  });

  it("returns null with a short profile on 404", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(404)));
    expect(await getPersonServer("x")).toBeNull();
    expect(cacheLife).toHaveBeenCalledWith({ stale: 60, revalidate: 60, expire: 300 });
  });

  it("throws CatalogHttpError on 500 without cacheLife", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(500)));
    await expect(getPersonServer("x")).rejects.toMatchObject({ name: "CatalogHttpError", status: 500 });
    expect(cacheLife).not.toHaveBeenCalled();
  });

  it("rejects on a network error without cacheLife", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    await expect(getPersonServer("x")).rejects.toThrow("fetch failed");
    expect(cacheLife).not.toHaveBeenCalled();
  });
});

describe("getListServer", () => {
  it("throws CatalogHttpError on 503", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(503)));
    const err = await getListServer("phim-le").catch((e) => e);
    expect(err).toBeInstanceOf(CatalogHttpError);
    expect(err.status).toBe(503);
    expect(err.message).toMatch(/^Catalog API 503: /);
  });

  it("returns null on 404 (unknown list type)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(404, { error: "not_found" })));
    expect(await getListServer("khong-co")).toBeNull();
  });
});

describe("getListServer sort=rating", () => {
  function stubFetch() {
    const fetchMock = vi.fn(async (_url: string) => reply(200, { data: { items: [] } }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  function pathOf(fetchMock: ReturnType<typeof stubFetch>) {
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    return url.pathname + url.search;
  }

  it("requests the sorted list with the plain list tags", async () => {
    const fetchMock = stubFetch();
    await getListServer("phim-bo", 2, { sort: "rating" });
    expect(pathOf(fetchMock)).toBe("/api/list?type=phim-bo&page=2&sort=rating");
    expect(cacheTag).toHaveBeenCalledWith("list", "list:phim-bo", "page:2");
  });

  it("requests the newest list with the same tags when sort is absent", async () => {
    const fetchMock = stubFetch();
    await getListServer("phim-le", 1);
    expect(pathOf(fetchMock)).toBe("/api/list?type=phim-le&page=1");
    expect(cacheTag).toHaveBeenCalledWith("list", "list:phim-le", "page:1");
  });

  it("maps the envelope the list page renders: title, cards with sortRating, page and total pages", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, {
      data: {
        titlePage: "Phim lẻ",
        items: [
          { slug: "a", name: "A", sort_rating: { source: "imdb", value: 9.3 } },
          { name: "no slug" }
        ],
        params: { pagination: { currentPage: 2, totalItems: 50, totalItemsPerPage: 24 } }
      }
    })));
    const list = (await getListServer("phim-le", 2, { sort: "rating" }))!;
    expect(list.title).toBe("Phim lẻ");
    expect(list.items.map((movie) => movie.slug)).toEqual(["a"]);
    expect(list.items[0].sortRating).toEqual({ source: "imdb", value: 9.3 });
    expect(list.page).toBe(2);
    expect(list.totalPages).toBe(3);
    expect(list.totalItems).toBe(50);
  });

  it("drops sort on a non-sortable type", async () => {
    const fetchMock = stubFetch();
    await getListServer("hoat-hinh", 1, { sort: "rating" });
    expect(pathOf(fetchMock)).toBe("/api/list?type=hoat-hinh&page=1");
  });
});

describe("searchServer", () => {
  it("answers an empty result without calling the API for a blank keyword", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await searchServer("   ", 3)).toEqual({ title: "Tìm kiếm", items: [], page: 3 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("encodes the trimmed keyword, bypasses the fetch cache and is never cache-tagged", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => reply(200, { data: { items: [{ slug: "x", name: "X" }] } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await searchServer("  ren yu ", 2);
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.pathname + url.search).toBe("/api/search?keyword=ren%20yu&page=2");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ cache: "no-store" });
    expect(result.title).toBe("Tìm kiếm: ren yu");
    expect(result.items.map((movie) => movie.slug)).toEqual(["x"]);
    expect(cacheTag).not.toHaveBeenCalled();
  });
});
