// A normalized provider record as src/normalize.js hands it to upsertCanonical, with every field
// present. Tests pass only the fields they are about.
import { normalizeTitle } from '../src/identity.js';

const PRIORITY = { nguonc: 10, kkphim: 20 };

/** One film of `provider` (default kkphim) at `slug`; a tv record gets displayType 'series'. */
export function providerRecord(slug, overrides = {}) {
  const { provider = 'kkphim', title = 'Phim ' + slug, originalTitle = null, mediaType = 'movie' } = overrides;
  return {
    provider, providerMovieId: provider + '-' + slug, providerSlug: slug, priority: PRIORITY[provider],
    title, originalTitle, normalizedTitle: normalizeTitle(title),
    normalizedOriginalTitle: normalizeTitle(originalTitle),
    mediaType, displayType: mediaType === 'tv' ? 'series' : 'single', year: 2020,
    tmdbId: null, tmdbMediaType: null, tmdbSeasonNumber: null, imdbId: null,
    overview: null, thumbSourceUrl: null, posterSourceUrl: null, quality: null, language: null,
    status: null, episodeCurrent: null, episodeTotal: null, duration: null, actors: [], directors: [],
    genres: [], countries: [], ratings: {}, metadata: {}, streams: [], providerUpdatedAt: null,
    ...overrides
  };
}
