/**
 * Records real pause/rewind replies from the production handler for the
 * Android JVM contract tests (app/src/test/resources/contract/timeshift-*.json).
 *
 * Runs the real `handleRequest` over a SQLite store with a real FFmpeg native
 * pipeline (generated raw MPEG-TS), a rolling provider HLS channel with
 * B-frames (with and without the `clock=1` advertisement) and a normalized
 * fragmented-MP4 provider channel. Nothing real is contacted.
 *
 *   cd <task scratch> && node --experimental-strip-types <repo>/clients/android/fixtures/timeshift-samples.mts <out-dir>
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const repo = resolve(import.meta.dirname, '..', '..', '..')
const { tvFixture } = await import(join(repo, 'tests/helpers/tv.ts'))
const { handleRequest } = await import(join(repo, 'src/server/http.ts'))
const { refreshTv, classifyChannel } = await import(join(repo, 'src/server/tv.ts'))
const { selectProfile } = await import(join(repo, 'src/server/domain.ts'))
const { encodeRamp, rollingProvider } = await import(join(repo, 'tests/helpers/provider-hls-timeshift.ts'))
const { encodeFmp4, fmp4Provider } = await import(join(repo, 'tests/helpers/provider-fmp4.ts'))
const run = promisify(execFile)

const out = resolve(process.argv[2] ?? 'timeshift-samples')
await mkdir(out, { recursive: true })
const cleanups: (() => unknown)[] = []
const t = { after: (fn: () => unknown) => cleanups.push(fn) }
const written: string[] = []
const save = async (name: string, value: unknown) => {
  await writeFile(join(out, `timeshift-${name}.json`), JSON.stringify(value, null, 1) + '\n')
  written.push(name)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const api = (url: string) => (url.startsWith('/api/') ? url.slice(5) : url)

async function client(f: Awaited<ReturnType<typeof tvFixture>>) {
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const r = await handleRequest(f.store, f.request(api(path), method, body))
    const text = await r.text()
    return { status: r.status, body: text ? JSON.parse(text) : null }
  }
  const ok = async (path: string, method = 'GET', body?: unknown) => {
    const r = await call(path, method, body)
    if (r.status !== 200) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`)
    return r.body
  }
  const until = async (what: string, check: () => Promise<boolean>, ms = 90000) => {
    const end = Date.now() + ms
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
      await sleep(250)
    }
  }
  /** Media (playlists, segments): status only, never parsed as JSON. */
  const media = async (path: string) => {
    const r = await handleRequest(f.store, f.request(api(path), 'GET'))
    await r.arrayBuffer()
    return r.status
  }
  return { call, ok, until, media }
}

try {
  // ------------------------------------------------------------ native pipeline
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'android-timeshift-samples-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const ramp = join(dir, 'ramp.ts')
  await run('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', "color=c=gray:s=320x240:r=25:d=200,format=yuv420p,geq=lum='16+mod(floor(T),200)':cb=128:cr=128",
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=200',
    '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-g', '50',
    '-c:a', 'aac', '-b:a', '64k', '-metadata:s:a:0', 'language=eng', '-f', 'mpegts', ramp,
  ])
  {
    const f = await tvFixture(t)
    f.store.options.iptvGuide = undefined
    f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
    f.store.options.iptvTuners = 2
    f.store.options.iptvCacheBytes = 1024 * 1048576
    f.store.options.iptvTimeshiftMinutes = '1'
    f.state.root = '/raw.ts'
    f.state.raw = await readFile(ramp)
    await refreshTv(f.store, true)
    const c = await client(f)
    const channel = f.channel.id
    const start = await c.ok(`tv/playback/${channel}?clock=1`, 'POST', {})
    await save('native-start', start)
    // Ordinary live keeps flowing while the buffer fills.
    if ((await c.media(start.streamUrl)) !== 200) throw new Error('ordinary live did not start')
    await c.until('a 30-second window', async () => {
      const s = await c.ok(`tv/timeshift/${start.id}?clock=1`)
      return s.available && s.window && s.window.live - s.window.oldest >= 36
    })
    await save('native-status', await c.ok(`tv/timeshift/${start.id}?clock=1`))
    await save('native-heartbeat', await c.ok(`tv/session/${start.id}`, 'POST', {}))
    const behind = await c.ok(`tv/timeshift/${start.id}?clock=1`, 'POST', { behind: 6 })
    await save('native-view-behind', behind)
    await save('native-status-view', await c.ok(`tv/timeshift/${start.id}?clock=1`))
    const status = await c.ok(`tv/timeshift/${start.id}?clock=1`)
    await save('native-view-at', await c.ok(`tv/timeshift/${start.id}?clock=1`, 'POST', { at: status.window.live - 20.5 }))
    await save('native-view-oldest', await c.ok(`tv/timeshift/${start.id}?clock=1`, 'POST', { oldest: true }))
    await save('native-view-clamped', await c.ok(`tv/timeshift/${start.id}?clock=1`, 'POST', { at: status.window.live }))
    await save('native-delete', await c.ok(`tv/timeshift/${start.id}`, 'DELETE'))
    await save('native-refused-strict-body', await c.call(`tv/timeshift/${start.id}?clock=1`, 'POST', { at: 1, behind: 2 }))
    // A pruned point: the one-minute window moves past an early point.
    const early = (await c.ok(`tv/timeshift/${start.id}?clock=1`)).window.oldest
    await c.until('pruning past the early point', async () => {
      const s = await c.ok(`tv/timeshift/${start.id}?clock=1`)
      await c.ok(`tv/session/${start.id}`, 'POST', {})
      return s.window.oldest > early + 4
    }, 120000)
    await save('native-view-expired', await c.call(`tv/timeshift/${start.id}?clock=1`, 'POST', { at: early }))
    // Restricted: a content-limited profile on the same device keeps ordinary live only.
    await selectProfile(f.store, f.device, f.child.id)
    await save('native-status-restricted-other-profile', await c.call(`tv/timeshift/${start.id}?clock=1`))
    const child = await c.ok(`tv/playback/${channel}?clock=1`, 'POST', {})
    await save('native-start-restricted', child)
    await save('native-view-restricted', await c.call(`tv/timeshift/${child.id}?clock=1`, 'POST', { behind: 6 }))
    await c.ok(`tv/session/${child.id}`, 'DELETE')
    await selectProfile(f.store, f.device, f.owner.id)
    // A profile switch ended the earlier lease; a new one joins the same pipeline.
    await save('native-status-after-switch', await c.call(`tv/timeshift/${start.id}?clock=1`))
    const again = await c.ok(`tv/playback/${channel}?clock=1`, 'POST', {})
    await save('native-start-joined', again)
    // Turned off while running: the lease keeps ordinary live and loses its buffer.
    f.store.options.iptvTimeshiftMinutes = undefined
    await save('native-status-off', await c.ok(`tv/timeshift/${again.id}?clock=1`))
    await save('native-heartbeat-off', await c.ok(`tv/session/${again.id}`, 'POST', {}))
    await save('native-release', await c.ok(`tv/session/${again.id}`, 'DELETE'))
    await save('native-status-released', await c.call(`tv/timeshift/${again.id}?clock=1`))
  }
  // --------------------------------------------------- provider HLS with B-frames
  {
    const f = await tvFixture(t)
    const media = await encodeRamp({ seconds: 150, bframes: 2, frameIds: true })
    const provider = await rollingProvider(t as never, { media, speed: 3 })
    f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
    f.store.options.iptvCacheBytes = 512 * 1048576
    f.store.options.iptvTimeshiftMinutes = '1'
    f.store.options.iptvAllowedOrigins = [provider.origin]
    f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family",Reordered fixture\n${provider.root()}`
    await refreshTv(f.store, true)
    const channel = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
    classifyChannel(f.store, f.owner, channel, 6)
    const c = await client(f)
    const start = await c.ok(`tv/playback/${channel}?clock=1`, 'POST', {})
    if ((await c.media(start.streamUrl)) !== 200) throw new Error('ordinary live did not start')
    await save('bframes-start', start)
    await c.until('a B-frame window', async () => {
      const s = await c.ok(`tv/timeshift/${start.id}?clock=1`)
      return s.available && s.window && s.window.live - s.window.oldest >= 20
    })
    await save('bframes-status', await c.ok(`tv/timeshift/${start.id}?clock=1`))
    await save('bframes-view', await c.ok(`tv/timeshift/${start.id}?clock=1`, 'POST', { behind: 8 }))
    // A lease that never advertised the clock is told to update; its snapshots are refused.
    const legacy = await c.ok(`tv/playback/${channel}`, 'POST', {})
    await save('bframes-start-legacy', legacy)
    await save('bframes-status-legacy', await c.ok(`tv/timeshift/${legacy.id}`))
    await save('bframes-view-legacy', await c.call(`tv/timeshift/${legacy.id}`, 'POST', { behind: 8 }))
    await c.ok(`tv/session/${legacy.id}`, 'DELETE')
    await c.ok(`tv/session/${start.id}`, 'DELETE')
  }
  // ------------------------------------------------------- provider fMP4 (normalized)
  {
    const f = await tvFixture(t)
    const media = await encodeFmp4({ seconds: 150, bframes: 2 })
    const provider = await fmp4Provider(t as never, { media, speed: 3 })
    f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
    f.store.options.iptvCacheBytes = 512 * 1048576
    f.store.options.iptvTimeshiftMinutes = '1'
    f.store.options.iptvAllowedOrigins = [provider.origin]
    f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family",Fragmented fixture\n${provider.root()}`
    await refreshTv(f.store, true)
    const channel = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
    classifyChannel(f.store, f.owner, channel, 6)
    const c = await client(f)
    const start = await c.ok(`tv/playback/${channel}?clock=1`, 'POST', {})
    if ((await c.media(start.streamUrl)) !== 200) throw new Error('ordinary live did not start')
    await c.until('an fMP4 window', async () => {
      const s = await c.ok(`tv/timeshift/${start.id}?clock=1`)
      return s.available && s.window && s.window.live - s.window.oldest >= 20
    })
    await save('fmp4-status', await c.ok(`tv/timeshift/${start.id}?clock=1`))
    await save('fmp4-view', await c.ok(`tv/timeshift/${start.id}?clock=1`, 'POST', { behind: 8 }))
    await c.ok(`tv/session/${start.id}`, 'DELETE')
  }
  process.stdout.write(JSON.stringify({ ok: true, written }) + '\n')
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(e), written }) + '\n')
  process.exitCode = 1
} finally {
  for (const fn of cleanups.reverse()) await fn()
}
