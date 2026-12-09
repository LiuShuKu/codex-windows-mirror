import assert from 'node:assert/strict'
import { test } from 'node:test'
import { synchronize } from '../scripts/sync.mjs'
import { alreadyCurrent } from '../scripts/releases.mjs'

const pkg = { version: '26.1201.5006.0', architecture: 'x64', size: 8, sha256: 'a'.repeat(64) }
const opts = { mode: 'publish', repository: 'example/mirror', token: 'fixture' }

test('an unchanged version skips the file transfer and release mutation', async () => {
  const unexpected = () => assert.fail('unexpected download or publication')
  const result = await synchronize(opts, { discover: async () => pkg, latest: async () => pkg,
    locate: unexpected, download: unexpected, publish: unexpected })
  assert.equal(result, 'unchanged')
})

test('new releases compare numeric versions and reject regressions or repacked bytes', () => {
  assert.equal(alreadyCurrent(pkg, { ...pkg, version: '26.1201.999.0' }), false)
  assert.throws(() => alreadyCurrent(pkg, { ...pkg, version: '26.1201.5500.0' }), /newer/)
  assert.throws(() => alreadyCurrent(pkg, { ...pkg, sha256: 'b'.repeat(64) }), /conflicts/)
})

test('failure to download a new release cannot advance latest', async () => {
  await assert.rejects(synchronize(opts, { discover: async () => pkg, latest: async () => null,
    locate: async () => 'fixture', download: async () => { throw Error('synthetic checksum failure') },
    publish: () => assert.fail('unexpected publication') }), /checksum failure/)
})
