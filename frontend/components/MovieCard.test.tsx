import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MovieCard } from "./MovieCard";
import type { MovieCard as MovieCardType } from "@/lib/types";

const base: MovieCardType = { name: "Phim", slug: "phim", poster: "", thumb: "" };

function text(movie: MovieCardType, variant: "poster" | "landscape" = "poster") {
  return renderToStaticMarkup(<MovieCard movie={movie} variant={variant} />).replace(/<[^>]+>/g, " ");
}

describe("MovieCard sort rating", () => {
  for (const variant of ["poster", "landscape"] as const) {
    test(`${variant}: TMDB source label`, () => {
      const t = text({ ...base, sortRating: { source: "tmdb", value: 8.66 } }, variant);
      expect(t).toContain("8.7");
      expect(t).toContain("TMDB");
    });
    test(`${variant}: IMDb source label`, () => {
      const t = text({ ...base, sortRating: { source: "imdb", value: 9 } }, variant);
      expect(t).toContain("9.0");
      expect(t).toContain("IMDb");
    });
    if (variant === "poster") {
      test("poster: sort score leads the meta row, before the RT badges", () => {
        const t = text({ ...base, tomatometer: 91, audienceScore: 88, sortRating: { source: "imdb", value: 8.4 } });
        expect(t.indexOf("8.4")).toBeLessThan(t.indexOf("91%"));
      });
      test("poster: without sortRating the RT badges still lead", () => {
        const t = text({ ...base, tomatometer: 91, imdbRating: 8.4 });
        expect(t.indexOf("91%")).toBeLessThan(t.indexOf("8.4"));
      });
    }
    test(`${variant}: unchanged without sortRating`, () => {
      const t = text({ ...base, imdbRating: 7.5 }, variant);
      expect(t).toContain("7.5");
      expect(t).not.toContain("IMDb");
      expect(t).not.toContain("TMDB");
    });
  }
});
