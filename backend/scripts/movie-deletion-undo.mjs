// Undo hard deletes of the stale-source lane: node scripts/movie-deletion-undo.mjs <deletionId>...
// Ids: SELECT id, slug, deleted_at FROM movie_deletions ORDER BY id DESC. Writes to the database it is pointed
// at; the caller must invalidate the printed slugs afterwards.
import { pool } from '../src/db.js';
import { undoMovieDeletion } from '../src/movieDeletion.js';

const ids = process.argv.slice(2).map(Number);
if (!ids.length || ids.some((id) => !Number.isInteger(id) || id <= 0)) {
  console.error('usage: node scripts/movie-deletion-undo.mjs <deletionId>...');
  process.exit(2);
}
try {
  for (const id of ids) console.log(JSON.stringify({ id, ...(await undoMovieDeletion(id)) }));
} finally {
  await pool.end();
}
