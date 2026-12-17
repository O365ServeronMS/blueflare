// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AUTOPLAY_IDLE_DELAY_MS, HeroSlider } from "./HeroSlider";
import type { MovieCard } from "@/lib/types";

const SLIDE_MS = 7000;

const movies: MovieCard[] = ["Một", "Hai", "Ba"].map((name, index) => ({
  name,
  slug: `phim-${index}`,
  poster: `https://img.bluesia.net/i/d/${index}.webp`,
  thumb: `https://img.bluesia.net/i/m/${index}.webp`
}));

let reducedMotion = false;
let observerCallback: ((entries: { isIntersecting: boolean }[]) => void) | null = null;
const decode = vi.fn(function (this: HTMLImageElement) {
  return Promise.resolve();
});

function title() {
  return screen.getByRole("heading", { level: 1 }).textContent;
}

async function elapse(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function setPageHidden(hidden: boolean) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  reducedMotion = false;
  observerCallback = null;
  decode.mockClear();
  window.matchMedia = ((query: string) => ({ matches: reducedMotion && query.includes("reduce") })) as unknown as typeof window.matchMedia;
  window.IntersectionObserver = class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      observerCallback = callback;
    }
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
  HTMLImageElement.prototype.decode = decode;
  localStorage.clear();
});

afterEach(() => {
  setPageHidden(false);
  vi.useRealTimers();
});

describe("HeroSlider autoplay", () => {
  test("first paint has exactly one eager, high-priority backdrop", () => {
    const view = render(<HeroSlider items={movies} />);
    const images = view.container.querySelectorAll("img");
    expect(images).toHaveLength(1);
    expect(images[0].getAttribute("src")).toBe(movies[0].poster);
    expect(images[0].getAttribute("loading")).toBe("eager");
    expect(images[0].getAttribute("fetchpriority")).toBe("high");
    // Phones take the portrait variant (same pixel density, under half the bytes).
    expect(images[0].getAttribute("srcset")).toBe(`${movies[0].thumb} 480w, ${movies[0].poster} 1280w`);
    expect(images[0].getAttribute("sizes")).toBe("(max-width: 767px) 100px, 100vw");
  });

  test("stays still and loads nothing more until the idle delay passes", async () => {
    render(<HeroSlider items={movies} />);
    await elapse(AUTOPLAY_IDLE_DELAY_MS - 1);
    expect(title()).toBe("Một");
    expect(decode).not.toHaveBeenCalled();
    // Armed at the delay; the first change comes one interval later. (Two
    // steps: React applies the arming update when the act() scope ends.)
    await elapse(1);
    await elapse(SLIDE_MS);
    expect(title()).toBe("Hai");
  });

  test("the first interaction arms it; the next backdrop is decoded just before it shows", async () => {
    const view = render(<HeroSlider items={movies} />);
    fireEvent.scroll(window);
    await elapse(SLIDE_MS - 2001);
    expect(decode).not.toHaveBeenCalled();
    await elapse(1);
    expect(decode).toHaveBeenCalledTimes(1);
    const preloaded = decode.mock.contexts[0] as HTMLImageElement;
    expect(preloaded.src).toBe(movies[1].poster);
    expect(preloaded.srcset).toBe(`${movies[1].thumb} 480w, ${movies[1].poster} 1280w`);
    expect(title()).toBe("Một");
    await elapse(2000);
    expect(title()).toBe("Hai");
    const active = view.container.querySelector("img.is-active");
    expect(active?.getAttribute("src")).toBe(movies[1].poster);
  });

  test("waits for a slow backdrop instead of fading in a half-loaded one", async () => {
    let finish: () => void = () => {};
    decode.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<HeroSlider items={movies} />);
    fireEvent.pointerDown(window);
    await elapse(SLIDE_MS + 2000);
    expect(title()).toBe("Một");
    await act(async () => {
      finish();
    });
    expect(title()).toBe("Hai");
  });

  test("a backdrop that never loads holds the slide at most 3 s past its turn", async () => {
    decode.mockImplementationOnce(() => new Promise<void>(() => {}));
    render(<HeroSlider items={movies} />);
    fireEvent.pointerDown(window);
    await elapse(SLIDE_MS + 2999);
    expect(title()).toBe("Một");
    await elapse(1);
    expect(title()).toBe("Hai");
  });

  test("pauses while the tab is hidden or the hero is off screen", async () => {
    render(<HeroSlider items={movies} />);
    fireEvent.keyDown(window, { key: "Tab" });
    setPageHidden(true);
    await elapse(3 * SLIDE_MS);
    expect(title()).toBe("Một");
    setPageHidden(false);
    await elapse(SLIDE_MS);
    expect(title()).toBe("Hai");

    act(() => observerCallback?.([{ isIntersecting: false }]));
    await elapse(3 * SLIDE_MS);
    expect(title()).toBe("Hai");
    act(() => observerCallback?.([{ isIntersecting: true }]));
    await elapse(SLIDE_MS);
    expect(title()).toBe("Ba");
  });

  test("never rotates under prefers-reduced-motion", async () => {
    reducedMotion = true;
    render(<HeroSlider items={movies} />);
    fireEvent.pointerDown(window);
    await elapse(AUTOPLAY_IDLE_DELAY_MS + 5 * SLIDE_MS);
    expect(title()).toBe("Một");
    expect(decode).not.toHaveBeenCalled();
  });

  test("manual navigation still works before autoplay is armed", async () => {
    render(<HeroSlider items={movies} />);
    fireEvent.click(screen.getByRole("button", { name: "Nội dung tiếp theo" }));
    expect(title()).toBe("Hai");
  });
});
