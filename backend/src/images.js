import {
  createHash,
  createHmac,
  timingSafeEqual
} from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream';
import sharp from 'sharp';
import { config } from './config.js';
import { isAllowedImageHost, isDeadImageHost } from './imageHostRegistry.js';
import { createFailureMemo, ImageSourceError } from './imageSourceFailure.js';
import { createLocalImageStore } from './imageStore.js';
import { observeCache } from './observability.js';
import { pool } from './db.js';

const variants = Object.freeze({
  m: { width: 480, height: 720, quality: 75 },
  d: { width: 1280, height: 720, quality: 75 }
});

function normalizedUrl(raw) {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS image sources are allowed');
  }
  parsed.hash = '';
  return parsed.toString();
}

function allowedImageHost(hostname) {
  return isAllowedImageHost(hostname);
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(value) {
  return createHmac('sha256', config.imageSigningSecret)
    .update(value)
    .digest('hex');
}

function signature(variant, upstreamUrl) {
  return 'v2.' + hmac('v2\n' + variant + '\n' + upstreamUrl);
}

function legacySignature(variant, upstreamUrl) {
  return 'v1.' + hmac(variant + '\n' + upstreamUrl);
}

export function signedImageUrl(upstreamUrl, variant) {
  if (!upstreamUrl) return '';
  const normalized = normalizedUrl(upstreamUrl);
  const hash = digest(normalized);
  const sig = signature(variant, normalized);
  return config.publicBaseUrl + '/i/' + variant + '/' + hash +
    '.webp?url=' + encodeURIComponent(normalized) +
    '&sig=' + encodeURIComponent(sig);
}

function secureEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

const imageStore = createLocalImageStore(config.imageCacheDir);
const imageInFlight = new Map();
const sourceFailures = createFailureMemo();
const assetIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function respondSourceFailure(response, failure) {
  const headers = { 'cache-control': 'no-store' };
  if (failure.retryAfterSeconds) headers['retry-after'] = String(failure.retryAfterSeconds);
  response.writeHead(failure.responseStatus, headers).end();
}

// Redirects are followed by hand and each hop must pass the same https + IMAGE_ALLOWED_HOSTS check as
// the first URL: fetch's own `follow` goes wherever an allowed host points, plain http inside the
// Docker network included (blind SSRF). None of 120 sampled live sources redirected (2026-12-16).
// A refused hop, or a 4th redirect, is an ImageSourceError with the 3xx status (502, retried in 30 s).
const MAX_SOURCE_REDIRECTS = 3;

async function fetchSource(url) {
  let parsed = new URL(url);
  if (parsed.protocol === 'https:' && isDeadImageHost(parsed.hostname)) throw new ImageSourceError(410);
  if (parsed.protocol !== 'https:' || !allowedImageHost(parsed.hostname)) {
    throw new Error('Image source host is not allowed');
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.requestTimeoutMs);
  try {
    let response;
    for (let redirects = 0; ; redirects += 1) {
      response = await fetch(parsed, {
        headers: { 'user-agent': 'BlueflareImageCache/1.0' },
        redirect: 'manual',
        signal: controller.signal
      });
      if (response.status < 300 || response.status > 399) break;
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');
      let next = null;
      try {
        next = location ? new URL(location, parsed) : null;
      } catch {
        // An unparsable Location is refused below like a foreign host.
      }
      if (!next || redirects >= MAX_SOURCE_REDIRECTS || next.protocol !== 'https:' || !allowedImageHost(next.hostname)) {
        throw new ImageSourceError(response.status);
      }
      parsed = next;
    }
    if (!response.ok) {
      throw new ImageSourceError(response.status);
    }
    const length = Number(response.headers.get('content-length') || 0);
    if (length > 20 * 1024 * 1024) {
      throw new Error('Image source is larger than 20 MiB');
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 20 * 1024 * 1024) {
      throw new Error('Image source is larger than 20 MiB');
    }
    return bytes;
  } finally {
    clearTimeout(timeout);
  }
}

/** Open a cached file; null when it is gone (the hourly sweep may unlink it after `find`). */
async function openCached(filename) {
  if (!filename) return null;
  try {
    return await open(filename, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Answer from an open handle. The sweep unlinking the file now cannot break the open fd; the
 * read stream closes it on end, error or client abort, and an error after headers destroys the response.
 */
async function sendCached(request, response, handle, etag) {
  let size;
  try {
    size = (await handle.stat()).size;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  if (request.headers['if-none-match'] === etag || request.method === 'HEAD') {
    await handle.close().catch(() => {});
    if (request.headers['if-none-match'] === etag) response.writeHead(304, { etag }).end();
    else response.writeHead(200, cachedHeaders(size, etag)).end();
    return;
  }
  // A client gone during the lookups: pipeline() throws (ERR_STREAM_UNABLE_TO_PIPE) before it takes
  // the read stream, and a FileHandle left to GC is a fatal ERR_INVALID_STATE on Node 26
  // (api restart 2026-12-17). Nothing awaits between this check and pipeline().
  if (response.destroyed) {
    await handle.close().catch(() => {});
    return;
  }
  response.writeHead(200, cachedHeaders(size, etag));
  pipeline(handle.createReadStream(), response, () => {});
}

const cachedHeaders = (size, etag) => ({
  'cache-control': 'public, max-age=31536000, immutable',
  'content-length': size,
  'content-type': 'image/webp',
  etag
});

export async function serveSignedImage(request, response, pathname, searchParams) {
  const assetMatch = pathname.match(/^\/i\/([md])\/([0-9a-f-]{36})\.webp$/i);
  if (assetMatch && assetIdPattern.test(assetMatch[2])) {
    const variant = assetMatch[1];
    const assetId = assetMatch[2].toLowerCase();
    const assetResult = await pool.query(
      'SELECT source_url FROM image_assets WHERE id=$1', [assetId]
    );
    if (!assetResult.rowCount) {
      response.writeHead(404).end();
      return true;
    }
    let handle = await openCached(await imageStore.find(variant, assetId));
    let cacheStatus = handle ? 'IMAGE-DISK-HIT' : 'IMAGE-DISK-MISS';
    if (!handle) {
      const key = variant + ':' + assetId;
      const remembered = sourceFailures.get(key);
      if (remembered) {
        respondSourceFailure(response, remembered);
        return true;
      }
      let pending = imageInFlight.get(key);
      if (!pending) {
        pending = (async () => {
          const target = await imageStore.prepareWrite(variant, assetId);
          try {
            const source = await fetchSource(assetResult.rows[0].source_url);
            const variantConfig = variants[variant];
            await sharp(source)
              .rotate()
              .resize(variantConfig.width, variantConfig.height, { fit: 'cover', position: 'attention' })
              .webp({ quality: variantConfig.quality })
              .toFile(target.temporary);
            await rename(target.temporary, target.filename);
            return target.filename;
          } catch (error) {
            await unlink(target.temporary).catch(() => {});
            throw error;
          }
        })();
        imageInFlight.set(key, pending);
        pending.finally(() => imageInFlight.delete(key)).catch(() => {});
      }
      let filename;
      try {
        filename = await pending;
      } catch (error) {
        if (!(error instanceof ImageSourceError)) throw error;
        if (sourceFailures.remember(key, error.status)) {
          console.warn(
            '[api] image source unavailable asset=' + assetId + ' variant=' + variant +
            ' status=' + error.status + ' host=' + new URL(assetResult.rows[0].source_url).hostname
          );
        }
        respondSourceFailure(response, sourceFailures.get(key));
        return true;
      }
      handle = await open(filename, 'r');
      cacheStatus = 'IMAGE-BUILD';
    }
    observeCache(cacheStatus);
    await sendCached(request, response, handle, '"v3-' + variant + '-' + assetId + '"');
    return true;
  }

  const match = pathname.match(/^\/i\/([md])\/([a-f0-9]{64})\.webp$/);
  if (!match) return false;

  const variant = match[1];
  const expectedHash = match[2];
  let upstreamUrl;
  try {
    upstreamUrl = normalizedUrl(searchParams.get('url') || '');
  } catch {
    // Missing, unparsable or non-https `url`: a malformed signed URL, refused like a bad signature.
    response.writeHead(403).end();
    return true;
  }
  const parsed = new URL(upstreamUrl);
  if (!allowedImageHost(parsed.hostname)) {
    response.writeHead(403).end();
    return true;
  }
  const providedSignature = searchParams.get('sig');
  if (
    digest(upstreamUrl) !== expectedHash ||
    (
      !secureEqual(providedSignature, signature(variant, upstreamUrl)) &&
      !secureEqual(providedSignature, legacySignature(variant, upstreamUrl))
    )
  ) {
    response.writeHead(403).end();
    return true;
  }

  let handle = await openCached(await imageStore.find(variant, expectedHash));
  let cacheStatus = handle ? 'IMAGE-DISK-HIT' : 'IMAGE-DISK-MISS';
  if (!handle) {
    const key = variant + ':' + expectedHash;
    let pending = imageInFlight.get(key);
    if (!pending) {
      pending = (async () => {
        const target = await imageStore.prepareWrite(variant, expectedHash);
        try {
          const source = await fetchSource(upstreamUrl);
          const variantConfig = variants[variant];
          await sharp(source)
            .rotate()
            .resize(variantConfig.width, variantConfig.height, {
              fit: 'cover',
              position: 'attention'
            })
            .webp({ quality: variantConfig.quality })
            .toFile(target.temporary);
          await rename(target.temporary, target.filename);
          return target.filename;
        } catch (error) {
          await unlink(target.temporary).catch(() => {});
          throw error;
        }
      })();
      imageInFlight.set(key, pending);
      pending.finally(() => imageInFlight.delete(key)).catch(() => {});
    }
    handle = await open(await pending, 'r');
    cacheStatus = 'IMAGE-BUILD';
  }
  observeCache(cacheStatus);
  await sendCached(request, response, handle, '"v2-' + variant + '-' + expectedHash + '"');
  return true;
}
