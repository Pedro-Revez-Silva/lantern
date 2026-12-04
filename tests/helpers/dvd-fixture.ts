import { execFile, execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * Original, reproducible DVD subpicture (SPU, `dvd_subtitle`) fixtures. Every
 * byte is authored here from the published SPU layout (as read by FFmpeg's
 * `dvdsubdec.c` and VLC's `spudec/parse.c`): a 16-bit unit size, a 16-bit
 * offset of the control-sequence table, two-field 2-bit run-length pixel data,
 * then control sequences `date, next, commands…, 0xFF` whose last `next`
 * points at itself. Dates are in 1024/90000 s units after the packet time.
 *
 * Packets are written as a VobSub pair (`.idx` with the palette/canvas header
 * and packet times, `.sub` as MPEG-PS private-stream-1 packs) and muxed by
 * FFmpeg's own `vobsub` demuxer into an ordinary Matroska source (S_VOBSUB with
 * that header as CodecPrivate). FFmpeg muxes and decodes; it never authors.
 */
export type DvdCommand =
  | { type: 'forced' }
  | { type: 'start' }
  | { type: 'stop' }
  /** SET_COLOR: palette entries for pixel values [background, pattern, emphasis1, emphasis2]. */
  | { type: 'color'; values: [number, number, number, number] }
  /** SET_CONTR: contrast (alpha nibble, 0 transparent … 15 opaque) per pixel value. */
  | { type: 'alpha'; values: [number, number, number, number] }
  /** SET_DAREA, inclusive coordinates. */
  | { type: 'area'; x1: number; x2: number; y1: number; y2: number }
  /** SET_DSPXA: which authored image's two fields (by `images` index). */
  | { type: 'image'; image: number }
  /** Raw command bytes (malformed/unsupported cases). */
  | { type: 'raw'; bytes: number[] }
export type DvdControl = { date: number; commands: DvdCommand[] }
export type DvdImage = {
  width: number
  height: number
  /** Row-major pixel values 0..3. */
  pixels: Uint8Array
}
export type DvdPacket = {
  /** Packet (container) time in seconds, on the source caption stream clock. */
  at: number
  images: DvdImage[]
  controls: DvdControl[]
  /** Byte-level corruption applied after encoding (malformed cases). */
  mutate?: (spu: Buffer) => Buffer
}

/** 16 palette entries as 0xRRGGBB, the VobSub header representation. */
export type DvdPalette = number[]

/** Two-bit run-length coding of one row: `run << 2 | value`, nibble aligned per row end. */
function rleRow(row: Uint8Array, nibbles: number[]) {
  for (let x = 0; x < row.length;) {
    const value = row[x]
    let n = 1
    while (x + n < row.length && row[x + n] === value && n < 255) n++
    if (x + n === row.length && n > 3) {
      // Fill to the end of the line.
      nibbles.push(0, 0, 0, value)
    } else {
      const code = (n << 2) | value
      if (n < 4) nibbles.push(code)
      else if (n < 16) nibbles.push(code >> 4, code & 15)
      else if (n < 64) nibbles.push(0, code >> 4, code & 15)
      else nibbles.push(0, code >> 8, (code >> 4) & 15, code & 15)
    }
    x += n
  }
  if (nibbles.length % 2) nibbles.push(0)
}
function field(image: DvdImage, parity: 0 | 1) {
  const nibbles: number[] = []
  for (let y = parity; y < image.height; y += 2)
    rleRow(image.pixels.subarray(y * image.width, (y + 1) * image.width), nibbles)
  const out = Buffer.alloc(nibbles.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = (nibbles[2 * i] << 4) | nibbles[2 * i + 1]
  return out
}

/** One complete SPU unit. */
export function encodeSpu(packet: DvdPacket) {
  const parts: Buffer[] = []
  let cursor = 4
  const offsets = packet.images.map((image) => {
    assert.equal(image.pixels.length, image.width * image.height)
    const top = field(image, 0),
      bottom = field(image, 1)
    const at = [cursor, cursor + top.length]
    parts.push(top, bottom)
    cursor += top.length + bottom.length
    return at
  })
  const table = cursor
  const sequences = packet.controls.map((control) => {
    const bytes: number[] = []
    for (const c of control.commands) {
      if (c.type === 'forced') bytes.push(0)
      else if (c.type === 'start') bytes.push(1)
      else if (c.type === 'stop') bytes.push(2)
      else if (c.type === 'color' || c.type === 'alpha') {
        const [b, p, e1, e2] = c.values
        bytes.push(c.type === 'color' ? 3 : 4, (e2 << 4) | e1, (p << 4) | b)
      } else if (c.type === 'area')
        bytes.push(
          5,
          c.x1 >> 4,
          ((c.x1 & 15) << 4) | (c.x2 >> 8),
          c.x2 & 255,
          c.y1 >> 4,
          ((c.y1 & 15) << 4) | (c.y2 >> 8),
          c.y2 & 255,
        )
      else if (c.type === 'image') {
        const [top, bottom] = offsets[c.image]
        bytes.push(6, top >> 8, top & 255, bottom >> 8, bottom & 255)
      } else bytes.push(...c.bytes)
    }
    bytes.push(0xff)
    return { date: control.date, bytes }
  })
  let at = table
  const starts = sequences.map((s) => {
    const start = at
    at += 4 + s.bytes.length
    return start
  })
  const control = Buffer.alloc(at - table)
  sequences.forEach((s, i) => {
    const o = starts[i] - table
    control.writeUInt16BE(s.date, o)
    control.writeUInt16BE(i + 1 < starts.length ? starts[i + 1] : starts[i], o + 2)
    Buffer.from(s.bytes).copy(control, o + 4)
  })
  const header = Buffer.alloc(4)
  header.writeUInt16BE(at, 0)
  header.writeUInt16BE(table, 2)
  const spu = Buffer.concat([header, ...parts, control])
  return packet.mutate ? packet.mutate(spu) : spu
}

function pts(value: number) {
  // '0010' marker + 33-bit PTS in three marker-separated pieces.
  const p = BigInt(Math.round(value * 90000))
  return Buffer.from([
    0x21 | Number((p >> 29n) & 0x0en),
    Number((p >> 22n) & 0xffn),
    0x01 | Number((p >> 14n) & 0xfen),
    Number((p >> 7n) & 0xffn),
    0x01 | Number((p << 1n) & 0xfen),
  ])
}
/** MPEG-2 pack header with a zero SCR (the vobsub demuxer seeks by file position). */
const PACK = Buffer.from([0, 0, 1, 0xba, 0x44, 0, 4, 0, 4, 1, 0x01, 0x89, 0xc3, 0xf8])

/** MPEG-PS packs of one SPU (private stream 1, substream 0x20 + stream id). */
function packs(spu: Buffer, at: number, stream: number) {
  const out: Buffer[] = []
  for (let offset = 0, first = true; offset < spu.length; first = false) {
    const header = first ? 5 : 0,
      room = 2048 - PACK.length - 9 - header - 1,
      piece = spu.subarray(offset, offset + room)
    const pes = Buffer.alloc(9 + header + 1)
    pes.writeUInt32BE(0x000001bd, 0)
    pes.writeUInt16BE(3 + header + 1 + piece.length, 4)
    pes[6] = 0x81
    pes[7] = first ? 0x80 : 0
    pes[8] = header
    if (first) pts(at).copy(pes, 9)
    pes[9 + header] = 0x20 + stream
    out.push(PACK, pes, piece)
    offset += piece.length
  }
  return Buffer.concat(out)
}

const stamp = (seconds: number) => {
  const ms = Math.round(seconds * 1000)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}:${p(ms % 1000, 3)}`
}

/**
 * Writes `<base>.idx`/`<base>.sub`. `size`/`palette` null omit that header line
 * (the canvas or palette is then unknown). `extra` appends header lines.
 */
export async function writeVobSub(
  base: string,
  packets: DvdPacket[],
  options: {
    size: { width: number; height: number } | null
    palette: DvdPalette | null
    language?: string
    extra?: string[]
  },
) {
  const sub: Buffer[] = [],
    lines: string[] = []
  let position = 0
  for (const packet of packets) {
    const data = packs(encodeSpu(packet), packet.at, 0)
    lines.push(`timestamp: ${stamp(packet.at)}, filepos: ${position.toString(16).padStart(9, '0')}`)
    sub.push(data)
    position += data.length
  }
  const header = [
    '# VobSub index file, v7 (do not modify this line!)',
    ...(options.size ? [`size: ${options.size.width}x${options.size.height}`] : []),
    'org: 0, 0',
    'scale: 100%, 100%',
    'alpha: 100%',
    'smooth: OFF',
    'fadein/out: 50, 50',
    'align: OFF at LEFT TOP',
    'time offset: 0',
    'forced subs: OFF',
    ...(options.palette
      ? [`palette: ${options.palette.map((c) => c.toString(16).padStart(6, '0')).join(', ')}`]
      : []),
    'custom colors: OFF, tridx: 0000, colors: 000000, 000000, 000000, 000000',
    ...(options.extra ?? []),
    'langidx: 0',
    `id: ${options.language ?? 'en'}, index: 0`,
  ]
  await writeFile(`${base}.idx`, [...header, ...lines, ''].join('\n'))
  await writeFile(`${base}.sub`, Buffer.concat(sub))
  return `${base}.idx`
}

/** BT.601 limited-range Y, Cb, Cr of an 0xRRGGBB palette colour (the overlay's own conversion). */
export function bt601(rgb: number): [number, number, number] {
  const r = (rgb >> 16) & 255,
    g = (rgb >> 8) & 255,
    b = rgb & 255
  return [
    Math.round(16 + (65.481 * r + 128.553 * g + 24.966 * b) / 255),
    Math.round(128 + (-37.797 * r - 74.203 * g + 112 * b) / 255),
    Math.round(128 + (112 * r - 93.786 * g - 18.214 * b) / 255),
  ]
}

/** Fixture palette: 0 black, 1 white, 2 red, 3 green, 4 blue, 5 yellow, 6 magenta, 7 cyan, … */
export const DVD_PALETTE: DvdPalette = [
  0x000000, 0xffffff, 0xe02020, 0x20c020, 0x2040e0, 0xe0e020, 0xd020d0, 0x20d0d0, 0x808080,
  0x404040, 0xc0c0c0, 0x800000, 0x008000, 0x000080, 0x808000, 0x800080,
]
export const DVD_COLOR = {
  white: 1,
  red: 2,
  green: 3,
  blue: 4,
  yellow: 5,
  magenta: 6,
  cyan: 7,
} as const

/** A uniform image, or one split into vertical halves/quadrants of pixel values. */
export function image(width: number, height: number, value: (x: number, y: number) => number) {
  return {
    width,
    height,
    pixels: Uint8Array.from({ length: width * height }, (_, i) =>
      value(i % width, Math.floor(i / width)),
    ),
  }
}

export type DvdTrack = {
  packets: DvdPacket[]
  size: { width: number; height: number } | null
  palette: DvdPalette | null
  language?: string
  /** Container track title (the server's track label). */
  title?: string
  extra?: string[]
}

/**
 * Matroska source: H.264 over a flat grey picture of `size` with sample aspect
 * `sar`, two AAC tones (440 Hz eng, 1320 Hz por) and the DVD tracks, starting
 * at `offset` seconds. Optional PGS (`sup` bytes) and SubRip tracks follow.
 */
export async function dvdVideo(
  path: string,
  options: {
    seconds?: number
    offset?: number
    size?: { width: number; height: number }
    sar?: string
    rate?: string
    tracks: DvdTrack[]
    pgs?: Buffer
    text?: boolean
    /** Each frame carries its index as a 12-bit luma strip in the top 32 coded rows. */
    strip?: boolean
    /** Extra video output options (for example colour metadata). */
    videoArgs?: string[]
    disposition?: string[]
    aacPrimingLead?: boolean
  },
) {
  const seconds = options.seconds ?? 30,
    size = options.size ?? { width: 720, height: 480 }
  const audioRate = 48000,
    aacFrameSamples = 1024,
    audioSeconds = options.aacPrimingLead
      ? seconds
      : Math.max(0, seconds - (2 * aacFrameSamples) / audioRate)
  await mkdir(dirname(path), { recursive: true })
  const bases = options.tracks.map((_, i) => `${path}.dvd-${i}`)
  const idx = await Promise.all(
    options.tracks.map((t, i) =>
      writeVobSub(bases[i], t.packets, {
        size: t.size,
        palette: t.palette,
        language: t.language,
        extra: t.extra,
      }),
    ),
  )
  const sup = `${path}.pgs.sup`,
    srt = `${path}.text.srt`
  if (options.pgs) await writeFile(sup, options.pgs)
  if (options.text)
    await writeFile(srt, '1\n00:00:01,000 --> 00:00:04,000\nText caption fixture.\n')
  const languages = options.tracks.map((t) => t.language ?? 'eng')
  const extra = [...(options.pgs ? [sup] : []), ...(options.text ? [srt] : [])]
  try {
    await run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=0x808080:s=${size.width}x${size.height}:r=${options.rate ?? '24'}:d=${seconds}` +
        (options.strip
          ? `,format=gray,geq=lum='if(lt(Y,32),if(mod(floor(N/pow(2,floor(X*12/W))),2),235,16),128)',format=yuv420p`
          : ''),
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=${audioRate}:duration=${audioSeconds}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=1320:sample_rate=${audioRate}:duration=${audioSeconds}`,
      ...idx.flatMap((s) => ['-i', s]),
      ...extra.flatMap((s) => ['-i', s]),
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '2:a',
      ...[...idx, ...extra].flatMap((_, i) => ['-map', `${i + 3}:s`]),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-threads',
      '1',
      '-g',
      '24',
      // `setsar=a:b` would be parsed as sar=a, max=b; the ratio form is exact.
      ...(options.sar ? ['-vf', `setsar=${options.sar.replace(':', '/')}`] : []),
      ...(options.videoArgs ?? []),
      ...(options.disposition ?? []),
      ...(options.aacPrimingLead ? [] : ['-af', `asetpts=PTS+${aacFrameSamples}`]),
      '-c:a',
      'aac',
      '-c:s',
      'copy',
      ...(options.text ? [`-c:s:${idx.length + (options.pgs ? 1 : 0)}`, 'srt'] : []),
      '-metadata:s:a:0',
      'language=eng',
      '-metadata:s:a:1',
      'language=por',
      ...languages.flatMap((l, i) => [`-metadata:s:s:${i}`, `language=${l}`]),
      ...(options.text
        ? [`-metadata:s:s:${idx.length + (options.pgs ? 1 : 0)}`, 'language=eng']
        : []),
      ...options.tracks.flatMap((track, i) =>
        track.title ? [`-metadata:s:s:${i}`, `title=${track.title}`] : [],
      ),
      '-output_ts_offset',
      String(options.offset ?? 1.5),
      '-f',
      'matroska',
      '-y',
      path,
    ])
  } finally {
    await Promise.all(
      [...bases.flatMap((b) => [`${b}.idx`, `${b}.sub`]), sup, srt].map((s) =>
        rm(s, { force: true }),
      ),
    )
  }
  return path
}

/** Probed stream facts of a generated source. */
export function probeStreams(path: string) {
  return JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  ) as {
    streams: {
      index: number
      codec_type: string
      codec_name: string
      time_base: string
      width?: number
      height?: number
      sample_aspect_ratio?: string
    }[]
    format: { start_time: string; duration: string }
  }
}

/**
 * AUTHORED TRUTH, independent of Lantern's parser: what a DVD player shows at
 * media time `t`, from the authored packet objects (never their bytes). The
 * unit in force is the latest one whose first control sequence has executed;
 * its sequences up to `t` apply in order. FSTA_DSP starts a forced display,
 * STA_DSP starts (or keeps) a display, STP_DSP ends it and its forced state.
 * `forcedOnly` is what a player with its subtitle display switched off shows.
 */
export function dvdState(packets: DvdPacket[], t: number, forcedOnly = false) {
  const date = (d: number) => (d * 1024) / 90000
  let unit: DvdPacket | undefined
  for (const p of packets) if (p.at + date(p.controls[0].date) <= t) unit = p
  if (!unit) return null
  let display = false,
    forced = false,
    colors: number[] = [],
    alpha: number[] = [],
    area: { x1: number; x2: number; y1: number; y2: number } | null = null,
    image: DvdImage | null = null
  for (const control of unit.controls) {
    if (unit.at + date(control.date) > t) break
    for (const c of control.commands)
      if (c.type === 'forced') ((display = true), (forced = true))
      else if (c.type === 'start') display = true
      else if (c.type === 'stop') ((display = false), (forced = false))
      else if (c.type === 'color') colors = c.values
      else if (c.type === 'alpha') alpha = c.values
      else if (c.type === 'area') area = c
      else if (c.type === 'image') image = unit.images[c.image]
  }
  if (!display || (forcedOnly && !forced) || !area || !image) return null
  return { colors, alpha, area, image }
}

export type Yuv = [number, number, number]
/**
 * Expected YUV at coded point (x, y) over a flat `background`: the authored
 * pixel value's palette colour (BT.601 limited) blended by contrast × 17/255.
 */
export function dvdPixel(
  state: ReturnType<typeof dvdState>,
  palette: DvdPalette,
  x: number,
  y: number,
  background: Yuv,
): Yuv {
  if (!state) return background
  const { area, image } = state
  if (x < area.x1 || x > area.x2 || y < area.y1 || y > area.y2) return background
  const v = image.pixels[(y - area.y1) * image.width + (x - area.x1)]
  const a = (state.alpha[v] * 17) / 255
  const c = bt601(palette[state.colors[v]])
  return [0, 1, 2].map((i) => Math.round(c[i] * a + background[i] * (1 - a))) as Yuv
}
