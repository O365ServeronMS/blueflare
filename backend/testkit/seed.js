// Deterministic synthetic catalog for integration and E2E tests. Every title, person and review here
// is invented (the repo is public; never copy production data). Ids are UUIDv5-style hashes of a
// fixed key and timestamps are fixed, so two runs produce byte-identical rows.
//
//   await seedCatalog(pool, { imageBaseUrl: fake.imageBaseUrl });   // after migrate()
//   SEED.firstPage('phim-le')                                       // expected /api/list order
import { createHash } from 'node:crypto';
import { normalizeTitle } from '../src/identity.js';
import { personSlug } from '../src/people.js';

export const SEED_BASE_TIME = Date.parse('2026-06-01T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;
export const PAGE_SIZE = 24;
export const GENERATED_LE_COUNT = 260;

/** UUID (version 5 layout) derived from a key: stable across runs, valid for the /i/ asset route. */
export function seedUuid(key) {
  const hex = createHash('sha1').update('blueflare-seed:' + key).digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = '89ab'[parseInt(hex[16], 16) % 4];
  const value = hex.join('');
  return value.slice(0, 8) + '-' + value.slice(8, 12) + '-' + value.slice(12, 16) + '-' + value.slice(16, 20) + '-' + value.slice(20);
}

const at = (hoursBefore) => new Date(SEED_BASE_TIME - hoursBefore * HOUR).toISOString();

export const GENRES = Object.freeze([
  { name: 'Hành Động', slug: 'hanh-dong' },
  { name: 'Tình Cảm', slug: 'tinh-cam' },
  { name: 'Hài Hước', slug: 'hai-huoc' },
  { name: 'Kinh Dị', slug: 'kinh-di' },
  { name: 'Viễn Tưởng', slug: 'vien-tuong' },
  { name: 'Tâm Lý', slug: 'tam-ly' }
]);

export const COUNTRIES = Object.freeze([
  { name: 'Việt Nam', slug: 'viet-nam' },
  { name: 'Hàn Quốc', slug: 'han-quoc' },
  { name: 'Âu Mỹ', slug: 'au-my' },
  { name: 'Nhật Bản', slug: 'nhat-ban' }
]);

const THUMBS = Array.from({ length: 8 }, (_, index) => 'thumb-' + String(index + 1).padStart(2, '0') + '.jpg');
const POSTERS = Array.from({ length: 8 }, (_, index) => 'poster-' + String(index + 1).padStart(2, '0') + '.png');
export const IMAGE_FILES = Object.freeze([...THUMBS, ...POSTERS, 'person-01.jpg', 'person-02.jpg', 'person-03.jpg', 'person-04.jpg']);

const KIND = {
  le: { media_type: 'movie', display_type: 'single', tmdb_media_type: 'movie' },
  bo: { media_type: 'tv', display_type: 'series', tmdb_media_type: 'tv' },
  hh: { media_type: 'tv', display_type: 'hoathinh', tmdb_media_type: 'tv' },
  tv: { media_type: 'tv', display_type: 'tvshows', tmdb_media_type: 'tv' }
};

function streams(slug, episodes, { embed = true, m3u8 = true } = {}) {
  return [{
    server_name: 'NguonC · Vietsub',
    server_data: Array.from({ length: episodes }, (_, index) => ({
      name: episodes === 1 ? 'Full' : String(index + 1),
      slug: episodes === 1 ? 'full' : 'tap-' + (index + 1),
      filename: slug + '-' + (index + 1),
      link_embed: embed ? 'https://embed.seed.test/' + slug + '/' + (index + 1) : '',
      link_m3u8: m3u8 ? 'https://stream.seed.test/' + slug + '/' + (index + 1) + '/index.m3u8' : ''
    }))
  }];
}

function movie(slug, kind, fields) {
  return {
    slug,
    ...KIND[kind],
    title: fields.title,
    original_title: fields.original_title ?? fields.title.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd'),
    year: fields.year ?? 2025,
    tmdb_id: fields.tmdb_id ?? null,
    tmdb_season_number: fields.tmdb_season_number ?? null,
    imdb_id: fields.imdb_id ?? null,
    overview: fields.overview ?? 'Phim thử nghiệm ' + slug + '. Nội dung tổng hợp, không có thật.',
    quality: fields.quality ?? 'FHD',
    language: fields.language ?? 'Vietsub',
    status: fields.status ?? 'completed',
    episode_current: fields.episode_current ?? (kind === 'le' ? 'Full' : 'Hoàn Tất (12/12)'),
    episode_total: fields.episode_total ?? (kind === 'le' ? '1' : '12'),
    duration: fields.duration ?? (kind === 'le' ? '110 phút' : '45 phút/tập'),
    genres: fields.genres ?? [GENRES[0]],
    countries: fields.countries ?? [COUNTRIES[0]],
    ratings: fields.ratings ?? {},
    mdblist_tomatoes: fields.mdblist_tomatoes ?? null,
    mdblist_audience: fields.mdblist_audience ?? null,
    catalog_state: fields.catalog_state ?? 'ready',
    sort_hours: fields.sort_hours,
    thumb: fields.thumb === undefined ? THUMBS[0] : fields.thumb,
    poster: fields.poster === undefined ? POSTERS[0] : fields.poster,
    sources: fields.sources ?? [{ provider: 'nguonc', slug, streams: streams(slug, kind === 'le' ? 1 : 3) }]
  };
}

function buildMovies() {
  const rows = [];
  // 260 generated phim-le rows, newest first: seed-le-001 is the top of every default list.
  for (let index = 1; index <= GENERATED_LE_COUNT; index += 1) {
    const slug = 'seed-le-' + String(index).padStart(3, '0');
    // Three of four rows carry an IMDb score with a count, so sort=rating has many pages.
    const ratings = index % 4 === 0 ? {} : { imdb: Number((5 + ((index * 37) % 50) / 10).toFixed(1)), imdb_count: 1000 + index * 137 };
    rows.push(movie(slug, 'le', {
      title: 'Phim Lẻ Thử Nghiệm ' + String(index).padStart(3, '0'),
      original_title: 'Seed Single ' + String(index).padStart(3, '0'),
      year: 2026 - (index % 10),
      tmdb_id: 800000 + index,
      genres: [GENRES[index % GENRES.length], ...(index % 3 === 0 ? [GENRES[(index + 2) % GENRES.length]] : [])],
      countries: [COUNTRIES[index % COUNTRIES.length]],
      ratings,
      sort_hours: index,
      thumb: THUMBS[index % THUMBS.length],
      poster: POSTERS[index % POSTERS.length]
    }));
  }

  // Non-phim-le rows interleave with the newest band (half hours), so phim-moi-cap-nhat mixes types
  // while phim-le page 1 stays seed-le-001..024.
  let band = 0;
  const nextBand = () => { band += 1; return band * 2 - 0.5; };
  // Multi-season series sharing one tv tmdb_id, with a season-less row.
  const kingdom = 990001;
  rows.push(movie('seed-bo-vuong-quoc', 'bo', { title: 'Vương Quốc Bóng Đêm', tmdb_id: kingdom, sort_hours: nextBand(), ratings: { imdb: 8.4, imdb_count: 120000 } }));
  rows.push(movie('seed-bo-vuong-quoc-phan-1', 'bo', { title: 'Vương Quốc Bóng Đêm', tmdb_id: kingdom, tmdb_season_number: 1, sort_hours: nextBand(), ratings: { imdb: 8.6, imdb_count: 90000 } }));
  rows.push(movie('seed-bo-vuong-quoc-phan-2', 'bo', { title: 'Vương Quốc Bóng Đêm', tmdb_id: kingdom, tmdb_season_number: 2, sort_hours: nextBand(), ratings: { imdb: 8.1, imdb_count: 70000 } }));
  // Multi-season series without a season-less row.
  const river = 990002;
  rows.push(movie('seed-bo-dong-song-phan-1', 'bo', { title: 'Dòng Sông Ký Ức', tmdb_id: river, tmdb_season_number: 1, sort_hours: nextBand(), countries: [COUNTRIES[1]], ratings: { tmdb: 7.9, tmdb_count: 800, tmdb_src: 'tv:' + river } }));
  rows.push(movie('seed-bo-dong-song-phan-2', 'bo', { title: 'Dòng Sông Ký Ức', tmdb_id: river, tmdb_season_number: 2, sort_hours: nextBand(), countries: [COUNTRIES[1]] }));
  for (let index = 1; index <= 4; index += 1) {
    rows.push(movie('seed-bo-' + String(index).padStart(3, '0'), 'bo', {
      title: 'Phim Bộ Thử Nghiệm ' + index, sort_hours: nextBand(), genres: [GENRES[index % GENRES.length]],
      ratings: index % 2 ? { imdb: 6 + index / 2, imdb_count: 5000 * index } : {}, thumb: THUMBS[index], poster: POSTERS[index]
    }));
  }
  for (let index = 1; index <= 3; index += 1) {
    rows.push(movie('seed-hh-' + String(index).padStart(3, '0'), 'hh', {
      title: 'Hoạt Hình Thử Nghiệm ' + index, sort_hours: nextBand(), countries: [COUNTRIES[3]], thumb: THUMBS[index + 2], poster: POSTERS[index + 2]
    }));
  }
  for (let index = 1; index <= 2; index += 1) {
    rows.push(movie('seed-tv-' + String(index).padStart(3, '0'), 'tv', {
      title: 'Chương Trình Thử Nghiệm ' + index, sort_hours: nextBand(), ratings: { imdb: 7 + index / 10, imdb_count: 3000 },
      thumb: THUMBS[index + 4], poster: POSTERS[index + 4]
    }));
  }
  rows.push(movie('seed-bo-hidden', 'bo', { title: 'Phim Bộ Đã Ẩn', catalog_state: 'unavailable', sort_hours: nextBand() }));

  // Handcrafted phim-le rows sit below the generated band (older), in this order.
  let old = 1000;
  const older = () => { old += 1; return old; };
  rows.push(movie('seed-le-hidden', 'le', { title: 'Phim Lẻ Đã Ẩn', catalog_state: 'unavailable', sort_hours: 0.25, ratings: { imdb: 9.9, imdb_count: 9000000 } }));
  rows.push(movie('seed-le-score-none', 'le', { title: 'Chưa Có Điểm', sort_hours: older() }));
  rows.push(movie('seed-le-score-imdb', 'le', { title: 'Chỉ Có IMDb', imdb_id: 'tt9900001', sort_hours: older(), ratings: { imdb: 8.1, imdb_count: 50000 } }));
  rows.push(movie('seed-le-score-tmdb', 'le', { title: 'Chỉ Có TMDB', tmdb_id: 990101, sort_hours: older(), ratings: { tmdb: 7.7, tmdb_count: 3000, tmdb_src: 'movie:990101' } }));
  rows.push(movie('seed-le-score-stale', 'le', { title: 'Điểm TMDB Cũ', tmdb_id: 990102, sort_hours: older(), ratings: { tmdb: 9, tmdb_count: 5000, tmdb_src: 'movie:1' } }));
  rows.push(movie('seed-le-score-rt', 'le', { title: 'Có Rotten Tomatoes', imdb_id: 'tt9900002', sort_hours: older(), ratings: { imdb: 7.4, imdb_count: 20000 }, mdblist_tomatoes: 91, mdblist_audience: 85 }));
  rows.push(movie('seed-le-alias-target', 'le', { title: 'Phim Có Slug Cũ', sort_hours: older() }));
  rows.push(movie('seed-le-diacritics', 'le', { title: 'Hạ Cánh Nơi Anh Đặc Biệt — Ước Mơ Đầu Đời', original_title: 'Crash Landing Special', sort_hours: older() }));
  rows.push(movie('seed-le-percent', 'le', { title: 'Phim 100% Hài _Thật_', original_title: '100% Funny _Really_', sort_hours: older() }));
  rows.push(movie('seed-le-quotes', 'le', { title: 'Chuyện Của O\'Brien "Trích Dẫn"', original_title: 'O\'Brien "Quoted"', sort_hours: older() }));
  rows.push(movie('seed-le-long-title', 'le', {
    title: 'Một Tựa Phim Rất Dài Để Kiểm Tra Việc Cắt Chữ Trên Thẻ Phim '.repeat(5).trim(),
    original_title: 'A Very Long Title To Check Clamping On Movie Cards '.repeat(5).trim(),
    sort_hours: older()
  }));
  rows.push(movie('seed-le-no-image', 'le', { title: 'Phim Không Có Ảnh', thumb: null, poster: null, sort_hours: older() }));
  rows.push(movie('seed-le-no-stream', 'le', { title: 'Phim Chưa Có Tập', sort_hours: older(), sources: [{ provider: 'nguonc', slug: 'seed-le-no-stream', streams: [] }] }));
  rows.push(movie('seed-le-embed-only', 'le', {
    title: 'Phim Chỉ Có Embed', sort_hours: older(),
    sources: [{ provider: 'nguonc', slug: 'seed-le-embed-only', streams: streams('seed-le-embed-only', 1, { m3u8: false }) }]
  }));
  rows.push(movie('seed-le-two-sources', 'le', {
    title: 'Phim Hai Nguồn', sort_hours: older(),
    sources: [
      { provider: 'kkphim', slug: 'seed-le-two-sources-kk', streams: streams('seed-le-two-sources-kk', 1, { embed: false }) },
      { provider: 'nguonc', slug: 'seed-le-two-sources', streams: streams('seed-le-two-sources', 1) }
    ]
  }));
  return rows;
}

export const SEED_MOVIES = Object.freeze(buildMovies());
export const SEED_ALIAS = Object.freeze({ slug: 'seed-le-slug-cu', target: 'seed-le-alias-target' });

// People: one actor with a filmography longer than one page (cast in 30 generated rows), one director,
// two supporting actors on seed-le-001.
export const SEED_PEOPLE = Object.freeze([
  { tmdb_person_id: 7700001, name: 'Nguyễn Văn Diễn', photo: 'person-01.jpg' },
  { tmdb_person_id: 7700002, name: 'Trần Thị Đạo', photo: 'person-02.jpg' },
  { tmdb_person_id: 7700003, name: 'Lê Phụ Một', photo: 'person-03.jpg' },
  { tmdb_person_id: 7700004, name: 'Phạm Phụ Hai', photo: null }
].map((person) => ({ ...person, slug: personSlug(person.name, person.tmdb_person_id) })));

function buildCredits() {
  const credits = [];
  const [actor, director, supportOne, supportTwo] = SEED_PEOPLE;
  for (let index = 1; index <= 30; index += 1) {
    credits.push({ tmdb_id: 800000 + index, person: actor.tmdb_person_id, role: 'cast', character: 'Vai ' + index, ord: 0 });
  }
  for (let index = 1; index <= 5; index += 1) {
    credits.push({ tmdb_id: 800000 + index, person: director.tmdb_person_id, role: 'director', character: null, ord: 0 });
  }
  credits.push({ tmdb_id: 800001, person: supportOne.tmdb_person_id, role: 'cast', character: 'Bạn Thân', ord: 1 });
  credits.push({ tmdb_id: 800001, person: supportTwo.tmdb_person_id, role: 'cast', character: 'Phản Diện', ord: 2 });
  return credits;
}
export const SEED_CREDITS = Object.freeze(buildCredits());

/** 45 reviews on seed-le-001 (> 4 pages at limit 10), every fifth one with a spoiler warning. */
export const SEED_REVIEW_MOVIE = 'seed-le-001';
export const SEED_REVIEW_COUNT = 45;
function buildReviews() {
  return Array.from({ length: SEED_REVIEW_COUNT }, (_, index) => {
    const n = index + 1;
    const spoiler = n % 5 === 0;
    const content = (spoiler ? 'Spoiler warning: ' : '') + 'Synthetic review number ' + n +
      '. The pacing is ' + ['slow', 'steady', 'brisk'][n % 3] + ' and the ending is ' + ['open', 'neat', 'bold'][n % 3] + '.';
    return {
      tmdb_review_id: 'seed-review-' + String(n).padStart(2, '0'),
      author: 'Reviewer ' + n,
      rating: n % 7 === 0 ? null : (n % 10) + 0.5,
      content,
      has_spoiler: spoiler,
      score: 40 + (n * 13) % 55,
      created: at(24 * n)
    };
  });
}
export const SEED_REVIEWS = Object.freeze(buildReviews());

/** The stored "Có nên xem?" of the same movie. */
export const SEED_REVIEW_SUMMARY = Object.freeze({
  level: 4,
  label: 'Đáng xem',
  why: 'Câu chuyện thử nghiệm kể chắc tay và diễn xuất có duyên, dù đoạn giữa hơi chùng.',
  watchIf: Object.freeze(['thích phim thử nghiệm nhẹ nhàng', 'muốn xem dàn diễn viên tung hứng']),
  skipIf: Object.freeze(['cần nhịp phim dồn dập']),
  knowBefore: 'Phim mở đầu khá chậm.'
});

/** Hero trending: eight generated phim-le rows, in this position order. */
export const SEED_HERO_SLUGS = Object.freeze(['seed-le-010', 'seed-le-003', 'seed-le-021', 'seed-le-007', 'seed-le-015', 'seed-le-002', 'seed-le-030', 'seed-le-012']);

const LIST_FILTERS = {
  'phim-moi-cap-nhat': () => true,
  'phim-le': (row) => row.media_type === 'movie',
  'phim-bo': (row) => row.display_type === 'series',
  'hoat-hinh': (row) => row.display_type === 'hoathinh',
  'tv-shows': (row) => row.display_type === 'tvshows'
};

/** Ready slugs of a list type in the API's default order (catalog_sort_at desc; timestamps are unique). */
function listOrder(type) {
  const filter = LIST_FILTERS[type];
  if (!filter) throw new Error('unknown list type ' + type);
  return SEED_MOVIES
    .filter((row) => row.catalog_state === 'ready' && filter(row))
    .sort((a, b) => a.sort_hours - b.sort_hours)
    .map((row) => row.slug);
}

export const SEED = Object.freeze({
  pageSize: PAGE_SIZE,
  listTypes: Object.freeze(Object.keys(LIST_FILTERS)),
  order: listOrder,
  count: (type) => listOrder(type).length,
  totalPages: (type) => Math.max(1, Math.ceil(listOrder(type).length / PAGE_SIZE)),
  page: (type, page) => listOrder(type).slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
  firstPage: (type) => listOrder(type).slice(0, PAGE_SIZE),
  movie: (slug) => SEED_MOVIES.find((row) => row.slug === slug) || null,
  hiddenSlugs: Object.freeze(SEED_MOVIES.filter((row) => row.catalog_state !== 'ready').map((row) => row.slug)),
  alias: SEED_ALIAS,
  people: SEED_PEOPLE,
  prolificActor: SEED_PEOPLE[0],
  director: SEED_PEOPLE[1],
  reviewMovie: SEED_REVIEW_MOVIE,
  reviewCount: SEED_REVIEW_COUNT,
  reviewSummary: SEED_REVIEW_SUMMARY,
  heroSlugs: SEED_HERO_SLUGS,
  genres: GENRES,
  countries: COUNTRIES,
  imageFiles: IMAGE_FILES,
  /** image_assets.id of a synthetic image file (e.g. 'thumb-01.jpg'). */
  assetId: (file) => seedUuid('asset:' + file),
  movieId: (slug) => seedUuid('movie:' + slug)
});

/**
 * Insert the synthetic catalog into a migrated, empty database. `imageBaseUrl` is where
 * fakeUpstream serves testkit/images (https, host localhost). Runs in one transaction.
 */
export async function seedCatalog(pool, { imageBaseUrl }) {
  if (!imageBaseUrl) throw new Error('seedCatalog needs imageBaseUrl (fakeUpstream.imageBaseUrl)');
  const base = String(imageBaseUrl).replace(/\/$/, '');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const fixed = at(0);
    for (const file of IMAGE_FILES) {
      await client.query('INSERT INTO image_assets (id, source_url, created_at, updated_at) VALUES ($1,$2,$3,$3)',
        [SEED.assetId(file), base + '/' + file, fixed]);
    }
    let sourceId = 0;
    for (const row of SEED_MOVIES) {
      const id = SEED.movieId(row.slug);
      const sortAt = at(row.sort_hours);
      await client.query(
        'INSERT INTO movies (id, canonical_slug, title, original_title, normalized_title, normalized_original_title, ' +
        'media_type, display_type, year, tmdb_id, tmdb_media_type, tmdb_season_number, imdb_id, overview, quality, ' +
        'language, status, episode_current, episode_total, duration, genres, countries, ratings, mdblist_tomatoes, ' +
        'mdblist_audience, catalog_state, thumb_source_url, poster_source_url, thumb_asset_id, poster_asset_id, ' +
        'provider_updated_at, created_at, updated_at, ready_at, catalog_sort_at) VALUES ' +
        '($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22::jsonb,$23::jsonb,' +
        '$24,$25,$26,$27,$28,$29,$30,$31,$31,$31,$31,$31)',
        [
          id, row.slug, row.title, row.original_title, normalizeTitle(row.title), normalizeTitle(row.original_title),
          row.media_type, row.display_type, row.year, row.tmdb_id, row.tmdb_id ? row.tmdb_media_type : null,
          row.tmdb_season_number, row.imdb_id, row.overview, row.quality, row.language, row.status,
          row.episode_current, row.episode_total, row.duration, JSON.stringify(row.genres),
          JSON.stringify(row.countries), JSON.stringify(row.ratings), row.mdblist_tomatoes, row.mdblist_audience,
          row.catalog_state, row.thumb ? base + '/' + row.thumb : null, row.poster ? base + '/' + row.poster : null,
          row.thumb ? SEED.assetId(row.thumb) : null, row.poster ? SEED.assetId(row.poster) : null, sortAt
        ]
      );
      for (const [index, source] of row.sources.entries()) {
        sourceId += 1;
        await client.query(
          'INSERT INTO movie_provider_sources (movie_id, provider, provider_movie_id, provider_slug, priority, ' +
          'availability, metadata, streams, provider_updated_at, last_success_at, last_seen_at, created_at, updated_at) ' +
          'VALUES ($1,$2,$3,$4,$5,true,$6::jsonb,$7::jsonb,$8,$8,$8,$8,$8)',
          [id, source.provider, 'seed-' + source.provider + '-' + String(sourceId).padStart(4, '0'), source.slug,
            source.provider === 'kkphim' ? 20 : 10 + index, JSON.stringify({ seed: true }), JSON.stringify(source.streams), sortAt]
        );
      }
    }
    await client.query('INSERT INTO movie_slug_aliases (slug, movie_id, created_at) VALUES ($1,$2,$3)',
      [SEED_ALIAS.slug, SEED.movieId(SEED_ALIAS.target), fixed]);

    for (const person of SEED_PEOPLE) {
      await client.query(
        'INSERT INTO people (id, tmdb_person_id, name, slug, profile_asset_id, profile_source_url, created_at, updated_at) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
        [seedUuid('person:' + person.tmdb_person_id), person.tmdb_person_id, person.name, person.slug,
          person.photo ? SEED.assetId(person.photo) : null, person.photo ? base + '/' + person.photo : null, fixed]
      );
    }
    for (const credit of SEED_CREDITS) {
      await client.query(
        'INSERT INTO movie_credits (media_type, tmdb_id, person_id, role, character_name, ord) VALUES ($1,$2,$3,$4,$5,$6)',
        ['movie', credit.tmdb_id, seedUuid('person:' + credit.person), credit.role, credit.character, credit.ord]
      );
    }

    const reviewMovieId = SEED.movieId(SEED_REVIEW_MOVIE);
    for (const review of SEED_REVIEWS) {
      await client.query(
        'INSERT INTO movie_reviews (id, movie_id, tmdb_review_id, author, author_username, rating, content, tmdb_created_at, ' +
        'tmdb_url, has_spoiler, score, content_hash, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)',
        [seedUuid('review:' + review.tmdb_review_id), reviewMovieId, review.tmdb_review_id, review.author,
          review.author.toLowerCase().replace(/\s+/g, '_'), review.rating, review.content, review.created,
          'https://reviews.seed.test/' + review.tmdb_review_id, review.has_spoiler, review.score,
          createHash('sha256').update(review.content).digest('hex'), fixed]
      );
    }

    await client.query(
      'INSERT INTO movie_review_summaries (media_type, tmdb_id, level, why, watch_if, skip_if, know_before, review_count, model, ' +
      "summarized_at, next_retry_at) VALUES ('movie',$1,$2,$3,$4,$5,$6,$7,'seed',$8, now() + interval '1 year')",
      [SEED.movie(SEED_REVIEW_MOVIE).tmdb_id, SEED_REVIEW_SUMMARY.level, SEED_REVIEW_SUMMARY.why, SEED_REVIEW_SUMMARY.watchIf,
        SEED_REVIEW_SUMMARY.skipIf, SEED_REVIEW_SUMMARY.knowBefore, SEED_REVIEW_COUNT, fixed]
    );

    for (const [index, slug] of SEED_HERO_SLUGS.entries()) {
      await client.query('INSERT INTO hero_trending_entries (position, movie_id, tmdb_id, fetched_at) VALUES ($1,$2,$3,$4)',
        [index + 1, SEED.movieId(slug), SEED.movie(slug).tmdb_id, fixed]);
    }
    await client.query(
      'INSERT INTO hero_trending_refresh_state (singleton, last_success_at, last_attempt_at, last_error, candidate_count, matched_count) ' +
      'VALUES (true, $1, $1, NULL, $2, $2) ON CONFLICT (singleton) DO UPDATE SET last_success_at=EXCLUDED.last_success_at, ' +
      'last_attempt_at=EXCLUDED.last_attempt_at, last_error=NULL, candidate_count=EXCLUDED.candidate_count, ' +
      'matched_count=EXCLUDED.matched_count',
      [fixed, SEED_HERO_SLUGS.length]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return {
    movies: SEED_MOVIES.length,
    people: SEED_PEOPLE.length,
    reviews: SEED_REVIEWS.length,
    images: IMAGE_FILES.length
  };
}
