// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DEFERRED_RAIL_ROOT_MARGIN, SectionRow } from "./SectionRow";

const items = Array.from({ length: 5 }, (_, index) => ({
  name: `Phim ${index}`,
  slug: `phim-${index}`,
  poster: `https://img.bluesia.net/i/d/${index}.webp`,
  thumb: `https://img.bluesia.net/i/m/${index}.webp`
}));

let observed: { callback: (entries: { isIntersecting: boolean }[]) => void; options?: IntersectionObserverInit; disconnected: boolean }[] = [];
const originalObserver = window.IntersectionObserver;

beforeEach(() => {
  observed = [];
  window.IntersectionObserver = class {
    entry: (typeof observed)[number];
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void, options?: IntersectionObserverInit) {
      this.entry = { callback, options, disconnected: false };
      observed.push(this.entry);
    }
    observe() {}
    disconnect() {
      this.entry.disconnected = true;
    }
  } as unknown as typeof IntersectionObserver;
});

afterEach(() => {
  window.IntersectionObserver = originalObserver;
});

describe("SectionRow", () => {
  test("renders its cards at once by default", () => {
    const view = render(<SectionRow title="Phim lẻ" href="/list/phim-le" items={items} />);
    expect(view.container.querySelectorAll("img")).toHaveLength(5);
    expect(observed).toHaveLength(0);
  });

  test("a deferred rail shows its heading link and same-size placeholders until it nears the viewport", () => {
    const view = render(<SectionRow title="Phim lẻ" href="/list/phim-le" items={items} itemLimit={4} deferCards />);
    expect(view.getByRole("heading", { name: "Phim lẻ" }).closest("a")?.getAttribute("href")).toBe("/list/phim-le");
    expect(view.container.querySelectorAll("img")).toHaveLength(0);
    expect(view.container.querySelectorAll(".bf-card-placeholder")).toHaveLength(4);
    expect(observed[0].options?.rootMargin).toBe(DEFERRED_RAIL_ROOT_MARGIN);

    act(() => observed[0].callback([{ isIntersecting: false }]));
    expect(view.container.querySelectorAll("img")).toHaveLength(0);

    act(() => observed[0].callback([{ isIntersecting: true }]));
    expect(view.container.querySelectorAll("img")).toHaveLength(4);
    expect(view.container.querySelectorAll(".bf-card-placeholder")).toHaveLength(0);
    expect(observed[0].disconnected).toBe(true);
  });

  test("without IntersectionObserver a deferred rail renders its cards", () => {
    window.IntersectionObserver = undefined as unknown as typeof IntersectionObserver;
    const view = render(<SectionRow title="Phim bộ" items={items} deferCards />);
    expect(view.container.querySelectorAll("img")).toHaveLength(5);
  });
});
