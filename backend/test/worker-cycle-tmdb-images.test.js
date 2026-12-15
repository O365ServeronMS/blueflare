import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closeCycleStack, cycleTestsEnabled, logLines, startCycleStack, waitForCycle } from '../testkit/worker-cycle-helpers.js';

// Worker cycle (TEST_WORKER_CYCLE): a DB error inside the TMDB image pass is caught and logged like
// every neighbouring step, so the cycle still reaches invalidation and completes. The error is a
// trigger refusing the pass's own UPDATE of tmdb_image_checked_at (TMDB answers 404 in the fake).
// Gated on TEST_DATABASE_URL + TEST_REDIS_URL + TEST_WORKER_CYCLE=1 (scripts/verify.sh --full).
const enabled = cycleTestsEnabled();
const cycleTest = enabled ? test : test.skip;

let parts;

before(async () => {
  if (!enabled) return;
  const spawnedAt = Date.now();
  parts = await startCycleStack('worker-cycle-tmdb-images', {
    catalog: { nguonc: [], kkphim: [] },
    env: { TMDB_ENABLED: 'true', TMDB_API_KEY: 'test-only-key', TMDB_IMAGE_SYNC_ENABLED: 'true' }
  });
  await waitForCycle(parts.kit, parts.worker, parts.stack.redisUrl, spawnedAt - 1000);
});

after(async () => {
  if (enabled) await closeCycleStack(parts);
});

cycleTest('a failing TMDB image pass is logged and the cycle still completes', async () => {
  const { stack, worker, kit } = parts;
  await stack.pool.query(
    'INSERT INTO movies (canonical_slug, title, normalized_title, media_type, display_type, tmdb_id, tmdb_media_type, tmdb_identity_status) ' +
    "VALUES ('wc-tmdb-image-fail', 'x', 'x', 'movie', 'single', 424242, 'movie', 'pending')"
  );
  await stack.pool.query(
    'CREATE FUNCTION wc_refuse_image_check() RETURNS trigger LANGUAGE plpgsql AS ' +
    "$$BEGIN RAISE EXCEPTION 'wc: image check refused'; END$$"
  );
  await stack.pool.query(
    'CREATE TRIGGER wc_refuse_image_check BEFORE UPDATE ON movies FOR EACH ROW ' +
    'WHEN (NEW.tmdb_image_checked_at IS DISTINCT FROM OLD.tmdb_image_checked_at) EXECUTE FUNCTION wc_refuse_image_check()'
  );
  const logMark = worker.logs().length;
  await waitForCycle(kit, worker, stack.redisUrl, Date.now());
  assert.ok(logLines(worker, /\[worker\] tmdb image pass failed.*image check refused/, logMark).length >= 1, worker.tail(30));
  assert.ok(logLines(worker, /\[worker\] (no canonical changes|resource invalidation)/, logMark).length >= 1, 'the cycle reached invalidation');
  assert.equal(worker.exit, null);
});
