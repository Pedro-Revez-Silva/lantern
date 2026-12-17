/**
 * Ephemeral loopback Lantern for the Android catch-up acceptance
 * (fixtures/catchup-acceptance.py). Production `handleRequest`, file-backed
 * SQLite, a synthetic provider (rolling live HLS + finite archives) and
 * generated media only. Nothing real is contacted.
 *
 * Every picture carries its frame number as bands in the TOP HALF (as in
 * timeshift-fixture.mts). Live serves frames from the start of the media;
 * the past airing "Archive family" serves segments 200..229 (frames
 * 5000..5749), so a screenshot or the served bytes prove which media played.
 *
 * The household password arrives only through LANTERN_FIXTURE_PASSWORD and is
 * never printed. stdout: one JSON line per reply. Commands (stdin JSON):
 *   approve {code} · state · requests · leases · media · disable · enable
 *   delay {match,ms,count,after} · stop
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const repo = resolve(import.meta.dirname, '..', '..', '..')
const { handleRequest } = await import(join(repo, 'src/server/http.ts'))
const { Store, id, digest } = await import(join(repo, 'src/server/store.ts'))
const { createAccount, attachAccount, selectProfile, active } = await import(
  join(repo, 'src/server/domain.ts')
)
const { refreshTv, tvGuide, classifyChannel } = await import(join(repo, 'src/server/tv.ts'))
const { settleLiveStreams, liveManager } = await import(join(repo, 'src/server/tv-sessions.ts'))
const { settleDvr } = await import(join(repo, 'src/server/dvr.ts'))
const { rollingProvider } = await import(join(repo, 'tests/helpers/provider-hls-timeshift.ts'))

const run = promisify(execFile)
const out = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n')
const password = process.env.LANTERN_FIXTURE_PASSWORD ?? ''
if (password.length < 12) {
  out({ ready: false, error: 'LANTERN_FIXTURE_PASSWORD (12+) is required' })
  process.exit(2)
}
const seconds = 2400
const portArg = Number(process.argv[process.argv.indexOf('--port') + 1] || 0)
const cleanups: (() => unknown)[] = []
const t = { after: (fn: () => unknown) => cleanups.push(fn) }
const root = await mkdtemp(join(resolve('.'), 'lantern-catchup-fixture-'))
cleanups.push(() => rm(root, { recursive: true, force: true }))
const capture = join(root, 'capture')
await mkdir(capture, { recursive: true })

// ------------------------------------------------------------------ media
const FPS = 25
const picture =
  `color=c=gray:s=320x240:r=${FPS}:d=${seconds},format=yuv420p,` +
  `geq=lum='if(lt(Y\\,H/2)\\,if(bitand(N\\,pow(2\\,floor(X*8/W)+8*floor(Y*4/H)))\\,220\\,30)\\,128)':cb=128:cr=128`
const beep = `aevalsrc='0.6*sin(2*PI*1000*t)*lt(mod(t\\,1)\\,0.04)':s=48000:d=${seconds}`
const mediaRoot = process.env.LANTERN_FIXTURE_MEDIA
  ? resolve(process.env.LANTERN_FIXTURE_MEDIA)
  : join(root, 'media')
const dir = join(mediaRoot, `catchup-plain-${seconds}`)
const exists = (path: string) =>
  readFile(path).then(
    () => true,
    () => false,
  )
if (!(await exists(join(dir, 'index.m3u8')))) {
  await rm(dir, { recursive: true, force: true })
  await mkdir(join(dir, 'part'), { recursive: true })
  await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      picture,
      '-f',
      'lavfi',
      '-i',
      beep,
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
      '-bf',
      '0',
      '-g',
      String(FPS),
      '-keyint_min',
      String(FPS),
      '-sc_threshold',
      '0',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-metadata:s:a:0',
      'language=eng',
      '-f',
      'hls',
      '-hls_time',
      '1',
      '-hls_list_size',
      '0',
      '-hls_segment_filename',
      join(dir, 'part', 'seg%05d.ts'),
      join(dir, 'part', 'index.m3u8'),
    ],
    { maxBuffer: 16 * 1048576 },
  )
  await run('sh', ['-c', 'mv "$0"/* "$1"/ && rmdir "$0"', join(dir, 'part'), dir])
}
const index = await readFile(join(dir, 'index.m3u8'), 'utf8')
const durations: number[] = [],
  names: string[] = []
for (const line of index.split('\n')) {
  if (line.startsWith('#EXTINF:')) durations.push(Number.parseFloat(line.slice(8)))
  else if (line && !line.startsWith('#')) names.push(line.trim())
}
const segments = await Promise.all(names.map((n) => readFile(join(dir, n))))
const media = { segments, durations, fps: { num: FPS, den: 1 }, beepFrames: FPS }

// ------------------------------------------------------------- providers
const live = await rollingProvider(t as never, { media: media as never, speed: 1, window: 6 })
const now = Math.floor(Date.now() / 1000) * 1000
const airing = { start: now - 600000, end: now - 300000 }
const ARCHIVE = { first: 200, count: 30 }
const archiveHits: string[] = []
const archive = createServer((req: IncomingMessage, res: ServerResponse) => {
  const path = new URL(req.url!, 'http://archive').pathname
  archiveHits.push(path)
  if (path === `/archive/${airing.start / 1000}-${(airing.end - airing.start) / 1000}.m3u8`) {
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:1',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      `#EXT-X-PROGRAM-DATE-TIME:${new Date(airing.start).toISOString()}`,
    ]
    for (let n = ARCHIVE.first; n < ARCHIVE.first + ARCHIVE.count; n++)
      lines.push(`#EXTINF:${durations[n].toFixed(6)},`, `/a/${n}.ts?sig=fixture`)
    lines.push('#EXT-X-ENDLIST', '')
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    res.end(lines.join('\n'))
    return
  }
  const m = /^\/a\/(\d+)\.ts$/.exec(path)
  if (m && Number(m[1]) >= ARCHIVE.first && Number(m[1]) < ARCHIVE.first + ARCHIVE.count) {
    res.setHeader('Content-Type', 'video/mp2t')
    res.end(segments[Number(m[1])])
    return
  }
  res.statusCode = 404
  res.end()
})
await new Promise<void>((r) => archive.listen(0, '127.0.0.1', r))
const archiveOrigin = `http://127.0.0.1:${(archive.address() as { port: number }).port}`
const xml = (at: number) =>
  new Date(at)
    .toISOString()
    .replace(/[-:T.Z]/g, '')
    .slice(0, 14) + ' +0000'
const programme = (start: number, end: number, title: string, age: string) =>
  `<programme channel="archive-fixture" start="${xml(start)}" stop="${xml(end)}"><title>${title}</title><desc>Fixture</desc>${age ? `<rating system="age"><value>${age}</value></rating>` : ''}</programme>`
const source = createServer((req, res) => {
  const path = new URL(req.url!, 'http://source').pathname
  if (path === '/channels.m3u') {
    res.setHeader('Content-Type', 'text/plain')
    res.end(
      `#EXTM3U\n#EXTINF:-1 tvg-id="archive-fixture" group-title="Fixture" catchup="default" catchup-days="1" catchup-source="${archiveOrigin}/archive/{utc}-{duration}.m3u8",Archive Fixture\n${live.root()}\n`,
    )
    return
  }
  if (path === '/guide.xml') {
    res.setHeader('Content-Type', 'application/xml')
    res.end(
      '<tv><channel id="archive-fixture"><display-name>Archive Fixture</display-name></channel>' +
        programme(now - 60000, now + 7200000, 'Live now', '6+') +
        programme(airing.start, airing.end, 'Archive family', '6+') +
        programme(now - 900000, now - 600000, 'Archive adult', '18+') +
        '</tv>',
    )
    return
  }
  res.statusCode = 404
  res.end()
})
await new Promise<void>((r) => source.listen(0, '127.0.0.1', r))
const sourcePort = (source.address() as { port: number }).port

// ----------------------------------------------------------------- store
const store = new Store(join(root, 'lantern.sqlite'), { demo: false })
cleanups.push(() => store.close())
const account = await createAccount(store, 'catchup-owner', password, 'Household')
const ownerId = String(
  store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', account)!.id,
)
store.run("UPDATE profiles SET name='Viewer' WHERE id=?", ownerId)
store.run(
  "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('kids',?,'Kids','sage',12)",
  account,
)
const webRaw = id() + id(),
  webDevice = digest(webRaw)
store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', webDevice, Date.now() + 864e5)
attachAccount(store, webDevice, account)
await selectProfile(store, webDevice, ownerId)
const web = async (method: string, path: string, body?: unknown) => {
  const r = await handleRequest(
    store,
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${webRaw}`,
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
        Origin: 'http://lantern.local',
      },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
    }),
  )
  const text = await r.text()
  return { status: r.status, data: text ? JSON.parse(text) : null }
}
store.options.iptvPlaylist = `http://127.0.0.1:${sourcePort}/channels.m3u`
store.options.iptvGuide = `http://127.0.0.1:${sourcePort}/guide.xml`
store.options.iptvAllowedOrigins = [live.origin, archiveOrigin]
store.options.iptvTuners = 2
store.options.iptvCatchup = 'reviewed'
await refreshTv(store, true)
const owner = active(store, webDevice)
const channels: Record<string, string> = {}
for (const c of (await tvGuide(store, owner)).channels) {
  channels[c.name] = c.id
  classifyChannel(store, owner, c.id, 6)
}
const channel = channels['Archive Fixture']
async function enable() {
  const status = await web('GET', 'manage/tv-catchup')
  const row = status.data.channels.find((c: { channelId: string }) => c.channelId === channel)
  const review = await web('POST', 'manage/tv-catchup/reviews', {
    channelId: channel,
    revision: row.revision,
    windowHours: 2,
  })
  const confirmed = await web('POST', `manage/tv-catchup/reviews/${review.data.id}/confirm`, {})
  return confirmed.status === 200
}
if (!(await enable())) {
  out({ ready: false, error: 'catch-up review did not confirm' })
  process.exit(3)
}

// ------------------------------------------------------------------ front
type Event = {
  t: number
  method: string
  path: string
  status: number
  kind: string
  lease?: string
}
const events: Event[] = []
const leases = new Map<
  string,
  { started: number; released: number | null; renewals: number; media: number }
>()
let delays: { match: RegExp; ms: number; remaining: number; after: boolean }[] = []
const started = Date.now()
const kindOf = (method: string, path: string) => {
  if (path === '/api/tv/catchup/playback') return 'catchup-start'
  if (/^\/api\/tv\/catchup\/session\//.test(path))
    return method === 'DELETE' ? 'catchup-close' : 'catchup-renew'
  if (/^\/api\/tv\/catchup\/stream\//.test(path)) return 'catchup-media'
  if (/^\/api\/tv\/catchup\//.test(path)) return 'catchup-list'
  if (/^\/api\/tv\/playback\//.test(path)) return 'live-start'
  if (/^\/api\/tv\/session\//.test(path))
    return method === 'DELETE' ? 'live-release' : 'live-heartbeat'
  if (/progress|history|watched/.test(path)) return 'progress'
  return 'other'
}
let captured = 0
async function front(req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const url = new URL(`http://${req.headers.host ?? '127.0.0.1'}${req.url}`)
  const path = url.pathname,
    method = req.method ?? 'GET'
  const kind = kindOf(method, path)
  const delay = delays.find((d) => d.remaining > 0 && d.match.test(`${method} ${path}`))
  if (delay) delay.remaining--
  if (delay && !delay.after) await new Promise((r) => setTimeout(r, delay.ms))
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
  const abort = new AbortController()
  res.once('close', () => abort.abort())
  const body =
    ['GET', 'HEAD'].includes(method) || !chunks.length ? undefined : Buffer.concat(chunks)
  const response: Response = await handleRequest(
    store,
    new Request(url, { method, headers, body, signal: abort.signal }),
  )
  const leaseId = /\/api\/tv\/catchup\/(?:session|stream)\/([a-f0-9]{32})/.exec(path)?.[1]
  const event: Event = {
    t: Date.now() - started,
    method,
    path: path.replace(/[a-f0-9]{32}/g, (m) => m.slice(0, 8)),
    status: response.status,
    kind,
  }
  if (kind === 'catchup-start' && response.status === 200) {
    const lease = (await response.clone().json()) as { id: string }
    leases.set(lease.id, { started: event.t, released: null, renewals: 0, media: 0 })
    event.lease = lease.id.slice(0, 8)
  }
  if (leaseId) {
    event.lease = leaseId.slice(0, 8)
    const l = leases.get(leaseId)
    if (l && kind === 'catchup-renew' && response.status === 200) l.renewals++
    if (l && kind === 'catchup-close' && response.status === 200) l.released ??= event.t
    if (l && kind === 'catchup-media' && response.status === 200) l.media++
  }
  events.push(event)
  if (delay?.after) {
    await new Promise((r) => setTimeout(r, delay.ms))
    events.push({ ...event, kind: `${kind}-reply-delivered`, t: Date.now() - started })
  }
  res.statusCode = response.status
  response.headers.forEach((value, key) => res.setHeader(key, value))
  if (!response.body || method === 'HEAD') return void res.end()
  if (
    kind === 'catchup-media' &&
    response.status === 200 &&
    url.searchParams.has('resource') &&
    captured < 200 * 1048576 &&
    response.headers.get('Content-Type') === 'video/mp2t'
  ) {
    // Exactly the segment bytes served to the app, for FFmpeg decoding by the harness.
    const bytes = Buffer.from(await response.arrayBuffer())
    captured += bytes.length
    await writeFile(
      join(capture, `${leaseId!.slice(0, 8)}-${String(events.length).padStart(6, '0')}.ts`),
      bytes,
    )
    res.end(bytes)
    return
  }
  const stream = Readable.fromWeb(response.body as never)
  stream.on('error', () => res.destroy())
  res.once('close', () => stream.destroy())
  stream.pipe(res)
}
const server = createServer((req, res) => {
  front(req, res).catch(() => {
    if (!res.headersSent) res.statusCode = 500
    res.end()
  })
})
await new Promise<void>((r) => server.listen(portArg, '127.0.0.1', r))
const port = (server.address() as { port: number }).port
const tables = () =>
  store
    .all(
      "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%progress%' OR name LIKE '%history%' OR name LIKE '%watch%' OR name='viewing_sessions')",
    )
    .map((r: { name: string }) => r.name)
function state() {
  const manager = liveManager(store)
  return {
    now: Date.now() - started,
    progressRows: Object.fromEntries(
      tables().map((name: string) => [
        name,
        Number(store.one(`SELECT COUNT(*) n FROM "${name}"`)!.n),
      ]),
    ),
    sessions: manager.sessions.size,
    catchupSlots: [...manager.slots.values()].filter((s) => s.source.startsWith('catchup:')).length,
    liveSlots: [...manager.slots.values()].filter((s) => !s.source.startsWith('catchup:')).length,
    archiveHits: archiveHits.length,
  }
}
out({ ready: true, port, channels, capture, archive: ARCHIVE, fps: FPS })

async function shutdown(code = 0) {
  server.closeAllConnections()
  source.closeAllConnections()
  archive.closeAllConnections()
  await new Promise<void>((r) => server.close(() => r()))
  await new Promise<void>((r) => source.close(() => r()))
  await new Promise<void>((r) => archive.close(() => r()))
  await settleDvr(store)
  await settleLiveStreams(store)
  for (const fn of cleanups.reverse()) await fn()
  out({ stopped: true })
  process.exit(code)
}
for await (const line of createInterface({ input: process.stdin })) {
  let c: Record<string, unknown>
  try {
    c = JSON.parse(line)
  } catch {
    out({ ok: false, error: 'bad command' })
    continue
  }
  try {
    switch (c.cmd) {
      case 'approve': {
        if (!/^[A-Z2-9]{8}$/.test(String(c.code))) throw new Error('bad code')
        const r = await web('POST', 'tv-pairing/approve', { code: c.code, password })
        out({ ok: r.status === 200, status: r.status })
        break
      }
      case 'state':
        out({ ok: true, state: state() })
        break
      case 'requests':
        out({ ok: true, events: events.slice() })
        break
      case 'leases':
        out({
          ok: true,
          leases: [...leases.entries()].map(([lease, l]) => ({ id: lease.slice(0, 8), ...l })),
        })
        break
      case 'disable': {
        const status = await web('GET', 'manage/tv-catchup')
        const decision = status.data.channels.find(
          (x: { channelId: string }) => x.channelId === channel,
        ).decision.id
        out({
          ok:
            (await web('POST', `manage/tv-catchup/decisions/${decision}/disable`, {})).status ===
            200,
        })
        break
      }
      case 'enable':
        out({ ok: await enable() })
        break
      case 'delay':
        delays.push({
          match: new RegExp(String(c.match)),
          ms: Number(c.ms),
          remaining: Number(c.count ?? 1),
          after: c.after === true,
        })
        out({ ok: true })
        break
      case 'stop':
        await shutdown(0)
        break
      default:
        out({ ok: false, error: 'unknown command' })
    }
  } catch (error) {
    out({ ok: false, error: (error as Error).message.slice(0, 300) })
  }
}
await shutdown(0)
