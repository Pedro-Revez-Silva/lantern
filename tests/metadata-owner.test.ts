import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  metadataOwnedByGo,
  nativeMetadataPath,
  ownNodeMetadata,
} from '../src/server/metadata-owner.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { provider } from '../src/server/metadata.ts'
import { digest, id, Store } from '../src/server/store.ts'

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

test('cutover blocks metadata writes and rechecks a remaining catalogue writer', async () => {
  const store = new Store(':memory:', { nativeMetadata: true, demo: false })
  try {
    const token = id() + id()
    const device = digest(token)
    store.run(
      "INSERT INTO accounts(id,username,name,password,is_admin) VALUES('home','owner','Home','',1)",
    )
    store.run(
      "INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES('owner','home','Owner','amber',1),('member','home','Member','amber',0)",
    )
    store.run('INSERT INTO devices(token,expires_at) VALUES(?,?)', device, Date.now() + 100000)
    attachAccount(store, device, 'home')
    await selectProfile(store, device, 'owner')
    store.run("INSERT INTO titles(id,name,age_rating) VALUES('test-film','Test film',4)")
    const headers = {
      Cookie: `lantern_device=${token}`,
      'X-Lantern-Request': '1',
      'Content-Type': 'application/json',
    }
    const denied = await handleRequest(
      store,
      new Request('http://localhost/api/metadata/import', {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'movie', providerId: 123 }),
      }),
    )
    assert.equal(denied.status, 503)
    assert.equal(store.one('SELECT COUNT(*) n FROM title_metadata')!.n, 0)
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await selectProfile(store, device, 'member')
        controller.enqueue(new TextEncoder().encode('{"ageRating":18}'))
        controller.close()
      },
    })
    const init: RequestInit & { duplex: 'half' } = {
      method: 'PATCH',
      headers,
      body,
      duplex: 'half',
    }
    const response = await handleRequest(
      store,
      new Request('http://localhost/api/titles/test-film', init),
    )
    assert.equal(response.status, 409)
    assert.equal(store.one("SELECT age_rating FROM titles WHERE id='test-film'")!.age_rating, 4)
    assert.equal(store.one('SELECT COUNT(*) n FROM title_overrides')!.n, 0)
  } finally {
    store.close()
  }
})

test(
  'both parked owners are also refused for the same database',
  { skip: process.platform !== 'linux' },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lantern-metadata-parked-'))
    const path = join(root, 'library.sqlite')
    const first = new Store(path, { demo: false, nativeMetadata: true })
    const second = new Store(path, { demo: false, nativeMetadata: true })
    try {
      await ownNodeMetadata(first, path)
      await assert.rejects(ownNodeMetadata(second, path), /metadata ownership lock/)
    } finally {
      first.close()
      second.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

test(
  'Node respects a parked pathname reservation made before the database exists',
  { skip: process.platform !== 'linux' },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lantern-metadata-first-start-'))
    const path = join(realpathSync(root), 'library.sqlite')
    const key = createHash('sha256').update(path).digest('base64url')
    const otherProcess = createServer()
    await new Promise<void>((resolve, reject) => {
      otherProcess.once('error', reject)
      otherProcess.listen(`\0lantern-metadata-path-v1-${key}-parked-go-${process.pid}`, resolve)
    })
    const parked = new Store(path, { demo: false, nativeMetadata: true })
    const writer = new Store(path, { demo: false })
    try {
      await assert.rejects(ownNodeMetadata(parked, path), /metadata ownership lock/)
      await ownNodeMetadata(writer, path)
    } finally {
      parked.close()
      writer.close()
      otherProcess.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)
