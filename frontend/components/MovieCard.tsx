import { Play } from "lucide-react";
import type { CardView } from "@/lib/types";
import { hrefWithReturnTo } from "@/lib/navigation";
import { getDisplayRating } from "@/lib/utils";
import { ScoreBadges } from "@/components/ScoreBadges";

const LOCAL_IMAGE_PLACEHOLDER = "/image-placeholder.svg";

function validHttpImage(value?: string) {
  if (!value) return "";
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : "";
  } catch {
    return "";
  }
}

function movieStatus(movie: CardView) {
  const episode = String(movie.episodeCurrent || "").trim();
  if (/trailer/i.test(episode)) return "TRAILER";
  const episodeMatch = episode.match(/t(?:ập|ap)\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (episodeMatch) return `TẬP ${episodeMatch[1]}`;
  return /(?:^|\b)(?:f?hd)(?:\b|$)/i.test(String(movie.quality || "")) ? "HD" : "";
}

export function MovieCard({
  movie,
  compact = false,
  headingLevel = 3,
  priority = false,
  navSourceKey = "",
  returnTo = "",
  variant = "poster",
  rank,
  badge,
  href
}: {
  /** Only the displayed fields; a full MovieCard fits too (see `CardView`). */
  movie: CardView;
  compact?: boolean;
  headingLevel?: 2 | 3;
  priority?: boolean;
  navSourceKey?: string;
  returnTo?: string;
  variant?: "poster" | "landscape";
  /** Trending position; renders the Top-10 numeral inside the poster. */
  rank?: number;
  /** Small label on the poster corner, e.g. the last watched episode. */
  badge?: string;
  /** Overrides the detail link (e.g. jump to a specific episode). */
  href?: string;
}) {
  const portrait = validHttpImage(movie.thumb);
  const landscape = validHttpImage(movie.poster);
  const primaryUrl = variant === "landscape" ? landscape || portrait : portrait || landscape;
  const fallbackUrl = variant === "landscape" ? portrait : landscape;
  const imageSrc = primaryUrl || LOCAL_IMAGE_PLACEHOLDER;
  // Spread rather than `fetchPriority={undefined}`: a server-rendered grid would
  // otherwise send `"fetchPriority":"$undefined"` per card in the RSC payload.
  const priorityHint = priority ? { fetchPriority: "high" as const } : {};
  const displayRating = getDisplayRating(movie);
  const status = movieStatus(movie);
  const sortRating = movie.sortRating;
  const ratingLabel = sortRating ? (
    <span className="font-bold text-luxury-gold">
      {sortRating.value.toFixed(1)}
      <span className="ml-1 font-medium text-silver">{sortRating.source === "imdb" ? "IMDb" : "TMDB"}</span>
    </span>
  ) : displayRating ? (
    <span className="font-bold text-luxury-gold">{displayRating.score.toFixed(1)}</span>
  ) : null;
  const detailHref = href || hrefWithReturnTo(`/movie/${movie.slug}`, returnTo, navSourceKey);
  const Title = headingLevel === 2 ? "h2" : "h3";

  if (variant === "landscape") {
    return (
      <a href={detailHref} className="bf-media-card group block min-w-0 rounded" aria-label={`Xem chi tiết ${movie.name}`}>
        <article className="relative aspect-video overflow-hidden rounded bg-graphite">
          <img
            src={imageSrc}
            alt={movie.name}
            width={640}
            height={360}
            loading={priority ? "eager" : "lazy"}
            {...priorityHint}
            decoding="async"
            data-movie-poster
            data-fallback-src={fallbackUrl || undefined}
            data-original-src={primaryUrl || undefined}
            data-placeholder-src={LOCAL_IMAGE_PLACEHOLDER}
            className="h-full w-full object-cover"
          />
          <span className="bf-card-vignette absolute inset-0 opacity-80 transition-opacity group-hover:opacity-100" aria-hidden="true" />
          <div className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-3 p-3">
            <div className="min-w-0">
              <Title className="line-clamp-1 text-body font-bold leading-tight text-chalk-white">{movie.name}</Title>
              <p className="mt-1 flex items-center gap-2 text-micro text-silver">
                <ScoreBadges movie={movie} className="!text-micro" reserveSpace={false} />
                {movie.year ? <span>{movie.year}</span> : null}
                {status ? <span>{status}</span> : null}
                {ratingLabel}
              </p>
            </div>
            <span className="hidden h-9 w-9 shrink-0 place-items-center rounded-full bg-netflix-red text-chalk-white transition group-hover:grid group-focus-visible:grid">
              <Play className="ml-0.5 h-4 w-4 fill-current" aria-hidden="true" />
            </span>
          </div>
        </article>
      </a>
    );
  }

  return (
    <a href={detailHref} className="bf-media-card group block min-w-0">
      <article>
        <div className="bf-poster-frame relative aspect-[2/3] overflow-hidden rounded bg-graphite">
          <img
            src={imageSrc}
            alt={movie.name}
            width={400}
            height={600}
            loading={priority ? "eager" : "lazy"}
            {...priorityHint}
            decoding="async"
            data-movie-poster
            data-fallback-src={fallbackUrl || undefined}
            data-original-src={primaryUrl || undefined}
            data-placeholder-src={LOCAL_IMAGE_PLACEHOLDER}
            className="h-full w-full object-cover"
          />
          {rank ? (
            <span className="bf-rank pointer-events-none absolute bottom-0 left-1 z-10" aria-hidden="true">{rank}</span>
          ) : null}
          {badge ? (
            <span className="pointer-events-none absolute bottom-2 left-2 z-10 rounded bg-black/75 px-2 py-0.5 text-micro font-bold text-chalk-white">{badge}</span>
          ) : null}
        </div>
        <Title className={compact ? "mt-2 line-clamp-1 text-control font-medium text-chalk-white" : "mt-2 line-clamp-1 text-body font-medium text-chalk-white"}>{movie.name}</Title>
        <p className="bf-card-meta">
          {/* On a score-sorted list the sort key leads, so a narrow card never hides it. */}
          {sortRating ? ratingLabel : null}
          <ScoreBadges movie={movie} className="!text-caption" reserveSpace={false} />
          {sortRating ? null : ratingLabel}
          {status ? <span>{status}</span> : null}
          {movie.year ? <span>{movie.year}</span> : null}
        </p>
      </article>
    </a>
  );
}
