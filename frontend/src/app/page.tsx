import { connection } from "next/server";
import { HeroSlider } from "@/components/HeroSlider";
import { SectionRow } from "@/components/SectionRow";
import { toCardViews } from "@/lib/catalog";
import { getHomeServer } from "@/lib/catalog-server";
import { readFrontendFeatures } from "@/lib/features";

// Không có loading.tsx nên trang render chặn (preload ảnh LCP luôn ở <head>, không khung xương); instant = false chỉ tắt kiểm tra instant-navigation. Status vẫn 200: infra/CLOUDFLARE.md.
export const instant = false;

export const metadata = {
  title: "Blueflare — Xem phim online",
  description: "Khám phá phim lẻ, phim bộ, TV Shows và hoạt hình trên Blueflare."
};

export default async function HomePage() {
  await connection();
  const home = await getHomeServer();
  const features = readFrontendFeatures();
  // Same up-to-24-item shortlist the hero slider rotates through — the
  // trending row below reuses it as-is instead of fetching or rendering
  // anything new. Both get the very same full cards: the hero's favorite button
  // stores the card it is given (synopsis included), and passing the same array
  // twice costs nothing, since the RSC payload sends the second one as a reference.
  const heroItems = home.hero.filter((movie) => movie.slug && (movie.poster || movie.thumb)).slice(0, 24);
  return (
    <>
      {features.heroSlider ? <HeroSlider items={heroItems} /> : null}
      <div className="pb-6">
        {heroItems.length ? (
          <SectionRow
            title="Phim đang được xem nhiều"
            href="/list/phim-moi-cap-nhat"
            items={heroItems}
            returnTo="/"
            spotlight
            ranked
            itemLimit={heroItems.length}
            slideDurationMs={features.railSlideDurationMs}
          />
        ) : null}
        {home.sections.map((section, index) => {
          // Chỉ rail đầu nằm trong tầm nhìn ban đầu. Rail sau cắt còn 12: người
          // cuộn tới cuối rail sẽ bấm tiêu đề để mở trang danh mục đầy đủ, nên
          // thẻ thứ 13 trở đi gần như không được nhìn tới mà vẫn tốn HTML.
          const itemLimit = index === 0
            ? (section.href === "/list/phim-moi-cap-nhat" ? 24 : features.homeSectionLimit)
            : 12;
          return (
            <SectionRow
              key={section.href || index}
              title={section.title}
              href={section.href}
              // Cắt sẵn ở server và chỉ gửi trường MovieCard hiển thị: thẻ thừa
              // và trường thừa vẫn nằm trong RSC payload dù không được render.
              items={toCardViews(section.items, itemLimit)}
              returnTo="/"
              spotlight={index === 0 && !heroItems.length}
              // Only the hero, the trending rail and this first section fill the
              // first screens; the rails after it render their cards near the viewport.
              deferCards={index > 0}
              itemLimit={itemLimit}
              slideDurationMs={features.railSlideDurationMs}
            />
          );
        })}
      </div>
    </>
  );
}
