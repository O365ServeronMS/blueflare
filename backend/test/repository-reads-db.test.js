import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

// The read side of src/repository.js and the view models in src/viewmodels.js, in-process, against
// the synthetic seed (testkit/seed.js) in a per-file database. Odd inputs go straight to the
// repository (the HTTP layer trims some of them first): every one must answer, never throw a
// Postgres error such as 42P18 (untyped parameter) or 22P02 (bad cast).
const TEST_DB = process.env.TEST_DATABASE_URL || '';
const enabled = Boolean(TEST_DB && /test/i.test(new URL(TEST_DB).pathname));
const dbTest = enabled ? test : test.skip;

const PUBLIC_BASE = 'http://reads.test.invalid';
const ODD_SLUGS = [
  "o'brien", '"quoted"', '%', '_', '%_%', '\\', '\\\\x', '$1', '?', '[]', '{}', '{"slug":"hanh-dong"}',
  'hành-động', 'NULL', ' ', 'a'.repeat(500), '\u0000x'.slice(1), '😀', 'hanh-dong;drop table movies', '../etc'
];

let database;
let pool;
let repo;
let views;
let SEED;

const slugsOf = (rows) => rows.map((row) => row.canonical_slug);
const readyMovies = () => SEED.order('phim-moi-cap-nhat');
const seedCount = (predicate) => readyMovies().map((slug) => SEED.movie(slug)).filter(predicate).length;

before(async () => {
  if (!enabled) return;
  const stack = await import('../testkit/stack.js');
  const seed = await import('../testkit/seed.js');
  SEED = seed.SEED;
  database = await stack.createTestDatabase(TEST_DB, 'repository-reads');
  process.env.DATABASE_URL = database.url;
  process.env.PUBLIC_BASE_URL = PUBLIC_BASE;
  ({ pool } = await import('../src/db.js'));
  repo = await import('../src/repository.js');
  views = await import('../src/viewmodels.js');
  await seed.seedCatalog(pool, { imageBaseUrl: 'https://localhost:9/img' });
});

after(async () => {
  if (!enabled) return;
  await pool?.end().catch(() => {});
  await database?.drop().catch(() => {});
});

// ---- listCanonical ------------------------------------------------------------------------------

dbTest('listCanonical: every list type in seed order, hidden rows excluded, counts exact', async () => {
  for (const type of SEED.listTypes) {
    const result = await repo.listCanonical({ type, page: 1, limit: 24 });
    assert.deepEqual(slugsOf(result.rows), SEED.firstPage(type), type);
    assert.equal(result.totalItems, SEED.count(type), type);
    assert.equal(result.totalPages, SEED.totalPages(type), type);
    for (const hidden of SEED.hiddenSlugs) assert.ok(!slugsOf(result.rows).includes(hidden));
  }
  const last = SEED.totalPages('phim-le');
  assert.deepEqual(slugsOf((await repo.listCanonical({ type: 'phim-le', page: last })).rows), SEED.page('phim-le', last));
});

dbTest('listCanonical: odd page and limit values are clamped, never an error', async () => {
  const last = SEED.totalPages('phim-le');
  const cases = [
    [0, 1], [-1, 1], ['abc', 1], [null, 1], [undefined, 1], [NaN, 1], [2.9, 2], ['3', 3],
    [last + 1, last], [10001, last], [Number.MAX_SAFE_INTEGER, last], [Infinity, last]
  ];
  for (const [input, expected] of cases) {
    const result = await repo.listCanonical({ type: 'phim-le', page: input });
    assert.equal(result.page, expected, 'page ' + String(input));
    assert.deepEqual(slugsOf(result.rows), SEED.page('phim-le', expected), 'page ' + String(input));
  }
  assert.equal((await repo.listCanonical({ type: 'phim-le', limit: 1000 })).limit, 64);
  assert.equal((await repo.listCanonical({ type: 'phim-le', limit: -5 })).limit, 1);
  assert.equal((await repo.listCanonical({ type: 'phim-le', limit: 0 })).limit, 24);
  assert.equal((await repo.listCanonical({ type: 'phim-le', limit: 'x' })).limit, 24);
});

dbTest('listCanonical: an unknown type is no filter (the whole ready catalog)', async () => {
  for (const type of ['unknown', '', "phim-le'", 'tostring', 'hasownproperty']) {
    const result = await repo.listCanonical({ type, page: 1 });
    assert.equal(result.totalItems, SEED.count('phim-moi-cap-nhat'), JSON.stringify(type));
  }
});

// Regression: was a 5xx before the fix.
dbTest('listCanonical: inherited object keys as type behave like any unknown type', async () => {
  for (const type of ['__proto__', 'constructor']) {
    const result = await repo.listCanonical({ type, page: 1 });
    assert.equal(result.totalItems, SEED.count('phim-moi-cap-nhat'), type);
    assert.equal((await views.buildList(type, 1)).data.titlePage, 'Danh sách phim');
  }
});

dbTest('listCanonical: genre, country, type and keyword filters combine with correct parameter numbering', async () => {
  const genre = SEED.genres[1].slug;
  const country = SEED.countries[1].slug;
  const expected = readyMovies().filter((slug) => {
    const row = SEED.movie(slug);
    return row.media_type === 'movie' && row.genres.some((g) => g.slug === genre) &&
      row.countries.some((c) => c.slug === country) && /thu nghiem/.test(row.title.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase());
  });
  assert.ok(expected.length > 0, 'the seed has rows for this combination');
  const result = await repo.listCanonical({ type: 'phim-le', genre, country, keyword: 'Thử nghiệm', page: 1, limit: 64 });
  assert.deepEqual(slugsOf(result.rows), expected.slice(0, 64));
  assert.equal(result.totalItems, expected.length);
});

dbTest('genre/country filters: known slugs match the seed; odd slugs answer an empty page (42P18 class)', async () => {
  for (const genre of SEED.genres) {
    const result = await repo.listCanonical({ genre: genre.slug, limit: 64 });
    assert.equal(result.totalItems, seedCount((row) => row.genres.some((g) => g.slug === genre.slug)), genre.slug);
  }
  for (const country of SEED.countries) {
    const result = await repo.listCanonical({ country: country.slug, limit: 64 });
    assert.equal(result.totalItems, seedCount((row) => row.countries.some((c) => c.slug === country.slug)), country.slug);
  }
  for (const slug of ODD_SLUGS) {
    for (const field of ['genre', 'country']) {
      const result = await repo.listCanonical({ [field]: slug, page: 2 });
      assert.deepEqual([result.totalItems, result.page, result.rows.length], [0, 1, 0],
        field + ' ' + JSON.stringify(slug.slice(0, 20)));
    }
  }
  // An empty slug is no filter at all (server.js passes '' through for a missing ?slug=).
  assert.equal((await repo.listCanonical({ genre: '' })).totalItems, SEED.count('phim-moi-cap-nhat'));
});

dbTest('buildGenre/buildCountry: name from the taxonomy, the slug itself when unknown, same response shape', async () => {
  const genre = await views.buildGenre('tinh-cam', 1);
  assert.equal(genre.status, 'success');
  assert.equal(genre.data.titlePage, 'Tình Cảm');
  assert.equal(genre.data.params.pagination.totalItemsPerPage, 24);
  const country = await views.buildCountry('han-quoc', 1);
  assert.equal(country.data.titlePage, 'Hàn Quốc');
  for (const slug of ["o'brien", '%', 'khong-ton-tai']) {
    const unknown = await views.buildGenre(slug, 3);
    assert.equal(unknown.data.titlePage, slug);
    assert.deepEqual(unknown.data.items, []);
    assert.deepEqual(unknown.data.params.pagination, { totalItems: 0, totalItemsPerPage: 24, currentPage: 1, totalPages: 1 });
    assert.equal((await views.buildCountry(slug, 1)).data.titlePage, slug);
  }
});

// ---- search -------------------------------------------------------------------------------------

dbTest('search: diacritics/case-insensitive on title and original title; LIKE metacharacters are not wildcards', async () => {
  const search = async (keyword) => slugsOf((await repo.listCanonical({ keyword, limit: 64 })).rows);
  assert.deepEqual(await search('hạ cánh nơi anh'), ['seed-le-diacritics']);
  assert.deepEqual(await search('HA CANH NOI ANH'), ['seed-le-diacritics']);
  assert.deepEqual(await search('Ha  Canh,  noi-anh!'), ['seed-le-diacritics'], 'punctuation and runs of spaces fold');
  assert.deepEqual(await search('crash landing'), ['seed-le-diacritics'], 'original title');
  assert.deepEqual(await search('đặc biệt'), ['seed-le-diacritics']);
  assert.deepEqual(await search('100%'), ['seed-le-100', 'seed-le-percent'], "'%' is dropped, not a wildcard");
  assert.deepEqual(await search('_that_'), ['seed-le-percent']);
  assert.deepEqual(await search("o'brien"), ['seed-le-quotes']);
  assert.deepEqual(await search('"trích dẫn"'), ['seed-le-quotes']);
  assert.deepEqual(await search('a'.repeat(500)), []);
  assert.deepEqual(await search('không có phim nào tên này'), []);
  assert.ok(!(await search('đã ẩn')).length, 'hidden rows are never found');
});

dbTest('search: a keyword with no letters or digits matches like an empty search (the whole catalog)', async () => {
  // normalizeTitle strips '%', '_', quotes: what is left is '%%'. Documented, not a wildcard injection.
  const all = (await repo.listCanonical({ keyword: '', page: 1 })).totalItems;
  assert.equal(all, SEED.count('phim-moi-cap-nhat'));
  for (const keyword of ['%', '_', "'", '"', '\\', '%%%', '  ']) {
    assert.equal((await repo.listCanonical({ keyword, page: 1 })).totalItems, all, JSON.stringify(keyword));
  }
  const built = await views.buildSearch('%', 1);
  assert.equal(built.data.titlePage, 'Tìm kiếm: %');
});

// ---- cards and aliases --------------------------------------------------------------------------

dbTest('parseCardSlugs/cardsCacheKey: trim, dedupe in request order, oversize slugs dropped, 61 is too many', async () => {
  assert.deepEqual(views.parseCardSlugs(' a , b,a,,c '), { slugs: ['a', 'b', 'c'] });
  assert.deepEqual(views.parseCardSlugs(''), { slugs: [] });
  assert.deepEqual(views.parseCardSlugs(null), { slugs: [] });
  assert.deepEqual(views.parseCardSlugs('x'.repeat(201) + ',ok'), { slugs: ['ok'] });
  const sixty = Array.from({ length: 60 }, (_, i) => 's' + i);
  assert.equal(views.parseCardSlugs(sixty.join(',')).slugs.length, 60);
  assert.deepEqual(views.parseCardSlugs([...sixty, 's60'].join(',')), { error: 'too_many_slugs' });
  assert.equal(views.parseCardSlugs([...sixty, 's0'].join(',')).slugs.length, 60, 'duplicates do not count');
  assert.equal(views.cardsCacheKey(['b', 'a']), views.cardsCacheKey(['a', 'b']));
  assert.notEqual(views.cardsCacheKey(['a']), views.cardsCacheKey(['a', 'b']));
  assert.match(views.cardsCacheKey(['a']), /^cards:[0-9a-f]{32}$/);
});

dbTest('buildCards: request order kept, hidden/unknown dropped, an alias answers under the alias slug', async () => {
  const request = ['seed-le-003', 'missing', SEED.alias.slug, 'seed-le-hidden', 'seed-le-001', SEED.alias.target, "o'brien", '%'];
  const { items } = await views.buildCards(request);
  assert.deepEqual(items.map((item) => item.slug), ['seed-le-003', SEED.alias.slug, 'seed-le-001', SEED.alias.target]);
  const [, aliased, , target] = items;
  assert.equal(aliased._id, target._id, 'alias resolves to the same movie');
  assert.deepEqual(await views.buildCards([]), { items: [] });
  assert.deepEqual(await repo.listReadyBySlugs([]), []);
  const reversed = await views.buildCards([...request].reverse());
  assert.deepEqual(reversed.items.map((item) => item.slug), items.map((item) => item.slug).reverse());
});

dbTest('findMovie: canonical, provider slug, alias; hidden/unknown null; only available sources, by priority', async () => {
  const canonical = await repo.findMovie('seed-le-two-sources');
  assert.equal(canonical.movie.canonical_slug, 'seed-le-two-sources');
  assert.deepEqual(canonical.sources.map((s) => s.provider), ['nguonc', 'kkphim'], 'priority 10 before 20');
  assert.equal((await repo.findMovie('seed-le-two-sources-kk')).movie.canonical_slug, 'seed-le-two-sources');
  assert.equal((await repo.findMovie(SEED.alias.slug)).movie.canonical_slug, SEED.alias.target);
  for (const slug of ['seed-le-hidden', 'seed-bo-hidden', 'missing', ...ODD_SLUGS]) {
    assert.equal(await repo.findMovie(slug), null, JSON.stringify(slug.slice(0, 20)));
  }
  await pool.query("UPDATE movie_provider_sources SET availability=false WHERE provider_slug='seed-le-two-sources-kk'");
  try {
    assert.deepEqual((await repo.findMovie('seed-le-two-sources')).sources.map((s) => s.provider), ['nguonc']);
  } finally {
    await pool.query("UPDATE movie_provider_sources SET availability=true WHERE provider_slug='seed-le-two-sources-kk'");
  }
  assert.equal(await repo.findMovieIdBySlug('missing'), null);
  assert.equal(await repo.findMovieIdBySlug(SEED.alias.slug), SEED.movieId(SEED.alias.target));
});

// ---- view models --------------------------------------------------------------------------------

dbTest('card(): path-only image URLs keyed by asset id, season titles, stale TMDB score hidden, ratings', async () => {
  const [first] = (await views.buildCards(['seed-le-001'])).items;
  const seedRow = SEED.movie('seed-le-001');
  assert.equal(first.thumb_url, PUBLIC_BASE + '/i/m/' + SEED.assetId(seedRow.thumb) + '.webp');
  assert.equal(first.poster_url, PUBLIC_BASE + '/i/d/' + SEED.assetId(seedRow.poster) + '.webp');
  assert.equal(first.imdb.vote_average, seedRow.ratings.imdb);
  // tmdb_id is bigint: pg hands it over as a string and the card passes it through unchanged.
  assert.deepEqual(first.tmdb, { id: '800001', type: 'movie', season: null, vote_average: null, vote_count: null });

  const cards = Object.fromEntries((await views.buildCards([
    'seed-bo-vuong-quoc-phan-2', 'seed-bo-vuong-quoc', 'seed-le-score-stale', 'seed-le-score-tmdb',
    'seed-le-score-rt', 'seed-le-no-image'
  ])).items.map((item) => [item.slug, item]));
  assert.equal(cards['seed-bo-vuong-quoc-phan-2'].name, 'Vương Quốc Bóng Đêm (Phần 2)');
  assert.equal(cards['seed-bo-vuong-quoc-phan-2'].tmdb.season, 2);
  assert.equal(cards['seed-bo-vuong-quoc'].name, 'Vương Quốc Bóng Đêm');
  assert.deepEqual([cards['seed-le-score-stale'].tmdb.vote_average, cards['seed-le-score-stale'].tmdb.vote_count], [null, null]);
  assert.deepEqual([cards['seed-le-score-tmdb'].tmdb.vote_average, cards['seed-le-score-tmdb'].tmdb.vote_count], [7.7, 3000]);
  assert.deepEqual(cards['seed-le-score-rt'].rotten, { tomatometer: 91, audience: 85 });
  assert.equal(cards['seed-le-no-image'].thumb_url, '');
  assert.equal(cards['seed-le-no-image'].poster_url, '');
  assert.equal(cards['seed-le-no-image'].sort_rating, undefined, 'only listByRating rows carry sort_rating');
});

dbTest('buildList: titles per type; sort=rating only on the sortable types, with sort_rating on each card', async () => {
  const titles = { 'phim-moi-cap-nhat': 'Phim mới cập nhật', 'phim-le': 'Phim lẻ', 'phim-bo': 'Phim bộ', 'hoat-hinh': 'Hoạt hình', 'tv-shows': 'TV Shows', other: 'Danh sách phim' };
  for (const [type, title] of Object.entries(titles)) assert.equal((await views.buildList(type, 1)).data.titlePage, title);

  const rated = await views.buildList('phim-le', 1, 'rating');
  assert.ok(rated.data.items.every((item) => item.sort_rating && item.sort_rating.value > 0));
  const values = rated.data.items.map((item) => item.sort_rating.value);
  assert.ok(!rated.data.items.some((item) => SEED.hiddenSlugs.includes(item.slug)));
  assert.notDeepEqual(rated.data.items.map((item) => item.slug), SEED.firstPage('phim-le'));
  assert.ok(values.length === 24);

  for (const type of ['phim-moi-cap-nhat', 'hoat-hinh']) {
    const ignored = await views.buildList(type, 1, 'rating');
    assert.deepEqual(ignored.data.items.map((item) => item.slug), SEED.firstPage(type), type + ': sort ignored');
  }
  const unknownSort = await views.buildList('phim-le', 1, 'bogus');
  assert.deepEqual(unknownSort.data.items.map((item) => item.slug), SEED.firstPage('phim-le'));
});

dbTest('listByRating: unsupported type throws; past-the-end page clamps; one row per tv show', async () => {
  await assert.rejects(repo.listByRating({ type: 'phim-moi-cap-nhat' }), /unsupported type/);
  await assert.rejects(repo.listByRating({ type: 'hoat-hinh' }), /unsupported type/);
  const first = await repo.listByRating({ type: 'phim-le', page: 1 });
  const beyond = await repo.listByRating({ type: 'phim-le', page: 10001 });
  assert.equal(beyond.page, first.totalPages);
  assert.equal(beyond.totalItems, first.totalItems);
  assert.ok(beyond.rows.length > 0);
  assert.ok(!beyond.rows.some((row) => 'rating_total' in row));
  for (const page of [0, -1, 'abc']) assert.equal((await repo.listByRating({ type: 'phim-le', page })).page, 1);

  const shows = await repo.listByRating({ type: 'phim-bo', limit: 64 });
  const kingdom = shows.rows.filter((row) => row.canonical_slug.startsWith('seed-bo-vuong-quoc'));
  assert.equal(kingdom.length, 1, 'three seasons of one tmdb id are one entry');
  assert.equal(kingdom[0].canonical_slug, 'seed-bo-vuong-quoc', 'the season-less row represents the show');
});

dbTest('buildMovie: unknown null; credits, first reviews, episodes and sources for a seeded movie', async () => {
  assert.equal(await views.buildMovie('missing'), null);
  assert.equal(await views.buildMovie('seed-le-hidden'), null);
  const detail = await views.buildMovie(SEED.reviewMovie);
  assert.equal(detail.status, true);
  assert.equal(detail.movie.slug, SEED.reviewMovie);
  assert.equal(detail.movie.reviewCount, SEED.reviewCount);
  assert.equal(detail.movie.reviews.length, views.DETAIL_REVIEW_COUNT);
  assert.deepEqual(detail.movie.people.cast.map((person) => person.character), ['Vai 1', 'Bạn Thân', 'Phản Diện']);
  assert.deepEqual(detail.movie.people.directors.map((person) => person.slug), [SEED.director.slug]);
  assert.equal(detail.movie.people.cast[0].photo, PUBLIC_BASE + '/i/m/' + SEED.assetId('person-01.jpg') + '.webp');
  assert.equal(detail.movie.people.cast[2].photo, '', 'no photo: empty, not a broken URL');
  assert.equal(detail.episodes.length, 1);
  assert.deepEqual(detail.sources.map((source) => source.provider), ['nguonc']);

  const noIdentity = await views.buildMovie('seed-le-score-none');
  assert.deepEqual(noIdentity.movie.people, { cast: [], directors: [] });
  assert.equal(noIdentity.movie.reviewCount, 0);
  const noStream = await views.buildMovie('seed-le-no-stream');
  assert.deepEqual(noStream.episodes, []);
  assert.equal(noStream.sources.length, 1);
  assert.equal((await views.buildMovie(SEED.alias.slug)).movie.slug, SEED.alias.target, 'alias resolves to canonical');
});

dbTest('buildReviews: unknown null; pages are disjoint, stable and cover every review; past-the-end empty', async () => {
  assert.equal(await views.buildReviews('missing', 1, 10), null);
  const seen = [];
  for (let page = 1; page <= 5; page += 1) {
    const result = await views.buildReviews(SEED.reviewMovie, page, 10);
    assert.equal(result.totalPages, 5);
    assert.equal(result.reviewCount, SEED.reviewCount);
    seen.push(...result.reviews.map((review) => review.id));
  }
  assert.equal(seen.length, SEED.reviewCount);
  assert.equal(new Set(seen).size, SEED.reviewCount);
  const again = await views.buildReviews(SEED.reviewMovie, 2, 10);
  assert.deepEqual(again.reviews.map((review) => review.id), seen.slice(10, 20));
  assert.deepEqual((await views.buildReviews(SEED.reviewMovie, 9, 10)).reviews, []);
  const empty = await views.buildReviews('seed-le-score-none', 1, 10);
  assert.deepEqual([empty.reviews, empty.reviewCount, empty.totalPages], [[], 0, 1]);
  assert.deepEqual([views.reviewsLimit('abc'), views.reviewsLimit(0), views.reviewsLimit(3.7), views.reviewsLimit(500)], [10, 10, 3, 20]);
});

dbTest('buildPerson: unknown null; filmography paging, role filter, invalid role means all', async () => {
  assert.equal(await views.buildPerson('missing', 1, 'all'), null);
  assert.equal(await views.buildPerson("o'brien", 1, 'all'), null);
  const actor = SEED.prolificActor;
  const page1 = await views.buildPerson(actor.slug, 1, 'cast');
  assert.equal(page1.data.person.name, actor.name);
  assert.equal(page1.data.titlePage, actor.name);
  assert.equal(page1.data.params.pagination.totalItems, 30);
  assert.equal(page1.data.params.pagination.totalPages, 2);
  assert.equal(page1.data.items.length, 24);
  const page2 = await views.buildPerson(actor.slug, 2, 'cast');
  assert.equal(page2.data.items.length, 6);
  const all = [...page1.data.items, ...page2.data.items].map((item) => item.slug);
  assert.equal(new Set(all).size, 30);
  assert.equal(all[0], 'seed-le-001', 'newest first');
  assert.equal((await views.buildPerson(actor.slug, 99, 'cast')).data.params.pagination.currentPage, 2);

  assert.equal((await views.buildPerson(actor.slug, 1, 'director')).data.params.pagination.totalItems, 0);
  const director = await views.buildPerson(SEED.director.slug, 1, 'director');
  assert.equal(director.data.params.pagination.totalItems, 5);
  for (const role of ['all', 'bogus', undefined, "cast'"]) {
    assert.equal((await views.buildPerson(SEED.director.slug, 1, role)).data.params.pagination.totalItems, 5, String(role));
  }
  const noPhoto = SEED.people.find((person) => !person.photo);
  assert.equal((await views.buildPerson(noPhoto.slug, 1, 'all')).data.person.photo, '');
});

dbTest('taxonomy: counts per slug from ready rows, sorted by name; invalid field throws', async () => {
  const genres = (await views.buildTaxonomy('genres')).data.items;
  assert.deepEqual(genres.map((item) => item.name), [...genres.map((item) => item.name)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  for (const genre of SEED.genres) {
    const item = genres.find((entry) => entry.slug === genre.slug);
    assert.equal(item.count, seedCount((row) => row.genres.some((g) => g.slug === genre.slug)), genre.slug);
  }
  const countries = (await views.buildTaxonomy('countries')).data.items;
  assert.equal(countries.length, SEED.countries.length);
  await assert.rejects(repo.taxonomy('movies'), /Invalid taxonomy field/);
  await assert.rejects(repo.taxonomyName('genres; drop', 'x'), /Invalid taxonomy field/);
  assert.equal(await repo.taxonomyName('genres', ''), '');
  assert.equal(await repo.taxonomyName('genres', 'hanh-dong'), 'Hành Động');
  assert.equal(await repo.taxonomyName('countries', "o'brien"), "o'brien");
});

dbTest('buildHome: hero from the trending snapshot in order, with synopsis; rails sized 24/16/16/16', async () => {
  const home = await views.buildHome();
  assert.deepEqual(home.heroMovies.map((item) => item.slug), [...SEED.heroSlugs]);
  assert.ok(home.heroMovies.every((item) => typeof item.content === 'string' && item.content.length));
  assert.deepEqual(home.newMovies.items.map((item) => item.slug), SEED.firstPage('phim-moi-cap-nhat'));
  assert.deepEqual(home.phimLe.items.map((item) => item.slug), SEED.firstPage('phim-le').slice(0, 16));
  assert.deepEqual(home.phimBo.items.map((item) => item.slug), SEED.order('phim-bo').slice(0, 16));
  assert.deepEqual(home.hoatHinh.items.map((item) => item.slug), SEED.order('hoat-hinh').slice(0, 16));
  assert.ok(!('content' in home.newMovies.items[0]), 'list cards stay lean');
});

dbTest('buildHome: without a trending snapshot the hero falls back to playable phim-le rows with images', async () => {
  const saved = (await pool.query('SELECT * FROM hero_trending_entries ORDER BY position')).rows;
  await pool.query('DELETE FROM hero_trending_entries');
  try {
    const home = await views.buildHome();
    const expected = SEED.firstPage('phim-le').filter((slug) => {
      const row = SEED.movie(slug);
      return (row.thumb || row.poster) && row.sources.some((source) => source.streams.length);
    });
    assert.deepEqual(home.heroMovies.map((item) => item.slug), expected);
  } finally {
    for (const row of saved) {
      await pool.query('INSERT INTO hero_trending_entries (position, movie_id, tmdb_id, fetched_at) VALUES ($1,$2,$3,$4)',
        [row.position, row.movie_id, row.tmdb_id, row.fetched_at]);
    }
  }
});

dbTest('buildRecommendations: unknown/hidden empty; never the movie itself; only playable rows with images', async () => {
  assert.deepEqual(await views.buildRecommendations('missing'), { items: [] });
  assert.deepEqual(await views.buildRecommendations('seed-le-hidden'), { items: [] });
  assert.deepEqual(await views.buildRecommendations("o'brien"), { items: [] });
  const { items } = await views.buildRecommendations('seed-le-002');
  assert.ok(items.length > 0);
  assert.ok(!items.some((item) => item.slug === 'seed-le-002'));
  for (const item of items) {
    const row = SEED.movie(item.slug);
    assert.equal(row.catalog_state, 'ready');
    assert.ok(row.thumb || row.poster, item.slug);
    assert.ok(row.sources.some((source) => source.streams.length), item.slug);
  }
});
