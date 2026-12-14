import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { createAccountHandler } from '../src/meApi.js';
import { createTurnstileVerifier } from '../src/turnstile.js';

// Turnstile's siteverify URL is hard-coded (turnstile.js), so the HTTP-level tests cannot reach a
// fake. Here the real verifier, driven through its `fetchImpl`, is wired into the real account
// handler: success -> 201, a rejected token -> 400 captcha_failed, a siteverify outage -> 503 busy.
// No database: a minimal in-memory repo, rate limits that always allow.

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
let server;
let baseUrl;
let current;

function memoryRepo() {
  const users = new Map();
  return {
    users,
    async createUser(email, passwordHash) {
      if (users.has(email)) return null;
      const user = { id: '00000000-0000-4000-8000-' + String(users.size + 1).padStart(12, '0'), email, password_hash: passwordHash };
      users.set(email, user);
      return user;
    },
    async createSession() {}
  };
}

const allowAll = { take: async () => ({ allowed: true }), peek: async () => ({ allowed: true }) };

/** A handler whose verifier calls `fetchImpl`; records every siteverify call. */
function setup(fetchImpl, { timeoutMs = 4000 } = {}) {
  const calls = [];
  const repo = memoryRepo();
  const turnstile = createTurnstileVerifier({
    secret: 'test-turnstile-secret',
    timeoutMs,
    logger: { warn() {} },
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return fetchImpl(url, init);
    }
  });
  const handler = createAccountHandler({ repo, limits: allowAll, turnstile, admins: new Set(), logger: { warn() {} } });
  current = handler;
  return { calls, repo };
}

before(async () => {
  server = http.createServer((request, response) => {
    current(request, response, new URL(request.url, 'http://x')).catch((error) => {
      response.writeHead(500).end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function register(body, headers = {}) {
  const response = await fetch(baseUrl + '/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

const account = (token) => ({ email: 'ts-' + Math.abs(token?.length ?? 0) + '-' + Date.now() + '@seed.test', password: 'correct horse battery', turnstileToken: token });
const reply = (status, json) => async () => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });

test('turnstile success: siteverify gets secret, token and the client IP; the account is created', async () => {
  const { calls, repo } = setup(reply(200, { success: true }));
  const result = await register(account('good-token'), { 'x-forwarded-for': '198.51.100.7, 10.0.0.1' });
  assert.equal(result.status, 201);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, SITEVERIFY);
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(calls[0].body, { secret: 'test-turnstile-secret', response: 'good-token', remoteip: '198.51.100.7' });
  assert.equal(repo.users.size, 1);
});

test('turnstile failure: a rejected or missing token is 400 captcha_failed and creates nothing', async () => {
  const { calls, repo } = setup(reply(200, { success: false, 'error-codes': ['invalid-input-response'] }));
  const rejected = await register(account('bad-token'));
  assert.deepEqual([rejected.status, rejected.body], [400, { error: 'captcha_failed' }]);
  assert.equal(rejected.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);

  for (const token of [undefined, '', 'x'.repeat(2049), 42]) {
    const missing = await register(account(token));
    assert.deepEqual([missing.status, missing.body], [400, { error: 'captcha_failed' }], String(token).slice(0, 10));
  }
  assert.equal(calls.length, 1, 'an absent/oversized token never reaches siteverify');
  assert.equal(repo.users.size, 0);
});

test('turnstile outage: siteverify 5xx, network error or timeout is 503 busy + Retry-After: 2', async () => {
  const outages = [
    reply(500, { error: 'internal' }),
    reply(429, {}),
    async () => { throw new TypeError('fetch failed'); },
    async () => new Response('not json', { status: 200 }),
    (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
  ];
  for (const [index, outage] of outages.entries()) {
    const { repo } = setup(outage, { timeoutMs: 100 });
    const result = await register(account('token-' + index));
    assert.deepEqual([result.status, result.body], [503, { error: 'busy' }], 'outage ' + index);
    assert.equal(result.headers.get('retry-after'), '2');
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(repo.users.size, 0);
  }
});

test('turnstile is skipped entirely when no secret is configured', async () => {
  const verifier = createTurnstileVerifier({ secret: '  ', fetchImpl: async () => { throw new Error('must not be called'); } });
  assert.equal(verifier.enabled, false);
  const repo = memoryRepo();
  current = createAccountHandler({ repo, limits: allowAll, turnstile: verifier, admins: new Set(), logger: { warn() {} } });
  const result = await register({ email: 'no-captcha@seed.test', password: 'correct horse battery' });
  assert.equal(result.status, 201);
});

test('validation runs before turnstile: an invalid email never spends a siteverify call', async () => {
  const { calls } = setup(reply(200, { success: true }));
  const result = await register({ email: 'nope', password: 'correct horse battery', turnstileToken: 'tok' });
  assert.deepEqual([result.status, result.body], [422, { error: 'invalid_email' }]);
  assert.equal(calls.length, 0);
});
