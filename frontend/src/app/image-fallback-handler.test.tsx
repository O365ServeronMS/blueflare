// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { ImageFallbackHandler } from "./image-fallback-handler";

const PORTRAIT = "https://img.bluesia.net/i/m/11111111-1111-1111-1111-111111111111.webp";
const LANDSCAPE = "https://img.bluesia.net/i/d/11111111-1111-1111-1111-111111111111.webp";
const PLACEHOLDER = `${window.location.origin}/image-placeholder.svg`;

function poster(attrs: Record<string, string>) {
  const img = document.createElement("img");
  for (const [key, value] of Object.entries(attrs)) img.setAttribute(key, value);
  document.body.appendChild(img);
  return img;
}

const fail = (img: HTMLImageElement) => img.dispatchEvent(new Event("error"));

describe("ImageFallbackHandler", () => {
  test("a fully missing asset walks portrait -> landscape -> placeholder and then stops", () => {
    render(<ImageFallbackHandler />);
    const img = poster({
      "data-movie-poster": "",
      src: PORTRAIT,
      srcset: `${PORTRAIT} 1x`,
      "data-fallback-src": LANDSCAPE,
      "data-original-src": PORTRAIT,
      "data-placeholder-src": "/image-placeholder.svg",
    });
    const seen = [img.src];
    for (let i = 0; i < 6; i += 1) {
      fail(img);
      if (img.src !== seen.at(-1)) seen.push(img.src);
    }
    expect(seen).toEqual([PORTRAIT, LANDSCAPE, PLACEHOLDER]);
    expect(img.hasAttribute("srcset")).toBe(false);
  });

  test("a hero whose srcset picked the portrait candidate still tries the landscape src", () => {
    render(<ImageFallbackHandler />);
    const img = poster({
      "data-movie-poster": "",
      src: LANDSCAPE,
      srcset: `${PORTRAIT} 480w, ${LANDSCAPE} 1280w`,
      sizes: "(max-width: 767px) 100px, 100vw",
      "data-fallback-src": PORTRAIT,
      "data-original-src": LANDSCAPE,
      "data-placeholder-src": "/image-placeholder.svg",
    });
    // jsdom does no srcset selection; a phone would have fetched the portrait.
    Object.defineProperty(img, "currentSrc", { configurable: true, get: () => PORTRAIT });
    fail(img);
    expect(img.src).toBe(LANDSCAPE);
    expect(img.hasAttribute("srcset")).toBe(false);
    Object.defineProperty(img, "currentSrc", { configurable: true, get: () => img.src });
    fail(img);
    expect(img.src).toBe(PLACEHOLDER);
  });

  test("ignores images that are not movie posters", () => {
    render(<ImageFallbackHandler />);
    const img = poster({ src: PORTRAIT, "data-fallback-src": LANDSCAPE });
    fail(img);
    expect(img.src).toBe(PORTRAIT);
  });

  test("stops listening after unmount", () => {
    const view = render(<ImageFallbackHandler />);
    view.unmount();
    const img = poster({ "data-movie-poster": "", src: PORTRAIT, "data-fallback-src": LANDSCAPE });
    fail(img);
    expect(img.src).toBe(PORTRAIT);
  });
});
