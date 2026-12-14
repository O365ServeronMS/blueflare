import { cacheLife, cacheTag } from "next/cache";
import { normalizedEpisodeName, normalizedEpisodeSlug } from "@/lib/episodes";
import { normalizeCard, normalizeReviews } from "@/lib/catalog";
import { listSortFromQuery, normalizePage } from "@/lib/navigation";
import type { EpisodeServer, HomePayload, ListPayload, MovieCard, MovieDetail, PersonCredit, PersonPayload } from "@/lib/types";

const INTERNAL_CATALOG_BASE = (process.env.INTERNAL_CATALOG_URL || process.env.CATALOG_BASE_URL || "https://img.bluesia.net").replace(/\/$/, "");

export class CatalogHttpError extends Error {
  constructor(readonly status: number, readonly path: string) {
    super(`Catalog API ${status}: ${path}`);
    this.name = "CatalogHttpError";
  }
}

async function catalogResponse(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${INTERNAL_CATALOG_BASE}${path}`, {
    ...init,
    headers: { Accept: "application/json", ...(init?.headers || {}) }
  });
}

async function fetchCatalog<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await catalogResponse(path, init);
  if (!response.ok) throw new CatalogHttpError(response.status, path);
  return response.json() as Promise<T>;
}

// null on 404, CatalogHttpError on any other non-ok status.
async function fetchCatalogOrNull<T>(path: string, init?: RequestInit): Promise<T | null> {
  const response = await catalogResponse(path, init);
  if (response.status === 404) return null;
  if (!response.ok) throw new CatalogHttpError(response.status, path);
  return response.json() as Promise<T>;
}

function listData(payload: any) {
  const data = payload?.data || payload;
  const items = data?.items || data?.movies || payload?.items || [];
  const pagination = data?.params?.pagination || data?.pagination || payload?.pagination || {};
  return { items: Array.isArray(items) ? items : [], pagination, data };
}

function toListPayload(payload: any, fallbackTitle: string, page: number): ListPayload {
  const { items, pagination, data } = listData(payload);
  const totalItems = Number(pagination?.totalItems || 0);
  const perPage = Number(pagination?.totalItemsPerPage || 24);
  const computedTotalPages = totalItems > 0 && perPage > 0 ? Math.ceil(totalItems / perPage) : 0;
  return {
    title: data?.titlePage || fallbackTitle,
    items: items.map(normalizeCard).filter((movie) => movie.slug),
    page: Number(pagination?.currentPage || page),
    totalPages: Number(pagination?.totalPages || pagination?.total_pages || computedTotalPages) || undefined,
    totalItems: totalItems || undefined
  };
}

function labelText(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.map((label) => label?.name).filter(Boolean).join(", ") || undefined;
  return typeof value === "string" && value.trim() ? value : undefined;
}

function detailLabels(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((label) => label && label.name && label.slug)
    .map((label) => ({ id: label.id || label._id || undefined, name: label.name, slug: label.slug }));
}

function creditList(value: unknown): PersonCredit[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => entry && entry.name && entry.slug)
    .map((entry) => ({
      name: String(entry.name),
      slug: String(entry.slug),
      character: entry.character || undefined,
      photo: entry.photo || undefined
    }));
}

export async function getHomeServer(): Promise<HomePayload> {
  "use cache";
  cacheLife({ stale: 300, revalidate: 300, expire: 86400 });
  cacheTag("home");
  const data = await fetchCatalog<any>("/api/home-data");
  const section = (raw: any, title: string, href: string) => ({
    title,
    href,
    items: (Array.isArray(raw?.items) ? raw.items : []).map(normalizeCard)
  });
  return {
    hero: (Array.isArray(data?.heroMovies) ? data.heroMovies : []).map(normalizeCard),
    sections: [
      section(data?.newMovies, "Phim mới cập nhật", "/list/phim-moi-cap-nhat"),
      section(data?.phimLe, "Phim lẻ", "/list/phim-le"),
      section(data?.phimBo, "Phim bộ", "/list/phim-bo"),
      section(data?.hoatHinh, "Hoạt hình", "/list/hoat-hinh")
    ].filter((entry) => entry.items.length)
  };
}

export async function getListServer(type: string, page = 1, filters?: { country?: string; category?: string; sort?: string }): Promise<ListPayload> {
  "use cache";
  const safePage = normalizePage(page);
  const sort = listSortFromQuery(type, filters?.sort);
  // Sort mode ignores country/category (data, tags and links).
  const country = sort ? "" : String(filters?.country || "").trim().toLowerCase();
  const category = sort ? "" : String(filters?.category || "").trim().toLowerCase();
  cacheLife({ stale: 300, revalidate: 300, expire: 86400 });
  const tags = ["list", `list:${type}`, `page:${safePage}`];
  if (country) tags.push(`country:${country}`);
  if (category) tags.push(`category:${category}`);
  cacheTag(...tags);
  const params = new URLSearchParams({ type, page: String(safePage) });
  if (sort) params.set("sort", sort);
  const path = country
    ? `/api/country?slug=${encodeURIComponent(country)}&page=${safePage}`
    : category
      ? `/api/genre?slug=${encodeURIComponent(category)}&page=${safePage}`
      : `/api/list?${params.toString()}`;
  return toListPayload(await fetchCatalog(path), "Danh sách phim", safePage);
}

export async function searchServer(keyword: string, page = 1): Promise<ListPayload> {
  const query = String(keyword || "").trim();
  const safePage = normalizePage(page);
  if (!query) return { title: "Tìm kiếm", items: [], page: safePage };
  return toListPayload(
    await fetchCatalog(`/api/search?keyword=${encodeURIComponent(query)}&page=${safePage}`, { cache: "no-store" }),
    `Tìm kiếm: ${query}`,
    safePage
  );
}

export async function getMovieServer(slug: string): Promise<MovieDetail | null> {
  "use cache";
  const safeSlug = String(slug || "").trim();
  cacheTag(`movie:${safeSlug}`);
  // 5xx/network errors throw before cacheLife, so they are never cached. A 404 is
  // returned as null (not thrown: error classes may not survive "use cache").
  const payload = await fetchCatalogOrNull<any>(`/api/movie/${encodeURIComponent(safeSlug)}`);
  if (!payload) {
    cacheLife({ stale: 60, revalidate: 60, expire: 300 });
    return null;
  }
  cacheLife({ stale: 900, revalidate: 900, expire: 86400 });
  const movieRaw = payload?.movie || payload?.data?.item || payload?.data?.movie || {};
  const episodesRaw = payload?.episodes || movieRaw?.episodes || payload?.data?.episodes || [];
  const episodes: EpisodeServer[] = (Array.isArray(episodesRaw) ? episodesRaw : [])
    .map((server: any) => ({
      serverName: server?.server_name || server?.serverName || "Server",
      serverData: (server?.server_data || server?.serverData || []).map((episode: any, index: number) => ({
        name: normalizedEpisodeName(episode, index),
        slug: normalizedEpisodeSlug(episode, index),
        filename: episode?.filename || undefined,
        linkEmbed: episode?.link_embed || episode?.linkEmbed || undefined,
        linkM3u8: episode?.link_m3u8 || episode?.linkM3u8 || undefined
      }))
    }))
    .filter((server: EpisodeServer) => server.serverData.length);
  return {
    ...normalizeCard(movieRaw),
    content: movieRaw?.content || movieRaw?.description || undefined,
    actor: Array.isArray(movieRaw?.actor) ? movieRaw.actor.filter(Boolean) : [],
    director: Array.isArray(movieRaw?.director) ? movieRaw.director.filter(Boolean) : [],
    people: {
      cast: creditList(movieRaw?.people?.cast),
      directors: creditList(movieRaw?.people?.directors)
    },
    reviews: normalizeReviews(movieRaw?.reviews),
    reviewCount: Math.max(0, Number(movieRaw?.reviewCount) || 0),
    episodeTotal: movieRaw?.episode_total || movieRaw?.episodeTotal || undefined,
    categoryList: detailLabels(movieRaw?.category),
    countryList: detailLabels(movieRaw?.country),
    episodes
  };
}

export async function getRecommendationsServer(slug: string): Promise<MovieCard[]> {
  "use cache";
  const safeSlug = String(slug || "").trim();
  cacheLife({ stale: 900, revalidate: 3600, expire: 86400 });
  // Same tag as the detail page, so a changed title refreshes its rail too.
  cacheTag(`movie:${safeSlug}`);
  const payload = await fetchCatalog<any>(`/api/recommendations/${encodeURIComponent(safeSlug)}`);
  const items = Array.isArray(payload?.items) ? payload.items : [];
  return items.map(normalizeCard).filter((movie: MovieCard) => movie.slug);
}

export async function getPersonServer(slug: string, page = 1, role = "all"): Promise<PersonPayload | null> {
  "use cache";
  const safeSlug = String(slug || "").trim();
  const safePage = normalizePage(page);
  const safeRole = role === "cast" || role === "director" ? role : "all";
  cacheTag(`person:${safeSlug}`, `page:${safePage}`);
  const payload = await fetchCatalogOrNull<any>(
    `/api/person/${encodeURIComponent(safeSlug)}?page=${safePage}&role=${safeRole}`
  );
  if (!payload) {
    cacheLife({ stale: 60, revalidate: 60, expire: 300 });
    return null;
  }
  cacheLife({ stale: 900, revalidate: 3600, expire: 86400 });
  const list = toListPayload(payload, "Người", safePage);
  const person = payload?.data?.person || {};
  return {
    ...list,
    person: {
      name: String(person?.name || list.title || ""),
      slug: String(person?.slug || safeSlug),
      photo: person?.photo || undefined
    }
  };
}
