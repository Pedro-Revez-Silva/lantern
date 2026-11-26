import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv, recordingConfigurationKey, recordingSourceKey } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { LiveCache, TransportOutput, language } from '../src/server/tv-transport.ts'
import {
  avcCodec,
  copyMaster,
  copyPlan,
  declaredBandwidth,
  extradataBytes,
  liveModeFingerprint,
  liveVideoMode,
  type LiveRemuxOptions,
} from '../src/server/tv-remux.ts'
import { recordingDetails } from '../src/server/dvr.ts'
import { Store, digest, type StoreOptions } from '../src/server/store.ts'

const run = promisify(execFile)
let root: string
const media: Record<string, Buffer> = {}
const paths: Record<string, string> = {}
const lavfi = (spec: string) => ['-f', 'lavfi', '-i', spec]
async function encode(name: string, args: string[]) {
  const path = join(root, `${name}.ts`)
  await run('ffmpeg', ['-v', 'error', ...args, '-f', 'mpegts', path], { maxBuffer: 1 << 20 })
  paths[name] = path
  media[name] = await readFile(path)
}
const x264 = (gop: number, extra: string[] = []) => [
  '-c:v',
  'libx264',
  '-preset',
  'veryfast',
  '-profile:v',
  'high',
  '-bf',
  '2',
  '-crf',
  '30',
  '-threads',
  '2',
  '-g',
  String(gop),
  '-keyint_min',
  String(gop),
  '-sc_threshold',
  '0',
  ...extra,
]
before(async () => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  root = await mkdtemp(join(base, 'tv-remux-source-'))
  // Nontrivial source: moving test pattern plus temporal noise, High profile
  // with B-frames, a 3-second GOP, and three distinct AAC-LC tracks (English,
  // generic Portuguese, Portuguese audio description in stereo).
  const tones = (d: number) => [
    ...lavfi(`sine=frequency=440:sample_rate=48000:duration=${d}`),
    ...lavfi(`sine=frequency=880:sample_rate=48000:duration=${d}`),
    ...lavfi(`sine=frequency=660:sample_rate=48000:duration=${d}`),
  ]
  const audio = [
    '-map',
    '1:a',
    '-map',
    '2:a',
    '-map',
    '3:a',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-ac:a:2',
    '2',
    '-metadata:s:a:0',
    'language=eng',
    '-metadata:s:a:1',
    'language=por',
    '-metadata:s:a:2',
    'language=por',
    '-disposition:a:2',
    'visual_impaired',
  ]
  await Promise.all([
    encode('h264', [
      ...lavfi('testsrc2=s=1280x720:r=24:d=36'),
      ...tones(36),
      '-vf',
      'noise=alls=12:allf=t',
      '-map',
      '0:v',
      ...audio,
      ...x264(72),
    ]),
    encode('hevc', [
      ...lavfi('testsrc2=s=640x360:r=24:d=10'),
      ...lavfi('sine=frequency=440:sample_rate=48000:duration=10'),
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx265',
      '-preset',
      'ultrafast',
      '-x265-params',
      'log-level=error',
      '-g',
      '48',
      '-c:a',
      'aac',
    ]),
    encode('interlaced', [
      ...lavfi('testsrc2=s=720x576:r=25:d=6'),
      ...lavfi('sine=frequency=440:sample_rate=48000:duration=6'),
      '-map',
      '0:v',
      '-map',
      '1:a',
      ...x264(50, ['-flags', '+ildct+ilme', '-x264-params', 'tff=1']),
      '-c:a',
      'aac',
    ]),
    encode('mp2', [
      ...lavfi('testsrc2=s=640x360:r=24:d=6'),
      ...lavfi('sine=frequency=440:sample_rate=48000:duration=6'),
      '-map',
      '0:v',
      '-map',
      '1:a',
      ...x264(48),
      '-c:a',
      'mp2',
    ]),
    encode('hdr', [
      ...lavfi('testsrc2=s=640x360:r=24:d=6'),
      '-map',
      '0:v',
      ...x264(48, [
        '-color_primaries',
        'bt2020',
        '-color_trc',
        'smpte2084',
        '-colorspace',
        'bt2020nc',
      ]),
    ]),
    encode('longgop', [...lavfi('testsrc2=s=640x360:r=24:d=30'), '-map', '0:v', ...x264(288)]),
  ])
})
after(() => rm(root, { recursive: true, force: true }))

const setMode = (store: Store, mode: string | undefined) => {
  ;(store.options as StoreOptions & LiveRemuxOptions).iptvVideoMode = mode
}
const apiPath = (path: string) => (path.startsWith('/api/') ? path.slice(5) : path)
const wait = async (check: () => boolean | Promise<boolean>, timeout = 8000) => {
  const until = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > until) assert.fail('Timed out waiting for live state')
    await new Promise((r) => setTimeout(r, 25))
  }
}

/** A raw TS provider owned by this test, with controllable header/stream timing. */
async function provider(t: Parameters<typeof tvFixture>[0]) {
  const state = {
    data: media.h264,
    requests: 0,
    active: 0,
    peak: 0,
    hold: null as Promise<void> | null,
    started: null as (() => void) | null,
    interval: 30,
  }
  const server = createServer(async (req, res) => {
    if (!['/live.ts', '/live'].includes(new URL(req.url!, 'http://x').pathname)) {
      res.statusCode = 404
      res.end()
      return
    }
    state.requests++
    state.active++
    state.peak = Math.max(state.peak, state.active)
    let timer: ReturnType<typeof setInterval> | undefined
    res.once('close', () => {
      clearInterval(timer)
      state.active--
    })
    await state.hold
    if (res.destroyed) return
    res.setHeader('Content-Type', 'video/mp2t')
    const data = state.data
    let offset = 0
    const send = () => {
      if (offset >= data.length) {
        clearInterval(timer)
        res.end()
        return
      }
      res.write(data.subarray(offset, offset + 188 * 128))
      offset += 188 * 128
    }
    send()
    state.started?.()
    timer = setInterval(send, state.interval)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  })
  return { state, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
}
async function remuxFixture(
  t: Parameters<typeof tvFixture>[0],
  mode: string | undefined,
  path = '/live.ts',
  persistent = false,
) {
  const f = await tvFixture(t, persistent)
  const p = await provider(t)
  f.store.options.iptvGuide = undefined
  f.store.options.iptvAllowedOrigins = [p.origin]
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvTuners = 1
  // Same guide id and name, so this is the fixture's already-classified channel.
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="playlist-family" group-title="Family",Family fixture\n${p.origin}${path}`
  setMode(f.store, mode)
  await refreshTv(f.store, true)
  assert.ok(
    f.store.one('SELECT id FROM tv_channels WHERE id=? AND present=1', f.channel.id),
    'the provider channel keeps its identity',
  )
  const open = async () => {
    const r = await f.request(`tv/playback/${f.channel.id}`, 'POST')
    const response = await handleRequest(f.store, r)
    assert.equal(response.status, 200, await response.clone().text())
    return (await response.json()) as { id: string; streamUrl: string }
  }
  const get = (path: string, method = 'GET') =>
    handleRequest(f.store, f.request(apiPath(path), method))
  return { ...f, provider: p.state, origin: p.origin, open, get }
}
const lines = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))
/** Per-packet MD5 of one elementary stream, with access unit delimiters removed. */
async function packets(path: string, stream: string) {
  const { stdout } = await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-map',
      `0:${stream}`,
      '-c',
      'copy',
      ...(stream.startsWith('v') ? ['-bsf:v', 'filter_units=remove_types=9'] : []),
      '-f',
      'framemd5',
      '-',
    ],
    { maxBuffer: 64 << 20 },
  )
  return stdout
    .split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(',')[5].trim())
}
const sourcePackets = new Map<string, Promise<string[]>>()
const fromSource = (name: string, stream: string) => {
  const key = `${name}:${stream}`
  if (!sourcePackets.has(key)) sourcePackets.set(key, packets(paths[name], stream))
  return sourcePackets.get(key)!
}
/** True when `part` occurs contiguously, in order, inside `whole`. */
function contiguous(whole: string[], part: string[]) {
  if (!part.length) return false
  for (let i = whole.indexOf(part[0]); i >= 0; i = whole.indexOf(part[0], i + 1))
    if (part.every((p, j) => whole[i + j] === p)) return true
  return false
}
async function save(f: { root: string }, name: string, response: Response) {
  assert.equal(response.status, 200)
  const path = join(f.root, name)
  await writeFile(path, Buffer.from(await response.arrayBuffer()))
  return path
}
async function ffprobe(path: string, extra: string[] = []) {
  return JSON.parse(
    (
      await run('ffprobe', ['-v', 'error', '-show_streams', ...extra, '-of', 'json', path], {
        maxBuffer: 16 << 20,
      })
    ).stdout,
  )
}

test('the configured video mode is exact, defaults to adaptive and only changes fingerprints when not adaptive', () => {
  const store = new Store(':memory:', {})
  try {
    for (const value of [undefined, '', '  ', 'adaptive', ' adaptive ']) {
      setMode(store, value)
      assert.equal(liveVideoMode(store), 'adaptive')
      assert.equal(liveModeFingerprint(store), '')
    }
    setMode(store, 'copy')
    assert.equal(liveVideoMode(store), 'copy')
    assert.notEqual(liveModeFingerprint(store), '')
    const copy = liveModeFingerprint(store)
    for (const value of ['COPY', 'passthrough', 'remux', 'transcode']) {
      setMode(store, value)
      assert.throws(
        () => liveVideoMode(store),
        (e: any) => e.status === 503 && /adaptive or copy/.test(e.message),
      )
      assert.notEqual(liveModeFingerprint(store), copy)
      assert.notEqual(liveModeFingerprint(store), '')
    }
  } finally {
    store.close()
  }
})

test('copy validation accepts only the strict H.264/AAC-LC set and keeps every accepted track identity', () => {
  const extradata = '\n00000000: 0000 0001 6764 001f acd9 4050 05bb 0110  ....gd....@P....\n'
  const video = {
    index: 0,
    codec_type: 'video',
    codec_name: 'h264',
    profile: 'High',
    level: 31,
    pix_fmt: 'yuv420p',
    bits_per_raw_sample: '8',
    field_order: 'progressive',
    width: 1280,
    height: 720,
    sample_aspect_ratio: '1:1',
    avg_frame_rate: '25/1',
    r_frame_rate: '25/1',
    extradata,
  }
  const aac = (index: number, lang: string, disposition = {}) => ({
    index,
    codec_type: 'audio',
    codec_name: 'aac',
    profile: 'LC',
    sample_rate: '48000',
    channels: 2,
    tags: { language: lang },
    disposition,
  })
  assert.equal(avcCodec(extradataBytes(extradata)), 'avc1.64001f')
  const plan = copyPlan(
    [video, aac(1, 'por'), aac(2, 'por', { visual_impaired: 1 }), aac(3, 'pt-PT')],
    language,
  )
  assert.deepEqual(
    plan.audios.map((a) => [a.index, a.language, a.role]),
    [
      [1, 'pt', 'main'],
      [2, 'pt', 'description'],
      [3, 'pt-pt', 'main'],
    ],
  )
  const master = copyMaster(plan, 3_100_000, [130_000, 130_000, 130_000])
  assert.equal(master.match(/#EXT-X-STREAM-INF/g)?.length, 1)
  assert.match(
    master,
    /BANDWIDTH=4000000,RESOLUTION=1280x720,FRAME-RATE=25\.000,CODECS="avc1\.64001f,mp4a\.40\.2",AUDIO="group_audio"/,
  )
  assert.match(master, /NAME="audio_1",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="pt"/)
  assert.match(
    master,
    /NAME="Portuguese · audio description",DEFAULT=NO,AUTOSELECT=NO,LANGUAGE="pt",CHANNELS="2",CHARACTERISTICS="public\.accessibility\.describes-video",URI="stream2\.m3u8"/,
  )
  assert.match(master, /LANGUAGE="pt-pt",CHANNELS="2",URI="stream3\.m3u8"/)
  assert.ok(!/INDEPENDENT-SEGMENTS/.test(master))
  assert.equal(declaredBandwidth(2_000_001), 3_000_000)
  const rejects = (streams: object[], pattern: RegExp) =>
    assert.throws(
      () => copyPlan(streams as any, language),
      (e: any) => e.status === 502 && pattern.test(e.message) && /adaptive mode/.test(e.message),
    )
  rejects([{ ...video, codec_name: 'hevc' }], /only H\.264/)
  rejects([{ ...video, profile: 'High 10', pix_fmt: 'yuv420p10le' }], /profile/)
  rejects([{ ...video, pix_fmt: 'yuv420p10le' }], /8-bit/)
  rejects([{ ...video, pix_fmt: 'yuvj420p' }], /limited-range/)
  rejects([{ ...video, field_order: 'tt' }], /interlaced/)
  rejects([{ ...video, field_order: undefined }], /could not be confirmed/)
  rejects([{ ...video, color_transfer: 'arib-std-b67' }], /HDR/)
  rejects([{ ...video, color_primaries: 'bt2020' }], /HDR/)
  rejects([{ ...video, sample_aspect_ratio: '16:11' }], /anamorphic/)
  rejects([{ ...video, level: 52 }], /level/)
  rejects([{ ...video, avg_frame_rate: '25/1', r_frame_rate: '50/1' }], /frame rate/)
  rejects([{ ...video, extradata: undefined }], /parameter sets/)
  rejects([video, { ...video, index: 1 }], /more than one video/)
  rejects([video, { ...aac(1, 'eng'), codec_name: 'mp2', profile: undefined }], /AAC-LC/)
  rejects([video, { ...aac(1, 'eng'), profile: 'HE-AAC' }], /AAC-LC/)
  rejects([video, { ...aac(1, 'eng'), channels: 0 }], /channel layout/)
  rejects([video, ...Array.from({ length: 9 }, (_, i) => aac(i + 1, 'eng'))], /more than 8/)
})

test('copy mode serves the source H.264 and AAC packets bit for bit in one truthful source rung', async (t) => {
  const f = await remuxFixture(t, 'copy'),
    { store, provider } = f
  const first = await f.open(),
    second = await f.open()
  const [a, b] = await Promise.all([f.get(first.streamUrl), f.get(second.streamUrl)])
  assert.equal(a.status, 200, await a.clone().text())
  assert.equal(b.status, 200)
  const master = await a.text()
  assert.ok((await b.text()).includes(second.id))
  assert.equal(provider.requests, 1, 'two viewers share one ingest')
  assert.equal(provider.peak, 1)
  assert.equal(liveManager(store).stats().used, 1)
  assert.equal(master.match(/#EXT-X-STREAM-INF/g)?.length, 1, master)
  const inf = /#EXT-X-STREAM-INF:(.*)/.exec(master)![1]
  assert.match(inf, /RESOLUTION=1280x720/)
  assert.match(inf, /FRAME-RATE=24\.000/)
  assert.match(inf, /CODECS="avc1\.64001f,mp4a\.40\.2"/)
  const bandwidth = Number(/BANDWIDTH=(\d+)/.exec(inf)![1])
  assert.equal(bandwidth, declaredBandwidth(bandwidth))
  assert.ok(!/640x360|320x180/.test(master), 'no imaginary lower rungs')
  assert.ok(!master.includes('INDEPENDENT-SEGMENTS'))
  const audio = master.split('\n').filter((l) => l.startsWith('#EXT-X-MEDIA:TYPE=AUDIO'))
  assert.equal(audio.length, 3, 'every source audio track is kept')
  assert.match(audio[0], /NAME="audio_1",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="en"/)
  assert.match(audio[1], /NAME="audio_2",DEFAULT=NO,AUTOSELECT=YES,LANGUAGE="pt"/)
  assert.match(
    audio[2],
    /LANGUAGE="pt",CHANNELS="2",CHARACTERISTICS="public\.accessibility\.describes-video"/,
  )
  assert.ok(!/pt-PT/i.test(master))
  assert.ok(!master.includes(f.origin))
  const stats = liveManager(store).stats()
  assert.equal(stats.videoMode, 'copy')
  assert.equal(stats.channels[0].videoMode, 'copy')

  // Video: decoded dimensions/profile are the source's, and every packet is an
  // unmodified source packet in source order (a transcode cannot satisfy this).
  const videoUrl = lines(master).find((l) => l.includes('native=stream0.'))!
  const videoPlaylist = await (await f.get(videoUrl)).text()
  const durations = [...videoPlaylist.matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]))
  assert.ok(durations.length >= 1)
  for (const d of durations.slice(0, -1))
    assert.ok(Math.abs(d - 3) < 0.05, `source 3 s GOP, got ${d}`)
  const segments = lines(videoPlaylist).slice(0, 2)
  const source = await fromSource('h264', 'v:0')
  for (const [i, segment] of segments.entries()) {
    const path = await save(f, `copy-video-${i}.ts`, await f.get(segment))
    const probe = await ffprobe(path, ['-show_packets', '-read_intervals', '%+#1'])
    assert.equal(probe.streams.length, 1, 'video rendition carries only video')
    const v = probe.streams[0]
    assert.equal(v.codec_name, 'h264')
    assert.equal(v.profile, 'High')
    assert.equal(v.width, 1280)
    assert.equal(v.height, 720)
    assert.match(probe.packets[0].flags, /^K/, 'a segment starts at a source keyframe')
    const ours = await packets(path, 'v:0')
    assert.ok(ours.length >= 48, 'segment carries whole GOPs')
    assert.ok(contiguous(source, ours), 'video packets are byte-identical to the source')
    await run('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-'])
  }
  // Audio: each rendition is the matching source track's AAC, in source order.
  for (let i = 0; i < 3; i++) {
    const uri = /URI="([^"]+)"/.exec(audio[i])![1]
    const playlist = await (await f.get(uri)).text()
    const path = await save(f, `copy-audio-${i}.ts`, await f.get(lines(playlist)[0]))
    const probe = await ffprobe(path)
    assert.equal(probe.streams.length, 1)
    assert.equal(probe.streams[0].codec_name, 'aac')
    assert.equal(probe.streams[0].profile, 'LC')
    assert.equal(probe.streams[0].channels, i === 2 ? 2 : 1)
    const ours = await packets(path, 'a:0')
    assert.ok(contiguous(await fromSource('h264', `a:${i}`), ours), `audio ${i} copied`)
    for (const other of [0, 1, 2].filter((o) => o !== i))
      assert.ok(!contiguous(await fromSource('h264', `a:${other}`), ours), 'track identity kept')
  }

  // Quality caps: below the source height there is no smaller rung to offer.
  const low = await f.get(`${first.streamUrl}&cap=360`)
  assert.equal(low.status, 422)
  assert.match((await low.json()).error, /lowest available is 720p/)
  assert.equal((await f.get(`${videoUrl}&cap=480`)).status, 422, 'direct rung stays blocked')
  for (const cap of [720, 1080]) {
    const capped = await f.get(`${first.streamUrl}&cap=${cap}`)
    assert.equal(capped.status, 200)
    const text = await capped.text()
    assert.match(text, /RESOLUTION=1280x720/)
    assert.ok(lines(text).every((l) => l.includes(`cap=${cap}`)))
  }
  assert.equal(provider.requests, 1)

  // Cleanup: last lease stops ingest, FFmpeg and the generated directory.
  await handleRequest(store, f.request(`tv/session/${first.id}`, 'DELETE'))
  assert.equal((await f.get(second.streamUrl)).status, 200)
  await handleRequest(store, f.request(`tv/session/${second.id}`, 'DELETE'))
  await wait(() => liveManager(store).stats().used === 0)
  await wait(() => provider.active === 0)
  assert.deepEqual((await readdir(store.options.iptvCacheRoot!)).sort(), ['.lock', '.owner'])
})

test('the existing adaptive path is a real transcode ladder: the same packet proof fails', async (t) => {
  const f = await remuxFixture(t, 'adaptive')
  const opened = await f.open()
  const response = await f.get(opened.streamUrl)
  assert.equal(response.status, 200, await response.clone().text())
  const master = await response.text()
  assert.equal(master.match(/#EXT-X-STREAM-INF/g)?.length, 3)
  assert.match(master, /RESOLUTION=640x360/)
  assert.equal(liveManager(f.store).stats().channels[0].videoMode, 'adaptive')
  const playlist = await (
    await f.get(lines(master).find((l) => l.includes('native=stream0.'))!)
  ).text()
  const path = await save(f, 'adaptive.ts', await f.get(lines(playlist)[0]))
  const v = (await ffprobe(path)).streams.find((s: any) => s.codec_type === 'video')
  assert.equal(v.height, 720)
  const ours = await packets(path, 'v:0'),
    source = new Set(await fromSource('h264', 'v:0'))
  assert.ok(ours.length > 0)
  assert.equal(ours.filter((p) => source.has(p)).length, 0, 'transcoded packets differ')
  await handleRequest(f.store, f.request(`tv/session/${opened.id}`, 'DELETE'))
  await wait(() => f.provider.active === 0)
})

test('incompatible copy sources fail readably without transcoding; HEVC still plays when adaptive is chosen', async (t) => {
  const f = await remuxFixture(t, 'copy', '/live')
  const cases: [string, RegExp][] = [
    ['hevc', /video codec is hevc, and only H\.264/],
    ['interlaced', /interlaced/],
    ['mp2', /only AAC-LC/],
    ['hdr', /HDR/],
  ]
  for (const [name, pattern] of cases) {
    f.provider.data = media[name]
    const opened = await f.open()
    const response = await f.get(opened.streamUrl)
    assert.equal(response.status, 502, name)
    const { error } = await response.json()
    assert.match(error, pattern)
    assert.match(error, /copy mode/)
    assert.ok(!error.includes(f.origin))
    await handleRequest(f.store, f.request(`tv/session/${opened.id}`, 'DELETE'))
    await wait(() => liveManager(f.store).stats().used === 0)
    await wait(() => f.provider.active === 0)
    assert.deepEqual((await readdir(f.store.options.iptvCacheRoot!)).sort(), ['.lock', '.owner'])
  }
  // The operator explicitly selects adaptive: the HEVC source is transcoded.
  f.provider.data = media.hevc
  setMode(f.store, 'adaptive')
  const opened = await f.open()
  const response = await f.get(opened.streamUrl)
  assert.equal(response.status, 200, await response.clone().text())
  const master = await response.text()
  assert.match(master, /RESOLUTION=640x360/)
  assert.match(master, /RESOLUTION=320x180/)
  await handleRequest(f.store, f.request(`tv/session/${opened.id}`, 'DELETE'))
  await wait(() => f.provider.active === 0)
})

test('a source whose keyframes are too far apart is stopped within the startup bound', async (t) => {
  const f = await remuxFixture(t, 'copy')
  f.provider.data = media.longgop
  const opened = await f.open(),
    started = Date.now()
  const response = await f.get(opened.streamUrl)
  assert.equal(response.status, 502, await response.clone().text())
  assert.match((await response.json()).error, /keyframe interval exceeds 10 seconds/)
  assert.ok(Date.now() - started < 26000)
  await handleRequest(f.store, f.request(`tv/session/${opened.id}`, 'DELETE'))
  await wait(() => f.provider.active === 0)
  await wait(() => liveManager(f.store).stats().used === 0)
  assert.deepEqual((await readdir(f.store.options.iptvCacheRoot!)).sort(), ['.lock', '.owner'])
})

test('an invalid configured mode fails visibly for raw TS playback and never opens the provider', async (t) => {
  const f = await remuxFixture(t, 'passthrough')
  const start = await handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST'))
  assert.equal(start.status, 503)
  assert.match((await start.json()).error, /LANTERN_IPTV_VIDEO_MODE.*adaptive or copy/)
  const legacy = await f.get(`tv/stream/${f.channel.id}`)
  assert.equal(legacy.status, 503)
  assert.equal(f.provider.requests, 0)
  const stats = liveManager(f.store).stats()
  assert.equal(stats.videoMode, 'invalid')
  assert.match(stats.videoModeError!, /adaptive or copy/)
})

test('an extensionless TS channel with an invalid mode is closed after detection', async (t) => {
  const f = await remuxFixture(t, 'Copy', '/live')
  const opened = await f.open()
  const response = await f.get(opened.streamUrl)
  assert.equal(response.status, 503)
  assert.match((await response.json()).error, /adaptive or copy/)
  await wait(() => f.provider.active === 0)
  assert.equal(liveManager(f.store).stats().channels[0]?.mode ?? 'provider', 'provider')
})

test('a mode change during the provider network wait is never served by the old pipeline', async (t) => {
  const f = await remuxFixture(t, 'copy')
  let release!: () => void
  f.provider.hold = new Promise((r) => (release = r))
  const opened = await f.open()
  const pending = f.get(opened.streamUrl)
  await wait(() => f.provider.requests === 1)
  setMode(f.store, 'adaptive')
  release()
  const response = await pending
  assert.equal(response.status, 409, await response.clone().text())
  assert.match((await response.json()).error, /source changed/)
  await wait(() => f.provider.active === 0)
  // The old lease is bound to copy mode and cannot be revived.
  const touched = await handleRequest(f.store, f.request(`tv/session/${opened.id}`, 'POST'))
  assert.ok([403, 409, 410].includes(touched.status), String(touched.status))
  await wait(() => liveManager(f.store).stats().used === 0)
  f.provider.hold = null
  const fresh = await f.open()
  const master = await (await f.get(fresh.streamUrl)).text()
  assert.equal(master.match(/#EXT-X-STREAM-INF/g)?.length, 3, 'explicit adaptive choice applies')
  await handleRequest(f.store, f.request(`tv/session/${fresh.id}`, 'DELETE'))
  await wait(() => f.provider.active === 0)
})

test('a mode change while the source is being probed fails the transport before FFmpeg starts', async (t) => {
  const f = await tvFixture(t)
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  const cache = new LiveCache(f.store)
  t.after(() => cache.close())
  let mode: 'copy' | 'adaptive' = 'copy',
    pulls = 0
  const data = media.h264
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      // The first chunk passes the post-connect check; the change lands while
      // the probe prefix is still being collected.
      if (++pulls === 2) mode = 'adaptive'
      const offset = (pulls - 1) * 188 * 512
      if (offset >= data.length) controller.close()
      else controller.enqueue(data.subarray(offset, offset + 188 * 512))
    },
  })
  const output = new TransportOutput(
    cache,
    new AbortController(),
    async () => new Response(body, { headers: { 'Content-Type': 'video/mp2t' } }),
    { mode: 'copy', current: () => mode },
  )
  await assert.rejects(
    output.ready,
    (e: any) => e.status === 409 && /video mode changed/.test(e.message),
  )
  await output.close()
  assert.equal(output.plan, null, 'no copy pipeline was planned for a changed mode')
  assert.ok(pulls > 2, 'the change landed after connect, while the probe prefix was collected')
  assert.deepEqual((await readdir(f.store.options.iptvCacheRoot!)).sort(), ['.lock', '.owner'])
})

test('in-flight copy playback is released when the mode changes, freeing the one tuner', async (t) => {
  const f = await remuxFixture(t, 'copy')
  const opened = await f.open()
  assert.equal((await f.get(opened.streamUrl)).status, 200)
  assert.equal(liveManager(f.store).stats().channels[0].videoMode, 'copy')
  setMode(f.store, 'adaptive')
  const stale = await f.get(opened.streamUrl)
  assert.ok([403, 409].includes(stale.status), String(stale.status))
  liveManager(f.store).sweep()
  await wait(() => liveManager(f.store).stats().used === 0)
  await wait(() => f.provider.active === 0)
  const fresh = await f.open()
  const master = await f.get(fresh.streamUrl)
  assert.equal(master.status, 200)
  assert.equal(liveManager(f.store).stats().used, 1)
  assert.equal(liveManager(f.store).stats().channels[0].videoMode, 'adaptive')
  assert.equal(f.provider.requests, 2)
  await handleRequest(f.store, f.request(`tv/session/${fresh.id}`, 'DELETE'))
  await wait(() => f.provider.active === 0)
})

test('DVR source bindings include the video mode while adaptive keeps historical keys', async (t) => {
  const f = await remuxFixture(t, undefined)
  const adaptive = recordingConfigurationKey(f.store, f.channel.id),
    source = recordingSourceKey(f.store, f.channel.id)
  setMode(f.store, 'adaptive')
  assert.equal(recordingConfigurationKey(f.store, f.channel.id), adaptive)
  setMode(f.store, 'copy')
  assert.notEqual(recordingConfigurationKey(f.store, f.channel.id), adaptive)
  assert.notEqual(recordingSourceKey(f.store, f.channel.id), source)
  setMode(f.store, undefined)
  // Historical formula: sourceSignature + channel + origin, without a mode suffix.
  const signature = digest(
    JSON.stringify([
      f.store.options.iptvPlaylist,
      f.store.options.iptvGuide,
      f.store.options.iptvAllowedOrigins,
    ]),
  )
  assert.equal(adaptive, digest(`${signature}:${f.channel.id}:${f.origin}`))
})

test('a scheduled recording captures the remuxed source packets through the existing DVR APIs', async (t) => {
  const f = await remuxFixture(t, 'copy', '/live.ts', true)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const scheduled = await handleRequest(
    f.store,
    f.request(`recordings/${f.channel.id}/schedule`, 'POST', { durationSeconds: 10 }),
  )
  assert.equal(scheduled.status, 201, await scheduled.clone().text())
  const { id } = await scheduled.json()
  await wait(
    () =>
      ['complete', 'partial', 'failed', 'blocked'].includes(
        recordingDetails(f.store, f.owner, id).state,
      ),
    40000,
  )
  const saved = recordingDetails(f.store, f.owner, id)
  assert.ok(['complete', 'partial'].includes(saved.state), saved.message)
  assert.equal(f.provider.requests, 1)
  const master = await (await f.get(`recordings/${id}/master.m3u8`)).text()
  assert.equal(master.match(/#EXT-X-STREAM-INF/g)?.length, 1)
  assert.match(master, /RESOLUTION=1280x720/)
  assert.match(master, /CODECS="avc1\.64001f,mp4a\.40\.2"/)
  assert.equal(master.split('\n').filter((l) => l.startsWith('#EXT-X-MEDIA:')).length, 3)
  assert.match(master, /LANGUAGE="en"/)
  assert.ok(!/pt-PT/i.test(master))
  assert.match(master, /CHANNELS="2"/)
  assert.match(master, /CHARACTERISTICS="public\.accessibility\.describes-video"/)
  const track = lines(master)[0]
  const playlist = await (await f.get(track)).text()
  const path = await save(f, 'recorded.ts', await f.get(lines(playlist)[0]))
  assert.ok(contiguous(await fromSource('h264', 'v:0'), await packets(path, 'v:0')))
  await wait(() => liveManager(f.store).stats().used === 0)
  await wait(() => f.provider.active === 0)
})
