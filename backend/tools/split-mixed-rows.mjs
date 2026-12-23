#!/usr/bin/env node
/**
 * One-off repair: give films that share one movie row, because a provider sent one TMDB/IMDb id for
 * unrelated titles, a row of their own. Which source belongs where is decided in the plan, not here.
 *
 *   node tools/split-mixed-rows.mjs <plan.json> [--apply --undo-file FILE] [--invalidate]
 *   node tools/split-mixed-rows.mjs --undo FILE [--invalidate]
 *
 * Default is a dry run: checks the plan against the database and prints it, writes nothing. Plan entry:
 *   { row, keep: ["kkphim:slug"], rename?, clear?, pin?, out: [{ sources: [...], slug | into, pin?, aliases? }] }
 * `keep` stays on the row; each `out` group goes to a new page `slug` or to the existing page `into`.
 * `clear` drops an identity that fits none of the row's films, and pins; `pin` stops the provider pass from
 * folding the row back, or filling the id again, while the provider keeps sending the wrong one. `rename`
 * frees the old slug for the film it names; an old slug nobody takes stays as an alias of the row.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Pure. Walks the entries in order on a copy of the state, so an entry may use a slug or a source an earlier one
 * freed. state: { rows: [{ id, slug, ready, sources: [{ key, available }] }], aliases: [{ slug, row }] }.
 */
export function resolveSplitPlan(plan, state) {
  const rows = new Map(state.rows.map((row) => [row.slug, { ...row, sources: new Map(row.sources.map((s) => [s.key, s.available])) }]));
  const aliases = new Map(state.aliases.map((alias) => [alias.slug, alias.row]));
  const steps = [];
  const errors = [];
  for (const entry of plan) {
    const fail = (reason) => errors.push({ row: entry.row, reason });
    const row = rows.get(entry.row);
    if (!row || !row.ready) { fail('row missing or not ready'); continue; }
    const listed = [...entry.keep, ...entry.out.flatMap((group) => group.sources)];
    const available = [...row.sources].filter(([, ok]) => ok).map(([key]) => key);
    const unknown = listed.filter((key) => !row.sources.has(key));
    const forgotten = available.filter((key) => !listed.includes(key));
    if (new Set(listed).size !== listed.length) { fail('a source is listed twice'); continue; }
    if (unknown.length) { fail('not on the row: ' + unknown.join(', ')); continue; }
    if (forgotten.length) { fail('not in the plan: ' + forgotten.join(', ')); continue; }
    if (!entry.keep.some((key) => row.sources.get(key))) { fail('nothing available stays on the row'); continue; }

    const finalSlug = entry.rename ?? entry.row;
    const taken = new Set([...rows.keys()].filter((slug) => slug !== entry.row));
    taken.add(finalSlug);
    const wanted = entry.out.filter((group) => !group.into).map((group) => group.slug);
    const clash = [...(entry.rename && rows.has(entry.rename) ? [entry.rename] : []),
      ...wanted.filter((slug, index) => taken.has(slug) || wanted.indexOf(slug) !== index)];
    if (clash.length) { fail('slug taken: ' + clash.join(', ')); continue; }
    const lost = entry.out.filter((group) => group.into && !rows.get(group.into)?.ready).map((group) => group.into);
    if (lost.length) { fail('page to join is missing: ' + lost.join(', ')); continue; }

    rows.delete(entry.row);
    row.slug = finalSlug;
    rows.set(finalSlug, row);
    aliases.delete(finalSlug);
    const groups = entry.out.map((group) => {
      const target = group.into ? rows.get(group.into) : { id: null, slug: group.slug, ready: true, sources: new Map() };
      if (!group.into) { rows.set(group.slug, target); aliases.delete(group.slug); }
      for (const key of group.sources) { target.sources.set(key, true); row.sources.delete(key); }
      for (const slug of group.aliases ?? []) aliases.set(slug, target.slug);
      return { sources: group.sources, slug: target.slug, into: group.into ?? null, pin: group.pin === true, aliases: group.aliases ?? [] };
    });
    const oldSlugFree = entry.rename && !rows.has(entry.row) && !groups.some((group) => group.aliases.includes(entry.row));
    if (oldSlugFree) aliases.set(entry.row, finalSlug);
    steps.push({
      row: entry.row, slug: finalSlug, renamed: Boolean(entry.rename), aliasOld: Boolean(oldSlugFree), keep: entry.keep,
      clear: entry.clear === true, pin: entry.pin === true || entry.clear === true, groups
    });
  }
  return { steps, errors };
}

/** Pure. source key -> slug of its page once every step ran: a later step may rename a page or move a source again. */
export function plannedPlaces(steps) {
  const places = new Map();
  for (const step of steps) {
    for (const [key, slug] of places) if (slug === step.row) places.set(key, step.slug);
    for (const key of step.keep) places.set(key, step.slug);
    for (const group of step.groups) for (const key of group.sources) places.set(key, group.slug);
  }
  return places;
}

export async function loadSplitState(db, plan) {
  const slugs = [...new Set(plan.flatMap((entry) => [entry.row, entry.rename, ...entry.out.flatMap((g) => [g.slug, g.into, ...(g.aliases ?? [])])]).filter(Boolean))];
  const rows = (await db.query(
    "SELECT m.id, m.canonical_slug AS slug, m.catalog_state='ready' AS ready, COALESCE((SELECT jsonb_agg(jsonb_build_object(" +
    "'key', s.provider || ':' || s.provider_slug, 'available', s.availability)) FROM movie_provider_sources s WHERE s.movie_id=m.id), '[]'::jsonb) AS sources " +
    'FROM movies m WHERE m.canonical_slug = ANY($1::text[])', [slugs])).rows;
  const aliases = (await db.query(
    'SELECT a.slug, m.canonical_slug AS row FROM movie_slug_aliases a JOIN movies m ON m.id=a.movie_id WHERE a.slug = ANY($1::text[])', [slugs])).rows;
  return { rows, aliases };
}

// The row that stays gets its content from its own sources only, written whole, so nothing of the films that left
// survives. NguonC first: it is the primary provider, except for its year when that is one early (repository.js
// mergedYear). Images come with the re-ingest, which checks their hosts.
const CONTENT = [
  ['title', 'title'], ['original_title', 'originalTitle'], ['normalized_title', 'normalizedTitle'],
  ['normalized_original_title', 'normalizedOriginalTitle'], ['media_type', 'mediaType'], ['display_type', 'displayType'],
  ['overview', 'overview'],
  ['quality', 'quality'], ['language', 'language'], ['status', 'status'], ['episode_current', 'episodeCurrent'],
  ['episode_total', 'episodeTotal'], ['duration', 'duration'], ['actors', 'actors'], ['directors', 'directors'],
  ['genres', 'genres'], ['countries', 'countries'], ['provider_updated_at', 'providerUpdatedAt']
];
const LISTS = new Set(['actors', 'directors', 'genres', 'countries']);
const filled = (value) => value !== null && value !== undefined && value !== '' && !(Array.isArray(value) && !value.length);

function ownYear(records) {
  const yearOf = (provider) => records.filter((record) => record.provider === provider).map((record) => record.year).find(filled) ?? null;
  const [nguonc, kkphim] = [yearOf('nguonc'), yearOf('kkphim')];
  return nguonc === null || (kkphim !== null && nguonc === kkphim - 1) ? kkphim : nguonc;
}

/** Pure. records: normalized details of the sources that stay -> [[column, value]]. */
export function ownContent(records) {
  const ordered = [...records].sort((a, b) => (b.provider === 'nguonc') - (a.provider === 'nguonc'));
  return [...CONTENT.map(([column, field]) => {
    const value = ordered.map((record) => record[field]).find(filled) ?? null;
    return [column, LISTS.has(column) ? JSON.stringify(value ?? []) : value];
  }), ['year', ownYear(records)], ['primary_provider', ordered[0].provider],
  ...['thumb_source_url', 'poster_source_url', 'thumb_asset_id', 'poster_asset_id'].map((column) => [column, null])];
}

// What other passes derived from an identity that was wrong.
const EMPTY_DERIVED = "imdb_id=NULL, ratings='{}'::jsonb, mdblist_status='none', mdblist_checked_at=NULL, mdblist_tomatoes=NULL, mdblist_audience=NULL, " +
  'tmdb_lookup_id=NULL, tmdb_lookup_status=NULL, tmdb_lookup_checked_at=NULL, tmdb_match_id=NULL, tmdb_match_media_type=NULL, tmdb_match_status=NULL, ' +
  "tmdb_match_evidence=NULL, tmdb_match_checked_at=NULL, tmdb_image_fallback_status='none', tmdb_image_fallback_id=NULL, " +
  'tmdb_image_fallback_checked_at=NULL, reviews_checked_at=NULL, reviews_next_retry_at=NULL';

async function inTransaction(pool, run) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function snapshot(client, ids, slugs) {
  const rows = (await client.query('SELECT to_jsonb(m) AS row FROM movies m WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids])).rows.map((r) => r.row);
  const sources = (await client.query(
    "SELECT id::text, movie_id, provider || ':' || provider_slug AS key, availability FROM movie_provider_sources WHERE movie_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [ids])).rows;
  const aliases = (await client.query('SELECT slug, movie_id FROM movie_slug_aliases WHERE movie_id = ANY($1::uuid[]) OR slug = ANY($2::text[])', [ids, slugs])).rows;
  return { rows, sources, aliases };
}

const takeSlug = (client, slug) => client.query('DELETE FROM movie_slug_aliases WHERE slug=$1', [slug]);
const pointAlias = (client, slug, movieId) => client.query(
  'INSERT INTO movie_slug_aliases (slug, movie_id) VALUES ($1,$2) ON CONFLICT (slug) DO UPDATE SET movie_id=EXCLUDED.movie_id', [slug, movieId]);
const setPin = (client, movieId) => client.query('UPDATE movies SET tmdb_identity_pinned=true WHERE id=$1', [movieId]);

/**
 * deps: pool, detail(key) -> normalized record, upsert(normalized), clearIdentity(client, movieId), record(undo entry)
 * before the commit, forget(undo entry) when the entry was not applied after all.
 */
export async function applySplitStep(step, deps) {
  const { pool, detail, upsert, clearIdentity, record, forget } = deps;
  const ingest = step.groups.length > 0 || step.clear;
  const fetched = new Map();
  for (const key of ingest ? [...step.groups.flatMap((g) => g.sources), ...step.keep] : []) {
    try { fetched.set(key, await detail(key)); } catch (error) { fetched.set(key, null); deps.warn?.(key + ': ' + error.message); }
  }
  const has = (keys) => keys.some((key) => fetched.get(key));
  if (ingest && (!has(step.keep) || step.groups.some((group) => !has(group.sources)))) return { row: step.row, status: 'skipped', reason: 'provider detail missing', slugs: [] };

  const movie = async (client, slug) => (await client.query('SELECT id FROM movies WHERE canonical_slug=$1', [slug])).rows[0]?.id;
  let undo = null;
  await inTransaction(pool, async (client) => {
    const rowId = await movie(client, step.row);
    const targets = [];
    for (const group of step.groups) targets.push(group.into ? await movie(client, group.into) : randomUUID());
    const existing = [rowId, ...targets.filter((_, index) => step.groups[index].into)];
    const before = await snapshot(client, existing, [step.row, step.slug, ...step.groups.flatMap((g) => [g.slug, ...g.aliases])]);
    if (!rowId || before.rows.length !== new Set(existing).size) throw new Error('a row changed since the plan was checked');
    const listed = new Set([...step.keep, ...step.groups.flatMap((group) => group.sources)]);
    const present = before.sources.filter((source) => source.movie_id === rowId);
    if (present.some((source) => source.availability && !listed.has(source.key)) || [...listed].some((key) => !present.some((source) => source.key === key))) {
      throw new Error('sources changed since the plan was checked');
    }
    undo = { entry: randomUUID(), row: step.row, cleared: step.clear, created: targets.filter((_, index) => !step.groups[index].into), ...before };
    record(undo);
    if (step.renamed) {
      await takeSlug(client, step.slug);
      await client.query('UPDATE movies SET canonical_slug=$2, updated_at=now() WHERE id=$1', [rowId, step.slug]);
    }
    for (const [index, group] of step.groups.entries()) {
      const first = fetched.get(group.sources.find((key) => fetched.get(key)));
      if (!group.into) {
        await takeSlug(client, group.slug);
        await client.query(
          'INSERT INTO movies (id, canonical_slug, title, normalized_title, media_type, display_type, year, primary_provider, catalog_state, ready_at, catalog_sort_at) ' +
          "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ready',now(),$9)",
          [targets[index], group.slug, first.title, first.normalizedTitle, first.mediaType, first.displayType, first.year, first.provider, first.providerUpdatedAt]);
      }
      const moved = await client.query(
        "UPDATE movie_provider_sources SET movie_id=$1, updated_at=now() WHERE movie_id=$2 AND provider || ':' || provider_slug = ANY($3::text[])",
        [targets[index], rowId, group.sources]);
      if (moved.rowCount !== group.sources.length) throw new Error('sources not moved: ' + group.slug);
      for (const slug of group.aliases) await pointAlias(client, slug, targets[index]);
      if (group.pin) await setPin(client, targets[index]);
    }
    if (step.aliasOld) await pointAlias(client, step.row, rowId);
    if (ingest) {
      const content = ownContent(step.keep.map((key) => fetched.get(key)).filter(Boolean));
      await client.query('UPDATE movies SET ' + content.map(([column], index) => column + '=$' + (index + 2)).join(', ') + ', updated_at=now() WHERE id=$1',
        [rowId, ...content.map(([, value]) => value)]);
    }
    if (step.clear) {
      await clearIdentity(client, rowId);
      await client.query('UPDATE movies SET ' + EMPTY_DERIVED + ' WHERE id=$1', [rowId]);
      await client.query('DELETE FROM movie_reviews WHERE movie_id=$1', [rowId]);
    }
    if (step.pin) await setPin(client, rowId);
  }).catch((error) => { if (undo) forget(undo); throw error; });
  // The row that stays first: the films that left are compared with it when they carry its ids. In a group KKPhim
  // first and NguonC, whose fields win, last.
  const order = (keys) => [...keys].sort((a, b) => a.startsWith('nguonc') - b.startsWith('nguonc'));
  const failed = [];
  for (const key of [...order(step.keep), ...step.groups.flatMap((group) => order(group.sources))]) {
    if (!fetched.get(key)) continue;
    try { await upsert(fetched.get(key)); } catch (error) { failed.push(key + ': ' + error.message); }
  }
  if (failed.length) {
    const slugs = await undoSplitEntry(undo, deps);
    forget(undo);
    return { row: step.row, status: 'undone', reason: failed.join('; '), slugs };
  }
  return { row: step.row, status: 'applied', slugs: await slugsOf(pool, [...undo.rows.map((row) => row.id), ...undo.created], [step.row]) };
}

/** Every slug a page of these rows answers to: canonical, alias and provider slugs (findMovie resolves all three). */
async function slugsOf(db, ids, more = []) {
  const { rows } = await db.query(
    'SELECT canonical_slug AS slug FROM movies WHERE id = ANY($1::uuid[]) UNION SELECT slug FROM movie_slug_aliases WHERE movie_id = ANY($1::uuid[]) ' +
    'UNION SELECT provider_slug FROM movie_provider_sources WHERE movie_id = ANY($1::uuid[])', [ids]);
  return [...new Set([...rows.map((row) => row.slug), ...more])];
}

/**
 * Puts one recorded entry back: sources, rows, slugs, aliases. Rows the split created are hidden, never deleted; the
 * reviews `clear` dropped are fetched again. Raw columns, not tmdbIdentity.js: the snapshot is the log.
 */
export async function undoSplitEntry(entry, { pool }) {
  const touched = await slugsOf(pool, [...entry.rows.map((row) => row.id), ...entry.created]);
  await inTransaction(pool, async (client) => {
    const ids = entry.rows.map((row) => row.id);
    for (const source of entry.sources) await client.query('UPDATE movie_provider_sources SET movie_id=$2, updated_at=now() WHERE id=$1', [source.id, source.movie_id]);
    await client.query("UPDATE movies SET catalog_state='unavailable', tmdb_id=NULL, tmdb_media_type=NULL, tmdb_season_number=NULL, imdb_id=NULL, " +
      "canonical_slug='undone-' || id, updated_at=now() WHERE id = ANY($1::uuid[])", [entry.created]);
    await client.query("UPDATE movies SET canonical_slug='undoing-' || id, tmdb_id=NULL, tmdb_media_type=NULL, tmdb_season_number=NULL, imdb_id=NULL WHERE id = ANY($1::uuid[])", [ids]);
    await client.query('DELETE FROM movie_slug_aliases WHERE movie_id = ANY($1::uuid[]) OR slug = ANY($2::text[])', [[...ids, ...entry.created], entry.rows.map((row) => row.canonical_slug)]);
    for (const row of entry.rows) {
      const columns = Object.keys(row).filter((name) => name !== 'id');
      await client.query('UPDATE movies SET ' + columns.map((name) => `"${name}"=r."${name}"`).join(', ') +
        ' FROM jsonb_populate_record(null::movies, $2::jsonb) r WHERE movies.id=$1', [row.id, JSON.stringify(row)]);
    }
    for (const alias of entry.aliases) await pointAlias(client, alias.slug, alias.movie_id);
    if (entry.cleared) await client.query('UPDATE movies SET reviews_checked_at=NULL, reviews_next_retry_at=NULL WHERE id = ANY($1::uuid[])', [ids]);
  });
  return slugsOf(pool, entry.rows.map((row) => row.id), touched);
}

async function main(args) {
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  const { pool } = await import('../src/db.js');
  const { config } = await import('../src/config.js');
  const touched = new Set();
  if (args.includes('--undo')) {
    const lines = readFileSync(option('--undo'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const forgotten = new Set(lines.map((line) => line.forget));
    const entries = lines.filter((line) => line.rows && !forgotten.has(line.entry));
    for (const entry of entries.reverse()) for (const slug of await undoSplitEntry(entry, { pool })) touched.add(slug);
    console.log('undone entries=' + entries.length);
  } else {
    const plan = JSON.parse(readFileSync(args[0], 'utf8'));
    const { steps, errors } = resolveSplitPlan(plan, await loadSplitState(pool, plan));
    for (const step of steps) {
      console.log(step.row + (step.renamed ? ' => ' + step.slug : '') + (step.clear ? ' [clear id]' : '') + (step.pin ? ' [pin]' : '') + ' keeps ' + step.keep.join(', '));
      for (const group of step.groups) console.log('   ' + (group.into ? 'joins ' : 'new   ') + group.slug + (group.pin ? ' [pin]' : '') + ' <- ' + group.sources.join(', '));
    }
    const groups = steps.flatMap((step) => step.groups);
    console.log('entries=' + steps.length + ' new=' + groups.filter((g) => !g.into).length + ' joined=' + groups.filter((g) => g.into).length + ' refused=' + errors.length);
    for (const error of errors) console.error('REFUSED ' + error.row + ': ' + error.reason);
    if (args.includes('--apply')) {
      const file = option('--undo-file');
      if (errors.length || !file) throw new Error(errors.length ? 'plan refused, nothing written' : '--apply needs --undo-file');
      const [{ upsertCanonical }, { createUpsertIdentityGuard }, { rewriteTmdbIdentity }, { NguoncProvider }, { KkphimProvider }, { mapLimit }] = await Promise.all([
        import('../src/repository.js'), import('../src/providerIdentitySync.js'), import('../src/tmdbIdentity.js'),
        import('../src/providers/NguoncProvider.js'), import('../src/providers/KkphimProvider.js'), import('../src/concurrency.js')]);
      const providers = new Map([new NguoncProvider(), new KkphimProvider()].map((provider) => [provider.name.toLowerCase(), provider]));
      const guard = createUpsertIdentityGuard({ settings: { ...config, providerTmdbLookupsPerCycle: 1000 } });
      const deps = {
        pool,
        upsert: async (normalized) => upsertCanonical(await guard(normalized)),
        clearIdentity: (client, movieId) => rewriteTmdbIdentity(client, movieId, null, { reason: 'split-mixed-rows', evidence: { pass: 'split-mixed-rows' } }),
        record: (entry) => appendFileSync(file, JSON.stringify(entry) + '\n'),
        forget: (entry) => appendFileSync(file, JSON.stringify({ forget: entry.entry }) + '\n')
      };
      const fetchDetail = async (key) => (await providers.get(key.split(':')[0]).detail(key.slice(key.indexOf(':') + 1))).normalized;
      // Every detail before the first write: a provider that stops answering must not leave the plan half done.
      const details = new Map();
      const keys = [...new Set(steps.flatMap((step) => [...step.keep, ...step.groups.flatMap((group) => group.sources)]))];
      await mapLimit(keys, 3, async (key) => {
        try { details.set(key, await fetchDetail(key)); } catch (error) { console.warn('detail failed ' + key + ': ' + error.message); }
      });
      console.log('details ' + details.size + '/' + keys.length);
      deps.detail = async (key) => { if (!details.has(key)) throw new Error('no detail'); return details.get(key); };
      const counts = {};
      for (const step of steps) {
        const result = await applySplitStep(step, deps).catch((error) => ({ row: step.row, status: 'failed', reason: error.message, slugs: [] }));
        counts[result.status] = (counts[result.status] || 0) + 1;
        for (const slug of result.slugs) touched.add(slug);
        if (result.status !== 'applied') console.warn(result.status + ' ' + result.row + ': ' + result.reason);
      }
      console.log('result ' + JSON.stringify(counts));
      // The worker is another process: an upsert of it that read a row before the split would have moved a source back.
      const placed = new Map((await pool.query(
        "SELECT s.provider || ':' || s.provider_slug AS key, m.canonical_slug AS slug FROM movie_provider_sources s JOIN movies m ON m.id=s.movie_id " +
        "WHERE s.provider || ':' || s.provider_slug = ANY($1::text[])", [keys])).rows.map((row) => [row.key, row.slug]));
      const misplaced = [...plannedPlaces(steps)].filter(([key, slug]) => placed.get(key) !== slug).map(([key, slug]) => key + ' on ' + placed.get(key) + ', planned ' + slug);
      console.log('misplaced sources=' + misplaced.length + (misplaced.length ? ': ' + misplaced.join('; ') : ''));
    }
  }
  if (touched.size) console.log('slugs ' + [...touched].join(' '));
  if (touched.size && args.includes('--invalidate')) {
    const [{ requestSnapshotBuild }, { invalidateResponseKeys }, { invalidationKeys, invalidationTags }, { revalidateFrontend }] = await Promise.all([
      import('../src/listSnapshot.js'), import('../src/cache.js'), import('../src/invalidation.js'), import('../src/frontendRevalidation.js')]);
    const scope = { listTypes: config.invalidateListTypes, depth: config.invalidatePageDepth };
    await requestSnapshotBuild({ minGapMs: 0 });
    const deleted = await invalidateResponseKeys(invalidationKeys([...touched], scope));
    console.log('invalidated keys=' + deleted + ' ' + JSON.stringify(await revalidateFrontend(invalidationTags([...touched], scope))));
  }
  await pool.end();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
}
