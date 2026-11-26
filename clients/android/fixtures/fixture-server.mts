/**
 * Ephemeral loopback Lantern fixture for the native Android client.
 *
 * Runs the production `handleRequest` over a file-backed SQLite store with
 * generated FFmpeg media (movie versions with sidecar captions and two audio
 * tracks, a PGS film, a series with two reviewed episode ranges, a whole-file
 * episode and a fileless one), a local fake IPTV provider streaming generated
 * MPEG-TS, and one finished DVR recording. Nothing real is contacted.
 *
 * Usage (from the repository root, cwd = a task-owned scratch directory):
 *   LANTERN_FIXTURE_PASSWORD=… LANTERN_FIXTURE_PIN=… \
 *   node --experimental-strip-types <repo>/clients/android/fixtures/fixture-server.mts --port 0
 *
 * The household password and profile PIN arrive only through the environment
 * and are never printed. stdout carries one JSON object per line: a `ready`
 * line, then one reply per stdin command. Commands (one JSON per line):
 *   {"cmd":"approve","code":"ABCD2345"}  household-manager approval over HTTP
 *   {"cmd":"snapshot"}                    protected state digests and progress rows
 *   {"cmd":"requests"}                    API paths served (no query strings)
 *   {"cmd":"sessions"}                    playback sessions/leases started vs stopped
 *   {"cmd":"vod"}                         per-session ownership timeline (confirm, media, renewals, stop)
 *   {"cmd":"fault","match":"<regex on METHOD path>","status":404,"count":1}  one-shot injected refusal
 *   {"cmd":"revoke-native"}               revoke every native device grant
 *   {"cmd":"stop"}                        close everything and exit
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, rm, stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const repo = resolve(import.meta.dirname, '..', '..', '..')
const { handleRequest } = await import(join(repo, 'src/server/http.ts'))
const { hashPassword, id } = await import(join(repo, 'src/server/store.ts'))
const { refreshTv, tvGuide, classifyChannel } = await import(join(repo, 'src/server/tv.ts'))
const { settleLiveStreams, liveManager } = await import(join(repo, 'src/server/tv-sessions.ts'))
const { settleDvr, recordingDetails } = await import(join(repo, 'src/server/dvr.ts'))
const { combinedFixture, register } = await import(join(repo, 'tests/helpers/combined-episodes.ts'))
const { versionVideo } = await import(join(repo, 'tests/helpers/media-versions.ts'))
const { pgsVideo, pgsForcedTrack, PGS_TRACK_B } = await import(
  join(repo, 'tests/helpers/pgs-fixture.ts')
)

const run = promisify(execFile)
const out = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n')
const password = process.env.LANTERN_FIXTURE_PASSWORD ?? ''
const pin = process.env.LANTERN_FIXTURE_PIN ?? ''
if (password.length < 12 || !/^\d{4,8}$/.test(pin)) {
  out({
    ready: false,
    error: 'LANTERN_FIXTURE_PASSWORD (12+) and LANTERN_FIXTURE_PIN (4-8 digits) are required',
  })
  process.exit(2)
}
const portArg = Number(process.argv[process.argv.indexOf('--port') + 1] || 0)

const cleanups: (() => Promise<void> | void)[] = []
const shim = { after: (fn: () => Promise<void> | void) => cleanups.push(fn) }
const f = await combinedFixture(shim as never)
const { store } = f
const { receipt } = await register(f)

// Household password and an extra PIN-protected, age-limited profile.
const owner = f.owner()
store.run(
  'UPDATE accounts SET password=? WHERE id=?',
  await hashPassword(password),
  owner.accountId,
)
store.run(
  "INSERT INTO profiles (id,account_id,name,avatar,age_limit,pin) VALUES ('kids',?,'Kids','sage',12,?)",
  owner.accountId,
  await hashPassword(pin),
)
store.run(
  "INSERT INTO profiles (id,account_id,name,avatar) VALUES ('partner',?,'Partner','rose')",
  owner.accountId,
)
store.run(
  "UPDATE titles SET name='Harbour Show', overview='Generated fixture series.' WHERE id='show'",
)

// Films: two versions with sidecar captions/two audio tracks, PGS, fileless, adult-only.
// Inside the configured library root: playback refuses files outside it.
const media = join(f.media, 'Films')
await mkdir(media, { recursive: true })
store.run(
  `INSERT INTO titles (id,name,kind,year,age_rating,overview) VALUES
   ('film','Lantern Test Film','movie',2026,6,'Generated grey picture with a 440 Hz tone.'),
   ('pgs','Signal Fires','movie',2025,12,'Generated film with PGS bitmap captions.'),
   ('lost','Missing Reel','movie',2024,6,'Catalogued without any playable file.'),
   ('adult','Late Feature','movie',2023,18,'Restricted to adult profiles.')`,
)
const filmA = await versionVideo(join(media, 'film-a.mp4'), {
  seconds: 120,
  size: '640x360',
  audio: ['eng', 'por'],
})
const filmB = await versionVideo(join(media, 'film-b.mp4'), { seconds: 24, size: '320x180' })
const pgsPath = await pgsVideo(join(media, 'signal.mkv'), {
  seconds: 40,
  text: true,
  // Track A marks some captions forced; track B marks none (Forced only is refused).
  tracks: [pgsForcedTrack('mixed'), PGS_TRACK_B],
})
const adultPath = await versionVideo(join(media, 'adult.mp4'), { seconds: 12 })
store.run(
  `INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES
   ('film-a','film',?,'video/mp4',120,'360p'),('film-b','film',?,'video/mp4',24,'180p'),
   ('pgs-a','pgs',?,'video/x-matroska',40,'360p'),('adult-a','adult',?,'video/mp4',12,'180p')`,
  filmA,
  filmB,
  pgsPath,
  adultPath,
)
const vtt = join(media, 'film-a.en.vtt')
await writeFile(
  vtt,
  // One four-second cue every five seconds across the whole film.
  'WEBVTT\n\n' +
    Array.from({ length: 24 }, (_, i) => {
      const at = (n: number) =>
        `00:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000`
      return `${at(i * 5)} --> ${at(i * 5 + 4)}\nFixture caption ${i + 1}.\n`
    }).join('\n'),
)
store.run(
  "INSERT INTO subtitles (id,file_id,path,language,label) VALUES ('film-a-en','film-a',?,'en','English')",
  vtt,
)

// Fake IPTV provider: paced generated MPEG-TS and a guide-less playlist.
const transport = join(f.root, 'live.ts')
await run('ffmpeg', [
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'testsrc2=s=320x180:r=24:d=600',
  '-f',
  'lavfi',
  '-i',
  'sine=frequency=660:sample_rate=48000:duration=600',
  '-map',
  '0:v',
  '-map',
  '1:a',
  '-c:v',
  'libx264',
  '-preset',
  'ultrafast',
  '-threads',
  '1',
  '-g',
  '48',
  '-b:v',
  '300k',
  '-c:a',
  'aac',
  '-b:a',
  '64k',
  '-metadata:s:a:0',
  'language=eng',
  '-f',
  'mpegts',
  '-y',
  transport,
])
const raw = await readFile(transport)
const perTick = Math.ceil(raw.length / 600 / 10 / 188) * 188
const provider = createServer((req, res) => {
  const path = new URL(req.url!, 'http://provider').pathname
  if (path === '/channels.m3u') {
    res.setHeader('Content-Type', 'text/plain')
    res.end(
      `#EXTM3U\n#EXTINF:-1 tvg-id="fixture-one" group-title="Fixture",Fixture One\nhttp://127.0.0.1:${providerPort}/raw.ts\n`,
    )
    return
  }
  if (path !== '/raw.ts') {
    res.statusCode = 404
    res.end()
    return
  }
  res.setHeader('Content-Type', 'video/mp2t')
  // Burst a few seconds, then real time, so live viewers and captures start promptly.
  let offset = 0
  res.write(raw.subarray(0, perTick * 40))
  offset = perTick * 40
  const timer = setInterval(() => {
    if (offset >= raw.length) {
      clearInterval(timer)
      res.end()
      return
    }
    res.write(raw.subarray(offset, offset + perTick))
    offset += perTick
  }, 100)
  res.once('close', () => clearInterval(timer))
})
await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r))
const providerPort = (provider.address() as { port: number }).port
store.options.demo = false
store.options.iptvPlaylist = `http://127.0.0.1:${providerPort}/channels.m3u`
store.options.iptvCacheRoot = join(f.root, 'live-cache')
store.options.recordingsRoot = join(f.root, 'archive')
await refreshTv(store, true)
const channel = (await tvGuide(store, owner)).channels[0]
classifyChannel(store, owner, channel.id, 6)

// One finished recording, captured through the production DVR path.
const scheduled = await f.json(
  'POST',
  `recordings/${channel.id}/schedule`,
  { durationSeconds: 14 },
  201,
)
const deadline = Date.now() + 90000
let finished = recordingDetails(store, owner, scheduled.id)
while (!['complete', 'partial', 'failed', 'blocked'].includes(finished.state)) {
  if (Date.now() > deadline) break
  await new Promise((r) => setTimeout(r, 250))
  finished = recordingDetails(store, owner, scheduled.id)
}

// Loopback front for the production handler (the emulator reaches it as 10.0.2.2).
const served: string[] = []
const sessions = {
  vodStarted: [] as string[],
  vodStopped: [] as string[],
  leasesStarted: [] as string[],
  leasesReleased: [] as string[],
  viewersOpened: [] as string[],
  viewersClosed: [] as string[],
  viewerHeartbeats: 0,
  recordingReadsWithViewer: 0,
  recordingReadsWithoutViewer: 0,
}
// VOD ownership timeline (ids only, no bodies) and one-shot injected refusals for tests.
const started = Date.now()
const vodEvents: { t: number; id: string; kind: string; status: number }[] = []
const progressWrites: { t: number; status: number }[] = []
let faults: { match: RegExp; status: number; remaining: number }[] = []
const vodPath =
  /^\/api\/playback\/([a-f0-9]{32})\/(ownership|heartbeat|stop|capabilities|master\.m3u8|level\/|segment\/|original|remux\.mp4|subtitle\/|sidecar\/)/
async function front(req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const url = `http://${req.headers.host ?? '127.0.0.1'}${req.url}`
  if (served.length < 20000) served.push(`${req.method} ${new URL(url).pathname}`)
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
  const requestPath = new URL(url).pathname
  const fault = faults.find((f) => f.remaining > 0 && f.match.test(`${req.method} ${requestPath}`))
  if (fault) {
    fault.remaining--
    const vod = vodPath.exec(requestPath)
    if (vod)
      vodEvents.push({
        t: Date.now() - started,
        id: vod[1],
        kind: `injected-${vod[2]}`,
        status: fault.status,
      })
    res.statusCode = fault.status
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ error: 'Injected test refusal.' }))
    return
  }
  const abort = new AbortController()
  res.once('close', () => abort.abort())
  const response: Response = await handleRequest(
    store,
    new Request(url, {
      method: req.method,
      headers,
      body:
        ['GET', 'HEAD'].includes(req.method ?? 'GET') || !chunks.length
          ? undefined
          : Buffer.concat(chunks),
      signal: abort.signal,
    }),
  )
  // Session bookkeeping from the production replies (ids only, no tokens or bodies kept).
  const path = new URL(url).pathname
  if (
    response.status === 200 &&
    req.method === 'POST' &&
    /^\/api\/media-versions\/[^/]+\/playback$/.test(path)
  ) {
    const started = (await response.clone().json()) as { id?: string }
    if (started.id) sessions.vodStarted.push(started.id)
  }
  if (
    response.status === 200 &&
    req.method === 'POST' &&
    /^\/api\/playback\/[a-f0-9]{32}\/stop$/.test(path)
  )
    sessions.vodStopped.push(path.split('/')[3])
  if (
    response.status === 200 &&
    req.method === 'POST' &&
    /^\/api\/tv\/playback\/[^/]+$/.test(path)
  ) {
    const lease = (await response.clone().json()) as { id?: string }
    if (lease.id) sessions.leasesStarted.push(lease.id)
  }
  if (
    response.status === 200 &&
    req.method === 'DELETE' &&
    /^\/api\/tv\/session\/[^/]+$/.test(path)
  )
    sessions.leasesReleased.push(decodeURIComponent(path.split('/')[4]))
  if (
    response.status === 201 &&
    req.method === 'POST' &&
    /^\/api\/recordings\/[^/]+\/viewer$/.test(path)
  ) {
    const viewer = (await response.clone().json()) as { id?: string }
    if (viewer.id) sessions.viewersOpened.push(viewer.id)
  }
  if (
    response.status === 200 &&
    req.method === 'POST' &&
    /^\/api\/recordings\/[^/]+\/viewer\/[a-f0-9]{32}\/heartbeat$/.test(path)
  )
    sessions.viewerHeartbeats++
  if (
    response.status === 200 &&
    req.method === 'DELETE' &&
    /^\/api\/recordings\/[^/]+\/viewer\/[a-f0-9]{32}$/.test(path)
  )
    sessions.viewersClosed.push(path.split('/')[5])
  if (/^\/api\/recordings\/[^/]+\/(master\.m3u8|track|asset)/.test(path))
    new URL(url).searchParams.has('viewer')
      ? sessions.recordingReadsWithViewer++
      : sessions.recordingReadsWithoutViewer++
  const vod = vodPath.exec(path)
  if (vod) {
    const kind = vod[2].replace(/\/$/, '')
    vodEvents.push({
      t: Date.now() - started,
      id: vod[1],
      kind: ['ownership', 'heartbeat', 'stop', 'capabilities'].includes(kind) ? kind : 'media',
      status: response.status,
    })
  }
  if (req.method === 'POST' && /^\/api\/media-versions\/[^/]+\/progress$/.test(path))
    progressWrites.push({ t: Date.now() - started, status: response.status })
  res.statusCode = response.status
  response.headers.forEach((value, key) => res.setHeader(key, value))
  if (!response.body || req.method === 'HEAD') {
    res.end()
    return
  }
  const body = Readable.fromWeb(response.body as never)
  body.on('error', () => res.destroy())
  res.once('close', () => body.destroy())
  body.pipe(res)
}
const server = createServer((req, res) => {
  front(req, res).catch(() => {
    if (!res.headersSent) res.statusCode = 500
    res.end()
  })
})
await new Promise<void>((r) => server.listen(portArg, '127.0.0.1', r))
const port = (server.address() as { port: number }).port

const sha = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
const sources = { filmA, filmB, pgsPath, adultPath, combined: f.source.path, vtt }
const sourceHashes = Object.fromEntries(
  await Promise.all(Object.entries(sources).map(async ([k, p]) => [k, await sha(p as string)])),
)
const exists = (table: string) =>
  !!store.one("SELECT name FROM sqlite_master WHERE type='table' AND name=?", table)
/** Rows of a lazily created table; an absent table has no rows yet. */
const rows = (table: string, sql: string, ...args: unknown[]) =>
  exists(table) ? store.all(sql, ...args) : []
const digestRows = (sql: string, ...args: unknown[]) => {
  const table = /FROM ([a-z_]+)/.exec(sql)![1]
  return createHash('sha256')
    .update(JSON.stringify(rows(table, sql, ...args)))
    .digest('hex')
}

function snapshot() {
  const ownerId = f.ownerId
  return {
    sources: sourceHashes,
    protected: {
      titles: digestRows('SELECT * FROM titles ORDER BY id'),
      files: digestRows('SELECT id,title_id,episode_id,path,present FROM files ORDER BY id'),
      episodes: digestRows('SELECT * FROM episodes ORDER BY id'),
      subtitles: digestRows('SELECT * FROM subtitles ORDER BY id'),
      segments: digestRows('SELECT * FROM episode_file_segments ORDER BY id'),
      accounts: digestRows('SELECT id,name,password,disabled FROM accounts ORDER BY id'),
      profilesConfig: digestRows(
        'SELECT id,account_id,name,age_limit,pin,is_manager,disabled FROM profiles ORDER BY id',
      ),
      recordings: digestRows('SELECT id,title,state FROM dvr_recordings ORDER BY id'),
    },
    progress: rows(
      'progress',
      'SELECT profile_id,item_id,title_id,position,duration,completed FROM progress ORDER BY profile_id,item_id',
    ),
    versionProgress: rows(
      'media_version_progress',
      'SELECT profile_id,file_id,item_id,position,duration,completed FROM media_version_progress ORDER BY profile_id,file_id',
    ),
    segmentProgress: rows(
      'episode_segment_progress',
      'SELECT profile_id,segment_id,item_id,position,duration,completed FROM episode_segment_progress ORDER BY profile_id,segment_id',
    ),
    recordingProgress: rows(
      'dvr_progress',
      'SELECT recording_id,profile_id,position,completed FROM dvr_progress ORDER BY profile_id',
    ),
    otherProfiles: {
      partner: digestRows("SELECT 'p',* FROM progress WHERE profile_id='partner'"),
      partnerVersion: digestRows("SELECT * FROM media_version_progress WHERE profile_id='partner'"),
      partnerSegment: digestRows(
        "SELECT * FROM episode_segment_progress WHERE profile_id='partner'",
      ),
      kidsPreferences: store.one("SELECT preferences FROM profiles WHERE id='kids'")?.preferences,
      ownerPreferences: store.one('SELECT preferences FROM profiles WHERE id=?', ownerId)
        ?.preferences,
      partnerPreferences: store.one("SELECT preferences FROM profiles WHERE id='partner'")
        ?.preferences,
    },
    nativeDevices: Number(store.one('SELECT COUNT(*) n FROM native_devices')!.n),
    nativeLive: Number(
      store.one(
        'SELECT COUNT(*) n FROM native_devices n JOIN devices d ON d.token=n.device_token WHERE d.expires_at>?',
        Date.now(),
      )!.n,
    ),
    activeNativeProfiles: store.all(
      'SELECT d.active_profile_id profile FROM native_devices n JOIN devices d ON d.token=n.device_token',
    ),
    liveViewers: liveManager(store).stats().viewers,
    pendingPairings: Number(store.one('SELECT COUNT(*) n FROM tv_pairing')!.n),
  }
}

out({
  ready: true,
  port,
  owner: f.ownerId,
  titles: { film: 'film', pgs: 'pgs', lost: 'lost', series: 'show', adult: 'adult' },
  segments: receipt.segments,
  channel: channel.id,
  recording: {
    id: scheduled.id,
    state: finished.state,
    available: finished.available,
    duration: finished.duration,
  },
})

async function shutdown(code = 0) {
  server.closeAllConnections()
  provider.closeAllConnections()
  await new Promise<void>((r) => server.close(() => r()))
  await new Promise<void>((r) => provider.close(() => r()))
  await settleDvr(store)
  await settleLiveStreams(store)
  for (const fn of cleanups.reverse()) await fn()
  let removed = false
  try {
    await stat(f.root)
  } catch {
    removed = true
  }
  if (!removed) await rm(f.root, { recursive: true, force: true })
  out({ stopped: true, scratchRemoved: true })
  process.exit(code)
}

for await (const line of createInterface({ input: process.stdin })) {
  let command: { cmd?: string; code?: string }
  try {
    command = JSON.parse(line)
  } catch {
    out({ ok: false, error: 'bad command' })
    continue
  }
  try {
    if (command.cmd === 'approve') {
      if (!/^[A-Z2-9]{8}$/.test(command.code ?? '')) throw new Error('bad code')
      const result = await f.request('POST', 'tv-pairing/approve', { code: command.code, password })
      out({
        ok: result.status === 200,
        status: result.status,
        label: (result.data as { label?: string })?.label,
      })
    } else if (command.cmd === 'snapshot') out({ ok: true, snapshot: snapshot() })
    else if (command.cmd === 'requests') out({ ok: true, requests: served.slice() })
    else if (command.cmd === 'sessions') {
      const stopped = new Set(sessions.vodStopped),
        released = new Set(sessions.leasesReleased)
      out({
        ok: true,
        vodStarted: sessions.vodStarted.length,
        vodOpen: sessions.vodStarted.filter((id) => !stopped.has(id)).length,
        leasesStarted: sessions.leasesStarted.length,
        leasesOpen: sessions.leasesStarted.filter((id) => !released.has(id)).length,
        viewersOpened: sessions.viewersOpened.length,
        viewersOpen: sessions.viewersOpened.filter((id) => !sessions.viewersClosed.includes(id))
          .length,
        viewerHeartbeats: sessions.viewerHeartbeats,
        recordingReadsWithViewer: sessions.recordingReadsWithViewer,
        recordingReadsWithoutViewer: sessions.recordingReadsWithoutViewer,
      })
    } else if (command.cmd === 'vod') {
      // Per started VOD session: confirmed before any media, renewals, stop, nothing after stop.
      const report = sessions.vodStarted.map((id) => {
        const events = vodEvents.filter((e) => e.id === id)
        const owned = events.find((e) => e.kind === 'ownership' && e.status === 200)
        const firstMedia = events.find((e) => e.kind === 'media')
        const stop = events.find((e) => e.kind === 'stop' && e.status === 200)
        return {
          id: id.slice(0, 8),
          owned: !!owned,
          ownershipCalls: events.filter((e) => e.kind === 'ownership').length,
          mediaRequests: events.filter((e) => e.kind === 'media').length,
          mediaBeforeOwned: !!firstMedia && (!owned || firstMedia.t < owned.t),
          heartbeats: events.filter((e) => e.kind === 'heartbeat' && e.status === 200).length,
          heartbeatTimes: events.filter((e) => e.kind === 'heartbeat').map((e) => e.t),
          refusedHeartbeats: events.filter((e) => e.kind === 'heartbeat' && e.status !== 200)
            .length,
          injected: events.filter((e) => e.kind.startsWith('injected-')).length,
          stopped: !!stop,
          stoppedAt: stop?.t ?? null,
          afterStop: stop ? events.filter((e) => e.t > stop.t && e.kind !== 'stop').length : 0,
        }
      })
      out({
        ok: true,
        now: Date.now() - started,
        sessions: report,
        progressWrites: progressWrites.slice(),
      })
    } else if (command.cmd === 'fault') {
      const c = command as unknown as { match: string; status: number; count?: number }
      faults.push({ match: new RegExp(c.match), status: c.status, remaining: c.count ?? 1 })
      out({ ok: true })
    } else if (command.cmd === 'revoke-native') {
      const tokens = store.all('SELECT device_token FROM native_devices')
      for (const row of tokens) store.run('DELETE FROM devices WHERE token=?', row.device_token)
      out({ ok: true, revoked: tokens.length })
    } else if (command.cmd === 'stop') await shutdown(0)
    else out({ ok: false, error: 'unknown command' })
  } catch (error) {
    out({ ok: false, error: (error as Error).message.slice(0, 200) })
  }
}
await shutdown(0)
void id
