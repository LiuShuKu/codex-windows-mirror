import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { downloadVerified } from '../scripts/download.mjs';

const good = Buffer.from('official fixture bytes');
const stale = Buffer.from('existing cached installer');
const pkg = { size: good.length, sha256: createHash('sha256').update(good).digest('hex') };
const url = 'http://tlu.dl.delivery.mp.microsoft.com/filestreamingservice/files/test?sign=private-fixture';

async function createFixture(t) {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, 'codex-download-test-'));
  t.after(async () => {
    const path = await realpath(dir);
    assert.equal(dirname(path), parent);
    assert.ok(basename(path).startsWith('codex-download-test-'));
    await rm(path, { recursive: true, force: true });
  });
  const path = join(dir, 'test.msix');
  await writeFile(path, stale);
  return { path, dir };
}

test('verifies package bytes through a CDN redirect, then atomically replaces the local file', async t => {
  const { path, dir } = await createFixture(t);
  const visited = [];
  const result = await downloadVerified(url, pkg, path, { fetchImpl: async (address, options) => {
    assert.equal(options.redirect, 'manual');
    visited.push(address.hostname);
    if (visited.length === 1)
      return new Response(null, { status: 302, headers: { location: 'https://dl.delivery.mp.microsoft.com/byte-stream' } });
    return new Response(good, { headers: { 'Content-Length': String(good.length) } });
  } });
  assert.deepEqual(visited, ['tlu.dl.delivery.mp.microsoft.com', 'dl.delivery.mp.microsoft.com']);
  assert.deepEqual(result, pkg);
  assert.deepEqual(await readFile(path), good);
  assert.deepEqual(await readdir(dir), ['test.msix']);
});

const failures = [
  ['wrong SHA-256', () => new Response(Buffer.alloc(pkg.size)), /SHA-256/],
  ['truncated package', () => new Response(good.subarray(0, -1)), /size/],
  ['oversized chunk without declared length', () => new Response(Buffer.alloc(pkg.size + 1)), /exceeds/],
  ['bad length header', () => new Response(good, { headers: { 'content-length': '1' } }), /Content-Length/],
  ['network failure before headers', () => { throw new Error(url); }, /Connection/],
  ['stream error after data', () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(good.subarray(0, 2)); },
    pull(controller) { controller.error(new Error(url)); },
  })), /transfer/],
  ['request denied', () => new Response('denied', { status: 403 }), /HTTP 403/],
  ['redirect outside the CDN', () => new Response(null, { status: 307, headers: { location: 'https://attacker.example/file?sign=private-fixture' } }), /outside/],
];

for (const [name, fetchImpl, expected] of failures) {
  test(name + ' preserves the previous package and removes staged bytes', async t => {
    const { path, dir } = await createFixture(t);
    await assert.rejects(downloadVerified(url, pkg, path, { fetchImpl }), err => {
      assert.match(err.message, expected);
      assert.doesNotMatch(err.message, /private-fixture/);
      return true;
    });
    assert.deepEqual(await readFile(path), stale);
    assert.deepEqual(await readdir(dir), ['test.msix']);
  });
}

test('refuses an untrusted initial URL before any request', async t => {
  const { path } = await createFixture(t);
  for (const initial of ['https://dl.delivery.mp.microsoft.com.attacker.example/file',
    'https://user@dl.delivery.mp.microsoft.com/path', 'https://dl.delivery.mp.microsoft.com:8080/path']) {
    let called = false;
    await assert.rejects(downloadVerified(initial, pkg, path, { fetchImpl: () => { called = true; } }), /outside/);
    assert.equal(called, false);
  }
});
