import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  metadataOwnedByGo,
  nativeMetadataPath,
  ownNodeMetadata,
} from '../src/server/metadata-owner.ts'
import { provider } from '../src/server/metadata.ts'
import { Store } from '../src/server/store.ts'

test('the explicit metadata group transfers only the metadata routes', () => {
  assert.equal(metadataOwnedByGo(undefined), false)
  assert.equal(metadataOwnedByGo('all,metadata-artwork'), false)
  assert.equal(metadataOwnedByGo('all, metadata'), true)
  assert.equal(nativeMetadataPath('GET', 'discovery'), true)
  assert.equal(nativeMetadataPath('POST', 'metadata/title/seasons/001'), true)
  assert.equal(nativeMetadataPath('GET', 'titles/title/presentation/seasons/3'), true)
  assert.equal(
    nativeMetadataPath('POST', 'metadata-attachment/titles/id/previews/id/confirm'),
    true,
  )
  assert.equal(nativeMetadataPath('HEAD', 'manage/metadata-sources'), true)
  assert.equal(nativeMetadataPath('GET', 'artwork/title/poster/anything'), false)
  assert.equal(nativeMetadataPath('GET', 'titles/title/presentation/seasons/3210'), false)
})

test('a Node store with native metadata has no local provider I/O', async () => {
  const store = new Store(':memory:', { nativeMetadata: true })
  try {
    await assert.rejects(provider(store, 'configuration'), { status: 503 })
  } finally {
    store.close()
  }
})

test(
  'the metadata writer interlock follows the database and is held until close',
  { skip: process.platform !== 'linux' },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lantern-metadata-owner-'))
    const path = join(root, 'library.sqlite')
    const first = new Store(path, { demo: false })
    const second = new Store(path, { demo: false })
    const cutover = new Store(path, { demo: false, nativeMetadata: true })
    try {
      await ownNodeMetadata(first, path)
      await ownNodeMetadata(cutover, path)
      await assert.rejects(ownNodeMetadata(second, path), /metadata ownership lock/)
      first.close()
      await ownNodeMetadata(second, path)
    } finally {
      first.close()
      second.close()
      cutover.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)
