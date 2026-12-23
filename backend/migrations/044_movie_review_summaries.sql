-- "Có nên xem?" on the detail page: one short Vietnamese summary per title, written by the AI module from
-- the stored TMDB reviews (movie_reviews), which are no longer shown themselves. `level` is computed from the
-- IMDb and Rotten Tomatoes scores (reviewSummary.js), never by the model, and is stored next to the text that
-- explains it. Keyed by the TMDB identity like tmdb_descriptions, so one row serves every season of a series.
-- `why` is NULL while no attempt succeeded. New table only: the previous image does not read it.
CREATE TABLE IF NOT EXISTS movie_review_summaries (
  media_type text NOT NULL CHECK (media_type IN ('movie', 'tv')),
  tmdb_id bigint NOT NULL CHECK (tmdb_id > 0),
  level smallint CHECK (level BETWEEN 1 AND 5),
  why text,
  watch_if text[] NOT NULL DEFAULT '{}',
  skip_if text[] NOT NULL DEFAULT '{}',
  know_before text,
  review_count integer NOT NULL DEFAULT 0,
  model text,
  failures integer NOT NULL DEFAULT 0,
  last_error text,
  summarized_at timestamptz,
  next_retry_at timestamptz NOT NULL,
  PRIMARY KEY (media_type, tmdb_id)
);
