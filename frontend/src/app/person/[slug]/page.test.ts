import { beforeEach, describe, expect, it, vi } from "vitest";

const notFound = vi.fn(() => {
  throw new Error("NEXT_NOT_FOUND");
});
const getPersonServer = vi.fn();

vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/navigation", () => ({ notFound }));
vi.mock("@/lib/catalog-server", () => ({
  getPersonServer,
  CatalogHttpError: class CatalogHttpError extends Error {
    constructor(readonly status: number, readonly path: string) {
      super(`Catalog API ${status}: ${path}`);
    }
  }
}));
// Rendering children is out of scope: the page is only called up to its guard.
vi.mock("@/components/MovieCard", () => ({ MovieCard: () => null }));
vi.mock("@/components/Pagination", () => ({ Pagination: () => null }));

const { CatalogHttpError } = await import("@/lib/catalog-server");
const { MovieCard } = await import("@/components/MovieCard");
const { Pagination } = await import("@/components/Pagination");
const page = await import("./page");
const Page = page.default;
const props = { params: Promise.resolve({ slug: "s" }), searchParams: Promise.resolve({}) };

beforeEach(() => {
  notFound.mockClear();
  getPersonServer.mockReset();
});

describe("person page", () => {
  it("calls notFound when the API answered 404 (null)", async () => {
    getPersonServer.mockResolvedValue(null);
    await expect(Page(props)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it("lets a CatalogHttpError(500) reach error.tsx", async () => {
    const error = new CatalogHttpError(500, "/api/x");
    getPersonServer.mockRejectedValue(error);
    await expect(Page(props)).rejects.toBe(error);
    expect(notFound).not.toHaveBeenCalled();
  });

  it("generateMetadata keeps the not-found title for null", async () => {
    getPersonServer.mockResolvedValue(null);
    const meta = await page.generateMetadata({ params: props.params });
    expect(String(meta.title)).toContain("Không tìm thấy");
  });

  it("generateMetadata on 500 has no not-found title", async () => {
    getPersonServer.mockRejectedValue(new CatalogHttpError(500, "/api/x"));
    const meta = await page.generateMetadata({ params: props.params });
    expect(String(meta.title)).not.toContain("Không tìm thấy");
  });

  it("generateMetadata uses the name when found", async () => {
    getPersonServer.mockResolvedValue({ person: { name: "Ten A" } });
    const meta = await page.generateMetadata({ params: props.params });
    expect(String(meta.title)).toMatch(/A — Blueflare/);
  });

  /** Props of every `type` element in the page's own tree (child components are not called). */
  function propsOf(node: unknown, type: unknown): Record<string, any>[] {
    if (Array.isArray(node)) return node.flatMap((child) => propsOf(child, type));
    if (!node || typeof node !== "object" || !("props" in node)) return [];
    const element = node as { type: unknown; props: Record<string, any> };
    return [...(element.type === type ? [element.props] : []), ...propsOf(element.props.children, type)];
  }
  const person = (extra: object = {}) => ({
    person: { name: "Ten A", photo: "https://img.test/i/m/p.webp" }, items: [{ slug: "a", name: "A" }], page: 1, totalPages: 4, totalItems: 90, ...extra
  });
  const open = (query: Record<string, string | string[]>) => Page({ params: props.params, searchParams: Promise.resolve(query) });

  it("films lead back to the same page and role; page links also keep where the visitor came from", async () => {
    getPersonServer.mockResolvedValue(person({ page: 2 }));
    const tree = await open({ role: "director", page: "2", returnTo: "/list/phim-bo?page=3" });
    expect(getPersonServer).toHaveBeenCalledWith("s", 2, "director");
    expect(propsOf(tree, MovieCard).map((card) => card.returnTo)).toEqual(["/person/s?role=director&page=2"]);
    const [paging] = propsOf(tree, Pagination);
    expect([paging.currentPage, paging.totalPages]).toEqual([2, 4]);
    const next = new URL(paging.buildUrl(3), "http://x");
    expect(next.pathname).toBe("/person/s");
    expect(Object.fromEntries(next.searchParams)).toEqual({ role: "director", returnTo: "/list/phim-bo?page=3", page: "3" });
  });

  it("an unknown role is all roles, and an outside returnTo is dropped", async () => {
    getPersonServer.mockResolvedValue(person());
    const tree = await open({ role: "producer", returnTo: "//evil.example" });
    expect(getPersonServer).toHaveBeenCalledWith("s", 1, "all");
    expect(propsOf(tree, Pagination)[0].buildUrl(2)).toBe("/person/s?page=2");
  });

  it("a page past the end highlights the last one", async () => {
    getPersonServer.mockResolvedValue(person({ page: 9, totalPages: 4 }));
    expect(propsOf(await open({ page: "9" }), Pagination)[0].currentPage).toBe(4);
  });

  it("a person without a photo or films has no broken image and says so", async () => {
    getPersonServer.mockResolvedValue(person({ person: { name: "Ten A", photo: null }, items: [], totalItems: 0, totalPages: 1 }));
    const tree = await open({});
    expect(propsOf(tree, "img")).toEqual([]);
    expect(propsOf(tree, "p").map((p) => p.children)).toEqual(["Chưa có phim nào của người này trên Blueflare."]);
  });
});
