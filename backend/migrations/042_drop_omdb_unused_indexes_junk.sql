-- Safe cleanup of what no code reads any more. The OMDb ratings source was removed long ago: its six
-- movies columns, its pending index and omdb_budget are dead. movies_updated_idx,
-- movies_mdblist_pending_idx and tmdb_match_ai_runs_pending_idx match no ORDER BY or predicate in the
-- code and were never scanned. AI match runs that errored more than 7 days ago are junk unless an
-- identity undo log names them (meta->'aiRuns'; undo logs are kept forever). Image assets nothing has
-- referenced for 7 days (ensureImageAsset bumps updated_at on every reference) are deleted unless an
-- undo snapshot names them. Neither the previous image nor this one reads any of the dropped objects,
-- so both run on the new schema. Data deletes come first (row locks only); the DDL comes last so the
-- ACCESS EXCLUSIVE lock on movies is held only until the commit. The runner wraps the file in one
-- transaction: if the lock wait times out, everything rolls back and runs again at the next boot.
SET LOCAL lock_timeout = '10s';

DELETE FROM tmdb_match_ai_runs r
WHERE r.outcome = 'error' AND r.created_at < now() - interval '7 days'
  AND NOT EXISTS (SELECT 1 FROM tmdb_identity_changes c,
                    jsonb_array_elements_text(CASE WHEN jsonb_typeof(c.meta->'aiRuns') = 'array'
                                                   THEN c.meta->'aiRuns' ELSE '[]'::jsonb END) e
                  WHERE CASE WHEN e ~ '^[0-9]{1,18}$' THEN e::bigint END = r.id);

-- Asset ids named by an undo snapshot (keys ending in asset_id), guarded against non-object jsonb
-- and non-uuid values so a stray value cannot fail the cast.
WITH snapshots AS (
  SELECT dropped_row AS doc FROM movie_merges
  UNION ALL SELECT kept_row_before FROM movie_merges
  UNION ALL SELECT before FROM tmdb_identity_changes
  UNION ALL SELECT meta->'changedBefore' FROM tmdb_identity_changes
  UNION ALL SELECT before FROM catalog_audit_actions
  UNION ALL SELECT after FROM catalog_audit_actions
), kept AS (
  SELECT DISTINCT e.value::uuid AS id
  FROM snapshots s,
       jsonb_each_text(CASE WHEN jsonb_typeof(s.doc) = 'object' THEN s.doc ELSE '{}'::jsonb END) e
  WHERE e.key LIKE '%asset_id' AND e.value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
)
DELETE FROM image_assets a
WHERE a.updated_at < now() - interval '7 days'
  AND NOT EXISTS (SELECT 1 FROM movies m WHERE m.thumb_asset_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM movies m WHERE m.poster_asset_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM movies m WHERE m.tmdb_thumb_asset_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM movies m WHERE m.tmdb_poster_asset_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM people p WHERE p.profile_asset_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM kept k WHERE k.id = a.id);

DROP INDEX IF EXISTS movies_omdb_pending_idx;
ALTER TABLE movies
  DROP COLUMN IF EXISTS omdb_status, DROP COLUMN IF EXISTS omdb_imdb_id, DROP COLUMN IF EXISTS omdb_checked_at,
  DROP COLUMN IF EXISTS omdb_tomatometer, DROP COLUMN IF EXISTS omdb_metascore, DROP COLUMN IF EXISTS omdb_imdb_rating;
DROP TABLE IF EXISTS omdb_budget;
DROP INDEX IF EXISTS movies_updated_idx;
DROP INDEX IF EXISTS movies_mdblist_pending_idx;
DROP INDEX IF EXISTS tmdb_match_ai_runs_pending_idx;
