import { afterEach, describe, expect, test, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";

vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("next/server", () => ({ connection: vi.fn(async () => undefined) }));

const { default: MoviePage } = await import("./page");
const { MovieActions } = await import("@/components/LocalMovieActions");
const { MoviePlayer } = await import("@/components/MoviePlayer");
const { normalizeCard } = await import("@/lib/catalog");

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

function findAll(node: ReactNode, type: unknown, out: Element[] = []): Element[] {
  if (Array.isArray(node)) node.forEach((child) => findAll(child, type, out));
  else if (isValidElement(node)) {
    const element = node as Element;
    if (element.type === type) out.push(element);
    findAll(element.props.children, type, out);
  }
  return out;
}

const rawMovie = {
  name: "Phát Bắn Cuối",
  origin_name: "One Last Shot",
  slug: "one-last-shot",
  thumb_url: "https://img.test/i/m/a.webp",
  poster_url: "https://img.test/i/d/a.webp",
  year: 2026,
  quality: "FHD",
  lang: "Vietsub",
  type: "single",
  status: "completed",
  episode_current: "Full",
  time: "98 phút",
  tmdb: { id: "1607127", type: "movie", vote_average: 7.3, vote_count: 175 },
  imdb: { id: "tt37971717", vote_average: 6.9, vote_count: 1200 },
  rotten: { tomatometer: 100, audience: 72 },
  category: [{ name: "Hành Động", slug: "hanh-dong" }, { name: "Tâm Lý", slug: "tam-ly" }],
  country: [{ name: "Anh", slug: "anh" }],
  content: "<p>Đặc nhiệm hải quân Jake Harris được triệu tập trở lại.</p>",
  people: { cast: [{ name: "Scott Adkins", slug: "scott-adkins-78110" }], directors: [] },
  reviewSummary: null
};

const payload = {
  movie: rawMovie,
  episodes: [{ server_name: "KKPhim · Vietsub", server_data: [{ name: "Full", slug: "full", link_m3u8: "https://cdn.test/a.m3u8", link_embed: "https://player.test/?url=a" }] }]
};

async function renderMovie(episodes: unknown[] = payload.episodes, query: Record<string, string> = {}) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ...payload, episodes }), { status: 200 })));
  return MoviePage({ params: Promise.resolve({ slug: "one-last-shot" }), searchParams: Promise.resolve(query) });
}

afterEach(() => vi.unstubAllGlobals());

describe("movie page stored card", () => {
  // MovieActions (favorites, "Lưu lịch sử") and MoviePlayer (history on Play, WatchRecorder)
  // write this object to localStorage and the account card cache. Its shape is frozen.
  const frozen = {
    name: "Phát Bắn Cuối",
    originName: "One Last Shot",
    slug: "one-last-shot",
    poster: "https://img.test/i/d/a.webp",
    thumb: "https://img.test/i/m/a.webp",
    year: 2026,
    quality: "FHD",
    lang: "Vietsub",
    type: "single",
    status: "completed",
    episodeCurrent: "Full",
    time: "98 phút",
    imdbRating: 6.9,
    tmdbRating: 7.3,
    tmdb: { id: "1607127", type: "movie", vote_average: 7.3, vote_count: 175 },
    imdb: { id: "tt37971717", rating: 6.9, vote_count: 1200 },
    tomatometer: 100,
    audienceScore: 72,
    country: "Anh",
    category: "Hành Động, Tâm Lý"
  };

  test("MovieActions gets the frozen card shape", async () => {
    const [actions] = findAll(await renderMovie(), MovieActions);
    expect(actions.props.movie).toStrictEqual(frozen);
  });

  test("the frozen card is the normalized card minus the synopsis", async () => {
    const [actions] = findAll(await renderMovie(), MovieActions);
    const { content, sortRating, ...card } = normalizeCard(rawMovie);
    expect(content).toBeTruthy();
    expect(sortRating).toBeUndefined();
    expect(actions.props.movie).toStrictEqual(card);
  });

  test("MoviePlayer gets the very same card object", async () => {
    const tree = await renderMovie();
    const [actions] = findAll(tree, MovieActions);
    const [player] = findAll(tree, MoviePlayer);
    expect(player.props.movie).toBe(actions.props.movie);
  });
});

describe("movie page without a source", () => {
  const playLinks = (tree: ReactNode) => findAll(tree, "a").filter((link) => String(link.props.href).includes("play=1"));
  const label = (tree: ReactNode) => findAll(tree, "p").filter((p) => p.props.children === "Chưa có nguồn phim");

  test("a playable title has the play button and the player, not the label", async () => {
    const tree = await renderMovie();
    expect(playLinks(tree).length).toBeGreaterThan(0);
    expect(findAll(tree, MoviePlayer)).toHaveLength(1);
    expect(label(tree)).toHaveLength(0);
  });

  test.each([
    ["no episode", []],
    ["an episode without links (trailer rows)", [{ server_name: "KKPhim", server_data: [{ name: "", slug: "", link_m3u8: "", link_embed: "" }] }]]
  ])("%s: the label replaces the button, and ?play=1 opens no player", async (_name, episodes) => {
    const tree = await renderMovie(episodes, { play: "1" });
    expect(label(tree)).toHaveLength(1);
    expect(playLinks(tree)).toHaveLength(0);
    expect(findAll(tree, MoviePlayer)).toHaveLength(0);
    expect(findAll(tree, MovieActions)).toHaveLength(1);
  });
});
