/**
 * Full-bleed hero/backdrop image: the landscape `/i/d/` variant (1280x720) on
 * wide screens, the portrait `/i/m/` variant (480x720) below the `md`
 * breakpoint.
 *
 * On a phone the hero box is portrait (e.g. 412x593), so `object-cover` shows
 * only ~40% of a landscape frame's width. Both variants are 720 px tall and the
 * box is height-bound, so the portrait one gives the same pixel density there
 * at less than half the bytes; on the home page it is also the card the rail
 * below already loads.
 *
 * Art direction rides on `srcset`/`sizes` rather than `<picture>`: React only
 * emits its automatic preload for a bare `<img>`, and that preload then carries
 * the same `imagesrcset`/`imagesizes`, so the browser fetches exactly the
 * candidate the image will use. The `sizes` value is a selector, not a layout
 * width (the CSS sizes the box): "100px" below 768 px makes every phone up to
 * 4.8x DPR satisfied by the 480w candidate; `100vw` at md+ always needs more
 * than 480 device pixels, so wide screens get the 1280w frame as before.
 */
export const HERO_IMAGE_SIZES = "(max-width: 767px) 100px, 100vw";

export type HeroImage = { src: string; srcSet?: string; sizes?: string };

export function heroImage(movie: { poster?: string; thumb?: string }): HeroImage {
  const landscape = movie.poster || "";
  const portrait = movie.thumb || "";
  if (landscape && portrait && landscape !== portrait) {
    return { src: landscape, srcSet: `${portrait} 480w, ${landscape} 1280w`, sizes: HERO_IMAGE_SIZES };
  }
  return { src: landscape || portrait };
}

/** Fetches and decodes the candidate the browser would pick for `image`. */
export function preloadHeroImage(image: HeroImage): Promise<void> {
  const element = new Image();
  element.decoding = "async";
  if (image.srcSet && image.sizes) {
    element.sizes = image.sizes;
    element.srcset = image.srcSet;
  }
  element.src = image.src;
  // A broken image still resolves; the global fallback handler swaps its src.
  return element.decode().catch(() => undefined);
}
