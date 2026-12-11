/**
 * Isolated fixture for reviewed upgrades: a native administrator account, an
 * on-disk SQLite store, generated media and a loopback Prowlarr/qBittorrent
 * model (no network beyond 127.0.0.1, no trackers, no peers). Fixture-only
 * evidence: never a deployed-service acceptance.
 */
import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Store, id, digest, type Row } from '../../src/server/store.ts'
import { active, attachAccount, createAccount, selectProfile } from '../../src/server/domain.ts'
import { updateAcquisitionPolicy } from '../../src/server/acquisition-policy.ts'
import { handleRequest } from '../../src/server/http.ts'
import { ensureAcquisitionUpgradeSchema } from '../../src/server/acquisition-upgrades.ts'
import { buildTorrent, type BuiltTorrent } from './bittorrent-v2.ts'

const run = promisify(execFile)
export const sha256 = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
export const scratchBase = () => process.env.LANTERN_TEST_TMP || resolve('.data/test-tmp')

/** Generated H.264/AAC media with a distinguishable colour and tone. */
export async function upgradeMedia(
  path: string,
  options: {
    size?: string
    color?: string
    frequency?: number
    seconds?: number
    hdr?: boolean
    channels?: 1 | 2 | 6
    language?: string
  } = {},
) {
  await mkdir(dirname(path), { recursive: true })
  const seconds = options.seconds ?? 2
  const layout = options.channels === 6 ? '5.1' : options.channels === 1 ? 'mono' : 'stereo'
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=${options.color ?? 'red'}:s=${options.size ?? '1280x720'}:r=12:d=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${options.frequency ?? 440}:sample_rate=48000:duration=${seconds}`,
    '-filter:a',
    `aformat=channel_layouts=${layout}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-g',
    '12',
    ...(options.hdr
      ? ['-x264-params', 'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc']
      : []),
    '-c:a',
    'aac',
    '-metadata:s:a:0',
    `language=${options.language ?? 'eng'}`,
    '-y',
    path,
  ])
  return path
}
/** Decoded proof: mean RGB of the first frame and the dominant tone of the audio. */
export async function decoded(path: string) {
  const frame = await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-frames:v',
      '1',
      '-vf',
      'scale=1:1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { encoding: 'buffer', maxBuffer: 1 << 20 },
  )
  const pcm = await run(
    'ffmpeg',
    ['-v', 'error', '-i', path, '-t', '1', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'],
    { encoding: 'buffer', maxBuffer: 1 << 22 },
  )
  const samples = new Int16Array(
    pcm.stdout.buffer,
    pcm.stdout.byteOffset,
    Math.floor(pcm.stdout.length / 2),
  )
  let crossings = 0
  for (let i = 1; i < samples.length; i++) if (samples[i - 1] < 0 !== samples[i] < 0) crossings++
  const rgb = [...(frame.stdout as Buffer).subarray(0, 3)]
  return { rgb, tone: Math.round(crossings / 2 / (samples.length / 8000)) }
}

export type QbTorrent = Row & {
  hash: string
  infohash_v1: string
  infohash_v2: string
  save_path: string
  progress: number
  amount_left: number
  state: string
  built: BuiltTorrent
  fileList: Row[]
}
export async function upgradeFixture(t: TestContext, options: { root?: string } = {}) {
  const base = scratchBase()
  await mkdir(base, { recursive: true })
  const root = options.root ?? (await mkdtemp(join(base, 'upgrades-')))
  if (!options.root) t.after(() => rm(root, { recursive: true, force: true }))
  const media = join(root, 'media'),
    downloads = join(root, 'downloads')
  await mkdir(media, { recursive: true })
  await mkdir(downloads, { recursive: true })
  const state = {
    releases: [] as Row[],
    artifacts: new Map<string, Buffer>(),
    torrents: [] as QbTorrent[],
    known: [] as BuiltTorrent[],
    adds: [] as Row[],
    searches: [] as URLSearchParams[],
    calls: [] as string[],
    dropAdd: false,
    /** The reply is lost before the downloader registered anything. */
    dropBeforeRegister: false,
    rejectAdd: false,
    ignoreSavePath: false,
    beforeAdd: null as null | (() => Promise<void> | void),
    beforeSearchReply: null as null | (() => Promise<void> | void),
    beforeIndexerReply: null as null | (() => void),
    indexers: [
      { id: 7, name: 'Synthetic', definitionName: 'Other', enable: true, protocol: 'torrent' },
    ],
  }
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://fixture')
    state.calls.push(u.pathname)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks)
    res.setHeader('Content-Type', 'application/json')
    if (u.pathname.startsWith('/prowlarr/') && req.headers['x-api-key'] !== 'fixture-upgrade-key') {
      res.statusCode = 401
      return res.end('{}')
    }
    if (u.pathname === '/prowlarr/api/v1/indexer') {
      state.beforeIndexerReply?.()
      return res.end(JSON.stringify(state.indexers))
    }
    if (u.pathname === '/prowlarr/api/v1/search') {
      state.searches.push(u.searchParams)
      await state.beforeSearchReply?.()
      const port = (server.address() as { port: number }).port
      return res.end(
        JSON.stringify(
          state.releases.map((r, i) => ({
            guid: `fixture-guid-${i}`,
            indexerId: 7,
            size: 1000000,
            seeders: 5,
            protocol: 'torrent',
            downloadUrl: `http://127.0.0.1:${port}/prowlarr/7/download?release=${i}`,
            ...r,
          })),
        ),
      )
    }
    if (u.pathname === '/prowlarr/7/download') {
      const bytes = state.artifacts.get(u.searchParams.get('release') ?? '')
      if (!bytes) {
        res.statusCode = 404
        return res.end('{}')
      }
      res.setHeader('Content-Type', 'application/x-bittorrent')
      return res.end(bytes)
    }
    if (u.pathname === '/qb/api/v2/auth/login') {
      res.setHeader('Set-Cookie', 'SID=fixture-upgrade-session; HttpOnly; Path=/')
      return res.end('Ok.')
    }
    if (req.headers.cookie !== 'SID=fixture-upgrade-session') {
      res.statusCode = 403
      return res.end()
    }
    const view = (e: QbTorrent) => {
      const { built: _b, fileList: _f, ...rest } = e
      return rest
    }
    if (u.pathname === '/qb/api/v2/app/buildInfo')
      return res.end(JSON.stringify({ libtorrent: '2.0.11.0' }))
    if (u.pathname === '/qb/api/v2/torrents/info') {
      const hashes = u.searchParams.get('hashes')
      const list = hashes
        ? state.torrents.filter((e) => hashes.split('|').includes(e.hash))
        : state.torrents.slice(
            Number(u.searchParams.get('offset') ?? 0),
            Number(u.searchParams.get('offset') ?? 0) + Number(u.searchParams.get('limit') ?? 1000),
          )
      return res.end(JSON.stringify(list.map(view)))
    }
    if (u.pathname === '/qb/api/v2/torrents/files') {
      const entry = state.torrents.find((e) => e.hash === u.searchParams.get('hash'))
      return res.end(JSON.stringify(entry?.fileList ?? []))
    }
    if (u.pathname === '/qb/api/v2/torrents/add') {
      await state.beforeAdd?.()
      const form = await new Request('http://fixture/add', {
        method: 'POST',
        headers: { 'Content-Type': String(req.headers['content-type']) },
        body,
      }).formData()
      const file = form.get('torrents') as File | null
      const bytes = file ? Buffer.from(await file.arrayBuffer()) : null
      const built = state.known.find((k) => bytes && k.bytes.equals(bytes))
      state.adds.push({ savepath: form.get('savepath'), tags: form.get('tags') })
      if (state.dropBeforeRegister) return res.destroy()
      if (state.rejectAdd || !built) return res.end('Fails.')
      const v1 = built.v1 ?? '',
        v2 = built.v2 ?? ''
      if (state.torrents.some((e) => (v1 && e.infohash_v1 === v1) || (v2 && e.infohash_v2 === v2)))
        return res.end('Fails.')
      state.torrents.push({
        hash: v2 ? v2.slice(0, 40) : v1,
        infohash_v1: v1,
        infohash_v2: v2,
        name: built.name,
        save_path: state.ignoreSavePath ? '/downloads' : String(form.get('savepath')),
        progress: 0,
        amount_left: 1,
        state: 'downloading',
        built,
        fileList: built.files.map((f, index) => ({
          index,
          name: f.path,
          size: f.content.length,
          progress: 0,
          priority: 1,
        })),
      })
      if (state.dropAdd) return res.destroy()
      return res.end('Ok.')
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  const port = (server.address() as { port: number }).port
  const storeOptions = {
    mediaRoot: media,
    downloadRoot: downloads,
    downloadClientPath: '/downloads',
    prowlarrUrl: `http://127.0.0.1:${port}/prowlarr/`,
    prowlarrKey: 'fixture-upgrade-key',
    qbittorrentUrl: `http://127.0.0.1:${port}/qb/`,
    qbittorrentUsername: 'fixture-user',
    qbittorrentPassword: 'fixture-upgrade-password',
  }
  const database = join(root, 'native.sqlite')
  const store = new Store(database, storeOptions)
  t.after(() => store.close())
  ensureAcquisitionUpgradeSchema(store)
  const account = await createAccount(
    store,
    `owner-${id().slice(0, 6)}`,
    'fixture-upgrade-pass',
    'Owner',
  )
  const ownerId = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  await selectProfile(store, device, ownerId)
  const owner = () => active(store, device)
  const call = async (path: string, method = 'GET', payload?: unknown, profile = ownerId) => {
    const response = await handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': profile,
          ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify(payload ?? {}) }),
      }),
    )
    const text = await response.text()
    let json: Row = {}
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: response.status, json, headers: response.headers, text }
  }
  /** A second native viewer profile in the same account. */
  const viewer = (name: string) => {
    const profileId = id()
    store.run(
      "INSERT INTO profiles (id,account_id,name,avatar) VALUES (?,?,?,'blue')",
      profileId,
      account,
      name,
    )
    return store.one<Row & { id: string; name: string }>(
      'SELECT * FROM profiles WHERE id=?',
      profileId,
    )!
  }
  const film = async (titleId: string, name: string, year: number, file: Row = {}) => {
    store.run(
      "INSERT INTO titles (id,name,kind,year,age_rating,genres) VALUES (?,?,'movie',?,16,'[]')",
      titleId,
      name,
      year,
    )
    const path = await upgradeMedia(join(media, `${titleId}-old.mp4`), file)
    store.run(
      "INSERT INTO files (id,title_id,path,mime,duration,resolution,source) VALUES (?,?,?,'video/mp4',?,?,'library')",
      `${titleId}-old`,
      titleId,
      path,
      file.seconds ?? 2,
      `${String(file.size ?? '1280x720').split('x')[1]}p`,
    )
    updateAcquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', titleId)!, {
      audioMode: 'auto',
      originalLanguage: 'en',
      minHeight: 0,
      maxHeight: null,
      note: '',
    })
    return { path, fileId: `${titleId}-old` }
  }
  /** Serve one release through Prowlarr with a real .torrent identity. */
  const offer = (
    title: string,
    version: 'v1' | 'hybrid' | 'v2' = 'v1',
    fileName?: string,
    extra: Row = {},
  ) => {
    const built = buildTorrent(version, [
      {
        path: fileName ?? `${title.replaceAll(' ', '.')}.mp4`,
        content: Buffer.from(`${title}:${id()}`),
      },
    ])
    state.known.push(built)
    const index = String(state.releases.length)
    state.releases.push({ title, ...extra })
    state.artifacts.set(index, built.bytes)
    return built
  }
  /** The downloader finished: write generated bytes where it was told to save. */
  const finish = async (entry: QbTorrent, file: Parameters<typeof upgradeMedia>[1] = {}) => {
    const relative = entry.save_path.replace(/^\/downloads\/?/, '')
    const target = join(downloads, relative, entry.fileList[0].name)
    await upgradeMedia(target, file)
    const size = (await stat(target)).size
    Object.assign(entry, { progress: 1, amount_left: 0, state: 'uploading' })
    entry.fileList = entry.fileList.map((f) => ({ ...f, size, progress: 1 }))
    return target
  }
  const enableAutomation = () =>
    store.run(
      "INSERT INTO settings (key,value) VALUES ('automation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      JSON.stringify({
        acquisition: true,
        library: false,
        iptv: false,
        searchMinutes: 30,
        libraryMinutes: 60,
        iptvMinutes: 360,
        actorId: ownerId,
        revision: id(),
      }),
    )
  return {
    root,
    media,
    downloads,
    database,
    storeOptions,
    store,
    state,
    account,
    ownerId,
    raw,
    device,
    owner,
    call,
    viewer,
    film,
    offer,
    finish,
    enableAutomation,
    write: writeFile,
  }
}
export const qualityIntent = (minHeight = 1080, extra: Row = {}) => ({
  goal: 'quality',
  minHeight,
  maxHeight: null,
  dynamicRange: 'sdr',
  minAudioChannels: 2,
  sources: [],
  targetEdition: null,
  acceptProviderEdition: false,
  ...extra,
})

type Fixture = Awaited<ReturnType<typeof upgradeFixture>>
/** Review then confirm through the production HTTP routes. */
export async function reviewAndConfirm(
  f: Fixture,
  titleId: string,
  intent: Row = qualityIntent(),
  episodeId: string | null = null,
) {
  const review = await f.call('manage/acquisition-upgrades/reviews', 'POST', {
    titleId,
    episodeId,
    intent,
  })
  if (review.status !== 201) throw new Error(`review ${review.status}: ${review.text}`)
  const confirmed = await f.call(
    `manage/acquisition-upgrades/reviews/${review.json.id}/confirm`,
    'POST',
    { digest: review.json.digest, acknowledge: true },
  )
  if (confirmed.status !== 200) throw new Error(`confirm ${confirmed.status}: ${confirmed.text}`)
  return { review: review.json, policy: confirmed.json.policy as Row }
}
/** Run the production background worker (lease framework) until idle. */
export async function work(store: Store, rounds = 6) {
  const { BackgroundWorker } = await import('../../src/server/jobs.ts')
  const worker = new BackgroundWorker(store)
  try {
    for (let i = 0; i < rounds; i++) {
      // Due now: fixtures do not wait for the scheduled delays.
      store.run(
        "UPDATE background_jobs SET next_at=0 WHERE kind='upgrade' AND state IN ('waiting','retry','queued')",
      )
      if (!(await worker.runOnce())) break
    }
  } finally {
    worker.stop()
  }
}
export const upgradeJob = (store: Store) =>
  store.one("SELECT * FROM background_jobs WHERE kind='upgrade'")
export const attempt = (store: Store) =>
  store.one(
    'SELECT * FROM acquisition_upgrade_attempts ORDER BY created_at DESC,rowid DESC LIMIT 1',
  )
export const policyRow = (store: Store) => store.one('SELECT * FROM acquisition_upgrade_policies')
