import { fail } from './store.ts'
import type { PgsTrack } from './pgs-captions.ts'
import type { Timeline } from './episode-segments.ts'

/**
 * Embedded DVD subpictures (`dvd_subtitle`, VobSub/SPU) burned into adaptive
 * VOD (docs/dvd-bitmap-captions.md).
 *
 * A DVD subtitle stream is a sequence of SPU units. Each unit carries its own
 * two-field 2-bit run-length bitmap and a chain of control sequences, each
 * executed at `packet time + date × 1024/90000 s`. Commands start display
 * (`STA_DSP`), force display (`FSTA_DSP`, shown even with subtitles switched
 * off), stop display (`STP_DSP`), and set the four colours (indexes into a
 * 16-entry stream palette), their contrast (alpha), the display area and the
 * two field offsets. A unit is in force from its first control sequence until
 * the next unit's first control sequence, so a cue may be shown, erased and
 * shown again inside one unit, and is held until the next unit when nothing
 * stops it. The palette and the coded canvas size are NOT in the units: they
 * are the stream's codec-private VobSub header (`size:`, `palette:`; an MP4
 * keeps only the palette there and declares the frame in its track header). Missing
 * facts are unknown and refused; nothing is guessed from a bitmap's bounding
 * box or from a grey ramp (FFmpeg's `guess_palette` fallback).
 *
 * The track is stream-copied once per physical source and stream into
 * Matroska (exact for the 1/1000 time base that FFmpeg's Matroska writer
 * uses) and indexed once into the same immutable screen/object/palette form as
 * PGS (`PgsTrack`), so the whole-file renderer, the reviewed-range frame
 * mapping, screen merging, Forced selection and every per-chunk budget are
 * shared. Only the pixel decoder differs (`decode`).
 */
export const DVD_CODEC = 'dvd_subtitle'
/** Derived-chunk identities: never equal to PGS, Off, another mode or stream. */
export const DVD_RENDERER = 'dvd-burn-v1'
export const DVD_FORCED_RENDERER = 'dvd-burn-forced-v1'
/** Extracted stream identity (Matroska stream copy of one source stream). */
export const DVD_TRACK = 'dvd-track-v1'
export const DVD_LIMITS = {
  /** Extracted Matroska (stream copy) bytes. */
  trackBytes: 48 * 1048576,
  /** Conservative input, packet, control, object, palette and screen budget. */
  indexBytes: 64 * 1048576,
  codecPrivateBytes: 65536,
  packets: 30000,
  /** Control sequences in one SPU unit (real units use two or three). */
  controlsPerPacket: 64,
  /** Distinct bitmaps (area × field offsets) one unit may define. */
  objectsPerPacket: 16,
  /** Resolved screen changes over the whole track. */
  screens: 60000,
  /** Run-length bytes validated over the whole track (reused data counts again). */
  walkedBytes: 96 * 1048576,
  /** Extraction reads the whole file (stream copy, no decoding). */
  extractionMs: 180000,
  maximumSeconds: 13 * 3600,
  /** Packets before the source clock's zero are held into it, like PGS. */
  preStartSeconds: 60,
  /** SPU coordinates are 12-bit. */
  canvas: 4096,
}
/** One SPU control-sequence date unit, in seconds. */
const DATE = 1024 / 90000

const refuse = (reason: string): never =>
  fail(409, `These DVD captions can't be shown: ${reason}`) as never

// ------------------------------------------------------------ capability

const sarValue = (value: unknown) => {
  const text = String(value || '1:1')
  if (['1:1', '0:1', 'N/A'].includes(text)) return 1
  const match = /^([1-9]\d{0,4}):([1-9]\d{0,4})$/.exec(text)
  return match ? Number(match[1]) / Number(match[2]) : null
}

/**
 * Why a probed `dvd_subtitle` stream can or cannot be burned into this
 * source. Anamorphic (non-square) pixels are supported: SPU coordinates are
 * the coded picture's, so captions are composed in coded coordinates and
 * scaled with the picture to square output pixels. The palette and canvas are
 * checked authoritatively when the track is chosen.
 */
export function dvdCapability(
  stream: { codec_name?: string; time_base?: string; width?: number; height?: number },
  video: {
    width?: number
    height?: number
    sample_aspect_ratio?: string
    color_transfer?: string
    side_data_list?: { rotation?: number }[]
    tags?: { rotate?: string }
  },
  duration: number,
  formatStart: unknown,
): { available: boolean; reason: string | null } {
  if (['smpte2084', 'arib-std-b67'].includes(video.color_transfer ?? ''))
    return { available: false, reason: 'Burned-in captions are not available for HDR video yet.' }
  const rotation = Number(
    video.side_data_list?.find((x) => x.rotation != null)?.rotation || video.tags?.rotate || 0,
  )
  if (rotation % 360)
    return { available: false, reason: 'Burned-in captions are not available for rotated video.' }
  if (sarValue(video.sample_aspect_ratio) == null)
    return {
      available: false,
      reason: 'This video’s pixel shape cannot be used for burned-in DVD captions.',
    }
  // Matroska extraction keeps exact milliseconds; any other clock would be rounded.
  const start = Number(formatStart) || 0
  if (stream.time_base !== '1/1000' || Math.abs(start * 1000 - Math.round(start * 1000)) > 1e-6)
    return {
      available: false,
      reason: 'This DVD caption track’s timing cannot be kept exact yet.',
    }
  if (
    Number(stream.width) > 0 &&
    Number(stream.height) > 0 &&
    (Number(stream.width) !== Number(video.width) || Number(stream.height) !== Number(video.height))
  )
    return {
      available: false,
      reason: 'The DVD caption canvas does not match the video picture.',
    }
  if (duration > DVD_LIMITS.maximumSeconds)
    return { available: false, reason: 'This video is too long for burned-in captions.' }
  return { available: true, reason: null }
}

/** The bitmap stream is one of the reviewed (immutable) timeline's DVD streams. */
export function reviewedDvdStream(t: Timeline, stream: { index?: number; codec_name?: string }) {
  return t.subtitles.some(
    (s) => s.index === stream.index && s.codec === DVD_CODEC && s.codec === stream.codec_name,
  )
}

/** FFmpeg arguments (after the shared prefix) that stream-copy one DVD stream. */
export function dvdExtractionArgs(path: string, stream: number) {
  return [
    '-i',
    path,
    '-map',
    `0:${stream}`,
    '-c',
    'copy',
    '-avoid_negative_ts',
    'disabled',
    '-f',
    'matroska',
    'pipe:1',
  ]
}

// ------------------------------------------------------------ Matroska

type Extracted = { codecPrivate: Buffer; packets: { ms: number; data: Buffer }[] }

/**
 * Reads the Matroska stream copy written by FFmpeg for exactly one DVD stream:
 * one subtitle track (`S_VOBSUB`, no content encoding, 1 ms timestamp scale)
 * with known-size clusters of unlaced blocks. Anything else is refused; every
 * element length is checked against its parent before it is read.
 */
export function readExtraction(data: Buffer, reserve: (bytes: number) => void): Extracted {
  const id = (at: number, end: number) => {
    const first = at < end ? data[at] : 0
    const length = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0
    if (!length || at + length > end) refuse('the extracted caption stream is malformed.')
    let value = 0
    for (let i = 0; i < length; i++) value = value * 256 + data[at + i]
    return { value, next: at + length }
  }
  const size = (at: number, end: number) => {
    const first = at < end ? data[at] : 0
    let length = 1
    while (length <= 8 && !(first & (0x100 >> length))) length++
    if (length > 8 || at + length > end) refuse('the extracted caption stream is malformed.')
    let value = first & (0xff >> length),
      unknown = value === 0xff >> length
    for (let i = 1; i < length; i++) {
      value = value * 256 + data[at + i]
      if (data[at + i] !== 0xff) unknown = false
    }
    return { value: unknown ? -1 : value, next: at + length }
  }
  /** Children of [start, end): calls visit(id, bodyStart, bodyEnd). */
  const children = (
    start: number,
    end: number,
    visit: (element: number, from: number, to: number) => void,
  ) => {
    for (let at = start; at < end;) {
      const element = id(at, end),
        length = size(element.next, end)
      if (length.value < 0 || length.next + length.value > end)
        refuse('the extracted caption stream is malformed.')
      visit(element.value, length.next, length.next + length.value)
      at = length.next + length.value
    }
  }
  const uint = (from: number, to: number) => {
    if (to - from > 6) refuse('the extracted caption stream is malformed.')
    let value = 0
    for (let i = from; i < to; i++) value = value * 256 + data[i]
    return value
  }
  // EBML header, then one Segment (FFmpeg writes it with an unknown size on a pipe).
  const header = id(0, data.length)
  if (header.value !== 0x1a45dfa3) refuse('the extracted caption stream is malformed.')
  const headerSize = size(header.next, data.length)
  if (headerSize.value < 0 || headerSize.next + headerSize.value > data.length)
    refuse('the extracted caption stream is malformed.')
  let at = headerSize.next + headerSize.value
  const segment = id(at, data.length)
  if (segment.value !== 0x18538067) refuse('the extracted caption stream is malformed.')
  const segmentSize = size(segment.next, data.length)
  const end = segmentSize.value < 0 ? data.length : segmentSize.next + segmentSize.value
  if (end > data.length) refuse('the extracted caption stream is truncated.')
  at = segmentSize.next
  let scale = 1000000,
    track: { number: number; codecPrivate: Buffer | null } | null = null,
    tracks = 0
  const packets: Extracted['packets'] = []
  children(at, end, (element, from, to) => {
    if (element === 0x1549a966)
      children(from, to, (child, a, b) => {
        if (child === 0x2ad7b1) scale = uint(a, b)
      })
    else if (element === 0x1654ae6b)
      children(from, to, (entry, a, b) => {
        if (entry !== 0xae) return
        if (++tracks > 1) refuse('the extracted caption stream has more than one track.')
        let number = 0,
          type = 0,
          codec = '',
          codecPrivate: Buffer | null = null
        children(a, b, (field, c, d) => {
          if (field === 0xd7) number = uint(c, d)
          else if (field === 0x83) type = uint(c, d)
          else if (field === 0x86) codec = data.toString('latin1', c, d)
          else if (field === 0x63a2) codecPrivate = data.subarray(c, d)
          else if (field === 0x6d80) refuse('the extracted caption stream is encoded.')
        })
        if (type !== 0x11 || codec.replace(/\0+$/, '') !== 'S_VOBSUB' || !number)
          refuse('the extracted stream is not a DVD caption track.')
        track = { number, codecPrivate }
      })
    else if (element === 0x1f43b675) {
      const current = track ?? refuse('the extracted caption stream is malformed.')
      let cluster: number | null = null
      const block = (a: number, b: number) => {
        const number = size(a, b)
        if (number.value !== current.number || number.next + 3 > b)
          refuse('the extracted caption stream is malformed.')
        if (cluster === null) refuse('the extracted caption stream is malformed.')
        // Lacing (0x06) never occurs for a single subtitle packet.
        if (data[number.next + 2] & 0x06) refuse('the extracted caption stream is malformed.')
        const payload = data.subarray(number.next + 3, b)
        if (!payload.length) refuse('a caption packet is empty.')
        if (packets.length >= DVD_LIMITS.packets) refuse('the caption track has too many changes.')
        reserve(96)
        packets.push({ ms: cluster! + data.readInt16BE(number.next), data: payload })
      }
      children(from, to, (child, a, b) => {
        if (child === 0xe7) cluster = uint(a, b)
        else if (child === 0xa3) block(a, b)
        else if (child === 0xa0) {
          let blocks = 0
          children(a, b, (part, c, d) => {
            if (part !== 0xa1) return
            if (++blocks > 1) refuse('the extracted caption stream is malformed.')
            block(c, d)
          })
        }
      })
    }
  })
  const found = track as { number: number; codecPrivate: Buffer | null } | null
  if (!found) refuse('the extracted stream is not a DVD caption track.')
  // Milliseconds are the authoritative unit (the source time base is checked to be 1/1000).
  if (scale !== 1000000) refuse('caption times are not in exact milliseconds.')
  return { codecPrivate: found!.codecPrivate ?? Buffer.alloc(0), packets }
}

// ------------------------------------------------------------ codec private

/**
 * The VobSub header carried as codec private data (`size: WxH`, `palette:`
 * with 16 RGB entries). Display adjustments a VobSub renderer would apply
 * (origin, scale, contrast, time offset, custom colours) are refused unless
 * neutral, because FFmpeg ignores them and Lantern will not guess.
 */
export function readCodecPrivate(bytes: Buffer) {
  if (bytes.length > DVD_LIMITS.codecPrivateBytes) refuse('the caption header is too large.')
  const text = bytes.toString('latin1')
  let size: { width: number; height: number } | null = null,
    palette: number[] | null = null
  for (const raw of text.split(/[\r\n]+/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const colon = line.indexOf(':')
    const key = (colon < 0 ? line : line.slice(0, colon)).trim().toLowerCase(),
      value = colon < 0 ? '' : line.slice(colon + 1).trim()
    if (key === 'size') {
      if (size) refuse('the caption header repeats its canvas size.')
      const match = /^(\d{1,5})\s*x\s*(\d{1,5})$/i.exec(value)
      const width = Number(match?.[1]),
        height = Number(match?.[2])
      if (
        !match ||
        width < 2 ||
        height < 2 ||
        width > DVD_LIMITS.canvas ||
        height > DVD_LIMITS.canvas
      )
        refuse('the caption canvas size is invalid.')
      size = { width, height }
    } else if (key === 'palette') {
      if (palette) refuse('the caption header repeats its palette.')
      const entries = value.split(',').map((v) => v.trim())
      if (entries.length !== 16 || entries.some((e) => !/^[0-9a-f]{6}$/i.test(e)))
        refuse('the caption palette is invalid.')
      palette = entries.map((e) => parseInt(e, 16))
    } else if (key === 'org') {
      if (!/^0\s*,\s*0$/.test(value)) refuse('the caption header moves the captions.')
    } else if (key === 'scale') {
      if (!/^100%\s*,\s*100%$/.test(value)) refuse('the caption header rescales the captions.')
    } else if (key === 'alpha') {
      if (value !== '100%') refuse('the caption header changes caption contrast.')
    } else if (key === 'time offset' || key === 'delay') {
      if (!/^[+-]?0+(:0+)*$/.test(value)) refuse('the caption header shifts caption times.')
    } else if (key === 'custom colors') {
      if (!/^off\b/i.test(value)) refuse('the caption header replaces the caption colours.')
    }
  }
  if (!palette) refuse('the caption palette is unknown.')
  return { size: size as { width: number; height: number } | null, palette: palette! }
}

/** BT.601 limited-range [Y, Cr, Cb] of an RGB palette colour (SD DVD video's matrix). */
export function rgbToYCrCb(rgb: number): [number, number, number] {
  const r = (rgb >> 16) & 255,
    g = (rgb >> 8) & 255,
    b = rgb & 255
  const clamp = (v: number) => Math.min(255, Math.max(0, Math.round(v)))
  return [
    clamp(16 + (65.481 * r + 128.553 * g + 24.966 * b) / 255),
    clamp(128 + (112 * r - 93.786 * g - 18.214 * b) / 255),
    clamp(128 + (-37.797 * r - 74.203 * g + 112 * b) / 255),
  ]
}

// ------------------------------------------------------------ SPU units

type Command =
  | { kind: 'forced' | 'start' | 'stop' }
  | { kind: 'color' | 'alpha'; values: [number, number, number, number] }
  | { kind: 'area'; x1: number; x2: number; y1: number; y2: number }
  | { kind: 'offsets'; top: number; bottom: number }
type Sequence = { date: number; commands: Command[] }

/**
 * Validates one SPU unit's header and complete control chain before anything
 * is allocated for it: every pointer and command length is bounded by the
 * unit, the chain only moves forward (no loops), dates never go backwards.
 */
function readUnit(
  data: Buffer,
  reserve: (bytes: number) => void,
): { size: number; table: number; sequences: Sequence[] } {
  if (data.length < 4) refuse('a caption packet is truncated.')
  const size = data.readUInt16BE(0)
  if (size === 0) refuse('this track uses HD subpictures, which cannot be shown yet.')
  if (size > data.length) refuse('a caption packet is truncated.')
  const table = data.readUInt16BE(2)
  if (table < 4 || table + 5 > size) refuse('a caption packet has a malformed control table.')
  const sequences: Sequence[] = []
  let at = table,
    last = 0
  for (;;) {
    if (sequences.length >= DVD_LIMITS.controlsPerPacket)
      refuse('a caption packet has too many control sequences.')
    if (at + 5 > size) refuse('a caption control sequence is truncated.')
    reserve(64)
    const date = data.readUInt16BE(at),
      next = data.readUInt16BE(at + 2)
    if (date < last) refuse('caption control times go backwards.')
    last = date
    const commands: Command[] = []
    let p = at + 4
    const need = (n: number) => {
      if (p + n > size) refuse('a caption control sequence is truncated.')
    }
    const nibbles = (): [number, number, number, number] => {
      need(2)
      const v: [number, number, number, number] = [
        data[p + 1] & 15,
        data[p + 1] >> 4,
        data[p] & 15,
        data[p] >> 4,
      ]
      p += 2
      return v
    }
    for (let done = false; !done;) {
      need(1)
      const command = data[p++]
      // Includes the command object, possible values tuple and array entry.
      // Charge before constructing any of them, including invisible controls.
      if (command !== 0xff) reserve(128)
      if (command === 0x00) commands.push({ kind: 'forced' })
      else if (command === 0x01) commands.push({ kind: 'start' })
      else if (command === 0x02) commands.push({ kind: 'stop' })
      else if (command === 0x03) commands.push({ kind: 'color', values: nibbles() })
      else if (command === 0x04) commands.push({ kind: 'alpha', values: nibbles() })
      else if (command === 0x05) {
        need(6)
        commands.push({
          kind: 'area',
          x1: (data[p] << 4) | (data[p + 1] >> 4),
          x2: ((data[p + 1] & 15) << 8) | data[p + 2],
          y1: (data[p + 3] << 4) | (data[p + 4] >> 4),
          y2: ((data[p + 4] & 15) << 8) | data[p + 5],
        })
        p += 6
      } else if (command === 0x06) {
        need(4)
        commands.push({
          kind: 'offsets',
          top: data.readUInt16BE(p),
          bottom: data.readUInt16BE(p + 2),
        })
        p += 4
      } else if (command === 0x07)
        refuse('this track uses colour-change regions, which cannot be shown yet.')
      else if (command === 0xff) done = true
      else refuse('a caption packet contains an unknown command.')
    }
    sequences.push({ date, commands })
    if (next === at) break
    // Strictly forward, past this sequence's terminator: no loop can be built.
    if (next < p || next + 5 > size) refuse('a caption control chain is malformed.')
    at = next
  }
  return { size, table, sequences }
}

/**
 * Two-field 2-bit run-length decoding (`decode_run_2bit` rules): a code is
 * read nibble by nibble until it is at least 4, 16, 64 or four nibbles long;
 * `run << 2 | value`, a run of 0 fills the rest of the line, a run longer than
 * the rest of the line is invalid, and each line ends byte-aligned. Field 0
 * holds even lines, field 1 odd lines. Reads never pass the control table.
 * Returns the bytes consumed (charged against the track's walk budget).
 */
function walkFields(
  spu: Buffer,
  table: number,
  top: number,
  bottom: number,
  width: number,
  height: number,
  pixels?: Uint8Array,
) {
  let consumed = 0
  for (const parity of [0, 1]) {
    let nibble = (parity ? bottom : top) * 2
    const first = nibble,
      end = table * 2
    for (let y = parity; y < height; y += 2) {
      for (let x = 0; x < width;) {
        let value = 0
        for (let t = 1; value < t && t <= 0x40; t <<= 2) {
          if (nibble >= end) refuse('a caption image has truncated pixel data.')
          const byte = spu[nibble >> 1]
          value = (value << 4) | (nibble & 1 ? byte & 15 : byte >> 4)
          nibble++
        }
        const run = value < 4 ? width - x : value >> 2
        if (run > width - x) refuse('a caption image has a malformed row.')
        pixels?.fill(value & 3, y * width + x, y * width + x + run)
        x += run
      }
      nibble += nibble & 1
    }
    consumed += (nibble - first) / 2
  }
  return consumed
}

type Screen = PgsTrack['screens'][number]

/** Only these small bitmap arguments may survive in the decoder closure. */
function dvdObject(
  spu: Buffer,
  table: number,
  top: number,
  bottom: number,
  width: number,
  height: number,
): PgsTrack['objects'][number] {
  return {
    width,
    height,
    rle: spu,
    decode: (pixels: Uint8Array) => {
      walkFields(spu, table, top, bottom, width, height, pixels)
    },
  }
}

/**
 * Parses the extracted track into an immutable index. All structure is
 * validated and charged once, whatever the display mode: a malformed unit
 * refuses the track even when nothing in it is forced or ever shown.
 */
export function indexDvd(
  data: Buffer,
  maximumBytes = DVD_LIMITS.indexBytes,
  declared: { width: number; height: number } | null = null,
): PgsTrack {
  if (data.length > DVD_LIMITS.trackBytes) refuse('the caption track is too large.')
  let bytes = data.length
  const reserve = (amount: number) => {
    if (amount > maximumBytes - bytes) refuse('the caption index exceeds its memory budget.')
    bytes += amount
  }
  reserve(0)
  const extracted = readExtraction(data, reserve)
  const header = readCodecPrivate(extracted.codecPrivate)
  // The header's `size:` (Matroska), else the container's declared subtitle
  // frame (MP4 track header, as FFmpeg reads it). Never a bitmap's bounding box.
  if (
    header.size &&
    declared &&
    (header.size.width !== declared.width || header.size.height !== declared.height)
  )
    refuse('the caption canvas size is ambiguous.')
  const canvas = header.size ?? declared ?? refuse('the caption canvas size is unknown.')
  const ycrcb = header.palette.map(rgbToYCrCb)
  reserve(1024)
  const objects: PgsTrack['objects'] = []
  const palettes: Uint8Array[] = []
  const paletteSerials = new Map<number, number>()
  const paletteFor = (colors: number[], alpha: number[]) => {
    const key = colors.reduce((k, c, i) => k | (c << (4 * i)) | (alpha[i] << (16 + 4 * i)), 0)
    let serial = paletteSerials.get(key)
    if (serial === undefined) {
      reserve(1152 + 32)
      const table = new Uint8Array(1024)
      for (let i = 0; i < 4; i++) {
        const [y, cr, cb] = ycrcb[colors[i]]
        // Straight alpha: contrast nibble × 17 (0 transparent … 15 opaque), as FFmpeg.
        table.set([y, cr, cb, alpha[i] * 17], i * 4)
      }
      serial = palettes.length
      palettes.push(table)
      paletteSerials.set(key, serial)
    }
    return serial
  }
  let walked = 0
  type Unit = { start: number; events: Screen[] }
  const units: Unit[] = []
  let previousMs = -Infinity
  for (const packet of extracted.packets) {
    if (packet.ms < previousMs) refuse('caption times go backwards.')
    previousMs = packet.ms
    const at = packet.ms / 1000
    if (at < -DVD_LIMITS.preStartSeconds || at > DVD_LIMITS.maximumSeconds)
      refuse('caption times are outside the supported range.')
    reserve(128)
    const unit = readUnit(packet.data, reserve)
    const spu = packet.data.subarray(0, unit.size)
    const local = new Map<string, number>()
    const objectFor = (
      area: { x1: number; x2: number; y1: number; y2: number },
      offsets: { top: number; bottom: number },
    ) => {
      const width = area.x2 - area.x1 + 1,
        height = area.y2 - area.y1 + 1
      const key = `${area.x1},${area.y1},${width},${height},${offsets.top},${offsets.bottom}`
      let serial = local.get(key)
      if (serial !== undefined) return serial
      if (local.size >= DVD_LIMITS.objectsPerPacket)
        refuse('a caption packet defines too many images.')
      if (
        offsets.top < 4 ||
        offsets.top >= unit.table ||
        offsets.bottom < 4 ||
        offsets.bottom >= unit.table
      )
        refuse('a caption image lies outside its pixel data.')
      // Every image is validated once, before any frame could use it.
      walked += walkFields(spu, unit.table, offsets.top, offsets.bottom, width, height)
      if (walked > DVD_LIMITS.walkedBytes) refuse('the caption track is too complex to index.')
      reserve(256)
      objects.push(dvdObject(spu, unit.table, offsets.top, offsets.bottom, width, height))
      serial = objects.length - 1
      local.set(key, serial)
      return serial
    }
    let display = false,
      forced = false,
      colors: number[] | null = null,
      alpha: number[] | null = null,
      area: { x1: number; x2: number; y1: number; y2: number } | null = null,
      offsets: { top: number; bottom: number } | null = null
    const events: Screen[] = []
    for (const sequence of unit.sequences) {
      for (const c of sequence.commands) {
        if (c.kind === 'forced') {
          // FSTA_DSP: shown even with subtitles off, until STP_DSP or the next unit.
          display = true
          forced = true
        } else if (c.kind === 'start') display = true
        else if (c.kind === 'stop') {
          display = false
          forced = false
        } else if (c.kind === 'color') colors = c.values
        else if (c.kind === 'alpha') alpha = c.values
        else if (c.kind === 'area') {
          if (c.x2 < c.x1 || c.y2 < c.y1) refuse('a caption area is malformed.')
          if (c.x2 >= canvas.width || c.y2 >= canvas.height)
            refuse('a caption image lies outside its canvas.')
          area = { x1: c.x1, x2: c.x2, y1: c.y1, y2: c.y2 }
        } else if (c.kind === 'offsets') offsets = { top: c.top, bottom: c.bottom }
      }
      const object = area && offsets ? objectFor(area, offsets) : null
      if (display && (object === null || !colors || !alpha))
        refuse('a caption is shown without its colours, contrast or area.')
      const time = at + sequence.date * DATE
      if (time > DVD_LIMITS.maximumSeconds) refuse('the caption track is too long.')
      const visible = display && alpha!.some((a) => a > 0)
      reserve(160)
      events.push({
        at: time,
        palette: visible ? paletteFor(colors!, alpha!) : -1,
        objects: visible
          ? [
              {
                object: object!,
                x: area!.x1,
                y: area!.y1,
                ...(forced ? { forced: true as const } : {}),
              },
            ]
          : [],
      })
    }
    units.push({ start: events[0].at, events })
  }
  // A unit is in force from its first control sequence until the first control
  // sequence of the next unit that takes over (the earliest later start).
  const screens: Screen[] = []
  let until = Infinity,
    forcedObjects = 0
  const kept: Screen[][] = []
  for (let i = units.length - 1; i >= 0; i--) {
    const unit = units[i]
    if (unit.start >= until) {
      kept.push([])
      continue
    }
    kept.push(unit.events.filter((e) => e.at < until))
    until = unit.start
  }
  kept.reverse()
  const same = (a: Screen, b: Screen) =>
    a.palette === b.palette &&
    a.objects.length === b.objects.length &&
    a.objects.every(
      (o, i) =>
        o.object === b.objects[i].object &&
        o.x === b.objects[i].x &&
        o.y === b.objects[i].y &&
        !!o.forced === !!b.objects[i].forced,
    )
  for (const events of kept)
    for (const event of events) {
      const last = screens.at(-1)
      if (last && last.at === event.at) screens.pop()
      const before = screens.at(-1)
      if (before ? same(before, event) : !event.objects.length) continue
      screens.push(event)
      if (screens.length > DVD_LIMITS.screens) refuse('the caption track has too many changes.')
    }
  for (const screen of screens) for (const o of screen.objects) if (o.forced) forcedObjects++
  return {
    width: canvas.width,
    height: canvas.height,
    screens,
    objects,
    palettes,
    forcedObjects,
    bytes,
  }
}
