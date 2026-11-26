/**
 * VOD source-ownership fixtures (docs/playback-ownership.md): the production
 * handler, an on-disk SQLite database with a second connection, generated
 * H.264/AAC media with two embedded PGS tracks in a recorded library, and a
 * normal Viewer profile (no manager or administrator rights) on two devices.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { rmSync } from 'node:fs'
import { Store, digest, id } from '../../src/server/store.ts'
import { active, attachAccount, createAccount, selectProfile } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import { ensureLibrarySchema } from '../../src/server/library-sources.ts'
import { acquireMediaClaim, type MediaClaimResource } from '../../src/server/media-claims.ts'
import type { PlaybackSession } from '../../src/lib/types.ts'
import { pgsVideo } from './pgs-fixture.ts'

const run = promisify(execFile)
export const gate = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
export const turn = () => new Promise<void>((done) => setImmediate(done))
export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
export async function until(
  test: () => boolean | Promise<boolean>,
  ms = 15000,
  label = 'condition',
) {
  const deadline = Date.now() + ms
  while (!(await test())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`)
    await sleep(5)
  }
}

let shared: Promise<string> | undefined
/** One generated source per test process, copied per fixture (bytes never change). */
function generated() {
  shared ??= (async () => {
    const base = resolve('.data/test-tmp')
    await mkdir(base, { recursive: true })
    const dir = await mkdtemp(join(base, 'vod-ownership-source-'))
    process.once('exit', () => {
      rmSync(dir, { recursive: true, force: true })
    })
    return pgsVideo(join(dir, 'source.mkv'), { seconds: 12, offset: 0 })
  })()
  return shared
}

export async function vodFixture(t: TestContext, options: { concurrency?: number } = {}) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'vod-ownership-'))
  const library = join(root, 'films')
  await mkdir(library)
  const path = join(library, 'source.mkv')
  await run('cp', [await generated(), path])
  const database = join(root, 'state.sqlite'),
    cacheRoot = join(root, 'cache')
  const store = new Store(database, {
    libraries: [{ id: 'films', name: 'Films', path: library, kind: 'movies' }],
    playbackCacheRoot: cacheRoot,
    playbackCacheBytes: 128 * 1048576,
    playbackConcurrency: options.concurrency ?? 2,
  })
  ensureLibrarySchema(store)
  // The first account is the server administrator; the household under test is not.
  await createAccount(store, 'administrator', 'administrator-fixture', 'Administrator')
  const account = await createAccount(store, 'household', 'household-fixture', 'Household')
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,is_manager) VALUES ('viewer',?,'Viewer','blue',16,0,0),('other',?,'Other','sage',16,0,0)",
    account,
    account,
  )
  const devices = ['a', 'b'].map(() => {
    const raw = id() + id(),
      token = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', token, Date.now() + 86400000)
    attachAccount(store, token, account)
    return { raw, token }
  })
  for (const d of devices) await selectProfile(store, d.token, 'viewer')
  store.run("INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Source','movie',12)")
  store.run(
    "INSERT INTO files (id,title_id,path,mime,present,source,library_id) VALUES ('film-file','film',?,'video/x-matroska',1,'library','films')",
    path,
  )
  const peer = new Store(database, store.options)
  t.after(async () => {
    peer.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const info = await stat(path, { bigint: true })
  const resource: MediaClaimResource = {
    kind: 'file',
    id: 'film-file',
    libraryId: 'films',
    device: String(info.dev),
    inode: String(info.ino),
  }
  const request = (
    path: string,
    init: {
      method?: string
      body?: unknown
      device?: 0 | 1
      profile?: string | null
      signal?: AbortSignal
      headers?: Record<string, string>
    } = {},
  ) => {
    const method = init.method ?? 'GET'
    return handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        signal: init.signal,
        headers: {
          Cookie: `lantern_device=${devices[init.device ?? 0].raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          ...(init.profile === null ? {} : { 'X-Lantern-Profile': init.profile ?? 'viewer' }),
          ...(['GET', 'HEAD'].includes(method) ? {} : { 'Content-Type': 'application/json' }),
          ...init.headers,
        },
        ...(['GET', 'HEAD'].includes(method)
          ? {}
          : { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body ?? {}) }),
      }),
    )
  }
  const json = async <T>(response: Response | Promise<Response>, status = 200) => {
    const r = await response
    const text = await r.text()
    assert.equal(r.status, status, text)
    return JSON.parse(text) as T
  }
  const start = (body: Record<string, unknown> = {}, device: 0 | 1 = 0) =>
    json<PlaybackSession>(
      request('playback', { method: 'POST', body: { fileId: 'film-file', ...body }, device }),
    )
  // Each call carries the session's own captured profile.
  const profileOf = (device: 0 | 1) => String(active(store, devices[device].token).id)
  const own = (session: PlaybackSession, device: 0 | 1 = 0, profile = profileOf(device)) =>
    json<PlaybackSession>(
      request(`playback/${session.id}/ownership`, { method: 'POST', body: {}, device, profile }),
    )
  const heartbeat = (session: PlaybackSession, device: 0 | 1 = 0, profile = profileOf(device)) =>
    request(`playback/${session.id}/heartbeat`, { method: 'POST', body: {}, device, profile })
  const stop = (session: PlaybackSession, device: 0 | 1 = 0, profile = profileOf(device)) =>
    request(`playback/${session.id}/stop`, { method: 'POST', body: {}, device, profile })
  /** Session-relative URL as the client received it (`/api/` prefix removed). */
  const media = (url: string) => url.replace(/^\/api\//, '')
  const claims = (kind?: string) =>
    Number(
      peer.one(
        kind
          ? 'SELECT COUNT(*) n FROM media_claims WHERE kind=?'
          : 'SELECT COUNT(*) n FROM media_claims',
        ...(kind ? [kind] : []),
      )!.n,
    )
  /** Whether exclusive maintenance on this source is refused right now (peer view). */
  const fenced = (scope: MediaClaimResource = resource) => {
    try {
      acquireMediaClaim(peer, 'lifecycle', [scope]).release()
      return false
    } catch {
      return true
    }
  }
  const cacheFiles = async () => (await readdir(cacheRoot)).filter((n) => !n.startsWith('.'))
  return {
    root,
    store,
    peer,
    path,
    database,
    cacheRoot,
    devices,
    resource,
    request,
    json,
    start,
    own,
    heartbeat,
    stop,
    media,
    claims,
    fenced,
    cacheFiles,
  }
}
export type VodFixture = Awaited<ReturnType<typeof vodFixture>>

/** Reads a body completely, as bytes. */
export const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer())

/** Decodes a TS/MP4 body with FFprobe (first program) and returns its decoded video frames. */
export async function decodedFrames(body: Buffer, format: 'mpegts' | 'mp4' | 'matroska') {
  return new Promise<number>((resolveFrames, reject) => {
    const child = execFile(
      'ffprobe',
      [
        '-v',
        'error',
        '-f',
        format,
        '-count_frames',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=nb_read_frames',
        '-of',
        'csv=p=0',
        'pipe:0',
      ],
      { encoding: 'utf8', maxBuffer: 1 << 20 },
      (error, stdout) =>
        error ? reject(error) : resolveFrames(Number(stdout.trim().split(/\s+/)[0])),
    )
    child.stdin!.on('error', () => {})
    child.stdin!.end(body)
  })
}
