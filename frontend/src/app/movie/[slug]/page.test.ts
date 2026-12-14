import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notFound = vi.fn(() => {
  throw new Error("NEXT_NOT_FOUND");
});
const getMovieServer = vi.fn();
// A plain function, not a vi.fn: vitest attaches a handler to every promise a vi.fn returns
// (settledResults), which would hide an unhandled rejection from the 404 test.
const recommendationCalls = vi.fn();
let recommendationsImpl: (slug: string) => Promise<unknown[]> = async () => [];
function getRecommendationsServer(slug: string) {
  recommendationCalls(slug);
  return recommendationsImpl(slug);
}

vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/navigation", () => ({ notFound }));
vi.mock("@/lib/catalog-server", () => ({
  getMovieServer,
  getRecommendationsServer,
  CatalogHttpError: class CatalogHttpError extends Error {
    constructor(readonly status: number, readonly path: string) {
      super(`Catalog API ${status}: ${path}`);
    }
  }
}));
// Rendering children is out of scope: the page is only called up to its guard.
vi.mock("@/components/CastStrip", () => ({ CastStrip: () => null }));
vi.mock("@/components/ExpandableSynopsis", () => ({ ExpandableSynopsis: () => null }));
vi.mock("@/components/LocalMovieActions", () => ({ MovieActions: () => null }));
vi.mock("@/components/MoviePlayer", () => ({ MoviePlayer: () => null }));
vi.mock("@/components/LastWatchedBadge", () => ({ LastWatchedBadge: () => null }));
vi.mock("@/components/ReviewsSection", () => ({ ReviewsSection: () => null }));
vi.mock("@/components/RecommendationRail", () => ({ RecommendationRail: () => null }));
vi.mock("@/components/ScoreBadges", () => ({ ScoreBadges: () => null }));
vi.mock("@/components/MovieCard", () => ({ MovieCard: () => null }));
vi.mock("@/components/Pagination", () => ({ Pagination: () => null }));

const { CatalogHttpError } = await import("@/lib/catalog-server");
const { RecommendationRail } = await import("@/components/RecommendationRail");
const page = await import("./page");
const Page = page.default;
const props = { params: Promise.resolve({ slug: "s" }), searchParams: Promise.resolve({}) };

beforeEach(() => {
  notFound.mockClear();
  getMovieServer.mockReset();
  recommendationCalls.mockReset();
  recommendationsImpl = async () => [];
});

function movie(slug: string) {
  return { name: "Phim", slug, content: "", poster: "", thumb: "", episodes: [], people: { cast: [], directors: [] }, reviews: [] };
}

function propsFor(slug: string) {
  return { params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) };
}

/** The `items` prop of the (mocked) RecommendationRail element in the page's JSX. */
function railItems(node: ReactNode): Promise<unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = railItems(child);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const elementProps = node.props as { items?: Promise<unknown>; children?: ReactNode };
  if (node.type === RecommendationRail) return elementProps.items;
  return railItems(elementProps.children);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("movie page", () => {
  it("calls notFound when the API answered 404 (null)", async () => {
    getMovieServer.mockResolvedValue(null);
    await expect(Page(props)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it("lets a CatalogHttpError(500) reach error.tsx", async () => {
    const error = new CatalogHttpError(500, "/api/x");
    getMovieServer.mockRejectedValue(error);
    await expect(Page(props)).rejects.toBe(error);
    expect(notFound).not.toHaveBeenCalled();
  });

  it("generateMetadata keeps the not-found title for null", async () => {
    getMovieServer.mockResolvedValue(null);
    const meta = await page.generateMetadata({ params: props.params });
    expect(String(meta.title)).toContain("Không tìm thấy");
  });

  it("generateMetadata on 500 has no not-found title", async () => {
    getMovieServer.mockRejectedValue(new CatalogHttpError(500, "/api/x"));
    const meta = await page.generateMetadata({ params: props.params });
    expect(String(meta.title)).not.toContain("Không tìm thấy");
  });

  it("generateMetadata uses the name when found", async () => {
    getMovieServer.mockResolvedValue({ name: "Phim A", content: "x", poster: "" });
    const meta = await page.generateMetadata({ params: props.params });
    expect(String(meta.title)).toMatch(/A — Blueflare/);
  });
});

describe("movie page recommendations", () => {
  let unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  beforeEach(() => {
    unhandled = [];
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  it("starts the recommendations fetch with the URL slug before the movie resolves", async () => {
    let resolveMovie!: (value: unknown) => void;
    getMovieServer.mockReturnValue(new Promise((resolve) => { resolveMovie = resolve; }));
    const rails = [{ slug: "r1" }];
    recommendationsImpl = async () => rails;
    const pending = Page(propsFor("s"));
    await flush();
    expect(getMovieServer).toHaveBeenCalledWith("s");
    expect(recommendationCalls).toHaveBeenCalledTimes(1);
    expect(recommendationCalls).toHaveBeenCalledWith("s");
    resolveMovie(movie("s"));
    const items = railItems(await pending);
    expect(items).toBeInstanceOf(Promise);
    await expect(items).resolves.toBe(rails);
    expect(recommendationCalls).toHaveBeenCalledTimes(1);
  });

  it("an alias URL slug falls back to the canonical slug's recommendations", async () => {
    getMovieServer.mockResolvedValue(movie("b"));
    recommendationsImpl = async (slug) => [{ slug: `rec-of-${slug}` }];
    const items = railItems(await Page(propsFor("a")));
    await expect(items).resolves.toEqual([{ slug: "rec-of-b" }]);
    expect(recommendationCalls).toHaveBeenCalledWith("b");
  });

  it("a 404 with a rejecting recommendations fetch leaves no unhandled rejection", async () => {
    getMovieServer.mockResolvedValue(null);
    recommendationsImpl = () => Promise.reject(new Error("recommendations down"));
    await expect(Page(props)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
    await flush();
    await flush();
    expect(unhandled).toEqual([]);
  });

  it("a rejecting recommendations fetch still renders the page with an empty rail", async () => {
    getMovieServer.mockResolvedValue(movie("s"));
    recommendationsImpl = () => Promise.reject(new Error("recommendations down"));
    const items = railItems(await Page(props));
    await expect(items).resolves.toEqual([]);
    await flush();
    expect(unhandled).toEqual([]);
  });
});
