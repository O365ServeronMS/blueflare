import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  HIT,
  MISS,
  assertCatalog200,
  assertCatalog404,
  assertListEnvelope,
  assertMissThenHit,
  call,
  httpEnabled,
  openHttpContext
} from '../testkit/http-helpers.js';

// HTTP contract of the per-title endpoints: detail, recommendations, person, reviews and cards
// (backend/API.md "Detail payload", "Person", "Reviews"; infra/CLOUDFLARE.md for the 404 headers).
// Gated on TEST_DATABASE_URL and TEST_REDIS_URL (httpEnabled); verify.sh selects DB files by that name.
const dbTest = httpEnabled ? test : test.skip;

let ctx;
let SEED;
const get = (path, options) => call(ctx.api.url, path, options);
const slugs = (items) => items.map((item) => item.slug);
const variantUrl = (variant, file) => ctx.api.url + '/i/' + variant + '/' + SEED.assetId(file) + '.webp';

before(async () => {
  if (!httpEnabled) return;
  ctx = await openHttpContext('http-detail');
  SEED = ctx.SEED;
});

after(async () => {
  await ctx?.close();
});

dbTest('/api/movie/:slug: detail payload, MISS then HIT, path-only image variants', async () => {
  const result = await assertMissThenHit(ctx.api.url, '/api/movie/seed-le-001');
  const { movie, episodes, sources } = result.body;
  assert.equal(result.body.status, true);
  assert.equal(movie.slug, 'seed-le-001');
  assert.equal(movie._id, SEED.movieId('seed-le-001'));
  assert.equal(movie.name, SEED.movie('seed-le-001').title);
  const seeded = SEED.movie('seed-le-001');
  // thumb_url is the portrait m variant, poster_url the landscape d variant, keyed by image_assets.id.
  assert.equal(movie.thumb_url, variantUrl('m', seeded.thumb));
  assert.equal(movie.poster_url, variantUrl('d', seeded.poster));
  assert.ok(Array.isArray(episodes) && episodes.length === 1);
  assert.equal(episodes[0].server_data[0].link_embed, 'https://embed.seed.test/seed-le-001/1');
  assert.ok(Array.isArray(sources));
  assert.ok(!result.text.includes('?url='), 'no legacy signed image URL is emitted');
});

dbTest('/api/movie/:slug: people and the first two reviews ride along', async () => {
  const { body } = await get('/api/movie/' + SEED.reviewMovie);
  const { people, reviews, reviewCount } = body.movie;
  assert.deepEqual(Object.keys(people).sort(), ['cast', 'directors']);
  assert.deepEqual(slugs(people.cast), [SEED.people[0].slug, SEED.people[2].slug, SEED.people[3].slug], 'cast in credit order');
  assert.deepEqual(slugs(people.directors), [SEED.director.slug]);
  for (const person of [...people.cast, ...people.directors]) {
    assert.deepEqual(Object.keys(person).sort(), ['character', 'name', 'photo', 'slug']);
  }
  assert.equal(people.cast[0].character, 'Vai 1');
  assert.equal(people.cast[0].photo, variantUrl('m', SEED.people[0].photo));
  assert.equal(people.cast[2].photo, '', 'a person without a photo has an empty photo');
  assert.equal(reviewCount, SEED.reviewCount);
  assert.equal(reviews.length, 2);
  // Page 1 at limit 2 of the reviews endpoint, same order.
  const page = await get('/api/movies/' + SEED.reviewMovie + '/reviews?limit=2');
  assert.deepEqual(reviews.map((review) => review.id), page.body.reviews.map((review) => review.id));

  const bare = await get('/api/movie/seed-le-no-stream');
  assertCatalog200(bare);
  assert.deepEqual(bare.body.movie.people, { cast: [], directors: [] });
  assert.deepEqual(bare.body.movie.reviews, []);
  assert.equal(bare.body.movie.reviewCount, 0);
  assert.deepEqual(bare.body.episodes, []);
});

dbTest('/api/movie/:slug: an alias resolves to its canonical row', async () => {
  const alias = await get('/api/movie/' + SEED.alias.slug);
  assertCatalog200(alias, MISS);
  assert.equal(alias.body.movie.slug, SEED.alias.target);
  assert.equal(alias.body.movie._id, SEED.movieId(SEED.alias.target));
});

dbTest('/api/movie/:slug: hidden and unknown slugs are 404 with the short public cache', async () => {
  for (const slug of [...SEED.hiddenSlugs, 'khong-ton-tai', 'SEED-LE-001-X', encodeURIComponent("o'brien %_")]) {
    const first = await get('/api/movie/' + slug);
    assertCatalog404(first, 'Movie not found');
    const again = await get('/api/movie/' + slug);
    assertCatalog404(again, 'Movie not found');
  }
});

dbTest('/api/recommendations/:slug: cached card rail; unknown or hidden slug is an empty rail', async () => {
  const result = await assertMissThenHit(ctx.api.url, '/api/recommendations/seed-le-001');
  assert.ok(Array.isArray(result.body.items) && result.body.items.length > 0);
  for (const item of result.body.items) {
    assert.notEqual(item.slug, 'seed-le-001');
    assert.ok(!SEED.hiddenSlugs.includes(item.slug));
    assert.match(item.thumb_url, /\/i\/m\/[0-9a-f-]{36}\.webp$/);
  }
  for (const slug of ['khong-ton-tai', 'seed-le-hidden']) {
    const empty = await get('/api/recommendations/' + slug);
    assertCatalog200(empty, MISS);
    assert.deepEqual(empty.body, { items: [] });
  }
});

dbTest('/api/person/:slug: envelope, role filter and paging', async () => {
  const actor = SEED.prolificActor;
  const first = await assertMissThenHit(ctx.api.url, '/api/person/' + actor.slug);
  const pagination = assertListEnvelope(first.body, { titlePage: actor.name });
  assert.deepEqual(first.body.data.person, { name: actor.name, slug: actor.slug, photo: variantUrl('m', actor.photo) });
  assert.deepEqual(pagination, { totalItems: 30, totalItemsPerPage: SEED.pageSize, currentPage: 1, totalPages: 2 });

  const second = await get('/api/person/' + actor.slug + '?page=2');
  assertCatalog200(second, MISS);
  assert.equal(second.body.data.items.length, 30 - SEED.pageSize);
  assert.equal(second.body.data.params.pagination.currentPage, 2);
  const all = [...slugs(first.body.data.items), ...slugs(second.body.data.items)];
  assert.equal(new Set(all).size, 30, 'pages do not overlap');
  const expected = Array.from({ length: 30 }, (_, index) => 'seed-le-' + String(index + 1).padStart(3, '0'));
  assert.deepEqual([...all].sort(), expected);

  const cast = await get('/api/person/' + actor.slug + '?role=cast');
  assertCatalog200(cast, MISS);
  assert.equal(cast.body.data.params.pagination.totalItems, 30);
  const asDirector = await get('/api/person/' + actor.slug + '?role=director');
  assert.equal(asDirector.body.data.params.pagination.totalItems, 0);
  assert.deepEqual(asDirector.body.data.items, []);

  const director = await get('/api/person/' + SEED.director.slug + '?role=director');
  assert.deepEqual([...slugs(director.body.data.items)].sort(), ['seed-le-001', 'seed-le-002', 'seed-le-003', 'seed-le-004', 'seed-le-005']);
  const directorAsCast = await get('/api/person/' + SEED.director.slug + '?role=cast');
  assert.equal(directorAsCast.body.data.params.pagination.totalItems, 0);

  // An invalid role falls back to `all`: the same cache key, so a Valkey hit with the same body.
  for (const role of ['bogus', 'ALL', '']) {
    const fallback = await get('/api/person/' + actor.slug + '?role=' + role);
    assertCatalog200(fallback, HIT);
    assert.equal(fallback.text, first.text);
  }
  const beyond = await get('/api/person/' + actor.slug + '?page=50');
  assertCatalog200(beyond);
  assert.deepEqual(beyond.body.data.items, second.body.data.items, 'page is clamped to the last page');
});

dbTest('/api/person/:slug: unknown slug is 404 { error } with the short public cache, not an empty list', async () => {
  for (const slug of ['khong-ton-tai', 'nguyen-van-dien-1', encodeURIComponent('%_\'"')]) {
    assertCatalog404(await get('/api/person/' + slug), 'Person not found');
    assertCatalog404(await get('/api/person/' + slug + '?role=cast&page=2'), 'Person not found');
  }
});

dbTest('/api/movies/:slug/reviews: envelope, fields, spoilers first, MISS then HIT', async () => {
  const path = '/api/movies/' + SEED.reviewMovie + '/reviews';
  const first = await assertMissThenHit(ctx.api.url, path);
  const { reviews, reviewCount, page, limit, totalPages } = first.body;
  assert.deepEqual(Object.keys(first.body).sort(), ['limit', 'page', 'reviewCount', 'reviews', 'totalPages']);
  assert.equal(reviewCount, SEED.reviewCount);
  assert.equal(page, 1);
  assert.equal(limit, 10);
  assert.equal(totalPages, Math.ceil(SEED.reviewCount / 10));
  assert.equal(reviews.length, 10);
  for (const review of reviews) {
    assert.deepEqual(Object.keys(review).sort(), ['author', 'content', 'createdAt', 'hasSpoiler', 'id', 'rating', 'url']);
    assert.ok(review.rating === null || (review.rating >= 0 && review.rating <= 10));
    assert.equal(typeof review.content, 'string');
    assert.ok(!Number.isNaN(Date.parse(review.createdAt)));
  }
  const spoilerCount = SEED.reviewCount / 5;
  assert.ok(reviews.slice(0, spoilerCount).every((review) => review.hasSpoiler), 'spoilers lead the order');
  assert.ok(reviews.slice(spoilerCount).every((review) => !review.hasSpoiler));
});

dbTest('/api/movies/:slug/reviews: order is stable across pages and limits, no gaps or repeats', async () => {
  const collect = async (limit) => {
    const ids = [];
    const first = await get('/api/movies/' + SEED.reviewMovie + '/reviews?limit=' + limit);
    for (let pageNumber = 1; pageNumber <= first.body.totalPages; pageNumber += 1) {
      const result = await get('/api/movies/' + SEED.reviewMovie + '/reviews?limit=' + limit + '&page=' + pageNumber);
      assertCatalog200(result);
      assert.equal(result.body.page, pageNumber);
      ids.push(...result.body.reviews.map((review) => review.id));
    }
    return ids;
  };
  const byTen = await collect(10);
  const byTwenty = await collect(20);
  const byTwo = await collect(2);
  assert.equal(byTen.length, SEED.reviewCount);
  assert.equal(new Set(byTen).size, SEED.reviewCount);
  assert.deepEqual(byTwenty, byTen);
  assert.deepEqual(byTwo, byTen);
});

dbTest('/api/movies/:slug/reviews: limit and page bounds', async () => {
  const base = '/api/movies/' + SEED.reviewMovie + '/reviews';
  for (const [value, expected] of [['0', 10], ['-3', 10], ['abc', 10], ['1', 1], ['20', 20], ['21', 20], ['1000', 20], ['2.7', 2]]) {
    const result = await get(base + '?limit=' + value);
    assertCatalog200(result);
    assert.equal(result.body.limit, expected, 'limit=' + value);
    assert.equal(result.body.reviews.length, expected);
  }
  // Out-of-range limits share the clamped key: limit=21 and limit=20 are the same cache entry.
  const clamped = await get(base + '?limit=500');
  assertCatalog200(clamped, HIT);
  for (const value of ['0', '-1', 'abc']) {
    const result = await get(base + '?page=' + value);
    assert.equal(result.body.page, 1, 'page=' + value);
  }
  const beyond = await get(base + '?page=99');
  assertCatalog200(beyond);
  // Unlike the lists, reviews do not clamp: a page past the end is an empty page.
  assert.equal(beyond.body.page, 99);
  assert.deepEqual(beyond.body.reviews, []);
  assert.equal(beyond.body.reviewCount, SEED.reviewCount);

  const none = await get('/api/movies/seed-le-002/reviews');
  assertCatalog200(none, MISS);
  assert.deepEqual(none.body, { reviews: [], reviewCount: 0, page: 1, limit: 10, totalPages: 1 });
});

dbTest('/api/movies/:slug/reviews: unknown or hidden slug is 404 with the short public cache', async () => {
  for (const slug of ['khong-ton-tai', 'seed-le-hidden', 'seed-bo-hidden']) {
    assertCatalog404(await get('/api/movies/' + slug + '/reviews'), 'Movie not found');
    assertCatalog404(await get('/api/movies/' + slug + '/reviews?page=2&limit=5'), 'Movie not found');
  }
});

dbTest('/api/cards: dedupe, order preserved, alias resolved, hidden and unknown dropped', async () => {
  const requested = ['seed-le-003', 'seed-bo-001', 'seed-le-003', SEED.alias.slug, 'seed-le-hidden', 'khong-ton-tai', 'seed-le-001'];
  const result = await get('/api/cards?slugs=' + requested.map(encodeURIComponent).join(','));
  assertCatalog200(result, MISS);
  assert.deepEqual(slugs(result.body.items), ['seed-le-003', 'seed-bo-001', SEED.alias.slug, 'seed-le-001']);
  assert.equal(result.body.items[2]._id, SEED.movieId(SEED.alias.target), 'the alias card is its canonical row');
  for (const item of result.body.items) assert.match(item.thumb_url, /\/i\/m\/[0-9a-f-]{36}\.webp$/);

  const repeat = await get('/api/cards?slugs=' + requested.join(','));
  assertCatalog200(repeat, HIT);
  assert.equal(repeat.text, result.text);
  // Whitespace and empty parts are ignored.
  const spaced = await get('/api/cards?slugs=' + encodeURIComponent(' seed-le-003 ,,seed-bo-001,'));
  assertCatalog200(spaced, MISS);
  assert.deepEqual(slugs(spaced.body.items), ['seed-le-003', 'seed-bo-001']);

  const empty = await get('/api/cards');
  assertCatalog200(empty);
  assert.deepEqual(empty.body, { items: [] });
});

dbTest('/api/cards: the key is the sorted slug set, so a reversed list gets the same body', async () => {
  const list = ['seed-le-010', 'seed-le-011', 'seed-le-012'];
  const forward = await get('/api/cards?slugs=' + list.join(','));
  assertCatalog200(forward, MISS);
  assert.deepEqual(slugs(forward.body.items), list);
  const reversed = await get('/api/cards?slugs=' + [...list].reverse().join(','));
  assertCatalog200(reversed, HIT);
  assert.equal(reversed.text, forward.text);
});

dbTest('/api/cards: more than 60 distinct slugs is 400 too_many_slugs, no-store', async () => {
  const sixty = Array.from({ length: 60 }, (_, index) => 'seed-le-' + String(index + 1).padStart(3, '0'));
  const ok = await get('/api/cards?slugs=' + sixty.join(','));
  assertCatalog200(ok);
  assert.equal(ok.body.items.length, 60);
  // 60 distinct plus duplicates is still fine: the cap counts distinct slugs.
  const withDuplicates = await get('/api/cards?slugs=' + [...sixty, ...sixty.slice(0, 10)].join(','));
  assertCatalog200(withDuplicates);

  const tooMany = await get('/api/cards?slugs=' + [...sixty, 'seed-le-061'].join(','));
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.headers.get('cache-control'), 'no-store');
  assert.equal(tooMany.headers.get('x-blueflare-cache'), null);
  assert.deepEqual(tooMany.body, { error: 'too_many_slugs' });
});
