import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import type { Yuv } from './dvd-fixture.ts'

/**
 * Decoded frames of an MPEG-TS chunk (or any file) at its own size, with each
 * frame's source index read from the 12-bit strip in the top coded rows
 * (`dvdVideo({ strip: true })`), and its presentation time.
 */
export function decodeFrames(
  input: Buffer | string,
  width: number,
  height: number,
  codedHeight: number,
  format = 'mpegts',
) {
  const args = [
    '-v',
    'error',
    ...(typeof input === 'string' ? [] : ['-f', format]),
    '-i',
    typeof input === 'string' ? input : 'pipe:0',
    '-map',
    '0:v:0',
    '-vf',
    'format=yuv444p',
    '-fps_mode',
    'passthrough',
    '-f',
    'rawvideo',
    'pipe:1',
  ]
  const result = spawnSync('ffmpeg', args, {
    input: typeof input === 'string' ? undefined : input,
    maxBuffer: 1 << 30,
  })
  assert.equal(result.status, 0, String(result.stderr))
  const raw = result.stdout,
    size = width * height * 3
  assert.equal(raw.length % size, 0, 'whole frames')
  return Array.from({ length: raw.length / size }, (_, f) => {
    const base = f * size
    const at = (x: number, y: number): Yuv => {
      const i = base + Math.round(y) * width + Math.round(x)
      return [raw[i], raw[i + width * height], raw[i + 2 * width * height]]
    }
    let index = 0
    for (let b = 0; b < 12; b++)
      if (at(((b + 0.5) * width) / 12, (16 * height) / codedHeight)[0] > 128) index |= 1 << b
    return { index, at }
  })
}

/** Media-relative presentation times (seconds) of a source's video frames, in order. */
export function sourceFrameTimes(path: string) {
  const info = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'packet=pts:stream=time_base:format=start_time',
        '-of',
        'json',
        path,
      ],
      { encoding: 'utf8', maxBuffer: 64e6 },
    ),
  )
  const [num, den] = String(info.streams[0].time_base).split('/').map(Number)
  const start = Number(info.format.start_time)
  return (info.packets as { pts: number }[])
    .map((p) => Number(p.pts))
    .sort((a, b) => a - b)
    .map((pts) => (pts * num) / den - start)
}

/** Packet PTS and raw payload digest of one stream of a chunk (timestamps/audio exactness). */
export function streamPackets(chunk: Buffer, selector: 'v:0' | 'a:0', scratch: string) {
  writeFileSync(scratch, chunk)
  const info = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        selector,
        '-show_entries',
        'packet=pts,dts,duration,size',
        '-of',
        'json',
        scratch,
      ],
      { encoding: 'utf8' },
    ),
  )
  const payload =
    selector === 'a:0'
      ? execFileSync('ffmpeg', [
          '-v',
          'error',
          '-i',
          scratch,
          '-map',
          '0:a:0',
          '-c',
          'copy',
          '-f',
          'data',
          'pipe:1',
        ])
      : Buffer.alloc(0)
  return {
    times: (info.packets as { pts: number; dts: number }[]).map((p) => [p.pts, p.dts]),
    payload,
  }
}

/**
 * INDEPENDENT reference: FFmpeg's own `dvdsub` decoder (optionally with its
 * `forced_subs_only`) overlaid by `sub2video` on the decoded source at coded
 * size, as raw YUV 4:4:4. No Lantern code is involved. Frames are streamed and
 * only the strip index and the requested coded points are kept.
 */
export function referenceSamples(
  path: string,
  stream: number,
  width: number,
  height: number,
  points: [number, number][],
  forcedOnly = false,
) {
  return new Promise<Map<number, (x: number, y: number) => Yuv>>((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        path,
        // Captions demuxed separately so sub2video never lags reordered video.
        ...(forcedOnly ? ['-forced_subs_only', '1'] : []),
        '-i',
        path,
        '-filter_complex',
        `[0:v:0][1:${stream}]overlay=eof_action=pass,format=yuv444p[v]`,
        '-map',
        '[v]',
        '-fps_mode',
        'passthrough',
        '-f',
        'rawvideo',
        '-',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const size = width * height * 3,
      plane = width * height,
      frame = Buffer.alloc(size),
      out = new Map<number, (x: number, y: number) => Yuv>()
    let filled = 0,
      error = ''
    const take = () => {
      let index = 0
      for (let b = 0; b < 12; b++)
        if (frame[16 * width + Math.floor(((b + 0.5) * width) / 12)] > 128) index |= 1 << b
      const kept = new Map<string, Yuv>()
      for (const [x, y] of points) {
        const i = y * width + x
        kept.set(`${x},${y}`, [frame[i], frame[i + plane], frame[i + 2 * plane]])
      }
      assert.ok(!out.has(index), `reference frame ${index} appears once`)
      out.set(index, (x, y) => kept.get(`${x},${y}`) ?? assert.fail(`unsampled ${x},${y}`))
    }
    child.stdout.on('data', (chunk: Buffer) => {
      for (let at = 0; at < chunk.length;) {
        const n = Math.min(size - filled, chunk.length - at)
        chunk.copy(frame, filled, at, at + n)
        filled += n
        at += n
        if (filled === size) {
          take()
          filled = 0
        }
      }
    })
    child.stderr.on('data', (d) => (error += d))
    child.on('close', (code) =>
      code || filled ? reject(new Error(error || 'partial frame')) : resolve(out),
    )
  })
}

export const near = (a: Yuv, b: Yuv, tolerance = 22) =>
  Math.abs(a[0] - b[0]) <= tolerance &&
  Math.abs(a[1] - b[1]) <= tolerance &&
  Math.abs(a[2] - b[2]) <= tolerance
/** A caption pixel clearly differs from the flat background. */
export const distinct = (a: Yuv, background: Yuv) =>
  Math.max(...a.map((v, i) => Math.abs(v - background[i]))) > 40
