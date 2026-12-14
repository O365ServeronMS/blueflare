import type { Metadata } from "next";
import { connection } from "next/server";
import { MovieCard } from "@/components/MovieCard";
import { Pagination } from "@/components/Pagination";
import { getListServer } from "@/lib/catalog-server";
import { createReturnToPath, listPageHref, listSortFromQuery, normalizePage } from "@/lib/navigation";

type Params = Promise<{ type: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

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

function cleanFilter(value: string | string[] | undefined) {
  const slug = first(value).trim().toLowerCase();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? slug : "";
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
  const sort = listSortFromQuery(type, first(query.sort));
  const country = sort ? "" : cleanFilter(query.country);
  const category = sort || country ? "" : cleanFilter(query.category);
  const currentSearch = new URLSearchParams();
  if (sort) currentSearch.set("sort", "rating");
  else if (country) currentSearch.set("country", country);
  else if (category) currentSearch.set("category", category);
  if (page > 1) currentSearch.set("page", String(page));
  const data = await getListServer(type, page, { country, category, sort });
  const returnTo = createReturnToPath(`/list/${type}`, currentSearch.toString()) || `/list/${type}`;
  // The heading names the catalog and nothing else. An active filter is a
  // separate, removable control — folding it into the h1 with a middle dot
  // turned the title into a breadcrumb, and printed the raw slug at that.
  const activeFilter = country || category;
  // Khi có bộ lọc, `data.title` là tên bộ lọc chứ không phải tên danh mục, nên
  // tiêu đề phải lấy từ typeTitles trước và chỉ rơi về data.title khi không lọc.
  const heading = typeTitle(type) || (activeFilter ? "Danh sách phim" : data.title);
  const activeFilterLabel = activeFilter ? (data.title || activeFilter) : "";
  const gridLabel = sort
    ? `${heading}, xếp theo điểm`
    : activeFilter ? `${heading}, lọc theo ${activeFilterLabel}` : heading;
  const sortable = listSortFromQuery(type, "rating") === "rating";

  function listHref(nextPage: number, nextCountry = country, nextCategory = category) {
    return listPageHref(type, nextPage, { sort, country: nextCountry, category: nextCategory });
  }

  const newestHref = sort ? `/list/${type}` : listHref(1);

  return (
    <div className="bf-content-width pb-10 pt-24 md:pt-28">
      <header className="bf-page-gutter">
        <h1 className="text-[32px] font-black tracking-tight text-chalk-white sm:text-[44px]">{heading}</h1>
        {sortable ? (
          <nav aria-label="Sắp xếp" className="mt-4 flex flex-wrap items-center gap-2">
            <a href={newestHref} className="bf-tag bf-tag-outline" aria-current={sort ? undefined : "true"}>Mới cập nhật</a>
            <a href={`/list/${type}?sort=rating`} className="bf-tag bf-tag-outline" aria-current={sort ? "true" : undefined}>Điểm cao</a>
          </nav>
        ) : null}
        {sort ? <p className="mt-3 text-caption text-silver">Xếp theo điểm IMDb (thiếu thì TMDB), có tính số lượt đánh giá.</p> : null}
        {activeFilter ? (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <span className="bf-tag bf-tag-outline" aria-current="true">{activeFilterLabel}</span>
            <a href={listHref(1, "", "")} className="text-caption font-bold text-chalk-white transition-colors hover:text-netflix-red">Xóa bộ lọc</a>
          </div>
        ) : null}
      </header>

      <section className="bf-page-gutter mt-7 grid grid-cols-2 gap-x-3 gap-y-7 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7" aria-label={gridLabel}>
        {data.items.map((movie) => <MovieCard key={movie.slug} movie={movie} headingLevel={2} navSourceKey={type} returnTo={returnTo} />)}
      </section>

      {!data.items.length ? <p className="bf-page-gutter mt-12 text-body text-silver">Chưa có dữ liệu cho danh mục này.</p> : null}
      <Pagination currentPage={Math.min(data.page || page, data.totalPages || page)} totalPages={data.totalPages} buildUrl={(nextPage) => listHref(nextPage)} />
    </div>
  );
}
