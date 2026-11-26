import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest } from '../../src/server/store.ts'
import { active, attachAccount, createAccount, selectProfile } from '../../src/server/domain.ts'
import type { PlaybackSession } from '../../src/lib/types.ts'
import { versionedHandler } from './media-versions.ts'

/**
 * Production handler, real SQLite (`:memory:` by default, or a file) and a
 * bounded playback cache for DVD caption tests. Files are registered as
 * ordinary movie/episode rows; every request goes through `handleRequest`.
 */
export async function dvdHarness(
  t: TestContext,
  options: {
    cacheBytes?: number
    concurrency?: number
    database?: 'memory' | 'file'
    environment?: Record<string, unknown>
  } = {},
) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'dvd-captions-'))
  const media = join(root, 'media')
  await mkdir(media, { recursive: true })
  const store = new Store(options.database === 'file' ? join(root, 'lantern.db') : ':memory:', {
    mediaRoot: media,
    playbackCacheRoot: join(root, 'cache'),
    playbackCacheBytes: options.cacheBytes ?? 256 * 1048576,
    playbackConcurrency: options.concurrency ?? 2,
    ...options.environment,
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'dvd-owner', 'public-dvd-fixture', 'Owner')
  const ownerId = store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', account)!
    .id as string
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('teen',?,'Teen','blue',12)",
    account,
  )
  // Language preferences must never select a bitmap renderer.
  store.run(
    'UPDATE profiles SET preferences=? WHERE id=?',
    JSON.stringify({ subtitleLanguage: 'en', audioLanguage: 'en' }),
    ownerId,
  )
  store.run(
    `INSERT INTO titles (id,name,kind,age_rating,year) VALUES
     ('film','DVD film','movie',12,2026),('show','DVD show','series',12,2026)`,
  )
  store.run("INSERT INTO episodes VALUES ('show-1','show',1,1,'One'),('show-2','show',1,2,'Two')")
  const device = async (profile = ownerId) => {
    const raw = id() + id(),
      token = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', token, Date.now() + 86400000)
    attachAccount(store, token, account)
    await selectProfile(store, token, profile)
    return { raw, token, profile }
  }
  const file = (
    fileId: string,
    path: string,
    titleId = 'film',
    episodeId: string | null = null,
    resolution = '480p',
  ) =>
    store.run(
      'INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution) VALUES (?,?,?,?,?,?,?)',
      fileId,
      titleId,
      episodeId,
      path,
      'video/x-matroska',
      30,
      resolution,
    )
  const first = await device()
  const owner = () => active(store, first.token)
  const handle = versionedHandler(store)
  type Who = { raw: string; profile: string }
  const call = (
    path: string,
    method = 'GET',
    body?: unknown,
    who: Who = first,
    signal?: AbortSignal,
  ) =>
    handle(
      new Request(`http://lantern.local${path.startsWith('/') ? path : `/api/${path}`}`, {
        method,
        signal,
        headers: {
          Cookie: `lantern_device=${who.raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': who.profile,
          'Content-Type': 'application/json',
        },
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
      }),
    )
  /** Starts through the strict version route (default) or the legacy route. */
  const start = async (
    fileId: string,
    body: Record<string, unknown>,
    route: 'versions' | 'legacy' = 'versions',
    who: Who = first,
    titleId = 'film',
    episodeId: string | null = null,
  ) =>
    route === 'legacy'
      ? call('playback', 'POST', { fileId, ...body }, who)
      : call(`media-versions/${titleId}/playback`, 'POST', { episodeId, fileId, ...body }, who)
  const open = async (
    fileId: string,
    body: Record<string, unknown>,
    route: 'versions' | 'legacy' = 'versions',
    who: Who = first,
  ) => {
    const response = await start(fileId, body, route, who)
    assert.equal(response.status, 200, await response.clone().text())
    return (await response.json()) as PlaybackSession
  }
  const status = async (
    fileId: string,
    body: Record<string, unknown>,
    route: 'versions' | 'legacy' = 'versions',
    who: Who = first,
  ) => {
    const response = await start(fileId, body, route, who)
    return {
      status: response.status,
      message: ((await response.json()) as { error?: string }).error ?? '',
    }
  }
  const resource = (session: PlaybackSession, path: string, who: Who = first) =>
    call(`playback/${session.id}/${path}?profile=${who.profile}`, 'GET', undefined, who)
  const segment = async (session: PlaybackSession, level: number, index: number, who = first) => {
    const response = await resource(session, `segment/${level}/${index}.ts`, who)
    assert.equal(response.status, 200, await response.clone().text())
    return {
      body: Buffer.from(await response.arrayBuffer()),
      cache: response.headers.get('X-Lantern-Cache'),
    }
  }
  const cacheFiles = async (suffix: string) =>
    (await readdir(join(root, 'cache'))).filter((n) => n.endsWith(suffix))
  return {
    store,
    root,
    media,
    ownerId,
    first,
    device,
    owner,
    file,
    call,
    start,
    open,
    status,
    resource,
    segment,
    cacheFiles,
  }
}
