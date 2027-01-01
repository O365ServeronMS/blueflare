import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createUpsertIdentityGuard, formatProviderIdentityStats, identityMetaOf, pickFindResult, refreshListClaims, resetProviderIdentityCursor, resolveProviderIdentities,
  reviewFingerprint, reviewUnchanged, seasonFromShow
} from '../src/providerIdentitySync.js';
import { claimFromMetadata } from '../src/providerIdentity.js';

const base = {
  providerTmdbMode: 'apply', providerTmdbTiers: ['fill'], providerTmdbOverwritePerDay: 300, providerTmdbBatch: 100,
  providerTmdbLookupsPerCycle: 10, providerTmdbVerify: false, tmdbApiKey: 'k'
};
const film = (extra = {}) => ({
  id: 'm1', title: 'Phim', canonical_slug: 'phim', display_type: 'single', media_type: 'movie', year: 2024, episode_total: '1',
  tmdb_id: null, tmdb_media_type: null, tmdb_season_number: null, imdb_id: null, tmdb_identity_pinned: null, provider_claims: [], ...extra
});
const show = (extra = {}) => film({ title: 'Bộ', canonical_slug: 'bo', display_type: 'series', media_type: 'tv', episode_total: '10', ...extra });
const claim = (provider, tmdbId, type = 'movie', season = null, imdb = null) =>
  ({ provider, meta: { tmdb_id: tmdbId, tmdb_type: type, tmdb_season: season, imdb_id: imdb } });

function harness(rows, settings = {}, extra = {}) {
  resetProviderIdentityCursor();
  const saved = [];
  const assigns = [];
  const imdb = [];
  const deps = {
    settings: { ...base, ...settings },
    list: async () => rows,
    save: async (entry) => { saved.push(entry); },
    assign: async (movieId, input, options) => {
      assigns.push({ movieId, input, options });
      if (options.mode === 'dry-run') return { action: 'planned', plan: 'assign', survivorId: movieId };
      return { action: 'assigned', survivorId: movieId, slugs: ['slug-' + movieId] };
    },
    countOverwrites: async () => 0,
    fillImdb: async (row, id) => { imdb.push([row.id, id]); return true; },
    findTwin: async () => null,
    findHolder: async () => null,
    client: { get: async () => null },
    ...extra
  };
  return { deps, saved, assigns, imdb };
}

test('list items: only identity keys travel, records naming no id are skipped', () => {
  assert.equal(identityMetaOf({ metadata: { title: 'x' } }), null);
  assert.deepEqual(identityMetaOf({ metadata: { title: 'x', tmdb_id: 5, tmdb_type: 'tv', imdb_id: 'tt0012345' } }),
    { tmdb_id: 5, tmdb_type: 'tv', imdb_id: 'tt0012345' });
});

test('a crawled list page refreshes the ids of its items, unless the mode is off', async () => {
  const provider = { name: 'nguonc' };
  const items = [{ slug: 's1', tmdb: 1 }, { slug: 's2', tmdb: null }, { slug: 's3', tmdb: 3 }];
  const normalize = (_p, item) => ({ providerSlug: item.slug, metadata: { title: 't', tmdb_id: item.tmdb, tmdb_type: 'movie' } });
  const updates = [];
  const update = async (name, entries) => { updates.push([name, entries]); return entries.length; };
  assert.equal(await refreshListClaims(provider, items, normalize, { settings: base, update }), 2);
  assert.deepEqual(updates, [['nguonc', [{ slug: 's1', meta: { tmdb_id: 1, tmdb_type: 'movie' } }, { slug: 's3', meta: { tmdb_id: 3, tmdb_type: 'movie' } }]]]);
  assert.equal(await refreshListClaims(provider, items, normalize, { settings: { ...base, providerTmdbMode: 'off' }, update }), 0);
  assert.equal(updates.length, 1);
});

test('fill tier on: an empty row gets the provider id with source provider, guard and pin respected', async () => {
  const h = harness([film({ provider_claims: [claim('nguonc', 10), claim('kkphim', 10)] })]);
  const stats = await resolveProviderIdentities(h.deps);
  assert.equal(stats.assigned, 1);
  const { input, options } = h.assigns[0];
  assert.deepEqual(input, { tmdbId: 10, mediaType: 'movie', season: null });
  assert.equal(options.source, 'provider');
  assert.equal(options.mode, 'apply');
  assert.deepEqual([options.guard, options.respectPin, options.replace, options.allowMerge], [true, true, false, false]);
  assert.equal(options.evidence.tier, 'fill');
  assert.deepEqual(stats.slugs, ['slug-m1']);
  assert.equal(h.saved[0].status, 'done');
});

test('a tier that is not enabled only plans, and dry-run plans everything', async () => {
  const overwrite = film({ tmdb_id: 3, tmdb_media_type: 'movie', provider_claims: [claim('nguonc', 10), claim('kkphim', 10)] });
  const h = harness([overwrite]);
  const stats = await resolveProviderIdentities(h.deps);
  assert.equal(stats.planned, 1);
  assert.equal(h.assigns[0].options.mode, 'dry-run');
  assert.equal(h.assigns[0].options.replace, true);
  assert.equal(h.saved[0].status, 'planned');
  assert.equal(h.saved[0].tier, 'overwrite');

  const dry = harness([film({ provider_claims: [claim('nguonc', 10)] })], { providerTmdbMode: 'dry-run' });
  await resolveProviderIdentities(dry.deps);
  assert.equal(dry.assigns[0].options.mode, 'dry-run');
});

test('the overwrite cap stops season/overwrite writes for the day without a fingerprint', async () => {
  const rows = [
    film({ id: 'a', tmdb_id: 3, tmdb_media_type: 'movie', provider_claims: [claim('nguonc', 10), claim('kkphim', 10)] }),
    film({ id: 'b', tmdb_id: 4, tmdb_media_type: 'movie', provider_claims: [claim('nguonc', 11), claim('kkphim', 11)] })
  ];
  const h = harness(rows, { providerTmdbTiers: ['fill', 'overwrite'], providerTmdbOverwritePerDay: 1 });
  const stats = await resolveProviderIdentities(h.deps);
  assert.deepEqual([stats.assigned, stats.capped], [1, 1]);
  assert.deepEqual(h.saved.map((s) => s.movieId), ['a']);
});

test('disagreeing providers are queued pending for the AI match with both ids', async () => {
  const h = harness([film({ provider_claims: [claim('nguonc', 10), claim('kkphim', 11)] })]);
  const stats = await resolveProviderIdentities(h.deps);
  assert.equal(stats.queued, 1);
  assert.equal(h.assigns.length, 0);
  assert.deepEqual([h.saved[0].status, h.saved[0].reason], ['pending', 'providers-disagree']);
  assert.deepEqual(h.saved[0].candidates, [{ id: 10, type: 'movie' }, { id: 11, type: 'movie' }]);
});

test('a tv id without season: one TMDB season gives season 1, otherwise queued unresolved', async () => {
  const one = harness([show({ provider_claims: [claim('nguonc', 20, 'tv')] })], {}, { client: { get: async () => ({ number_of_seasons: 1, seasons: [] }) } });
  await resolveProviderIdentities(one.deps);
  assert.deepEqual(one.assigns[0].input, { tmdbId: 20, mediaType: 'tv', season: 1 });
  const many = harness([show({ provider_claims: [claim('nguonc', 20, 'tv')] })], {}, { client: { get: async () => ({ number_of_seasons: 3, seasons: [] }) } });
  await resolveProviderIdentities(many.deps);
  assert.equal(many.assigns.length, 0);
  assert.deepEqual([many.saved[0].status, many.saved[0].reason], ['pending', 'season-unresolved']);
});

test('the TMDB lookup budget defers the row without recording it', async () => {
  const rows = [show({ id: 'a', provider_claims: [claim('nguonc', 20, 'tv')] }), show({ id: 'b', provider_claims: [claim('nguonc', 21, 'tv')] })];
  const h = harness(rows, { providerTmdbLookupsPerCycle: 1 }, { client: { get: async () => ({ number_of_seasons: 1 }) } });
  const stats = await resolveProviderIdentities(h.deps);
  assert.deepEqual([stats.assigned, stats.capped, stats.lookups], [1, 1, 1]);
  assert.deepEqual(h.saved.map((s) => s.movieId), ['a']);
});

test('an IMDb id alone is resolved through /find when the result is unique and fits the type', async () => {
  const calls = [];
  const client = { get: async (path) => { calls.push(path); return { movie_results: [{ id: 77 }], tv_results: [] }; } };
  const h = harness([film({ imdb_id: 'tt1234567' })], {}, { client });
  await resolveProviderIdentities(h.deps);
  assert.equal(calls[0], '/find/tt1234567?external_source=imdb_id');
  assert.deepEqual(h.assigns[0].input, { tmdbId: 77, mediaType: 'movie', season: null });
  assert.equal(h.assigns[0].options.evidence.reason, 'imdb-find');

  const clash = harness([film({ imdb_id: 'tt1234567' })], {}, { client: { get: async () => ({ movie_results: [], tv_results: [{ id: 5 }] }) } });
  await resolveProviderIdentities(clash.deps);
  assert.equal(clash.assigns.length, 0);
  assert.deepEqual([clash.saved[0].status, clash.saved[0].reason], ['blocked', 'find-type-mismatch']);
  assert.equal(pickFindResult({ movie_results: [{ id: 1 }], tv_results: [{ id: 2 }] }), null);

  const both = harness([film({ imdb_id: 'tt1234567' })], {}, { client: { get: async () => ({ movie_results: [{ id: 1 }], tv_results: [{ id: 2 }] }) } });
  await resolveProviderIdentities(both.deps);
  assert.deepEqual([both.assigns.length, both.saved[0].status, both.saved[0].reason], [0, 'done', 'find-no-unique-result']);
});

test('imdb is filled only with the fill tier, and a conflict is only reported', async () => {
  const h = harness([film({ provider_claims: [claim('nguonc', 10, 'movie', null, 'tt1111111')] })]);
  await resolveProviderIdentities(h.deps);
  assert.deepEqual(h.imdb, [['m1', 'tt1111111']]);
  const off = harness([film({ provider_claims: [claim('nguonc', 10, 'movie', null, 'tt1111111')] })], { providerTmdbTiers: [] });
  await resolveProviderIdentities(off.deps);
  assert.deepEqual(off.imdb, []);
  const conflict = harness([film({ imdb_id: 'tt2222222', tmdb_id: 10, tmdb_media_type: 'movie', provider_claims: [claim('nguonc', 10, 'movie', null, 'tt1111111')] })]);
  await resolveProviderIdentities(conflict.deps);
  assert.deepEqual(conflict.imdb, []);
  assert.match(conflict.saved[0].outcome, /imdb-conflict/);
});

test('a write that fails is counted and tried again, a refused one is recorded, and the pass goes on', async () => {
  const rows = ['broken', 'pinned', 'same', 'fine'].map((id) => film({ id, provider_claims: [claim('nguonc', 10), claim('kkphim', 10)] }));
  const h = harness(rows, {}, {
    assign: async (movieId) => {
      if (movieId === 'broken') throw new Error('deadlock');
      if (movieId === 'pinned') return { action: 'blocked', reason: 'pinned' };
      if (movieId === 'same') return { action: 'noop' };
      return { action: 'assigned', survivorId: movieId, slugs: ['slug-fine'] };
    }
  });
  const stats = await resolveProviderIdentities(h.deps);
  assert.deepEqual([stats.errors, stats.blocked, stats.noop, stats.assigned, stats.slugs], [1, 1, 1, 1, ['slug-fine']]);
  assert.deepEqual(h.saved.map((entry) => [entry.movieId, entry.status, entry.outcome]),
    [['pinned', 'blocked', 'pinned'], ['same', 'done', 'noop'], ['fine', 'done', 'assigned']], 'no review for the failed one: it is decided again');
  assert.match(formatProviderIdentityStats(stats), /^\[worker\] provider ids mode=apply checked=4 .* errors=1 /);
});

test('merge-disabled waits as planned until the merge tier is on', async () => {
  const h = harness([film({ provider_claims: [claim('nguonc', 10)] })], {}, {
    assign: async () => ({ action: 'blocked', reason: 'merge-disabled', holderSlug: 'other', survivorId: 'm1' })
  });
  const stats = await resolveProviderIdentities(h.deps);
  assert.equal(stats.planned, 1);
  assert.deepEqual([h.saved[0].status, h.saved[0].outcome], ['planned', 'would-merge:other']);
});

test('unchanged fingerprint is skipped; an AI-settled review stays settled until claims change', async () => {
  const row = film({ provider_claims: [claim('nguonc', 10), claim('kkphim', 11)] });
  const claims = row.provider_claims.map((c) => claimFromMetadata(c.provider, c.meta));
  const key = reviewFingerprint(row, claims, base);
  assert.equal(reviewUnchanged({ ...row, review_key: key }, key), true);
  const moved = reviewFingerprint({ ...row, tmdb_id: 10, tmdb_media_type: 'movie' }, claims, base);
  assert.equal(reviewUnchanged({ review_key: key, review_status: 'done', review_outcome: 'ai-assigned' }, moved), true);
  assert.equal(reviewUnchanged({ review_key: key, review_status: 'pending' }, moved), false);
  const h = harness([{ ...row, review_key: key }]);
  const stats = await resolveProviderIdentities(h.deps);
  assert.equal(stats.skipped, 1);
});

test('seasonFromShow: the title marker first, then one season, then the inference', () => {
  assert.deepEqual(seasonFromShow({ title: 'X (Phần 2)' }, null), { season: 2 });
  assert.deepEqual(seasonFromShow({ title: 'X' }, { number_of_seasons: 1 }), { season: 1 });
  assert.equal(seasonFromShow({ title: 'X', year: 2020, episode_total: '10' }, { number_of_seasons: 2, seasons: [] }).season, null);
});

test('a merge under the fill tier counts against the daily cap; once over it, merges wait without a fingerprint', async () => {
  const rows = [
    film({ id: 'a', provider_claims: [claim('nguonc', 10)] }),
    film({ id: 'b', provider_claims: [claim('nguonc', 11)] }),
    film({ id: 'c', provider_claims: [claim('nguonc', 12)] })
  ];
  const seen = [];
  const h = harness(rows, { providerTmdbTiers: ['fill', 'merge'], providerTmdbOverwritePerDay: 1 }, {
    assign: async (movieId, _input, options) => {
      seen.push([movieId, options.allowMerge]);
      if (!options.allowMerge) return { action: 'blocked', reason: 'merge-disabled', holderSlug: 'h', survivorId: movieId };
      return { action: 'merged', survivorId: movieId, slugs: ['s-' + movieId, 'd-' + movieId] };
    }
  });
  const stats = await resolveProviderIdentities(h.deps);
  assert.deepEqual(seen, [['a', true], ['b', false], ['c', false]]);
  assert.deepEqual([stats.merged, stats.capped], [1, 2]);
  assert.deepEqual(h.saved.map((s) => s.movieId), ['a']);
});

test('when the overwrite count cannot be read, the daily cap counts as used up: nothing is rewritten or merged', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const rows = [
    film({ id: 'fill', provider_claims: [claim('nguonc', 10)] }),
    show({ id: 'season', tmdb_id: 20, tmdb_media_type: 'tv', tmdb_season_number: 1, provider_claims: [claim('nguonc', 20, 'tv', 2), claim('kkphim', 20, 'tv', 2)] })
  ];
  const settings = { providerTmdbTiers: ['fill', 'season', 'overwrite', 'merge'] };
  const allowed = harness(rows, settings);
  await resolveProviderIdentities(allowed.deps);
  assert.deepEqual(allowed.assigns.map((a) => [a.movieId, a.options.allowMerge]), [['fill', true], ['season', true]], 'with a count both rows are written');

  const h = harness(rows, settings, { countOverwrites: async () => { throw new Error('statement timeout'); } });
  const stats = await resolveProviderIdentities(h.deps);
  assert.deepEqual(h.assigns.map((a) => [a.movieId, a.options.allowMerge]), [['fill', false]], 'a plain fill goes on, without merging');
  assert.equal(stats.reasons['daily-cap'], 1);
  assert.deepEqual(h.saved.map((s) => s.movieId), ['fill'], 'the capped row keeps no fingerprint, so it is decided again');
  assert.match(String(warn.mock.calls[0].arguments[0]), /overwrite count failed.*statement timeout/);
});

test('a failed imdb write leaves the row undecided; only a unique violation means the id is taken', async () => {
  const rows = [film({ tmdb_id: 10, tmdb_media_type: 'movie', provider_claims: [claim('nguonc', 10, 'movie', null, 'tt0012345')] })];
  const failing = (error) => harness(rows, {}, { fillImdb: async () => { throw error; } });

  const down = failing(new Error('connection terminated'));
  const stats = await resolveProviderIdentities(down.deps);
  assert.deepEqual(down.saved, [], 'no fingerprint: the next batch tries again');
  assert.deepEqual([stats.errors, stats.reasons['imdb-error'], stats.imdbFilled], [1, 1, 0]);

  const taken = failing(Object.assign(new Error('duplicate key'), { code: '23505' }));
  await resolveProviderIdentities(taken.deps);
  assert.match(taken.saved[0].outcome, /imdb-taken/);
});

test('a merge that deletes the row being decided saves no review for it and the pass goes on', async () => {
  const rows = [
    film({ id: 'a', provider_claims: [claim('nguonc', 10)] }),
    film({ id: 'b', provider_claims: [claim('nguonc', 11)] })
  ];
  const h = harness(rows, { providerTmdbTiers: ['fill', 'merge'] }, {
    assign: async (movieId) => movieId === 'a'
      ? { action: 'merged', survivorId: 'h', dropId: 'a', slugs: ['holder', 'drop-a'] }
      : { action: 'assigned', survivorId: movieId, slugs: ['slug-' + movieId] }
  });
  const stats = await resolveProviderIdentities(h.deps);
  assert.deepEqual([stats.merged, stats.assigned], [1, 1]);
  assert.deepEqual(h.saved.map((s) => s.movieId), ['b']);
  assert.deepEqual(stats.slugs.sort(), ['drop-a', 'holder', 'slug-b']);
});

test('verify on: a one-provider fill is written only when the TMDB title exists and fits the year', async () => {
  const rows = [
    film({ id: 'ok', year: 2024, provider_claims: [claim('kkphim', 10)] }),
    film({ id: 'old', year: 2023, provider_claims: [claim('kkphim', 11)] }),
    film({ id: 'gone', year: 2021, provider_claims: [claim('nguonc', 12)] }),
    film({ id: 'both', year: 2010, provider_claims: [claim('nguonc', 13), claim('kkphim', 13)] })
  ];
  const paths = [];
  const bodies = { '/movie/10': { release_date: '2025-02-01' }, '/movie/11': { release_date: '2011-05-05' }, '/movie/12': null };
  const h = harness(rows, { providerTmdbVerify: true }, { client: { get: async (path) => { paths.push(path); return bodies[path]; } } });
  const stats = await resolveProviderIdentities(h.deps);
  assert.deepEqual(h.assigns.map((a) => a.movieId), ['ok', 'both']);
  assert.deepEqual(paths, ['/movie/10', '/movie/11', '/movie/12']);
  assert.equal(stats.queued, 2);
  const queued = h.saved.filter((s) => s.reason === 'provider-unverified');
  assert.deepEqual(queued.map((s) => [s.movieId, s.status, s.outcome]), [['old', 'pending', 'tmdb-year-2011'], ['gone', 'pending', 'tmdb-missing']]);
  assert.deepEqual(queued[0].candidates, [{ id: 11, type: 'movie' }]);
});

test('verify on: a tv season-unknown fill reuses the /tv body and checks the picked season year', async () => {
  const rows = [
    show({ id: 'k', year: 2023, tmdb_id: 35353, tmdb_media_type: 'tv', provider_claims: [claim('kkphim', 35353, 'tv')] }),
    show({ id: 'n', year: 2024, provider_claims: [claim('kkphim', 50, 'tv')] })
  ];
  const paths = [];
  const bodies = {
    '/tv/35353': { number_of_seasons: 1, first_air_date: '2011-01-01', seasons: [{ season_number: 1, air_date: '2011-01-01' }] },
    '/tv/50': { number_of_seasons: 1, first_air_date: '', seasons: [{ season_number: 1, air_date: null }] }
  };
  const h = harness(rows, { providerTmdbVerify: true }, { client: { get: async (path) => { paths.push(path); return bodies[path]; } } });
  await resolveProviderIdentities(h.deps);
  assert.deepEqual(paths, ['/tv/35353', '/tv/50']);
  assert.deepEqual(h.assigns.map((a) => [a.movieId, a.input.season]), [['n', 1]]);
  assert.equal(h.saved.find((s) => s.movieId === 'k').reason, 'provider-unverified');
});

test('the stored key describes the row after its own imdb and tmdb writes', async () => {
  const row = film({ provider_claims: [claim('kkphim', 10, 'movie', null, 'tt1234567')] });
  const h = harness([row]);
  await resolveProviderIdentities(h.deps);
  const after = { ...row, tmdb_id: 10, tmdb_media_type: 'movie', tmdb_season_number: null, imdb_id: 'tt1234567' };
  const claims = row.provider_claims.map((entry) => claimFromMetadata(entry.provider, entry.meta));
  assert.equal(h.saved[0].key, reviewFingerprint(after, claims, { ...h.deps.settings }));
  assert.equal(reviewUnchanged({ ...after, review_key: h.saved[0].key }, reviewFingerprint(after, claims, h.deps.settings)), true);
});

// ---- upsert guard ----------------------------------------------------------------------------

function guardHarness({ existing = null, bodies = {}, settings = {} } = {}) {
  const gets = [];
  const db = { query: async () => ({ rows: existing ? [existing] : [] }) };
  const client = { get: async (path) => { gets.push(path); if (path in bodies) return bodies[path]; throw new Error('404'); } };
  const guard = createUpsertIdentityGuard({ settings: { ...base, providerTmdbVerify: true, ...settings }, db, client });
  return { guard, gets };
}
const incomingFilm = (extra = {}) => ({ provider: 'kkphim', providerSlug: 'phim', year: 2020, tmdbId: 10, tmdbMediaType: 'movie', tmdbSeasonNumber: null, imdbId: 'tt1', ...extra });

test('upsert guard: a fitting TMDB year keeps the tuple, one lookup per title', async () => {
  const { guard, gets } = guardHarness({ bodies: { '/movie/10': { release_date: '2020-05-01' } } });
  assert.equal((await guard(incomingFilm())).tmdbId, 10);
  assert.equal((await guard(incomingFilm({ providerSlug: 'other' }))).tmdbId, 10);
  assert.deepEqual(gets, ['/movie/10']);
});

test('upsert guard: a distant year or an unchecked id strips the tuple and marks imdb as lookup-only; a 404 strips the tuple', async () => {
  const far = guardHarness({ bodies: { '/movie/10': { release_date: '1999-01-01' } } });
  const out = await far.guard(incomingFilm());
  assert.deepEqual([out.tmdbId, out.tmdbMediaType, out.tmdbSeasonNumber, out.imdbId, out.imdbUnverified], [null, null, null, 'tt1', true]);
  const gone = await guardHarness({ bodies: { '/movie/10': null } }).guard(incomingFilm());
  assert.deepEqual([gone.tmdbId, gone.imdbId, gone.imdbUnverified], [null, 'tt1', undefined]);
  const capped = guardHarness({ bodies: { '/movie/10': { release_date: '2020-01-01' } }, settings: { providerTmdbLookupsPerCycle: 0 } });
  const unchecked = await capped.guard(incomingFilm());
  assert.deepEqual([unchecked.tmdbId, unchecked.imdbId, unchecked.imdbUnverified], [null, 'tt1', true]);
});

test('upsert guard: no lookup when nothing would be filled', async () => {
  const held = guardHarness({ existing: { year: 2020, tmdb_id: 99, tmdb_media_type: 'movie', tmdb_season_number: null, tmdb_identity_pinned: false } });
  assert.equal((await held.guard(incomingFilm())).tmdbId, 10);
  const pinned = guardHarness({ existing: { year: 2020, tmdb_id: null, tmdb_identity_pinned: true } });
  assert.equal((await pinned.guard(incomingFilm())).tmdbId, 10);
  const none = guardHarness();
  assert.equal((await none.guard(incomingFilm({ tmdbId: null }))).tmdbId, null);
  const nguonc = guardHarness({ settings: { providerTmdbTiers: [] } });
  assert.equal((await nguonc.guard(incomingFilm({ provider: 'nguonc' }))).imdbId, 'tt1');
  assert.deepEqual([...held.gets, ...pinned.gets, ...none.gets, ...nguonc.gets], []);
  const off = guardHarness({ settings: { providerTmdbVerify: false } });
  assert.equal((await off.guard(incomingFilm())).tmdbId, 10);
  assert.deepEqual(off.gets, []);
});

test('upsert guard: a record the provider turned into another film is checked by its own year, and fails without an answer', async () => {
  const existing = { year: 2015, source_year: '2015', tmdb_id: 99, tmdb_media_type: 'movie', tmdb_season_number: null, tmdb_identity_pinned: false };
  const remake = incomingFilm({ year: 2026 });
  const fits = guardHarness({ existing, bodies: { '/movie/10': { release_date: '2026-05-01' } } });
  assert.equal((await fits.guard(remake)).tmdbId, 10);
  assert.deepEqual(fits.gets, ['/movie/10']);
  const wrong = guardHarness({ existing, bodies: { '/movie/10': { release_date: '2015-05-01' } } });
  assert.equal((await wrong.guard(remake)).tmdbId, null, 'the page\'s year does not vouch for it');
  await assert.rejects(guardHarness({ existing }).guard(remake), /did not confirm/);
  await assert.rejects(guardHarness({ existing, settings: { providerTmdbLookupsPerCycle: 0 } }).guard(remake), /did not confirm/);
});

test('upsert guard: a record the audit moves is checked as a new one, whatever its old page holds', async () => {
  const existing = { year: 2018, tmdb_id: 10, tmdb_media_type: 'movie', tmdb_season_number: null, tmdb_identity_pinned: false, source_year: '2018' };
  const relocate = { relocate: true };
  const wrong = { bodies: { '/movie/10': { title: 'X', release_date: '1950-01-01' } } };
  assert.equal((await guardHarness({ existing, ...wrong }).guard(incomingFilm())).tmdbId, 10, 'staying, its page vouches for it');
  for (const page of [existing, { ...existing, tmdb_identity_pinned: true }, { ...existing, tmdb_id: null }]) {
    assert.equal((await guardHarness({ existing: page, ...wrong }).guard(incomingFilm(), relocate)).tmdbId, null);
  }
  await assert.rejects(guardHarness({ existing }).guard(incomingFilm(), relocate), /did not confirm the film moved/);
  const spent = guardHarness({ existing, ...wrong, settings: { providerTmdbLookupsPerCycle: 0 } });
  assert.equal((await spent.guard(incomingFilm(), relocate)).tmdbId, null, 'asked although the sync spent the cycle\'s lookups');
});

test('upsert guard: a tv season is checked against that season\'s air date', async () => {
  const body = { first_air_date: '2010-01-01', seasons: [{ season_number: 2, air_date: '2020-03-01' }] };
  const ok = guardHarness({ bodies: { '/tv/7': body } });
  assert.equal((await ok.guard(incomingFilm({ tmdbId: 7, tmdbMediaType: 'tv', tmdbSeasonNumber: 2 }))).tmdbId, 7);
  const bad = guardHarness({ bodies: { '/tv/7': body } });
  assert.equal((await bad.guard(incomingFilm({ tmdbId: 7, tmdbMediaType: 'tv', tmdbSeasonNumber: 2, year: 2012 }))).tmdbId, null);
});

test('resolve: an imdb id is not filled next to a TMDB id that is refused, unchecked or not the row\'s', async () => {
  const withImdb = [claim('kkphim', 10, 'movie', null, 'tt0000010')];
  const run = async (row, { settings = {}, bodies = {} } = {}) => {
    const h = harness([film({ provider_claims: withImdb, ...row })], { providerTmdbVerify: true, ...settings },
      { client: { get: async (path) => bodies[path] ?? null } });
    await resolveProviderIdentities(h.deps);
    return h.imdb.map(([, id]) => id);
  };
  const film2024 = { '/movie/10': { release_date: '2024-02-02' } };
  assert.deepEqual(await run({}, { bodies: film2024 }), ['tt0000010'], 'the checked id brings its imdb id');
  assert.deepEqual(await run({}, { bodies: { '/movie/10': { release_date: '1999-01-01' } } }), [], 'another year, another film');
  assert.deepEqual(await run({}, { bodies: film2024, settings: { providerTmdbLookupsPerCycle: 0 } }), [], 'budget spent: decided later');
  assert.deepEqual(await run({ tmdb_id: 99, tmdb_media_type: 'movie' }, { bodies: film2024 }), [], 'the row holds another title');
  assert.deepEqual(await run({ tmdb_identity_pinned: true }, { bodies: film2024 }), [], 'a person refused this title');
  assert.deepEqual(await run({ tmdb_id: 10, tmdb_media_type: 'movie' }, { bodies: film2024 }), ['tt0000010'], 'the row\'s own title');
});

test('resolve: a title found through an imdb id alone must fit the year too', async () => {
  const row = film({ provider_claims: [claim('kkphim', null, null, null, 'tt0000010')] });
  const run = async (date) => {
    const h = harness([row], { providerTmdbVerify: true }, { client: { get: async (path) => (path.startsWith('/find/')
      ? { movie_results: [{ id: 10 }], tv_results: [] } : { release_date: date }) } });
    await resolveProviderIdentities(h.deps);
    return [h.assigns.length, h.imdb.length, h.saved[0]?.reason];
  };
  assert.deepEqual(await run('2024-05-05'), [1, 1, 'imdb-find']);
  assert.deepEqual(await run('1990-05-05'), [0, 0, 'provider-unverified']);
});

// ---- seasons a provider numbered wrong ---------------------------------------------------------

const airing = (...years) => ({ number_of_seasons: years.length, first_air_date: years[0] + '-01-01',
  seasons: years.map((year, i) => ({ season_number: i + 1, episode_count: 24, air_date: year + '-02-01' })) });
const sourced = (entry, record) => ({ ...entry, ...record });
const heldSeason = (number, record, extra = {}) => show({
  tmdb_id: 30, tmdb_media_type: 'tv', tmdb_season_number: number, year: 2020, episode_total: '24',
  provider_claims: [sourced(claim('kkphim', 30, 'tv', number), record)], ...extra
});
const checking = { providerTmdbVerify: true, providerTmdbTiers: ['fill', 'season'] };

test('a stored season that rests on a wrong KKPhim number is rewritten on TMDB\'s word, with the check in the evidence', async () => {
  const row = heldSeason(2, { slug: 'cong-tu', title: 'Công Tử', year: 2020, episode_total: '24' });
  const h = harness([row], checking, { client: { get: async () => airing(2020, 2024) } });
  const stats = await resolveProviderIdentities(h.deps);
  assert.equal(stats.assigned, 1);
  assert.deepEqual(h.assigns[0].input, { tmdbId: 30, mediaType: 'tv', season: 1 });
  assert.equal(h.assigns[0].options.replace, true);
  assert.equal(h.assigns[0].options.evidence.tier, 'season');
  assert.deepEqual(h.assigns[0].options.evidence.seasonChecks, [{ slug: 'cong-tu', claimed: 2, season: 1 }]);
  assert.equal(h.assigns[0].options.evidence.claims[0].season, 2, 'the evidence keeps what the provider sent');
});

test('the season check asks TMDB only for a claim the source\'s own title does not repeat', async () => {
  const gets = [];
  const client = { get: async (path) => { gets.push(path); return airing(2020, 2024); } };
  const rows = [
    heldSeason(2, { slug: 'a-phan-2', title: 'A (Phần 2)', year: 2020, episode_total: '24' }, { id: 'a' }),
    heldSeason(1, { slug: 'b', title: 'B', year: 1999, episode_total: '24' }, { id: 'b' }),
    heldSeason(2, { slug: 'c', title: 'C', year: 2020, episode_total: '24' }, { id: 'c', tmdb_identity_pinned: true })
  ];
  const h = harness(rows, checking, { client });
  const stats = await resolveProviderIdentities(h.deps);
  assert.deepEqual([gets, stats.noop, h.assigns.length], [[], 3, 0]);
});

test('a season TMDB could not be asked about is deferred, not confirmed; the row is decided once more under the check', async () => {
  const row = heldSeason(2, { slug: 'cong-tu', title: 'Công Tử', year: 2024, episode_total: '24' });
  const claims = row.provider_claims.map((entry) => claimFromMetadata(entry.provider, entry.meta));
  row.review_key = reviewFingerprint(row, claims, { ...base, ...checking });
  const down = harness([row], checking, { client: { get: async () => { throw new Error('timeout'); } } });
  const failed = await resolveProviderIdentities(down.deps);
  assert.deepEqual([failed.capped, failed.reasons['lookup-deferred'], down.saved.length], [1, 1, 0]);
  const up = harness([row], checking, { client: { get: async () => airing(2020, 2024) } });
  assert.equal((await resolveProviderIdentities(up.deps)).noop, 1);
  row.review_key = up.saved[0].key;
  assert.equal((await resolveProviderIdentities(harness([row], checking).deps)).skipped, 1);
});

test('without TMDB a doubtful season is decided as claimed instead of waiting for ever, and once more when TMDB is there', async () => {
  const row = heldSeason(2, { slug: 'cong-tu', title: 'Công Tử', year: 2020, episode_total: '24' });
  const off = harness([row], { ...checking, tmdbEnabled: false }, { client: null });
  const stats = await resolveProviderIdentities(off.deps);
  assert.deepEqual([stats.capped, stats.noop, off.saved.length], [0, 1, 1]);
  row.review_key = off.saved[0].key;
  assert.equal((await resolveProviderIdentities(harness([row], checking, { client: { get: async () => airing(2020, 2024) } }).deps)).checked, 1);
});

test('two sources of one page that are different seasons are queued for the audit', async () => {
  const row = heldSeason(2, { slug: 'ha-than-2', title: 'Hạ Thần 2', year: 2024, episode_total: '24' });
  row.provider_claims.push(sourced(claim('kkphim', 30, 'tv', 2), { slug: 'ha-than', title: 'Hạ Thần', year: 2020, episode_total: '24' }));
  const h = harness([row], checking, { client: { get: async () => airing(2020, 2024) } });
  await resolveProviderIdentities(h.deps);
  assert.deepEqual([h.saved[0].reason, h.saved[0].status, h.saved[0].outcome], ['season-disagree', 'pending', 'seasons:1,2']);
});

test('a decision resting on another row or on TMDB\'s season list is asked again after a week; a settled or pinned one is not', () => {
  const now = Date.parse('2026-12-30T00:00:00Z');
  const review = (status, action, reason, days) => ({
    review_key: 'k#x', review_status: status, review_action: action, review_reason: reason, review_decided_at: new Date(now - days * 86_400_000)
  });
  const unchanged = (...args) => reviewUnchanged(review(...args), 'k#x', now);
  assert.equal(unchanged('blocked', 'assign', 'single-provider', 6), true);
  assert.equal(unchanged('blocked', 'assign', 'single-provider', 7), false);
  assert.equal(unchanged('pending', 'queue', 'season-unresolved', 8), false);
  assert.equal(unchanged('pending', 'queue', 'season-vs-title', 8), false);
  assert.equal(unchanged('pending', 'queue', 'providers-disagree', 99), true, 'the AI match ranks these');
  assert.equal(unchanged('blocked', 'blocked', 'pinned', 99), true);
  assert.equal(unchanged('done', 'assign', 'single-provider', 99), true);
});

test('an unresolved season joins the one page of the show that is the same record; a failed look-up decides nothing', async () => {
  const row = show({ provider_claims: [claim('nguonc', 20, 'tv')] });
  const client = { get: async () => ({ number_of_seasons: 3, seasons: [] }) };
  const asked = [];
  const found = harness([row], { providerTmdbVerify: true }, { client, findTwin: async (r, id) => { asked.push([r.id, id]); return { canonical_slug: 'bo-kk', tmdb_season_number: 2 }; } });
  await resolveProviderIdentities(found.deps);
  assert.deepEqual(asked, [['m1', 20]]);
  assert.deepEqual(found.assigns[0].input, { tmdbId: 20, mediaType: 'tv', season: 2 });
  assert.deepEqual([found.assigns[0].options.guard, found.saved[0].reason, found.assigns[0].options.evidence.seasonFrom], [true, 'twin-page', 'twin:bo-kk']);
  const broken = harness([row], {}, { client, findTwin: async () => { throw new Error('db'); } });
  const stats = await resolveProviderIdentities(broken.deps);
  assert.deepEqual([stats.errors, stats.capped, broken.saved.length, broken.assigns.length], [1, 1, 0, 0]);
});

test('upsert guard: a season KKPhim numbered wrong is replaced, one that fits nowhere strips the tuple', async () => {
  const tv = (extra) => incomingFilm({ tmdbId: 7, tmdbMediaType: 'tv', tmdbSeasonNumber: 2, title: 'Bộ', episodeTotal: '24', metadata: { tmdb_season: 2 }, ...extra });
  const guard = () => guardHarness({ bodies: { '/tv/7': airing(2020, 2024) } }).guard;
  const fixed = await guard()(tv({ year: 2020 }));
  assert.deepEqual([fixed.tmdbId, fixed.tmdbSeasonNumber, fixed.imdbUnverified, fixed.metadata.tmdb_season], [7, 1, undefined, 2]);
  assert.equal((await guard()(tv({ year: 2024 }))).tmdbSeasonNumber, 2);
  const lost = await guard()(tv({ year: 2010 }));
  assert.deepEqual([lost.tmdbId, lost.imdbId, lost.imdbUnverified], [null, 'tt1', true]);
  // The row it sits on has the claimed season's year from another source: the record's own year still decides.
  const mixed = guardHarness({ existing: { year: 2024, tmdb_id: null, tmdb_identity_pinned: null }, bodies: { '/tv/7': airing(2020, 2024) } });
  assert.equal((await mixed.guard(tv({ year: 2010 }))).tmdbId, null);
});

test('a row an earlier merge of the batch deleted is not decided: its review would name no movie', async () => {
  const rows = [film({ id: 'a', provider_claims: [claim('nguonc', 10)] }), film({ id: 'b', tmdb_id: 10, tmdb_media_type: 'movie', provider_claims: [claim('kkphim', 10)] })];
  const h = harness(rows, { providerTmdbTiers: ['fill', 'merge'] }, {
    assign: async () => ({ action: 'merged', survivorId: 'a', dropId: 'b', dropSlug: 'kk', slugs: ['nc', 'kk'] })
  });
  const stats = await resolveProviderIdentities(h.deps);
  assert.deepEqual([stats.merged, stats.checked, h.saved.map((entry) => entry.movieId), stats.slugs], [1, 1, ['a'], ['nc', 'kk']]);
});

test('a page of several seasons is never rewritten or merged on one record\'s corrected season', async () => {
  // cuoc-dieu-hanh-trigun-phan-2 held both seasons under the title "(Phần 1)": the marker sent the whole page to season 1.
  const client = { get: async () => airing(2020, 2024) };
  const page = (other) => {
    const row = heldSeason(2, { slug: 'trigun-phan-1', title: 'Trigun (Phần 1)', year: 2020, episode_total: '24' }, { title: 'Trigun (Phần 1)' });
    row.provider_claims.push(other);
    return row;
  };
  const run = async (row) => { const h = harness([row], checking, { client }); await resolveProviderIdentities(h.deps); return h; };
  const second = await run(page(sourced(claim('kkphim', 30, 'tv', 2), { slug: 'trigun-phan-2', title: 'Trigun (Phần 2)', year: 2024 })));
  assert.deepEqual([second.assigns.length, second.saved[0].reason, second.saved[0].status], [0, 'season-disagree', 'pending']);
  const silent = await run(page(sourced(claim('kkphim', null), { slug: 'trigun-ban-khac', title: 'Trigun', year: 2021 })));
  assert.deepEqual([silent.assigns.length, silent.saved[0].reason], [0, 'season-disagree'], 'a record without ids may be another season');
  const nguonc = await run(page(sourced(claim('nguonc', 30, 'tv'), { slug: 'trigun', title: 'Trigun', year: 2020 })));
  assert.deepEqual(nguonc.assigns[0].input, { tmdbId: 30, mediaType: 'tv', season: 1 }, 'the other provider\'s record is no second season');
});

test('a correction outvotes a stored season only when that season rests on the claim it corrects', async () => {
  // sieu-nhan-vu-tru: season 6 was settled from elsewhere, KKPhim claims 30 and dates the page with the show's first years.
  const row = { ...heldSeason(30, { slug: 'sieu-nhan', title: 'Siêu Nhân', year: 2020, episode_total: '24' }), tmdb_season_number: 2 };
  const h = harness([row], checking, { client: { get: async () => airing(2020, 2024) } });
  await resolveProviderIdentities(h.deps);
  assert.deepEqual([h.assigns.length, h.saved[0].reason], [0, 'season-single-dissent']);
});

test('a season the other provider\'s title contradicts is not corrected into it', async () => {
  const row = heldSeason(2, { slug: 'x', title: 'X', year: 2020, episode_total: '24' });
  row.provider_claims.push(sourced(claim('nguonc', 30, 'tv'), { slug: 'x-phan-2', title: 'X (Phần 2)', year: 2020, episode_total: '24' }));
  const h = harness([row], checking, { client: { get: async () => airing(2020, 2024) } });
  await resolveProviderIdentities(h.deps);
  assert.deepEqual([h.assigns.length, h.saved[0].reason], [0, 'season-disagree']);
});

test('no season is taken from a page TMDB is about to move, and an unanswered look-up decides nothing', async () => {
  const row = show({ id: 'nc', title: 'X (Phần 2)', canonical_slug: 'x-phan-2', year: 2021, episode_total: '24',
    provider_claims: [sourced(claim('nguonc', 30, 'tv'), { slug: 'x-phan-2', title: 'X (Phần 2)', year: 2021 })] });
  const holder = { ...heldSeason(2, { slug: 'x', title: 'X', year: 2020, episode_total: '24' }), id: 'kk' };
  const run = async (held, get) => {
    const h = harness([row], checking, { client: { get }, findHolder: async (identity, except) => { assert.deepEqual([identity.id, identity.season, except], [30, 2, 'nc']); return held; } });
    return { ...h, stats: await resolveProviderIdentities(h.deps) };
  };
  const waits = await run(holder, async () => airing(2020, 2021));
  assert.deepEqual([waits.assigns.length, waits.saved[0].status, waits.saved[0].action, waits.saved[0].outcome, waits.stats.lookups], [0, 'blocked', 'assign', 'holder-season', 1]);
  const right = await run({ ...heldSeason(2, { slug: 'x-2', title: 'X', year: 2021, episode_total: '24' }), id: 'kk' }, async () => airing(2020, 2021));
  assert.equal(right.assigns.length, 1);
  const down = await run(holder, async () => { throw new Error('timeout'); });
  assert.deepEqual([down.assigns.length, down.saved.length, down.stats.capped], [0, 0, 1]);
});

test('a page that took another in is not decided from the sources it had before', async () => {
  const rows = [film({ id: 'a', provider_claims: [claim('nguonc', 10)] }), film({ id: 'b', tmdb_id: 10, tmdb_media_type: 'movie', provider_claims: [claim('kkphim', 10)] })];
  const h = harness(rows, { providerTmdbTiers: ['fill', 'merge'] }, {
    assign: async () => ({ action: 'merged', survivorId: 'b', dropId: 'a', dropSlug: 'nc', slugs: ['nc', 'kk'] })
  });
  const stats = await resolveProviderIdentities(h.deps);
  assert.deepEqual([stats.merged, stats.checked, h.saved.length], [1, 1, 0]);
});
