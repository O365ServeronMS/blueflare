import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { Play } from "lucide-react";
import { CastStrip } from "@/components/CastStrip";
import { ExpandableSynopsis } from "@/components/ExpandableSynopsis";
import { MovieActions } from "@/components/LocalMovieActions";
import { MoviePlayer } from "@/components/MoviePlayer";
import { LastWatchedBadge } from "@/components/LastWatchedBadge";
import { ReviewVerdict } from "@/components/ReviewVerdict";
import { RecommendationRail } from "@/components/RecommendationRail";
import { getMovieServer, getRecommendationsServer } from "@/lib/catalog-server";
import { episodeWatchKey, findEpisodeByWatchKey, resolveServerIndex } from "@/lib/episodes";
import { fallbackReturnToForSource, hrefWithReturnTo, inferNavSourceFromMovie, returnToFromSearchParams } from "@/lib/navigation";
import { getDisplayRating, stripHtml } from "@/lib/utils";
import { ScoreBadges } from "@/components/ScoreBadges";
import type { MovieCard } from "@/lib/types";
import { heroImage } from "@/lib/hero-image";

// Không có loading.tsx nên trang render chặn (preload ảnh LCP luôn ở <head>, không khung xương); instant = false chỉ tắt kiểm tra instant-navigation. Status vẫn 200: infra/CLOUDFLARE.md.
export const instant = false;

type Params = Promise<{ slug: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function first(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}

function toMovieCard(movie: NonNullable<Awaited<ReturnType<typeof getMovieServer>>>): MovieCard {
  return {
    name: movie.name,
    originName: movie.originName,
    slug: movie.slug,
    poster: movie.poster,
    thumb: movie.thumb,
    year: movie.year,
    quality: movie.quality,
    lang: movie.lang,
    type: movie.type,
    status: movie.status,
    episodeCurrent: movie.episodeCurrent,
    time: movie.time,
    imdbRating: movie.imdbRating,
    tmdbRating: movie.tmdbRating,
    tmdb: movie.tmdb,
    imdb: movie.imdb,
    tomatometer: movie.tomatometer,
    audienceScore: movie.audienceScore,
    country: movie.country,
    category: movie.category
  };
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  try {
    const movie = await getMovieServer((await params).slug);
    if (!movie) return { title: "Không tìm thấy phim — Blueflare" };
    return {
      title: `${movie.name} — Blueflare`,
      description: stripHtml(movie.content) || `Xem ${movie.name} trên Blueflare.`,
      openGraph: { title: movie.name, description: stripHtml(movie.content) || undefined, images: movie.poster ? [movie.poster] : undefined }
    };
  } catch {
    return { title: "Blueflare" };
  }
}

export default async function MoviePage({ params, searchParams }: { params: Params; searchParams: SearchParams }) {
  await connection();
  const { slug } = await params;
  // Started before the movie is awaited so both API calls overlap; the `.catch` is attached at
  // creation so a rejection is never unhandled, even when the page then calls notFound().
  const prefetchedRecommendations = getRecommendationsServer(slug).catch(() => [] as MovieCard[]);
  const query = await searchParams;
  const movie = await getMovieServer(slug);
  if (!movie) notFound();
  // An alias resolves to another canonical slug, and /api/recommendations matches canonical slugs only.
  const recommendations = movie.slug === slug.trim()
    ? prefetchedRecommendations
    : getRecommendationsServer(movie.slug).catch(() => [] as MovieCard[]);

  const urlParams = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) urlParams.set(key, first(value));
  }
  // Server resolution: `sn` (server name) wins, then an explicit `server` index, then
  // the first server that contains `ep` (links from History carry only `ep`).
  const serverName = urlParams.get("sn") || "";
  const serverParam = urlParams.get("server");
  const nameIndex = serverName ? movie.episodes.findIndex((item) => item.serverName === serverName) : -1;
  const requestedServer = Number(serverParam || "0");
  const serverIndex = nameIndex >= 0
    ? nameIndex
    : serverParam !== null
      ? (Number.isInteger(requestedServer) && requestedServer >= 0 ? requestedServer : 0)
      : resolveServerIndex(movie.episodes, undefined, urlParams.get("ep") || undefined);
  const playable = movie.episodes.some((item) => item.serverData.some((entry) => entry.linkEmbed || entry.linkM3u8));
  const server = movie.episodes[serverIndex] || movie.episodes[0];
  const episode = findEpisodeByWatchKey(server, urlParams.get("ep") || undefined);
  const activeEpisodeKey = episode ? episodeWatchKey(episode, server?.serverData.indexOf(episode) ?? 0) : "";
  const navSource = returnToFromSearchParams(urlParams) ? undefined : inferNavSourceFromMovie(movie);
  const returnTo = returnToFromSearchParams(urlParams) || fallbackReturnToForSource(navSource);
  const movieCard = toMovieCard(movie);
  const displayRating = getDisplayRating(movie);
  const backdrop = heroImage(movie);
  const playerHref = hrefWithReturnTo(`/movie/${movie.slug}?server=${serverIndex}&ep=${encodeURIComponent(activeEpisodeKey)}&play=1#player`, returnTo, navSource);


  return (
    <article className="pb-10">
      <section className="bf-detail-shell relative min-h-[74vh] overflow-hidden bg-deep-space md:min-h-[78vh]">
        {backdrop.src ? <img src={backdrop.src} srcSet={backdrop.srcSet} sizes={backdrop.sizes} alt="" width={1280} height={720} loading="eager" fetchPriority="high" decoding="async" className="absolute inset-0 h-full w-full object-cover" /> : null}
        <div className="bf-detail-overlay absolute inset-0" />
        <div className="bf-detail-content bf-content-width bf-page-gutter relative z-10 flex min-h-[74vh] flex-col justify-end pb-16 pt-24 md:min-h-[78vh] md:pb-24">
          <div className="max-w-[42rem]">
            {/* The 13ch display measure ran a long name (61 live titles are over 80 chars) to ~10 lines and
                pushed Play below the fold: long names get a smaller, wider setting, every name at most 4 lines.
                The clamp hides overflow, so the padding keeps g/ệ/ạ of the last line and the margin gives it back;
                not on a name long enough to be cut, whose hidden fifth line would show in it. */}
            <h1
              title={movie.name}
              className={`${movie.name.length > 36 ? "max-w-[22ch] text-[26px] leading-[1.05] sm:text-[34px] md:text-[40px] lg:text-[46px]" : "max-w-[13ch] text-[34px] leading-[0.98] sm:text-[46px] md:text-[56px] lg:text-[64px]"} ${movie.name.length > 75 ? "" : "-mb-[0.16em] pb-[0.16em]"} line-clamp-4 font-black tracking-[-0.035em] text-white`}
            >
              {movie.name}
            </h1>
            {movie.originName && movie.originName !== movie.name ? <p title={movie.originName} className="mt-3 line-clamp-2 text-body font-medium text-silver">{movie.originName}</p> : null}
            <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-control font-medium text-white">
              <ScoreBadges movie={movie} className="!text-control" reserveSpace={false} />
              {movie.reviewSummary?.label ? <span className="font-bold">{movie.reviewSummary.label}</span> : null}
              {displayRating ? <span className="font-bold text-luxury-gold">{displayRating.text}</span> : null}
              {movie.year ? <span>{movie.year}</span> : null}
              {movie.quality ? <span>{movie.quality}</span> : null}
              {movie.time ? <span>{movie.time}</span> : null}
              {movie.episodeCurrent ? <span className="text-silver">{movie.episodeCurrent}</span> : null}
            </div>
            <ExpandableSynopsis
              text={movie.content || "Thông tin nội dung đang được cập nhật."}
              className="mt-4 max-w-2xl"
              copyClassName="text-body leading-6 text-silver"
            />
            <div className="bf-hero-actions mt-6 flex flex-wrap items-center gap-3">
              {playable
                ? <a href={playerHref} className="bf-play-cta"><Play className="h-5 w-5 fill-current" aria-hidden="true" />Phát</a>
                : <p className="flex min-h-12 items-center text-body font-bold text-silver">Chưa có nguồn phim</p>}
              <MovieActions movie={movieCard} />
            </div>
          </div>
        </div>
      </section>

      <ReviewVerdict summary={movie.reviewSummary} />

      {playable ? (
        <section id="player" className="bf-content-width bf-page-gutter scroll-mt-16 pt-4">
          <MoviePlayer
            embedSrc={episode?.linkEmbed}
            episodeKey={activeEpisodeKey}
            episodeLabel={`${server?.serverName || "Server"} · ${episode?.name || "Tập phim"}`}
            episodeName={episode?.name}
            hlsSrc={episode?.linkM3u8}
            initialOpen={urlParams.get("play") === "1"}
            movie={movieCard}
            poster={movie.thumb || movie.poster}
            serverName={server?.serverName}
            title={`${movie.name} - ${episode?.name || "Tập phim"}`}
          />
        </section>
      ) : null}

      <div className="bf-content-width bf-page-gutter">
        {playable ? (
          <section className="mt-10" aria-labelledby="episodes-heading">
            <h2 id="episodes-heading" className="text-heading font-bold text-white">Chọn nguồn Phát</h2>
            <div className="mt-5 space-y-5">
              {movie.episodes.map((episodeServer, episodeServerIndex) => <div key={`srv-${episodeServerIndex}`}><h3 className="mb-2 text-control font-bold text-silver">{episodeServer.serverName}</h3><div className="no-scrollbar flex gap-2 overflow-x-auto pb-2">{episodeServer.serverData.map((item, itemIndex) => { const itemKey = episodeWatchKey(item, itemIndex); const active = episodeServerIndex === serverIndex && itemKey === activeEpisodeKey; const href = hrefWithReturnTo(`/movie/${movie.slug}?server=${episodeServerIndex}&ep=${encodeURIComponent(itemKey)}&play=1#player`, returnTo, navSource); return <a key={`${episodeServerIndex}-${itemKey}`} href={href} aria-current={active ? "true" : undefined} className={active ? "min-w-12 shrink-0 rounded bg-netflix-red px-3 py-2.5 text-center text-control font-bold text-white" : "min-w-12 shrink-0 rounded bg-graphite px-3 py-2.5 text-center text-control font-bold text-silver transition hover:bg-charcoal hover:text-white"}>{item.name || itemIndex + 1}<LastWatchedBadge slug={movie.slug} serverName={episodeServer.serverName} episodeKey={itemKey} /></a>; })}</div></div>)}
            </div>
          </section>
        ) : null}
        <CastStrip cast={movie.people?.cast || []} directors={movie.people?.directors || []} returnTo={returnTo} navSource={navSource} />
      </div>

      <Suspense fallback={null}>
        <RecommendationRail items={recommendations} returnTo={returnTo} />
      </Suspense>
    </article>
  );
}
