import { createHash, randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const CDN = 'dl.delivery.mp.microsoft.com';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_BYTES = 1_200 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const IDLE_TIMEOUT_MS = 60_000;

function checkedUrl(value, base) {
  let url;
  try {
    url = new URL(value, base);
  } catch {
    throw new Error('Invalid Microsoft CDN URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password ||
      !(url.hostname === CDN || url.hostname.endsWith('.' + CDN))) {
    throw new Error('Download host, port or scheme is outside the Microsoft delivery CDN.');
  }
  return url;
}

async function fetchPackage(initialUrl, fetchImpl, signal) {
  let url = checkedUrl(initialUrl);
  for (let redirects = 0; redirects <= 6; redirects++) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: { 'Accept-Encoding': 'identity' },
      });
    } catch {
      // Transport errors may contain the signed URL. Keep only the known public host.
      throw new Error('Connection to ' + url.hostname + ' failed or timed out.');
    }
    if (response.status === 200 && response.body) return response;
    await response.body?.cancel().catch(() => {});
    if (!REDIRECTS.has(response.status)) {
      throw new Error('Package download from ' + url.hostname + ' returned HTTP ' + response.status + '.');
    }
    const location = response.headers.get('location');
    if (!location) throw new Error('Microsoft CDN redirect has no Location header.');
    url = checkedUrl(location, url);
  }
  throw new Error('Too many Microsoft CDN redirects.');
}

/** Stage in the destination directory; the previous file survives network and digest failures. */
export async function downloadVerified(url, pkg, destFile, { fetchImpl = globalThis.fetch } = {}) {
  if (!Number.isSafeInteger(pkg?.size) || pkg.size <= 0 || pkg.size > MAX_BYTES ||
      !/^[a-f0-9]{64}$/.test(pkg.sha256)) {
    throw new Error('The official package must have a valid size and SHA-256.');
  }
  const target = resolve(destFile);
  const stage = target + '.' + randomUUID() + '.part';
  const idle = new AbortController();
  const signal = AbortSignal.any([idle.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  const idleTimer = setTimeout(() => idle.abort(), IDLE_TIMEOUT_MS).unref();
  const hash = createHash('sha256');
  let size = 0;
  let writing = false;
  let tooLarge = false;
  try {
    const response = await fetchPackage(url, fetchImpl, signal);
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) !== pkg.size)) {
      await response.body.cancel().catch(() => {});
      throw new Error('CDN Content-Length differs from the official package size.');
    }
    idleTimer.refresh();
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        size += chunk.length;
        if (size > pkg.size) {
          tooLarge = true;
          callback(new Error('Package exceeds official size.'));
          return;
        }
        idleTimer.refresh();
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    const file = await open(stage, 'wx', 0o600);
    writing = true;
    try {
      await pipeline(Readable.fromWeb(response.body), meter, file.createWriteStream(), { signal });
    } catch (err) {
      // Don't relay arbitrary third-party error strings, URLs or query parameters.
      if (tooLarge) throw new Error('Downloaded package exceeds the official size.');
      const code = typeof err?.code === 'string' && /^[A-Z_0-9]{1,45}$/.test(err.code) ? ' (' + err.code + ')' : '';
      throw new Error('Package transfer or staging write failed' + code + '.');
    } finally {
      await file.close();
    }
    if (size !== pkg.size) throw new Error('Downloaded package size differs from the official catalog.');
    const sha256 = hash.digest('hex');
    if (sha256 !== pkg.sha256) throw new Error('Downloaded package SHA-256 differs from the official catalog.');
    await rename(stage, target);
    writing = false;
    return { size, sha256 };
  } finally {
    clearTimeout(idleTimer);
    idle.abort();
    if (writing) await unlink(stage).catch(err => { if (err.code !== 'ENOENT') throw err; });
  }
}
