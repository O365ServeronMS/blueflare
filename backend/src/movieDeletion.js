/**
 * Retiring provider sources and the hard delete that follows when a movie has none left (stale lane, mode
 * apply; worker and scripts only). Both happen in one transaction per movie: a stop in between used to leave a
 * listed movie without any source, which the lane never looks at again. What a delete removes is kept in
 * movie_deletions, so undoMovieDeletion can put it back.
 */
import { pool } from './db.js';
import { withExistingAssets } from './tmdbIdentity.js';

async function inTransaction(run) {
  const client = await pool.connect();
  let failure;
  try {
    await client.query('BEGIN');
    const { commit, result } = await run(client);
    await client.query(commit ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    failure = error;
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release(failure);
  }
}

const keep = (result) => ({ commit: false, result });

/**
 * Mark `sourceIds` of one movie unavailable and, when no available source is left, delete the movie.
 * Returns { slug, marked: [source ids], deleted, capped }; `capped`: they were the last sources and
 * `allowDelete` is false, so nothing was written. Null when there was nothing to mark.
 */
export async function retireSources(movieId, sourceIds, { allowDelete = true } = {}) {
  return inTransaction(async (client) => {
    const slug = (await client.query('SELECT canonical_slug FROM movies WHERE id=$1 FOR UPDATE', [movieId])).rows[0]?.canonical_slug;
    if (!slug) return keep(null);
    const available = (await client.query(
      'SELECT id FROM movie_provider_sources WHERE movie_id=$1 AND availability FOR UPDATE', [movieId]
    )).rows.map((row) => String(row.id));
    const wanted = new Set(sourceIds.map(String));
    const marked = available.filter((id) => wanted.has(id));
    if (!marked.length) return keep(null);

    if (marked.length < available.length) {
      await client.query('UPDATE movie_provider_sources SET availability=false, updated_at=now() WHERE id = ANY($1::bigint[])', [marked]);
      return { commit: true, result: { slug, marked, deleted: false, capped: false } };
    }
    if (!allowDelete) return keep({ slug, marked: [], deleted: false, capped: true });

    const rowsOf = (table) => "COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM " + table + " x WHERE x.movie_id=m.id), '[]'::jsonb)";
    await client.query(
      'INSERT INTO movie_deletions (movie_id, slug, title, movie_row, sources, aliases, favorites, history) ' +
      'SELECT m.id, m.canonical_slug, m.title, to_jsonb(m), ' + rowsOf('movie_provider_sources') + ', ' +
      rowsOf('movie_slug_aliases') + ', ' + rowsOf('user_favorites') + ', ' + rowsOf('user_history') +
      ' FROM movies m WHERE m.id=$1',
      [movieId]
    );
    await client.query('DELETE FROM movies WHERE id=$1', [movieId]);
    return { commit: true, result: { slug, marked, deleted: true, capped: false } };
  });
}

/** Movies hard-deleted since 00:00 UTC, undone ones included. */
export async function countDeletionsToday({ db = pool } = {}) {
  const result = await db.query(
    "SELECT count(*)::int AS n FROM movie_deletions WHERE deleted_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'"
  );
  return result.rows[0].n;
}

/**
 * Put a deleted movie back with its sources, aliases and the rows of users that still exist. Its sources count
 * as available with no 404 recorded, so the lane needs two new ones, 7 days apart, before it may delete it again.
 * What hangs off a movie and is refetched (credits, reviews, summary) is not restored. Never overwrites: a slug,
 * source or identity another row took meanwhile returns `{ action: 'noop', reason }`.
 */
export async function undoMovieDeletion(id) {
  try {
    return await inTransaction(async (client) => {
      const noop = (reason) => keep({ action: 'noop', reason });
      const entry = (await client.query('SELECT * FROM movie_deletions WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!entry) return noop('deletion-missing');
      if (entry.undone_at) return noop('already-undone');
      const taken = await client.query('SELECT 1 FROM movie_slug_aliases WHERE slug=$1', [entry.slug]);
      if (taken.rowCount) return noop('slug-is-an-alias');

      const movie = await withExistingAssets(client, entry.movie_row);
      await client.query('INSERT INTO movies SELECT (jsonb_populate_record(null::movies, $1::jsonb)).*', [JSON.stringify(movie)]);
      await client.query(
        'INSERT INTO movie_provider_sources SELECT r.* FROM movie_deletions d, jsonb_array_elements(d.sources) s, ' +
        "jsonb_populate_record(null::movie_provider_sources, CASE WHEN (s->>'availability')::boolean " +
        "THEN s || '{\"not_found_count\":0,\"first_not_found_at\":null,\"stale_next_check_at\":null}'::jsonb ELSE s END) r WHERE d.id=$1",
        [id]
      );
      await client.query(
        'INSERT INTO movie_slug_aliases SELECT r.* FROM movie_deletions d, jsonb_populate_recordset(null::movie_slug_aliases, d.aliases) r ' +
        'WHERE d.id=$1 ON CONFLICT DO NOTHING', [id]
      );
      for (const [table, column] of [['user_favorites', 'favorites'], ['user_history', 'history']]) {
        await client.query(
          `INSERT INTO ${table} SELECT r.* FROM movie_deletions d, jsonb_populate_recordset(null::${table}, d.${column}) r ` +
          'WHERE d.id=$1 AND EXISTS (SELECT 1 FROM users u WHERE u.id=r.user_id) ON CONFLICT DO NOTHING', [id]
        );
      }
      await client.query('UPDATE movie_deletions SET undone_at=now() WHERE id=$1', [id]);
      return { commit: true, result: { action: 'undone', movieId: entry.movie_id, slugs: [entry.slug] } };
    });
  } catch (error) {
    if (error?.code !== '23505') throw error;
    return { action: 'noop', reason: 'unique:' + (error.constraint || 'unknown') };
  }
}
