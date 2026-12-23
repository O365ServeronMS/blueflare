/**
 * Catalog API client (browser-safe).
 *
 * All catalog data and pre-signed images are served by the VPS Blueflare Docker
 * API at `img.bluesia.net/api/*`. This module fetches those payloads client-side
 * and maps them to the app's `MovieCard` shape.
 *
 * The frontend does NO image signing and NO direct provider metadata calls:
 * `thumb_url` (pre-signed `/i/m/…` portrait) and `poster_url` (pre-signed
 * `/i/d/…` landscape) arrive ready to render. The shared image cache is keyed
 * only by `sha256(upstreamUrl)+variant`, so phim.bluesia.net and film.bluesia.net
 * reuse the exact same `/m` and `/d` objects.
 */
import type { CardView, HomePayload, ListPayload, MovieCard, ReviewSummary } from "@/lib/types";
import { normalizePage } from "@/lib/navigation";

export const CATALOG_BASE = "https://img.bluesia.net";
type RawItem = Record<string, any>;

const cache = new Map<string, { data: unknown; time: number }>();
const CACHE_TTL = 5 * 60 * 1000;

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const noStore = init?.cache === "no-store";
  if (!noStore) {
    const entry = cache.get(url);
    if (entry && Date.now() - entry.time < CACHE_TTL) return entry.data as T;
  }
  const res = await fetch(url, { headers: { Accept: "application/json" }, ...init });
  if (!res.ok) throw new Error(`Catalog API ${res.status}: ${url}`);
  const data = (await res.json()) as T;
  if (!noStore) cache.set(url, { data, time: Date.now() });
  return data;
}

function num(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function percentage(value: unknown) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string" && !value.trim()) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;
}

function labelText(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return value.map((label) => label?.name).filter(Boolean).join(", ") || undefined;
  }
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Map a canonical catalog-api item with pre-signed images to a MovieCard. */
function sortRating(raw: any): MovieCard["sortRating"] {
  const source = raw?.source;
  const value = raw?.value;
  if (source !== "imdb" && source !== "tmdb") return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 10) return undefined;
  return { source, value };
}

export function normalizeCard(raw: RawItem): MovieCard {
  const tmdbRating = num(raw?.vote_average) ?? num(raw?.tmdb?.vote_average);
  const imdbRating = num(raw?.imdb?.vote_average) ?? num(raw?.imdb?.rating);
  return {
    name: raw?.name || raw?.origin_name || "Không rõ tên",
    originName: raw?.origin_name || undefined,
    slug: raw?.slug || raw?._id || "",
    // Pre-signed: thumb_url = portrait (/i/m/), poster_url = landscape (/i/d/).
    thumb: raw?.thumb_url || raw?.poster_url || "",
    poster: raw?.poster_url || raw?.thumb_url || "",
    year: raw?.year || undefined,
    quality: raw?.quality || undefined,
    lang: raw?.lang || undefined,
    type: raw?.type || undefined,
    status: raw?.status || undefined,
    episodeCurrent: raw?.episode_current || undefined,
    time: raw?.time || undefined,
    imdbRating,
    tmdbRating,
    tmdb: {
      id: raw?.tmdb?.id ?? undefined,
      type: raw?.tmdb?.type || undefined,
      vote_average: tmdbRating,
      vote_count: num(raw?.tmdb?.vote_count)
    },
    imdb: {
      id: raw?.imdb?.id ? String(raw.imdb.id) : undefined,
      rating: imdbRating,
      vote_count: num(raw?.imdb?.vote_count)
    },
    tomatometer: percentage(raw?.rotten?.tomatometer),
    audienceScore: percentage(raw?.rotten?.audience),
    country: labelText(raw?.country),
    category: labelText(raw?.category),
    content: typeof raw?.content === "string" && raw.content.trim() ? raw.content : undefined,
    sortRating: sortRating(raw?.sort_rating)
  };
}

const CARD_VIEW_OPTIONAL = ["year", "quality", "episodeCurrent", "imdbRating", "tomatometer", "audienceScore", "sortRating"] as const satisfies readonly (keyof CardView)[];

/**
 * Display-only copy of a card for a client rail (see `CardView`). Absent fields
 * are left out rather than set to undefined, which the RSC payload would spell
 * out as "$undefined". Never pass the result to anything that stores a card.
 */
export function toCardView(card: MovieCard): CardView {
  const view: CardView = { name: card.name, slug: card.slug, thumb: card.thumb, poster: card.poster };
  for (const key of CARD_VIEW_OPTIONAL) {
    if (card[key] !== undefined) Object.assign(view, { [key]: card[key] });
  }
  return view;
}

/** The first `limit` cards as `CardView`s: a rail never shows more than its limit. */
export function toCardViews(cards: readonly MovieCard[], limit = cards.length): CardView[] {
  return cards.slice(0, limit).map(toCardView);
}

function listData(payload: any) {
  const data = payload?.data || payload;
  const items = data?.items || data?.movies || payload?.items || [];
  const pagination = data?.params?.pagination || data?.pagination || payload?.pagination || {};
  return { items: Array.isArray(items) ? items : [], pagination, data };
}

function listPayload(payload: any, fallbackTitle: string, page: number): ListPayload {
  const { items, pagination, data } = listData(payload);
  const totalItems = Number(pagination?.totalItems || 0);
  const perPage = Number(pagination?.totalItemsPerPage || 24);
  const computedTotalPages = totalItems > 0 && perPage > 0 ? Math.ceil(totalItems / perPage) : 0;
  return {
    title: data?.titlePage || fallbackTitle,
    items: items.map(normalizeCard).filter((movie: MovieCard) => movie.slug),
    page: Number(pagination?.currentPage || page),
    totalPages: Number(pagination?.totalPages || pagination?.total_pages || computedTotalPages) || undefined
  };
}

export async function getList(type: string, page = 1): Promise<ListPayload> {
  const safePage = normalizePage(page);
  const payload = await fetchJson(`${CATALOG_BASE}/api/list?type=${encodeURIComponent(type)}&page=${safePage}`);
  return listPayload(payload, "Danh sách phim", safePage);
}

export async function searchMovies(keyword: string, page = 1): Promise<ListPayload> {
  const q = keyword.trim();
  const safePage = normalizePage(page);
  if (!q) return { title: "Tìm kiếm", items: [], page: safePage };
  const payload = await fetchJson(
    `${CATALOG_BASE}/api/search?keyword=${encodeURIComponent(q)}&page=${safePage}`,
    { cache: "no-store" }
  );
  const result = listPayload(payload, `Tìm kiếm: ${q}`, safePage);
  return { ...result, title: `Tìm kiếm: ${q}` };
}

export async function getHome(): Promise<HomePayload> {
  const data = await fetchJson<any>(`${CATALOG_BASE}/api/home-data`);
  const hero = (Array.isArray(data?.heroMovies) ? data.heroMovies : []).map(normalizeCard);
  const section = (raw: any, title: string, href: string) => ({
    title,
    href,
    items: (Array.isArray(raw?.items) ? raw.items : []).map(normalizeCard) as MovieCard[]
  });
  return {
    hero,
    sections: [
      section(data?.newMovies, "Phim mới cập nhật", "/list/phim-moi-cap-nhat"),
      section(data?.phimLe, "Phim lẻ", "/list/phim-le"),
      section(data?.phimBo, "Phim bộ", "/list/phim-bo"),
      section(data?.hoatHinh, "Hoạt hình", "/list/hoat-hinh")
    ].filter((entry) => entry.items.length)
  };
}

const textItems = (value: unknown) =>
  (Array.isArray(value) ? value : []).filter((item): item is string => typeof item === "string" && item.trim() !== "");

export function normalizeReviewSummary(raw: any): ReviewSummary | null {
  const why = typeof raw?.why === "string" ? raw.why.trim() : "";
  if (!why) return null;
  const rated = Number.isInteger(raw.level) && raw.level >= 1 && raw.level <= 5 && typeof raw.label === "string" && raw.label !== "";
  return {
    level: rated ? raw.level : null,
    label: rated ? raw.label : null,
    why,
    watchIf: textItems(raw.watchIf),
    skipIf: textItems(raw.skipIf),
    knowBefore: typeof raw.knowBefore === "string" && raw.knowBefore.trim() ? raw.knowBefore.trim() : null
  };
}
