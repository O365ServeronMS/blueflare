import { afterEach, describe, expect, test, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";

vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("next/server", () => ({ connection: vi.fn(async () => undefined) }));

const { default: HomePage } = await import("./page");
const { HeroSlider } = await import("@/components/HeroSlider");
const { SectionRow } = await import("@/components/SectionRow");
const { normalizeCard, toCardViews } = await import("@/lib/catalog");

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

/** Elements of `type` in a tree returned by a server component (child components are not called). */
function findAll(node: ReactNode, type: unknown, out: Element[] = []): Element[] {
  if (Array.isArray(node)) node.forEach((child) => findAll(child, type, out));
  else if (isValidElement(node)) {
    const element = node as Element;
    if (element.type === type) out.push(element);
    findAll(element.props.children, type, out);
  }
  return out;
}

function raw(slug: string, extra: Record<string, unknown> = {}) {
  return {
    name: `Phim ${slug}`,
    origin_name: `Movie ${slug}`,
    slug,
    thumb_url: `https://img.test/i/m/${slug}.webp`,
    poster_url: `https://img.test/i/d/${slug}.webp`,
    year: 2026,
    quality: "FHD",
    lang: "Vietsub",
    type: "single",
    status: "completed",
    episode_current: "Full",
    time: "98 phút",
    tmdb: { id: 7, type: "movie", vote_average: 7.3, vote_count: 175 },
    imdb: { id: "tt1", vote_average: 8.1 },
    rotten: { tomatometer: 91, audience: 64 },
    category: [{ name: "Hành Động" }],
    country: [{ name: "Anh" }],
    ...extra
  };
}

const many = (prefix: string, count: number, extra: Record<string, unknown> = {}) =>
  Array.from({ length: count }, (_, index) => raw(`${prefix}-${index}`, extra));

const homeData = {
  heroMovies: [
    ...many("hero", 25, { content: "Tóm tắt dài của phim nổi bật." }),
    raw("hero-no-image", { thumb_url: "", poster_url: "" }),
    raw("", { content: "không có slug" })
  ],
  newMovies: { items: many("new", 24) },
  phimLe: { items: many("le", 16) },
  phimBo: { items: many("bo", 16) },
  hoatHinh: { items: many("hh", 16) }
};

async function renderHome() {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(homeData), { status: 200 })));
  return HomePage();
}

afterEach(() => vi.unstubAllGlobals());

describe("home page props", () => {
  test("HeroSlider gets the full normalized hero cards: its favorite button stores them", async () => {
    const tree = await renderHome();
    const [hero] = findAll(tree, HeroSlider);
    const expected = homeData.heroMovies.slice(0, 25).map(normalizeCard).slice(0, 24);
    expect(hero.props.items).toEqual(expected);
    // Frozen shape: synopsis, ids and labels all still there.
    const first = (hero.props.items as ReturnType<typeof normalizeCard>[])[0];
    expect(first.content).toBe("Tóm tắt dài của phim nổi bật.");
    expect(first.tmdb).toEqual({ id: 7, type: "movie", vote_average: 7.3, vote_count: 175 });
    expect(Object.keys(first).sort()).toEqual(Object.keys(normalizeCard(homeData.heroMovies[0])).sort());
  });

  test("the trending rail reuses the hero array itself, so the RSC payload sends a reference", async () => {
    const tree = await renderHome();
    const [hero] = findAll(tree, HeroSlider);
    const rails = findAll(tree, SectionRow);
    expect(rails[0].props.title).toBe("Phim đang được xem nhiều");
    expect(rails[0].props.items).toBe(hero.props.items);
  });

  test("section rails get display-only cards, cut to the rail limit", async () => {
    const tree = await renderHome();
    const rails = findAll(tree, SectionRow).slice(1);
    expect(rails.map((rail) => [rail.props.title, rail.props.itemLimit, (rail.props.items as unknown[]).length])).toEqual([
      ["Phim mới cập nhật", 24, 24],
      ["Phim lẻ", 12, 12],
      ["Phim bộ", 12, 12],
      ["Hoạt hình", 12, 12]
    ]);
    const sources = [homeData.newMovies, homeData.phimLe, homeData.phimBo, homeData.hoatHinh];
    rails.forEach((rail, index) => {
      expect(rail.props.items).toEqual(toCardViews(sources[index].items.map(normalizeCard), rail.props.itemLimit as number));
    });
    // The trending rail and the first section fill the first screens; the three after defer their cards.
    expect(findAll(tree, SectionRow).map((rail) => Boolean(rail.props.deferCards))).toEqual([false, false, true, true, true]);
    const card = (rails[1].props.items as Record<string, unknown>[])[0];
    for (const dropped of ["originName", "content", "tmdb", "imdb", "lang", "type", "status", "time", "country", "category", "tmdbRating"]) {
      expect(card).not.toHaveProperty(dropped);
    }
  });
});
