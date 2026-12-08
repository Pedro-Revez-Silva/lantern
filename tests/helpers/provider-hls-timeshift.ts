/**
 * Synthetic rolling provider HLS for provider pause/rewind tests.
 *
 * Media is generated once with real FFmpeg: 320×240 at 25 fps, clear H.264
 * without B-frames and one independent IDR per second, luma
 * 16 + 2·(floor(t) mod 100) so a decoded frame proves which source second is
 * served, and one 48 kHz mono AAC-LC 440 Hz tone tagged `eng`. FFmpeg's HLS
 * muxer cuts one-second segments at the keyframes. A loopback server then
 * publishes a rolling media playlist (optionally behind a one-variant master)
 * on a virtual clock that may run faster than real time, with a nonzero
 * media sequence and per-sequence tokenized segment URIs that expire once
 * they leave the window. Nothing here contacts a real provider.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, unlink } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import type { TestContext } from 'node:test'
import { id } from '../../src/server/store.ts'
export const run = promisify(execFile)

export type Encoded = { segments: Buffer[]; durations: number[] }
export type EncodeOptions = {
  seconds?: number
  size?: string
  fps?: number
  gop?: number
  bframes?: number
  language?: string
  sampleRate?: number
  segment?: number
  /** Use the segment muxer and cut without keyframes. */
  breakKeyframes?: boolean
  audioTracks?: number
  /**
   * Draw each frame's own number as 16 black/white bands (bit k of the frame
   * number in band k: eight columns, two rows) instead of the per-second ramp.
   */
  frameIds?: boolean
  /** x264 open GOPs: segments then start at non-IDR recovery-point pictures. */
  openGop?: boolean
  /** Shift every output timestamp by this many seconds (`-output_ts_offset`). */
  tsOffset?: number
}
const base = () => resolve('.data/test-tmp')

/** Encode a ramp into HLS-ready MPEG-TS segments (cleaned up immediately). */
export async function encodeRamp(options: EncodeOptions = {}): Promise<Encoded> {
  const {
    seconds = 120,
    size = '320x240',
    fps = 25,
    gop = fps,
    bframes = 0,
    language = 'eng',
    sampleRate = 48000,
    segment = 1,
    breakKeyframes = false,
    audioTracks = 1,
    frameIds = false,
    openGop = false,
    tsOffset,
  } = options
  await mkdir(base(), { recursive: true })
  const dir = await mkdtemp(join(base(), 'provider-hls-timeshift-media-'))
  try {
    const audio: string[] = []
    for (let i = 0; i < audioTracks; i++)
      audio.push(
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=${440 + 440 * i}:sample_rate=${sampleRate}:duration=${seconds}`,
      )
    const maps = ['-map', '0:v']
    for (let i = 0; i < audioTracks; i++) maps.push('-map', `${i + 1}:a`)
    const tags: string[] = []
    for (let i = 0; i < audioTracks; i++)
      tags.push(`-metadata:s:a:${i}`, `language=${i ? 'por' : language}`)
    const common = [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      frameIds
        ? `color=c=gray:s=${size}:r=${fps}:d=${seconds},format=yuv420p,geq=lum='if(bitand(N\\,pow(2\\,floor(X*8/W)+8*floor(Y*2/H)))\\,220\\,30)':cb=128:cr=128`
        : `color=c=gray:s=${size}:r=${fps}:d=${seconds},format=yuv420p,geq=lum='16+2*mod(floor(T)\\,100)':cb=128:cr=128`,
      ...audio,
      ...maps,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-threads',
      '1',
      '-bf',
      String(bframes),
      '-g',
      String(gop),
      '-keyint_min',
      String(gop),
      '-sc_threshold',
      '0',
      ...(openGop ? ['-x264-params', 'open-gop=1'] : []),
      ...(tsOffset != null ? ['-output_ts_offset', String(tsOffset)] : []),
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      ...tags,
    ]
    if (breakKeyframes)
      await run('ffmpeg', [
        ...common,
        '-f',
        'segment',
        '-segment_time',
        String(segment),
        '-break_non_keyframes',
        '1',
        '-segment_list',
        join(dir, 'index.m3u8'),
        '-segment_list_type',
        'hls',
        join(dir, 'seg%05d.ts'),
      ])
    else
      await run('ffmpeg', [
        ...common,
        '-f',
        'hls',
        '-hls_time',
        String(segment),
        '-hls_list_size',
        '0',
        '-hls_segment_filename',
        join(dir, 'seg%05d.ts'),
        join(dir, 'index.m3u8'),
      ])
    const index = await readFile(join(dir, 'index.m3u8'), 'utf8')
    const durations: number[] = [],
      names: string[] = []
    for (const line of index.split('\n')) {
      if (line.startsWith('#EXTINF:')) durations.push(Number.parseFloat(line.slice(8)))
      else if (line && !line.startsWith('#')) names.push(line.trim())
    }
    const segments = await Promise.all(names.map((n) => readFile(join(dir, n))))
    return { segments, durations }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export type SegmentHook = (
  n: number,
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer,
) => boolean | Promise<boolean>
export type RollingOptions = {
  media: Encoded
  /** Virtual seconds per real second. */
  speed?: number
  /** First media sequence number. */
  sequence?: number
  /** Entries per playlist. */
  window?: number
  /** Serve a one-variant master at the channel root. */
  master?: boolean | ((origin: string) => string)
  paced?: boolean
}
/**
 * Loopback rolling provider. The channel root is `/live/index.m3u8` (media)
 * or `/live/master.m3u8` (master → `/live/media.m3u8`).
 */
export async function rollingProvider(t: TestContext, options: RollingOptions) {
  const state = {
    media: options.media,
    speed: options.speed ?? 1,
    sequence: options.sequence ?? 1000,
    window: options.window ?? 6,
    paced: options.paced ?? false,
    highest: -1,
    started: Date.now(),
    /** Virtual offset in segments; frozen by `pause()`. */
    frozen: null as number | null,
    hits: new Map<string, number>(),
    segmentRequests: [] as number[],
    playlist: null as null | ((text: string, newest: number) => string),
    /** Awaited before any playlist response (media or master). */
    beforePlaylist: null as null | ((path: string) => Promise<void>),
    masterText: null as null | string,
    segment: null as null | SegmentHook,
    /** Optional synthetic resource routes (for example transient encryption keys). */
    resource: null as
      null | ((req: IncomingMessage, res: ServerResponse) => boolean | Promise<boolean>),
    headers: {} as Record<string, string>,
    /** Sequence offset added to served numbers (a sequence reset). */
    shift: 0,
    /** Served segment content for virtual index n (default: media n). */
    content: (n: number) => state.media.segments[n],
  }
  const newest = () => {
    if (state.frozen != null) return state.frozen
    const elapsed = ((Date.now() - state.started) / 1000) * state.speed
    // Durations are 1 s; the first segment is complete after its duration.
    const clock = Math.min(state.media.segments.length - 1, Math.max(0, Math.floor(elapsed)))
    return state.paced && state.highest >= 0
      ? Math.min(clock, state.highest + Math.max(1, state.window - 1))
      : clock
  }
  const token = (n: number) => `public-${(n * 7919) % 100003}`
  const mediaText = () => {
    const last = newest(),
      first = Math.max(0, last - state.window + 1)
    let text = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${state.sequence + first + state.shift}\n`
    for (let n = first; n <= last; n++)
      text += `#EXTINF:${state.media.durations[n].toFixed(6)},\n/seg/${n}.ts?token=${token(n)}\n`
    return state.playlist ? state.playlist(text, last) : text
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://provider')
    const path = url.pathname
    state.hits.set(path, (state.hits.get(path) ?? 0) + 1)
    if (state.resource && (await state.resource(req, res))) return
    const send = (type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': String(Buffer.byteLength(body)),
        ...extra,
      })
      res.end(body)
    }
    if (path.endsWith('.m3u8')) await state.beforePlaylist?.(path)
    if (path === '/live/master.m3u8')
      return send(
        'application/vnd.apple.mpegurl',
        state.masterText ??
          '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240,CODECS="avc1.42c00d,mp4a.40.2",FRAME-RATE=25.000\nmedia.m3u8?token=public-variant\n',
      )
    if (path === '/live/index.m3u8' || path === '/live/media.m3u8')
      return send('application/vnd.apple.mpegurl', mediaText())
    const m = /^\/seg\/(\d+)\.ts$/.exec(path)
    if (m) {
      const n = Number(m[1]),
        last = newest()
      state.segmentRequests.push(n)
      const body = state.content(n)
      // Old tokens expire once the segment has left the window (plus slack).
      if (
        !body ||
        n > last ||
        n < last - state.window - 2 ||
        url.searchParams.get('token') !== token(n)
      ) {
        res.statusCode = 404
        res.end()
        return
      }
      state.highest = Math.max(state.highest, n)
      if (state.segment && (await state.segment(n, req, res, body))) return
      return send('video/mp2t', body, state.headers)
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  })
  return {
    state,
    origin,
    newest,
    pause: () => (state.frozen = newest()),
    resume: () => {
      const at = state.frozen ?? newest()
      state.frozen = null
      state.started = Date.now() - (at / state.speed) * 1000
    },
    root: (master = !!options.master) =>
      master
        ? `${origin}/live/master.m3u8?token=public-root`
        : `${origin}/live/index.m3u8?token=public-root`,
  }
}

/** Mean luma of the first decoded frame, and decoded audio facts, of a TS body. */
export async function decode(bytes: Buffer) {
  await mkdir(base(), { recursive: true })
  const file = join(base(), `provider-hls-timeshift-probe-${id()}.ts`)
  await writeFile(file, bytes)
  try {
    const [{ stdout: luma }, { stdout: streams }] = await Promise.all([
      run('ffprobe', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `movie=${file},signalstats`,
        '-read_intervals',
        '%+#1',
        '-show_entries',
        'frame_tags=lavfi.signalstats.YAVG',
        '-of',
        'csv=p=0',
      ]),
      run('ffprobe', [
        '-v',
        'error',
        '-count_frames',
        '-show_entries',
        'stream=codec_type,codec_name,profile,width,height,nb_read_frames,sample_rate:stream_tags=language',
        '-of',
        'json',
        file,
      ]),
    ])
    const parsed = JSON.parse(streams).streams as Record<string, unknown>[]
    return {
      luma: Number.parseFloat(luma.trim().split('\n')[0]),
      video: parsed.find((s) => s.codec_type === 'video'),
      audio: parsed.filter((s) => s.codec_type === 'audio'),
    }
  } finally {
    await unlink(file).catch(() => {})
  }
}
/** The source second whose luma a decoded frame shows (mod 100). */
export const second = (luma: number) => Math.round((luma - 16) / 2)
/** Files left in this test's live cache (names only), excluding ownership markers. */
export async function cacheFiles(root: string) {
  const out: string[] = []
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (name === '.owner' || name === '.lock') continue
    for (const file of await readdir(join(root, name)).catch(() => [] as string[]))
      if (file !== '.owner') out.push(`${name}/${file}`)
  }
  return out
}

/**
 * Frame numbers (frameIds media) of every decoded picture, in presentation
 * order, from a TS file or a local HLS playlist.
 */
export async function frameIds(input: string) {
  const { stdout, stderr } = await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file,crypto,data',
      '-i',
      input,
      '-map',
      '0:v:0',
      '-an',
      '-vf',
      'scale=8:2:flags=area,format=gray',
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 64 * 1048576 },
  )
  if (stderr.length) throw new Error(stderr.toString())
  const ids: number[] = []
  for (let o = 0; o + 16 <= stdout.length; o += 16) {
    let n = 0
    for (let k = 0; k < 16; k++) if (stdout[o + k] > 125) n |= 1 << k
    ids.push(n)
  }
  return ids
}
/** Each decoded AAC packet's PTS and MD5 (elementary bytes), in order. */
export async function aacPackets(input: string) {
  const { stdout, stderr } = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file,crypto,data',
      '-select_streams',
      'a:0',
      '-show_packets',
      '-show_data_hash',
      'MD5',
      '-show_entries',
      'packet=pts,data_hash',
      '-of',
      'json',
      input,
    ],
    { maxBuffer: 64 * 1048576 },
  )
  if (stderr) throw new Error(stderr)
  return (JSON.parse(stdout).packets as { pts: number; data_hash: string }[]).map((p) => ({
    pts: Number(p.pts),
    hash: p.data_hash,
  }))
}
