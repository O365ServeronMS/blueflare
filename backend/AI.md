# AI module

Owns: the AI module (`backend/src/ai/`): call API, roles, routing, fallback, quota, AI env.
Not here: what the callers do with answers ([IDENTITY.md](IDENTITY.md)).

Every model call goes through `backend/src/ai/` (root `CLAUDE.md`). Callers today: the TMDB AI match
(role `MATCH`, `tmdbMatchAi.js`), the weekly catalog audit (role `DEDUPE`, `catalogAudit.js`), missing
descriptions (role `DESCRIBE`, `tmdbDescriptionsSync.js`) and review summaries (role `REVIEW`, `reviewSummarySync.js`).

## Calling it

```js
import { getAi, imagePart, AiError } from './ai/index.js';

const ai = getAi(); // process-wide instance; throws AiConfigError on a broken env

// Text
const r = await ai.chat('MATCH', [{ role: 'system', content: 'Answer in one word.' }, { role: 'user', content: text }],
  { maxTokens: 4000, temperature: 0.2, reasoning: 'off' });
r.text; r.model; r.provider; r.usage; // usage.cost is null when the provider reports none

// JSON (parsed, fences / <think> stripped, checked against `schema` when given)
const j = await ai.json('MATCH', messages, { schema: { type: 'object', required: ['results'] } });
j.data;

// Image (only for a role registered with vision: true)
await ai.json('POSTER', [{ role: 'user', content: [{ type: 'text', text: 'Mô tả poster' }, imagePart(pngBytes)] }]);
```

Options: `maxTokens`, `timeoutMs`, `temperature` (0), `reasoning` (`off|low|medium|high|{maxTokens}`;
`{maxTokens}` and `off` reach OpenRouter only), `schema` (json), `accept(value)` (validator; a throw moves on to the next
pair, a throw with `.permanent` counts as a content refusal), `estTokens`, `signal`,
`only: { provider, model }`.

Result (`AiResult`): `text`, `data` (json), `value` (what `accept` returned, else text/data),
`model`, `provider`, `key` (`k1`, never the key), `usage { promptTokens, completionTokens,
thoughtTokens, totalTokens, cost }`, `attempts [{ provider, model, reason }]`.

Errors: only `AiError`, with `attempts` and `kind`:

| `kind` | Meaning | Caller should |
| --- | --- | --- |
| `content` (`.permanent`) | every model refused or mangled this input | skip this input, keep going |
| `unavailable` (`.blocked`) | no pair usable now (keys, quota, outage) | stop and wait `retryAfterMs` |
| `failed` | anything else | count as an error, retry later |

`onCall(fn)` sees every attempt (`role, provider, model, key, ok, error, status, latencyMs,
promptTokens, completionTokens, thoughtTokens, cost`). Tests use `createAi({ env, transport })`
or `setTransport(fn)`; `AI_FAKE=1` answers without network or keys.

The default instance (`getAi()`) logs every failed attempt as one line, never a success, never a
key or prompt: `[ai] attempt role=MATCH provider=openrouter model=a/b key=k1 error="timeout"
status=- ms=180001 out=-` (`error` cut at 120 characters, `status`/`out` are `-` when unknown).

A model that refuses an input is skipped for the rest of that call. If the other models are then
parked or exhausted, the caller gets `content` (not `unavailable`): the input was refused, the
provider is not down.

## Adding a role

One line in `src/ai/config.js` (example; only `MATCH`, `DEDUPE`, `DESCRIBE` and `REVIEW` are registered):

```js
registerRole('POSTER', { vision: true, defaultOr: 'google/gemini-2.5-flash', timeoutMs: 60000 });
```

It then reads `NINEROUTER_MODEL_POSTER`, `OPENROUTER_MODEL_POSTER`, `AI_TIMEOUT_MS_POSTER` and
`AI_PAID_DAILY_OUTPUT_TOKENS_POSTER` with no other change. A vision role skips models that
cannot read images (OpenRouter `/models` catalog, or a 400 saying so) and never uses 9router,
which takes text only. A role gets a 9router route only from `NINEROUTER_MODEL_<ROLE>`,
`NINEROUTER_MODEL_PRIMARY` or its `defaultNineRouter` (MATCH: `oc/deepseek-v4.1-flash-free`).

`modelsFrom: 'MATCH'` makes a role read the donor's `NINEROUTER_MODEL_MATCH` / `OPENROUTER_MODEL_MATCH`
(and default) wherever its own are empty; timeout, paid cap and ledger scope stay its own.
`DEDUPE` is registered that way (`ledgerScope: 'catalog-audit'`, 180000 ms).

## Routing and fallback

`roleRouteOrder` (config.js) picks a role's providers and their order: `AI_ROUTE_<ROLE>`, then
`AI_ROUTE`, then the role's `routes`, then `9router,openrouter`. Names are `9router|openrouter`
(`ninerouter` an alias, `router9` a deprecated one that warns at startup); an unknown name or an empty
list is an `AiConfigError` at startup. A leftover `opencode` (the removed sidecar) is skipped with one
startup warning, and a list naming only it counts as unset. The list only selects and orders: a
provider with no keys or models is still skipped, and a vision role never gets 9router. `modelsFrom`
shares models, never routes. MATCH has no `routes` (both); DEDUPE has `routes: 'openrouter'` because
9router answered almost none of the audit's groups (back to the chain: `AI_ROUTE_DEDUPE=9router,openrouter`).
DESCRIBE and REVIEW have `routes: '9router'` with the model `ChatGPT`, a 9router combo: the models of the owner's
ChatGPT account, with a free one among its fallbacks, so they spend that account's quota and count as paid.
Their text is public and rarely redone, so an outage waits instead of taking any free OpenRouter model.

- With `NINEROUTER_API_KEY` (+ `NINEROUTER_BASE_URL`, required with it): 9router first, models from
  `NINEROUTER_MODEL_<ROLE>`, else `NINEROUTER_MODEL_PRIMARY`, else the role default. It is a plain
  OpenAI-compatible `POST {base}/chat/completions` with `Authorization: Bearer`, without OpenRouter-only
  fields (`usage: {include: true}`, `reasoning`, `HTTP-Referer`/`X-Title`, `/models`); reasoning goes as `reasoning_effort`. Its
  stack and network: [OPERATIONS.md](OPERATIONS.md#9router-stack).
- With `OPENROUTER_API_KEY` alone: OpenRouter only. With both: 9router first, then OpenRouter.
- Next pair on 401 (key off), 402 / 403 "key limit" (model parked), 408/429/5xx (after
  `AI_RETRIES` tries), network error, timeout, empty answer, bad JSON, schema or `accept`
  failure, no vision. A daily 429 on an OpenRouter `:free` model parks all `:free` models of
  that key until 00:00 UTC.
- Park ladder of a pair (provider+model+key) that keeps failing, reset to 0 when it succeeds:
  timeout or network error parks `min(max(2 x timeout, 45 s) x 2^fails, 30 min, AI_COOLDOWN_MS)`
  (180 s timeout: 6, 12, 24, 30, 30 min); 408/5xx after `AI_RETRIES` tries keeps the short ladder
  45 s doubling up to 5 min.
- JSON: `response_format` goes `json_schema → json_object → none` (prompt instruction) and the
  level that worked is remembered per provider+model.
- Budget: one place, the quota ledger (`ai_quota_ledger`): per key+model requests per day
  (`rpd`), RPM spacing, and `AI_PAID_DAILY_OUTPUT_TOKENS_<ROLE>` over paid models (free:
`…:free`, `…-free`, `openrouter/free`).
- Keys travel only in the `Authorization` header (log form: `backend/CLAUDE.md`).

## Env

Defaults live in `src/ai/config.js` (`AI_DEFAULTS`, roles); `.env.example` mirrors them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `AI_ROUTE` / `AI_ROUTE_<ROLE>` | role default (MATCH: both; DEDUPE: `openrouter`; DESCRIBE, REVIEW: `9router`) | comma list of `9router|openrouter`, order = order of attempts |
| `NINEROUTER_BASE_URL` | empty | 9router base URL incl. `/v1`; required when `NINEROUTER_API_KEY` is set (startup error otherwise) |
| `NINEROUTER_API_KEY` | empty | secret, comma list; empty = no 9router route |
| `NINEROUTER_MODEL_PRIMARY` / `_<ROLE>` | role default (MATCH: `oc/deepseek-v4.1-flash-free`; DESCRIBE, REVIEW: `ChatGPT`) | `id[:rpm[:rpd]]`, best first |
| `OPENROUTER_API_KEY` | empty | secret, comma list; empty = no OpenRouter |
| `OPENROUTER_MODEL_PRIMARY` / `_<ROLE>` | role default | `id[:rpm[:rpd]]`, best first |
| `AI_TIMEOUT_MS` / `AI_TIMEOUT_MS_<ROLE>` | role default (60000, MATCH and DEDUPE 180000, DESCRIBE and REVIEW 120000) | per request |
| `AI_MAX_TOKENS` | 8192 | completion ceiling when a call names none |
| `AI_REASONING` / `AI_REASONING_<ROLE>` | role's `reasoning` (MATCH, DEDUPE: `medium`; DESCRIBE, REVIEW: `low`) | `off|low|medium|high`, overrides the caller's `reasoning`; empty = the role's default, `off` = no reasoning; the caller's own `reasoning` applies only to a role without a default. Sent as `reasoning` to OpenRouter, as `reasoning_effort` to 9router |
| `AI_RETRIES` | 2 | extra tries of a pair on 429/5xx |
| `AI_COOLDOWN_MS` | 3600000 | longest park of a key/model |
| `AI_PAID_DAILY_OUTPUT_TOKENS_<ROLE>` | role's `paidCap` (MATCH, DEDUPE: 1000000; DESCRIBE: 100000; REVIEW: 200000) | paid completion tokens per UTC day; 0 = no cap |
| `AI_FAKE` | empty | `1` = canned answers, no network |

Old names (`OPENROUTER_API_KEYS`, `OPENROUTER_MATCH_*`, `TMDB_MATCH_AI_TIMEOUT_MS`,
`OPENROUTER_COOLDOWN_MS`, `ROUTER9_*`) still work and log a deprecation warning at worker start;
the mapping is `RENAMED_ENV` in `src/ai/config.js`. Names of removed providers (`LLM_*`, `MODEL_*`,
`OPENCODE_*`) are ignored with a warning, so an old stack `.env` still boots.
