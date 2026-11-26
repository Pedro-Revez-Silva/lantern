/**
 * Reproducible original media for PGS captions on reviewed episode ranges
 * (docs/range-pgs-captions.md). Everything is generated locally: FFmpeg lavfi
 * picture/audio, and PGS written byte by byte by `encodeSup`. No personal media.
 *
 * One Matroska file per layout: 320x180 H.264 whose every frame carries its
 * global index as a 12-bit strip in the top third and its part as a luma level
 * below (the `combined-episodes.ts` recipe), two PCM tracks with one tone per
 * part, and PGS tracks authored in SOURCE FRAMES. Video, audio and captions
 * start at different nonzero container times, so the source clock, the first
 * frame and the caption stream all have different origins.
 */
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { encodeSup, PGS_COLORS, type PgsDisplaySet } from './pgs-fixture.ts'
import { type Fixture, type Part, candidate } from './combined-episodes.ts'
import type { CombinedPreview } from '../../src/lib/combined-episodes.ts'

const run = promisify(execFile)
export const WIDTH = 320,
  HEIGHT = 180

export type Layout = {
  name: string
  fpsNum: number
  fpsDen: number
  /** Container-local start of the first frame, in whole frames (exact on any clock). */
  videoFrames: number
  /** Container-local starts of audio and the caption stream (seconds). */
  audio: number
  captions: number
  parts: readonly Part[]
  /** Episode ranges by part name → episode id. */
  ranges: Record<string, string>
}

/** 12 fps: the frame layout of `PARTS`, captions starting after the source clock zero. */
export const INTEGER: Layout = {
  name: 'Range.S01E01-E02',
  fpsNum: 12,
  fpsDen: 1,
  videoFrames: 30, // 2.5 s
  audio: 2.25,
  captions: 2.4,
  parts: [
    { name: 'pre', first: 0, end: 21, luma: 40, tones: [2000, 2500] },
    { name: 'A', first: 21, end: 180, luma: 90, tones: [440, 550] },
    { name: 'gap', first: 180, end: 210, luma: 130, tones: [1000, 1200] },
    { name: 'B', first: 210, end: 331, luma: 170, tones: [660, 770] },
    { name: 'tail', first: 331, end: 367, luma: 210, tones: [1500, 1800] },
  ],
  ranges: { A: 'show-e1', B: 'show-e2' },
}
/**
 * 24000/1001 with ADJACENT ranges A and B, and the caption stream starting
 * first, so the container clock zero is the caption stream's start.
 */
export const RATIONAL: Layout = {
  name: 'Rational.S01E01-E02',
  fpsNum: 24000,
  fpsDen: 1001,
  videoFrames: 75, // 3.128125 s
  audio: 2.9,
  captions: 2.75,
  parts: [
    { name: 'pre', first: 0, end: 30, luma: 40, tones: [2000, 2500] },
    { name: 'A', first: 30, end: 260, luma: 90, tones: [440, 550] },
    { name: 'B', first: 260, end: 420, luma: 170, tones: [660, 770] },
    { name: 'tail', first: 420, end: 450, luma: 210, tones: [1500, 1800] },
  ],
  ranges: { A: 'show-e1', B: 'show-e2' },
}

/** One authored caption change, on the first SOURCE frame it should be drawn on. */
export type FrameSet = Omit<PgsDisplaySet, 'at'> & {
  frame: number
  /** Seconds before that frame's time (0 = exactly on the frame's PTS). */
  early?: number
}
const entry = (index: number, color: keyof typeof PGS_COLORS) =>
  [index, ...PGS_COLORS[color], 255] as [number, number, number, number, number]
// 80x30 with four colour quadrants: a crop selects a known sub-rectangle.
const quadrants = Uint8Array.from({ length: 80 * 30 }, (_, i) => {
  const x = i % 80,
    y = Math.floor(i / 80)
  return (x < 40 ? 1 : 2) + (y < 15 ? 0 : 2)
})

/**
 * Track 1 (eng) of `INTEGER`, by source frame. Covers a cue held across range
 * A's start, an erase, reuse of an image after the erase, a palette-only
 * update, a crop across a chunk boundary, mixed forced marks, cues ending at
 * A's end-exclusive edge and starting exactly at it, a cue ending exactly at
 * B's start, a cue held across B's chunk boundary and one starting at B's end.
 */
export const INTEGER_TRACK: FrameSet[] = [
  {
    frame: 15,
    early: 0.03,
    state: 'epoch',
    palette: [entry(1, 'red'), entry(2, 'green'), entry(3, 'blue'), entry(4, 'yellow')],
    define: [
      { id: 1, width: 60, height: 20, color: 1 },
      { id: 2, width: 80, height: 30, color: 1, pixels: quadrants },
      { id: 3, width: 40, height: 20, color: 4 },
    ],
    show: [{ id: 1, x: 20, y: 80 }],
  },
  { frame: 30, early: 0.02, state: 'normal', show: [] },
  // Reused image after the erase, at a new place.
  { frame: 50, state: 'normal', show: [{ id: 1, x: 40, y: 90 }] },
  // Palette-only: same picture, new colour.
  {
    frame: 60,
    early: 0.04,
    state: 'normal',
    paletteOnly: true,
    palette: [entry(1, 'green')],
    show: [{ id: 1, x: 40, y: 90 }],
  },
  { frame: 70, state: 'normal', show: [] },
  // A crop of the quadrant image (its top-right 20x10 and bottom-right), across chunk 0/1.
  {
    frame: 100,
    early: 0.01,
    state: 'normal',
    palette: [entry(1, 'red')],
    show: [{ id: 2, x: 200, y: 80, crop: { x: 20, y: 5, width: 40, height: 20 } }],
  },
  { frame: 126, state: 'normal', show: [] },
  // Mixed marks: only the yellow image is forced.
  {
    frame: 140,
    early: 0.05,
    state: 'normal',
    show: [
      { id: 1, x: 20, y: 80 },
      { id: 3, x: 200, y: 100, forced: true },
    ],
  },
  { frame: 161, state: 'normal', show: [] },
  // Ends exactly at A's end-exclusive frame 180, then one starts exactly there.
  { frame: 170, state: 'normal', show: [{ id: 3, x: 120, y: 100, forced: true }] },
  { frame: 180, state: 'normal', show: [{ id: 1, x: 20, y: 80 }] },
  // Ends exactly at B's first frame.
  { frame: 210, state: 'normal', show: [] },
  // Held across B's chunk boundary (frame 306), forced.
  { frame: 290, early: 0.02, state: 'normal', show: [{ id: 3, x: 200, y: 100, forced: true }] },
  { frame: 320, state: 'normal', show: [] },
  // Starts exactly at B's end-exclusive frame.
  { frame: 331, state: 'normal', show: [{ id: 1, x: 20, y: 80, forced: true }] },
  { frame: 345, state: 'normal', show: [] },
]
/** Track 2 (por): forced marks only OUTSIDE range B (in A); B has unmarked cues. */
export const INTEGER_TRACK_2: FrameSet[] = [
  {
    frame: 40,
    state: 'epoch',
    palette: [entry(1, 'magenta')],
    define: [{ id: 5, width: 50, height: 20, color: 1 }],
    show: [{ id: 5, x: 100, y: 80, forced: true }],
  },
  { frame: 60, state: 'normal', show: [] },
  { frame: 200, state: 'normal', show: [{ id: 5, x: 100, y: 80, forced: true }] },
  { frame: 210, state: 'normal', show: [] },
  { frame: 230, state: 'normal', show: [{ id: 5, x: 100, y: 80 }] },
  { frame: 250, state: 'normal', show: [] },
]
/** `RATIONAL` track: a forced cue held across the adjacent A/B cut and an erase. */
export const RATIONAL_TRACK: FrameSet[] = [
  {
    frame: 20,
    early: 0.01,
    state: 'epoch',
    palette: [entry(1, 'blue'), entry(2, 'red')],
    define: [
      { id: 1, width: 60, height: 20, color: 1 },
      { id: 2, width: 40, height: 24, color: 2 },
    ],
    show: [{ id: 1, x: 20, y: 80 }],
  },
  { frame: 33, state: 'normal', show: [] },
  { frame: 180, early: 0.015, state: 'normal', show: [{ id: 2, x: 200, y: 90, forced: true }] },
  // Held across the A/B cut at 260 and B's chunk boundary 452 is beyond B.
  { frame: 300, early: 0.02, state: 'normal', show: [] },
  { frame: 330, state: 'normal', show: [{ id: 1, x: 20, y: 80 }] },
  { frame: 420, state: 'normal', show: [] },
]

export type Source = Awaited<ReturnType<typeof rangeSource>>
/**
 * Writes the layout's Matroska source with these caption tracks; returns the
 * path and the probed clock facts. Display-set times are computed from the
 * exact frame grid: the caption stream's local zero is its container start.
 */
export async function rangeSource(directory: string, layout: Layout, tracks: FrameSet[][]) {
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${layout.name}.mkv`)
  const frame = layout.fpsDen / layout.fpsNum,
    videoStart = layout.videoFrames * frame,
    // A caption stream starting under a second earlier sets the container zero.
    others = Math.min(videoStart, layout.audio),
    zero = layout.captions < others && others - layout.captions < 1 ? layout.captions : others
  /** Source-clock (container-relative) time of frame k. */
  const clock = (k: number) => videoStart - zero + k * frame
  const sups = tracks.map((_, i) => `${path}.track-${i}.sup`)
  await Promise.all(
    tracks.map((sets, i) =>
      writeFile(
        sups[i],
        encodeSup(
          sets.map(({ frame: k, early, ...set }) => ({
            ...set,
            at: clock(k) - (early ?? 0) + zero - layout.captions,
          })),
          { width: WIDTH, height: HEIGHT },
        ),
      ),
    ),
  )
  const parts = layout.parts,
    frames = parts.at(-1)!.end
  const strip = `if(lt(Y,H/3),if(mod(floor(N/pow(2,floor(X*12/W))),2),235,16),${parts
    .slice(0, -1)
    .map((p) => `if(lt(N,${p.end}),${p.luma},`)
    .join('')}${parts.at(-1)!.luma}${')'.repeat(parts.length - 1)})`
  // Audio-local t → source frames: frame k starts at (videoStart − audio) + k·frame.
  const tone = (track: 0 | 1) => {
    const T = `(t-${(videoStart - layout.audio).toFixed(9)})`
    const f = `${parts
      .slice(0, -1)
      .map((p) => `if(lt(${T},${(p.end * frame).toFixed(10)}),${p.tones[track]},`)
      .join('')}${parts.at(-1)!.tones[track]}${')'.repeat(parts.length - 1)}`
    return `0.5*sin(2*PI*t*${f})`
  }
  const audioSeconds = (videoStart - layout.audio + frames * frame).toFixed(9)
  const languages = ['eng', 'por']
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
      ...sups.flatMap((s) => ['-itsoffset', String(layout.captions), '-i', s]),
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '2:a',
      ...sups.flatMap((_, i) => ['-map', `${i + 3}:s`]),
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
      ...sups.flatMap((_, i) => [`-metadata:s:s:${i}`, `language=${languages[i]}`]),
      '-f',
      'matroska',
      '-y',
      path,
    ])
  } finally {
    await Promise.all(sups.map((s) => rm(s, { force: true })))
  }
  const info = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  )
  assert.ok(
    Math.abs(Number(info.format.start_time) - zero) < 0.0015,
    `container zero ${info.format.start_time} is the authored ${zero}`,
  )
  const streams = info.streams as {
    index: number
    codec_type: string
    codec_name: string
    time_base: string
  }[]
  // The reviewed grid starts at the first frame's REAL (container-rounded) PTS.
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
    /** Source-clock time of frame k on the reviewed grid. */
    clock: (k: number) => (first * tbNum) / tbDen - start + k * frame,
    /** Probed stream indexes of the PGS tracks, in authoring order. */
    pgs: streams.filter((s) => s.codec_name === 'hdmv_pgs_subtitle').map((s) => s.index),
    audio: streams.filter((s) => s.codec_type === 'audio').map((s) => s.index),
  }
}

/**
 * Registers the source's ranges through the production browse → review →
 * confirm endpoints (no seeded range rows). Ranges are the parts named in the
 * layout, given on the source clock exactly at their first/end frames.
 */
export async function registerRanges(f: Fixture, source: Source) {
  const name = `${source.layout.name}.mkv`
  const page = await candidate(f)
  const video = page.entries.find((e) => e.kind === 'video' && e.name === name)
  assert.ok(video && video.kind === 'video' && video.token, JSON.stringify(page.entries))
  const ranges = Object.entries(source.layout.ranges).map(([part, episodeId]) => {
    const p = source.layout.parts.find((x) => x.name === part)!
    return {
      episodeId,
      // Full precision: the review resolves a frame to a millionth of a frame.
      start: source.clock(p.first),
      end: source.clock(p.end),
    }
  })
  const preview = await f.json<CombinedPreview>(
    'POST',
    'manage/combined-episodes/previews',
    {
      candidateId: video.token,
      titleId: 'show',
      ranges,
      evidence: 'Checked boundaries in an external player.',
    },
    201,
  )
  for (const [i, [part]] of Object.entries(source.layout.ranges).entries()) {
    const p = source.layout.parts.find((x) => x.name === part)!
    assert.equal(preview.ranges[i].effective.firstFrame, p.first, `${part} first frame`)
    assert.equal(preview.ranges[i].effective.endFrame, p.end, `${part} end frame`)
  }
  const receipt = await f.json<{
    setId: string
    fileId: string
    segments: { segmentId: string; episodeId: string }[]
  }>('POST', `manage/combined-episodes/previews/${preview.id}/confirm`, {
    digest: preview.digest,
    acknowledge: true,
  })
  return { preview, receipt }
}

/**
 * INDEPENDENT reference: FFmpeg's own PGS decoder (`pgssubdec`, optionally
 * with its `forced_subs_only` option) overlaid by `sub2video` on the decoded
 * full source, at source size, as raw YUV 4:4:4. No Lantern code is involved.
 * Returns a sampler by global source frame index (read from each frame's strip).
 *
 * `sub2video` applies a display set only to frames strictly AFTER its PTS; PGS
 * presentation (and Lantern's whole-file renderer) draws it on a frame whose
 * PTS equals it. `advance` (seconds, e.g. one Matroska tick) moves only the
 * reference's caption input earlier so exact ties resolve the PGS way; the
 * tests prove it changes nothing but tie frames.
 */
export function referenceFrames(path: string, stream: number, forcedOnly: boolean, advance = 0) {
  const raw = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      // The same file again, demuxed separately for its captions: within one
      // input, sub2video's heartbeat runs ahead of reordered video and shows
      // display sets frames late. Both inputs share the container zero.
      ...(forcedOnly ? ['-forced_subs_only', '1'] : []),
      ...(advance ? ['-itsoffset', String(-advance)] : []),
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
    { maxBuffer: 512e6 },
  )
  return framesByIndex(raw, WIDTH, HEIGHT)
}

/** YUV 4:4:4 frames keyed by their strip index; `at(x, y)` in that frame's own size. */
export function framesByIndex(raw: Buffer, width: number, height: number) {
  const size = width * height * 3,
    out = new Map<number, (x: number, y: number) => [number, number, number]>()
  assert.equal(raw.length % size, 0)
  for (let f = 0; f < raw.length / size; f++) {
    const base = f * size
    const luma = (x: number, y: number) => raw[base + Math.round(y) * width + Math.round(x)]
    let index = 0
    for (let b = 0; b < 12; b++)
      if (luma(((b + 0.5) * width) / 12, height / 6) > 128) index |= 1 << b
    assert.ok(!out.has(index), `frame ${index} appears once`)
    out.set(index, (x, y) => {
      const at = base + Math.round(y) * width + Math.round(x)
      return [raw[at], raw[at + width * height], raw[at + 2 * width * height]]
    })
  }
  return out
}

/** Decoded frames of one MPEG-TS chunk at its level size, in presentation order. */
export function chunkFrames(path: string, width: number, height: number) {
  const raw = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-map',
      '0:v:0',
      '-vf',
      'format=yuv444p',
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      '-',
    ],
    { maxBuffer: 256e6 },
  )
  const size = width * height * 3
  return Array.from({ length: raw.length / size }, (_, f) => {
    const base = f * size
    const at = (x: number, y: number): [number, number, number] => {
      const i = base + Math.round(y) * width + Math.round(x)
      return [raw[i], raw[i + width * height], raw[i + 2 * width * height]]
    }
    let index = 0
    for (let b = 0; b < 12; b++)
      if (at(((b + 0.5) * width) / 12, height / 6)[0] > 128) index |= 1 << b
    return { index, at }
  })
}

/**
 * Sample points (source coordinates) inside every authored placement of the
 * fixtures, away from object edges, the frame strip and the part-luma probe.
 */
export const SAMPLES: [number, number][] = [
  [50, 90], // track 1 id 1 at (20,80)
  [70, 100], // id 1 at (40,90)
  [210, 84], // crop of id 2 at (200,80): object quadrant 1 (palette 1)
  [230, 84], // quadrant 2 (palette 2)
  [210, 95], // quadrant 3 (palette 3)
  [230, 95], // quadrant 4 (palette 4)
  [220, 110], // id 3 at (200,100)
  [140, 110], // id 3 at (120,100)
  [125, 90], // track 2 id 5 at (100,80)
  [220, 102], // rational id 2 at (200,90)
]

export type Pixel = [number, number, number]
export type Sampler = (x: number, y: number) => Pixel
export const chroma = (p: Pixel) => Math.abs(p[1] - 128) + Math.abs(p[2] - 128)
/** A saturated caption colour, never the neutral picture. */
export const captioned = (p: Pixel) => chroma(p) > 50
/** Palette entry [Y, Cr, Cb] as decoded YUV 4:4:4 [Y, U(Cb), V(Cr)]. */
export const yuv = (c: keyof typeof PGS_COLORS): Pixel => [
  PGS_COLORS[c][0],
  PGS_COLORS[c][2],
  PGS_COLORS[c][1],
]
/** Matroska tick: the reference's tie-break advance (see `referenceFrames`). */
export const TICK = 0.001

/** Where FFmpeg cannot speak for PGS: object crop, which `pgssubdec` ignores. */
export type Crop = {
  frames: [number, number]
  /** Authored colour at a sample while the crop is shown; null = nothing drawn. */
  at: Record<string, Pixel | null>
  /** Part luma of the picture under the caption. */
  background: (k: number) => number
}
/** `INTEGER_TRACK`'s crop: object 2's 40x20 rectangle at object (20,5), drawn at (200,80). */
export const INTEGER_CROP: Crop = {
  frames: [100, 126],
  at: {
    '210,84': yuv('red'),
    '230,84': yuv('green'),
    '210,95': yuv('blue'),
    '230,95': yuv('yellow'),
    // Inside the uncropped object, outside its crop: nothing is drawn.
    '220,102': null,
  },
  background: (k) => INTEGER.parts.find((p) => k >= p.first && k < p.end)!.luma,
}
/**
 * Expected caption pixel of source frame `k` at a sample: the independent
 * FFmpeg reference, except inside an authored crop (its authored colours and
 * extent, on the reference's own timing, which the tests check separately).
 */
export function expectedPixel(
  reference: Map<number, Sampler>,
  crop: Crop | null,
  k: number,
  x: number,
  y: number,
): Pixel {
  const ref = reference.get(k)!(x, y)
  const authored =
    crop && k >= crop.frames[0] && k < crop.frames[1] ? crop.at[`${x},${y}`] : undefined
  if (authored === undefined) return ref
  return authored ?? [crop!.background(k), 128, 128]
}
/**
 * Checks every decoded frame of a chunk at every sample against the reference
 * (scaled to the chunk's level); returns the source frames that drew a caption.
 */
export function compareFrames(
  frames: ReturnType<typeof chunkFrames>,
  width: number,
  height: number,
  reference: Map<number, Sampler>,
  crop: Crop | null,
  what: string,
) {
  const sx = width / WIDTH,
    sy = height / HEIGHT,
    shown: number[] = []
  for (const frame of frames)
    for (const [x, y] of SAMPLES) {
      const want = expectedPixel(reference, crop, frame.index, x, y),
        got = frame.at(x * sx, y * sy)
      const where = `${what} frame ${frame.index} at ${x},${y}: got ${got} want ${want}`
      assert.equal(captioned(got), captioned(want), where)
      if (captioned(want)) {
        shown.push(frame.index)
        assert.ok(Math.abs(got[1] - want[1]) <= 36 && Math.abs(got[2] - want[2]) <= 36, where)
      } else assert.ok(Math.abs(got[0] - want[0]) <= 30, where)
    }
  return shown
}
