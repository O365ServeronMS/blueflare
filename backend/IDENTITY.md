# TMDB / IMDb identity

Owns: how each identity pass works (upsert fill, provider ids, cast-verified match and promotion, season
inference, AI match, weekly catalog audit) and the report/undo scripts.
Not here: the identity rules ([backend/CLAUDE.md](CLAUDE.md#identity)), the cycle order
([SYNC.md](SYNC.md#cycle-order)), the AI module ([AI.md](AI.md)), log lines
([OBSERVABILITY.md](OBSERVABILITY.md)), env defaults (`.env.example`).

Goal: one row per TMDB movie or tv season. A **verified identity** is `tmdb_id` + `tmdb_media_type`
(+ `tmdb_season_number` for a tv season); it drives credits, reviews and `movie.people`.
`tmdb_lookup_id` and recommendation/image-fallback ids are not identities. Every pass runs in the worker.

## The write path

- `tmdbIdentity.js` (`assignTmdbIdentity`, merge, promote, `undoTmdbIdentity`): every assign, merge,
  overwrite, block and conflict is a `tmdb_identity_changes` row (migration 030; a merge points at its
  `movie_merges` snapshot). The upsert's `tmdb_id_source='provider'` fill is the one unlogged write.
- `movies.tmdb_identity_pinned` (039, back-filled by 040) is set by audit applies, every undo, a manual
  batch with `pin: true` and `split-mixed-rows.mjs`. The provider pass skips pinned rows (`respectPin`); the upsert never fills one.
- Two rows an applied audit `move_source` split (its `before.movieId` and `after.movieId`, either way round) are
  never merged again, not even by the audit's `merge_rows` (blocked `audit-split`), until the move is undone. The
  duplicate merge does not check it, and a match that lands before the action row is recorded still merges.
- A merge is refused (`mergeGuard`: `year-differs`, `season-differs`, `imdb-differs`) when the two rows contradict
  each other. Year and season give way (`sourcesNameSeason`) when the two rows hold one NguonC and one KKPhim source that
  claim the show, name exactly this season in title or slug and are about as long: KKPhim dates later seasons with
  the show's first year, and a page can keep the title of a source it lost. When the years differ by more
  than one, the page takes the year of the row that holds the NguonC source.
  `imdb-differs`, `audit-split` and pins always block.
- Survivor of a merge (`chooseSurvivor`): a slug that names no other season, then most providers, then KKPhim, then
  fuller metadata, then the oldest row.
- A season change resets the row's TMDB artwork like any identity change.
- `movies_imdb_identity_idx` (008): unique (`imdb_id`, `media_type`) where `imdb_id` is set and
  `tmdb_season_number` is null. `undoTmdbIdentity` reports a dropped imdb id as `imdbCleared`.

## Resolution and upsert

`upsertCanonical` (`repository.js`) picks a row in this order:

0. An existing source attachment (provider id or slug) keeps its row; steps 1-5 only run when none is, or when the
   provider wrote another film over the record (`recordReplaced`: year more than one away from both the stored one and
   the page's, and another TMDB id). `createUpsertIdentityGuard` checks that id first and fails the upsert when TMDB
   gives no answer, so it is asked again when its list page is next read. The page left behind keeps its other
   sources, favorites and history, or is hidden when none is available (warn `[repository] provider replaced record`).
1. Exact TMDB tuple (id, media type, season); for a tv id without a season, its twin page (below). 2. Exact IMDb id + media family.
3. Normalized original title + year + media family. 4. Normalized Vietnamese title + year + media family.
5. Token similarity >= 0.96 with the same year and media family.

Steps 3-5 match only season-less rows. Before them a NguonC record tries its own season: same original
title, year and type, season parsed from title/slug (default 1), a single `ready` candidate with agreeing
slugs and compatible episode totals. A candidate from steps 2-5 whose TMDB tuple contradicts the record
is rejected (warn `[repository] identity candidate rejected`).

**Twin page** (`findTwinPage`): the one `ready` page with a season (whatever it is) of the same TMDB show, with the
same year, the same title in either language and episode totals within 10%. Several such pages, a missing year or
total, or a page or source of it naming a later season the record does not name, mean no twin.

Fill details (the rules are in [backend/CLAUDE.md](CLAUDE.md#identity)):

- An imdb_id cleared on a `media_type` change stays in source metadata; there is no undo row.
- NguonC's tmdb/imdb ids reach the upsert only once `PROVIDER_TMDB_MODE=apply` and the `fill` tier are
  on; before that they live in source metadata only.
- `createUpsertIdentityGuard` (`providerIdentitySync.js`): one TMDB lookup per row about to be filled,
  the `PROVIDER_TMDB_VERIFY` year check, at most `PROVIDER_TMDB_LOOKUPS_PER_CYCLE` per cycle. A record the audit moves
  is checked as a new one, outside that budget, and is not written when TMDB fails. Otherwise, when TMDB
  names another year, the lookup fails or the budget is spent, the imdb id sent along may still find the
  film's row (step 2) but is not stored (`imdbUnverified`). A TMDB 404, or no TMDB key, strips only the
  tuple; `PROVIDER_TMDB_VERIFY=false` skips the guard and both ids are used. The same `/tv` answer runs the
  season check (below): a corrected season is used to find the page and for the fill, a refused one counts as unverified.
- **Foreign ids** (`withoutForeignIds`): KKPhim sends one TMDB+IMDb pair for unrelated films (one pair came
  with 22). Before steps 1-2 the row holding the id is compared with the record
  (`identity.js differentWork`: years more than one apart and no related title); a different work's ids are
  ignored for the lookup and the fill (warn `[repository] provider id ignored`) and stay in the source
  metadata. A row already settled on another TMDB id ignores the imdb id too.

## Provider TMDB/IMDb ids

Both providers publish `tmdb {id, type, season}` and `imdb {id}` on list and detail records;
`normalize.js` stores them in source metadata (`tmdb_id`, also from KKPhim's malformed `123-slug` form,
`tmdb_type`, `tmdb_season` >= 1, season 0 = null, `imdb_id`). `providerIdentitySync.js` turns them into row identities, before the duplicate merge.
`PROVIDER_TMDB_MODE=off|dry-run|apply` (default `dry-run`), `PROVIDER_TMDB_TIERS` (default `fill`).

- **List pages** (`refreshListClaims`, from `syncPage`): every page the crawl reads refreshes the identity
  keys of `movie_provider_sources.metadata`, never `updated_at`. Head pages do it each cycle, the backfill
  reaches the whole catalog once per `SWEEP_CYCLE_DAYS`. The `provider-ids` lane of `crawl_checkpoints` is
  a leftover of the separate walk this replaced.
- **Resolve**: `PROVIDER_TMDB_BATCH` ready rows per cycle in id order, through `providerIdentity.js`:
  - two agreeing providers beat an inferred id; one provider fills an empty row;
  - disagreeing ids, one provider against a held id, and a type contradiction go to the AI match as
    candidates (`providers-disagree`, `single-vs-existing`, `type-mismatch`);
  - season disagreements go to the audit (`provider-season`, NguonC `tmdb-mismatch`) or the monthly
    season batch (`season-unresolved`); a stored season is rewritten only on two agreeing signals (a season
    TMDB corrected brings TMDB's when the stored one rests on the corrected claim), and a provider's null
    season never clears one;
  - a tv id without season uses TMDB `/tv`, then for a row without an id its twin page (`twin-page`); an IMDb-only
    row uses `/find`;
  - an IMDb conflict (`imdb-conflict`) includes two providers naming different imdb ids when one
    matches the row.
- **Season check** (`checkClaimedSeason`, `PROVIDER_TMDB_VERIFY`, unpinned rows only): KKPhim puts one
  season's number on every season of some shows. A claim is checked with `/tv/{id}` when the record's title or
  slug names another season, or names none and the claim is 2 or later. The season the title names wins when
  TMDB dates it within one year of the record, unless only the claimed one is dated in the record's very year
  (a part number). Without one, a claim dated in the record's year stands, else the season the inference below
  finds replaces it (a claim TMDB does not date yet: only by a season dated in the record's year). A claim
  TMDB dates more than a year away is dropped (the id then counts as one without a season); one TMDB cannot
  refute stays. A corrected record beside another one from the same provider that is not of that season (or
  names none), or beside the other provider's record whose title names another, means a page of several
  seasons: `season-disagree`, nothing written. The audit cannot take such a page apart (its move ends
  `landed-on-same-row`); a `split-mixed-rows.mjs` plan can. A merge waits (`blocked`, `holder-season`) while
  the page holding the season has a claim this check moves elsewhere. Without TMDB claims are taken as sent
  and checked once it is there. Evidence: `seasonChecks`.
- **Year check** (`PROVIDER_TMDB_VERIFY`, default on): a fill resting on one provider (`single-provider`,
  `season-unknown` with its `/tv` body, or `imdb-find` for an IMDb-only row) is written only when the TMDB title is within one year of the
  row (a known season's air date for tv); an unaired title or a row without a year passes. Otherwise
  the review is `pending` / `provider-unverified` and the id becomes an AI-match candidate.
- **Tiers** (of `fill,season,overwrite,merge`): `fill` (empty row/season, empty imdb_id), `season`
  (rewrite a stored season), `overwrite` (replace another id), `merge` (fold into the row holding the
  id). Writes: `assignTmdbIdentity` (source `provider`, `guard`, `respectPin`).
- **Reviews** `provider_identity_reviews` (039, disposable): one decision per row (status
  pending/planned/done/blocked; outcome `would-assign`, `would-merge:<slug>`, `assigned`,
  `imdb-conflict`, …). A row whose fingerprint (claims + row tuple + pin + mode/tiers, taken after the
  decision's own writes) is unchanged is not re-decided; it has no rule version, so a rule change
  re-decides a row only when its claims or row change. Two exceptions: a row with a season to check carries
  `:season-check` in its fingerprint, and a blocked assign or a pending season question is asked again after
  7 days (`REVIEW_RETRY_MS`), because it also rests on other rows and on TMDB's season list.
- Rollout on a new install: full `dry-run` walk, review the CSV, then `fill`, then `season,overwrite`,
  then `merge`.

## Cast-verified match and promotion

- `TMDB_MATCH_ENABLED`: `tmdbMatch.js` matches titles without a provider id by cast overlap and writes
  `tmdb_match_*` only (credits and lookup fixes, never artwork); `correctGuessedLookupIds` then fixes
  `tmdb_lookup_id` guesses it contradicts.
- `promoteVerifiedMatches` (`TMDB_IDENTITY_MODE=off|dry-run|apply`, default `off`) turns verified
  `tmdb_match_*` into a real `tmdb_id`: assign, or merge into the row holding it. Dry-run is the report script's job, so the cycle runs it only in `apply`. A failed season
  lookup defers the row to the next cycle; only an answer may block it.

## Season inference

`refreshSeasonInference` (`tmdbSeasonInfer.js` pure, `tmdbSeasonInferSync.js` pass),
`TMDB_SEASON_INFER_MODE=off|dry-run|apply` (default `off`), `TMDB_SEASON_INFER_BATCH` rows per cycle,
after promotion.

- Input: tv rows with a verified TMDB tv id (AI run blocked `season-unknown`, or `tmdb_match_*`), no
  `(Phần N)` marker, several TMDB seasons.
- `inferSeasonFromTmdb` fetches `/tv/{id}` and picks the one season whose first-air year (±1) and episode
  count agree; on a tie, the only one aired in the exact year, then the only exact episode count. It
  rejects conflicting title numbers, fewer than 3 episodes, and gaps.
- A total equal to consecutive seasons added up is declined `multi-season-span`. `ambiguous` and
  `multi-season-span` declines keep the candidate/spanned seasons in their evidence for the monthly batch.
- Writes: `assignTmdbIdentity`, source `inferred`, evidence `pass:'season-infer'`. Declines are logged and
  retried after `BLOCK_RETRY_DAYS` (constant in `tmdbSeasonInferSync.js`).

## AI match

Own loop (`tmdbMatchAiLoop.js`) every `TMDB_MATCH_AI_LOOP_MS`, one token-packed batch per tick;
`TMDB_MATCH_AI_LOOP=false` folds the older whole pass into the cycle (`TMDB_MATCH_AI_LIMIT` per cycle).
Runs only when `TMDB_MATCH_AI_MODE` is not `off` (default `off`; legacy `TMDB_MATCH_AI_ENABLED=false`
forces off), the `MATCH` role has keys and models, and TMDB is on.

- **Input:** ready titles without a `tmdb_id`. Pending provider reviews (`providers-disagree`,
  `single-vs-existing`, `type-mismatch`, `provider-unverified`) go first, only with
  `PROVIDER_TMDB_MODE=apply`, at most half of a batch; their ids join the candidates with provenance
  hidden from the prompt, and a verified pick replaces or confirms the row's id.
- **Scopes:** `priority` (first seen within `TMDB_MATCH_AI_FRESH_MS`, or last run errored) before the
  `all` backlog; rows with a cast of two or more first.
- **Gate:** `tmdbMatchAi.js` fetches real candidates, the model (role `MATCH`) ranks them, the pure
  `decideAiMatch` decides:
  - T1: catalog cast >= 2 with >= 2 names in the candidate's cast, year and size compatible, tv season
    not above the candidate's season count;
  - T2: exact name + year + size, and no rival candidate passes the same test; no year = refused;
  - verdicts `verified`, `unverifiable` (gate refused), `none` (no candidates or no pick), each a row of
    `tmdb_match_ai_runs` (028, `outcome` 029).
- **Pre-gate** (`TMDB_MATCH_AI_PREGATE`, default true): `gatePassers` lists the candidates the gate would
  verify; the verdict depends only on pick and candidates, never the model's confidence. A non-review
  row with candidates and no passer skips the model: `unverifiable` / `no-gate-candidate`,
  `evidence.det.passers=0`, still one try.
- **Shadow** (`TMDB_MATCH_DETERMINISTIC_MODE=off|dry-run`, default `dry-run`; `apply` is not built and
  runs as dry-run with a warning): records `evidence.det {passers, key, tier}`; changes nothing.
- **Apply vs dry-run:** dry-run writes only `tmdb_match_ai_runs`; apply calls `assignTmdbIdentity`
  (source `inferred`), assign or merge. In apply, a title whose last run was a dry-run `verified` is
  examined again. Independent of `TMDB_IDENTITY_MODE`.
- **Attempt cap** (title scope only; provider reviews are ranked once per decision,
  `provider_identity_reviews.decided_at`, and not counted): `meta_key` = md5(title|original title|year) (035); `none`,
  `unverifiable` and `verified`-but-`skipped` (refused by `assignTmdbIdentity`) count, errors do not. A
  metadata change is a new key.
- **Retry:** `none`/`unverifiable`/not-applied after `TMDB_MATCH_AI_RETRY_MS`, errors after
  `TMDB_MATCH_AI_ERROR_RETRY_MS`.
- **Batching:** packed to `TMDB_MATCH_AI_BATCH_TOKENS` (chars/3, corrected from each response's prompt
  token count) or `TMDB_MATCH_AI_BATCH_MAX`, one tier per batch; a refused request is bisected until the
  offending film is alone (`model-refused`). Quota and models: [AI.md](AI.md).

## Catalog audit (weekly)

`catalogAudit.js`, at `CATALOG_AUDIT_DAY` / `CATALOG_AUDIT_HOUR` Vietnam time (default Sunday 03:00 =
Saturday 20:00 UTC). It catches up at once when the current slot has no finished run in the current
mode (so dry-run → apply reruns it) and fewer than 3 failed runs; a run cut off by a restart counts as
failed. Retries after 5 min, then doubling up to 1 h; after the third failure the slot waits a week.

- **Extract** (`catalogAuditExtract.js`): every ready row with sources and aliases, flagged by
  `multi-season`, `season-marker`, `slug-season`, `alias-wrong`, `tmdb-mismatch`, `type-mismatch`,
  `episode-mismatch`, `year-spread`, `orphan`, `dup-same-season`, `provider-season`. `tmdb-mismatch`
  reads KKPhim sources, and NguonC (like `provider-season`) only with `PROVIDER_TMDB_MODE=apply`,
  skipping rows whose review the AI match settled. Groups of at most 10 rows.
- **Proposals:** deterministic rules (hide orphans; rename a slug or re-point an alias naming another
  season), then role `DEDUPE` for groups needing judgement (MATCH's models unless
  `NINEROUTER_MODEL_DEDUPE` is set; [AI.md](AI.md#routing-and-fallback)). While the model is unavailable
  (quota, outage) the run waits, 6 h in all, then ends `partial` (`ai-unavailable`), which finishes the
  slot; a pack that times out 3 times is skipped (`failedPacks`). Actions: `set_season`,
  `move_source`, `merge_rows`, `fix_alias`, `rename_slug`, `report`. `clear_tmdb` is no longer offered and,
  named anyway, is `report-only`: no record of a row proves its entry wrong, and the clear lost good ids.
- **Gate** (`catalogAuditGate.js`): checks every action against the row's titles, slug, sources and TMDB
  `/tv` facts. A group without enough evidence is `blocked` with a gate reason, never forced. A
  refused model action refuses the model's later ones (`earlier-action-failed`); a refused rule refuses nothing else. Orphans
  are hidden; only an applied `merge_rows` deletes a row, through the `tmdbIdentity.js` merge. `set_season` and
  `move_source` leave a pinned row alone (`pinned`), except a move the audit still owes: one proposed beside an applied
  `set_season` (which pins) that failed, got no answer or hit the cap, until a move of that source is undone.
- **Second look** (`catalogAuditCheck.js`, both modes, outside the lock): every `move_source`, `merge_rows` and
  `set_season` the gate let by is held against what the records are. It fetches the provider details and TMDB
  entries, then asks `DEDUPE` how the two sides relate (or which season the records hold), twice, in other packs (a season by air year, episode count and name); code
  compares the answers with the action. Both must allow it; `other-work` does not allow a move made as another season.
  Gates: `check:<answer>`, `check:season-N`, `check:same-film` (two people in common and the same length: not asked),
  `check:no-record` (the provider dropped every record of a side), `check-unanswered` (a record, TMDB or an answer
  could not be had) and `check-stale` (the group changed since the question). When most cases are unanswered the run
  ends `partial` (`check-unanswered`) and alerts. The answers are kept in the action's `after.check`.
  Measured on graded changes: `test/catalog-audit-graded.test.js` replays the recorded answers, so a rule that lets a
  wrong one by fails there. A change to the prompt or the shape of a case means asking again, twice, also on changes it was not tuned on.
- **Apply** (`CATALOG_AUDIT_MODE=off|dry-run|apply`, default `dry-run` = proposals only):
  `catalogAuditApply.js` re-reads the group first; writes past `CATALOG_AUDIT_MAX_ACTIONS` are recorded dry-run `over-cap`.
  Season/merge writes go through `tmdbIdentity.js`; a moved source is re-ingested with
  `upsertCanonical(…, {relocate:true})`, through the upsert identity guard as a new record. Landing on a page that is
  another work (`sameWork`) rolls the write back (`landed-wrong-row`); what it overwrote on a page that is the
  same work is kept in `after.overwrote`.
- **Group memory** (`CATALOG_AUDIT_MEMORY_MODE=off|dry-run|apply`, default `dry-run`;
  `CATALOG_AUDIT_MEMORY_DAYS` default 28, min 1; `catalog_audit_group_memory`, 041, disposable): stores a
  group the model answered with no valid action (`none`) or only refused actions (`blocked`); never
  `earlier-action-failed`, `check-unanswered`, `check-stale`, a group with an applied/failed/dry-run action, or an
  AI-failed pack. Key
  `groupHash` = sha256(`AUDIT_MEMORY_VERSION` + `groupForModel` JSON, order-free, usage counts reduced to
  has/hasn't). `apply` leaves groups decided within DAYS out of model packs (`memorySkipped`;
  deterministic proposals still run); `dry-run` reports `memoryWouldSkip` (against `modelGroups`) and
  `memoryWouldSkipApplied`; `off` never touches the table. Rows older than 2xDAYS are pruned after a run;
  `delete from catalog_audit_group_memory` forces a full re-ask.
- Proposals: `catalog_audit_actions` (034); runs: `catalog_audit_runs`.

## Scripts

`backend/scripts/` is not in the api/worker image (it ships `migrations/`, `src/`, `node_modules/`,
`package*.json`). Run a script inside the worker, then remove the copy:

```bash
docker cp backend/scripts blueflare-worker:/app/scripts
docker exec -w /app blueflare-worker node scripts/provider-identity-report.mjs /tmp/out.csv
docker cp blueflare-worker:/tmp/out.csv .
docker exec -u 0 blueflare-worker rm -rf /app/scripts /tmp/out.csv
```

A script without relative imports can be piped: `docker exec -i -w /app blueflare-worker node
--input-type=module - < script.mjs`.

| Script | Does |
| --- | --- |
| `tmdb-identity-report.mjs <out.csv> [--n 200] [--seed 1] [--tmdb]` | read-only review sample of identity changes |
| `tmdb-identity-undo.mjs <changeId>` | reverses one assign/merge (refuses if the identity changed since), pins the row and makes its reviews due at once; the favorites and history of an account deleted since the merge are left out (`userRowsSkipped`). Undoing a merge takes the favorites and history it moved back to the moment of the merge: what a user changed on the survivor since is lost |
| `provider-identity-report.mjs <out.csv> [--status planned] [--tier overwrite] [--reason R]` | read-only counts + CSV of `provider_identity_reviews` |
| `catalog-audit-report.mjs <out.csv> [--run <id>] [--status dry-run]` | read-only run summary (detectors, statuses, gate reasons) + actions CSV |
| `catalog-audit-undo.mjs <actionId>` | reverses one applied action: season fix and merge via `tmdb_identity_changes`, alias/slug/hidden row/moved source from the action's `before`; a moved source also takes back the TMDB tuple it filled on the row it landed on (`after.fill`, kept since 2026-12-24), unless that row was pinned or changed since, and restores what it overwrote there (`after.overwrote`), column by column, where the written value still stands; the title, year and episodes a KKPhim source wrote on the row it left stay until NguonC's next upsert there (`STALE_SOURCE_DAYS` at most) |
| `catalog-audit-apply.mjs <groupKey>` | applies one group's recorded, unapplied actions now (e.g. over the cap), re-gated and given the second look (asks the model), outside the worker's `catalogLock` (a handful of groups only); invalidates |
| `tmdb-match-det-backtest.mjs [--limit 1000] [--status applied\|none]` | replays `gatePassers` on past runs (TMDB only, no model, no write); CSV `movie_id,slug,ai_key,passers,det_key,same`, totals on stderr |
| `tmdb-ai-backtest.mjs`, `tmdb-ai-classify.mjs`, `tmdb-ai-dryrun.mjs` | development, read-only (call TMDB and the AI module): precision against provider ids, breakdown of rows without identity, dry run on real rows |

When sampling identity changes, review `source='inferred'` rows first and most closely.

`backend/tools/`: `merge-backtest.mjs`, `merge-duplicates.mjs` ([SYNC.md](SYNC.md#duplicate-merge)),
`tmdb-match-backtest.mjs` (cast-matcher backtest: `collect` rows on stdin, `report` offline),
`split-kk-seasons.mjs` (one-off repair: re-ingest KKPhim sources collapsed into one season-less row; dry
run by default, `--apply`), `split-mixed-rows.mjs` (one-off repair: gives unrelated films that share one row
a page each, from a plan file; dry run by default, `--apply --undo-file`, `--undo FILE`, `--invalidate`).

**Undo scripts write the database only.** Invalidate the printed slugs afterwards (Valkey keys and Next
render tags), or readers keep the old page; restored or moved rows join list pages at the next cycle's
list snapshot ([SYNC.md](SYNC.md#invalidation)).
