import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MovieCard } from "./MovieCard";
import type { MovieCard as MovieCardType } from "@/lib/types";
import { normalizeCard, toCardView } from "@/lib/catalog";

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

describe("MovieCard from a CardView", () => {
  // Rails get `toCardView` copies; the markup must not depend on the dropped fields.
  const raws: Record<string, unknown>[] = [
    {
      name: "Phim A", origin_name: "Movie A", slug: "phim-a",
      thumb_url: "https://img.test/i/m/a.webp", poster_url: "https://img.test/i/d/a.webp",
      year: 2026, quality: "FHD", lang: "Vietsub", type: "single", status: "completed",
      episode_current: "Full", time: "98 phút",
      tmdb: { id: 7, type: "movie", vote_average: 7.3, vote_count: 175 },
      imdb: { id: "tt1", vote_average: 8.1 }, rotten: { tomatometer: 59, audience: 88 },
      category: [{ name: "Hành Động" }], country: [{ name: "Anh" }], content: "Tóm tắt"
    },
    { name: "Phim B", slug: "phim-b", poster_url: "https://img.test/i/d/b.webp", episode_current: "Tập 12", imdb: { rating: 6.4 }, rotten: { tomatometer: 91 } },
    { name: "Phim C", slug: "phim-c", thumb_url: "https://img.test/i/m/c.webp", quality: "HD", sort_rating: { source: "tmdb", value: 8.66 }, vote_average: 8.66 },
    { slug: "phim-d", episode_current: "Trailer" }
  ];
  for (const raw of raws) {
    const card = normalizeCard(raw);
    for (const variant of ["poster", "landscape"] as const) {
      test(`${card.slug} ${variant}: identical markup`, () => {
        const render = (movie: MovieCardType | ReturnType<typeof toCardView>) => renderToStaticMarkup(
          <MovieCard movie={movie} variant={variant} compact rank={3} returnTo="/" navSourceKey="home" />
        );
        expect(render(toCardView(card))).toBe(render(card));
      });
    }
  }

  test("fetchpriority is set only on a priority card", () => {
    const card = normalizeCard(raws[0]);
    expect(renderToStaticMarkup(<MovieCard movie={card} priority />)).toContain('fetchPriority="high"');
    expect(renderToStaticMarkup(<MovieCard movie={card} />)).not.toMatch(/fetchpriority/i);
  });
});
