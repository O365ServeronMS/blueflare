/**
 * Retiring provider sources and the hard delete that follows when a movie has none left (stale lane, mode
 * apply; worker and scripts only). Both happen in one transaction per movie: a stop in between used to leave a
 * listed movie without any source, which the lane never looks at again. What a delete removes is kept in
 * movie_deletions, so undoMovieDeletion can put it back.
 */
import { pool } from './db.js';
import { LISTED_SINCE_404_SQL } from './repository.js';
import { insertSnapshot, restoreUserRows, withExistingAssets } from './tmdbIdentity.js';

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
 * Mark `sourceIds` of one movie unavailable and, when no available source is left, delete the movie. A source
 * refreshed or listed since the caller judged it is checked again under the lock and left alone.
 * Returns { slug, marked: [source ids], deleted, capped }; `capped`: they were the last sources and
 * `allowDelete` is false, so nothing was written. Null when there was nothing to mark.
 */
export async function retireSources(movieId, sourceIds, { allowDelete = true } = {}) {
  return inTransaction(async (client) => {
    const slug = (await client.query('SELECT canonical_slug FROM movies WHERE id=$1 FOR UPDATE', [movieId])).rows[0]?.canonical_slug;
    if (!slug) return keep(null);
    const available = (await client.query(
      'SELECT id, not_found_count >= 2 AND NOT ' + LISTED_SINCE_404_SQL + ' AS dead FROM movie_provider_sources ' +
      'WHERE movie_id=$1 AND availability FOR UPDATE', [movieId]
    )).rows;
    const wanted = new Set(sourceIds.map(String));
    const marked = available.filter((row) => row.dead && wanted.has(String(row.id))).map((row) => String(row.id));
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
 * The movie the sync has created again from one of these sources (same provider and provider id), locked:
 * `{ movie }`, `{ refused: reason }` when it is not clearly the same film, or `{}`.
 */
async function recreatedMovie(client, sources) {
  const { rows: movies } = await client.query(
    'SELECT id, canonical_slug FROM movies WHERE id IN (SELECT s.movie_id FROM movie_provider_sources s ' +
    'JOIN jsonb_to_recordset($1::jsonb) AS d(provider text, provider_movie_id text) USING (provider, provider_movie_id)) FOR UPDATE',
    [JSON.stringify(sources)]
  );
  if (movies.length > 1) return { refused: 'sources-on-several-movies' };
  if (!movies.length) return {};
  const now = (await client.query('SELECT provider, provider_movie_id FROM movie_provider_sources WHERE movie_id=$1', [movies[0].id])).rows;
  const differs = now.some(({ provider }) => {
    const ids = (list) => list.filter((row) => row.provider === provider).map((row) => row.provider_movie_id);
    const [before, after] = [ids(sources), ids(now)];
    return before.length > 0 && !before.some((id) => after.includes(id));
  });
  return differs ? { refused: 'provider-id-differs' } : { movie: movies[0] };
}

/**
 * Put a deleted movie back with its sources, aliases and the rows of users that still exist. Its sources count
 * as available with no 404 recorded, so the lane needs two new ones, 21 days apart, before it may delete it again.
 * Its reviews went with the row and are due at once; credits and the review summary belong to the TMDB id and
 * never left. When the sync has created the film again, the user rows, the aliases and the old slug go to that
 * row instead (`action: 'attached'`). Never overwrites: a slug, source or identity another film took meanwhile
 * returns `{ action: 'noop', reason }`.
 */
export async function undoMovieDeletion(id) {
  try {
    return await inTransaction(async (client) => {
      const noop = (reason) => keep({ action: 'noop', reason });
      const entry = (await client.query('SELECT * FROM movie_deletions WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!entry) return noop('deletion-missing');
      if (entry.undone_at) return noop('already-undone');
      const finish = async (result) => {
        await restoreUserRows(client, 'user_favorites', entry.favorites, result.movieId);
        await restoreUserRows(client, 'user_history', entry.history, result.movieId);
        await client.query('UPDATE movie_deletions SET undone_at=now() WHERE id=$1', [id]);
        return { commit: true, result };
      };
      const again = await recreatedMovie(client, entry.sources);
      if (again.refused) return noop(again.refused);
      if (again.movie) {
        const { id: movieId, canonical_slug: slug } = again.movie;
        await client.query(
          'INSERT INTO movie_slug_aliases (slug, movie_id) SELECT old, $1 FROM unnest($2::text[]) old ' +
          'WHERE NOT EXISTS (SELECT 1 FROM movies WHERE canonical_slug=old) ON CONFLICT DO NOTHING',
          [movieId, [entry.slug, ...entry.aliases.map((alias) => alias.slug)]]
        );
        return finish({ action: 'attached', movieId, slugs: [...new Set([slug, entry.slug])] });
      }
      const taken = await client.query('SELECT 1 FROM movie_slug_aliases WHERE slug=$1', [entry.slug]);
      if (taken.rowCount) return noop('slug-is-an-alias');

      const movie = await withExistingAssets(client, entry.movie_row);
      await insertSnapshot(client, 'movies', [{ ...movie, reviews_checked_at: null, reviews_next_retry_at: null }]);
      await insertSnapshot(client, 'movie_provider_sources', entry.sources.map((source) => (
        source.availability ? { ...source, not_found_count: 0, first_not_found_at: null, stale_next_check_at: null } : source)));
      await insertSnapshot(client, 'movie_slug_aliases', entry.aliases, 'ON CONFLICT DO NOTHING');
      return finish({ action: 'undone', movieId: entry.movie_id, slugs: [entry.slug] });
    });
  } catch (error) {
    if (error?.code !== '23505') throw error;
    return { action: 'noop', reason: 'unique:' + (error.constraint || 'unknown') };
  }
}
