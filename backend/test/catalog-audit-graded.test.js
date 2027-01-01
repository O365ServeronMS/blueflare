// The gate and the second look replayed over graded changes: what the audit wrote before 2027 ('written'), what it
// proposed ('proposed') and two sets of changes the gate would have let by. None is unseen any more: 'holdout-1' led to
// the prompt's line on records that hold several seasons, 'holdout-2' to the gate fits-the-entry. `truth` is a grader's verdict,
// 'half' meaning the pages were told apart but the wrong record left. `answers` are ChatGPT's two recorded answers to
// CHECK_SYSTEM_PROMPT; no model is called. A change to that prompt or to the shape of a case needs them asked again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createState, gateProposal } from '../src/catalogAuditGate.js';
import { draftCheck, refusedBy } from '../src/catalogAuditCheck.js';
import { normalizeTitle } from '../src/identity.js';

const graded = JSON.parse(readFileSync(new URL('./fixtures/catalog-audit-graded.json', import.meta.url)));
const facts = new Map(Object.entries(graded.facts).map(([id, seasons]) => [Number(id), { id: Number(id), seasons: seasons.map(([n, year, episodes]) => ({ n, year, episodes })) }]));

const tuple = (text) => {
  const [, type = null, id = null, season = null] = /^(\w+):(\d+)(?::S(\d+))?$/.exec(text ?? '') || [];
  return { type, id: id && Number(id), season: season == null ? null : Number(season) };
};
const rowsOf = ({ rows, people = 0 }) => rows.map((r) => {
  const entry = tuple(r.tmdb);
  return {
    id: r.id, canonical_slug: r.slug, title: r.title, original_title: r.original, normalized_title: normalizeTitle(r.title), normalized_original_title: normalizeTitle(r.original),
    year: r.year, media_type: r.type, tmdb_id: entry.id, tmdb_media_type: entry.type, tmdb_season_number: entry.season, aliases: [],
    actors: Array.from({ length: people }, (_, i) => 'Person ' + i), directors: [], // `people` shared by the two rows of a merge
    sources: r.sources.map(([id, provider, slug, title, original, year, claims, episodes, episode_total]) => {
      const claim = tuple(claims);
      return { id, provider, provider_slug: slug, availability: true, episodes, metadata: { title, original_title: original, year, episode_total, tmdb_id: claim.id, tmdb_type: claim.type, tmdb_season: claim.season } };
    })
  };
});

/** Per set: how many changes of each verdict the gate lets by, and how many both answers then allow. */
function replay() {
  const tally = {};
  for (const item of graded.cases) {
    let draft = null;
    const [verdict] = gateProposal(createState(rowsOf(item), { facts }), [item.action], 0, (...asked) => { draft = draftCheck(...asked); return null; });
    if (!verdict.ok) continue;
    const allowed = item.answers.every((answer) => refusedBy(draft, { answer }) === null);
    const set = (tally[item.set] ??= { gate: {}, written: {} });
    set.gate[item.truth] = (set.gate[item.truth] || 0) + 1;
    if (allowed) set.written[item.truth] = (set.written[item.truth] || 0) + 1;
  }
  return tally;
}

// A rule that lets a wrong one by, or loses a right one, has to say so here.
test('graded changes: the gate alone lets by some wrong ones, and none of them passes both answers', () => {
  assert.deepEqual(replay(), {
    written: { gate: { right: 17, half: 2, wrong: 7, unclear: 3 }, written: { right: 16, half: 2 } },
    proposed: { gate: { right: 14, wrong: 4, unclear: 1 }, written: { right: 12 } },
    'holdout-1': { gate: { right: 14, wrong: 24 }, written: { right: 13 } },
    'holdout-2': { gate: { right: 8, wrong: 22 }, written: { right: 8 } }
  });
});
