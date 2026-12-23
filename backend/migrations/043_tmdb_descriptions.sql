-- Vietnamese descriptions for titles whose provider sent none or only a placeholder ("Phim chưa có nội
-- dung."): TMDB's own Vietnamese overview, or an AI rendering of TMDB's overview in another language.
-- Kept apart from movies.overview, which every provider upsert rewrites. Keyed by the TMDB identity like
-- tmdb_credits_sync, so one row serves every season of a series and a corrected identity never keeps the
-- text of the wrong title. New table only: the previous image does not read it.
CREATE TABLE IF NOT EXISTS tmdb_descriptions (
  media_type text NOT NULL CHECK (media_type IN ('movie', 'tv')),
  tmdb_id bigint NOT NULL CHECK (tmdb_id > 0),
  status text NOT NULL CHECK (status IN ('ok', 'empty', 'not_found', 'error')),
  content text,
  origin text CHECK (origin IN ('tmdb', 'ai')),
  source_language text,
  model text,
  failures integer NOT NULL DEFAULT 0,
  last_error text,
  checked_at timestamptz NOT NULL DEFAULT now(),
  next_retry_at timestamptz,
  PRIMARY KEY (media_type, tmdb_id),
  CHECK ((status = 'ok') = (content IS NOT NULL))
);
