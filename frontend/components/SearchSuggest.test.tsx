// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { MovieCard } from "@/lib/types";

const catalog = vi.hoisted(() => ({ searchMovies: vi.fn() }));
vi.mock("@/lib/catalog", () => catalog);

import { SearchSuggest } from "./SearchSuggest";

const card = (slug: string, extra: Partial<MovieCard> = {}): MovieCard => ({ slug, name: `Phim ${slug}`, poster: "", thumb: `https://img.test/i/m/${slug}.webp`, ...extra });
const input = () => screen.getByPlaceholderText("Tên phim, diễn viên hoặc thể loại") as HTMLInputElement;

async function type(value: string) {
  fireEvent.change(input(), { target: { value } });
}

async function settle(ms = 280) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  catalog.searchMovies.mockReset();
  window.history.replaceState(null, "", "/list/phim-le?page=2");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SearchSuggest", () => {
  test("a one-character query never searches and shows no panel", async () => {
    render(<SearchSuggest />);
    await type("a");
    await settle(1000);
    expect(catalog.searchMovies).not.toHaveBeenCalled();
    expect(screen.queryByText("Xem tất cả kết quả")).toBeNull();
  });

  test("debounces typing into one request for the latest query", async () => {
    catalog.searchMovies.mockResolvedValue({ items: [card("a")] });
    render(<SearchSuggest />);
    await type("ng");
    await settle(100);
    await type("ngọc");
    await settle(279);
    expect(catalog.searchMovies).not.toHaveBeenCalled();
    await settle(1);
    expect(catalog.searchMovies).toHaveBeenCalledTimes(1);
    expect(catalog.searchMovies).toHaveBeenCalledWith("ngọc", 1);
  });

  test("shows at most six suggestions linking to the movie with returnTo of the current page", async () => {
    catalog.searchMovies.mockResolvedValue({ items: Array.from({ length: 9 }, (_, i) => card(`m${i}`, { year: 2020 + i })) });
    render(<SearchSuggest />);
    await type("phim");
    await settle();
    const links = screen.getAllByRole("link").filter((a) => a.getAttribute("href")?.startsWith("/movie/"));
    expect(links).toHaveLength(6);
    expect(links[0].getAttribute("href")).toBe(`/movie/m0?returnTo=${encodeURIComponent("/list/phim-le?page=2")}`);
    const img = links[0].querySelector("img")!;
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.hasAttribute("data-movie-poster")).toBe(true);
    expect(screen.getByText("Xem tất cả kết quả").getAttribute("href")).toBe(`/search?q=phim`);
  });

  test("an empty result and a failed request have their own messages", async () => {
    catalog.searchMovies.mockResolvedValueOnce({ items: [] });
    render(<SearchSuggest />);
    await type("zz");
    await settle();
    expect(screen.getByText("Không có gợi ý phù hợp.")).toBeTruthy();

    catalog.searchMovies.mockRejectedValueOnce(new Error("down"));
    await type("zzz");
    await settle();
    expect(screen.getByText("Chưa tải được gợi ý.")).toBeTruthy();
  });

  test("shows a loading status while the request is pending", async () => {
    catalog.searchMovies.mockReturnValue(new Promise(() => {}));
    render(<SearchSuggest />);
    await type("abc");
    await settle();
    expect(screen.getByRole("status").textContent).toBe("Đang tìm...");
  });

  test("the 'all results' link encodes the trimmed query", async () => {
    catalog.searchMovies.mockResolvedValue({ items: [] });
    render(<SearchSuggest />);
    await type("  50% & 'x'  ");
    await settle();
    expect(screen.getByText("Xem tất cả kết quả").getAttribute("href")).toBe(`/search?q=${encodeURIComponent("50% & 'x'")}`);
  });

  test("keyboard: Enter submits the GET form to /search?q= and closes the panel", async () => {
    catalog.searchMovies.mockResolvedValue({ items: [card("a")] });
    const view = render(<SearchSuggest />);
    await type("abc");
    await settle();
    const form = view.container.querySelector("form")!;
    expect(form.getAttribute("action")).toBe("/search");
    expect(form.getAttribute("method")).toBe("get");
    expect(input().name).toBe("q");
    fireEvent.submit(form);
    expect(screen.queryByText("Xem tất cả kết quả")).toBeNull();
    fireEvent.focus(input());
    expect(screen.getByText("Xem tất cả kết quả")).toBeTruthy();
  });

  test("a pointer down outside closes the panel", async () => {
    catalog.searchMovies.mockResolvedValue({ items: [card("a")] });
    render(<SearchSuggest />);
    await type("abc");
    await settle();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByText("Xem tất cả kết quả")).toBeNull();
  });

  test("syncWithUrl takes the query from ?q= without opening the panel", async () => {
    window.history.replaceState(null, "", `/search?q=${encodeURIComponent("bố già")}`);
    render(<SearchSuggest syncWithUrl />);
    await settle(0);
    expect(input().value).toBe("bố già");
    expect(screen.queryByText("Xem tất cả kết quả")).toBeNull();
  });

  test("a stale response for an older query is dropped", async () => {
    let resolveOld!: (value: unknown) => void;
    catalog.searchMovies
      .mockReturnValueOnce(new Promise((r) => (resolveOld = r)))
      .mockResolvedValueOnce({ items: [card("new")] });
    render(<SearchSuggest />);
    await type("old");
    await settle();
    await type("new");
    await settle();
    await act(async () => {
      resolveOld({ items: [card("old")] });
    });
    const hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs.some((h) => h?.startsWith("/movie/new"))).toBe(true);
    expect(hrefs.some((h) => h?.startsWith("/movie/old"))).toBe(false);
  });
});
