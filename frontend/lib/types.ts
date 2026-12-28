export type MovieCard = {
  name: string;
  originName?: string;
  slug: string;
  poster: string;
  thumb: string;
  posterSigned?: { m: string; d: string };
  thumbSigned?: { m: string; d: string };
  year?: number | string;
  quality?: string;
  lang?: string;
  type?: string;
  status?: string;
  episodeCurrent?: string;
  time?: string;
  imdbRating?: number;
  tmdbRating?: number;
  tmdb?: { id?: number | string; type?: string; vote_average?: number; vote_count?: number };
  imdb?: { id?: string; rating?: number; vote_count?: number };
  /** Rotten Tomatoes critic score (0-100) from MDBList. */
  tomatometer?: number;
  /** Rotten Tomatoes audience score (0-100) from MDBList. */
  audienceScore?: number;
  rating?: { imdb?: number | string; tmdb?: number | string } | number | string;
  ratings?: { imdb?: number | string; tmdb?: number | string };
  country?: string;
  category?: string;
  /** Synopsis; present on detail payloads and on home hero cards only. */
  content?: string;
  /** Raw score of the source used for ordering; only on `sort=rating` list items. */
  sortRating?: { source: "imdb" | "tmdb"; value: number };
};

/**
 * The card fields `components/MovieCard` reads. Rails and grids that only display
 * a card get this shape (`toCardView` in lib/catalog.ts) so the RSC payload does
 * not carry ids, labels or synopses nobody renders. Anything that stores a card
 * (favorites, history, the account card cache) needs the full `MovieCard`.
 * `imdbRating` stands in for `imdb.rating`: normalizeCard sets both to one value.
 */
export type CardView = Pick<
  MovieCard,
  "name" | "slug" | "thumb" | "poster" | "year" | "quality" | "episodeCurrent" | "imdbRating" | "tomatometer" | "audienceScore" | "sortRating"
>;

export type Episode = {
  name: string;
  slug?: string;
  filename?: string;
  linkEmbed?: string;
  linkM3u8?: string;
};

export type EpisodeServer = {
  serverName: string;
  serverData: Episode[];
};

export type PersonCredit = {
  name: string;
  slug: string;
  character?: string;
  photo?: string;
};

/** "Có nên xem?" of a movie, written by the backend. Plain text: always render as text nodes, never as HTML. */
export type ReviewSummary = {
  /** 5 (best) to 1; null, like `label`, when the movie has no score to judge by. */
  level: number | null;
  label: string | null;
  why: string;
  watchIf: string[];
  skipIf: string[];
  knowBefore: string | null;
};

export type MovieDetail = MovieCard & {
  actor?: string[];
  director?: string[];
  people?: { cast: PersonCredit[]; directors: PersonCredit[] };
  reviewSummary?: ReviewSummary | null;
  episodeTotal?: string;
  categoryList?: { id?: string; name: string; slug: string }[];
  countryList?: { id?: string; name: string; slug: string }[];
  episodes: EpisodeServer[];
};

export type HomePayload = {
  hero: MovieCard[];
  sections: { title: string; href: string; items: MovieCard[] }[];
};

export type ListPayload = {
  title: string;
  items: MovieCard[];
  page: number;
  totalPages?: number;
  totalItems?: number;
};

export type PersonPayload = ListPayload & {
  person: { name: string; slug: string; photo?: string };
};

export type SourceEpisode = {
  name?: string;
  slug?: string;
  filename?: string;
  link_embed?: string;
  linkEmbed?: string;
  link_m3u8?: string;
  linkM3u8?: string;
};
