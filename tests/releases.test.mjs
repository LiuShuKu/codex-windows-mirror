import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readLatest, publishRelease } from '../scripts/releases.mjs';

const repository = 'mirror-test/windows';
const token = 'test-token-only';
const payload = Buffer.from('MSIX fixture');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const metadata = version => ({ version, architecture: 'x64', size: payload.length, sha256: sha256(payload) });

// Model the REST transitions, including a drafts-only list and an asset CDN.
// All requests remain in-process. No credentials or mocked requests leave the test.
async function fakeGitHub(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mirror-release-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.msix');
  await writeFile(path, payload);
  const state = { releases: [], bytes: new Map(), uploads: [], publications: [], next: 1, path };
  const json = (v, status = 200) => Response.json(v, { status });
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  globalThis.fetch = async (input, opts) => {
    const url = new URL(input);
    const route = url.pathname.replace(/^\/repos\/mirror-test\/windows\//, '');
    assert.equal(opts.headers.Authorization, 'Bearer ' + token);
    if (route === 'releases/latest') {
      if (state.deny) return json({}, 403);
      return state.latest ? json(state.latest) : json({}, 404);
    }
    if (route === 'releases' && opts.method === 'GET') return json(state.releases);
    if (route === 'releases' && opts.method === 'POST') {
      const data = JSON.parse(opts.body);
      if (state.releases.some(r => r.tag_name === data.tag_name)) return json({}, 422);
      const release = { id: state.next++, tag_name: data.tag_name, draft: data.draft, prerelease: data.prerelease, assets: [] };
      state.releases.push(release);
      return json(release, 201);
    }
    if (route.startsWith('releases/tags/')) {
      const release = state.releases.find(r => r.tag_name === route.split('/')[2] && !r.draft);
      return release ? json(release) : json({}, 404);
    }
    if (route.startsWith('releases/assets/')) {
      const id = Number(route.split('/')[2]);
      if (opts.method === 'DELETE') {
        for (const r of state.releases) r.assets = r.assets.filter(a => a.id !== id);
        state.bytes.delete(id);
        return new Response(null, { status: 204 });
      }
      return new Response(state.bytes.get(id));
    }
    const release = state.releases.find(r => r.id === Number(route.split('/')[1]));
    if (route.endsWith('/assets') && opts.method === 'POST') {
      assert.equal(url.hostname, 'uploads.github.com');
      assert.equal(release.draft, true);
      const name = url.searchParams.get('name');
      state.uploads.push(name);
      if (name === state.failName) return json({}, 503);
      const bytes = opts.body instanceof Blob ? Buffer.from(await opts.body.arrayBuffer()) : Buffer.from(opts.body);
      const asset = { id: state.next++, name, size: bytes.length,
        digest: 'sha256:' + (state.corruptName === name ? '0'.repeat(64) : sha256(bytes)), state: 'uploaded' };
      release.assets.push(asset);
      state.bytes.set(asset.id, bytes);
      return json(asset, 201);
    }
    if (opts.method === 'GET' && release) return json(release);
    if (opts.method === 'PATCH' && release) {
      const update = JSON.parse(opts.body);
      assert.equal(update.make_latest, 'true');
      assert.equal(release.draft, true);
      release.draft = update.draft;
      release.prerelease = update.prerelease;
      state.latest = release;
      state.publications.push(release.tag_name);
      return json(release);
    }
    throw new Error('Unexpected fake GitHub route');
  };
  return state;
}

test('publishes verified package and manifest once and reads the immutable tag back', async t => {
  const github = await fakeGitHub(t);
  const pkg = metadata('26.1000.20.0');
  assert.equal(await readLatest(repository, token), null);
  const saved = await publishRelease(repository, token, pkg, github.path);
  assert.equal(saved.filename, 'Codex-Windows-x64.msix');
  assert.equal(saved.tag, 'codex-windows-x64-v26.1000.20.0');
  assert.deepEqual(await readLatest(repository, token), saved);
  await publishRelease(repository, token, pkg, github.path);
  assert.deepEqual(github.uploads, ['Codex-Windows-x64.msix', 'manifest.json']);
  assert.deepEqual(github.publications, [saved.tag]);
});

test('interrupted draft upload preserves the previous release and resumes without reuploading MSIX', async t => {
  const github = await fakeGitHub(t);
  const old = await publishRelease(repository, token, metadata('26.10.20.0'), github.path);
  const next = metadata('26.11.1.0');
  github.failName = 'manifest.json';
  await assert.rejects(publishRelease(repository, token, next, github.path), /HTTP 503/);
  assert.deepEqual(await readLatest(repository, token), old);
  github.failName = null;
  const saved = await publishRelease(repository, token, next, github.path);
  assert.equal(saved.version, next.version);
  assert.equal(github.uploads.filter(n => n === 'Codex-Windows-x64.msix').length, 2);
  assert.equal(github.releases.length, 2);
});

test('failed hash verification never promotes a damaged draft and a corrected upload can retry', async t => {
  const github = await fakeGitHub(t);
  const old = await publishRelease(repository, token, metadata('26.11.1.0'), github.path);
  github.corruptName = 'Codex-Windows-x64.msix';
  await assert.rejects(publishRelease(repository, token, metadata('26.11.2.0'), github.path), /digest or size check/);
  assert.deepEqual(await readLatest(repository, token), old);
  github.corruptName = null;
  await publishRelease(repository, token, metadata('26.11.2.0'), github.path);
  assert.equal(github.publications.length, 2);
});

test('refuses a version rollback or modified bytes under a published version', async t => {
  const github = await fakeGitHub(t);
  const pkg = metadata('26.11.21.0');
  await publishRelease(repository, token, pkg, github.path);
  await assert.rejects(publishRelease(repository, token, metadata('26.11.2.0'), github.path), /newer published/);
  await assert.rejects(publishRelease(repository, token, { ...pkg, sha256: '0'.repeat(64) }, github.path), /conflicts/);
  assert.equal(github.releases.length, 1);
});

test('treats denial as an API failure and flags corruption in release-manifest readback', async t => {
  const github = await fakeGitHub(t);
  github.deny = true;
  await assert.rejects(readLatest(repository, token), /HTTP 403/);
  assert.equal(github.releases.length, 0);
  github.deny = false;
  await publishRelease(repository, token, metadata('26.11.21.0'), github.path);
  const id = github.latest.assets.find(a => a.name === 'manifest.json').id;
  github.bytes.set(id, Buffer.from('{}'));
  await assert.rejects(readLatest(repository, token), /digest or size mismatch/);
});
