"use client";

import { KeyboardEvent, RefObject, TouchEvent, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Info, Plus, Play } from "lucide-react";
import { ExpandableSynopsis } from "@/components/ExpandableSynopsis";
import { useFavoriteToggle } from "@/components/LocalMovieActions";
import type { MovieCard } from "@/lib/types";
import { hrefWithReturnTo } from "@/lib/navigation";
import { getDisplayRating } from "@/lib/utils";
import { ScoreBadges } from "@/components/ScoreBadges";

const SLIDE_INTERVAL_MS = 7000;
// The next backdrop is fetched and decoded this long before its slide shows,
// so the swap never fades in a half-loaded image.
const PRELOAD_LEAD_MS = 2000;
// A backdrop that never finishes loading must not freeze the hero: past this
// much extra wait the slide changes anyway (the fallback handler covers a
// broken image).
const PRELOAD_MAX_WAIT_MS = 3000;
// Without any interaction, rotation starts this long after `load` plus an idle
// period. Lab tools (Lighthouse, Cloudflare Synthetic Monitoring) record the
// load until the network settles; a slide change inside that window re-paints
// the largest image and inflates Speed Index (with a request that never ended,
// the trace ran to Lighthouse's 45 s cap and Speed Index read 12-25 s). 30 s
// also covers a trace held open ~25 s by one stalled poster download.
export const AUTOPLAY_IDLE_DELAY_MS = 30_000;
const AUTOPLAY_INTERACTION_EVENTS = ["pointerdown", "pointermove", "keydown", "touchstart", "wheel", "scroll"] as const;
const EMPTY_MOVIE: MovieCard = { name: "", slug: "", poster: "", thumb: "" };

function prefersReducedMotion() {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function preloadImage(src: string): Promise<void> {
  const image = new Image();
  image.decoding = "async";
  image.src = src;
  // A broken image still advances; the global fallback handler swaps its src.
  return image.decode().catch(() => undefined);
}

/**
 * True once rotation may start: the first user interaction, or a long quiet
 * period after the page has loaded. Never true under reduced motion.
 */
function useAutoplayArmed(enabled: boolean) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!enabled || armed || prefersReducedMotion()) return;
    let timer: number | undefined;
    let idle: number | undefined;
    const arm = () => setArmed(true);
    const startCountdown = () => {
      timer = window.setTimeout(arm, AUTOPLAY_IDLE_DELAY_MS);
    };
    const afterLoad = () => {
      if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(startCountdown, { timeout: 5000 });
      else startCountdown();
    };
    for (const name of AUTOPLAY_INTERACTION_EVENTS) window.addEventListener(name, arm, { passive: true });
    if (document.readyState === "complete") afterLoad();
    else window.addEventListener("load", afterLoad);
    return () => {
      for (const name of AUTOPLAY_INTERACTION_EVENTS) window.removeEventListener(name, arm);
      window.removeEventListener("load", afterLoad);
      if (timer !== undefined) window.clearTimeout(timer);
      if (idle !== undefined && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idle);
    };
  }, [enabled, armed]);
  return armed;
}

/** False while the tab is hidden or the element is scrolled out of view. */
function useOnScreen(ref: RefObject<HTMLElement | null>) {
  const [inView, setInView] = useState(true);
  const [pageVisible, setPageVisible] = useState(true);
  useEffect(() => {
    const syncVisibility = () => setPageVisible(document.visibilityState !== "hidden");
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    const element = ref.current;
    const observer = element && typeof IntersectionObserver === "function"
      ? new IntersectionObserver(([entry]) => setInView(entry.isIntersecting))
      : null;
    if (element) observer?.observe(element);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      observer?.disconnect();
    };
  }, [ref]);
  return inView && pageVisible;
}

export function HeroSlider({ items }: { items: MovieCard[] }) {
  const slides = useMemo(
    () => [...items]
      .filter((movie) => movie.slug && (movie.poster || movie.thumb))
      .slice(0, 24),
    [items]
  );
  const [activeSlug, setActiveSlug] = useState<string | null>(null);
  const [interactionTick, setInteractionTick] = useState(0);
  const [synopsisExpanded, setSynopsisExpanded] = useState(false);
  // WCAG 2.2.2 needs a way to stop content that auto-updates for longer than
  // 5s. Pointer hover covers the mouse, and focus (the shell is tabbable for
  // its arrow-key handler) covers the keyboard, so both routes can hold a
  // slide still without a separate pause control competing with the CTAs.
  const [interactionPaused, setInteractionPaused] = useState(false);
  // Khởi tạo lười từ slides[0]: đó luôn là slide hiển thị ở lần render đầu
  // (activeSlug bắt đầu là null nên visibleIndex rơi về 0). Nếu để mảng rỗng
  // và chỉ nạp qua effect, SSR sẽ không in ảnh nào — mất hẳn ảnh eager cho LCP.
  const [imageStack, setImageStack] = useState<string[]>(() => {
    const first = slides[0];
    if (!first) return [];
    const src = first.poster || first.thumb;
    return src ? [src] : [];
  });
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const shellRef = useRef<HTMLElement>(null);
  const autoplayArmed = useAutoplayArmed(slides.length > 1);
  const onScreen = useOnScreen(shellRef);

  useEffect(() => {
    if (!slides.length) return;
    if (!activeSlug || !slides.some((movie) => movie.slug === activeSlug)) setActiveSlug(slides[0].slug);
  }, [activeSlug, slides]);

  const visibleIndex = Math.max(0, slides.findIndex((movie) => movie.slug === activeSlug));

  // Rotation pauses while a synopsis is expanded so the text cannot slide out
  // from under someone who is reading it, and while nobody can see the hero.
  // Each step loads only the next backdrop, PRELOAD_LEAD_MS before it shows.
  const rotating = autoplayArmed && onScreen && slides.length > 1 && !synopsisExpanded && !interactionPaused;
  useEffect(() => {
    if (!rotating) return;
    const next = slides[(visibleIndex + 1) % slides.length];
    let cancelled = false;
    let loaded = false;
    let due = false;
    const advance = () => {
      if (!cancelled) setActiveSlug(next.slug);
    };
    const ready = () => {
      if (loaded) return;
      loaded = true;
      if (due) advance();
    };
    let giveUpTimer: number | undefined;
    const preloadTimer = window.setTimeout(() => {
      giveUpTimer = window.setTimeout(ready, PRELOAD_LEAD_MS + PRELOAD_MAX_WAIT_MS);
      void preloadImage(next.poster || next.thumb).then(ready);
    }, SLIDE_INTERVAL_MS - PRELOAD_LEAD_MS);
    const advanceTimer = window.setTimeout(() => {
      due = true;
      if (loaded) advance();
    }, SLIDE_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(preloadTimer);
      window.clearTimeout(advanceTimer);
      if (giveUpTimer !== undefined) window.clearTimeout(giveUpTimer);
    };
  }, [rotating, slides, visibleIndex, interactionTick]);

  const active = slides[visibleIndex];
  // `active` là undefined khi slides rỗng, nên phải guard: dòng này chạy trước
  // early return để effect crossfade bên dưới đọc được.
  const heroImage = active ? active.poster || active.thumb : "";

  // Giữ ảnh đang đi ra thêm một nhịp để lần đổi slide đọc ra là hoà hình chứ
  // không phải nháy đen. Tối đa 2 lớp cùng lúc.
  useEffect(() => {
    if (!heroImage) return;
    setImageStack((current) => {
      const top = current[current.length - 1];
      if (top === heroImage) return current;
      return top ? [top, heroImage] : [heroImage];
    });
  }, [heroImage]);

  const { isFavorite, toggle: toggleFavorite } = useFavoriteToggle(active || EMPTY_MOVIE);

  if (!slides.length) return null;
  const displayRating = getDisplayRating(active);
  const detailHref = hrefWithReturnTo(`/movie/${active.slug}`, "/", "home");
  const playHref = hrefWithReturnTo(`/movie/${active.slug}?play=1#player`, "/", "home");
  const heroTitle = active.originName || active.name;

  function move(direction: -1 | 1) {
    if (slides.length <= 1) return;
    setActiveSlug(slides[(visibleIndex + direction + slides.length) % slides.length].slug);
    setInteractionTick((current) => current + 1);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    move(event.key === "ArrowLeft" ? -1 : 1);
  }

  function handleTouchStart(event: TouchEvent<HTMLElement>) {
    const touch = event.touches[0];
    touchStart.current = { x: touch.clientX, y: touch.clientY };
  }

  function handleTouchEnd(event: TouchEvent<HTMLElement>) {
    const start = touchStart.current;
    touchStart.current = null;
    if (!start) return;
    const touch = event.changedTouches[0];
    const deltaX = touch.clientX - start.x;
    const deltaY = touch.clientY - start.y;
    if (Math.abs(deltaX) >= 48 && Math.abs(deltaX) > Math.abs(deltaY) * 1.2) move(deltaX < 0 ? 1 : -1);
  }

  return (
    <section
      ref={shellRef}
      className="bf-hero-shell relative h-[72vh] min-h-[520px] max-h-[880px] overflow-hidden bg-deep-space md:h-[78vh]"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      onMouseEnter={() => setInteractionPaused(true)}
      onMouseLeave={() => setInteractionPaused(false)}
      onFocus={() => setInteractionPaused(true)}
      onBlur={() => setInteractionPaused(false)}
      aria-roledescription="carousel"
      aria-label="Nội dung nổi bật"
    >
      {imageStack.map((src, index) => (
        <img
          key={src}
          src={src}
          alt=""
          width={1280}
          height={720}
          loading={imageStack.length === 1 ? "eager" : "lazy"}
          fetchPriority={imageStack.length === 1 ? "high" : "auto"}
          decoding="async"
          className={index === imageStack.length - 1 ? "bf-hero-layer is-active" : "bf-hero-layer"}
          data-movie-poster
          data-fallback-src={active.thumb || undefined}
          data-original-src={src}
          data-placeholder-src="/image-placeholder.svg"
        />
      ))}
      <div className="bf-hero-overlay absolute inset-0" />

      <div className="bf-content-width bf-page-gutter relative z-10 flex h-full flex-col items-start justify-end pb-8 md:justify-center md:pb-14 md:pt-16">
        <div className="max-w-[34rem]">
          <h1 className="max-w-[12ch] text-[34px] font-black leading-[0.98] tracking-[-0.035em] text-chalk-white sm:text-[46px] md:text-[56px] lg:text-[64px]">
            {heroTitle}
          </h1>
          <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-control font-medium text-chalk-white">
            <ScoreBadges movie={active} className="!text-control" reserveSpace={false} />
            {displayRating ? <span className="font-bold text-luxury-gold">{displayRating.text}</span> : null}
            {active.year ? <span>{active.year}</span> : null}
            {active.quality ? <span>{active.quality}</span> : null}
            {active.episodeCurrent ? <span className="text-silver">{active.episodeCurrent}</span> : null}
          </div>
          <ExpandableSynopsis
            text={active.content}
            className="mt-4 max-w-[32rem]"
            copyClassName="text-body leading-6 text-silver"
            resetKey={active.slug}
            onExpandedChange={setSynopsisExpanded}
          />

          <div className="mt-6 flex flex-wrap items-center gap-3">
            <a href={playHref} className="bf-play-cta flex-1 basis-0 md:flex-none">
              <Play className="h-5 w-5 fill-current" aria-hidden="true" />
              Phát
            </a>
            <a href={detailHref} className="bf-secondary-cta flex-1 basis-0 md:flex-none">
              <Info className="h-5 w-5" aria-hidden="true" />
              Thông tin khác
            </a>
            <button
              type="button"
              onClick={toggleFavorite}
              className="bf-icon-cta"
              aria-pressed={isFavorite}
              aria-label={isFavorite ? `Bỏ ${heroTitle} khỏi danh sách` : `Thêm ${heroTitle} vào danh sách`}
            >
              {isFavorite ? <Check className="h-5 w-5" aria-hidden="true" /> : <Plus className="h-5 w-5" aria-hidden="true" />}
            </button>
          </div>
        </div>
      </div>

      {slides.length > 1 ? (
        <>
          <div className="absolute bottom-24 right-[var(--bf-page-gutter)] z-20 hidden items-center gap-3 text-micro font-bold tracking-[0.14em] text-chalk-white md:flex" aria-label="Vị trí nội dung nổi bật">
            <span className="h-px w-10 bg-white/35" aria-hidden="true" />
            <span>{String(visibleIndex + 1).padStart(2, "0")} / {String(slides.length).padStart(2, "0")}</span>
          </div>
          <button type="button" aria-label="Nội dung trước" onClick={() => move(-1)} className="absolute left-2 top-1/2 z-20 hidden h-16 w-10 -translate-y-1/2 place-items-center bg-black/35 text-chalk-white transition hover:bg-black/70 md:grid">
            <ChevronLeft className="h-7 w-7" />
          </button>
          <button type="button" aria-label="Nội dung tiếp theo" onClick={() => move(1)} className="absolute right-2 top-1/2 z-20 hidden h-16 w-10 -translate-y-1/2 place-items-center bg-black/35 text-chalk-white transition hover:bg-black/70 md:grid">
            <ChevronRight className="h-7 w-7" />
          </button>
        </>
      ) : null}
    </section>
  );
}
