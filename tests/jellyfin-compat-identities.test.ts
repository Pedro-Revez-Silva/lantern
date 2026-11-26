import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, HttpError } from '../src/server/store.ts'
import {
  bindExternalIdentity,
  ensureExternalIdentitiesSchema,
  externalIdentitiesById,
  externalIdentitiesForNative,
  lookupExternalIdentity,
  seasonNativeId,
  type ExternalEntityBinding,
} from '../src/server/external-identities.ts'

async function fixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'jellyfin-compat-identities-'))
  await mkdir(join(root, 'movies'))
  const path = join(root, 'lantern.db')
  let store = new Store(path, {
    libraries: [{ id: 'movies', name: 'Movies', path: join(root, 'movies') }],
  })
  t.after(() => {
    store.close()
    return rm(root, { recursive: true, force: true })
  })
  store.run("INSERT INTO accounts (id,username,name,password) VALUES ('a1','alice','Alice','x')")
  store.run("INSERT INTO profiles (id,account_id,name,avatar) VALUES ('p1','a1','Alice','amber')")
  store.run(
    "INSERT INTO titles (id,name,kind) VALUES ('m1','Movie','movie'),('s1','Show','series')",
  )
  store.run("INSERT INTO episodes VALUES ('e1','s1',1,1,'Pilot')")
  store.run(
    "INSERT INTO files (id,title_id,path,mime) VALUES ('f1','m1','/media/m1.mkv','video/x-matroska')",
  )
  return {
    get store() {
      return store
    },
    reopen() {
      store.close()
      store = new Store(path, {
        libraries: [{ id: 'movies', name: 'Movies', path: join(root, 'movies') }],
      })
      return store
    },
  }
}

const base = { source: 'jellyfin', serverId: 'aaaabbbbccccddddeeeeffff00001111' } as const

function status(fn: () => unknown) {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error))
    return error.status
  }
  return 0
}

test('binds each kind once, returns the exact binding and survives reopening', async (t) => {
  const f = await fixture(t)
  const bindings: ExternalEntityBinding[] = [
    { ...base, kind: 'user', externalId: 'u-legacy', nativeId: 'p1' },
    { ...base, kind: 'library', externalId: 'lib-legacy', nativeId: 'movies' },
    { ...base, kind: 'movie', externalId: 'movie-legacy', nativeId: 'm1' },
    { ...base, kind: 'series', externalId: 'series-legacy', nativeId: 's1' },
    { ...base, kind: 'season', externalId: 'season-legacy', nativeId: seasonNativeId('s1', 1) },
    { ...base, kind: 'episode', externalId: 'episode-legacy', nativeId: 'e1' },
    { ...base, kind: 'media-source', externalId: 'source-legacy', nativeId: 'f1' },
  ]
  for (const binding of bindings) {
    assert.deepEqual(bindExternalIdentity(f.store, binding), binding)
    assert.deepEqual(bindExternalIdentity(f.store, binding), binding)
  }
  const store = f.reopen()
  for (const binding of bindings) {
    assert.deepEqual(lookupExternalIdentity(store, binding), binding)
    assert.deepEqual(externalIdentitiesForNative(store, binding), [binding])
  }
  assert.deepEqual(externalIdentitiesById(store, { ...base, externalId: 'movie-legacy' }), [
    bindings[2],
  ])
  assert.equal(store.one('SELECT COUNT(*) n FROM external_identities')!.n, bindings.length)
})

test('refuses to rebind, keeps namespaces separate and validates native records', async (t) => {
  const { store } = await fixture(t)
  store.run("INSERT INTO titles (id,name,kind) VALUES ('m2','Other','movie')")
  const movie = { ...base, kind: 'movie', externalId: 'legacy-1', nativeId: 'm1' } as const
  bindExternalIdentity(store, movie)
  assert.equal(
    status(() => bindExternalIdentity(store, { ...movie, nativeId: 'm2' })),
    409,
  )
  assert.equal(lookupExternalIdentity(store, movie)?.nativeId, 'm1')
  const otherServer = { ...movie, serverId: 'otherserver', nativeId: 'm2' }
  assert.deepEqual(bindExternalIdentity(store, otherServer), otherServer)
  const seerr = { ...movie, source: 'seerr', nativeId: 'm2' } as const
  assert.deepEqual(bindExternalIdentity(store, seerr), seerr)
  const duplicate = { ...movie, externalId: 'legacy-duplicate' }
  bindExternalIdentity(store, duplicate)
  assert.deepEqual(
    externalIdentitiesForNative(store, movie).map((b) => b.externalId),
    ['legacy-1', 'legacy-duplicate'],
  )
  const user = { ...base, kind: 'user', externalId: 'user-1', nativeId: 'p1' } as const
  bindExternalIdentity(store, user)
  assert.equal(
    status(() => bindExternalIdentity(store, { ...user, externalId: 'user-2' })),
    409,
  )
  assert.deepEqual(externalIdentitiesForNative(store, user), [user])
  assert.equal(lookupExternalIdentity(store, { ...movie, kind: 'series' }), null)
  assert.equal(
    status(() => bindExternalIdentity(store, { ...movie, externalId: 'x', kind: 'series' })),
    404,
  )
  assert.equal(
    status(() =>
      bindExternalIdentity(store, { ...base, kind: 'user', externalId: 'u', nativeId: 'a1' }),
    ),
    404,
  )
  assert.equal(
    status(() =>
      bindExternalIdentity(store, { ...base, kind: 'season', externalId: 's', nativeId: 's1:2' }),
    ),
    404,
  )
  assert.equal(
    status(() =>
      bindExternalIdentity(store, { ...base, kind: 'library', externalId: 'l', nativeId: 'tv' }),
    ),
    404,
  )
  assert.equal(
    status(() =>
      bindExternalIdentity(store, {
        ...base,
        kind: 'media-source',
        externalId: 'f',
        nativeId: 'm1',
      }),
    ),
    404,
  )
  assert.equal(
    status(() => bindExternalIdentity(store, { ...movie, source: 'plex' as never })),
    400,
  )
  assert.equal(
    status(() => bindExternalIdentity(store, { ...movie, kind: 'person' as never })),
    400,
  )
  assert.equal(
    status(() => bindExternalIdentity(store, { ...movie, externalId: '' })),
    400,
  )
  assert.equal(
    status(() => bindExternalIdentity(store, { ...movie, serverId: 'with space' })),
    400,
  )
  assert.equal(
    status(() => bindExternalIdentity(store, { ...movie, externalId: 'x'.repeat(201) })),
    400,
  )
})

test('schema creation is idempotent and leaves existing bindings and native ids untouched', async (t) => {
  const { store } = await fixture(t)
  const binding = { ...base, kind: 'media-source', externalId: 'src', nativeId: 'f1' } as const
  bindExternalIdentity(store, binding)
  const before = store.all('SELECT id,path FROM files')
  ensureExternalIdentitiesSchema(store)
  assert.deepEqual(store.all('SELECT id,path FROM files'), before)
  assert.deepEqual(lookupExternalIdentity(store, binding), binding)
})
