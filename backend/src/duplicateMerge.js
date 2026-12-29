/**
 * Pairs NguonC-only movie rows with the KKPhim-only row describing the same work.
 * Pure: callers load the candidate rows and apply the pairs.
 *
 * A pair needs equal normalized original title, year and media type, a compatible
 * season and episode total, one piece of identity evidence (agreeing slugs, the
 * NguonC slug equal to a KKPhim source slug, or two shared cast/director names),
 * and must be one-to-one in both directions; anything else is reported as
 * ambiguous and left alone. A NguonC row with no same-year pair may pair one year
 * off, under the stricter nearYearEvidence.
 */

const SEASON_IN_TITLE = /\(\s*ph[aầ]n\s+(\d+)\s*\)/iu;
const SEASON_IN_SLUG = /(?:^|-)phan-(\d+)(?:-\d{4})?$/u;

export function nguoncSeason(row) {
  const fromTitle = SEASON_IN_TITLE.exec(String(row.title || ''));
  if (fromTitle) return Number(fromTitle[1]);
  const fromSlug = SEASON_IN_SLUG.exec(String(row.canonical_slug || ''));
  return fromSlug ? Number(fromSlug[1]) : null;
}

const EPISODE_RATIO_LIMIT = 1.5;

function episodeCount(row) {
  const match = /\d+/.exec(String(row.episode_total ?? ''));
  return match ? Number(match[0]) : 0;
}

// Providers lag each other by a few episodes; a large gap means another season or work.
export function episodeTotalsCompatible(a, b) {
  const x = episodeCount(a);
  const y = episodeCount(b);
  if (!x || !y) return true;
  return Math.max(x, y) / Math.min(x, y) <= EPISODE_RATIO_LIMIT;
}

function groupKey(row, yearShift = 0) {
  const title = String(row.normalized_original_title || '').trim();
  if (!title || !row.year) return null;
  return title + '|' + (Number(row.year) + yearShift) + '|' + row.media_type;
}

function slugTokens(slug) {
  return String(slug || '')
    .replace(/-(?:19|20)\d{2}$/u, '')
    .replace(/(?:^|-)phan-\d+(?:-\d+)?$/u, '')
    .replace(/-\d+$/u, '')
    .split('-')
    .filter(Boolean);
}

// Same work means one slug base is a whole-token, in-order run of the other.
export function slugsAgree(a, b) {
  const x = slugTokens(a.canonical_slug);
  const y = slugTokens(b.canonical_slug);
  if (!x.length || !y.length) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  const haystack = ' ' + long.join(' ') + ' ';
  return haystack.includes(' ' + short.join(' ') + ' ');
}

function slugSeason(row) {
  const match = SEASON_IN_SLUG.exec(String(row.canonical_slug || ''));
  return match ? Number(match[1]) : null;
}

function tmdbSeasonCompatible(nguonc, kk) {
  const wanted = nguoncSeason(nguonc);
  const have = kk.tmdb_season_number ?? null;
  if (wanted !== null) return have === wanted;
  return have === null || have === 1;
}

function seasonCompatible(nguonc, kk) {
  const kkSlugSeason = slugSeason(kk);
  const nguoncSlugSeason = slugSeason(nguonc);
  if (kkSlugSeason !== null && nguoncSlugSeason !== null && kkSlugSeason !== nguoncSlugSeason) return false;
  return tmdbSeasonCompatible(nguonc, kk);
}

// What a provider writes when it has no cast yet; two rows sharing it share nobody.
const PLACEHOLDER_NAME = /^(?:đang cập nhật|updating|n\/a)[.…]*$/u;

const stripYear = (slug) => String(slug || '').replace(/-(?:19|20)\d{2}$/u, '');

function personNames(row) {
  const names = new Set();
  for (const list of [row.actors, row.directors]) {
    for (const item of Array.isArray(list) ? list : []) {
      const name = String(typeof item === 'string' ? item : item?.name || '').normalize('NFC').trim().toLowerCase();
      if (name && !PLACEHOLDER_NAME.test(name)) names.add(name);
    }
  }
  return names;
}

export function sharedPeople(a, b) {
  const known = personNames(a);
  let shared = 0;
  for (const name of personNames(b)) if (known.has(name)) shared += 1;
  return shared;
}

// The KKPhim row's own source slug is what the provider calls the title, so it
// stays trustworthy even when the row's canonical slug was scrambled by the old
// season collapse.
function sourceSlugMatches(nguonc, kk) {
  const wanted = stripYear(nguonc.canonical_slug);
  return (kk.source_slugs || []).some((slug) => stripYear(slug) === wanted);
}

function evidence(nguonc, kk) {
  if (!tmdbSeasonCompatible(nguonc, kk) || !episodeTotalsCompatible(nguonc, kk)) return null;
  if (seasonCompatible(nguonc, kk) && slugsAgree(nguonc, kk)) return 'slug';
  if (sourceSlugMatches(nguonc, kk)) return 'source';
  if (sharedPeople(nguonc, kk) >= 2) return 'cast';
  return null;
}

function identityConflict(a, b) {
  if (!a.tmdb_id || !b.tmdb_id) return false;
  if (String(a.tmdb_id) !== String(b.tmdb_id)) return true;
  const [x, y] = [a.tmdb_season_number ?? null, b.tmdb_season_number ?? null];
  return x !== null && y !== null && x !== y;
}

/**
 * Evidence for rows one year apart; `yearShift` is the KKPhim year minus the NguonC year. NguonC often
 * lists a title a year early (3,026 of 20,769 rows with both providers on 2026-12-23, 222 a year late),
 * so on top of `evidence` a pair needs two shared names, or, only when NguonC is the early one, the same
 * Vietnamese title and no two cast lists that share nobody.
 */
function nearYearEvidence(nguonc, kk, yearShift) {
  const how = evidence(nguonc, kk);
  if (how === null || identityConflict(nguonc, kk)) return null;
  const shared = sharedPeople(nguonc, kk);
  if (shared >= 2) return how;
  if (yearShift !== 1) return null;
  if (shared === 0 && personNames(nguonc).size && personNames(kk).size) return null;
  const title = String(nguonc.normalized_title || '').trim();
  return title && title === String(kk.normalized_title || '').trim() ? how : null;
}

// A canonical slug whose season suffix contradicts the row's own season is stale.
function renameTarget(nguonc, kk, how) {
  if (how === 'slug') return null;
  const stale = slugSeason(kk);
  if (stale === null || stale === (kk.tmdb_season_number ?? null)) return null;
  return slugSeason(nguonc) === (kk.tmdb_season_number ?? null) ? nguonc.canonical_slug : null;
}

export function planDuplicateMerges(nguoncRows, kkRows) {
  const kkByKey = new Map();
  for (const row of kkRows) {
    if (row.tmdb_identity_status === 'mismatch') continue;
    const key = groupKey(row);
    if (!key) continue;
    if (!kkByKey.has(key)) kkByKey.set(key, []);
    kkByKey.get(key).push(row);
  }
  const candidates = new Map();
  const claimed = new Map();
  const claim = (row, found) => {
    if (!found.length) return;
    candidates.set(row.id, found);
    for (const { kk } of found) claimed.set(kk.id, (claimed.get(kk.id) || 0) + 1);
  };
  const matches = (row, yearShift, judge) => (kkByKey.get(groupKey(row, yearShift)) || [])
    .map((kk) => ({ kk, how: judge(row, kk, yearShift), nearYear: yearShift !== 0 }))
    .filter((match) => match.how !== null);
  for (const row of nguoncRows) claim(row, matches(row, 0, evidence));
  // A same-year claim wins: near-year matching only sees the rows it left alone.
  const sameYear = new Set(claimed.keys());
  for (const row of nguoncRows) {
    if (candidates.has(row.id)) continue;
    claim(row, [1, -1].flatMap((shift) => matches(row, shift, nearYearEvidence)).filter(({ kk }) => !sameYear.has(kk.id)));
  }
  const pairs = [];
  const ambiguous = [];
  for (const row of nguoncRows) {
    const found = candidates.get(row.id);
    if (!found) continue;
    if (found.length === 1 && claimed.get(found[0].kk.id) === 1) {
      const { kk, how, nearYear } = found[0];
      pairs.push({ keep: kk, drop: row, evidence: nearYear ? 'near-year-' + how : how, renameTo: renameTarget(row, kk, how) });
    }
    else ambiguous.push({ drop: row, candidates: found.map(({ kk }) => kk) });
  }
  return { pairs, ambiguous };
}

/**
 * Conditions worth a human look after a reconcile pass. `stalledCycles` counts
 * consecutive passes that left pairs behind without merging any.
 */
export function mergeAlerts({ remaining, skipped, ambiguous, stalledCycles, pendingThreshold, stallLimit = 3 }) {
  const alerts = [];
  if (skipped > 0) alerts.push('skipped=' + skipped + ' merges failed or went stale');
  if (ambiguous > 0) alerts.push('ambiguous=' + ambiguous + ' pairs need a manual look');
  if (remaining > pendingThreshold) alerts.push('remaining=' + remaining + ' exceeds MERGE_ALERT_PENDING=' + pendingThreshold);
  if (stalledCycles >= stallLimit) alerts.push('no merge progress for ' + stalledCycles + ' cycles with remaining=' + remaining);
  return alerts;
}

/** Why the pass did not do its work, or null: it tried merges (at least one threw) and could not do a single one. */
export function mergeFailure({ merged, failed, lastError }) {
  return failed > 0 && merged === 0 ? 'all ' + failed + ' merges failed: ' + lastError : null;
}
