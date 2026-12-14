// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { MovieCard } from "@/lib/types";
import { StoredMovieGrid } from "./StoredMovieGrid";

const card = (slug: string, extra: Partial<MovieCard> = {}): MovieCard => ({ slug, name: `Phim ${slug}`, poster: "", thumb: `https://img.test/i/m/${slug}.webp`, ...extra });
const save = (key: string, rows: unknown[]) => localStorage.setItem(key, JSON.stringify(rows));
const stored = (key: string) => JSON.parse(localStorage.getItem(key) || "[]") as MovieCard[];

beforeAll(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("StoredMovieGrid", () => {
  test("empty favorites and history show their own empty state", async () => {
    const fav = render(<StoredMovieGrid type="favorites" />);
    expect(await screen.findByText("Chưa có phim yêu thích")).toBeTruthy();
    fav.unmount();
    render(<StoredMovieGrid type="history" />);
    expect(await screen.findByText("Chưa có lịch sử xem")).toBeTruthy();
  });

  test("favorites render as movie cards in stored order with lazy images", async () => {
    save("blueflare:favorites", [{ ...card("b"), savedAt: 2 }, { ...card("a"), savedAt: 1 }]);
    render(<StoredMovieGrid type="favorites" />);
    const links = await screen.findAllByRole("link", { name: /Phim/ });
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/movie/b", "/movie/a"]);
    expect(links[0].querySelector("img")!.getAttribute("loading")).toBe("lazy");
    expect(screen.queryByRole("button", { name: "Xoá toàn bộ lịch sử" })).toBeNull();
  });

  test("a series in history links straight to its last episode and shows it as a badge", async () => {
    save("blueflare:history", [
      { ...card("bo", { type: "series" }), savedAt: 2, ep: { server: "Vietsub #1", key: "tap-5", name: "Tập 5" } },
      { ...card("le", { type: "single" }), savedAt: 1, ep: { server: "S", key: "full", name: "Full" } },
    ]);
    render(<StoredMovieGrid type="history" />);
    const links = await screen.findAllByRole("link", { name: /Phim/ });
    expect(links[0].getAttribute("href")).toBe("/movie/bo?ep=tap-5&sn=Vietsub%20%231&play=1#player");
    expect(links[0].textContent).toContain("Tập 5");
    // Single movies never carry an episode link.
    expect(links[1].getAttribute("href")).toBe("/movie/le");
  });

  test("the remove button drops one movie from the stored list", async () => {
    save("blueflare:favorites", [{ ...card("a"), savedAt: 2 }, { ...card("b"), savedAt: 1 }]);
    render(<StoredMovieGrid type="favorites" />);
    fireEvent.click(await screen.findByRole("button", { name: "Xoá Phim a khỏi yêu thích" }));
    await waitFor(() => expect(stored("blueflare:favorites").map((m) => m.slug)).toEqual(["b"]));
  });

  test("clearing history asks for confirmation first", async () => {
    save("blueflare:history", [{ ...card("a"), savedAt: 1 }]);
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<StoredMovieGrid type="history" />);
    const clear = await screen.findByRole("button", { name: "Xoá toàn bộ lịch sử" });
    fireEvent.click(clear);
    expect(stored("blueflare:history")).toHaveLength(1);
    fireEvent.click(clear);
    await waitFor(() => expect(stored("blueflare:history")).toEqual([]));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("Chưa có lịch sử xem")).toBeTruthy();
  });
});
