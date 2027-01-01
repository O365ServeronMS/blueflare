# AI module

Owns: the AI module (`backend/src/ai/`): call API, roles, routing, fallback, quota, AI env.
Not here: what the callers do with answers ([IDENTITY.md](IDENTITY.md)).

Every model call goes through `backend/src/ai/` (root `CLAUDE.md`). Callers today: the TMDB AI match
(role `MATCH`, `tmdbMatchAi.js`), the weekly catalog audit (role `DEDUPE`, `catalogAudit.js`, `catalogAuditCheck.js`), missing
descriptions (role `DESCRIBE`, `tmdbDescriptionsSync.js`) and review summaries (role `REVIEW`, `reviewSummarySync.js`).

## Calling it

```js
import { getAi, AiError } from './ai/index.js';

const ai = getAi(); // process-wide instance; throws AiConfigError on a broken env

// Text
const r = await ai.chat('MATCH', [{ role: 'system', content: 'Answer in one word.' }, { role: 'user', content: text }],
  { maxTokens: 4000, temperature: 0.2, reasoning: 'off' });
r.text; r.model; r.provider; r.usage; // usage.cost is null when the provider reports none

// JSON (parsed, fences / <think> stripped, checked against `schema` when given)
const j = await ai.json('MATCH', messages, { schema: { type: 'object', required: ['results'] } });
j.data;
```

Options: `maxTokens`, `timeoutMs`, `temperature` (0), `reasoning` (`off|low|medium|high|{maxTokens}`;
only a level is sent), `schema` (json), `accept(value)` (validator; a throw moves on to the next
pair, a throw with `.permanent` counts as a content refusal), `estTokens`, `signal`,
`only: { provider, model }`.

Result (`AiResult`): `text`, `data` (json), `value` (what `accept` returned, else text/data),
`model`, `served` (the model the answer names, `null` when it names none: a combo hides it), `provider`,
`key` (`k1`, never the key), `usage { promptTokens, completionTokens,
thoughtTokens, totalTokens, cost }`, `attempts [{ provider, model, reason }]`.

Errors: only `AiError`, with `attempts` and `kind`:

| `kind` | Meaning | Caller should |
| --- | --- | --- |
| `content` (`.permanent`) | every model refused or mangled this input | skip this input, keep going |
| `unavailable` (`.blocked`) | no pair usable now (keys, quota, outage) | stop and wait `retryAfterMs` |
| `failed` | anything else | count as an error, retry later |

`onCall(fn)` sees every attempt (`role, provider, model, key, ok, error, status, latencyMs,
promptTokens, completionTokens, thoughtTokens, cost`, and `detail` for broken JSON). Tests use `createAi({ env, transport })`
or `setTransport(fn)`; `AI_FAKE=1` answers without network or keys.

The default instance (`getAi()`) logs every failed attempt as one line, never a success, never a
key or prompt: `[ai] attempt role=MATCH provider=9router model=ChatGPT key=k1 error="timeout"
status=- ms=180001 out=-` (`error` cut at 120 characters, `status`/`out` are `-` when unknown).
Broken JSON adds `detail="…"`: the parser's message and the text around the break. It is an excerpt of the
answer, so it stays in the log: `AiError` messages, which reach the database, n8n and Telegram, never carry it.

A model that refuses an input is skipped for the rest of that call. If the other models are then
parked or exhausted, the caller gets `content` (not `unavailable`): the input was refused, the
provider is not down.

## Adding a role

One line in `src/ai/config.js` (example; only `MATCH`, `DEDUPE`, `DESCRIBE` and `REVIEW` are registered):

```js
registerRole('SYNOPSIS', { defaultModel: 'ChatGPT', timeoutMs: 60000, reasoning: 'low', paidCap: 100_000 });
```

It then reads `NINEROUTER_MODEL_SYNOPSIS`, `AI_TIMEOUT_MS_SYNOPSIS`, `AI_REASONING_SYNOPSIS` and
`AI_PAID_DAILY_OUTPUT_TOKENS_SYNOPSIS` with no other change. The module takes text only, no images.

`modelsFrom: 'MATCH'` makes a role read the donor's `NINEROUTER_MODEL_MATCH` (and default) where its own
are empty; timeout, paid cap and ledger scope stay its own. `DEDUPE` is registered that way
(`ledgerScope: 'catalog-audit'`, 180000 ms).

## Routing and fallback

9router is the only provider; without `NINEROUTER_API_KEY` there is no AI. To use another vendor's model,
add that provider inside 9router, not here. A role's models are `NINEROUTER_MODEL_<ROLE>`, else
`NINEROUTER_MODEL_PRIMARY`, else its default, which is `ChatGPT` for every role: a 9router combo of the
owner's ChatGPT account. Which models the combo holds, and in what order, is set in the 9router dashboard.

One combo is one pair here, so there is nothing to fall back to and an outage waits: the sync passes and
the AI match loop pick the titles up later, the audit waits inside its run
([IDENTITY.md](IDENTITY.md#catalog-audit-weekly)). Free models were dropped on purpose: they ran out of
quota or timed out, and failed audit packs that ChatGPT answers.

- The call is a plain OpenAI-compatible `POST {NINEROUTER_BASE_URL}/chat/completions` with
  `Authorization: Bearer`; reasoning goes as `reasoning_effort`. `stream: false` is always sent: without it
  9router streams, and an OpenRouter model behind a combo answers in SSE, which counts as broken JSON.
  9router's stack and network: [OPERATIONS.md](OPERATIONS.md#9router-stack).
- Next pair on 401 (key off), 402 / 403 "key limit" (model parked), 408/429/5xx (after
  `AI_RETRIES` tries), network error, timeout, empty answer, bad JSON, schema or `accept`
  failure. A daily 429 without a retry time parks the pair until 00:00 UTC.
- An answer that is not JSON is a random slip of the model: when no other model is left, the first one that sent
  it is asked the same once more in the same call. A schema or `accept` failure and a refusal are not.
- Every role shares the parks. Park ladder of a pair (provider+model+key) that keeps failing, reset to 0
  when it succeeds: timeout or network error parks `min(max(2 x timeout, 45 s) x 2^fails, 30 min, AI_COOLDOWN_MS)`
  (180 s timeout: 6, 12, 24, 30, 30 min); 408/5xx after `AI_RETRIES` tries keeps the short ladder
  45 s doubling up to 5 min.
- JSON: `response_format` goes `json_schema → json_object → none` (prompt instruction) and the
  level that worked is remembered per provider+model.
- Budget: one place, the quota ledger (`ai_quota_ledger`): per key+model requests per day
  (`rpd`), RPM spacing, and `AI_PAID_DAILY_OUTPUT_TOKENS_<ROLE>` over all models of the role.
- Keys travel only in the `Authorization` header (log form: `backend/CLAUDE.md`).

## Env

Defaults live in `src/ai/config.js` (`AI_DEFAULTS`, roles); `.env.example` mirrors them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `NINEROUTER_BASE_URL` | empty | 9router base URL incl. `/v1`; required when `NINEROUTER_API_KEY` is set (startup error otherwise) |
| `NINEROUTER_API_KEY` | empty | secret, comma list; empty = no AI |
| `NINEROUTER_MODEL_PRIMARY` / `_<ROLE>` | `ChatGPT` | comma list of models or combos, `id[:rpm[:rpd]]`, best first; DEDUPE without its own uses MATCH's |
| `AI_TIMEOUT_MS` / `AI_TIMEOUT_MS_<ROLE>` | role default (60000, MATCH and DEDUPE 180000, DESCRIBE and REVIEW 120000) | per request |
| `AI_MAX_TOKENS` | 8192 | completion ceiling when a call names none |
| `AI_REASONING` / `AI_REASONING_<ROLE>` | role's `reasoning` (MATCH, DEDUPE: `medium`; DESCRIBE, REVIEW: `low`) | `off|low|medium|high`, overrides the caller's `reasoning`; empty = the role's default, `off` = no `reasoning_effort` is sent; the caller's own `reasoning` applies only to a role without a default |
| `AI_RETRIES` | 2 | extra tries of a pair on 429/5xx |
| `AI_COOLDOWN_MS` | 3600000 | longest park of a key/model |
| `AI_PAID_DAILY_OUTPUT_TOKENS_<ROLE>` | role's `paidCap` (MATCH, DEDUPE: 1000000; DESCRIBE: 100000; REVIEW: 200000) | completion tokens per UTC day; 0 = no cap |
| `AI_FAKE` | empty | `1` = canned answers, no network |

Old names (`TMDB_MATCH_AI_TIMEOUT_MS`, `OPENROUTER_COOLDOWN_MS`, `OPENROUTER_MATCH_PAID_DAILY_OUTPUT_TOKENS`,
`ROUTER9_*`) still work and log a deprecation warning at worker start; the mapping is `RENAMED_ENV` in
`src/ai/config.js`. Names of removed providers (`LLM_*`, `MODEL_*`, `OPENCODE_*`, `OPENROUTER_API_KEY*`,
`OPENROUTER_BASE_URL`, `OPENROUTER_MODEL_*`) and `AI_ROUTE*` are ignored with a warning, so an old stack
`.env` still boots.
