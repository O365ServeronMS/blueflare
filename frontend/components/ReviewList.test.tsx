// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Review } from "@/lib/types";

const catalog = vi.hoisted(() => ({ getReviewsPage: vi.fn() }));
vi.mock("@/lib/catalog", () => catalog);

import { ReviewList } from "./ReviewList";

const review = (id: string, extra: Partial<Review> = {}): Review => ({
  id, author: `user ${id}`, rating: 7, content: `review ${id}`, createdAt: "2026-03-05T10:00:00Z", url: null, hasSpoiler: false, ...extra,
});
const page = (reviews: Review[], p: number, totalPages: number) => ({ reviews, reviewCount: 5, page: p, limit: 2, totalPages });
const authors = () => screen.getAllByRole("listitem").map((li) => li.querySelector("p")!.textContent);
const more = () => screen.queryByRole("button", { name: /Xem thêm đánh giá|Đang tải/ });

beforeEach(() => {
  catalog.getReviewsPage.mockReset();
});

describe("ReviewList", () => {
  test("'Xem thêm' appends the next pages in order, skips duplicates and disappears at the end", async () => {
    catalog.getReviewsPage
      .mockResolvedValueOnce(page([review("2"), review("3"), review("4")], 2, 3))
      .mockResolvedValueOnce(page([review("5")], 3, 3));
    render(<ReviewList slug="phim-a" initial={[review("1"), review("2")]} total={5} />);
    expect(authors()).toEqual(["user 1", "user 2"]);

    fireEvent.click(more()!);
    await waitFor(() => expect(authors()).toEqual(["user 1", "user 2", "user 3", "user 4"]));
    expect(catalog.getReviewsPage).toHaveBeenLastCalledWith("phim-a", 2, 2);

    fireEvent.click(more()!);
    await waitFor(() => expect(authors()).toHaveLength(5));
    expect(catalog.getReviewsPage).toHaveBeenLastCalledWith("phim-a", 3, 2);
    expect(more()).toBeNull();
  });

  test("no button when the first page already holds every review", () => {
    render(<ReviewList slug="a" initial={[review("1")]} total={1} />);
    expect(more()).toBeNull();
  });

  test("an empty next page ends the list", async () => {
    catalog.getReviewsPage.mockResolvedValueOnce(page([], 2, 9));
    render(<ReviewList slug="a" initial={[review("1")]} total={9} />);
    fireEvent.click(more()!);
    await waitFor(() => expect(more()).toBeNull());
  });

  test("a failed load shows an error, keeps the list and can be retried", async () => {
    catalog.getReviewsPage.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(page([review("2")], 2, 2));
    render(<ReviewList slug="a" initial={[review("1")]} total={2} />);
    fireEvent.click(more()!);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Không tải được đánh giá. Thử lại sau."));
    expect(authors()).toEqual(["user 1"]);

    fireEvent.click(more()!);
    await waitFor(() => expect(authors()).toEqual(["user 1", "user 2"]));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("the button is disabled while loading", async () => {
    let resolve!: (v: unknown) => void;
    catalog.getReviewsPage.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    render(<ReviewList slug="a" initial={[review("1")]} total={3} />);
    fireEvent.click(more()!);
    const button = screen.getByRole("button", { name: "Đang tải…" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    resolve(page([review("2")], 2, 3));
    await waitFor(() => expect(screen.getByRole("button", { name: "Xem thêm đánh giá" })).toBeTruthy());
  });

  test("a long review is clamped and expands on 'Đọc tiếp'; text stays a text node", () => {
    render(<ReviewList slug="a" initial={[review("1", { content: `<img src=x onerror=alert(1)> ${"a".repeat(300)}`, hasSpoiler: true })]} total={1} />);
    const body = screen.getByText(/onerror/);
    expect(body.className).toContain("line-clamp-4");
    expect(document.querySelector("li img")).toBeNull();
    expect(screen.getByText("Spoiler")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Đọc tiếp" }));
    expect(body.className).not.toContain("line-clamp-4");
    expect(screen.getByRole("button", { name: "Thu gọn" }).getAttribute("aria-expanded")).toBe("true");
  });
});
