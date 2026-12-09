import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';

const PACKAGE_NAME = 'Codex-Windows-x64.msix';
const MANIFEST_NAME = 'manifest.json';
const MAX_MANIFEST_BYTES = 8192;

function makeManifest(pkg) {
  if (!pkg || typeof pkg.version !== 'string' || !/^\d{1,5}(\.\d{1,5}){3}$/.test(pkg.version)
      || pkg.version.split('.').some(n => Number(n) > 65535 || String(Number(n)) !== n)
      || pkg.architecture !== 'x64' || !Number.isSafeInteger(pkg.size) || pkg.size < 1
      || typeof pkg.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pkg.sha256)) {
    throw new Error('Invalid Windows x64 package metadata');
  }
  return {
    version: pkg.version, architecture: pkg.architecture, size: pkg.size, sha256: pkg.sha256,
    filename: PACKAGE_NAME, tag: 'codex-windows-x64-v' + pkg.version,
  };
}

function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

function expectedAssets(manifest) {
  const body = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  return [
    { name: PACKAGE_NAME, size: manifest.size, digest: 'sha256:' + manifest.sha256, type: 'application/octet-stream' },
    { name: MANIFEST_NAME, size: body.length, digest: 'sha256:' + createHash('sha256').update(body).digest('hex'),
      type: 'application/json', body },
  ];
}

function assetMatches(asset, expected) {
  return asset?.name === expected.name && asset.state === 'uploaded' && asset.size === expected.size
    && asset.digest === expected.digest;
}

function openApi(repository, token) {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repository)
      || repository.split('/').some(part => part === '.' || part === '..')) throw new Error('Invalid GitHub repository');
  const base = 'https://api.github.com/repos/' + repository;
  const uploads = 'https://uploads.github.com/repos/' + repository;

  async function request(url, { method = 'GET', json, body, contentType, accept, allowNotFound = false } = {}) {
    const headers = { Accept: accept || 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (contentType) headers['Content-Type'] = contentType;

    let response;
    try {
      response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(body instanceof Blob ? 900_000 : 45_000) });
    } catch {
      throw new Error('GitHub network request failed (' + method + ')');
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (allowNotFound && response.status === 404) return null;
      throw new Error('GitHub ' + method + ' failed (HTTP ' + response.status + ')');
    }
    return response;
  }
  async function data(path, options) {
    const res = await request(base + path, options);
    return res ? res.json() : null;
  }
  return {
    latest: () => data('/releases/latest', { allowNotFound: true }),
    byTag: tag => data('/releases/tags/' + encodeURIComponent(tag), { allowNotFound: true }),
    // GitHub documents the by-tag endpoint for *published* releases. The
    // authenticated releases list also includes unpublished drafts.
    async findDraft(tag) {
      for (let page = 1; ; page++) {
        const rows = await data('/releases?per_page=100&page=' + page);
        const match = rows.find(r => r.tag_name === tag);
        if (match) return match;
        if (rows.length < 100) return null;
      }
    },
    get: id => data('/releases/' + id),
    create: tag => data('/releases', { method: 'POST', json: {
      tag_name: tag, name: 'Codex Windows x64 ' + tag.slice('codex-windows-x64-v'.length),
      draft: true, prerelease: false,
    } }),
    async manifest(id) {
      const response = await request(base + '/releases/assets/' + id, { accept: 'application/octet-stream' });
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > MAX_MANIFEST_BYTES) throw new Error('Release manifest exceeds size limit');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },
    async upload(id, asset, packagePath) {
      const body = asset.body ?? await openAsBlob(packagePath);
      if (body.size !== undefined && body.size !== asset.size) throw new Error('Local package size changed');
      const res = await request(uploads + '/releases/' + id + '/assets?name=' + encodeURIComponent(asset.name),
        { method: 'POST', body, contentType: asset.type });
      return res.json();
    },
    async removeAsset(id) {
      await request(base + '/releases/assets/' + id, { method: 'DELETE' });
    },
    publish: id => data('/releases/' + id, { method: 'PATCH', json: {
      draft: false, prerelease: false, make_latest: 'true',
    } }),
  };
}

async function readManifest(api, release) {
  const file = release.assets.find(a => a.name === MANIFEST_NAME);
  if (!file || file.state !== 'uploaded' || !Number.isInteger(file.size)
      || file.size < 1 || file.size > MAX_MANIFEST_BYTES) throw new Error('Release manifest missing or incomplete');
  const body = await api.manifest(file.id);
  if (file.size !== body.length || file.digest !== 'sha256:' + createHash('sha256').update(body).digest('hex')) {
    throw new Error('Downloaded release manifest digest or size mismatch');
  }
  let saved;
  try { saved = JSON.parse(body.toString('utf8')); } catch { throw new Error('Malformed release manifest'); }
  const manifest = makeManifest(saved);
  if (release.tag_name !== manifest.tag || saved.tag !== manifest.tag || saved.filename !== PACKAGE_NAME
      || release.prerelease || release.draft) throw new Error('Release identity or publication state mismatch');
  if (!assetMatches(release.assets.find(a => a.name === PACKAGE_NAME), expectedAssets(manifest)[0])) {
    throw new Error('Published package digest or size mismatch');
  }
  return manifest;
}

async function getLatest(api) {
  const release = await api.latest();
  return release ? readManifest(api, release) : null;
}

export function readLatest(repository, token) {
  return getLatest(openApi(repository, token));
}

// A version identifies immutable MSIX bytes. A conflicting digest must be investigated.
export function alreadyCurrent(candidate, latest) {
  if (!latest) return false;
  const order = compareVersions(candidate.version, latest.version);
  if (order < 0) throw new Error('Refusing to replace a newer published version');
  if (order > 0) return false;
  if (candidate.sha256 !== latest.sha256 || candidate.size !== latest.size || candidate.architecture !== latest.architecture) {
    throw new Error('Immutable release conflicts with upstream digest or size');
  }
  return true;
}

export async function publishRelease(repository, token, pkg, packagePath) {
  if (!token) throw new Error('GitHub write token required');
  const api = openApi(repository, token);
  const manifest = makeManifest(pkg);
  if (alreadyCurrent(manifest, await getLatest(api))) return manifest;
  const tag = manifest.tag;
  const existing = (await api.byTag(tag)) ?? (await api.findDraft(tag));
  if (existing && !existing.draft) throw new Error('Tag is already published and is not latest');
  const draft = existing ?? await api.create(tag);
  if (draft.tag_name !== tag || !draft.draft || draft.prerelease) throw new Error('Unexpected draft identity');
  const expected = expectedAssets(manifest);
  if (draft.assets.some(a => !expected.some(file => file.name === a.name))) throw new Error('Unexpected attachment on draft');
  for (const file of expected) {
    const saved = draft.assets.find(a => a.name === file.name);
    if (assetMatches(saved, file)) continue;
    // Interrupted uploads sometimes leave an empty "starter" asset on the draft.
    // A completed conflicting asset is evidence of conflicting input, so retain it.
    if (saved) {
      if (saved.state !== 'starter' || saved.size !== 0) throw new Error('Conflicting draft asset: ' + file.name);
      await api.removeAsset(saved.id);
    }
    const uploaded = await api.upload(draft.id, file, packagePath);
    if (!assetMatches(uploaded, file)) {
      // Keep the unpublished draft retryable after a bad upload. Only remove
      // the asset from this very request; a prior conflicting upload is retained.
      const now = await api.get(draft.id);
      if (now.draft && now.tag_name === tag && now.assets.some(asset => asset.id === uploaded.id && asset.name === file.name)) {
        await api.removeAsset(uploaded.id);
      }
      throw new Error('Uploaded asset failed digest or size check: ' + file.name);
    }
  }
  const checked = await api.get(draft.id);
  if (checked.tag_name !== tag || !checked.draft || checked.prerelease || checked.assets.length !== expected.length
      || !expected.every(file => assetMatches(checked.assets.find(a => a.name === file.name), file))) {
    throw new Error('Draft changed or assets failed final verification');
  }
  if (alreadyCurrent(manifest, await getLatest(api))) return manifest;
  const published = await api.publish(draft.id);
  if (published.draft || published.prerelease || published.tag_name !== tag) throw new Error('Release publication not confirmed');
  const latest = await getLatest(api);
  if (!latest || latest.tag !== tag || latest.sha256 !== manifest.sha256 || latest.size !== manifest.size) {
    throw new Error('Latest release readback failed');
  }
  return latest;
}
