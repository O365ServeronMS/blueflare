import assert from 'node:assert/strict';
import { openDb } from '../testkit/db.js';

// Where a crawl resumes after a restart, a failure or a finished sweep.
// Gate: TEST_DATABASE_URL (testkit/db.js): a database of its own, emptied before each dbTest.
const { dbTest, pool } = await openDb('crawl-checkpoint');
const { getCrawlCheckpoint, recordCrawlCheckpointFailure, resetCompletedCheckpoint, saveCrawlCheckpoint } = await import('../src/repository.js');

const DAY = 86400000;
const get = () => getCrawlCheckpoint('kkphim', 'backfill', 4);

dbTest('a lane starts at its start page, then resumes where it was saved', async () => {
  assert.equal((await get()).next_page, 4);
  await saveCrawlCheckpoint('kkphim', 'backfill', { nextPage: 9, pageHash: 'abc', totalPages: 50 });
  const saved = await get();
  assert.deepEqual([saved.next_page, saved.last_page_hash, saved.total_pages, saved.completed_at], [9, 'abc', 50, null]);
  assert.equal((await getCrawlCheckpoint('nguonc', 'backfill', 4)).next_page, 4, 'providers do not share a page');
});

dbTest('a failure keeps the page for the retry; the next saved page clears the error', async () => {
  await get();
  await saveCrawlCheckpoint('kkphim', 'backfill', { nextPage: 9 });
  await recordCrawlCheckpointFailure('kkphim', 'backfill', new Error('x'.repeat(2000)));
  const failed = await get();
  assert.deepEqual([failed.next_page, failed.last_error.length], [9, 1000]);
  await saveCrawlCheckpoint('kkphim', 'backfill', { nextPage: 10 });
  assert.equal((await get()).last_error, null);
});

dbTest('a finished sweep restarts only once it is old enough', async () => {
  await get();
  assert.equal(await resetCompletedCheckpoint('kkphim', 'backfill', 4, 0), false, 'an unfinished walk is never reset');
  await saveCrawlCheckpoint('kkphim', 'backfill', { nextPage: 51, pageHash: 'abc', completed: true });
  assert.equal(await resetCompletedCheckpoint('kkphim', 'backfill', 4, 7 * DAY), false);
  assert.equal((await get()).next_page, 51);
  await pool.query("UPDATE crawl_checkpoints SET completed_at = now() - interval '8 days'");
  assert.equal(await resetCompletedCheckpoint('kkphim', 'backfill', 4, 7 * DAY), true);
  const reset = await get();
  assert.deepEqual([reset.next_page, reset.completed_at, reset.last_page_hash], [4, null, null]);
});
