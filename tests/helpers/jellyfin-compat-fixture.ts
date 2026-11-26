import type { TestContext } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, hashPassword, id } from '../../src/server/store.ts'
import { createAccount } from '../../src/server/domain.ts'
import { ensureLibrarySchema } from '../../src/server/library-sources.ts'
import { handleJellyfinRequest } from '../../src/server/jellyfin-compat/router.ts'
import type { JellyfinCompatOptions } from '../../src/server/jellyfin-compat/config.ts'

export const SERVER_ID = '0123456789abcdef0123456789abcdef'
export const passwords = { alice: 'alice-fixture-password', bob: 'bob-fixture-password' }

export type Fixture = Awaited<ReturnType<typeof compatFixture>>
export type FixtureRequest = {
  token?: string
  body?: unknown
  headers?: Record<string, string>
  deviceId?: string
}
export type FixtureJson = { status: number; body: any; text: string; headers: Headers }
export type FixtureLogin = {
  AccessToken: string
  User: { Id: string; Name: string; Policy: Record<string, unknown> }
  ServerId: string
}

export async function compatFixture(
  t: TestContext,
  options: { compat?: JellyfinCompatOptions | null; storeOptions?: Record<string, unknown> } = {},
) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'jellyfin-compat-'))
  const movies = join(root, 'movies')
  const shows = join(root, 'shows')
  await mkdir(movies)
  await mkdir(shows)
  const dbPath = join(root, 'lantern.db')
  const storeOptions = {
    libraries: [
      { id: 'movies', name: 'Movies', path: movies, kind: 'movies' as const },
      { id: 'shows', name: 'Shows', path: shows, kind: 'series' as const },
    ],
    jellyfinCompat:
      options.compat === null
        ? undefined
        : (options.compat ?? { enabled: true, serverId: SERVER_ID }),
    playbackCacheRoot: join(root, 'cache'),
    ...options.storeOptions,
  }
  let store = new Store(dbPath, storeOptions)
  ensureLibrarySchema(store)
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const alice = await createAccount(store, 'alice', passwords.alice, 'Alice')
  const bob = await createAccount(store, 'bob', passwords.bob, 'Bob')
  store.run('UPDATE accounts SET is_admin=1 WHERE id=?', alice)
  const aliceOwner = store.one('SELECT id FROM profiles WHERE account_id=?', alice)!.id as string
  const bobOwner = store.one('SELECT id FROM profiles WHERE account_id=?', bob)!.id as string
  const kids = id()
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES (?,?,'Kids','blue',8)",
    kids,
    alice,
  )
  const locked = id()
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,pin) VALUES (?,?,'Locked','rose',?)",
    locked,
    alice,
    await hashPassword('2468'),
  )
  const fixture = {
    root,
    movies,
    shows,
    alice,
    bob,
    aliceOwner,
    bobOwner,
    kids,
    locked,
    get store() {
      return store
    },
    reopen() {
      store.close()
      store = new Store(dbPath, storeOptions)
      return store
    },
    async request(
      method: string,
      path: string,
      init: FixtureRequest = {},
    ): Promise<Response> {
      const headers = new Headers(init.headers)
      if (!headers.has('Authorization'))
        headers.set(
          'Authorization',
          `MediaBrowser Client="Fixture", Device="Test", DeviceId="${init.deviceId ?? 'device-1'}", Version="1.0"${init.token ? `, Token="${init.token}"` : ''}`,
        )
      if (init.body !== undefined) headers.set('Content-Type', 'application/json')
      return handleJellyfinRequest(
        store,
        new Request(`http://lantern.test/jellyfin${path}`, {
          method,
          headers,
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        }),
        '/jellyfin',
      )
    },
    async json(method: string, path: string, init: FixtureRequest = {}): Promise<FixtureJson> {
      const response = await fixture.request(method, path, init)
      const text = await response.text()
      return {
        status: response.status,
        body: text ? JSON.parse(text) : null,
        text,
        headers: response.headers,
      }
    },
    async login(username: string, password: string, deviceId = 'device-1'): Promise<FixtureLogin> {
      const result = await fixture.json('POST', '/Users/AuthenticateByName', {
        body: { Username: username, Pw: password },
        deviceId,
      })
      if (result.status !== 200)
        throw new Error(`login ${username} failed ${result.status} ${result.text}`)
      return result.body as {
        AccessToken: string
        User: { Id: string; Name: string; Policy: Record<string, unknown> }
        ServerId: string
      }
    },
    addTitle(input: {
      id?: string
      name: string
      kind: 'movie' | 'series'
      year?: number
      age?: number | null
      tmdb?: number
      externalIds?: Record<string, string>
    }) {
      const titleId = input.id ?? id()
      store.run(
        'INSERT INTO titles (id,name,kind,year,age_rating,genres,external_ids) VALUES (?,?,?,?,?,?,?)',
        titleId,
        input.name,
        input.kind,
        input.year ?? 2020,
        input.age === undefined ? 0 : input.age,
        JSON.stringify(['Drama']),
        JSON.stringify(input.externalIds ?? {}),
      )
      if (input.tmdb)
        store.run(
          "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,'{}')",
          titleId,
          input.tmdb,
          input.kind,
        )
      return titleId
    },
    async addFile(input: {
      titleId: string
      episodeId?: string | null
      library: 'movies' | 'shows'
      name: string
      bytes?: Uint8Array
      path?: string
      mime?: string
      duration?: number
      resolution?: string
    }) {
      const path = input.path ?? join(input.library === 'movies' ? movies : shows, input.name)
      if (!input.path) await writeFile(path, input.bytes ?? new Uint8Array([0, 0, 0, 0]))
      const fileId = id()
      store.run(
        "INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id) VALUES (?,?,?,?,?,?,?,1,'library',?)",
        fileId,
        input.titleId,
        input.episodeId ?? null,
        path,
        input.mime ?? 'video/mp4',
        input.duration ?? 60,
        input.resolution ?? '1080p',
        input.library,
      )
      return { fileId, path }
    },
    addEpisode(titleId: string, season: number, number: number, name = `Episode ${number}`) {
      const episodeId = id()
      store.run('INSERT INTO episodes VALUES (?,?,?,?,?)', episodeId, titleId, season, number, name)
      return episodeId
    },
  }
  return fixture
}
