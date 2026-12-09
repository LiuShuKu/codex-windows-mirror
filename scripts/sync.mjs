import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverPackage, resolveDownloadUrl } from './official.mjs'
import { downloadVerified } from './download.mjs'
import { alreadyCurrent, readLatest, publishRelease } from './releases.mjs'

const filename = 'Codex-Windows-x64.msix'

export async function synchronize({ mode, repository, token }, {
  discover = discoverPackage, latest = readLatest, locate = resolveDownloadUrl,
  download = downloadVerified, publish = publishRelease,
} = {}) {
  if (!['probe', 'verify', 'publish'].includes(mode)) throw new Error('Use probe, verify or publish')
  if (mode === 'publish' && (!repository || !token)) throw new Error('Publishing requires GITHUB_REPOSITORY and GITHUB_TOKEN')
  const pkg = await discover()
  console.log('Official Windows x64 package:', pkg.version, pkg.size, 'bytes, SHA-256', pkg.sha256)
  if (mode === 'probe') return 'probed'
  if (mode === 'publish' && alreadyCurrent(pkg, await latest(repository, token))) {
    console.log('Already published and verified. Skipping package download.')
    return 'unchanged'
  }
  const tempRoot = await realpath(tmpdir())
  const work = await mkdtemp(join(tempRoot, 'codex-windows-mirror-'))
  try {
    const file = join(work, filename)
    await download(await locate(pkg), pkg, file)
    console.log('Downloaded all bytes and matched the official SHA-256.')
    if (mode === 'verify') return 'verified'
    await publish(repository, token, pkg, file)
    console.log('Published', pkg.version, 'to', repository)
    return 'published'
  } finally {
    const target = await realpath(work)
    assert.equal(dirname(target), tempRoot)
    assert.ok(basename(target).startsWith('codex-windows-mirror-'))
    await rm(target, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await synchronize({ mode: process.argv[2] ?? 'probe', repository: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN })
  } catch (error) {
    // Temporary delivery URLs may carry query parameters. Do not log URLs from transport errors.
    console.error(String(error.message ?? error).replace(/https?:\/\/[^\s]+/gi, '[URL omitted]'))
    process.exitCode = 1
  }
}
