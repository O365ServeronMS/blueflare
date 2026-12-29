import { createClient } from 'redis';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config.js';
import { createNamedKeyTest } from './invalidation.js';
import {
  createWorkerHeartbeat,
  parseWorkerHeartbeat,
  workerHeartbeatKey
} from './workerHealth.js';

let client;
let connecting;
let firstConnectWaited = false;
const inFlight = new Map();

// How long the first caller after boot waits for the initial connection before falling back.
const FIRST_CONNECT_WAIT_MS = 1000;
const CLOSE_WAIT_MS = 2000;
const VERSION_RETRY_MS = 250;

// How long an expired answer may still be served while it is rebuilt, for keys no invalidation can drop.
const UNNAMED_STALE_SECONDS = 300;
const canInvalidate = createNamedKeyTest({ listTypes: config.invalidateListTypes, depth: config.invalidatePageDepth });

/** The stale window of a response key: the long one only when a change drops the key by name (invalidation.js). */
export function staleSecondsFor(key) {
  return canInvalidate(key) ? config.responseCacheStaleSeconds : Math.min(UNNAMED_STALE_SECONDS, config.responseCacheStaleSeconds);
}

class ValkeyUnavailable extends Error {}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ValkeyUnavailable(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Old entries may be stale after a lost connection (invalidations and writes fail fast while Valkey
 * is away) and after a Valkey restart, which can bring back an older snapshot. Start a new cache
 * version then; the old entries just expire. `catalog:run_id` names the Valkey process the version
 * belongs to, so a process that starts after the restart sees it too. A restarted Valkey accepts
 * connections while it still answers LOADING: retry until it takes the commands. False when the
 * connection went away first; the next `ready` starts over.
 */
async function startVersionIfStale(connection, lostConnection) {
  for (let failures = 0; connection.isReady; failures += 1) {
    try {
      const runId = /^run_id:(\w+)/m.exec(await connection.info('server'))?.[1] || '';
      const knownRunId = await connection.get('catalog:run_id');
      const version = await connection.get('catalog:version');
      const restarted = knownRunId !== runId && (knownRunId !== null || version !== null);
      if (lostConnection() || restarted) {
        // An absent key reads as version '1', and INCR of an absent key is also 1: seed it first.
        await connection.set('catalog:version', '1', { NX: true });
        await connection.incr('catalog:version');
      }
      // Last, so a failure above is retried as a restart.
      await connection.set('catalog:run_id', runId);
      return true;
    } catch (error) {
      if (failures === 0 && connection.isReady) console.error('[valkey] version check after connect failed, retrying', error.message);
      await sleep(VERSION_RETRY_MS, undefined, { ref: false });
    }
  }
  return false;
}

/**
 * The process-wide Valkey client. Valkey is a cache, never a hard dependency: while it is
 * unreachable this rejects promptly, so every caller takes its fall-back-to-Postgres branch
 * instead of waiting. node-redis keeps reconnecting in the background; `disableOfflineQueue`
 * makes commands issued meanwhile reject instead of queueing until Valkey returns.
 */
export async function redis() {
  if (client?.isReady) return client;
  if (!client) {
    // redis v6 defaults to RESP3; pin RESP2 to keep the v5 wire protocol and defaults.
    const created = createClient({
      url: config.redisUrl,
      RESP: 2,
      disableOfflineQueue: true,
      socket: { connectTimeout: 2000 }
    });
    created.on('error', (error) => {
      console.error('[valkey] connection error', error.message);
    });
    let lostConnection = false;
    created.on('reconnecting', () => {
      lostConnection = true;
    });
    created.on('ready', () => {
      void startVersionIfStale(created, () => lostConnection)
        .then((done) => { if (done) lostConnection = false; });
    });
    client = created;
    connecting = created.connect().then(() => created);
    connecting.catch(() => {
      // A client that gave up is closed for good: let the next call create a fresh one.
      if (client === created && !created.isOpen) {
        client = null;
        connecting = null;
      }
    });
  }
  if (connecting && !firstConnectWaited) {
    try {
      return await withTimeout(connecting, FIRST_CONNECT_WAIT_MS, 'valkey connect timeout');
    } finally {
      firstConnectWaited = true;
    }
  }
  if (!client?.isReady) throw new ValkeyUnavailable('valkey unavailable');
  return client;
}

export async function cacheVersion() {
  try {
    return (await (await redis()).get('catalog:version')) || '1';
  } catch {
    return '1';
  }
}

export async function bumpCacheVersion() {
  try {
    return String(await (await redis()).incr('catalog:version'));
  } catch (error) {
    console.error('[valkey] could not bump catalog version', error.message);
    return String(Date.now());
  }
}

async function readCached(versionedKey) {
  try {
    const raw = await (await redis()).get(versionedKey);
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    console.error('[valkey] read failed', error.message);
    return null;
  }
}

// A null result (unknown slug) expires with its fresh window: it is never served stale, and a
// typo'd or since-created slug must not occupy Valkey for the whole stale window.
async function writeCached(versionedKey, data, ttl, staleTtl) {
  const envelope = { data, freshUntil: Date.now() + (ttl * 1000) };
  try {
    await (await redis()).set(versionedKey, JSON.stringify(envelope), { EX: data === null ? ttl : ttl + staleTtl });
  } catch (error) {
    console.error('[valkey] write failed', error.message);
  }
}

async function releaseLock(lockKey, token) {
  try {
    await (await redis()).sendCommand(['EVAL', 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end', '1', lockKey, token]);
  } catch (error) {
    console.error('[valkey] lock release failed', error.message);
  }
}

async function buildValue(versionedKey, builder, ttl, staleTtl, cached) {
  const existing = inFlight.get(versionedKey);
  if (existing) return existing;
  const promise = (async () => {
    const lockKey = versionedKey + ':lock';
    const token = randomUUID();
    let lockHeld = false;
    let valkeyFailed = false;
    try {
      try { lockHeld = Boolean(await (await redis()).set(lockKey, token, { NX: true, EX: 30 })); }
      catch (error) { valkeyFailed = true; console.error('[valkey] lock acquire failed', error.message); }
      // Wait for another builder only when Valkey answered that one holds the lock. When Valkey
      // itself failed nobody can publish a result there: build from Postgres straight away.
      if (!lockHeld && !valkeyFailed) {
        for (let attempt = 0; attempt < 60; attempt += 1) {
          await sleep(100);
          const refreshed = await readCached(versionedKey);
          if (refreshed && refreshed.freshUntil > Date.now()) return { data: refreshed.data, cacheStatus: 'VALKEY-HIT-AFTER-LOCK' };
        }
        if (cached) return { data: cached.data, cacheStatus: 'VALKEY-STALE-SERVED' };
      }
      const data = await builder();
      await writeCached(versionedKey, data, ttl, staleTtl);
      return { data, cacheStatus: cached ? 'VALKEY-REFRESH' : 'POSTGRES' };
    } finally { if (lockHeld) await releaseLock(lockKey, token); }
  })();
  inFlight.set(versionedKey, promise);
  try { return await promise; } finally { inFlight.delete(versionedKey); }
}

function refreshInBackground(versionedKey, builder, ttl, staleTtl, cached) {
  void buildValue(versionedKey, builder, ttl, staleTtl, cached).catch((error) => console.error('[valkey] background refresh failed', error.message));
}

export async function getOrBuild(key, builder, options = {}) {
  const ttl = options.ttl || config.responseCacheTtlSeconds;
  const staleTtl = options.staleTtl || staleSecondsFor(key);
  const version = options.version || await cacheVersion();
  const versionedKey = 'response:v' + version + ':' + key;
  const cached = await readCached(versionedKey);
  if (cached && cached.freshUntil > Date.now()) return { data: cached.data, cacheStatus: 'VALKEY-HIT' };
  if (cached) { refreshInBackground(versionedKey, builder, ttl, staleTtl, cached); return { data: cached.data, cacheStatus: 'VALKEY-STALE-SERVED' }; }
  return buildValue(versionedKey, builder, ttl, staleTtl, cached);
}

export async function invalidateResponseKeys(keys = []) {
  const normalized = [...new Set(keys.filter(Boolean).map(String))];
  if (!normalized.length) return 0;
  try {
    const version = await cacheVersion();
    // One array argument: node-redis sends only the first of spread arguments to DEL.
    const result = await (await redis()).del(normalized.map((key) => 'response:v' + version + ':' + key));
    return Number(result) || 0;
  } catch (error) { console.error('[valkey] invalidation failed', error.message); return 0; }
}

/** `at`: when the reported state was true; a rewrite of a lost heartbeat keeps its first time. */
export async function writeWorkerHeartbeat(status, details = {}, at = Date.now()) {
  const heartbeat = createWorkerHeartbeat(status, details, at);
  try {
    await (await redis()).set(workerHeartbeatKey, JSON.stringify(heartbeat), {
      EX: config.workerHeartbeatTtlSeconds
    });
    return heartbeat;
  } catch (error) {
    console.error('[valkey] worker heartbeat write failed', error.message);
    return null;
  }
}

export async function readWorkerHeartbeat() {
  try {
    return parseWorkerHeartbeat(await (await redis()).get(workerHeartbeatKey));
  } catch (error) {
    console.error('[valkey] worker heartbeat read failed', error.message);
    return null;
  }
}

const alertStateKey = 'worker:alerts';

/** What alerts.js already reported, so that a restarted worker neither repeats nor forgets it. Both reject when Valkey is down. */
export async function readAlertState() {
  return JSON.parse(await (await redis()).get(alertStateKey) || 'null');
}
export async function writeAlertState(state) {
  await (await redis()).set(alertStateKey, JSON.stringify(state), { EX: 7 * 24 * 60 * 60 });
}

export async function redisHealth() {
  const started = Date.now();
  const result = await (await redis()).ping();
  return { ok: result === 'PONG', latencyMs: Date.now() - started };
}

export async function closeCache() {
  const current = client;
  client = null;
  connecting = null;
  if (!current?.isOpen) return;
  if (!current.isReady) {
    // Never connected or reconnecting: close() would wait for a connection that may never come.
    current.destroy();
    return;
  }
  try {
    await withTimeout(current.close(), CLOSE_WAIT_MS, 'valkey close timeout');
  } catch {
    current.destroy();
  }
}
