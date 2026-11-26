import type { TestContext } from 'node:test'
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { Store, id, digest, type StoreOptions } from '../../src/server/store.ts'
import {
  active,
  attachAccount,
  createAccount,
  profiles,
  selectProfile,
} from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import { scanLibrary } from '../../src/server/library.ts'
import { versionVideo } from './media-versions.ts'

/** Tables a binding correction must never change (beyond `files` binding columns). */
export const PROTECTED = [
  'titles',
  'episodes',
  'title_seasons',
  'progress',
  'viewing_sessions',
  'interests',
  'request_decisions',
  'request_events',
  'watchlist',
  'favorites',
  'collections',
  'collection_titles',
  'recommendation_feedback',
  'file_episode_sources',
  'download_files',
  'download_jobs',
  'acquisition_audit',
  'subtitles',
  'library_probes',
  'media_version_labels',
  'media_version_events',
  'media_version_progress',
  'issues',
  'notifications',
  'playback_metrics',
  'series_sources',
  'episode_aliases',
]

/** Small digests per table; never whole rows in assertion output. */
export function snapshot(store: Store, tables = PROTECTED) {
  const out: Record<string, string> = {}
  for (const table of tables) {
    if (!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)) continue
    out[table] = digest(JSON.stringify(store.all(`SELECT * FROM ${table} ORDER BY rowid`))).slice(
      0,
      16,
    )
  }
  out.files = digest(
    JSON.stringify(
      store.all(
        'SELECT id,path,mime,duration,resolution,present,source,library_id FROM files ORDER BY rowid',
      ),
    ),
  ).slice(0, 16)
  return out
}
export const bindings = (store: Store) =>
  digest(
    JSON.stringify(store.all('SELECT id,title_id,episode_id FROM files ORDER BY rowid')),
  ).slice(0, 16)
export const corrections = (store: Store) =>
  Number(
    store.one("SELECT COUNT(*) n FROM sqlite_master WHERE name='file_binding_corrections'")!.n
      ? store.one('SELECT COUNT(*) n FROM file_binding_corrections')!.n
      : 0,
  )
export const sha256 = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

export async function bindingFixture(
  t: TestContext,
  options: { persistent?: boolean; extra?: Partial<StoreOptions> } = {},
) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'file-bindings-'))
  const films = join(root, 'films'),
    shows = join(root, 'shows')
  await mkdir(films, { recursive: true })
  await mkdir(shows, { recursive: true })
  const seed = await versionVideo(join(root, 'seed', 'seed.mp4'), { seconds: 3 })
  const paths = {
    alpha: join(films, 'Alpha (2020).mp4'),
    beta: join(films, 'Beta (2021).mp4'),
    gamma1: join(shows, 'Gamma S01E01.mp4'),
    gamma2: join(shows, 'Gamma S01E02.mp4'),
  }
  for (const path of Object.values(paths)) await copyFile(seed, path)
  await rm(join(root, 'seed'), { recursive: true, force: true })
  const database = join(root, 'db', 'lantern.sqlite')
  const storeOptions: StoreOptions = {
    libraries: [
      { id: 'films', name: 'Films', path: films, kind: 'movies' },
      { id: 'shows', name: 'Shows', path: shows, kind: 'series' },
    ],
    playbackCacheRoot: join(root, 'cache'),
    ...options.extra,
  }
  const state = {
    store: new Store(options.persistent ? database : ':memory:', storeOptions),
  }
  t.after(async () => {
    state.store.close()
    await rm(root, { recursive: true, force: true })
  })
  const store = state.store
  const account = await createAccount(store, 'binding-owner', 'public-binding-fixture', 'Owner')
  const other = await createAccount(store, 'binding-guest', 'public-binding-fixture', 'Guest')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  attachAccount(store, device, other)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('deputy',?,'Deputy','sage',1)",
    account,
  )
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES ('limited',?,'Limited','blue',8,1)",
    account,
  )
  const ownerId = store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', account)!
    .id as string
  const guestId = store.one('SELECT id FROM profiles WHERE account_id=?', other)!.id as string
  await selectProfile(store, device, ownerId)
  await scanLibrary(store)
  store.run("UPDATE titles SET age_rating=12 WHERE id LIKE 'library-%'")
  store.run(
    `INSERT INTO titles (id,name,kind,age_rating,year) VALUES
     ('delta','Delta','series',12,2019),('adult','Adult film','movie',18,2018),('family','Family film','movie',6,2017)`,
  )
  store.run(
    "INSERT INTO episodes VALUES ('delta-1','delta',1,1,'Arrival'),('delta-2','delta',1,2,'Departure')",
  )
  store.run("INSERT INTO title_seasons VALUES ('delta',1,'Season 1',3,1)")
  const fileOf = (path: string) =>
    store.one('SELECT * FROM files WHERE path=?', path) as {
      id: string
      title_id: string
      episode_id: string | null
    }
  const files = {
    alpha: fileOf(paths.alpha),
    beta: fileOf(paths.beta),
    gamma1: fileOf(paths.gamma1),
    gamma2: fileOf(paths.gamma2),
  }
  const profile = (profileId: string) => profiles(store, device).find((p) => p.id === profileId)!
  const owner = () => active(store, device)
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const response = await handleRequest(
      state.store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
    const text = await response.text()
    return { status: response.status, text, body: JSON.parse(text || 'null') }
  }
  return {
    state,
    store,
    root,
    films,
    shows,
    paths,
    files,
    database,
    storeOptions,
    raw,
    device,
    account,
    ownerId,
    guestId,
    owner,
    profile,
    call,
  }
}
