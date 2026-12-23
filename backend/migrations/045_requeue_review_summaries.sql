-- The verdict marks changed (IMDb 7.0 is "Đáng xem") and a summary may no longer argue against its label, so
-- every summary written before this is due again. A zero review_count meets the "reviews at least doubled" rule
-- of listReviewSummaryCandidates; the page keeps the old text until the new one is stored.
UPDATE movie_review_summaries SET review_count = 0, next_retry_at = now() WHERE why IS NOT NULL;
