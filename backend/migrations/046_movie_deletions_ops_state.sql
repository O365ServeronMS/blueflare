-- The stale-source lane hard-deletes a movie whose last source is gone. It was the one delete without a record:
-- only a backup could undo it, and nothing could count how many titles a day it took. movie_deletions keeps what
-- the delete removes (the row, its sources, aliases and user rows) for backend/scripts/movie-deletion-undo.mjs and
-- for the daily limit (STALE_DELETE_MAX_PER_DAY). No foreign key: the movie is gone.
CREATE TABLE IF NOT EXISTS movie_deletions (
  id bigserial PRIMARY KEY,
  movie_id uuid NOT NULL,
  slug text NOT NULL,
  title text,
  movie_row jsonb NOT NULL,
  sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  aliases jsonb NOT NULL DEFAULT '[]'::jsonb,
  favorites jsonb NOT NULL DEFAULT '[]'::jsonb,
  history jsonb NOT NULL DEFAULT '[]'::jsonb,
  deleted_at timestamptz NOT NULL DEFAULT now(),
  undone_at timestamptz
);
CREATE INDEX IF NOT EXISTS movie_deletions_deleted_at_idx ON movie_deletions (deleted_at);

-- Last outcome of a job that runs outside the worker (infra/backup/backup.sh), read by the worker's alerts.
CREATE TABLE IF NOT EXISTS ops_state (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
