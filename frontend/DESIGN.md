# Blueflare UI

Owns: the visual direction, tokens, layout and motion rules. Not here: data, cache, pagination and
playback rules ([CLAUDE.md](CLAUDE.md)). Token values: `design/`; components: `components/`.

Blueflare is a cinematic discovery surface: content is the interface, pure black is the stage, artwork
supplies nearly all colour, and the accent red marks only the brand, active state and primary playback.
Dense, compact and confident rather than decorative.

## Tokens

- Canvas `#000000`; text `#ffffff` / secondary `#b3b3b3` / quiet `#808080`; surfaces `#2d2d2d` and
  `#414141`, only where controls need separation; accent `#e4312a`.
- Be Vietnam Pro only, weights 400/500/700/900 loaded explicitly (not a variable font), self-subset to
  one file per weight with Latin Extended-A and all Vietnamese (`frontend/scripts/subset-fonts.sh`).
- 4px spacing scale; radius 4px controls, 8px compact media, 16px only large feature surfaces.
- Elevation through image overlap, scale, opacity and surface contrast; no card shadows.

## Layout

- Fixed navigation: transparent, near-black after scroll. Hero ~74–82vh desktop, ~64–72vh mobile:
  full-bleed backdrop with left and bottom fades, short metadata row, two actions, short synopsis; the
  first rail overlaps the fade slightly.
- Everything after the hero is a horizontal native-scroll rail, not a fixed grid. Rail arrows animate
  `scrollLeft` with snap off during the move (`SectionRow.tsx`), also under reduced motion (a click is
  deliberate); touch keeps native swipe.
- Home rails use the landscape `poster_url` (`d`, 16:9); catalog, search, favorites and history use the
  portrait `thumb_url` (`m`, 2:3). Poster cards carry only the Top-10 numeral over the artwork; status,
  ratings and year share one meta line below the title. Every media frame has an intrinsic ratio and a
  controlled fallback.
- Detail: full-width backdrop fading to black; title, key metadata, overview and Play above the fold;
  the player expands below the hero and stays two-step (the iframe mounts only on the second, explicit
  Play); episodes grouped by server in compact horizontal selectors;
  credits and secondary data as quiet copy; recommendations reuse the home rail.
- Reviews (below the cast, hidden when none): heading with the count; two-column text cards with the
  author's initial in a circle (never an avatar image: the two-variant image rule), rating, date, body
  clamped to 4 lines with "Đọc tiếp", a "Xem trên TMDB" link; "Xem thêm đánh giá" loads 2 more
  (`PAGE_SIZE` in `components/ReviewList.tsx`). Spoilers sort first with a red "Spoiler" label and are
  deliberately not blurred or collapsed.
- Search opens from the global navigation and keeps its own route; suggestions are poster-led and
  keyboard accessible; an empty search links back into discovery. Lists use a wide poster grid.

| Width | Navigation | Hero | Rails / grid |
|---|---|---|---|
| 360–430 | wordmark, search, menu | shorter crop, 2–3 lines copy, 44px controls | ~2.2 landscape cards; 2 poster columns |
| 768 | compact desktop transition | 70vh | ~3.4; 4 columns |
| 1024 | full desktop links | 76vh | ~4.4; 5 columns |
| 1280–1440 | full navigation | 78vh | ~5.5; 6 columns |
| 1920 | bounded text, full-bleed art | 80vh | ~6.5; 7 columns |

Page gutters run from 16px on mobile to 4vw on desktop; the canvas is full-width with a 1920px cap.

## Motion and accessibility

- Feedback 140–180ms; media emphasis 180–240ms; hero crossfade 600ms between two stacked layers.
- Reduced motion stops the automatic hero rotation and scale transitions.
- Hero rotation (7 s) starts only after the first interaction, or 30 s after `load` plus idle; it pauses while the tab is hidden or the hero is off screen, and each next backdrop is fetched and decoded 2 s before it shows.
- Focus rings: visible white/red outlines with offset; touch controls at least 44px.
- Semantic navigation, headings, buttons and lists; named rail regions and arrow controls; keyboard
  for rails, search, menu, player and episodes; descriptive poster alt text, empty alt on decorative
  backdrops; no colour-only state (active navigation and episodes also use text/ARIA).

## Images and performance

- Only the LCP candidates load eagerly: hero #1 is server-rendered in the initial HTML with
  `loading="eager"` and `fetchpriority="high"` (`components/HeroSlider.tsx`), as are the movie backdrop
  and the first two `/list` posters (a phone's top row); other hero candidates mount only when active;
  all other cards and recommendations use `loading="lazy"`, `decoding="async"`.
- Home rails after the first section render their cards only near the viewport (`SectionRow`
  `deferCards`, 400 px ahead): React hydrates every server-rendered element, so unseen cards cost main
  thread before the page is usable. Heading links stay in the server HTML; placeholders keep the card box.
- Below `md` the hero and movie backdrop show the portrait poster (`/i/m/`), above it the landscape
  frame: a phone's box is portrait and height-bound, so the pixel density is the same at half the bytes.
- No broad preload, route prefetch, video preload (direct video preloads `metadata` only), new UI
  framework or carousel package; icons only from the existing package, tree-shaken.
- The home page is a Server Component over the cached home ViewModel (`getHomeServer`): no static build,
  no client refetch. Initial interactive JavaScript is the global nav and the current route island.
- Targets on the deployed site: LCP < 2.5s, CLS < 0.1, INP < 200ms.
