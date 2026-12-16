# Blueflare UI v2

Owns: the visual direction, tokens, layout and motion rules. Not here: data, cache and playback rules
([CLAUDE.md](CLAUDE.md)). Token values: `design/`.

## Contents

- [Product direction](#product-direction)
- [Token model](#token-model)
- [Component hierarchy](#component-hierarchy)
- [Home architecture](#home-architecture)
- [Media behavior](#media-behavior)
- [Detail and playback](#detail-and-playback)
- [Search and lists](#search-and-lists)
- [Responsive rules](#responsive-rules)
- [Interaction and motion](#interaction-and-motion)
- [Accessibility](#accessibility)
- [Image and LCP strategy](#image-and-lcp-strategy)
- [Performance budget](#performance-budget)

## Product direction

Blueflare is a premium cinematic discovery surface. Content is the interface, pure black is the stage, artwork supplies nearly all color, and `#e4312a` is reserved for the brand, active indicators, and primary playback actions. The visual language is dense, compact, and confident rather than decorative.

## Token model

- Canvas: `#000000`.
- Primary text: `#ffffff`; secondary text: `#b3b3b3`; quiet text: `#808080`.
- Surfaces: `#2d2d2d` and `#414141`, used only where controls require separation.
- Accent: `#e4312a`, restricted to brand, active state, and primary playback urgency.
- Typography: Be Vietnam Pro. One family, 400/500/700/900. Not a variable font — weights are loaded explicitly.
- Spacing: 4px base scale from the root token source.
- Radius: 4px controls, 8px compact media, 16px only for large feature surfaces.
- Elevation: image overlap, scale, opacity, and surface contrast; no traditional card shadows.

## Component hierarchy

```text
BaseLayout
├── GlobalNav
│   ├── Brand
│   ├── DesktopLinks
│   ├── SearchOverlay
│   └── MobileMenu
├── RouteContent
│   ├── Home
│   │   ├── CinematicHero
│   │   └── ContentRail[]
│   │       ├── RailControls
│   │       └── MediaCard[]
│   ├── CatalogList
│   │   ├── PageHeading
│   │   ├── FilterStrip
│   │   ├── MediaGrid
│   │   └── Pagination
│   ├── MovieDetail
│   │   ├── DetailHero
│   │   ├── MoviePlayer
│   │   ├── EpisodeSelector
│   │   ├── EditorialMetadata
│   │   └── RelatedRail
│   └── Search / LocalLibrary / Login / Signup / Error
└── GlobalFooter
```

## Home architecture

The fixed navigation begins transparent and becomes near-black after scroll. The hero occupies roughly 74–82vh on desktop and 64–72vh on mobile, with a full-bleed backdrop, left and bottom fades, a short metadata row, two actions, and a restrained synopsis. The first rail overlaps the hero fade slightly. All sections after the hero are horizontal native-scroll rails, not fixed grids. Desktop exposes about five to six landscape cards; mobile exposes roughly 2.2 cards to signal continuation.

## Media behavior

- API image field naming is counter-intuitive: `poster_url` is the landscape `d` variant (1280x720) and `thumb_url` is the portrait `m` variant (480x720) (`backend/src/viewmodels.js`).
- Home rails use landscape `poster_url` (`d`) backdrops in 16:9 frames when available.
- Catalog, search, favorites, and history use 2:3 `thumb_url` (`m`) posters.
- Poster cards carry only the Top-10 numeral over the artwork; status, ratings and year share one meta line below the title.
- Desktop hover scales inside an overlay layer without changing document flow; keyboard focus reveals the same treatment.
- Rail arrows use native `scrollBy`; touch remains native horizontal swipe.
- Every media frame has an intrinsic ratio and a controlled fallback.

## Detail and playback

The detail route opens on a full-width backdrop that fades into black. Title, critical metadata, overview, and the Play action remain above the fold. The player expands below the hero and keeps the existing two-step no-autoplay contract. Episodes are grouped by server in compact horizontal selectors instead of a wall of bordered cards. Credits and secondary data follow as quiet editorial copy. Recommendations reuse the home rail.

TMDB user reviews sit in a block below the cast (hidden when a title has none):

- Heading with the review count.
- Two-column grid of text cards: author initial in a circle (never an avatar image, so the two-variant image rule holds), rating, date, body clamped to 4 lines with "Đọc tiếp", and a "Xem trên TMDB" link.
- A "Xem thêm đánh giá" button loads 2 more at a time (`PAGE_SIZE` in `components/ReviewList.tsx`; page 1 arrives with the detail payload).
- Reviews flagged as spoilers sort first and carry a red "Spoiler" label; they are deliberately not blurred or collapsed (product decision).

## Search and lists

Search can be opened from the global navigation and keeps the existing dedicated route. Suggestions are poster-led and keyboard accessible. Empty search states link back into discovery. Lists use a wide responsive poster grid and compact horizontal filters. Pagination retains the repository’s strict compact window.

## Responsive rules

| Width | Navigation | Hero | Rails / grid |
|---|---|---|---|
| 360–430 | wordmark, search, menu | shorter crop, 2–3 lines copy, 44px controls | ~2.2 landscape rail cards; 2 poster columns |
| 768 | compact desktop transition | 70vh | ~3.4 landscape cards; 4 poster columns |
| 1024 | full desktop links | 76vh | ~4.4 landscape cards; 5 poster columns |
| 1280–1440 | full navigation | 78vh | ~5.5 landscape cards; 6 poster columns |
| 1920 | bounded text, full-bleed art | 80vh | ~6.5 landscape cards; 7 poster columns |

Horizontal page gutters are fluid from 16px mobile to 4vw desktop. The content canvas is full-width with a 1920px editorial cap; it is not constrained to the old 720px shell.

## Interaction and motion

- Feedback: 140–180ms.
- Media emphasis: 180–240ms.
- Hero crossfade: 600ms between two stacked layers; only the first image is requested eagerly.
- Reduced motion disables automatic hero rotation and scale transitions.
- Hero rotation (7 s) starts only after the first interaction, or 30 s after `load` plus idle; it pauses while the tab is hidden or the hero is off screen, and each next backdrop is fetched and decoded 2 s before it shows.
- Focus rings are visible white/red outlines with offset; controls remain at least 44px on touch.

## Accessibility

- Semantic navigation, headings, buttons, and lists.
- Named rail regions and arrow controls.
- Keyboard rail scrolling, search, menu, player, and episode selection.
- Descriptive poster alt text; decorative backdrops use empty alt text.
- No color-only state communication; active navigation and episodes use text/ARIA state too.
- Contrast meets dark-canvas legibility requirements.

## Image and LCP strategy

- Use only the `i/m` and `i/d` URLs the catalog API emits; never create new variants, and never sign or re-key an image URL client-side.
- Hero #1: server-rendered in the initial HTML with `loading="eager"` and `fetchpriority="high"` (`components/HeroSlider.tsx`).
- Other hero candidates are not mounted as images until active.
- All cards and recommendations: `loading="lazy"`, `decoding="async"`.
- Preserve 2:3 and 16:9 aspect ratios to avoid layout shift.
- Do not add broad preload, route prefetch, video preload, or a carousel dependency.
- The home page is a Server Component over the cached home ViewModel (`getHomeServer`); there is no static build and no client refetch of it.

## Performance budget

- No new UI framework or carousel package.
- Existing icon package only; tree-shaken imports.
- Initial interactive JavaScript remains limited to the global nav and current route island.
- One eager image maximum per screen.
- Player iframe mounts only after the explicit second Play interaction; direct video preload remains `metadata`.
- Target LCP < 2.5s, CLS < 0.1, INP < 200ms on the deployed site, to be measured where the catalog API is reachable.
