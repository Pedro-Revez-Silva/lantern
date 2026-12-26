/**
 * Ephemeral loopback Lantern for the Android live pause/rewind acceptance
 * (fixtures/timeshift-acceptance.py). Production `handleRequest`, file-backed
 * SQLite, real FFmpeg native pipelines and provider samplers, and generated
 * media only. Nothing real is contacted.
 *
 * Channels (one playlist):
 *   Native One / Native Two   paced raw MPEG-TS → native pipeline (adaptive, or copy after {"cmd":"mode"})
 *   Provider Plain            rolling clear provider HLS TS, no B-frames
 *   Provider Reorder          rolling clear provider HLS TS, x264 -bf 2 (presentationDelay 0.08)
 *   Provider Fragmented       rolling clear provider HLS fMP4 (normalized by Lantern, presentationDelay 0.04)
 * Every picture carries its own frame number as 16 black/white bands in the
 * TOP HALF only (bit k of N in band k: two rows of eight; the bottom half is
 * mid grey), so a screenshot under the player controls still decodes. Audio
 * is a 1 kHz beep for 40 ms at every whole second (a frame multiple).
 *
 * The household password arrives only through LANTERN_FIXTURE_PASSWORD and
 * is never printed. stdout: one JSON line per reply. Commands (stdin JSON):
 *   approve {code} · state · requests · leases · timeshift · media · views
 *   mode {value: adaptive|copy} · setting {minutes: "0".."30"|null} · tuners {value}
 *   restrict {ageLimit|null} · release-leases · fault {match,status,count}
 *   delay {match,ms,count} · record {channel,seconds} · stop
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
const { createAccount, attachAccount, selectProfile } = await import(join(repo, 'src/server/domain.ts'))
const { refreshTv, tvGuide, classifyChannel } = await import(join(repo, 'src/server/tv.ts'))
const { settleLiveStreams, liveManager } = await import(join(repo, 'src/server/tv-sessions.ts'))
const { settleDvr } = await import(join(repo, 'src/server/dvr.ts'))
const { rollingProvider } = await import(join(repo, 'tests/helpers/provider-hls-timeshift.ts'))
const { fmp4Provider } = await import(join(repo, 'tests/helpers/provider-fmp4.ts'))

const run = promisify(execFile)
const out = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n')
const password = process.env.LANTERN_FIXTURE_PASSWORD ?? ''
if (password.length < 12) {
  out({ ready: false, error: 'LANTERN_FIXTURE_PASSWORD (12+) is required' })
  process.exit(2)
}
const seconds = Number(process.env.LANTERN_FIXTURE_SECONDS || 2400)
const portArg = Number(process.argv[process.argv.indexOf('--port') + 1] || 0)
const cleanups: (() => unknown)[] = []
const t = { after: (fn: () => unknown) => cleanups.push(fn) }
const root = await mkdtemp(join(resolve('.'), 'lantern-timeshift-fixture-'))
cleanups.push(() => rm(root, { recursive: true, force: true }))
const capture = join(root, 'capture')
await mkdir(capture, { recursive: true })

// ------------------------------------------------------------------ media
const FPS = 25
// Frame number N as bands in the top half; mid grey below.
const picture = (size: string) =>
  `color=c=gray:s=${size}:r=${FPS}:d=${seconds},format=yuv420p,` +
  `geq=lum='if(lt(Y\\,H/2)\\,if(bitand(N\\,pow(2\\,floor(X*8/W)+8*floor(Y*4/H)))\\,220\\,30)\\,128)':cb=128:cr=128`
const beep = `aevalsrc='0.6*sin(2*PI*1000*t)*lt(mod(t\\,1)\\,0.04)':s=48000:d=${seconds}`
const x264 = (bframes: number, gop: number) => [
  '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-bf', String(bframes),
  ...(bframes ? ['-x264-params', 'b-pyramid=normal'] : []),
  '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0',
  '-c:a', 'aac', '-b:a', '64k', '-metadata:s:a:0', 'language=eng',
]
// Generated inputs can be reused across runs (LANTERN_FIXTURE_MEDIA, a task-owned directory).
const mediaRoot = process.env.LANTERN_FIXTURE_MEDIA ? resolve(process.env.LANTERN_FIXTURE_MEDIA) : join(root, 'media')
const exists = (path: string) => readFile(path).then(() => true, () => false)
async function hls(name: string, bframes: number, fmp4: boolean) {
  const dir = join(mediaRoot, `${name}-${seconds}`)
  if (!(await exists(join(dir, 'index.m3u8')))) await encodeHls(dir, bframes, fmp4)
  return readHls(dir, fmp4)
}
async function encodeHls(dir: string, bframes: number, fmp4: boolean) {
  await rm(dir, { recursive: true, force: true })
  await mkdir(join(dir, 'part'), { recursive: true })
  const part = join(dir, 'part')
  await run('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', picture('320x240'), '-f', 'lavfi', '-i', beep,
    '-map', '0:v', '-map', '1:a', ...x264(bframes, FPS),
    '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
    ...(fmp4 ? ['-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4'] : []),
    '-hls_segment_filename', join(part, fmp4 ? 'seg%05d.m4s' : 'seg%05d.ts'), join(part, 'index.m3u8'),
  ], { maxBuffer: 16 * 1048576 })
  // Published only when complete.
  await run('sh', ['-c', 'mv "$0"/* "$1"/ && rmdir "$0"', part, dir])
}
async function readHls(dir: string, fmp4: boolean) {
  const index = await readFile(join(dir, 'index.m3u8'), 'utf8')
  const durations: number[] = [], names: string[] = []
  for (const line of index.split('\n')) {
    if (line.startsWith('#EXTINF:')) durations.push(Number.parseFloat(line.slice(8)))
    else if (line && !line.startsWith('#')) names.push(line.trim())
  }
  const segments = await Promise.all(names.map((n) => readFile(join(dir, n))))
  const init = fmp4 ? await readFile(join(dir, 'init.mp4')) : undefined
  return { segments, durations, init, fps: { num: FPS, den: 1 }, beepFrames: FPS }
}
await mkdir(mediaRoot, { recursive: true })
// 320x180 native sources keep a single adaptive rung (the ladder only adds rungs below the
// source height): an ABR switch between rungs leaves a stale crop on the emulator's goldfish
// decoder display, which would corrupt screenshot frame identity (it is not a playback fault).
const rawPath = join(mediaRoot, `native3-${seconds}.ts`)
const [, plain, reorder, fragmented] = await Promise.all([
  // Native sources carry two audio languages (eng beeps, por a steady 660 Hz tone).
  exists(rawPath).then((ready) => ready || run('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', picture('320x180'), '-f', 'lavfi', '-i', beep,
    '-f', 'lavfi', '-i', `sine=frequency=660:sample_rate=48000:duration=${seconds}`,
    '-map', '0:v', '-map', '1:a', '-map', '2:a', ...x264(0, 2 * FPS), '-metadata:s:a:1', 'language=por',
    '-f', 'mpegts', '-y', rawPath + '.part',
  ]).then(() => run('mv', [rawPath + '.part', rawPath]))),
  hls('plain', 0, false),
  hls('reorder', 2, false),
  hls('fragmented', 2, true),
])
const raw = await readFile(rawPath)

// ------------------------------------------------------------- providers
const providers = {
  plain: await rollingProvider(t as never, { media: plain, speed: 1, window: 6 }),
  reorder: await rollingProvider(t as never, { media: reorder, speed: 1, window: 6 }),
  fragmented: await fmp4Provider(t as never, { media: fragmented as never, speed: 1, window: 6 }),
}
const rawConnections: { channel: string; opened: number; closed: number | null }[] = []
const started = Date.now()
const source = createServer((req, res) => {
  const path = new URL(req.url!, 'http://source').pathname
  if (path === '/channels.m3u') {
    res.setHeader('Content-Type', 'text/plain')
    res.end(
      '#EXTM3U\n' +
        `#EXTINF:-1 tvg-id="native-one" group-title="Fixture",Native One\nhttp://127.0.0.1:${sourcePort}/native-one.ts\n` +
        `#EXTINF:-1 tvg-id="native-two" group-title="Fixture",Native Two\nhttp://127.0.0.1:${sourcePort}/native-two.ts\n` +
        `#EXTINF:-1 tvg-id="provider-plain" group-title="Fixture",Provider Plain\n${providers.plain.root()}\n` +
        `#EXTINF:-1 tvg-id="provider-reorder" group-title="Fixture",Provider Reorder\n${providers.reorder.root()}\n` +
        `#EXTINF:-1 tvg-id="provider-fragmented" group-title="Fixture",Provider Fragmented\n${providers.fragmented.root()}\n`,
    )
    return
  }
  const m = /^\/(native-one|native-two)\.ts$/.exec(path)
  if (!m) {
    res.statusCode = 404
    res.end()
    return
  }
  const record = { channel: m[1], opened: Date.now() - started, closed: null as number | null }
  rawConnections.push(record)
  res.setHeader('Content-Type', 'video/mp2t')
  // Real time from this connection's own start (frame N plays at N/25 s), after a short burst.
  const perTick = Math.ceil(raw.length / seconds / 10 / 188) * 188
  let offset = perTick * 20
  res.write(raw.subarray(0, offset))
  const timer = setInterval(() => {
    if (offset >= raw.length) {
      clearInterval(timer)
      res.end()
      return
    }
    res.write(raw.subarray(offset, offset + perTick))
    offset += perTick
  }, 100)
  res.once('close', () => {
    clearInterval(timer)
    record.closed = Date.now() - started
  })
})
await new Promise<void>((r) => source.listen(0, '127.0.0.1', r))
const sourcePort = (source.address() as { port: number }).port

// ----------------------------------------------------------------- store
const store = new Store(join(root, 'lantern.sqlite'), { demo: false })
cleanups.push(() => store.close())
const account = await createAccount(store, 'timeshift-owner', password, 'Household')
const ownerId = String(store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', account)!.id)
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
store.options.iptvAllowedOrigins = [providers.plain.origin, providers.reorder.origin, providers.fragmented.origin]
store.options.iptvCacheRoot = join(root, 'live-cache')
store.options.iptvCacheBytes = 2048 * 1048576
store.options.iptvTuners = 2
store.options.iptvTimeshiftMinutes = process.env.LANTERN_FIXTURE_TIMESHIFT_MINUTES ?? '2'
store.options.recordingsRoot = join(root, 'archive')
await refreshTv(store, true)
const owner = (await import(join(repo, 'src/server/domain.ts'))).active(store, webDevice)
const channels: Record<string, string> = {}
for (const c of (await tvGuide(store, owner)).channels) {
  channels[c.name] = c.id
  classifyChannel(store, owner, c.id, 6)
}

// ------------------------------------------------------------------ front
type Event = { t: number; method: string; path: string; status: number; view?: string; native?: string; kind: string }
const events: Event[] = []
const leases = new Map<string, { channel: string; started: number; released: number | null; heartbeats: number }>()
const views: { t: number; id: string; lease: string; reply: unknown; request: unknown }[] = []
let captured = 0
let faults: { match: RegExp; status: number; remaining: number }[] = []
let delays: { match: RegExp; ms: number; remaining: number; after: boolean }[] = []
const kindOf = (method: string, path: string, query: URLSearchParams) => {
  if (/^\/api\/tv\/playback\//.test(path)) return 'lease-start'
  if (/^\/api\/tv\/session\//.test(path)) return method === 'DELETE' ? 'lease-release' : 'heartbeat'
  if (/^\/api\/tv\/timeshift\//.test(path)) return `timeshift-${method.toLowerCase()}`
  if (/^\/api\/tv\/stream\//.test(path)) return query.has('view') ? 'view-media' : 'live-media'
  if (/progress|history|watched/.test(path)) return 'progress'
  return 'other'
}
async function front(req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const url = new URL(`http://${req.headers.host ?? '127.0.0.1'}${req.url}`)
  const path = url.pathname, method = req.method ?? 'GET'
  const kind = kindOf(method, path, url.searchParams)
  // `after` delays only the reply: the server has already acted (a late grant).
  const delay = delays.find((d) => d.remaining > 0 && d.match.test(`${method} ${path}`))
  if (delay) delay.remaining--
  if (delay && !delay.after) await new Promise((r) => setTimeout(r, delay.ms))
  const fault = faults.find((f) => f.remaining > 0 && f.match.test(`${method} ${path}`))
  if (fault) {
    fault.remaining--
    events.push({ t: Date.now() - started, method, path, status: fault.status, kind: `injected-${kind}` })
    res.statusCode = fault.status
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ error: 'Injected test refusal.' }))
    return
  }
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
  const abort = new AbortController()
  res.once('close', () => abort.abort())
  const body = ['GET', 'HEAD'].includes(method) || !chunks.length ? undefined : Buffer.concat(chunks)
  const response: Response = await handleRequest(store, new Request(url, { method, headers, body, signal: abort.signal }))
  const event: Event = { t: Date.now() - started, method, path, status: response.status, kind }
  const view = url.searchParams.get('view'), native = url.searchParams.get('native')
  if (view) event.view = view.slice(0, 8)
  if (native) event.native = native
  events.push(event)
  if (response.status === 200 && kind === 'lease-start') {
    const lease = (await response.clone().json()) as { id: string; channelId: string }
    leases.set(lease.id, { channel: lease.channelId, started: event.t, released: null, heartbeats: 0 })
  }
  const leaseId = /^\/api\/tv\/(?:session|timeshift)\/([a-f0-9]{32})$/.exec(path)?.[1]
  if (leaseId && leases.has(leaseId)) {
    const l = leases.get(leaseId)!
    if (kind === 'heartbeat' && response.status === 200) l.heartbeats++
    if (kind === 'lease-release' && response.status === 200) l.released ??= event.t
  }
  if (kind === 'timeshift-post' && response.status === 200) {
    const reply = await response.clone().json()
    views.push({ t: event.t, id: reply.id, lease: leaseId!, reply, request: body ? JSON.parse(body.toString()) : null })
  }
  if (delay?.after) {
    await new Promise((r) => setTimeout(r, delay.ms))
    events.push({ t: Date.now() - started, method, path, status: response.status, kind: `${kind}-reply-delivered` })
  }
  res.statusCode = response.status
  response.headers.forEach((value, key) => res.setHeader(key, value))
  if (!response.body || method === 'HEAD') return void res.end()
  if (kind === 'view-media' && response.status === 200 && view && captured < 400 * 1048576) {
    // Keep exactly the bytes served to the app for FFmpeg decoding by the harness.
    const bytes = Buffer.from(await response.arrayBuffer())
    captured += bytes.length
    const dir = join(capture, view.slice(0, 8))
    await mkdir(dir, { recursive: true })
    // The snapshot's own URL (no `native`) is its top-level playlist: master or media.
    await writeFile(join(dir, native ? native.replace(/[^a-z0-9.-]/gi, '_') : 'top.m3u8'), bytes)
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
  store.all("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%progress%' OR name LIKE '%history%' OR name LIKE '%watch%')").map((r: { name: string }) => r.name)
function state() {
  const manager = liveManager(store)
  const slots = [...manager.slots.values()]
  return {
    now: Date.now() - started,
    progressRows: Object.fromEntries(tables().map((name: string) => [name, Number(store.one(`SELECT COUNT(*) n FROM "${name}"`)!.n)])),
    liveViewers: manager.stats().viewers,
    sessions: manager.sessions.size,
    slots: slots.map((s) => ({ viewers: s.viewers.size, transport: !!s.transport, archive: !!s.archive, provider: !!s.provider })),
    rawConnections: rawConnections.slice(),
    providerHits: Object.fromEntries(Object.entries(providers).map(([k, p]) => [k, { segments: p.state.segmentRequests.length, playlists: [...p.state.hits.entries()].filter(([path]) => path.endsWith('.m3u8')).reduce((a, [, n]) => a + n, 0) }])),
    nativeDevices: Number(store.one('SELECT COUNT(*) n FROM native_devices')!.n),
    recordings: store.all('SELECT state FROM dvr_recordings').map((r: { state: string }) => r.state),
  }
}

out({ ready: true, port, channels, capture, owner: ownerId, seconds })

async function shutdown(code = 0) {
  server.closeAllConnections()
  source.closeAllConnections()
  await new Promise<void>((r) => server.close(() => r()))
  await new Promise<void>((r) => source.close(() => r()))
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
        out({ ok: true, leases: [...leases.entries()].map(([id, l]) => ({ id: id.slice(0, 8), ...l })) })
        break
      case 'views':
        out({ ok: true, views: views.map((v) => ({ t: v.t, id: v.id.slice(0, 8), lease: v.lease.slice(0, 8), request: v.request, reply: { ...(v.reply as object), id: undefined, streamUrl: undefined } })) })
        break
      case 'mode':
        store.options.iptvVideoMode = c.value === 'copy' ? 'copy' : undefined
        out({ ok: true })
        break
      case 'setting':
        store.options.iptvTimeshiftMinutes = c.minutes == null ? undefined : String(c.minutes)
        out({ ok: true })
        break
      case 'tuners':
        store.options.iptvTuners = Number(c.value)
        out({ ok: true })
        break
      case 'restrict':
        store.run('UPDATE profiles SET age_limit=? WHERE id=?', c.ageLimit ?? null, ownerId)
        out({ ok: true })
        break
      case 'release-leases': {
        const manager = liveManager(store)
        const ids = [...manager.sessions.keys()]
        for (const token of ids) manager.release(token)
        out({ ok: true, released: ids.length })
        break
      }
      case 'fault':
        faults.push({ match: new RegExp(String(c.match)), status: Number(c.status), remaining: Number(c.count ?? 1) })
        out({ ok: true })
        break
      case 'delay':
        delays.push({ match: new RegExp(String(c.match)), ms: Number(c.ms), remaining: Number(c.count ?? 1), after: c.after === true })
        out({ ok: true })
        break
      case 'record': {
        const r = await web('POST', `recordings/${channels[String(c.channel)]}/schedule`, { durationSeconds: Number(c.seconds ?? 20) })
        out({ ok: r.status === 201, status: r.status })
        break
      }
      case 'policy': {
        const status = await web('GET', 'manage/tuner-policy')
        const revision = status.data?.policy?.revision
        if (c.mode === 'share') {
          const r = await web('POST', 'manage/tuner-policy/disable', { expectedRevision: revision })
          out({ ok: r.status === 200, status: r.status })
          break
        }
        const preview = await web('POST', 'manage/tuner-policy/previews', {
          mode: String(c.mode),
          leadSeconds: Number(c.leadSeconds ?? 0),
          expectedRevision: revision,
        })
        const r =
          preview.status === 201
            ? await web('POST', `manage/tuner-policy/previews/${preview.data.id}/confirm`, { digest: preview.data.digest, acknowledge: true })
            : preview
        out({ ok: r.status === 200, status: r.status })
        break
      }
      case 'switch-native-profile': {
        // Another active profile on the native device itself (as from another session).
        const rows = store.all('SELECT device_token FROM native_devices')
        for (const row of rows) await selectProfile(store, String(row.device_token), String(c.profile ?? 'kids'))
        out({ ok: true, switched: rows.length })
        break
      }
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
