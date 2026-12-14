# TMDB / IMDb identity

Owns: how a row gets, keeps and loses its TMDB/IMDb identity. Covers the upsert fill rules,
the provider ids pass, the cast-verified match and its promotion, season inference, the AI
match, the weekly catalog audit, pins, and the report/undo scripts.
Not here: the sync cycle order ([SYNC.md](SYNC.md)), the AI module ([AI.md](AI.md)), log lines
([OBSERVABILITY.md](OBSERVABILITY.md)), env defaults (`.env.example`). The hard rules are in
`backend/CLAUDE.md`.

Goal: one row per TMDB movie or tv season. A **verified identity** is `tmdb_id` +
`tmdb_media_type` (+ `tmdb_season_number` for a tv season). It drives credits, reviews and
`movie.people`. `tmdb_lookup_id` and recommendation/image-fallback ids are not identities.
Every pass here runs in the worker; no request path calls TMDB or a model.

## The write path

- `tmdbIdentity.js` (`assignTmdbIdentity`, merge, promote, `undoTmdbIdentity`) is the one path
  that writes an identity. Every assign, merge, overwrite, block and conflict is a row of
  `tmdb_identity_changes` (migration 030; a merge points at its `movie_merges` snapshot).
- **One documented exception:** the sync upsert fills an empty identity with
  `tmdb_id_source='provider'` directly, without a `tmdb_identity_changes` row.
- `movies.tmdb_identity_pinned` (039; back-filled by 040 from earlier audit applies and undos)
  marks an identity a person or the catalog audit settled. Set by catalog audit applies, by
  every undo, and by a manual batch passing `pin: true`. The provider pass never rewrites a
  pinned row (`respectPin`), and the upsert never fills one.
- A season change resets the row's TMDB artwork like any identity change.
- `undoTmdbIdentity` drops the imdb id of a restored season-less row when a sibling season-less
  row holds it (`movies_imdb_identity_idx`), reported as `imdbCleared`.
- Unique index `movies_imdb_identity_idx`: (`imdb_id`, `media_type`) where `imdb_id` is set and
  `tmdb_season_number` is null (migration 008).

## Resolution and upsert

`upsertCanonical` (`repository.js`) picks a row in this order:

0. An existing source attachment (provider + provider slug) keeps its row. The upsert never
   re-points a source attached to another row; steps 1-5 only pick a row when none is attached.
1. Exact TMDB tuple (id, media type, season).
2. Exact IMDb id + media family.
3. Normalized original title + year + media family.
4. Normalized Vietnamese title + year + media family.
5. Token similarity >= 0.96 with the same year and media family.

Steps 3-5 match only season-less rows (`tmdb_season_number IS NULL`). Before them, a NguonC
record tries its own season: same original title, year and type, the season parsed from the
title/slug (default 1), a single `ready` candidate with agreeing slugs and compatible episode
totals. A candidate from steps 2-5 whose TMDB tuple contradicts the record is rejected (warn
`[repository] identity candidate rejected`).

Fill rules (the TMDB/IMDb steps only **fill**):

- A TMDB identity is filled only into an empty row or the empty season of the same tv id.
  Never into a pinned row, never on a type conflict, never with a tuple another row holds.
- An `imdb_id` another season-less row of the same media type holds is never filled.
- When a `media_type` change would make the row's own `imdb_id` collide on
  `movies_imdb_identity_idx`, the upsert clears it instead of failing every cycle (warn
  `[repository] imdb … dropped on type change`; the id stays in source metadata, no undo row).
- NguonC's tmdb/imdb ids reach the upsert only once `PROVIDER_TMDB_MODE=apply` and the `fill`
  tier are both on (before that they are stored in source metadata only).
- `createUpsertIdentityGuard` (`providerIdentitySync.js`) runs before every upsert fill: one TMDB
  lookup per row about to be filled, same year check as `PROVIDER_TMDB_VERIFY`, at most
  `PROVIDER_TMDB_LOOKUPS_PER_CYCLE` per cycle. A tuple that fails or cannot be checked is
  stripped, so the upsert fills nothing and the provider pass decides later.

## Provider TMDB/IMDb ids

Both providers publish `tmdb {id, type, season}` and `imdb {id}` on list and detail records.
`normalize.js` stores them in source metadata (`tmdb_id`, `tmdb_type`, `tmdb_season` >= 1,
season 0 = null, `imdb_id`). `providerIdentitySync.js` turns them into row identities. It runs
before the duplicate merge. `PROVIDER_TMDB_MODE=off|dry-run|apply`, default `dry-run`;
`PROVIDER_TMDB_TIERS` default `fill`.

- **List walk** (lane `provider-ids` in `crawl_checkpoints`): `PROVIDER_IDS_PAGES_PER_RUN` pages
  per provider per cycle. Refreshes only the identity keys of
  `movie_provider_sources.metadata`, never `updated_at`. A finished walk restarts after
  `PROVIDER_IDS_REWALK_DAYS`; delete the checkpoint rows to restart now.
- **Resolve**: `PROVIDER_TMDB_BATCH` ready rows per cycle, in id order, through the pure rules of
  `providerIdentity.js`:
  - two providers agreeing beat an inferred id; one provider fills an empty row;
  - disagreeing ids, a single provider against a held id and a type contradiction go to the AI
    match as candidates (`providers-disagree`, `single-vs-existing`, `type-mismatch`);
  - season disagreements go to the catalog audit (`provider-season`, NguonC `tmdb-mismatch`) or
    the monthly season batch (`season-unresolved`); a stored season is rewritten only on two
    agreeing signals, and a provider's null season never clears one;
  - a tv id without season uses TMDB `/tv`, an IMDb-only row TMDB `/find`;
  - `imdb_id` is only filled. An IMDb conflict is only reported (`imdb-conflict`), including two
    providers naming different imdb ids when one matches the row.
- **Year check** (`PROVIDER_TMDB_VERIFY`, default on): a fill resting on one provider
  (`single-provider`, or `season-unknown` with its `/tv` body) is written only when the TMDB title
  exists within one year of the row (a known season's air date for tv). An unaired title or a
  row without a year passes. Otherwise the review is `pending` / `provider-unverified` and the id
  goes to the AI match as a candidate.
- **Tiers** (`PROVIDER_TMDB_MODE=apply` + `PROVIDER_TMDB_TIERS`, of `fill,season,overwrite,merge`):
  `fill` (empty row/season, empty imdb_id), `season` (rewrite a stored season), `overwrite`
  (replace another id), `merge` (fold into the row holding the id). Season and overwrite writes
  plus every merge share `PROVIDER_TMDB_OVERWRITE_PER_DAY`. Writes go through
  `assignTmdbIdentity` (source `provider`, `guard`, `respectPin`), only for enabled tiers.
- **Review table** `provider_identity_reviews` (039, disposable): one decision per row (status
  pending/planned/done/blocked; outcome `would-assign`, `would-merge:<slug>`, `assigned`,
  `imdb-conflict`, …). A row whose fingerprint (claims + row tuple + pin + mode/tiers, taken
  after the decision's own writes) is unchanged is not re-decided. There is no rule version in
  it, so a rule change re-decides old rows only when their claims or row change.
- A pass not in `apply` keeps its reviews out of the AI match and the catalog audit.
- Rollout order for a new install: full `dry-run` walk, review the CSV, then `fill`, then
  `season,overwrite`, then `merge`.

## Cast-verified match and promotion

- `TMDB_MATCH_ENABLED`: `tmdbMatch.js` matches titles without a provider id by cast overlap and
  writes `tmdb_match_*` only (feeds credits and lookup fixes, never artwork).
  `correctGuessedLookupIds` then fixes `tmdb_lookup_id` guesses it contradicts.
- `promoteVerifiedMatches` (`TMDB_IDENTITY_MODE=off|dry-run|apply`, default `off`) turns verified
  `tmdb_match_*` rows into a real `tmdb_id` through `tmdbIdentity.js`: assign, or merge into the
  row already holding the identity (survivor = most providers). Dry-run is the report script's
  job, so the cycle runs it only in `apply`.

## Season inference

`refreshSeasonInference` (`tmdbSeasonInfer.js` pure, `tmdbSeasonInferSync.js` pass),
`TMDB_SEASON_INFER_MODE=off|dry-run|apply` (default `off`), `TMDB_SEASON_INFER_BATCH` rows per
cycle, after promotion.

- Input: tv rows with a verified TMDB tv id (AI run blocked `season-unknown`, or
  `tmdb_match_*`), no `(Phần N)` marker, several TMDB seasons.
- `inferSeasonFromTmdb` fetches `/tv/{id}` and picks the one season whose first-air year (±1)
  and episode count agree. When several do, the only one aired in the exact year wins, then the
  only one with the exact episode count. It rejects conflicting title numbers, fewer than 3
  episodes, and gaps.
- A row whose total equals consecutive seasons added up is declined as `multi-season-span`,
  never assigned. `ambiguous` / `multi-season-span` declines keep the candidate or spanned
  season numbers in their evidence for the monthly manual batch.
- Writes: `assignTmdbIdentity`, source `inferred`, evidence `pass:'season-infer'` (logged,
  undoable). Declines are logged and not retried for 7 days (constant `BLOCK_RETRY_DAYS`).

## AI match

Own worker loop (`tmdbMatchAiLoop.js`) every `TMDB_MATCH_AI_LOOP_MS`, one token-packed batch
per tick. `TMDB_MATCH_AI_LOOP=false` folds the older whole pass into the sync cycle
(`TMDB_MATCH_AI_LIMIT` per cycle). It runs only when `TMDB_MATCH_AI_MODE` is not `off`
(default `off`; a legacy `TMDB_MATCH_AI_ENABLED=false` forces off), the `MATCH` role has keys
and models, and TMDB is on.

- **Input:** ready titles without a `tmdb_id`. Pending provider reviews (`providers-disagree`,
  `single-vs-existing`, `type-mismatch`, `provider-unverified`) go first, only when
  `PROVIDER_TMDB_MODE=apply` and at most half of each batch. Their provider ids join the TMDB
  candidates, with provenance hidden from the prompt; a verified pick replaces or confirms the
  row's id.
- **Scopes:** `priority` (first seen within `TMDB_MATCH_AI_FRESH_MS`, or last run errored) runs
  before the `all` backlog. Rows with a cast of two or more go first.
- **The model never supplies an id.** `tmdbMatchAi.js` fetches real candidates, the model
  (role `MATCH`) ranks them, and an independent pure gate `decideAiMatch` decides:
  - T1: catalog cast >= 2 with >= 2 names overlapping the candidate's cast, year and size
    compatible, tv season not above the candidate's season count;
  - T2: exact name + year + size, and no rival candidate passes the same test; a row without a
    year is refused.
  - Verdicts: `verified`, `unverifiable` (gate refused the pick), `none` (no candidates or no
    pick). Every verdict is a row of `tmdb_match_ai_runs` (table 028, `outcome` 029).
- **Pre-gate** (`TMDB_MATCH_AI_PREGATE`, default true): `gatePassers` lists the candidates the
  gate would verify if chosen. The verdict depends only on the pick and the candidate list, never
  on the model's confidence. A non-review row with candidates and no passer skips the model:
  recorded `unverifiable` / `no-gate-candidate`, `evidence.det.passers=0`, still one try.
- **Shadow** (`TMDB_MATCH_DETERMINISTIC_MODE=off|dry-run`, default `dry-run`; `apply` is not
  built and runs as dry-run with a warning): every ranked row also records
  `evidence.det {passers, key, tier}`. No decision changes.
- **Apply vs dry-run:** dry-run writes only `tmdb_match_ai_runs`. Apply calls
  `assignTmdbIdentity` (source `inferred`): assign, or merge into the row already holding the
  identity. In apply, a title whose last run was a dry-run `verified` is examined again.
  Independent of `TMDB_IDENTITY_MODE`.
- **Attempt cap** (title scope only; provider reviews are ranked once per decision,
  `provider_identity_reviews.decided_at`, and not counted): each run stores
  `meta_key` = md5(title|original title|year) (035). After 3 real attempts on the same key
  (`none`, `unverifiable`, or `verified` but `skipped` because `assignTmdbIdentity` refused;
  errors do not count) the title is given up. A metadata change is a new key with a fresh cap.
- **Retry windows:** `none`/`unverifiable`/not-applied wait `TMDB_MATCH_AI_RETRY_MS`, errors
  `TMDB_MATCH_AI_ERROR_RETRY_MS`.
- **Batching:** films are packed until `TMDB_MATCH_AI_BATCH_TOKENS` (chars/3, corrected from
  each response's prompt token count) or `TMDB_MATCH_AI_BATCH_MAX`; one tier per batch. A
  refused request is bisected until the offending film is alone (`model-refused`).
- Quota, paid cap and models: [AI.md](AI.md). There is deliberately no total daily token cap.

## Catalog audit (weekly)

`catalogAudit.js`, weekly at `CATALOG_AUDIT_DAY` / `CATALOG_AUDIT_HOUR` Vietnam time (default
Sunday 03:00 = Saturday 20:00 UTC). It catches up immediately when the current slot has no
finished run in the current mode (so switching dry-run to apply reruns it) and fewer than 3
failed runs; a run cut off by a restart counts as failed. A failed run retries after 5 min,
then 10 min (doubling, capped at 1 h); after the third failure the slot waits for next week.

- **Extract** (`catalogAuditExtract.js`): loads every ready row with sources and aliases and
  flags rows with fixed detector codes: `multi-season`, `season-marker`, `slug-season`,
  `alias-wrong`, `tmdb-mismatch`, `type-mismatch`, `episode-mismatch`, `year-spread`, `orphan`,
  `dup-same-season`, `provider-season` (a pending provider season review).
  `tmdb-mismatch` reads KKPhim sources; NguonC too, together with `provider-season`, only when
  `PROVIDER_TMDB_MODE=apply`, skipping a row whose review the AI match settled. Rows are packed
  into groups of at most 10.
- **Proposals:** deterministic rules (hide orphans; rename a slug or re-point an alias naming
  another season), then the model for groups needing judgement: role `DEDUPE` (MATCH's models unless
  `OPENROUTER_MODEL_DEDUPE` is set, OpenRouter only by default, own paid cap;
  [AI.md](AI.md#routing-and-fallback)). The model only names actions on ids of its group: `set_season`, `move_source`,
  `merge_rows`, `fix_alias`, `rename_slug`, `clear_tmdb`, `report`.
- **Gate** (`catalogAuditGate.js`, pure): checks every action against the row's own titles,
  slug, sources and TMDB `/tv` facts. A refused action refuses the rest of its group's proposal.
  `report` (for example a wrong movie/series type) is never applied. A group without enough
  evidence is `blocked` with a gate reason, never forced. Hidden or orphan rows
  are hidden (`catalog_state='unavailable'`); only an applied `merge_rows` deletes the dropped row,
  through the `tmdbIdentity.js` merge (logged, undoable).
- **Apply** (`CATALOG_AUDIT_MODE=off|dry-run|apply`, default `dry-run`, which only records proposals): `catalogAuditApply.js`
  writes under `catalogLock`, re-reading the group first, at most `CATALOG_AUDIT_MAX_ACTIONS`
  writes per run (the rest are recorded dry-run, `over-cap`). TMDB season/merge writes go through
  `tmdbIdentity.js`; a moved source is re-ingested with `upsertCanonical(…, {relocate:true})`.
- **Group memory** (`CATALOG_AUDIT_MEMORY_MODE=off|dry-run|apply`, default `dry-run`;
  `CATALOG_AUDIT_MEMORY_DAYS` default 28, min 1; table `catalog_audit_group_memory`, 041,
  disposable). Stored: a group the model really answered with no valid action (`none`) or only
  gate-refused actions (`blocked`). Never stored: `earlier-action-failed`, a group with an
  applied/failed/dry-run action, an AI-failed pack. Key `groupHash` = sha256 of
  `AUDIT_MEMORY_VERSION` + the `groupForModel` JSON (order-free, usage counts reduced to
  has/hasn't). `apply` leaves a group decided within DAYS out of the model packs
  (`memorySkipped`; its deterministic proposals still run). `dry-run` asks everything and reports
  `memoryWouldSkip` (against `modelGroups`) / `memoryWouldSkipApplied` in the run summary. `off`
  never touches the table. Rows older than 2xDAYS are pruned at the end of a run;
  `delete from catalog_audit_group_memory` forces a full re-ask.
- Every proposal is a row of `catalog_audit_actions` (034), runs in `catalog_audit_runs`.

## Scripts

`backend/scripts/` is not in the api/worker image (it ships `migrations/`, `src/`,
`node_modules/`, `package*.json`). Run a script inside the worker, then remove the copy:

```bash
docker cp backend/scripts blueflare-worker:/app/scripts
docker exec -w /app blueflare-worker node scripts/provider-identity-report.mjs /tmp/out.csv
docker cp blueflare-worker:/tmp/out.csv .
docker exec -u 0 blueflare-worker rm -rf /app/scripts /tmp/out.csv
```

A single file can also be piped: `docker exec -i -w /app blueflare-worker node
--input-type=module - < script.mjs` (only for scripts without relative imports).

| Script | Does |
| --- | --- |
| `tmdb-identity-report.mjs <out.csv> [--n 200] [--seed 1] [--tmdb]` | read-only review sample of identity changes |
| `tmdb-identity-undo.mjs <changeId>` | reverses one assign/merge (refuses if the identity changed since), pins the row |
| `provider-identity-report.mjs <out.csv> [--status planned] [--tier overwrite] [--reason R]` | read-only counts + CSV of `provider_identity_reviews` |
| `catalog-audit-report.mjs <out.csv> [--run <id>] [--status dry-run]` | read-only run summary (detectors, statuses, gate reasons) + actions CSV |
| `catalog-audit-undo.mjs <actionId>` | reverses one applied action: season fix and merge via `tmdb_identity_changes`, alias/slug/hidden row/moved source from the action's `before` |
| `catalog-audit-apply.mjs <groupKey>` | applies one group's recorded, unapplied actions now (e.g. over the cap), re-gated; runs outside `catalogLock`, so a handful of groups only; invalidates |
| `tmdb-match-det-backtest.mjs [--limit 1000] [--status applied\|none]` | replays `gatePassers` on past runs (TMDB only, no model, no write); CSV `movie_id,slug,ai_key,passers,det_key,same`, totals on stderr |
| `tmdb-ai-backtest.mjs`, `tmdb-ai-classify.mjs`, `tmdb-ai-dryrun.mjs` | development: precision against provider ids, breakdown of rows without identity, dry run on real rows (read-only, call TMDB and the AI module) |

`backend/tools/`: `merge-backtest.mjs`, `merge-duplicates.mjs` ([SYNC.md](SYNC.md#duplicate-merge)),
`tmdb-match-backtest.mjs` (cast-matcher backtest: `collect` rows on stdin, `report` offline),
`split-kk-seasons.mjs` (one-off repair: re-ingest KKPhim sources collapsed into one season-less
row; dry run by default, `--apply`).

**Undo scripts write to the database only.** Invalidate the printed slugs afterwards (Valkey
keys and Next render tags, as the worker does), or readers keep the old page. Restored or moved rows join the
list pages at the worker's next list snapshot (end of the next cycle, [SYNC.md](SYNC.md#invalidation)).
