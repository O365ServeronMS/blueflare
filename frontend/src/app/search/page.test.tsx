// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";

const searchServer = vi.hoisted(() => vi.fn());
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("@/lib/catalog-server", () => ({ searchServer }));

const { default: SearchPage, generateMetadata } = await import("./page");

type Query = Record<string, string | string[] | undefined>;
const props = (query: Query) => ({ searchParams: Promise.resolve(query) });
const show = async (query: Query) => render(await SearchPage(props(query)));
const movie = (slug: string) => ({ name: `Phim ${slug}`, slug, thumb: `https://img.test/i/m/${slug}.webp`, poster: "" });
const found = (extra: object = {}) => searchServer.mockResolvedValue({ title: "", items: [movie("a"), movie("b")], page: 1, totalPages: 3, ...extra });
const returnToOf = (link: Element) => new URL(link.getAttribute("href")!, "http://x").searchParams.get("returnTo");

beforeEach(() => {
  searchServer.mockReset();
});

describe("search page", () => {
  test("searches the trimmed keyword and lists the results under it", async () => {
    found();
    await show({ q: "  ngọc lan " });
    expect(searchServer).toHaveBeenCalledWith("ngọc lan", 1);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Kết quả cho “ngọc lan”");
    const results = within(screen.getByRole("region", { name: "Kết quả tìm kiếm" })).getAllByRole("link");
    expect(results.map((link) => new URL(link.getAttribute("href")!, "http://x").pathname)).toEqual(["/movie/a", "/movie/b"]);
  });

  test("a result leads back to the same keyword and page", async () => {
    found({ page: 2 });
    await show({ q: "a&b=c", page: "2" });
    const back = new URL(returnToOf(screen.getAllByRole("link")[0])!, "http://x");
    expect([back.pathname, back.searchParams.get("q"), back.searchParams.get("page")]).toEqual(["/search", "a&b=c", "2"]);
  });

  test("page links keep the keyword and nothing else from the query", async () => {
    found();
    await show({ q: "ngọc lan", utm_source: "x" });
    const next = new URL(screen.getByRole("link", { name: "Trang 2" }).getAttribute("href")!, "http://x");
    expect(next.pathname).toBe("/search");
    expect(Object.fromEntries(next.searchParams)).toEqual({ q: "ngọc lan", page: "2" });
  });

  test.each([["0", 1], ["-3", 1], ["abc", 1], ["2.9", 2]])("page=%s asks the API for page %i", async (page, asked) => {
    found();
    await show({ q: "x", page });
    expect(searchServer).toHaveBeenCalledWith("x", asked);
  });

  test("a repeated parameter counts once, with its first value", async () => {
    found();
    await show({ q: ["một", "hai"], page: ["2", "3"] });
    expect(searchServer).toHaveBeenCalledWith("một", 2);
  });

  test("without a keyword it invites a search and never says nothing was found", async () => {
    searchServer.mockResolvedValue({ title: "", items: [], page: 1 });
    await show({ q: "   " });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Tìm kiếm phim");
    expect(screen.getByText("Nhập tên phim để bắt đầu tìm kiếm.")).toBeTruthy();
    expect(screen.queryByText("Không tìm thấy kết quả phù hợp.")).toBeNull();
  });

  test("no match says so, without page links", async () => {
    searchServer.mockResolvedValue({ title: "", items: [], page: 1 });
    await show({ q: "zzz" });
    expect(screen.getByText("Không tìm thấy kết quả phù hợp.")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Phân trang" })).toBeNull();
  });

  test("an API failure reaches error.tsx instead of an empty result", async () => {
    const error = new Error("Catalog API 500");
    searchServer.mockRejectedValue(error);
    await expect(SearchPage(props({ q: "x" }))).rejects.toBe(error);
  });

  test("the title names the keyword", async () => {
    expect((await generateMetadata(props({ q: " x " }))).title).toBe("Tìm kiếm: x — Blueflare");
    expect((await generateMetadata(props({}))).title).toBe("Tìm kiếm — Blueflare");
  });
});
