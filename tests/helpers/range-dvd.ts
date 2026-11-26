/**
 * Reproducible media for DVD captions on reviewed episode ranges
 * (docs/dvd-bitmap-captions.md). The picture/audio recipe is the PGS range
 * fixture's (tests/helpers/range-pgs.ts): 320x180 H.264 whose frames carry
 * their index as a strip and their part as a luma level, one tone per part,
 * video/audio/captions at different nonzero container starts. DVD units are
 * authored in SOURCE FRAMES and written by `writeVobSub`.
 */
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  DVD_COLOR,
  DVD_PALETTE,
  image,
  writeVobSub,
  type DvdImage,
  type DvdPacket,
} from './dvd-fixture.ts'
import { HEIGHT, WIDTH, type Layout } from './range-pgs.ts'

const run = promisify(execFile)

/** One authored unit: drawn from `frame` until `stop` (erased on that frame). */
export type FrameUnit = {
  frame: number
  /** Seconds before that frame's time (0 = on the frame's own time). */
  early?: number
  image: DvdImage
  x: number
  y: number
  color: number
  forced?: boolean
  stop: number
}
export const P = image(60, 20, () => 1)
export const Q = image(
  80,
  30,
  (x, y) => (x < 40 ? 1 : 2) + (y < 15 ? 0 : 2) - (x >= 40 && y >= 15 ? 3 : 0),
)
export const R = image(40, 20, () => 1)
export const S = image(50, 20, () => 1)
/** Q quadrant pixel values 1,2 / 3,1 map to these palette entries. */
const QUAD: [number, number, number, number] = [0, DVD_COLOR.red, DVD_COLOR.green, DVD_COLOR.blue]

/**
 * Track 1 (eng) on `INTEGER`: held across A's start, an erase, a quadrant
 * bitmap across A's chunk boundary, forced units ending exactly at A's end and
 * an unforced one starting exactly there, one ending at B's start, a forced
 * one held across B's chunk boundary and one starting exactly at B's end.
 */
export const DVD_INTEGER_TRACK: FrameUnit[] = [
  { frame: 15, early: 0.03, image: P, x: 20, y: 80, color: DVD_COLOR.red, stop: 30 },
  { frame: 50, image: P, x: 40, y: 90, color: DVD_COLOR.green, stop: 70 },
  { frame: 100, early: 0.01, image: Q, x: 200, y: 80, color: -1, stop: 126 },
  {
    frame: 140,
    early: 0.05,
    image: R,
    x: 200,
    y: 100,
    color: DVD_COLOR.yellow,
    forced: true,
    stop: 161,
  },
  { frame: 170, image: R, x: 120, y: 100, color: DVD_COLOR.yellow, forced: true, stop: 180 },
  { frame: 180, image: P, x: 20, y: 80, color: DVD_COLOR.blue, stop: 210 },
  {
    frame: 290,
    early: 0.02,
    image: R,
    x: 200,
    y: 100,
    color: DVD_COLOR.magenta,
    forced: true,
    stop: 320,
  },
  { frame: 331, image: P, x: 20, y: 80, color: DVD_COLOR.red, forced: true, stop: 345 },
]
/** Track 2 (por): forced units only OUTSIDE range B; B has an unforced one. */
export const DVD_INTEGER_TRACK_2: FrameUnit[] = [
  { frame: 40, image: S, x: 100, y: 80, color: DVD_COLOR.magenta, forced: true, stop: 60 },
  { frame: 200, image: S, x: 100, y: 80, color: DVD_COLOR.magenta, forced: true, stop: 210 },
  { frame: 230, image: S, x: 100, y: 80, color: DVD_COLOR.green, stop: 250 },
]
/** Source-coordinate samples inside every placement, away from edges and the strip. */
export const DVD_SAMPLES: [number, number][] = [
  [50, 90],
  [70, 100],
  [215, 87],
  [255, 87],
  [215, 102],
  [255, 102],
  [220, 112],
  [140, 110],
  [125, 90],
]

export type DvdRangeSource = Awaited<ReturnType<typeof dvdRangeSource>>
/**
 * Writes the layout's Matroska source with these DVD tracks. Each unit starts
 * on its frame's exact source-clock time minus `early`, and stops 20 ms
 * before its stop frame (SPU dates are 1024/90000 s units, so a stop is never
 * within 5 ms of a frame and FFmpeg's millisecond truncation cannot matter).
 */
export async function dvdRangeSource(directory: string, layout: Layout, tracks: FrameUnit[][]) {
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${layout.name}.mkv`)
  const frame = layout.fpsDen / layout.fpsNum,
    videoStart = layout.videoFrames * frame,
    others = Math.min(videoStart, layout.audio),
    zero = layout.captions < others && others - layout.captions < 1 ? layout.captions : others
  const clock = (k: number) => videoStart - zero + k * frame
  const bases = tracks.map((_, i) => `${path}.dvd-${i}`)
  await Promise.all(
    tracks.map((units, i) =>
      writeVobSub(
        bases[i],
        units.map((u): DvdPacket => {
          // Caption-stream local time (the stream starts at layout.captions).
          const at =
            Math.round((clock(u.frame) - (u.early ?? 0) + zero - layout.captions) * 1000) / 1000
          const stopAt = clock(u.stop) - 0.02 + zero - layout.captions
          const date = Math.round(((stopAt - at) * 90000) / 1024)
          const end = at + (date * 1024) / 90000
          for (let k = 0; k < 400; k++)
            assert.ok(
              Math.abs(clock(k) + zero - layout.captions - end) > 0.005,
              `stop of ${u.frame} near frame ${k}`,
            )
          const colors: [number, number, number, number] = u.color < 0 ? QUAD : [0, u.color, 0, 0]
          return {
            at,
            images: [u.image],
            controls: [
              {
                date: 0,
                commands: [
                  { type: 'color', values: colors },
                  { type: 'alpha', values: [0, 15, 15, 15] },
                  {
                    type: 'area',
                    x1: u.x,
                    x2: u.x + u.image.width - 1,
                    y1: u.y,
                    y2: u.y + u.image.height - 1,
                  },
                  { type: 'image', image: 0 },
                  { type: u.forced ? 'forced' : 'start' },
                ],
              },
              { date, commands: [{ type: 'stop' }] },
            ],
          }
        }),
        { size: { width: WIDTH, height: HEIGHT }, palette: DVD_PALETTE, language: ['en', 'pt'][i] },
      ),
    ),
  )
  const parts = layout.parts,
    frames = parts.at(-1)!.end
  const strip = `if(lt(Y,H/3),if(mod(floor(N/pow(2,floor(X*12/W))),2),235,16),${parts
    .slice(0, -1)
    .map((p) => `if(lt(N,${p.end}),${p.luma},`)
    .join('')}${parts.at(-1)!.luma}${')'.repeat(parts.length - 1)})`
  const tone = (track: 0 | 1) => {
    const T = `(t-${(videoStart - layout.audio).toFixed(9)})`
    const f = `${parts
      .slice(0, -1)
      .map((p) => `if(lt(${T},${(p.end * frame).toFixed(10)}),${p.tones[track]},`)
      .join('')}${parts.at(-1)!.tones[track]}${')'.repeat(parts.length - 1)}`
    return `0.5*sin(2*PI*t*${f})`
  }
  const audioSeconds = (videoStart - layout.audio + frames * frame).toFixed(9)
  try {
    await run('ffmpeg', [
      '-v',
      'error',
      '-itsoffset',
      videoStart.toFixed(9),
      '-f',
      'lavfi',
      '-i',
      `color=c=black:s=${WIDTH}x${HEIGHT}:r=${layout.fpsNum}/${layout.fpsDen}:d=${(frames * frame).toFixed(10)},format=gray,geq=lum='${strip}',format=yuv420p`,
      ...[0, 1].flatMap((track) => [
        '-itsoffset',
        String(layout.audio),
        '-f',
        'lavfi',
        '-i',
        `aevalsrc=exprs='${tone(track as 0 | 1)}':s=48000:d=${audioSeconds}`,
      ]),
      ...bases.flatMap((b) => ['-itsoffset', String(layout.captions), '-i', `${b}.idx`]),
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '2:a',
      ...bases.flatMap((_, i) => ['-map', `${i + 3}:s`]),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-threads',
      '1',
      '-g',
      '24',
      '-bf',
      '2',
      '-c:a',
      'pcm_s16le',
      '-c:s',
      'copy',
      '-metadata:s:a:0',
      'language=eng',
      '-metadata:s:a:1',
      'language=por',
      '-f',
      'matroska',
      '-y',
      path,
    ])
  } finally {
    await Promise.all(
      bases.flatMap((b) => [`${b}.idx`, `${b}.sub`]).map((s) => rm(s, { force: true })),
    )
  }
  const info = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  )
  assert.ok(Math.abs(Number(info.format.start_time) - zero) < 0.0015)
  const streams = info.streams as {
    index: number
    codec_type: string
    codec_name: string
    time_base: string
  }[]
  const video = streams.find((s) => s.codec_type === 'video')!,
    [tbNum, tbDen] = video.time_base.split('/').map(Number)
  const first = Math.min(
    ...execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'packet=pts',
        '-of',
        'csv=p=0',
        path,
      ],
      { encoding: 'utf8' },
    )
      .trim()
      .split('\n')
      .map(Number),
  )
  const start = Number(info.format.start_time)
  return {
    path,
    layout,
    zero,
    clock: (k: number) => (first * tbNum) / tbDen - start + k * frame,
    /** Probed DVD stream indexes, in authoring order (named `pgs` for `registerRanges`). */
    pgs: streams.filter((s) => s.codec_name === 'dvd_subtitle').map((s) => s.index),
    audio: streams.filter((s) => s.codec_type === 'audio').map((s) => s.index),
  }
}
