// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { MovieCard } from "@/lib/types";
import { MovieActions } from "./LocalMovieActions";

const movie: MovieCard = { slug: "phim-a", name: "Phim A", poster: "https://img.test/i/d/a.webp", thumb: "https://img.test/i/m/a.webp" };
const stored = (key: string) => JSON.parse(localStorage.getItem(key) || "[]") as MovieCard[];

beforeAll(() => {
  // Guest session: the store asks /api/me once and falls back to localStorage.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  localStorage.clear();
});

describe("MovieActions (guest)", () => {
  test("the favorite button writes blueflare:favorites and reflects it; a second click removes it", async () => {
    render(<MovieActions movie={movie} />);
    const button = screen.getByRole("button", { name: "Thêm vào danh sách của tôi" });
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);
    await waitFor(() => expect(stored("blueflare:favorites").map((m) => m.slug)).toEqual(["phim-a"]));
    const pressed = await screen.findByRole("button", { name: "Bỏ khỏi danh sách của tôi" });
    expect(pressed.getAttribute("aria-pressed")).toBe("true");
    expect(pressed.textContent).toContain("Đã lưu");
    expect(stored("blueflare:favorites")[0]).toMatchObject({ name: "Phim A", thumb: movie.thumb });

    fireEvent.click(pressed);
    await waitFor(() => expect(stored("blueflare:favorites")).toEqual([]));
    expect(await screen.findByRole("button", { name: "Thêm vào danh sách của tôi" })).toBeTruthy();
  });

  test("a favorite saved in another tab shows up through the storage event", async () => {
    render(<MovieActions movie={movie} />);
    localStorage.setItem("blueflare:favorites", JSON.stringify([{ ...movie, savedAt: 1 }]));
    window.dispatchEvent(new StorageEvent("storage", { key: "blueflare:favorites" }));
    expect(await screen.findByRole("button", { name: "Bỏ khỏi danh sách của tôi" })).toBeTruthy();
  });

  test("the server HTML shows an unsaved movie; hydration then shows the stored favorite without a mismatch", async () => {
    localStorage.setItem("blueflare:favorites", JSON.stringify([{ ...movie, savedAt: 1 }]));
    const container = document.createElement("div");
    document.body.append(container);
    container.innerHTML = renderToString(<MovieActions movie={movie} />);
    expect(container.querySelector("button")!.getAttribute("aria-pressed")).toBe("false");
    const errors = vi.spyOn(console, "error");
    render(<MovieActions movie={movie} />, { container, hydrate: true });
    expect(await screen.findByRole("button", { name: "Bỏ khỏi danh sách của tôi" })).toBeTruthy();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  test("'Lưu lịch sử' records the movie without an episode", async () => {
    render(<MovieActions movie={movie} />);
    fireEvent.click(screen.getByRole("button", { name: "Lưu lịch sử" }));
    await waitFor(() => expect(stored("blueflare:history").map((m) => m.slug)).toEqual(["phim-a"]));
    expect(stored("blueflare:history")[0]).not.toHaveProperty("ep");
  });
});
