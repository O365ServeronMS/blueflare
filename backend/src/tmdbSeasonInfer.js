/**
 * Which TMDB season a catalog page is, when TMDB lists several and the page carries no
 * "(Phần N)" marker. Pure: callers fetch `show` (TMDB GET /tv/{id}) themselves.
 *
 * Conservative on purpose: an answer needs a year and an episode count that agree with exactly
 * one season, and no explicit season number in the titles that says otherwise. Everything else
 * is a null season with a reason, so the caller can leave the row alone.
 *
 * checkClaimedSeason holds the season a provider claims for its own record against the same TMDB answer.
 */
import { nguoncSeason } from './duplicateMerge.js';

const MIN_EPISODES = 3;
const MAX_YEAR_GAP = 1;
const FIT_RATIO = 1.25;
const GAP_EPISODES = 5;
const GAP_FRACTION = 0.25;

// "Season 2", "Phần 2", "Mùa 2", "Quyển 2", "Volume 2", "Part 2", "2nd Season", slug "phan-2" / "season-2".
const MARKER_WORD = /(?:^|[^\p{L}])(?:ph[aầ]n|season|m[uù]a|quy[eể]n|volume|vol\.?|part)[\s.:_-]*(\d{1,2})(?!\d)/iu;
const MARKER_ORDINAL = /(?:^|[^\p{L}\d])(\d{1,2})(?:st|nd|rd|th)\s+season/iu;
const TRAILING_NUMBER = /\s(\d{1,2})$/u;

// `detail` (candidate or spanned season numbers) lands in the decline's evidence for later review.
const no = (reason, detail) => (detail ? { season: null, reason, detail } : { season: null, reason });

function yearOf(date) {
  const year = Number(String(date ?? '').slice(0, 4));
  return Number.isInteger(year) && year > 0 ? year : null;
}

function episodesOf(value) {
  const match = /\d+/.exec(String(value ?? ''));
  return match ? Number(match[0]) : 0;
}

/** Season numbers the row's own names announce; the first alias may end in a bare number ("Tên 2"). */
export function declaredSeasons(row) {
  const found = [];
  for (const raw of [row.title, row.original_title]) {
    const text = String(raw ?? '').normalize('NFC').trim();
    if (!text) continue;
    for (const re of [MARKER_WORD, MARKER_ORDINAL]) {
      const hit = re.exec(text);
      if (hit) found.push(Number(hit[1]));
    }
  }
  const first = String(row.title ?? '').normalize('NFC').split(/\s[/|]\s|[;,]/u)[0].trim();
  const trailing = TRAILING_NUMBER.exec(first);
  if (trailing) found.push(Number(trailing[1]));
  const slug = String(row.canonical_slug ?? '').replace(/-(?:19|20)\d{2}$/u, '');
  const fromSlug = /(?:^|-)(?:phan|season|mua|quyen|part|volume)-(\d{1,2})$/u.exec(slug);
  if (fromSlug) found.push(Number(fromSlug[1]));
  return found;
}

function episodeGap(have, want) {
  const diff = Math.abs(have - want);
  return diff > GAP_EPISODES && diff / Math.max(1, Math.min(have, want)) > GAP_FRACTION;
}

/**
 * @returns {{season: number, tmdbSeason: {episodes: number, air_date: string|null}} | {season: null, reason: string, detail?: object}}
 */
export function inferSeasonFromTmdb(row, show) {
  const year = Number(row?.year);
  if (!Number.isInteger(year) || year <= 0) return no('no-year');
  const total = episodesOf(row.episode_total);
  if (total < MIN_EPISODES) return no('too-few-episodes');
  if (nguoncSeason(row) !== null) return no('has-season-marker');

  const seasons = (Array.isArray(show?.seasons) ? show.seasons : [])
    .filter((s) => Number.isInteger(s?.season_number) && s.season_number > 0)
    .map((s) => ({ number: s.season_number, episodes: Number(s.episode_count) || 0, air_date: s.air_date ?? null, year: yearOf(s.air_date) }));
  if (!seasons.length) return no('no-seasons');

  const accept = (s) => {
    if (s.year !== null && Math.abs(s.year - year) > MAX_YEAR_GAP) return no('year-gap');
    if (s.episodes > 0 && episodeGap(s.episodes, total)) return no('episode-gap');
    const conflict = declaredSeasons(row).some((n) => n !== s.number);
    if (conflict) return no('marker-conflict');
    return { season: s.number, tmdbSeason: { episodes: s.episodes, air_date: s.air_date } };
  };

  if (seasons.length === 1) return accept(seasons[0]);

  const byYear = seasons.filter((s) => s.year !== null && Math.abs(s.year - year) <= MAX_YEAR_GAP);
  const fits = byYear.filter((s) => s.episodes > 0 && Math.max(s.episodes, total) / Math.min(s.episodes, total) <= FIT_RATIO);
  if (fits.length > 1) {
    const picked = tieBreak(fits, year, total);
    return picked ? accept(picked) : no('ambiguous', { candidates: fits.map((s) => s.number) });
  }
  if (fits.length === 0) {
    if (!byYear.length) return no('year-gap');
    const span = seasonSpan(seasons, year, total);
    if (span) return no('multi-season-span', { span });
    if (byYear.every((s) => s.episodes > 0 && episodeGap(s.episodes, total))) return no('episode-gap');
    return no('no-season-fits');
  }
  return accept(fits[0]);
}

/**
 * Several seasons fit the +-1 year window: the only one aired in the row's exact year wins, then
 * the only one (of those, or of all fits when none is) with the exact episode count. A tie stays
 * ambiguous. Backtest on rows with a known season: 74 of 80 right; the misses are providers that
 * date a later season with the series' first year, which the marker checks in accept() catch.
 */
function tieBreak(fits, year, total) {
  const sameYear = fits.filter((s) => s.year === year);
  if (sameYear.length === 1) return sameYear[0];
  const sameEpisodes = (sameYear.length ? sameYear : fits).filter((s) => s.episodes === total);
  return sameEpisodes.length === 1 ? sameEpisodes[0] : null;
}

/**
 * Consecutive seasons (two or more) whose episode counts add up exactly to the row's total and whose
 * first one aired within the year window: the page is several TMDB seasons in one row (Pokémon Sun &
 * Moon = S20-S22), so no single season is right. Returns [first, last] season numbers or null.
 */
function seasonSpan(seasons, year, total) {
  const ordered = [...seasons].sort((a, b) => a.number - b.number);
  for (let i = 0; i < ordered.length; i++) {
    const first = ordered[i];
    if (first.year === null || Math.abs(first.year - year) > MAX_YEAR_GAP) continue;
    let sum = first.episodes;
    for (let j = i + 1; j < ordered.length && sum < total; j++) {
      sum += ordered[j].episodes;
      if (sum === total) return [first.number, ordered[j].number];
    }
  }
  return null;
}

/** A provider's season for its own record that needs TMDB's word: the title names another one, or names none and it is not the first. */
export function doubtfulSeason(record, claimed) {
  const marker = nguoncSeason(record);
  return marker === null ? claimed > 1 : marker !== claimed;
}

/**
 * The season one provider record is, when the provider claims `claimed` for it. KKPhim puts one season's number
 * on every season of some shows, so a claim the record's own title does not repeat is held against TMDB's dates.
 * record: { title, original_title, canonical_slug (the provider's slug), year, episode_total }; show: GET /tv/{id}.
 * A claim TMDB cannot refute stays. `corrected` marks a season TMDB gave instead of the claimed one.
 * Backtest 2026-12-30, 255 unmarked KKPhim records claiming season 2 or later: 82 corrected, 55 refused, 118 kept.
 * @returns {{season: number, corrected?: true} | {season: null, reason: string}}
 */
export function checkClaimedSeason(record, claimed, show) {
  if (!doubtfulSeason(record, claimed)) return { season: claimed };
  const year = Number(record?.year);
  const airYear = (number) => yearOf((Array.isArray(show?.seasons) ? show.seasons : []).find((s) => s?.season_number === number)?.air_date);
  const gap = (number) => {
    const aired = airYear(number);
    return aired === null || !Number.isInteger(year) || year <= 0 ? null : Math.abs(aired - year);
  };
  const claimedGap = gap(claimed);
  const marker = nguoncSeason(record);
  if (marker !== null) {
    const markerGap = gap(marker);
    // "Mùa 2 - Phần 1": a claim dated in the record's very year outweighs a number that may count parts.
    if (markerGap !== null && markerGap <= MAX_YEAR_GAP && !(claimedGap === 0 && markerGap > 0)) return { season: marker, corrected: true };
    return claimedGap !== null && claimedGap > MAX_YEAR_GAP ? no('season-vs-title') : { season: claimed };
  }
  if (claimedGap === 0) return { season: claimed };
  const inferred = inferSeasonFromTmdb(record, show).season;
  // An undated claim may be a season about to air: last year's season with as many episodes is no proof against it.
  if (inferred && inferred !== claimed && (claimedGap !== null || gap(inferred) === 0)) return { season: inferred, corrected: true };
  return claimedGap !== null && claimedGap > MAX_YEAR_GAP ? no('tmdb-year-' + airYear(claimed)) : { season: claimed };
}
