import { beforeEach, describe, expect, it, vi } from "vitest";

const notFound = vi.fn(() => {
  throw new Error("NEXT_NOT_FOUND");
});
const getListServer = vi.fn();

vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/navigation", () => ({ notFound }));
vi.mock("@/lib/catalog-server", () => ({
  getListServer,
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
const Page = (await import("./page")).default;
const props = (type: string) => ({ params: Promise.resolve({ type }), searchParams: Promise.resolve({}) });

beforeEach(() => {
  notFound.mockClear();
  getListServer.mockReset();
});

describe("list page", () => {
  it("calls notFound when the API answered 404 (null)", async () => {
    getListServer.mockResolvedValue(null);
    await expect(Page(props("khong-co"))).rejects.toThrow("NEXT_NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it("lets a CatalogHttpError(500) reach error.tsx, never a 404", async () => {
    const error = new CatalogHttpError(500, "/api/list");
    getListServer.mockRejectedValue(error);
    await expect(Page(props("phim-le"))).rejects.toBe(error);
    expect(notFound).not.toHaveBeenCalled();
  });

  it("renders a known type", async () => {
    getListServer.mockResolvedValue({ title: "Phim lẻ", items: [], page: 1 });
    await expect(Page(props("phim-le"))).resolves.toBeTruthy();
    expect(notFound).not.toHaveBeenCalled();
  });

  it("loads only the first two posters eagerly at high priority (the phone's top row, the LCP)", async () => {
    const items = ["a", "b", "c", "d"].map((slug) => ({ slug, name: slug }));
    getListServer.mockResolvedValue({ title: "Phim lẻ", items, page: 1, totalPages: 1 });
    const { MovieCard } = await import("@/components/MovieCard");
    const cards: { movie: { slug: string }; priority?: boolean }[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== "object" || !("props" in node)) return;
      const element = node as { type: unknown; props: { children?: unknown } & Record<string, unknown> };
      if (element.type === MovieCard) cards.push(element.props as never);
      walk(element.props.children);
    };
    walk(await Page(props("phim-le")));
    expect(cards.map((card) => [card.movie.slug, card.priority])).toEqual([["a", true], ["b", true], ["c", false], ["d", false]]);
  });
});
