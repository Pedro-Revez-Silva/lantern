import { execFile, spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * Original, reproducible PGS fixture writer. FFmpeg can decode PGS but has no
 * encoder, so the elementary stream is written here byte by byte (segment
 * layout of the HDMV presentation graphics stream as read by FFmpeg's `sup`
 * demuxer and `pgssubdec`). Bitmaps contain explicit palette indexes.
 */
export type PgsObjectDefinition = {
  id: number
  width: number
  height: number
  color: number
  /** Optional row-major palette indexes for nonuniform synthetic images. */
  pixels?: Uint8Array
  /** Split the object data into fragments of this many RLE bytes. */
  fragment?: number
}
export type PgsDisplaySet = {
  at: number
  state: 'epoch' | 'normal' | 'acquisition'
  paletteOnly?: boolean
  paletteId?: number
  /** Palette entries as [index, Y, Cr, Cb, alpha]. */
  palette?: [number, number, number, number, number][]
  define?: PgsObjectDefinition[]
  show: {
    id: number
    x: number
    y: number
    crop?: { x: number; y: number; width: number; height: number }
    /** PCS composition `forced_on_flag` (0x40) for this object in this display set. */
    forced?: boolean
  }[]
}

function segment(pts: number, type: number, body: Buffer) {
  const header = Buffer.alloc(13)
  header.write('PG', 0, 'latin1')
  header.writeUInt32BE(Math.round(pts * 90000) >>> 0, 2)
  header.writeUInt32BE(Math.round(pts * 90000) >>> 0, 6)
  header[10] = type
  header.writeUInt16BE(body.length, 11)
  return Buffer.concat([header, body])
}

function rle(width: number, height: number, color: number, pixels?: Uint8Array) {
  if (pixels) {
    assert.equal(pixels.length, width * height)
    const bytes: number[] = []
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width;) {
        const value = pixels[y * width + x]
        let n = 1
        while (x + n < width && n < 16383 && pixels[y * width + x + n] === value) n++
        if (value && n < 3) bytes.push(...Array(n).fill(value))
        else
          bytes.push(
            0,
            ...(n < 64 ? [(value ? 0x80 : 0) | n] : [(value ? 0xc0 : 0x40) | (n >> 8), n & 0xff]),
            ...(value ? [value] : []),
          )
        x += n
      }
      bytes.push(0, 0)
    }
    return Buffer.from(bytes)
  }
  const line: number[] = []
  let left = width
  while (left > 0) {
    const run = Math.min(left, 16383)
    if (color === 0) line.push(0, ...(run < 64 ? [run] : [0x40 | (run >> 8), run & 0xff]))
    else if (run < 3) line.push(...Array(run).fill(color))
    else line.push(0, ...(run < 64 ? [0x80 | run] : [0xc0 | (run >> 8), run & 0xff]), color)
    left -= run
  }
  line.push(0, 0)
  return Buffer.from(Array.from({ length: height }, () => line).flat())
}

export function encodeSup(sets: PgsDisplaySet[], plane: { width: number; height: number }) {
  const out: Buffer[] = []
  // Muxing normalises each input to its first packet; an empty epoch at zero
  // keeps the authored times media-relative.
  if (sets[0]?.at) sets = [{ at: 0, state: 'epoch', show: [] }, ...sets]
  sets.forEach((set, n) => {
    const pcs = Buffer.alloc(11 + set.show.reduce((n, s) => n + (s.crop ? 16 : 8), 0))
    pcs.writeUInt16BE(plane.width, 0)
    pcs.writeUInt16BE(plane.height, 2)
    pcs[4] = 0x10
    pcs.writeUInt16BE(n, 5)
    pcs[7] = set.state === 'epoch' ? 0x80 : set.state === 'acquisition' ? 0x40 : 0
    pcs[8] = set.paletteOnly ? 0x80 : 0
    pcs[9] = set.paletteId ?? 0
    pcs[10] = set.show.length
    let cursor = 11
    set.show.forEach((s, i) => {
      pcs.writeUInt16BE(s.id, cursor)
      pcs[cursor + 2] = i
      pcs[cursor + 3] = (s.crop ? 0x80 : 0) | (s.forced ? 0x40 : 0)
      pcs.writeUInt16BE(s.x, cursor + 4)
      pcs.writeUInt16BE(s.y, cursor + 6)
      cursor += 8
      if (s.crop) {
        pcs.writeUInt16BE(s.crop.x, cursor)
        pcs.writeUInt16BE(s.crop.y, cursor + 2)
        pcs.writeUInt16BE(s.crop.width, cursor + 4)
        pcs.writeUInt16BE(s.crop.height, cursor + 6)
        cursor += 8
      }
    })
    out.push(segment(set.at, 0x16, pcs))
    const windows = Buffer.alloc(1 + set.show.length * 9)
    windows[0] = set.show.length
    set.show.forEach((s, i) => {
      const object = set.define?.find((o) => o.id === s.id)
      windows[1 + i * 9] = i
      windows.writeUInt16BE(s.x, 2 + i * 9)
      windows.writeUInt16BE(s.y, 4 + i * 9)
      windows.writeUInt16BE(s.crop?.width ?? object?.width ?? 1, 6 + i * 9)
      windows.writeUInt16BE(s.crop?.height ?? object?.height ?? 1, 8 + i * 9)
    })
    if (!set.paletteOnly) out.push(segment(set.at, 0x17, windows))
    if (set.palette) {
      const pds = Buffer.alloc(2 + set.palette.length * 5)
      pds[0] = set.paletteId ?? 0
      pds[1] = n & 0xff
      set.palette.forEach((entry, i) => Buffer.from(entry).copy(pds, 2 + i * 5))
      out.push(segment(set.at, 0x14, pds))
    }
    for (const object of set.define ?? []) {
      const data = rle(object.width, object.height, object.color, object.pixels),
        size = object.fragment ?? 60000
      for (let offset = 0, first = true; first || offset < data.length; first = false) {
        const piece = data.subarray(offset, offset + size),
          last = offset + piece.length >= data.length
        const head = Buffer.alloc(first ? 11 : 4)
        head.writeUInt16BE(object.id, 0)
        head[2] = 0
        head[3] = (first ? 0x80 : 0) | (last ? 0x40 : 0)
        if (first) {
          head.writeUIntBE(data.length + 4, 4, 3)
          head.writeUInt16BE(object.width, 7)
          head.writeUInt16BE(object.height, 9)
        }
        out.push(segment(set.at, 0x15, Buffer.concat([head, piece])))
        offset += piece.length
      }
    }
    out.push(segment(set.at, 0x80, Buffer.alloc(0)))
  })
  return Buffer.concat(out)
}

/** BT.709 limited-range palette entries [Y, Cr, Cb] of the fixture colours. */
export const PGS_COLORS = {
  red: [63, 240, 102],
  green: [173, 42, 42],
  blue: [32, 118, 240],
  yellow: [219, 138, 16],
  magenta: [78, 230, 214],
} as const
const entry = (
  index: number,
  color: keyof typeof PGS_COLORS,
): [number, number, number, number, number] => [index, ...PGS_COLORS[color], 255]

/**
 * Track A (English) reuses one object across an erase inside its epoch and
 * changes colour by palette updates. Track B (Portuguese) shows two images at
 * once (one fragmented) and a cue that is never erased.
 */
export const PGS_TRACK_A: PgsDisplaySet[] = [
  {
    at: 2,
    state: 'epoch',
    palette: [entry(1, 'red')],
    define: [{ id: 1, width: 200, height: 40, color: 1 }],
    show: [{ id: 1, x: 40, y: 300 }],
  },
  { at: 13, state: 'normal', show: [] },
  { at: 17, state: 'normal', palette: [entry(1, 'green')], show: [{ id: 1, x: 400, y: 40 }] },
  {
    at: 21,
    state: 'normal',
    paletteOnly: true,
    palette: [entry(1, 'blue')],
    show: [{ id: 1, x: 400, y: 40 }],
  },
  { at: 27, state: 'normal', show: [] },
]
export const PGS_TRACK_B: PgsDisplaySet[] = [
  {
    at: 6,
    state: 'epoch',
    paletteId: 3,
    palette: [entry(1, 'yellow'), entry(2, 'magenta')],
    define: [
      { id: 7, width: 120, height: 30, color: 1 },
      { id: 9, width: 60, height: 60, color: 2, fragment: 50 },
    ],
    show: [
      { id: 7, x: 260, y: 200 },
      { id: 9, x: 500, y: 280 },
    ],
  },
  { at: 18.5, state: 'normal', paletteId: 3, show: [] },
  {
    at: 23,
    state: 'epoch',
    paletteId: 3,
    palette: [entry(1, 'yellow')],
    define: [{ id: 7, width: 100, height: 20, color: 1 }],
    show: [{ id: 7, x: 100, y: 100 }],
  },
]

const forcedEntry = (
  index: number,
  color: keyof typeof PGS_COLORS,
): [number, number, number, number, number] => [index, ...PGS_COLORS[color], 255]
// 96x40: left half palette 3 (opaque yellow), right half palette 5 (never defined: alpha 0).
const halves = Uint8Array.from({ length: 96 * 40 }, (_, i) => (i % 96 < 48 ? 3 : 5))

/**
 * Forced-only fixture (640x360 canvas): one timeline in three marking variants.
 * `mixed` marks some composition objects (overlapping marked/unmarked images,
 * a reused image whose mark swaps, crop+forced, a palette-only recolour, erases,
 * cues held across chunk boundaries and a transparent marked half over an
 * unmarked image, then an unmarked-only cue); `none` marks nothing; `all` marks all.
 */
export function pgsForcedTrack(variant: 'mixed' | 'none' | 'all'): PgsDisplaySet[] {
  const f = (mixed: boolean) => (variant === 'all' ? true : variant === 'none' ? false : mixed)
  return [
    {
      at: 2,
      state: 'epoch',
      palette: [
        forcedEntry(1, 'red'),
        forcedEntry(2, 'green'),
        forcedEntry(3, 'yellow'),
        forcedEntry(4, 'magenta'),
      ],
      define: [
        { id: 1, width: 200, height: 40, color: 1 },
        { id: 2, width: 120, height: 30, color: 2 },
      ],
      show: [
        { id: 1, x: 40, y: 300, forced: f(false) },
        { id: 2, x: 400, y: 40, forced: f(true) },
      ],
    },
    // Same picture; only the marks swap (reused images).
    {
      at: 6,
      state: 'normal',
      show: [
        { id: 1, x: 40, y: 300, forced: f(true) },
        { id: 2, x: 400, y: 40, forced: f(false) },
      ],
    },
    { at: 10, state: 'normal', show: [] },
    // Crop + forced is flag byte 0xC0.
    {
      at: 12,
      state: 'normal',
      show: [
        { id: 1, x: 40, y: 300, forced: f(false) },
        { id: 2, x: 100, y: 100, crop: { x: 0, y: 0, width: 60, height: 30 }, forced: f(true) },
      ],
    },
    {
      at: 14,
      state: 'normal',
      paletteOnly: true,
      palette: [forcedEntry(2, 'blue')],
      show: [
        { id: 1, x: 40, y: 300, forced: f(false) },
        { id: 2, x: 100, y: 100, crop: { x: 0, y: 0, width: 60, height: 30 }, forced: f(true) },
      ],
    },
    { at: 20, state: 'normal', show: [] },
    // A transparent forced half over an unmarked image.
    {
      at: 22,
      state: 'normal',
      define: [
        { id: 3, width: 96, height: 40, color: 3, pixels: halves },
        { id: 4, width: 100, height: 40, color: 4 },
      ],
      show: [
        { id: 4, x: 300, y: 200, forced: f(false) },
        { id: 3, x: 300, y: 200, forced: f(true) },
      ],
    },
    { at: 26, state: 'normal', show: [] },
    { at: 33, state: 'normal', show: [{ id: 1, x: 40, y: 300, forced: f(false) }] },
    { at: 37, state: 'normal', show: [] },
  ]
}
/**
 * Matroska source: 640x360 H.264 over a flat grey picture, two AAC tracks
 * (440 Hz English, 1320 Hz Portuguese), PGS tracks A (eng) and B (por), plus
 * an optional SubRip track. Timestamps start at `offset` seconds, so the source
 * has a nonzero start time. (FFmpeg's MPEG-TS muxer writes PGS as opaque data,
 * and Matroska reports start + content as its duration, so offsets stay small.)
 */
export async function pgsVideo(
  path: string,
  options: {
    seconds?: number
    offset?: number
    size?: { width: number; height: number }
    plane?: { width: number; height: number }
    tracks?: PgsDisplaySet[][]
    sar?: string
    text?: boolean
  } = {},
) {
  const seconds = options.seconds ?? 30,
    size = options.size ?? { width: 640, height: 360 },
    plane = options.plane ?? size,
    tracks = options.tracks ?? [PGS_TRACK_A, PGS_TRACK_B]
  await mkdir(dirname(path), { recursive: true })
  const sups = tracks.map((_, i) => `${path}.track-${i}.sup`)
  await Promise.all(tracks.map((t, i) => writeFile(sups[i], encodeSup(t, plane))))
  const srt = `${path}.text.srt`
  if (options.text)
    await writeFile(srt, '1\n00:00:01,000 --> 00:00:04,000\nText caption fixture.\n')
  const languages = ['eng', 'por', 'fra', 'deu']
  try {
    await run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=0x808080:s=${size.width}x${size.height}:r=24:d=${seconds}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=1320:sample_rate=48000:duration=${seconds}`,
      ...sups.flatMap((s) => ['-i', s]),
      ...(options.text ? ['-i', srt] : []),
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '2:a',
      ...sups.flatMap((_, i) => ['-map', `${i + 3}:s`]),
      ...(options.text ? ['-map', `${sups.length + 3}:s`] : []),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-threads',
      '1',
      '-g',
      '24',
      ...(options.sar ? ['-vf', `setsar=${options.sar}`] : []),
      '-c:a',
      'aac',
      '-c:s',
      'copy',
      ...(options.text ? [`-c:s:${sups.length}`, 'srt'] : []),
      '-metadata:s:a:0',
      'language=eng',
      '-metadata:s:a:1',
      'language=por',
      ...sups.flatMap((_, i) => [`-metadata:s:s:${i}`, `language=${languages[i]}`]),
      ...(options.text ? [`-metadata:s:s:${sups.length}`, 'language=eng'] : []),
      '-output_ts_offset',
      String(options.offset ?? 1.5),
      '-f',
      'matroska',
      '-y',
      path,
    ])
  } finally {
    await Promise.all([...sups, srt].map((s) => rm(s, { force: true })))
  }
  return path
}

/** Runs FFmpeg with `input` on stdin and returns stdout. */
export function pipe(args: string[], input: Buffer, program = 'ffmpeg') {
  return new Promise<Buffer>((resolveResult, reject) => {
    const child = spawn(program, ['-v', 'error', ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    let error = ''
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => (error += d))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    child.on('close', (code) =>
      code ? reject(new Error(error)) : resolveResult(Buffer.concat(out)),
    )
  })
}

export type Pixel = [number, number, number]
/** Decodes a generated segment and returns the YUV 4:4:4 frames at these indexes. */
export async function frames(segment: Buffer, width: number, height: number, indexes: number[]) {
  const select = indexes.map((n) => `eq(n\\,${n})`).join('+')
  const raw = await pipe(
    [
      '-f',
      'mpegts',
      '-i',
      'pipe:0',
      '-map',
      '0:v:0',
      '-vf',
      `select='${select}',format=yuv444p`,
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    segment,
  )
  const size = width * height * 3
  assert.equal(raw.length, size * indexes.length, 'every requested frame decodes')
  return indexes.map((_, i) => (x: number, y: number): Pixel => {
    const at = i * size + Math.round(y) * width + Math.round(x)
    return [raw[at], raw[at + width * height], raw[at + 2 * width * height]]
  })
}
export async function frameCount(segment: Buffer) {
  const raw = await pipe(
    [
      '-f',
      'mpegts',
      '-i',
      'pipe:0',
      '-map',
      '0:v:0',
      '-vf',
      'scale=2:2,format=gray',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    segment,
  )
  return raw.length / 4
}
/** Dominant frequency of the segment's audio (zero crossings of mono PCM). */
export async function tone(segment: Buffer) {
  const pcm = await pipe(
    [
      '-f',
      'mpegts',
      '-i',
      'pipe:0',
      '-map',
      '0:a:0',
      '-ac',
      '1',
      '-ar',
      '48000',
      '-f',
      's16le',
      'pipe:1',
    ],
    segment,
  )
  let crossings = 0
  for (let i = 2; i < pcm.length; i += 2)
    if (pcm.readInt16LE(i - 2) < 0 !== pcm.readInt16LE(i) < 0) crossings++
  return crossings / 2 / (pcm.length / 2 / 48000)
}
const GREY: Pixel = [126, 128, 128]
/** Names the fixture colour of a decoded pixel, or 'none' for the grey picture. */
export function colour(pixel: Pixel) {
  const near = (a: readonly number[]) => a.every((v, i) => Math.abs(v - pixel[i]) <= 18)
  if (near(GREY)) return 'none'
  for (const [name, [y, cr, cb]] of Object.entries(PGS_COLORS)) if (near([y, cb, cr])) return name
  return `unknown(${pixel.join(',')})`
}
