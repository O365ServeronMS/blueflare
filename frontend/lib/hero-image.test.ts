import { describe, expect, it } from "vitest";
import { HERO_IMAGE_SIZES, heroImage } from "./hero-image";

const M = "https://img.bluesia.net/i/m/a.webp";
const D = "https://img.bluesia.net/i/d/b.webp";

describe("heroImage", () => {
  it("art-directs portrait below md and landscape above, with src as the landscape", () => {
    expect(heroImage({ poster: D, thumb: M })).toEqual({ src: D, srcSet: `${M} 480w, ${D} 1280w`, sizes: HERO_IMAGE_SIZES });
  });

  it("falls back to a single src when only one variant exists or both are the same", () => {
    expect(heroImage({ poster: D })).toEqual({ src: D });
    expect(heroImage({ thumb: M })).toEqual({ src: M });
    expect(heroImage({ poster: D, thumb: D })).toEqual({ src: D });
    expect(heroImage({})).toEqual({ src: "" });
  });
});
