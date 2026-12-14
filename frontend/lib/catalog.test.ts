import { describe, test, expect } from "vitest";
import { normalizeCard, toCardView, toCardViews } from "./catalog";

describe("normalizeCard", () => {
  test("maps standard fields", () => {
    const result = normalizeCard({
      name: "Test Movie",
      origin_name: "Original Title",
      slug: "test-movie",
      thumb_url: "https://img.test/i/m/thumb.webp",
      poster_url: "https://img.test/i/d/poster.webp",
      year: 2026,
      quality: "FHD",
      lang: "Vietsub",
      type: "single",
      status: "completed",
    });
    expect(result.name).toBe("Test Movie");
    expect(result.originName).toBe("Original Title");
    expect(result.slug).toBe("test-movie");
    expect(result.thumb).toBe("https://img.test/i/m/thumb.webp");
    expect(result.poster).toBe("https://img.test/i/d/poster.webp");
    expect(result.year).toBe(2026);
    expect(result.quality).toBe("FHD");
    expect(result.lang).toBe("Vietsub");
    expect(result.type).toBe("single");
    expect(result.status).toBe("completed");
  });

  test("falls back name to origin_name", () => {
    const result = normalizeCard({ origin_name: "Fallback" });
    expect(result.name).toBe("Fallback");
  });

  test("falls back to 'Không rõ tên' when no name", () => {
    const result = normalizeCard({});
    expect(result.name).toBe("Không rõ tên");
  });

  test("falls back thumb to poster_url and vice versa", () => {
    const onlyPoster = normalizeCard({ poster_url: "poster.webp" });
    expect(onlyPoster.thumb).toBe("poster.webp");
    expect(onlyPoster.poster).toBe("poster.webp");

    const onlyThumb = normalizeCard({ thumb_url: "thumb.webp" });
    expect(onlyThumb.thumb).toBe("thumb.webp");
    expect(onlyThumb.poster).toBe("thumb.webp");
  });

  test("extracts TMDB rating from nested tmdb object", () => {
    const result = normalizeCard({ tmdb: { vote_average: 8.5, vote_count: 100 } });
    expect(result.tmdbRating).toBe(8.5);
    expect(result.tmdb?.vote_average).toBe(8.5);
    expect(result.tmdb?.vote_count).toBe(100);
  });

  test("extracts TMDB rating from flat vote_average", () => {
    const result = normalizeCard({ vote_average: 7.2 });
    expect(result.tmdbRating).toBe(7.2);
  });

  test("extracts IMDb rating from nested imdb object", () => {
    const result = normalizeCard({ imdb: { vote_average: 8.0, vote_count: 500 } });
    expect(result.imdbRating).toBe(8.0);
    expect(result.imdb?.rating).toBe(8.0);
  });

  test("extracts IMDb rating from imdb.rating field", () => {
    const result = normalizeCard({ imdb: { rating: 7.5 } });
    expect(result.imdbRating).toBe(7.5);
  });

  test("ignores zero/negative/non-finite ratings", () => {
    expect(normalizeCard({ vote_average: 0 }).tmdbRating).toBeUndefined();
    expect(normalizeCard({ vote_average: -1 }).tmdbRating).toBeUndefined();
    expect(normalizeCard({ vote_average: NaN }).tmdbRating).toBeUndefined();
    expect(normalizeCard({ vote_average: Infinity }).tmdbRating).toBeUndefined();
  });

  test("returns empty slug for null/undefined", () => {
    expect(normalizeCard({}).slug).toBe("");
    expect(normalizeCard({ slug: null }).slug).toBe("");
  });

  test("uses _id as slug fallback", () => {
    expect(normalizeCard({ _id: "abc123" }).slug).toBe("abc123");
  });

  test("extracts category as label text from array", () => {
    const result = normalizeCard({
      category: [{ name: "Action" }, { name: "Drama" }],
    });
    expect(result.category).toBe("Action, Drama");
  });

  test("extracts category as label text from string", () => {
    const result = normalizeCard({ category: "Thriller" });
    expect(result.category).toBe("Thriller");
  });

  test("returns undefined for empty category", () => {
    expect(normalizeCard({ category: [] }).category).toBeUndefined();
    expect(normalizeCard({ category: "" }).category).toBeUndefined();
  });

  test("extracts country label", () => {
    const result = normalizeCard({
      country: [{ name: "Hàn Quốc" }],
    });
    expect(result.country).toBe("Hàn Quốc");
  });

  test("preserves pre-signed image URLs without modification", () => {
    const signed = "https://img.bluesia.net/i/m/abc123.webp?url=upstream&sig=v2.xyz";
    const result = normalizeCard({ thumb_url: signed });
    expect(result.thumb).toBe(signed);
  });

  test("handles TMDB id from nested object", () => {
    const result = normalizeCard({ tmdb: { id: 12345, type: "movie" } });
    expect(result.tmdb?.id).toBe(12345);
    expect(result.tmdb?.type).toBe("movie");
  });

  test("handles IMDb string id", () => {
    const result = normalizeCard({ imdb: { id: "tt1234567" } });
    expect(result.imdb?.id).toBe("tt1234567");
  });

  test("handles missing imdb/tmdb gracefully", () => {
    const result = normalizeCard({ name: "Basic" });
    expect(result.tmdb?.vote_average).toBeUndefined();
    expect(result.imdb?.rating).toBeUndefined();
  });

  test("maps MDBList critic and audience percentages including zero", () => {
    const result = normalizeCard({ rotten: { tomatometer: 0, audience: "87" } });
    expect(result.tomatometer).toBe(0);
    expect(result.audienceScore).toBe(87);
  });

  test("rejects invalid MDBList percentages", () => {
    const result = normalizeCard({ rotten: { tomatometer: 101, audience: "  " } });
    expect(result.tomatometer).toBeUndefined();
    expect(result.audienceScore).toBeUndefined();
  });
});

describe("normalizeCard sortRating", () => {
  test("keeps a valid sort_rating", () => {
    expect(normalizeCard({ slug: "a", sort_rating: { source: "imdb", value: 8.7 } }).sortRating).toEqual({ source: "imdb", value: 8.7 });
    expect(normalizeCard({ slug: "a", sort_rating: { source: "tmdb", value: 9 } }).sortRating).toEqual({ source: "tmdb", value: 9 });
  });
  test("drops invalid or missing sort_rating", () => {
    for (const sort_rating of [undefined, null, { source: "rt", value: 8 }, { source: "imdb", value: "8" }, { source: "imdb", value: 0 }, { source: "imdb", value: 11 }, { source: "tmdb", value: Number.NaN }]) {
      expect(normalizeCard({ slug: "a", sort_rating }).sortRating).toBeUndefined();
    }
  });
});

describe("toCardView", () => {
  const full = normalizeCard({
    name: "Phim A",
    origin_name: "Movie A",
    slug: "phim-a",
    thumb_url: "https://img.test/i/m/a.webp",
    poster_url: "https://img.test/i/d/a.webp",
    year: 2026,
    quality: "FHD",
    lang: "Vietsub",
    type: "single",
    status: "completed",
    episode_current: "Full",
    time: "98 phút",
    tmdb: { id: 7, type: "movie", vote_average: 7.3, vote_count: 175 },
    imdb: { id: "tt1", vote_average: 8.1, vote_count: 900 },
    rotten: { tomatometer: 0, audience: 88 },
    category: [{ name: "Hành Động" }],
    country: [{ name: "Anh" }],
    content: "Tóm tắt",
    sort_rating: { source: "imdb", value: 8.1 },
  });

  test("keeps exactly the fields MovieCard reads, with the same values", () => {
    expect(toCardView(full)).toEqual({
      name: "Phim A",
      slug: "phim-a",
      thumb: "https://img.test/i/m/a.webp",
      poster: "https://img.test/i/d/a.webp",
      year: 2026,
      quality: "FHD",
      episodeCurrent: "Full",
      imdbRating: 8.1,
      tomatometer: 0,
      audienceScore: 88,
      sortRating: { source: "imdb", value: 8.1 },
    });
  });

  test("imdbRating carries the same value normalizeCard puts in imdb.rating", () => {
    expect(full.imdb?.rating).toBe(full.imdbRating);
    expect(normalizeCard({ slug: "b", imdb: { rating: 6.4 } }).imdbRating).toBe(6.4);
  });

  test("leaves absent fields out instead of setting them to undefined", () => {
    const view = toCardView(normalizeCard({ name: "B", slug: "b" }));
    expect(Object.keys(view).sort()).toEqual(["name", "poster", "slug", "thumb"]);
    expect(Object.values(view)).not.toContain(undefined);
  });

  test("never adds a field the source card lacks and does not touch the source", () => {
    const before = structuredClone(full);
    const view = toCardView(full);
    for (const key of Object.keys(view)) expect(full).toHaveProperty(key);
    expect(full).toEqual(before);
  });

  test("toCardViews keeps order and stops at the limit", () => {
    const cards = ["a", "b", "c"].map((slug) => normalizeCard({ name: slug, slug }));
    expect(toCardViews(cards, 2).map((card) => card.slug)).toEqual(["a", "b"]);
    expect(toCardViews(cards).map((card) => card.slug)).toEqual(["a", "b", "c"]);
    expect(cards).toHaveLength(3);
  });
});
