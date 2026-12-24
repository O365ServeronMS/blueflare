// @vitest-environment jsdom
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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

describe("SectionRow slide", () => {
  let frames: Map<number, FrameRequestCallback>;
  /** Run the pending animation frame at `time`. */
  const frame = (time: number) => {
    const [[id, callback]] = [...frames];
    frames.delete(id);
    callback(time);
  };

  beforeEach(() => {
    let next = 0;
    frames = new Map();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  });
  afterEach(() => vi.unstubAllGlobals());

  /** A rail of 100 px cards that shows two of them: jsdom has no layout. */
  function rail(count = 5) {
    const view = render(<SectionRow title="Phim lẻ" items={items.slice(0, count)} slideDurationMs={100} />);
    const track = view.container.querySelector<HTMLDivElement>(".bf-rail-track")!;
    const fixed = (element: Element, values: Record<string, number>) => {
      for (const [name, value] of Object.entries(values)) Object.defineProperty(element, name, { value, configurable: true, writable: true });
    };
    fixed(track, { clientWidth: 200, scrollWidth: count * 100, scrollLeft: 0 });
    [...track.children].forEach((child, index) => fixed(child, { offsetLeft: 20 + index * 100 }));
    const press = (side: "trái" | "phải") => fireEvent.click(view.getByRole("button", { name: `Cuộn Phim lẻ sang ${side}` }));
    return { view, track, press };
  }

  test("a press eases to a card edge with snapping off, then hands snapping back", () => {
    const { track, press } = rail();
    press("phải");
    expect(track.style.scrollSnapType).toBe("none");
    frame(1000);
    expect(track.scrollLeft).toBe(0);
    frame(1050);
    expect(track.scrollLeft).toBeCloseTo(175);
    frame(1100);
    expect([track.scrollLeft, track.style.scrollSnapType, frames.size]).toEqual([200, "", 0]);
  });

  test("a second press while sliding goes on from the first target, not from where the rail is", () => {
    const { track, press } = rail();
    press("phải");
    frame(1000);
    frame(1010);
    press("phải");
    expect(frames.size).toBe(1);
    frame(2000);
    frame(2100);
    expect(track.scrollLeft).toBe(300);
  });

  test("both ends hold: no animation where there is nowhere to go", () => {
    const { track, press } = rail();
    press("trái");
    expect([track.scrollLeft, frames.size, track.style.scrollSnapType]).toEqual([0, 0, ""]);
    track.scrollLeft = 300;
    press("phải");
    expect([track.scrollLeft, frames.size]).toEqual([300, 0]);
  });

  test.each([["touch", fireEvent.pointerDown], ["wheel", fireEvent.wheel]])("a %s takes the rail over at once", (_name, touch) => {
    const { track, press } = rail();
    press("phải");
    frame(1000);
    frame(1050);
    const reached = track.scrollLeft;
    touch(track);
    expect([frames.size, track.style.scrollSnapType, track.scrollLeft]).toEqual([0, "", reached]);
  });

  test("unmounting stops the animation", () => {
    const { view, press } = rail();
    press("phải");
    view.unmount();
    expect(frames.size).toBe(0);
  });
});

test("a rail without cards renders nothing; a ranked one numbers its cards", () => {
  expect(render(<SectionRow title="Trống" items={[]} />).container.innerHTML).toBe("");
  const { container } = render(<SectionRow title="Top" items={items.slice(0, 3)} ranked />);
  expect([...container.querySelectorAll(".bf-rank")].map((rank) => rank.textContent)).toEqual(["1", "2", "3"]);
});
