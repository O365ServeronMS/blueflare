import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { call, httpEnabled, openHttpContext, uniqueIp } from '../testkit/http-helpers.js';

// HTTP contract of /api/auth/* and /api/me/* against the real API process (backend/API.md
// "Accounts", ARCHITECTURE.md "Accounts", root CLAUDE.md "Accounts and auth").
// Rate limits are keyed by X-Forwarded-For: every test uses its own uniqueIp(), and only the
// lockout test and the register-limit test exhaust a bucket (each on its own IP).
// The bf_session cookie (HttpOnly, SameSite=Lax) is set by the Next proxy (frontend
// lib/account-proxy.ts), not by this API: here the session is the bearer token in the body.
// Gated on TEST_DATABASE_URL and TEST_REDIS_URL (httpEnabled); verify.sh selects DB files by that name.
const dbTest = httpEnabled ? test : test.skip;
const PASSWORD = 'correct horse battery';

let ctx;
let SEED;
let counter = 0;

before(async () => {
  if (!httpEnabled) return;
  ctx = await openHttpContext('http-accounts');
  SEED = ctx.SEED;
});

after(async () => {
  await ctx?.close();
});

/** An account client bound to one X-Forwarded-For; every response is checked for no-store. */
function client(ip = uniqueIp()) {
  let token = '';
  const request = async (method, path, { json, body, headers = {}, auth = true } = {}) => {
    const result = await call(ctx.api.url, path, {
      method,
      json,
      body,
      headers: { 'x-forwarded-for': ip, ...(auth && token ? { authorization: 'Bearer ' + token } : {}), ...headers }
    });
    assertAccountHeaders(result, method + ' ' + path);
    return result;
  };
  return {
    ip,
    request,
    get token() { return token; },
    set token(value) { token = value; },
    async register(email, password = PASSWORD) {
      const result = await request('POST', '/api/auth/register', { json: { email, password }, auth: false });
      if (result.status === 201) token = result.body.token;
      return result;
    },
    async login(email, password = PASSWORD) {
      const result = await request('POST', '/api/auth/login', { json: { email, password }, auth: false });
      if (result.status === 200) token = result.body.token;
      return result;
    }
  };
}

function assertAccountHeaders(result, what) {
  assert.equal(result.headers.get('cache-control'), 'no-store', what);
  assert.equal(result.headers.get('x-blueflare-cache'), null, what);
  assert.equal(result.headers.get('set-cookie'), null, what + ': the API never sets cookies');
  assert.equal(result.headers.get('access-control-allow-origin'), null, what);
}

const email = (label) => 'user-' + label + '-' + process.pid + '-' + (++counter) + '@seed.test';

dbTest('register: validation errors, JSON shape and method checks', async () => {
  const user = client();
  const cases = [
    [{ email: 'not-an-email', password: PASSWORD }, 422, 'invalid_email'],
    [{ email: '', password: PASSWORD }, 422, 'invalid_email'],
    [{ password: PASSWORD }, 422, 'invalid_email'],
    [{ email: email('weak'), password: 'short' }, 422, 'weak_password'],
    [{ email: email('weak'), password: 'x'.repeat(129) }, 422, 'weak_password'],
    [{ email: email('weak'), password: 12345678 }, 422, 'weak_password']
  ];
  for (const [json, status, error] of cases) {
    const result = await client().request('POST', '/api/auth/register', { json });
    assert.equal(result.status, status, JSON.stringify(json));
    assert.deepEqual(result.body, { error });
  }
  const badJson = await user.request('POST', '/api/auth/register', { body: '{"email":', headers: { 'content-type': 'application/json' } });
  assert.equal(badJson.status, 400);
  assert.deepEqual(badJson.body, { error: 'invalid_json' });
  const array = await client().request('POST', '/api/auth/register', { json: [1, 2] });
  assert.deepEqual([array.status, array.body], [400, { error: 'invalid_json' }]);
  const tooBig = await client().request('POST', '/api/auth/register', { json: { email: email('big'), password: 'x'.repeat(40 * 1024) } });
  assert.deepEqual([tooBig.status, tooBig.body], [413, { error: 'payload_too_large' }]);

  const wrongMethod = await client().request('GET', '/api/auth/register');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  assert.deepEqual(wrongMethod.body, { error: 'method_not_allowed' });
  const unknown = await client().request('POST', '/api/auth/whoami');
  assert.deepEqual([unknown.status, unknown.body], [404, { error: 'not_found' }]);
  const options = await client().request('OPTIONS', '/api/me');
  assert.equal(options.status, 204);
});

dbTest('register: 201 with a session token, email normalised, duplicate email 409', async () => {
  const user = client();
  const address = email('reg');
  const created = await user.register('  ' + address.toUpperCase() + ' ');
  assert.equal(created.status, 201, created.text);
  assert.equal(created.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(Object.keys(created.body).sort(), ['expiresAt', 'token', 'user']);
  assert.match(created.body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(created.body.user.email, address);
  assert.ok(Date.parse(created.body.expiresAt) > Date.now());

  const duplicate = await client().register(address);
  assert.deepEqual([duplicate.status, duplicate.body], [409, { error: 'email_taken' }]);

  const me = await user.request('GET', '/api/me');
  assert.equal(me.status, 200);
  assert.deepEqual(me.body, { user: { id: created.body.user.id, email: address }, imported: false, admin: false });
});

dbTest('register: the per-IP bucket allows 5 per hour, then 429 rate_limited + Retry-After', async () => {
  const ip = uniqueIp();
  // The register-ip bucket is taken before validation, so invalid bodies spend it without hashing.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const result = await client(ip).request('POST', '/api/auth/register', { json: { email: 'nope' } });
    assert.equal(result.status, 422, 'attempt ' + attempt);
  }
  const limited = await client(ip).register(email('limited'));
  assert.equal(limited.status, 429);
  assert.deepEqual(limited.body, { error: 'rate_limited' });
  const retryAfter = Number(limited.headers.get('retry-after'));
  assert.ok(retryAfter > 0 && retryAfter <= 3600, String(retryAfter));
  // Another IP is unaffected.
  assert.equal((await client().register(email('other-ip'))).status, 201);
});

dbTest('login: 200 with a fresh session, wrong password and unknown email are both 401', async () => {
  const address = email('login');
  assert.equal((await client().register(address)).status, 201);
  const user = client();
  const ok = await user.login(address.toUpperCase());
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(Object.keys(ok.body).sort(), ['expiresAt', 'token', 'user']);
  assert.equal(ok.body.user.email, address);

  const wrong = await client().login(address, 'wrong password!');
  assert.deepEqual([wrong.status, wrong.body], [401, { error: 'invalid_credentials' }]);
  const unknown = await client().login(email('ghost'));
  assert.deepEqual([unknown.status, unknown.body], [401, { error: 'invalid_credentials' }]);
  const empty = await client().request('POST', '/api/auth/login', { json: {} });
  assert.deepEqual([empty.status, empty.body], [401, { error: 'invalid_credentials' }]);
});

dbTest('login lockout: consecutive failures answer 429 + Retry-After at once, even for the right password', async () => {
  const address = email('lockout');
  assert.equal((await client().register(address)).status, 201);
  const attacker = client();
  const statuses = [];
  let firstLimited = null;
  // login-ip-email allows 10 per 15 min; failures past the fifth also lock the pair briefly.
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    const started = Date.now();
    const result = await attacker.login(address, 'wrong password ' + attempt);
    statuses.push(result.status);
    if (result.status === 429) {
      assert.deepEqual(result.body, { error: 'rate_limited' });
      assert.ok(Number(result.headers.get('retry-after')) >= 1, 'Retry-After');
      assert.ok(Date.now() - started < 2000, 'refused at once, not slept');
      firstLimited ??= attempt;
    } else {
      assert.equal(result.status, 401, 'attempt ' + attempt);
    }
  }
  assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
  assert.ok(firstLimited !== null && firstLimited <= 11, statuses.join(','));
  assert.equal(statuses.at(-1), 429, 'bucket exhausted');

  const right = await attacker.login(address);
  assert.equal(right.status, 429, 'the locked pair cannot log in even with the right password');
  const retryAfter = Number(right.headers.get('retry-after'));
  assert.ok(retryAfter > 60 && retryAfter <= 15 * 60, 'the 15-minute bucket: ' + retryAfter);

  // Another IP is a different pair and still logs in.
  assert.equal((await client().login(address)).status, 200);
});

dbTest('/api/me: 401 without, with a malformed or with an unknown token', async () => {
  const anonymous = await client().request('GET', '/api/me');
  assert.deepEqual([anonymous.status, anonymous.body], [401, { error: 'unauthorized' }]);
  for (const authorization of ['Bearer short', 'Basic abc', 'Bearer ' + 'a'.repeat(43), 'bearer']) {
    const result = await client().request('GET', '/api/me', { headers: { authorization } });
    assert.equal(result.status, 401, authorization);
  }
  // A session cookie alone is not a credential for the API.
  const cookieOnly = await client().request('GET', '/api/me', { headers: { cookie: 'bf_session=' + 'a'.repeat(43) } });
  assert.equal(cookieOnly.status, 401);
  for (const path of ['/api/me/favorites', '/api/me/history']) {
    assert.equal((await client().request('GET', path)).status, 401, path);
  }
});

dbTest('favorites: PUT/GET/DELETE, unknown and hidden slugs 404 unknown_movie, idempotent', async () => {
  const user = client();
  assert.equal((await user.register(email('fav'))).status, 201);
  assert.deepEqual((await user.request('GET', '/api/me/favorites')).body, { items: [] });

  for (const slug of ['seed-le-002', 'seed-bo-001', 'seed-le-002']) {
    const put = await user.request('PUT', '/api/me/favorites/' + slug);
    assert.equal(put.status, 204, slug);
    assert.equal(put.text, '');
  }
  for (const slug of ['khong-ton-tai', 'seed-le-hidden', 'x'.repeat(201)]) {
    const missing = await user.request('PUT', '/api/me/favorites/' + slug);
    assert.deepEqual([missing.status, missing.body], [404, { error: 'unknown_movie' }], slug.slice(0, 20));
  }
  const listed = await user.request('GET', '/api/me/favorites');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.items.map((item) => item.slug).sort(), ['seed-bo-001', 'seed-le-002']);
  for (const item of listed.body.items) assert.ok(!Number.isNaN(Date.parse(item.savedAt)));

  assert.equal((await user.request('DELETE', '/api/me/favorites/seed-le-002')).status, 204);
  assert.equal((await user.request('DELETE', '/api/me/favorites/seed-le-002')).status, 204, 'idempotent');
  assert.deepEqual((await user.request('GET', '/api/me/favorites')).body.items.map((item) => item.slug), ['seed-bo-001']);

  const wrongMethod = await user.request('POST', '/api/me/favorites/seed-le-003');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'PUT, DELETE');
  const nested = await user.request('PUT', '/api/me/favorites/a/b');
  assert.equal(nested.status, 404);

  // Another user does not see them.
  const other = client();
  assert.equal((await other.register(email('fav-other'))).status, 201);
  assert.deepEqual((await other.request('GET', '/api/me/favorites')).body, { items: [] });
});

dbTest('history: PUT with and without the last episode, GET, DELETE one, DELETE all', async () => {
  const user = client();
  assert.equal((await user.register(email('hist'))).status, 201);
  const episode = { serverName: 'NguonC · Vietsub', episodeKey: 'tap-2', episodeName: '2' };
  assert.equal((await user.request('PUT', '/api/me/history/seed-bo-002', { json: episode })).status, 204);
  assert.equal((await user.request('PUT', '/api/me/history/seed-le-005')).status, 204);
  // A later PUT without an episode keeps the stored one.
  assert.equal((await user.request('PUT', '/api/me/history/seed-bo-002', { json: {} })).status, 204);

  const listed = await user.request('GET', '/api/me/history');
  assert.equal(listed.status, 200);
  const bySlug = Object.fromEntries(listed.body.items.map((item) => [item.slug, item]));
  assert.deepEqual(Object.keys(bySlug).sort(), ['seed-bo-002', 'seed-le-005']);
  assert.equal(bySlug['seed-bo-002'].serverName, episode.serverName);
  assert.equal(bySlug['seed-bo-002'].episodeKey, 'tap-2');
  assert.equal(bySlug['seed-bo-002'].episodeName, '2');
  assert.equal(bySlug['seed-le-005'].episodeKey, null);
  assert.ok(!Number.isNaN(Date.parse(bySlug['seed-le-005'].watchedAt)));

  const next = { serverName: 'NguonC · Vietsub', episodeKey: 'tap-3', episodeName: '3' };
  assert.equal((await user.request('PUT', '/api/me/history/seed-bo-002', { json: next })).status, 204);
  const updated = (await user.request('GET', '/api/me/history')).body.items.find((item) => item.slug === 'seed-bo-002');
  assert.equal(updated.episodeKey, 'tap-3');

  for (const bad of [{ episodeKey: 'tap-1' }, { episodeKey: 'tap-1', episodeName: 'x'.repeat(101) }, { episodeKey: 'a\u0000b', episodeName: '1' }, { serverName: '', episodeKey: 'k', episodeName: 'n' }]) {
    const result = await user.request('PUT', '/api/me/history/seed-bo-002', { json: bad });
    assert.deepEqual([result.status, result.body], [400, { error: 'invalid_episode' }], JSON.stringify(bad));
  }
  const unknown = await user.request('PUT', '/api/me/history/khong-ton-tai', { json: episode });
  assert.deepEqual([unknown.status, unknown.body], [404, { error: 'unknown_movie' }]);

  assert.equal((await user.request('DELETE', '/api/me/history/seed-le-005')).status, 204);
  assert.deepEqual((await user.request('GET', '/api/me/history')).body.items.map((item) => item.slug), ['seed-bo-002']);
  assert.equal((await user.request('DELETE', '/api/me/history')).status, 204);
  assert.deepEqual((await user.request('GET', '/api/me/history')).body, { items: [] });
});

dbTest('import: one-time import of guest lists, unknown and duplicate entries skipped', async () => {
  const user = client();
  assert.equal((await user.register(email('import'))).status, 201);
  const result = await user.request('POST', '/api/me/import', {
    json: {
      favorites: [{ slug: 'seed-le-006', savedAt: '2026-05-01T00:00:00.000Z' }, { slug: 'seed-le-006' }, { slug: 'khong-ton-tai' }, { nope: 1 }],
      history: [{ slug: 'seed-bo-003', savedAt: Date.parse('2026-05-02T00:00:00.000Z'), ep: { episodeKey: 'tap-1', episodeName: '1' } }]
    }
  });
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(result.body, { favorites: 1, history: 1, skipped: 3 });
  const me = await user.request('GET', '/api/me');
  assert.equal(me.body.imported, true);
  const history = await user.request('GET', '/api/me/history');
  assert.equal(history.body.items[0].episodeKey, 'tap-1');
  const favorites = await user.request('GET', '/api/me/favorites');
  assert.deepEqual(favorites.body.items, [{ slug: 'seed-le-006', savedAt: '2026-05-01T00:00:00.000Z' }]);
});

dbTest('logout: 204, then the token is dead; logout without a session is 401', async () => {
  const user = client();
  assert.equal((await user.register(email('logout'))).status, 201);
  assert.equal((await user.request('GET', '/api/me')).status, 200);
  const out = await user.request('POST', '/api/auth/logout');
  assert.equal(out.status, 204);
  assert.equal((await user.request('GET', '/api/me')).status, 401);
  assert.equal((await user.request('POST', '/api/auth/logout')).status, 401);
  assert.equal((await client().request('POST', '/api/auth/logout')).status, 401);
});

dbTest('admin: 404 for anonymous and normal users, 200 for an ADMIN_EMAILS session', async () => {
  const normal = client();
  assert.equal((await normal.register(email('normal'))).status, 201);
  for (const [method, path] of [['GET', '/api/me/admin/users'], ['GET', '/api/me/admin'], ['DELETE', '/api/me/admin/users/' + SEED.movieId('x')]]) {
    const result = await normal.request(method, path);
    assert.deepEqual([result.status, result.body], [404, { error: 'not_found' }], method + ' ' + path);
  }
  assert.equal((await client().request('GET', '/api/me/admin/users')).status, 401, 'no session at all');

  const admin = client();
  const registered = await admin.register(ctx.kit.ADMIN_EMAIL);
  assert.equal(registered.status, 201, registered.text);
  assert.equal((await admin.request('GET', '/api/me')).body.admin, true);
  const users = await admin.request('GET', '/api/me/admin/users?q=normal');
  assert.equal(users.status, 200, users.text);
  assert.deepEqual(Object.keys(users.body).sort(), ['items', 'overview', 'page', 'pageSize', 'total']);
  assert.ok(users.body.overview.users >= 2);
  assert.ok(users.body.items.some((item) => item.email.startsWith('user-normal-')));
  for (const item of users.body.items) assert.equal(item.isAdmin, false);
  const self = await admin.request('GET', '/api/me/admin/users?q=' + encodeURIComponent(ctx.kit.ADMIN_EMAIL));
  assert.equal(self.body.items[0].isAdmin, true);

  assert.equal((await admin.request('POST', '/api/me/admin/users')).status, 405);
  assert.equal((await admin.request('GET', '/api/me/admin/users/not-a-uuid')).status, 404);
  assert.equal((await admin.request('GET', '/api/me/admin/other')).status, 404);
});

dbTest('admin: revoke sessions and delete a user; an admin account cannot be deleted', async () => {
  const admin = client();
  assert.equal((await admin.login(ctx.kit.ADMIN_EMAIL)).status, 200);
  const victim = client();
  const created = await victim.register(email('victim'));
  assert.equal(created.status, 201);
  const victimId = created.body.user.id;
  assert.equal((await victim.request('PUT', '/api/me/favorites/seed-le-007')).status, 204);

  const getOne = await admin.request('GET', '/api/me/admin/users/' + victimId);
  assert.equal(getOne.status, 405);
  assert.equal(getOne.headers.get('allow'), 'DELETE');
  const revoke = await admin.request('DELETE', '/api/me/admin/users/' + victimId + '/sessions');
  assert.deepEqual([revoke.status, revoke.body], [200, { revoked: 1 }]);
  assert.equal((await victim.request('GET', '/api/me')).status, 401, 'revoked session is dead');

  assert.equal((await victim.login(created.body.user.email)).status, 200);
  const removed = await admin.request('DELETE', '/api/me/admin/users/' + victimId);
  assert.equal(removed.status, 204);
  assert.equal((await victim.request('GET', '/api/me')).status, 401, 'deleted account has no session');
  const { rows } = await ctx.stack.pool.query('SELECT count(*)::int AS n FROM user_favorites WHERE user_id=$1', [victimId]);
  assert.equal(rows[0].n, 0, 'user rows cascade');
  assert.equal((await admin.request('DELETE', '/api/me/admin/users/' + victimId)).status, 404);

  const adminId = (await admin.request('GET', '/api/me')).body.user.id;
  const refused = await admin.request('DELETE', '/api/me/admin/users/' + adminId);
  assert.deepEqual([refused.status, refused.body], [403, { error: 'cannot_delete_admin' }]);
});

dbTest('account routes leave nothing in the response cache', async () => {
  const redis = await ctx.kit.redisClient(ctx.stack.redisUrl);
  try {
    const keys = await redis.keys('*');
    assert.deepEqual(keys.filter((key) => key.startsWith('response:')), []);
    // catalog:run_id is written when the client connects (cache.js), not by a route.
    for (const key of keys) assert.match(key, /^(auth:rl:|catalog:run_id$)/, key);
  } finally {
    await redis.quit();
  }
});
