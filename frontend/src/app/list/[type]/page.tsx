import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { MovieCard } from "@/components/MovieCard";
import { Pagination } from "@/components/Pagination";
import { getListServer } from "@/lib/catalog-server";
import { createReturnToPath, listPageHref, listSortFromQuery, normalizePage } from "@/lib/navigation";

// Không có loading.tsx nên trang render chặn (preload ảnh LCP luôn ở <head>, không khung xương); instant = false chỉ tắt kiểm tra instant-navigation. Status vẫn 200: infra/CLOUDFLARE.md.
export const instant = false;

type Params = Promise<{ type: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

// Posters that load eagerly at high priority: the top row on a phone.
const LIST_PRIORITY_CARDS = 2;

const typeTitles: Record<string, string> = {
  "phim-moi-cap-nhat": "Mới cập nhật",
  "phim-le": "Phim lẻ",
  "phim-bo": "Phim bộ",
  "tv-shows": "TV Shows",
  "hoat-hinh": "Hoạt hình"
};

// `type` comes from the URL: only own keys, so `constructor`/`__proto__` get the generic title.
function typeTitle(type: string): string | undefined {
  return Object.hasOwn(typeTitles, type) ? typeTitles[type] : undefined;
}

function first(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}

export async function generateMetadata({ params, searchParams }: { params: Params; searchParams: SearchParams }): Promise<Metadata> {
  const { type } = await params;
  const query = await searchParams;
  const title = typeTitle(type) || "Danh sách phim";
  const sort = listSortFromQuery(type, first(query.sort));
  return { title: sort ? `${title} điểm cao — Blueflare` : `${title} — Blueflare`, description: `Khám phá ${title.toLowerCase()} trên Blueflare.` };
}

export default async function ListPage({ params, searchParams }: { params: Params; searchParams: SearchParams }) {
  await connection();
  const { type } = await params;
  const query = await searchParams;
  const page = normalizePage(first(query.page));
  // The list knows two modes, newest (default) and ?sort=rating; there are no
  // country/category filters, so any other parameter is ignored.
  const sort = listSortFromQuery(type, first(query.sort));
  const currentSearch = new URLSearchParams();
  if (sort) currentSearch.set("sort", sort);
  if (page > 1) currentSearch.set("page", String(page));
  const data = await getListServer(type, page, { sort });
  if (!data) notFound();
  const returnTo = createReturnToPath(`/list/${type}`, currentSearch.toString()) || `/list/${type}`;
  const heading = typeTitle(type) || data.title;
  const gridLabel = sort ? `${heading}, xếp theo điểm` : heading;
  const sortable = listSortFromQuery(type, "rating") === "rating";

  function listHref(nextPage: number) {
    return listPageHref(type, nextPage, { sort });
  }

  return (
    <div className="bf-content-width pb-10 pt-24 md:pt-28">
      <header className="bf-page-gutter">
        <h1 className="text-[32px] font-black tracking-tight text-chalk-white sm:text-[44px]">{heading}</h1>
        {sortable ? (
          <nav aria-label="Sắp xếp" className="mt-4 flex flex-wrap items-center gap-2">
            <a href={`/list/${type}`} className="bf-tag bf-tag-outline" aria-current={sort ? undefined : "true"}>Mới cập nhật</a>
            <a href={`/list/${type}?sort=rating`} className="bf-tag bf-tag-outline" aria-current={sort ? "true" : undefined}>Điểm cao</a>
          </nav>
        ) : null}
      </header>

      <section className="bf-page-gutter mt-7 grid grid-cols-2 gap-x-3 gap-y-7 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7" aria-label={gridLabel}>
        {/* The first two posters fill the top row on a phone and are the page's
            LCP; lazy they start only after layout, behind every other request. */}
        {data.items.map((movie, index) => <MovieCard key={movie.slug} movie={movie} headingLevel={2} navSourceKey={type} returnTo={returnTo} priority={index < LIST_PRIORITY_CARDS} />)}
      </section>

      {!data.items.length ? <p className="bf-page-gutter mt-12 text-body text-silver">Chưa có dữ liệu cho danh mục này.</p> : null}
      <Pagination currentPage={Math.min(data.page || page, data.totalPages || page)} totalPages={data.totalPages} buildUrl={(nextPage) => listHref(nextPage)} />
    </div>
  );
}
