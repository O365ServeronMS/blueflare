import assert from 'node:assert/strict';
import test from 'node:test';
import { attemptLine, createAi, AiError, AiConfigError, readAiConfig, registerRole, fakeTransport } from '../src/ai/index.js';
import { roleNames, rolePaidCap, roleReasoning, roleRoutes, roleTimeoutMs } from '../src/ai/config.js';
import { createQuotaLedger } from '../src/aiQuotaLedger.js';
import { checkSchema, extractJson, jsonFault, parseModels } from '../src/ai/util.js';

const SHIPPED = roleNames();
// A role of the test's own, without any default.
registerRole('SAMPLE');

const NR = 'http://9router:20128/v1';

/** Fetch stand-in: `respond(call)` -> { status, body, headers }; every call is recorded. */
function transport(respond) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const call = { url, init, body: init.body ? JSON.parse(init.body) : null, auth: init.headers?.authorization };
    calls.push(call);
    const out = await respond(call, calls.length);
    if (out instanceof Error) throw out;
    const text = typeof out.body === 'string' ? out.body : JSON.stringify(out.body ?? {});
    const headers = out.headers ?? {};
    return { ok: out.status < 400, status: out.status, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, text: async () => text };
  };
  fn.calls = calls;
  return fn;
}

const answer = (content, extra = {}) => ({ status: 200, body: { choices: [{ message: { content }, finish_reason: 'stop' }], ...extra } });
const fullUsage = { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.0001, completion_tokens_details: { reasoning_tokens: 2 } } };
const env = (over = {}) => ({ NINEROUTER_BASE_URL: NR + '/', NINEROUTER_API_KEY: 'r9-key', ...over });
const make = (envVars, respond, extra = {}) => {
  const fetch = transport(respond);
  const warnings = [];
  // Virtual clock: sleep advances it, so waits cost no real time.
  let clock = Date.UTC(2026, 9, 7, 12);
  const ai = createAi({ env: envVars, transport: fetch, now: () => clock, sleep: async (ms) => { clock += ms; }, retryBaseMs: 1, warn: (m) => warnings.push(m), ...extra });
  return { ai, fetch, warnings };
};
const user = (text) => [{ role: 'user', content: text }];
const ids = (ai, role) => ai.modelsFor(role).map((m) => m.model);

test('a) every shipped role calls the ChatGPT combo on 9router; NINEROUTER_MODEL_<ROLE> replaces it', async () => {
  const { ai, fetch } = make(env(), () => answer('xin chào', fullUsage));
  assert.deepEqual(SHIPPED, ['MATCH', 'DEDUPE', 'DESCRIBE', 'REVIEW']);
  for (const role of SHIPPED) assert.deepEqual(ai.modelsFor(role), [{ provider: '9router', model: 'ChatGPT' }], role);
  const result = await ai.chat('MATCH', user('hello'));
  assert.deepEqual([result.text, result.provider, result.model], ['xin chào', '9router', 'ChatGPT']);
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, NR + '/chat/completions');
  assert.equal(fetch.calls[0].auth, 'Bearer r9-key');
  assert.ok(!fetch.calls[0].url.includes('r9-key'), 'the key travels in the header only');
  assert.deepEqual(ids(make(env({ NINEROUTER_MODEL_SAMPLE: 'vendor/one,two' }), () => answer('x')).ai, 'SAMPLE'), ['vendor/one', 'two']);
});

test('b) a rejected key or a dead model list is unavailable and leaks no key; a timeout falls through to the next model', async () => {
  const { ai: dead, warnings } = make(env({ NINEROUTER_API_KEY: 'bad-key', NINEROUTER_MODEL_SAMPLE: 'a/one,b/two' }), () => ({ status: 401, body: {} }));
  const err = await dead.chat('SAMPLE', user('x')).catch((e) => e);
  assert.ok(err instanceof AiError && err.blocked, 'every key rejected = unavailable');
  assert.ok(!JSON.stringify({ m: err.message, a: err.attempts }).includes('bad-key'), 'keys never reach an error');
  assert.ok(warnings.some((w) => /9router k1 \([0-9a-f]{6}\) disabled/.test(w)));
  assert.ok(warnings.every((w) => !w.includes('bad-key')), 'the key never reaches a log line');

  const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
  const { ai: flaky } = make(env({ NINEROUTER_MODEL_SAMPLE: 'a/one,b/two' }), (call) => (call.body.model === 'a/one' ? timeout : answer('ok')));
  assert.deepEqual((await flaky.chat('SAMPLE', user('x'))).attempts.map((a) => a.reason), ['timeout', 'ok']);
});

test('b2) every request asks for a whole answer: 9router streams one that does not, and its OpenRouter route then sends SSE', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"{\\"v\\":1}"}}]}\n\ndata: [DONE]\n\n';
  const { ai, fetch } = make(env({ NINEROUTER_MODEL_SAMPLE: 'a/one' }), (call) => (call.body.stream === false ? answer('{"v":1}') : { status: 200, body: sse }));
  assert.deepEqual((await ai.json('SAMPLE', user('x'))).data, { v: 1 });
  assert.equal((await ai.chat('SAMPLE', user('x'))).text, '{"v":1}');
  assert.deepEqual(fetch.calls.map((c) => c.body.stream), [false, false]);
});

test('c) the body is a plain OpenAI call; usage/cost may be absent; reasoning goes as reasoning_effort', async () => {
  const vars = env({ NINEROUTER_MODEL_PRIMARY: 'r/m' });
  const { ai, fetch } = make(vars, () => answer('ok', fullUsage));
  const result = await ai.chat('SAMPLE', user('hi'), { reasoning: 'high', maxTokens: 100 });
  assert.deepEqual(fetch.calls[0].body, { model: 'r/m', messages: user('hi'), stream: false, temperature: 0, max_tokens: 100, reasoning_effort: 'high' });
  assert.deepEqual(Object.keys(fetch.calls[0].init.headers).sort(), ['authorization', 'content-type']);
  assert.deepEqual(result.usage, { promptTokens: 10, completionTokens: 5, thoughtTokens: 2, totalTokens: 15, cost: 0.0001 });

  assert.equal((await make(vars, () => answer('ok')).ai.chat('SAMPLE', user('hi'))).usage, null);
  assert.equal((await make(vars, () => answer('ok', { usage: { prompt_tokens: 3, completion_tokens: 1 } })).ai.chat('SAMPLE', user('hi'))).usage.cost, null);

  for (const value of [undefined, 'off', { maxTokens: 512 }]) {
    const { ai: r, fetch: f } = make(vars, () => answer('ok'));
    await r.chat('SAMPLE', user('x'), { reasoning: value });
    assert.equal('reasoning_effort' in f.calls[0].body, false, JSON.stringify(value));
  }
  await assert.rejects(ai.chat('SAMPLE', user('x'), { reasoning: 'max' }), TypeError);
});

test('d) bad JSON moves to the next model; when every model fails AiError lists every reason', async () => {
  const vars = env({ NINEROUTER_MODEL_MATCH: 'r/deep,r/a,r/b' });
  const { ai } = make(vars, (call) => answer(call.body.model === 'r/b' ? '```json\n{"results":[1]}\n```' : 'not json at all'));
  const good = await ai.json('MATCH', user('rank'));
  assert.deepEqual(good.data, { results: [1] });
  assert.deepEqual(good.attempts.map((a) => a.model + ':' + a.reason.split(':')[0]), ['r/deep:bad JSON', 'r/a:bad JSON', 'r/b:ok']);

  const { ai: bad } = make(vars, (call) => (call.body.model === 'r/deep' ? answer('{"oops"') : call.body.model === 'r/a' ? { status: 400, body: { error: { message: 'bad request' } } } : { status: 200, body: '' }));
  const error = await bad.json('MATCH', user('rank')).catch((e) => e);
  assert.ok(error instanceof AiError);
  assert.equal(error.kind, 'content');
  assert.equal(error.permanent, true);
  // The last entry: no model is left, so the one with the broken JSON is asked once more.
  assert.deepEqual(error.attempts.map((a) => a.provider + '/' + a.model), ['9router/r/deep', '9router/r/a', '9router/r/a', '9router/r/b', '9router/r/deep']);
  assert.match(error.message, /bad JSON/);
  assert.match(error.message, /empty or non-JSON body/);

  // Schema failure and a throwing accept() are refusals too; parsed value comes from accept().
  const schema = { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } };
  const { ai: s } = make(vars, (call) => answer(call.body.model === 'r/b' ? '{"n": 2}' : '{"n": "two"}'));
  const out = await s.json('MATCH', user('x'), { schema, accept: (data) => data.n * 10 });
  assert.equal(out.value, 20);
  assert.equal(out.attempts.length, 3);

  // Everything parked/unreachable: kind 'unavailable' with a retry hint, and the blocked flag.
  const { ai: down } = make(vars, () => ({ status: 503, body: {} }));
  const outage = await down.chat('MATCH', user('x')).catch((e) => e);
  assert.equal(outage.kind, 'unavailable');
  assert.equal(outage.blocked, true);
  assert.ok(outage.retryAfterMs >= 1000);
});

test('e) broken JSON is asked for once more when no other model is left; a schema failure is not', async () => {
  const vars = env({ NINEROUTER_MODEL_SAMPLE: 'only' });
  const records = [];
  const { ai, fetch } = make(vars, (call, n) => answer(n === 1 ? '{"why":"gọi là "hay" lắm"}' : '{"why":"ổn"}'), { onCall: (r) => records.push(r) });
  const result = await ai.json('SAMPLE', user('x'));
  assert.deepEqual(result.data, { why: 'ổn' });
  assert.deepEqual(result.attempts.map((a) => a.reason), ['bad JSON: invalid JSON', 'ok']);
  assert.deepEqual(fetch.calls[1].body, fetch.calls[0].body, 'the same question');
  // The excerpt is for the log alone: `error` also ends up in the database, n8n and Telegram.
  assert.equal(records[0].error, 'bad JSON: invalid JSON');
  assert.match(records[0].detail, /gọi là "hay" lắm/);
  assert.equal('detail' in records[1], false);

  const broken = make(vars, () => answer('{"why":"gọi là "hay" lắm"}'));
  const error = await broken.ai.json('SAMPLE', user('x')).catch((e) => e);
  assert.equal(broken.fetch.calls.length, 2, 'once more, not forever');
  assert.equal(error.kind, 'content');
  assert.ok(!error.message.includes('hay'));

  const schema = make(vars, () => answer('{"n":"two"}'));
  await assert.rejects(schema.ai.json('SAMPLE', user('x'), { schema: { type: 'object', properties: { n: { type: 'integer' } } } }), /expected integer/);
  assert.equal(schema.fetch.calls.length, 1);
});

test('e) the second ask respects the paid cap and a stop signal', async () => {
  const t = Date.UTC(2026, 9, 7, 12);
  const ledger = createQuotaLedger({ now: () => t, warn: () => {} });
  const capped = make(env({ NINEROUTER_MODEL_SAMPLE: 'only', AI_PAID_DAILY_OUTPUT_TOKENS_SAMPLE: '500' }),
    () => answer('{"a":', { usage: { prompt_tokens: 10, completion_tokens: 600 } }), { ledger, now: () => t });
  assert.equal((await capped.ai.json('SAMPLE', user('x')).catch((e) => e)).kind, 'content');
  assert.equal(capped.fetch.calls.length, 1);

  const stop = new AbortController();
  const stopped = make(env({ NINEROUTER_MODEL_SAMPLE: 'only' }), () => { stop.abort(); return answer('{"a":'); });
  assert.equal((await stopped.ai.json('SAMPLE', user('x'), { signal: stop.signal }).catch((e) => e)).kind, 'unavailable');
  assert.equal(stopped.fetch.calls.length, 1);
});

test('f) response_format downgrades json_schema -> json_object -> none and remembers per model', async () => {
  const schema = { type: 'object', required: ['ok'] };
  const vars = env({ NINEROUTER_MODEL_MATCH: 'r/x' });
  const seen = [];
  const { ai, fetch } = make(vars, (call) => {
    seen.push(call.body.response_format?.type ?? 'none');
    if (call.body.response_format) return { status: 400, body: { error: { message: 'response_format is not supported' } } };
    return answer('Sure! ```json\n{"ok": true}\n```');
  });
  const result = await ai.json('MATCH', [{ role: 'system', content: 'You rank.' }, ...user('x')], { schema });
  assert.deepEqual(result.data, { ok: true });
  assert.equal(result.format, 'none');
  assert.deepEqual(seen, ['json_schema', 'json_object', 'none']);
  assert.equal(fetch.calls.at(-1).body.messages.length, 2, 'instruction merged into the system message');
  assert.match(fetch.calls.at(-1).body.messages[0].content, /You rank\.\n\nAnswer with a single valid JSON value only[\s\S]*JSON schema/);
  seen.length = 0;
  await ai.json('MATCH', user('again'), { schema });
  assert.deepEqual(seen, ['none'], 'the level is remembered');

  // A 404 "no endpoints ... requested parameters" is a format problem, not a dead model.
  const seen404 = [];
  const { ai: strict } = make(env({ NINEROUTER_MODEL_MATCH: 'r/x' }), (call) => {
    seen404.push(call.body.response_format?.type ?? 'none');
    return call.body.response_format?.type === 'json_schema'
      ? { status: 404, body: { error: { message: 'No endpoints found that can handle the requested parameters.' } } }
      : answer('{"ok":true}');
  });
  await strict.json('MATCH', user('x'), { schema });
  await strict.json('MATCH', user('x'), { schema });
  assert.deepEqual(seen404, ['json_schema', 'json_object', 'json_object']);
  // Without a schema the ladder starts at json_object.
  const { ai: plain, fetch: f } = make(env({ NINEROUTER_MODEL_MATCH: 'r/x' }), () => answer('{"a":1}'));
  await plain.json('MATCH', user('x'));
  assert.deepEqual(f.calls[0].body.response_format, { type: 'json_object' });
});

test('g) a role added with one line works without touching the module', async () => {
  registerRole('SUMMARY_TEST', { defaultModel: 'vendor/summary' });
  const { ai, fetch } = make(env(), () => answer('short'));
  assert.equal(ai.available('SUMMARY_TEST'), true);
  assert.equal(ai.available('SAMPLE'), false, 'no default and no NINEROUTER_MODEL_*: no model to call');
  assert.equal((await ai.chat('SUMMARY_TEST', user('long text'))).text, 'short');
  assert.equal(fetch.calls[0].body.model, 'vendor/summary');
  const shared = { NINEROUTER_MODEL_PRIMARY: 'r/p1,r/p2' };
  assert.deepEqual(ids(make(env(shared), () => answer('x')).ai, 'SUMMARY_TEST'), ['r/p1', 'r/p2']);
  assert.deepEqual(ids(make(env({ ...shared, NINEROUTER_MODEL_SUMMARY_TEST: 'r/mine' }), () => answer('x')).ai, 'SUMMARY_TEST'), ['r/mine']);
  await assert.rejects(ai.chat('NOT_A_ROLE', user('x')), /unknown AI role/);
});

test('h) env of removed providers only warns, never routes a call and never stops startup', async () => {
  const legacy = {
    LLM_BASE_URL: 'https://llm.example/v1', LLM_API_KEY: 'secret-k', MODEL_PRIMARY: 'deep', MODEL_MATCH: 'x',
    OPENCODE_URL: 'not a url', OPENCODE_SERVER_PASSWORD: 'secret-oc', OPENCODE_MODEL_PRIMARY: 'opencode/p', OPENCODE_MODEL_DEDUPE: 'x/y', OPENCODE_CREDENTIALS_DIR: './opencode',
    OPENROUTER_API_KEY: 'secret-or', OPENROUTER_API_KEYS: 'secret-a,secret-b', OPENROUTER_BASE_URL: 'nonsense', OPENROUTER_MATCH_MODELS: 'old/m',
    OPENROUTER_MODEL_PRIMARY: 'or/p', OPENROUTER_MODEL_MATCH: 'openrouter/free:20:300', OPENROUTER_MODEL_DEDUPE: 'or/d',
    AI_ROUTE: 'openrouter', AI_ROUTE_MATCH: 'openrouter,foo', AI_ROUTE_DEDUPE: ' , '
  };
  const { ai, fetch, warnings } = make(env(legacy), () => answer('x'));
  for (const name of Object.keys(legacy)) {
    assert.equal(warnings.filter((w) => w === '[ai] ' + name + ' is no longer read; remove it').length, 1, name);
    assert.ok(ai.config.deprecated.includes(name), name);
  }
  assert.ok(warnings.every((w) => !w.includes('secret-')));
  for (const role of SHIPPED) assert.deepEqual(ai.modelsFor(role), [{ provider: '9router', model: 'ChatGPT' }], role);
  for (const role of SHIPPED) await ai.chat(role, user('x'));
  assert.ok(fetch.calls.length === SHIPPED.length && fetch.calls.every((c) => c.url === NR + '/chat/completions'));

  // Keys of removed providers alone: no AI, and still no error.
  const { ai: none } = make(legacy, () => assert.fail('no call without a 9router key'));
  for (const role of SHIPPED) assert.equal(none.available(role), false, role);
});

test('deprecated names still work and warn once at startup; new names win', () => {
  const warnings = [];
  const cfg = readAiConfig({
    OPENROUTER_MATCH_PAID_DAILY_OUTPUT_TOKENS: '500', AI_PAID_DAILY_OUTPUT_TOKENS_MATCH: '700', TMDB_MATCH_AI_TIMEOUT_MS: '90000',
    TMDB_MATCH_AI_RESERVE_PCT: '20', OPENROUTER_COOLDOWN_MS: ''
  }, { warn: (m) => warnings.push(m) });
  assert.equal(cfg.view.AI_PAID_DAILY_OUTPUT_TOKENS_MATCH, '700');
  assert.equal(cfg.view.AI_TIMEOUT_MS_MATCH, '90000');
  assert.ok(warnings.some((w) => /TMDB_MATCH_AI_TIMEOUT_MS is deprecated, rename it to AI_TIMEOUT_MS_MATCH/.test(w)));
  assert.ok(warnings.some((w) => /OPENROUTER_MATCH_PAID_DAILY_OUTPUT_TOKENS is deprecated and ignored because AI_PAID_DAILY_OUTPUT_TOKENS_MATCH/.test(w)));
  assert.ok(warnings.some((w) => /TMDB_MATCH_AI_RESERVE_PCT is no longer read/.test(w)));
  assert.ok(!warnings.some((w) => /OPENROUTER_COOLDOWN_MS/.test(w)), 'empty legacy values are silent');
  assert.equal(readAiConfig({}, { warn: () => assert.fail('no warning without legacy names') }).deprecated.length, 0);
});

test('a number that makes no sense falls back to the default with a warning; the old park settings still count', () => {
  const warnings = [];
  const read = (vars) => readAiConfig(vars, { warn: (m) => warnings.push(m) });
  const bad = read({ AI_RETRIES: 'many', AI_COOLDOWN_MS: '5', AI_MAX_TOKENS: '0' });
  assert.deepEqual([bad.retries, bad.cooldownMs, bad.maxTokens], [2, 3600000, 8192]);
  assert.deepEqual(warnings.map((w) => w.split(' ')[1]).sort(), ['AI_COOLDOWN_MS', 'AI_MAX_TOKENS', 'AI_RETRIES']);
  warnings.length = 0;
  const parks = read({ TMDB_MATCH_AI_TRANSIENT_PARK_MS: '5000', TMDB_MATCH_AI_TRANSIENT_PARK_MAX_MS: '10' });
  assert.deepEqual([parks.transientParkMs, parks.transientParkMaxMs], [5000, 300000], 'under a second is not a park');
  assert.equal(warnings.filter((w) => /TMDB_MATCH_AI_TRANSIENT_PARK_(MAX_)?MS is deprecated/.test(w)).length, 2);
});

test('timeouts: call > AI_TIMEOUT_MS_<ROLE> > AI_TIMEOUT_MS > role default; AI_MAX_TOKENS default', async () => {
  const { ai, fetch } = make(env({ NINEROUTER_MODEL_PRIMARY: 'm' }), () => answer('ok'));
  await ai.chat('SAMPLE', user('x'));
  assert.equal(fetch.calls[0].body.max_tokens, 8192);
  assert.equal(roleTimeoutMs(readAiConfig({}), 'MATCH'), 180000);
  assert.equal(roleTimeoutMs(readAiConfig({}), 'SAMPLE'), 60000);
  assert.equal(roleTimeoutMs(readAiConfig({ AI_TIMEOUT_MS: '30000' }), 'MATCH'), 30000);
  assert.equal(roleTimeoutMs(readAiConfig({ AI_TIMEOUT_MS: '30000', AI_TIMEOUT_MS_MATCH: '200000' }), 'MATCH'), 200000);
  const { ai: m, fetch: f } = make(env({ NINEROUTER_MODEL_PRIMARY: 'm', AI_MAX_TOKENS: '1000' }), () => answer('ok'));
  await m.chat('SAMPLE', user('x'));
  assert.equal(f.calls[0].body.max_tokens, 1000);
});

test('onCall sees every attempt; the ledger enforces the paid cap per role and counts per key+model', async () => {
  let t = Date.UTC(2026, 9, 7, 12);
  const ledger = createQuotaLedger({ now: () => t, warn: () => {} });
  const records = [];
  const vars = env({ NINEROUTER_MODEL_SAMPLE: 'r/one,r/two', AI_PAID_DAILY_OUTPUT_TOKENS_SAMPLE: '1000' });
  const { ai, fetch } = make(vars, () => answer('ok', { usage: { prompt_tokens: 10, completion_tokens: 600 } }), { ledger, now: () => t, onCall: (r) => records.push(r) });
  await ai.chat('SAMPLE', user('a'));
  await ai.chat('SAMPLE', user('b'));
  const capped = await ai.chat('SAMPLE', user('c')).catch((e) => e);
  assert.equal(capped.kind, 'unavailable', 'the cap stops the role, whatever the model');
  assert.ok(capped.retryAfterMs >= 1000);
  assert.deepEqual(fetch.calls.map((c) => c.body.model), ['r/one', 'r/one']);
  assert.equal(ai.paidTokensToday('SAMPLE'), 1200);
  assert.equal(records.length, 2);
  assert.deepEqual(Object.keys(records[0]).sort(), ['completionTokens', 'cost', 'error', 'key', 'latencyMs', 'model', 'ok', 'promptTokens', 'provider', 'role', 'status', 'thoughtTokens']);
  assert.equal(records[0].role, 'SAMPLE');
  assert.equal(records[0].ok, true);
  t += 86400000;
  fetch.calls.length = 0;
  await ai.chat('SAMPLE', user('d'));
  assert.equal(fetch.calls[0].body.model, 'r/one', 'a new UTC day resets the cap');
});

test('a daily 429 parks that model until 00:00 UTC; `only` and `signal`', async () => {
  const vars = env({ NINEROUTER_MODEL_MATCH: 'r/a,r/b' });
  const { ai, fetch, warnings } = make(vars, (call) => (call.body.model === 'r/a'
    ? { status: 429, body: { error: { message: 'daily limit reached' } } }
    : answer('{"ok":1}')));
  assert.equal((await ai.json('MATCH', user('x'))).model, 'r/b');
  await ai.json('MATCH', user('x'));
  assert.deepEqual(fetch.calls.map((c) => c.body.model), ['r/a', 'r/b', 'r/b']);
  assert.ok(warnings.some((w) => /model r\/a rate limited until 2026-10-08T00:00:00/.test(w)));

  const { ai: one, fetch: f } = make(vars, () => answer('{"ok":1}'));
  await one.json('MATCH', user('x'), { only: { provider: '9router', model: 'r/b' } });
  assert.equal(f.calls[0].body.model, 'r/b');
  const controller = new AbortController();
  controller.abort();
  const stopped = await one.chat('MATCH', user('x'), { signal: controller.signal }).catch((e) => e);
  assert.equal(stopped.kind, 'unavailable');
});

test('content_filter / truncation / accept() refusals end as kind content; a role without a key is unavailable', async () => {
  const { ai } = make(env({ NINEROUTER_MODEL_SAMPLE: 'a,b' }), (call) => (call.body.model === 'a'
    ? { status: 200, body: { choices: [{ message: { content: 'x' }, finish_reason: 'content_filter' }] } }
    : answer('tiếng 中文')));
  const error = await ai.chat('SAMPLE', user('x'), { accept: (text) => { if (/[一-鿿]/.test(text)) throw Object.assign(new Error('stray CJK'), { permanent: true }); return text; } }).catch((e) => e);
  assert.equal(error.kind, 'content');
  assert.deepEqual(error.attempts.map((a) => a.reason), ['refused: content_filter', 'rejected: stray CJK']);
  const { ai: none } = make({}, () => answer('x'));
  assert.equal(none.available('SAMPLE'), false);
  assert.equal((await none.chat('SAMPLE', user('x')).catch((e) => e)).kind, 'unavailable');
});

test('AI_FAKE=1 answers without network or keys', async () => {
  const ai = createAi({ env: { AI_FAKE: '1' } });
  assert.equal(ai.available('MATCH'), true);
  assert.equal((await ai.json('MATCH', user('x'))).data.fake, true);
  assert.equal((await ai.chat('SAMPLE', user('hello'))).text, 'fake: hello');
  const swapped = createAi({ env: env({ NINEROUTER_MODEL_PRIMARY: 'm' }), transport: fakeTransport() });
  assert.equal((await swapped.chat('SAMPLE', user('hi'))).text, 'fake: hi');
});

test('util: models, JSON extraction, schema subset', () => {
  assert.deepEqual(parseModels('a/b:free, c:10:500, a/b:free'), [{ id: 'a/b:free', rpm: 0 }, { id: 'c', rpm: 10, rpd: 500 }]);
  assert.deepEqual(extractJson('noise {"a":[1]} tail').value, { a: [1] });
  assert.deepEqual(extractJson('[1,2]').value, [1, 2]);
  assert.equal(extractJson('nothing').ok, false);
  assert.equal(checkSchema({ type: 'array', items: { type: 'object', required: ['k'] } }, [{ k: 1 }, {}]), '$[1].k: required');
  assert.equal(checkSchema({ type: ['string', 'null'] }, null), null);
  assert.equal(checkSchema({ enum: ['a'] }, 'b'), '$: not in enum');
});

test('jsonFault: says where an answer stops being JSON, whatever is around it', () => {
  const pad = 'x'.repeat(300);
  const fault = (text) => jsonFault(text);
  assert.match(fault('{"a":"' + pad + '","b":"gọi là "hay" lắm","c":"' + pad + '"}'), /^Expected .* \| \d+ chars \| near: .*gọi là "hay" lắm.* \| end: x+"\}$/);
  assert.match(fault('{"a":1}\n{"a":2}'), /after JSON.* \| near: \{"a":1\}\n\{"a":2\}/, 'an answer sent twice');
  assert.match(fault('{"a":"' + pad), /^Unterminated string/, 'cut off');
  assert.match(fault('Here you go:\n```json\n{"a":1,}\n```'), /^Expected double-quoted property name/, 'the fault in the JSON, not the text before it');
  assert.match(fault('Xin lỗi, ' + pad), /near: Xin lỗi, x+ \| end:/, 'no JSON at all: how it starts');
  assert.ok(fault('{"a":"' + pad.repeat(20) + '" "' + pad.repeat(20)).length < 320);
});

test('200 carrying an error, 403 key limit, Retry-After, rpm spacing', async () => {
  // HTTP 200 whose body is an error object is handled by its code (502 -> next model).
  const embedded = make(env({ NINEROUTER_MODEL_MATCH: 'a/one,b/two' }), (call) => (call.body.model === 'a/one'
    ? { status: 200, body: { error: { code: 502, message: 'upstream' } } } : answer('two')));
  assert.equal((await embedded.ai.chat('MATCH', user('x'))).value, 'two');

  // 403 "Key limit exceeded" parks the model; the text itself is not refused.
  const limited = make(env({ NINEROUTER_MODEL_MATCH: 'a/one,b/two' }), (call) => (call.body.model === 'a/one'
    ? { status: 403, body: { error: { code: 403, message: 'Key limit exceeded (total limit).' } } } : answer('ok')));
  await limited.ai.chat('MATCH', user('x'));
  await limited.ai.chat('MATCH', user('x'));
  assert.deepEqual(limited.fetch.calls.map((c) => c.body.model), ['a/one', 'b/two', 'b/two']);

  // Per-minute 429 with Retry-After moves on to the next model.
  const slow = make(env({ NINEROUTER_MODEL_MATCH: 'a/one,b/two', AI_RETRIES: '0' }), (call) => (call.body.model === 'a/one'
    ? { status: 429, body: { error: { message: 'slow down' } }, headers: { 'retry-after': '30' } } : answer('two')));
  assert.equal((await slow.ai.chat('MATCH', user('x'))).model, 'b/two');

  // `id:20` = 20 requests a minute: 3 s apart on the virtual clock.
  let clock = Date.UTC(2026, 9, 7, 12);
  const spaced = createAi({ env: env({ NINEROUTER_MODEL_MATCH: 'a/one:20' }), transport: transport(() => answer('ok')), now: () => clock, sleep: async (ms) => { clock += ms; }, warn: () => {} });
  await spaced.chat('MATCH', user('x'));
  const first = clock;
  await spaced.chat('MATCH', user('x'));
  assert.ok(clock - first >= 3000);
});

test('AI_REASONING overrides the caller; an unknown level stops startup', async () => {
  const { ai, fetch } = make(env({ NINEROUTER_MODEL_SAMPLE: 'r/m', AI_REASONING: 'medium' }), () => answer('ok'));
  await ai.chat('SAMPLE', user('hi'), { reasoning: 'off' });
  assert.equal(fetch.calls[0].body.reasoning_effort, 'medium');
  assert.throws(() => createAi({ env: { AI_REASONING: 'huge' }, warn: () => {} }), /AI_REASONING/);
});

test('DEDUPE borrows the MATCH models unless it names its own, with its own paid cap', () => {
  const borrowed = readAiConfig(env({ NINEROUTER_MODEL_MATCH: 'r/deep' }));
  assert.deepEqual(roleRoutes(borrowed, 'DEDUPE').map((r) => r.models.map((m) => m.id)), [['r/deep']]);
  assert.deepEqual(roleRoutes(borrowed, 'REVIEW').map((r) => r.models.map((m) => m.id)), [['ChatGPT']], 'only DEDUPE borrows');
  const own = readAiConfig(env({ NINEROUTER_MODEL_MATCH: 'r/deep', NINEROUTER_MODEL_DEDUPE: 'r/wide' }));
  assert.deepEqual(roleRoutes(own, 'DEDUPE').map((r) => r.models.map((m) => m.id)), [['r/wide']]);

  const capped = readAiConfig(env({ AI_PAID_DAILY_OUTPUT_TOKENS_MATCH: '100', AI_PAID_DAILY_OUTPUT_TOKENS_DEDUPE: '7' }));
  assert.equal(rolePaidCap(capped, 'DEDUPE'), 7);
  assert.equal(rolePaidCap(capped, 'MATCH'), 100);
});

test('MATCH and DEDUPE default to a 1M paid cap and medium reasoning; env overrides, 0 lifts the cap', () => {
  const bare = readAiConfig(env());
  for (const role of ['MATCH', 'DEDUPE']) {
    assert.equal(rolePaidCap(bare, role), 1_000_000);
    assert.equal(roleReasoning(bare, role), 'medium');
  }
  assert.equal(rolePaidCap(bare, 'SAMPLE'), null);
  assert.equal(roleReasoning(bare, 'SAMPLE'), null);
  const set = readAiConfig(env({ AI_PAID_DAILY_OUTPUT_TOKENS_DEDUPE: '0', AI_REASONING: 'off', AI_REASONING_MATCH: 'high' }));
  assert.equal(rolePaidCap(set, 'DEDUPE'), null);
  assert.equal(rolePaidCap(set, 'MATCH'), 1_000_000);
  assert.equal(roleReasoning(set, 'MATCH'), 'high');
  assert.equal(roleReasoning(set, 'DEDUPE'), 'off');
});

test('no key = no AI; a key without URL or a non-http URL is a config error', () => {
  for (const vars of [{}, env({ NINEROUTER_API_KEY: '' })]) for (const role of SHIPPED) assert.equal(make(vars, () => answer('x')).ai.available(role), false, role);
  assert.throws(() => readAiConfig({ NINEROUTER_API_KEY: 'k' }, { warn() {} }), AiConfigError);
  assert.throws(() => readAiConfig({ NINEROUTER_BASE_URL: 'ftp://x', NINEROUTER_API_KEY: 'k' }, { warn() {} }), AiConfigError);
});

test('park ladder: timeouts park 2 x timeout doubling up to 30 min and reset on success; a 503 still parks 45 s', async () => {
  let clock = Date.UTC(2026, 9, 7, 12);
  let mode = 'timeout';
  const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
  const fetch = transport(() => (mode === 'timeout' ? timeout : mode === '503' ? { status: 503, body: {} } : answer('ok')));
  const ai = createAi({ env: env({ NINEROUTER_MODEL_SAMPLE: 'a/one' }), transport: fetch, now: () => clock, sleep: async (ms) => { clock += ms; }, retryBaseMs: 1, warn: () => {} });
  const parked = async () => { const e = await ai.chat('SAMPLE', user('x'), { timeoutMs: 180000 }).catch((x) => x); assert.equal(e.kind, 'unavailable'); return e.retryAfterMs / 1000; };
  const seen = [];
  for (let i = 0; i < 5; i++) { seen.push(await parked()); clock += 1800000; }
  assert.deepEqual(seen, [360, 720, 1440, 1800, 1800]);
  mode = 'ok';
  assert.equal((await ai.chat('SAMPLE', user('x'), { timeoutMs: 180000 })).text, 'ok');
  mode = 'timeout';
  assert.equal(await parked(), 360, 'a success resets the ladder');
  clock += 1800000;
  mode = 'ok';
  await ai.chat('SAMPLE', user('x'), { timeoutMs: 180000 });
  mode = '503';
  const wait = await parked();
  assert.ok(wait <= 45 && wait > 44, '503 keeps the short ladder: ' + wait);
});

test('attemptLine: one line for a failed attempt, nothing for a success, no key material', () => {
  const failed = { role: 'MATCH', provider: '9router', model: 'a/one', key: 'k1', ok: false, error: 'timeout sk-secret'.replace('sk-secret', '') + 'x'.repeat(200), status: null, latencyMs: 180001, completionTokens: null };
  const line = attemptLine(failed);
  assert.match(line, /^\[ai\] attempt role=MATCH provider=9router model=a\/one key=k1 error="timeout x+" status=- ms=180001 out=-$/);
  assert.ok(!line.includes('\n') && line.length < 260 && !line.includes('sk-secret'));
  assert.equal(attemptLine({ ...failed, ok: true }), null);
  assert.match(attemptLine({ ...failed, status: 503, completionTokens: 7 }), /status=503 ms=180001 out=7$/);
  assert.match(attemptLine({ ...failed, detail: 'near: {"a":"x "y"\n' }), / out=- detail="near: \{\\"a\\":\\"x \\"y\\"\\n"$/, 'quotes and line breaks stay readable on one line');
  // end to end: the real record of a failed call carries no key value
  const records = [];
  const { ai } = make(env({ NINEROUTER_API_KEY: 'sk-secret', NINEROUTER_MODEL_SAMPLE: 'a/one' }), () => ({ status: 500, body: {} }), { onCall: (r) => records.push(attemptLine(r)) });
  return ai.chat('SAMPLE', user('x')).catch(() => {
    assert.ok(records.length > 0 && records.every((l) => l.startsWith('[ai] attempt ') && !l.includes('sk-secret')));
  });
});

test('old ROUTER9_* names still work as a fallback, warn once each, never print a value', async () => {
  const secret = 'old-secret-key-123';
  const { ai, fetch, warnings } = make({ ROUTER9_BASE_URL: NR, ROUTER9_API_KEY: secret, ROUTER9_MODEL_MATCH: 'old/model' }, () => answer('x'));
  assert.deepEqual(ai.modelsFor('MATCH')[0], { provider: '9router', model: 'old/model' });
  await ai.chat('MATCH', user('hi'));
  assert.ok(fetch.calls[0].url.startsWith(NR) && fetch.calls[0].auth === 'Bearer ' + secret);
  for (const old of ['ROUTER9_BASE_URL', 'ROUTER9_API_KEY', 'ROUTER9_MODEL_MATCH']) {
    assert.equal(warnings.filter((w) => w.includes(old + ' is deprecated, rename it to ' + old.replace('ROUTER9_', 'NINEROUTER_'))).length, 1, old);
  }
  assert.ok(!warnings.some((w) => w.includes(secret) || w.includes('old/model') || w.includes(NR)), warnings.join('|'));
  assert.deepEqual(readAiConfig({ ROUTER9_BASE_URL: NR, ROUTER9_API_KEY: secret }, { warn() {} }).deprecated, ['ROUTER9_BASE_URL', 'ROUTER9_API_KEY']);
});

test('NINEROUTER_* wins over ROUTER9_* when both are set', async () => {
  const warnings = [];
  const cfg = readAiConfig({ NINEROUTER_BASE_URL: NR, NINEROUTER_API_KEY: 'new-key', NINEROUTER_MODEL_MATCH: 'new/m', ROUTER9_BASE_URL: 'http://old:1/v1', ROUTER9_API_KEY: 'old-key', ROUTER9_MODEL_MATCH: 'old/m' }, { warn: (m) => warnings.push(m) });
  assert.equal(cfg.nineRouter.baseUrl, NR);
  assert.deepEqual(cfg.nineRouter.keys, ['new-key']);
  assert.equal(roleRoutes(cfg, 'MATCH')[0].models[0].id, 'new/m');
  assert.equal(warnings.filter((w) => /ignored because NINEROUTER_/.test(w)).length, 3);
  assert.ok(!warnings.some((w) => w.includes('old-key') || w.includes('new-key')));
});
