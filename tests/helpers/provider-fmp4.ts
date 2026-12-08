/**
 * Real fragmented-MP4 provider HLS for docs/provider-fmp4-timeshift.md tests.
 *
 * Media is generated with real FFmpeg (libx264 + native AAC, HLS muxer with
 * `-hls_segment_type fmp4`): every picture draws its own frame number as 16
 * black/white bands (as `frameIds` in provider-hls-timeshift.ts), and the
 * audio is silence with a 1 kHz, 40 ms beep that starts exactly when frame
 * `k * beepFrames` is presented in the generator's clock. So decoded media
 * proves which source picture is served and where audio sits relative to it,
 * independently of Lantern's parser. The rolling provider is the shared
 * loopback `rollingProvider`, serving fMP4 segments (at `/seg/n.ts`: names
 * never classify media) behind an `EXT-X-MAP` initialization section.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TestContext } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { id } from '../../src/server/store.ts'
import { rollingProvider, run, frameIds, type Encoded } from './provider-hls-timeshift.ts'

export type Fmp4Media = Encoded & {
  init: Buffer
  /** Frame rate as a rational. */
  fps: { num: number; den: number }
  /** Frames between beeps. */
  beepFrames: number
}
export type Fmp4Options = {
  seconds?: number
  /** Integer or rational ('30000/1001'). */
  fps?: number | string
  bframes?: number
  gop?: number
  segment?: number
  size?: string
  language?: string
  /** `-hls_segment_options` for FFmpeg's mp4 sub-muxer. */
  segmentOptions?: string
  /** `-output_ts_offset` seconds. */
  tsOffset?: number
  /** Muxed audio tracks (more than one is an unsupported shape). */
  audioTracks?: number
  /** Adaptive-GOP fixtures; ordinary fixtures keep the same encoder settings. */
  preset?: 'ultrafast' | 'veryfast'
  x264Params?: string
}
const base = () => resolve('.data/test-tmp')
const rate = (fps: number | string) => {
  const [num, den = '1'] = String(fps).split('/')
  return { num: Number(num), den: Number(den) }
}

/** Encode real FFmpeg HLS fMP4 media; the scratch directory is removed at once. */
export async function encodeFmp4(options: Fmp4Options = {}): Promise<Fmp4Media> {
  const {
    seconds = 40,
    fps = 25,
    bframes = 2,
    segment = 1,
    size = '320x240',
    language = 'eng',
  } = options
  const r = rate(fps)
  const frames = Math.round(r.num / r.den)
  const gop = options.gop ?? frames * segment
  const period = (frames * r.den) / r.num
  await mkdir(base(), { recursive: true })
  const dir = await mkdtemp(join(base(), 'provider-fmp4-media-'))
  try {
    await run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=gray:s=${size}:r=${fps}:d=${seconds},format=yuv420p,geq=lum='if(bitand(N\\,pow(2\\,floor(X*8/W)+8*floor(Y*2/H)))\\,220\\,30)':cb=128:cr=128`,
      '-f',
      'lavfi',
      '-i',
      `aevalsrc='0.6*sin(2*PI*1000*t)*lt(mod(t\\,${period})\\,0.04)':s=48000:d=${seconds}`,
      '-map',
      '0:v',
      ...Array.from({ length: options.audioTracks ?? 1 }, () => ['-map', '1:a']).flat(),
      '-c:v',
      'libx264',
      '-preset',
      options.preset ?? 'ultrafast',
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
      ...(options.x264Params ? ['-x264-params', options.x264Params] : []),
      ...(options.tsOffset != null ? ['-output_ts_offset', String(options.tsOffset)] : []),
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-metadata:s:a:0',
      `language=${language}`,
      '-f',
      'hls',
      '-hls_segment_type',
      'fmp4',
      '-hls_time',
      String(segment),
      '-hls_list_size',
      '0',
      ...(options.segmentOptions ? ['-hls_segment_options', options.segmentOptions] : []),
      '-hls_fmp4_init_filename',
      'init.mp4',
      '-hls_segment_filename',
      join(dir, 'seg%05d.m4s'),
      join(dir, 'index.m3u8'),
    ])
    const index = await readFile(join(dir, 'index.m3u8'), 'utf8')
    const durations: number[] = [],
      names: string[] = []
    for (const line of index.split('\n')) {
      if (line.startsWith('#EXTINF:')) durations.push(Number.parseFloat(line.slice(8)))
      else if (line && !line.startsWith('#')) names.push(line.trim())
    }
    if (!/#EXT-X-MAP:URI="init\.mp4"/.test(index)) throw new Error('FFmpeg wrote no map')
    return {
      init: await readFile(join(dir, 'init.mp4')),
      segments: await Promise.all(names.map((n) => readFile(join(dir, n)))),
      durations,
      fps: r,
      beepFrames: frames,
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export type MapHook = (
  name: string,
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer,
) => boolean | Promise<boolean>
/**
 * Loopback rolling fMP4 provider: the shared rolling provider plus a map
 * route `/init/<name>.mp4`. `mapName(n)` names the map applied to segment n
 * (default `main`); `maps` holds each name's bytes (changeable at runtime).
 */
export async function fmp4Provider(
  t: TestContext,
  options: {
    media: Fmp4Media
    master?: boolean
    speed?: number
    window?: number
    sequence?: number
    paced?: boolean
  },
) {
  const provider = await rollingProvider(t, {
    media: options.media,
    speed: options.speed ?? 3,
    master: options.master,
    window: options.window,
    sequence: options.sequence,
    paced: options.paced,
  })
  const fmp4 = {
    maps: new Map<string, Buffer>([['main', options.media.init]]),
    mapName: (_n: number) => 'main',
    mapHook: null as MapHook | null,
    mapHeaders: {} as Record<string, string>,
    mapReads: [] as string[],
    /** Further playlist edits after the map tags are written. */
    playlist: null as null | ((text: string) => string),
    version: 7,
  }
  provider.state.playlist = (text) => {
    let previous: string | null = null
    let out = text
      .replace('#EXT-X-VERSION:3', `#EXT-X-VERSION:${fmp4.version}`)
      .replace(/(#EXTINF:[^\n]+\n\/seg\/(\d+)\.ts[^\n]*\n)/g, (block, _all, number) => {
        const name = fmp4.mapName(Number(number))
        const tag =
          name === previous ? '' : `#EXT-X-MAP:URI="/init/${name}.mp4?token=public-init"\n`
        previous = name
        return tag + block
      })
    if (fmp4.playlist) out = fmp4.playlist(out)
    return out
  }
  provider.state.segment = (_n, _req, res, body) => {
    res.writeHead(200, {
      'Content-Type': 'video/iso.segment',
      'Content-Length': String(body.length),
      ...provider.state.headers,
    })
    res.end(body)
    return true
  }
  provider.state.resource = async (req, res) => {
    const url = new URL(req.url!, provider.origin)
    const match = /^\/init\/([a-z0-9-]+)\.mp4$/.exec(url.pathname)
    if (!match) return false
    fmp4.mapReads.push(match[1])
    const body = fmp4.maps.get(match[1])
    if (!body || url.searchParams.get('token') !== 'public-init') {
      res.statusCode = 404
      res.end()
      return true
    }
    if (fmp4.mapHook && (await fmp4.mapHook(match[1], req, res, body))) return true
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(body.length),
      ...fmp4.mapHeaders,
    })
    res.end(body)
    return true
  }
  return { ...provider, fmp4 }
}

async function scratch(name: string, bytes: Buffer) {
  await mkdir(base(), { recursive: true })
  const file = join(base(), `provider-fmp4-${id()}-${name}`)
  await writeFile(file, bytes)
  return file
}
/** Run `use` on a temporary file holding `bytes`. */
export async function withFile<T>(name: string, bytes: Buffer, use: (file: string) => Promise<T>) {
  const file = await scratch(name, bytes)
  try {
    return await use(file)
  } finally {
    await unlink(file).catch(() => {})
  }
}
/** Each raw AAC access unit's MD5, as FFmpeg itself demuxes it (ADTS headers removed by FFmpeg). */
export async function aacUnits(file: string) {
  const { stdout, stderr } = await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      file,
      '-map',
      '0:a:0',
      '-c:a',
      'copy',
      ...(file.endsWith('.ts') || file.endsWith('.m3u8') ? ['-bsf:a', 'aac_adtstoasc'] : []),
      '-f',
      'framemd5',
      '-',
    ],
    { maxBuffer: 64 * 1048576 },
  )
  if (stderr) throw new Error(stderr)
  return stdout
    .split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(',')[5].trim())
}
/** Presentation time (seconds, the container's own clock) of every decoded picture, in order. */
export async function pictureTimes(file: string) {
  const { stdout, stderr } = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'frame=pts_time',
      '-of',
      'csv=p=0',
      file,
    ],
    { maxBuffer: 64 * 1048576 },
  )
  if (stderr) throw new Error(stderr)
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => Number.parseFloat(l))
}
/** Start times (seconds, the container's clock) of each beep, from decoded audio. */
export async function beepOnsets(file: string) {
  const { stderr } = await run('ffmpeg', [
    '-v',
    'info',
    '-hide_banner',
    '-nostats',
    '-copyts',
    '-i',
    file,
    '-map',
    '0:a:0',
    '-af',
    'silencedetect=noise=-30dB:d=0.005',
    '-f',
    'null',
    '-',
  ])
  return [...stderr.matchAll(/silence_end: (-?[\d.]+)/g)].map((m) => Number(m[1]))
}
/**
 * A/V alignment from decoded media alone: for every beep, its onset minus
 * the presentation time of the picture whose frame number the generator
 * aligned it with. 0 means the source's own synchronization is preserved.
 * A beep on the very first decoded picture is not measured: the AAC decoder
 * has no preceding frame there to overlap-add, so its onset is attenuated.
 */
export async function syncOffsets(file: string, beepFrames: number) {
  const [ids, times, onsets] = await Promise.all([
    frameIds(file),
    pictureTimes(file),
    beepOnsets(file),
  ])
  if (ids.length !== times.length) throw new Error('decoded picture count mismatch')
  const sorted = [...times].sort((a, b) => a - b)
  const marks = ids
    .map((n, i) => ({ n, t: sorted[i] }))
    .filter((p, i) => p.n % beepFrames === 0 && i > 0)
  return onsets
    .map((onset) => {
      const mark = marks.reduce((best, m) =>
        Math.abs(m.t - onset) < Math.abs(best.t - onset) ? m : best,
      )
      return { frame: mark.n, offset: onset - mark.t }
    })
    .filter((o) => Math.abs(o.offset) < 0.5)
}
