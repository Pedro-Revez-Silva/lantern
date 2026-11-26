import { fail } from './store.ts'
import type { PgsTrack } from './pgs-captions.ts'
import type { Timeline } from './episode-segments.ts'
import { rgbToYCrCb } from './dvd-captions.ts'
import { DVB_STREAM_LIMITS, readDvbExtraction, type DvbStream } from './dvb-caption-stream.ts'

/**
 * Embedded DVB bitmap captions (`dvb_subtitle`, ETSI EN 300 743) burned into
 * adaptive VOD (docs/dvb-bitmap-captions.md).
 *
 * A DVB service is a sequence of display sets (one PTS each). Segments build
 * up a per-epoch decoder state: a page of visible regions with positions
 * (PCS), regions with a size, depth, CLUT family and object list (RCS), CLUT
 * families of 4/16/256 entries over normative defaults (CDS), and objects
 * whose run-length pixel data is rendered into every region listing them as
 * it is decoded (ODS). Regions keep their pixels across display sets; a page
 * instance shows the listed regions as they are at its PTS until the next
 * instance or its time-out. A mode change resets the state.
 *
 * Lantern runs this state machine once over the stream-copied track (exact
 * 90 kHz times, dvb-caption-stream.ts) and keeps immutable, run-length
 * compressed region snapshots plus per-region palettes in the shared
 * screen/object/palette form (`PgsTrack`). Chunks then use the existing
 * renderer and the reviewed-range frame mapping unchanged. Everything that is
 * missing, ambiguous or not supported (characters, progressive/UHD coding,
 * stereoscopic services) is refused, never guessed.
 */
export const DVB_CODEC = 'dvb_subtitle'
/** Derived-chunk identity: never equal to PGS, DVD, Off, another stream. */
export const DVB_RENDERER = 'dvb-burn-v1'
/** Extracted stream identity (private single-service MPEG-TS stream copy). */
export const DVB_TRACK = 'dvb-track-v1'
export const DVB_LIMITS = {
  trackBytes: DVB_STREAM_LIMITS.trackBytes,
  /** Input, packet copies, decoder state, snapshots, palettes and screens. */
  indexBytes: DVB_STREAM_LIMITS.indexBytes,
  extractionMs: 180000,
  /** Segments of the selected service in one display set. */
  segmentsPerSet: 512,
  /** Regions one page may list, and regions/objects per epoch. */
  regionsPerPage: 16,
  regionsPerEpoch: 64,
  objectsPerRegion: 256,
  objectsPerEpoch: 4096,
  clutsPerEpoch: 64,
  /** EN 300 743 §5.2.1 pixel buffer (320 kbytes, the DDS decoder model) in bits. */
  pixelBufferBits: 320 * 1024 * 8,
  /** Fill, object and snapshot pixel operations over the whole track. */
  workPixels: 1024 * 1048576,
  /** Resolved screen changes over the whole track. */
  screens: 60000,
  maximumSeconds: 13 * 3600,
  /** Display sizes are 12-bit (display_width/height ≤ 4095, plus one). */
  canvas: 4096,
}
export const DVB_FORCED_UNAVAILABLE =
  'DVB captions do not mark any captions as forced, so Forced captions only is not available for this track. Choose All captions, another track, or turn captions off.'

const refuse = (reason: string): never =>
  fail(409, `These DVB captions can't be shown: ${reason}`) as never

// ------------------------------------------------------------ capability

const sarValue = (value: unknown) => {
  const text = String(value || '1:1')
  if (['1:1', '0:1', 'N/A'].includes(text)) return 1
  const match = /^([1-9]\d{0,4}):([1-9]\d{0,4})$/.exec(text)
  return match ? Number(match[1]) / Number(match[2]) : null
}

/**
 * The source container origin in exact 90 kHz ticks, or null when the probed
 * start time is not on that grid (it is printed with microsecond precision,
 * so a tick-exact origin is recovered within 0.05 tick).
 */
export function dvbOriginTicks(formatStart: unknown) {
  const text = formatStart == null ? '0' : String(formatStart)
  if (!/^-?\d+(\.\d+)?$/.test(text.trim())) return null
  const ticks = Number(text) * 90000,
    rounded = Math.round(ticks)
  return Number.isSafeInteger(rounded) && Math.abs(ticks - rounded) <= 0.05 ? rounded : null
}

/**
 * Why a probed `dvb_subtitle` stream can or cannot be burned into this
 * source. Region coordinates are the coded picture's, so non-square SD
 * pixels are supported (composed in coded coordinates, then scaled with the
 * picture). The display size is checked against the video when the track is
 * indexed at start, before any session exists.
 */
export function dvbCapability(
  stream: { codec_name?: string; time_base?: string },
  video: {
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
      reason: 'This video’s pixel shape cannot be used for burned-in DVB captions.',
    }
  // Matroska milliseconds and MPEG-TS ticks are both exact on the 90 kHz clock.
  if (
    !['1/1000', '1/90000'].includes(String(stream.time_base)) ||
    dvbOriginTicks(formatStart) === null
  )
    return {
      available: false,
      reason: 'This DVB caption track’s timing cannot be kept exact yet.',
    }
  if (duration > DVB_LIMITS.maximumSeconds)
    return { available: false, reason: 'This video is too long for burned-in captions.' }
  return { available: true, reason: null }
}

/** The bitmap stream is one of the reviewed (immutable) timeline's DVB streams. */
export function reviewedDvbStream(t: Timeline, stream: { index?: number; codec_name?: string }) {
  return t.subtitles.some(
    (s) => s.index === stream.index && s.codec === DVB_CODEC && s.codec === stream.codec_name,
  )
}

// ------------------------------------------------------------ normative tables

/** BT.601 limited-range [Y, Cr, Cb, alpha] of an RGB colour with transparency t (0..1). */
function entry(r: number, g: number, b: number, t: number) {
  if (t >= 1) return [16, 128, 128, 0]
  const [y, cr, cb] = rgbToYCrCb((r << 16) | (g << 8) | b)
  return [y, cr, cb, Math.floor(255 * (1 - t))]
}
/**
 * Fractions in sixths of full intensity (16.7 %, 33.3 %, 50 %, 66.7 %, 100 %),
 * truncated to 8 bits like the T mapping below (50 % is 127).
 */
const sixth = (n: number) => Math.floor((255 * n) / 6)
const bit = (value: number, from: number, width: number) => (value >> (width - from)) & 1

/** EN 300 743 §10.1–10.3 default CLUT contents, as [Y, Cr, Cb, A] per entry. */
export const DVB_DEFAULT_CLUTS = (() => {
  const c4 = new Uint8Array(16),
    c16 = new Uint8Array(64),
    c256 = new Uint8Array(1024)
  const four = [
    entry(0, 0, 0, 1),
    entry(255, 255, 255, 0),
    entry(0, 0, 0, 0),
    entry(127, 127, 127, 0),
  ]
  four.forEach((e, i) => c4.set(e, i * 4))
  for (let i = 0; i < 16; i++) {
    const b = (n: number) => bit(i, n, 4)
    const e =
      b(1) === 0
        ? b(2) + b(3) + b(4) === 0
          ? entry(0, 0, 0, 1)
          : entry(255 * b(4), 255 * b(3), 255 * b(2), 0)
        : entry(sixth(3 * b(4)), sixth(3 * b(3)), sixth(3 * b(2)), 0)
    c16.set(e, i * 4)
  }
  for (let i = 0; i < 256; i++) {
    const b = (n: number) => bit(i, n, 8)
    let e: number[]
    if (b(1) === 0 && b(5) === 0) {
      if (b(2) + b(3) + b(4) === 0)
        e =
          b(6) + b(7) + b(8) === 0
            ? entry(0, 0, 0, 1)
            : entry(255 * b(8), 255 * b(7), 255 * b(6), 0.75)
      else
        e = entry(
          sixth(2 * b(8) + 4 * b(4)),
          sixth(2 * b(7) + 4 * b(3)),
          sixth(2 * b(6) + 4 * b(2)),
          0,
        )
    } else if (b(1) === 0)
      e = entry(
        sixth(2 * b(8) + 4 * b(4)),
        sixth(2 * b(7) + 4 * b(3)),
        sixth(2 * b(6) + 4 * b(2)),
        0.5,
      )
    else if (b(5) === 0)
      e = entry(
        sixth(b(8) + 2 * b(4) + 3),
        sixth(b(7) + 2 * b(3) + 3),
        sixth(b(6) + 2 * b(2) + 3),
        0,
      )
    else e = entry(sixth(b(8) + 2 * b(4)), sixth(b(7) + 2 * b(3)), sixth(b(6) + 2 * b(2)), 0)
    c256.set(e, i * 4)
  }
  return { 2: c4, 4: c16, 8: c256 } as Record<2 | 4 | 8, Uint8Array>
})()
/** §10.4–10.6 default map tables (2→4, 2→8, 4→8). */
const DEFAULT_MAPS = {
  '24': [0x0, 0x7, 0x8, 0xf],
  '28': [0x00, 0x77, 0x88, 0xff],
  '48': Array.from({ length: 16 }, (_, i) => i * 0x11),
}
type MapName = keyof typeof DEFAULT_MAPS

/**
 * CDS T value: 0 is opaque and "the maximum value plus one" fully
 * transparent, linear between (§7.2.4). The 8-bit opacity is that line
 * truncated, floor(255 × (256 − T) / 256), which is exactly 255 − T.
 */
const alphaOf = (t: number) => 255 - t

// ------------------------------------------------------------ snapshots

/**
 * Immutable compressed region contents. Each row is a list of runs: a varint
 * `run << 1 | undefined`, then the code byte for defined runs. Undefined
 * pixels (never filled or drawn) are never drawn. `boxes` holds, per used
 * code, the bounding box of its pixels: [code, x0, y0, x1, y1] (exclusive).
 */
type Snapshot = {
  width: number
  height: number
  rle: Buffer
  undefinedPixels: boolean
  boxes: Int32Array
  /** Renderer object serial (allocated lazily, once). */
  serial: number
  /** Placement crops by palette serial (null: nothing visible). */
  crops: Map<number, { x: number; y: number; width: number; height: number } | null>
}

/** Only these small arguments may survive in the renderer's decoder closure. */
function snapshotObject(
  rle: Buffer,
  width: number,
  height: number,
  undefinedCode: number,
): PgsTrack['objects'][number] {
  return {
    width,
    height,
    rle,
    decode: (pixels: Uint8Array) => {
      let at = 0,
        p = 0
      const end = width * height
      while (p < end) {
        let value = 0,
          shift = 0,
          byte: number
        do {
          byte = rle[at++]
          value += (byte & 0x7f) * 2 ** shift
          shift += 7
        } while (byte & 0x80)
        const run = Math.floor(value / 2)
        pixels.fill(value % 2 ? undefinedCode : rle[at++], p, p + run)
        p += run
      }
    },
  }
}

// ------------------------------------------------------------ decoder state

type Region = {
  width: number
  height: number
  depth: 2 | 4 | 8
  compatibility: number
  clut: number
  version: number
  body: Buffer
  objects: { object: number; x: number; y: number }[]
  /** Region pixel codes; 256 = undefined (never filled or drawn). */
  pixels: Uint16Array
  changed: boolean
  snapshot: Snapshot | null
  /** Where each object was last drawn since the last fill, as "x,y" keys. */
  drawn: Map<number, Set<string>>
}
type Family = { tables: Partial<Record<2 | 4 | 8, Uint8Array>>; serial: number }

type DisplaySet = {
  ticks: number
  rank: number
  segments: number
  skip: boolean
  dds: boolean
  pcs: boolean
  modified: Set<number>
  sent: Set<number>
}

/**
 * Indexes one extracted DVB service. Every segment of the selected pages is
 * validated (lengths, counts, dimensions, code strings, run lengths and
 * maps) before it changes or retains anything, whether or not its result is
 * ever visible. The budget charges the input and its packet copies, every
 * region buffer and temporary, compressed snapshots, palettes, screens and
 * decoder closures before allocation.
 */
export function indexDvbTrack(
  data: Buffer,
  originTicks: number,
  maximumBytes = DVB_LIMITS.indexBytes,
): PgsTrack {
  return indexDvb(readDvbExtraction(data, originTicks, maximumBytes), maximumBytes)
}

export function indexDvb(stream: DvbStream, maximumBytes = DVB_LIMITS.indexBytes): PgsTrack {
  let bytes = stream.bytes,
    kept = 4096
  const reserve = (amount: number) => {
    if (amount > maximumBytes - bytes) refuse('the caption index exceeds its memory budget.')
    bytes += amount
  }
  /** Charged like everything else, and also counted as retained by the index. */
  const keep = (amount: number) => {
    reserve(amount)
    kept += amount
  }
  reserve(kept)
  const type = stream.subtitleType
  if (type === 0x15 || type === 0x25)
    refuse('this track is for stereoscopic (3D) video, which cannot be shown yet.')
  if (type === 0x16 || type === 0x26)
    refuse('this track uses UHD subtitle coding, which cannot be shown yet.')
  if (!((type >= 0x10 && type <= 0x14) || (type >= 0x20 && type <= 0x24)))
    refuse('this caption service type is not a supported DVB subtitle type.')
  const composition = stream.compositionPage,
    ancillary = stream.ancillaryPage,
    shared = ancillary !== composition

  let work = 0
  const charge = (pixels: number) => {
    work += pixels
    if (work > DVB_LIMITS.workPixels) refuse('the caption track is too complex to index.')
  }

  // Track-wide display size (§5.1.3): from the DDS, else 720x576. Fixed for the track.
  let canvas: { width: number; height: number } | null = null,
    legacy = false,
    window = { x: 0, y: 0, width: 0, height: 0 }
  // Epoch state.
  let acquired = false
  let regions = new Map<number, Region>(),
    families = new Map<string, Family>(),
    objectPages = new Map<number, number>(),
    page = { version: -1, timeout: 0, list: [] as { region: number; x: number; y: number }[] }
  let familySerial = 0
  const reset = () => {
    regions = new Map()
    families = new Map()
    objectPages = new Map()
    page = { version: -1, timeout: 0, list: [] }
  }

  // Outputs.
  const objects: PgsTrack['objects'] = [],
    palettes: Uint8Array[] = [],
    paletteSerials = new Map<string, number>(),
    screens: PgsTrack['screens'] = []
  let scratch = new Uint8Array(0)
  type Placement = PgsTrack['screens'][number]['objects'][number]
  let instance: { ticks: number; visible: boolean; timeout: number } | null = null
  const sameScreen = (a: Placement[], b: Placement[]) =>
    a.length === b.length &&
    a.every((p, i) => {
      const q = b[i]
      return (
        p.object === q.object &&
        p.x === q.x &&
        p.y === q.y &&
        p.palette === q.palette &&
        JSON.stringify(p.crop ?? null) === JSON.stringify(q.crop ?? null)
      )
    })
  const push = (ticks: number, placements: Placement[]) => {
    if (ticks / 90000 > DVB_LIMITS.maximumSeconds) refuse('the caption track is too long.')
    let last = screens.at(-1)
    if (last && last.at === ticks / 90000) {
      screens.pop()
      last = screens.at(-1)
    }
    if (last ? sameScreen(last.objects, placements) : !placements.length) return
    keep(128 + placements.length * 96)
    screens.push({ at: ticks / 90000, palette: -1, objects: placements })
    if (screens.length > DVB_LIMITS.screens) refuse('the caption track has too many changes.')
  }
  /** A page instance ends at the next one or at its time-out (§7.2.2). */
  const expire = (before: number) => {
    if (!instance?.visible) return
    const end = instance.ticks + instance.timeout * 90000
    if (end < before) {
      push(end, [])
      instance.visible = false
    }
  }

  const familyFor = (id: number) => {
    const own = families.get(`${composition}:${id}`),
      other = shared ? families.get(`${ancillary}:${id}`) : undefined
    if (own && other) refuse('two caption pages define the same palette.')
    return own ?? other ?? null
  }
  // Palettes are immutable and shared by content: a CLUT re-sent after a mode
  // change, or retransmitted, keeps the same serial (and screens merge).
  const byContent = new Map<string, number>()
  const paletteFor = (region: Region, undefinedCode: number) => {
    const family = familyFor(region.clut)
    const key = `${family ? family.serial : `default`}:${region.depth}:${undefinedCode}`
    let serial = paletteSerials.get(key)
    if (serial === undefined) {
      reserve(64)
      const table = new Uint8Array(1024)
      table.set(family?.tables[region.depth] ?? DVB_DEFAULT_CLUTS[region.depth])
      // Never-drawn pixels keep a transparent code outside the region's own codes.
      if (undefinedCode < 256) table.set([16, 128, 128, 0], undefinedCode * 4)
      const content = Buffer.from(table.buffer).toString('latin1')
      serial = byContent.get(content)
      if (serial === undefined) {
        keep(1024 + 1024 + 160)
        serial = palettes.length
        palettes.push(table)
        byContent.set(content, serial)
      }
      paletteSerials.set(key, serial)
    }
    return serial
  }

  /** Compresses a region's pixels; reuses the previous snapshot when unchanged. */
  const snapshot = (region: Region) => {
    if (!region.changed && region.snapshot) return region.snapshot
    const { width, height, pixels } = region
    charge(width * height)
    const worst = width * height * 4
    if (scratch.length < worst) {
      reserve(worst - scratch.length)
      scratch = new Uint8Array(worst)
    }
    let at = 0,
      undefinedPixels = false
    const boxes = new Map<number, number[]>()
    for (let y = 0; y < height; y++) {
      const row = y * width
      for (let x = 0; x < width;) {
        const value = pixels[row + x]
        let n = 1
        while (x + n < width && pixels[row + x + n] === value) n++
        let v = n * 2 + (value === 256 ? 1 : 0)
        while (v >= 0x80) {
          scratch[at++] = (v & 0x7f) | 0x80
          v = Math.floor(v / 128)
        }
        scratch[at++] = v
        if (value === 256) undefinedPixels = true
        else {
          scratch[at++] = value
          const box = boxes.get(value)
          if (!box) boxes.set(value, [x, y, x + n, y + 1])
          else {
            box[0] = Math.min(box[0], x)
            box[2] = Math.max(box[2], x + n)
            box[3] = y + 1
          }
        }
        x += n
      }
    }
    region.changed = false
    const previous = region.snapshot
    if (
      previous &&
      previous.rle.length === at &&
      Buffer.from(scratch.buffer, scratch.byteOffset, at).equals(previous.rle)
    )
      return previous
    keep(at + 512 + boxes.size * 20)
    const rle = Buffer.from(scratch.subarray(0, at))
    const flat = new Int32Array(boxes.size * 5)
    let i = 0
    for (const [code, box] of boxes) flat.set([code, ...box], 5 * i++)
    region.snapshot = {
      width,
      height,
      rle,
      undefinedPixels,
      boxes: flat,
      serial: -1,
      crops: new Map(),
    }
    return region.snapshot
  }

  /** Visible placement of a region at a display position, or null when nothing is visible. */
  const place = (region: Region, x: number, y: number): Placement | null => {
    const shot = snapshot(region)
    let undefinedCode = 256
    if (shot.undefinedPixels) {
      // A code no defined pixel uses (2- and 4-bit regions always leave 255 free).
      const used = new Set<number>()
      for (let i = 0; i < shot.boxes.length; i += 5) used.add(shot.boxes[i])
      undefinedCode = 255
      while (undefinedCode >= 0 && used.has(undefinedCode)) undefinedCode--
      if (undefinedCode < 0) refuse('a caption region has undrawn pixels and no free colour.')
    }
    const palette = paletteFor(region, undefinedCode)
    let crop = shot.crops.get(palette)
    if (crop === undefined) {
      const table = palettes[palette]
      let x0 = Infinity,
        y0 = Infinity,
        x1 = 0,
        y1 = 0
      for (let i = 0; i < shot.boxes.length; i += 5) {
        if (!table[shot.boxes[i] * 4 + 3]) continue
        x0 = Math.min(x0, shot.boxes[i + 1])
        y0 = Math.min(y0, shot.boxes[i + 2])
        x1 = Math.max(x1, shot.boxes[i + 3])
        y1 = Math.max(y1, shot.boxes[i + 4])
      }
      keep(64)
      crop = x1 > x0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null
      shot.crops.set(palette, crop)
    }
    if (!crop) return null
    if (shot.serial < 0) {
      keep(256)
      objects.push(snapshotObject(shot.rle, shot.width, shot.height, undefinedCode))
      shot.serial = objects.length - 1
    }
    const whole = crop.width === shot.width && crop.height === shot.height
    return {
      object: shot.serial,
      x: x + crop.x,
      y: y + crop.y,
      palette,
      ...(whole ? {} : { crop: { ...crop } }),
    }
  }

  // ---------------------------------------------------------- pixel data

  /**
   * One field's pixel-data sub-blocks (§7.2.5.1–7.2.5.2) written into
   * `targets` (every region listing the object, at its position), or only
   * validated when there is none. Map tables start at their defaults.
   */
  const field = (
    data: Buffer,
    start: number,
    end: number,
    parity: 0 | 1,
    targets: { region: Region; x: number; y: number }[],
    nonModifying: boolean,
    inherited: Set<MapName> | null,
  ) => {
    const maps: Record<MapName, number[]> = {
      '24': DEFAULT_MAPS['24'],
      '28': DEFAULT_MAPS['28'],
      '48': DEFAULT_MAPS['48'],
    }
    const redefined = new Set<MapName>()
    let x = 0,
      line = 0,
      at = start
    const depths = targets.map((t) => t.region.depth)
    const put = (count: number, code: number, bits: 2 | 4 | 8) => {
      if (count < 1) refuse('a caption image has a malformed run.')
      if (x + count > DVB_LIMITS.canvas || line * 2 + parity >= DVB_LIMITS.canvas)
        refuse('a caption image is larger than any caption display.')
      targets.forEach((t, i) => {
        const depth = depths[i]
        if (bits > depth) refuse('a caption image uses more colours than its region.')
        const name: MapName | null =
          bits === depth ? null : bits === 2 ? (depth === 4 ? '24' : '28') : '48'
        if (name && inherited?.has(name) && !redefined.has(name))
          refuse('a caption image’s colour map is ambiguous between its fields.')
        const mapped = name ? maps[name][code] : code
        if (nonModifying && (code === 1) !== (mapped === 1))
          refuse('a caption image’s see-through colour is ambiguous.')
        const r = t.region,
          px = t.x + x,
          py = t.y + line * 2 + parity
        if (py >= r.height || px + count > r.width)
          refuse('a caption image lies outside its region.')
        if (nonModifying && code === 1) return
        const from = py * r.width + px
        r.pixels.fill(mapped, from, from + count)
        r.changed = true
        charge(count)
      })
      x += count
    }
    while (at < end) {
      const type = data[at++]
      if (type === 0x10 || type === 0x11 || type === 0x12) {
        const bits = type === 0x10 ? 2 : type === 0x11 ? 4 : 8
        // Bit reader over [at, end): every read is bounded by the field.
        let position = at * 8
        const limit = end * 8
        const read = (n: number) => {
          if (position + n > limit) refuse('a caption image has truncated pixel data.')
          let value = 0
          for (let i = 0; i < n; i++, position++)
            value = (value << 1) | ((data[position >> 3] >> (7 - (position & 7))) & 1)
          return value
        }
        for (let done = false; !done;) {
          if (bits === 2) {
            const code = read(2)
            if (code) put(1, code, 2)
            else if (read(1)) {
              const run = read(3) + 3
              put(run, read(2), 2)
            } else if (read(1)) put(1, 0, 2)
            else {
              const s3 = read(2)
              if (s3 === 0) done = true
              else if (s3 === 1) put(2, 0, 2)
              else if (s3 === 2) {
                const run = read(4) + 12
                put(run, read(2), 2)
              } else {
                const run = read(8) + 29
                put(run, read(2), 2)
              }
            }
          } else if (bits === 4) {
            const code = read(4)
            if (code) put(1, code, 4)
            else if (!read(1)) {
              const run = read(3)
              if (run) put(run + 2, 0, 4)
              else done = true
            } else if (!read(1)) {
              const run = read(2) + 4
              put(run, read(4), 4)
            } else {
              const s3 = read(2)
              if (s3 === 0) put(1, 0, 4)
              else if (s3 === 1) put(2, 0, 4)
              else if (s3 === 2) {
                const run = read(4) + 9
                put(run, read(4), 4)
              } else {
                const run = read(8) + 25
                put(run, read(4), 4)
              }
            }
          } else {
            const code = read(8)
            if (code) put(1, code, 8)
            else if (!read(1)) {
              const run = read(7)
              if (run) put(run, 0, 8)
              else done = true
            } else {
              const run = read(7)
              if (run < 3) refuse('a caption image has a malformed run.')
              put(run, read(8), 8)
            }
          }
        }
        // Stuffing to the byte boundary must be zero bits.
        while (position & 7) if (read(1)) refuse('a caption image has malformed stuffing.')
        at = position >> 3
      } else if (type === 0x20 || type === 0x21 || type === 0x22) {
        const name: MapName = type === 0x20 ? '24' : type === 0x21 ? '28' : '48',
          size = type === 0x20 ? 2 : type === 0x21 ? 4 : 16
        if (at + size > end) refuse('a caption colour map is truncated.')
        maps[name] =
          type === 0x20
            ? [data[at] >> 4, data[at] & 15, data[at + 1] >> 4, data[at + 1] & 15]
            : Array.from(data.subarray(at, at + size))
        redefined.add(name)
        at += size
      } else if (type === 0xf0) {
        x = 0
        line++
      } else refuse('a caption image contains an unknown data type.')
    }
    return redefined
  }

  // ---------------------------------------------------------- segments

  let set: DisplaySet | null = null
  const finish = () => {
    const current = set
    set = null
    if (!current || current.skip || !acquired) return
    // A modifying region update must not rely on images it does not send
    // unless they are already drawn exactly there: a decoder that keeps
    // decoded objects would draw them, one that does not would not.
    for (const id of current.modified) {
      const region = regions.get(id)!
      for (const o of region.objects)
        if (!current.sent.has(o.object) && !region.drawn.get(o.object)?.has(`${o.x},${o.y}`))
          refuse('a caption region update refers to an image it does not send.')
    }
    expire(current.ticks)
    const placements: Placement[] = []
    const used: { top: number; bottom: number; left: number; right: number }[] = []
    for (const shown of page.list) {
      const region =
        regions.get(shown.region) ?? refuse('a caption page shows a region that is not defined.')
      if (shown.x + region.width > window.width || shown.y + region.height > window.height)
        refuse('a caption region lies outside its display.')
      const box = {
        left: window.x + shown.x,
        top: window.y + shown.y,
        right: window.x + shown.x + region.width,
        bottom: window.y + shown.y + region.height,
      }
      if (
        used.some(
          (b) =>
            b.left < box.right && box.left < b.right && b.top < box.bottom && box.top < b.bottom,
        )
      )
        refuse('caption regions overlap.')
      used.push(box)
      const placement = place(region, box.left, box.top)
      if (placement) placements.push(placement)
    }
    if (placements.length && !page.timeout) refuse('a caption page has no display time.')
    instance = { ticks: current.ticks, visible: placements.length > 0, timeout: page.timeout }
    push(current.ticks, placements)
  }

  const rankOf = (kind: number) => (kind === 0x14 ? 0 : kind === 0x10 ? 1 : kind === 0x11 ? 2 : 3)

  for (const packet of stream.packets) {
    if (set && set.ticks !== packet.atTicks) finish()
    const data = packet.data
    let at = 0
    while (at < data.length) {
      if (data.length - at < 6 || data[at] !== 0x0f) refuse('a caption packet is malformed.')
      const kind = data[at + 1],
        pageId = data.readUInt16BE(at + 2),
        length = data.readUInt16BE(at + 4)
      const from = at + 6,
        to = from + length
      if (to > data.length) refuse('a caption segment is truncated.')
      at = to
      if (pageId !== composition && pageId !== ancillary) continue
      const body = data.subarray(from, to)
      const isComposition = pageId === composition
      if (!set) {
        reserve(256)
        set = {
          ticks: packet.atTicks,
          rank: 0,
          segments: 0,
          skip: false,
          dds: false,
          pcs: false,
          modified: new Set(),
          sent: new Set(),
        }
      }
      const current: DisplaySet = set
      if (++current.segments > DVB_LIMITS.segmentsPerSet)
        refuse('a caption update has too many segments.')
      if (kind === 0x80) {
        if (length) refuse('a caption packet is malformed.')
        finish()
        continue
      }
      // Display definition, page, regions, then images: an image is drawn where
      // the regions listed it, and a mode change would discard earlier state.
      // Palettes only apply at display time and may follow the page in any
      // order (FFmpeg's encoder writes them before the regions).
      if (kind === 0x12) current.rank = Math.max(current.rank, 1.5)
      else if ([0x10, 0x11, 0x13, 0x14].includes(kind)) {
        const rank = rankOf(kind)
        if (rank < current.rank) refuse('caption segments are out of order.')
        current.rank = rank
      }
      if (kind === 0x14) {
        // Display definition (§7.2.1).
        if (!isComposition && shared) refuse('the caption display is defined on a shared page.')
        if (current.dds) refuse('a caption update defines its display twice.')
        current.dds = true
        if (length < 5) refuse('the caption display definition is malformed.')
        const windowed = !!(body[0] & 0x08)
        if (length !== (windowed ? 13 : 5)) refuse('the caption display definition is malformed.')
        const width = body.readUInt16BE(1) + 1,
          height = body.readUInt16BE(3) + 1
        if (width > DVB_LIMITS.canvas || height > DVB_LIMITS.canvas)
          refuse('the caption display size is invalid.')
        let w = { x: 0, y: 0, width, height }
        if (windowed) {
          const x0 = body.readUInt16BE(5),
            x1 = body.readUInt16BE(7),
            y0 = body.readUInt16BE(9),
            y1 = body.readUInt16BE(11)
          if (x1 < x0 || y1 < y0 || x1 >= width || y1 >= height)
            refuse('the caption display window is invalid.')
          w = { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 }
        }
        if (current.skip) continue
        if (legacy) refuse('the caption display size is ambiguous.')
        if (canvas && (canvas.width !== width || canvas.height !== height))
          refuse('the caption display size changes.')
        canvas = { width, height }
        window = w
        continue
      }
      if (kind === 0x10) {
        // Page composition (§7.2.2).
        if (!isComposition) refuse('a caption page is sent on a shared page.')
        if (current.pcs) refuse('a caption update has two page compositions.')
        current.pcs = true
        if (length < 2 || (length - 2) % 6) refuse('a caption page composition is malformed.')
        const timeout = body[0],
          version = body[1] >> 4,
          state = (body[1] >> 2) & 3
        if (state === 3) refuse('a caption page uses a reserved state.')
        const count = (length - 2) / 6
        if (count > DVB_LIMITS.regionsPerPage) refuse('a caption page shows too many regions.')
        reserve(64 + count * 48)
        const list: typeof page.list = []
        for (let i = 0; i < count; i++) {
          const o = 2 + i * 6,
            region = body[o]
          if (list.some((r) => r.region === region)) refuse('a caption page repeats a region.')
          list.push({ region, x: body.readUInt16BE(o + 2), y: body.readUInt16BE(o + 4) })
        }
        if (state === 2 || (state === 1 && !acquired)) {
          // Mode change, or an acquisition point while acquiring: new epoch.
          reset()
          acquired = true
        } else if (!acquired) {
          current.skip = true
          continue
        } else if (version === page.version) {
          // A retransmission (same version) must carry the same page.
          if (timeout !== page.timeout || JSON.stringify(list) !== JSON.stringify(page.list))
            refuse('a caption page changes without a new version.')
        }
        if (!current.dds && !current.skip) {
          if (!canvas) {
            legacy = true
            canvas = { width: 720, height: 576 }
            window = { x: 0, y: 0, width: 720, height: 576 }
          }
        }
        page = { version, timeout, list }
        continue
      }
      if (!acquired) current.skip = true
      if (kind === 0x11) {
        // Region composition (§7.2.3).
        if (!isComposition) refuse('a caption region is sent on a shared page.')
        if (length < 10) refuse('a caption region is malformed.')
        const id = body[0],
          version = body[1] >> 4,
          fill = !!(body[1] & 0x08),
          width = body.readUInt16BE(2),
          height = body.readUInt16BE(4),
          compatibility = body[6] >> 5,
          depthCode = (body[6] >> 2) & 7,
          clut = body[7]
        if (depthCode < 1 || depthCode > 3) refuse('a caption region uses a reserved depth.')
        if (compatibility < 1 || compatibility > 3)
          refuse('a caption region uses a reserved colour level.')
        const depth = (2 << (depthCode - 1)) as 2 | 4 | 8
        const background = depth === 8 ? body[8] : depth === 4 ? body[9] >> 4 : (body[9] >> 2) & 3
        if (!width || !height) refuse('a caption region has no size.')
        if (width > DVB_LIMITS.canvas || height > DVB_LIMITS.canvas)
          refuse('a caption region is larger than any caption display.')
        const list: Region['objects'] = []
        for (let o = 10; o < length;) {
          if (o + 6 > length) refuse('a caption region is malformed.')
          const object = body.readUInt16BE(o),
            objectType = body[o + 2] >> 6,
            provider = (body[o + 2] >> 4) & 3,
            x = body.readUInt16BE(o + 2) & 0xfff,
            y = body.readUInt16BE(o + 4) & 0xfff
          if (objectType === 1 || objectType === 2)
            refuse('this track uses character-coded captions, which cannot be shown.')
          if (objectType === 3) refuse('a caption region uses a reserved image type.')
          if (provider === 1) refuse('this track uses captions stored in the receiver.')
          if (provider) refuse('a caption region uses a reserved image source.')
          if (x >= width || y >= height) refuse('a caption image lies outside its region.')
          o += 6
          list.push({ object, x, y })
          if (list.length > DVB_LIMITS.objectsPerRegion)
            refuse('a caption region lists too many images.')
        }
        if (current.skip) continue
        if (canvas && (width > window.width || height > window.height))
          refuse('a caption region is larger than its display.')
        const existing = regions.get(id)
        if (existing) {
          if (
            existing.width !== width ||
            existing.height !== height ||
            existing.depth !== depth ||
            existing.compatibility !== compatibility ||
            existing.clut !== clut
          )
            refuse('a caption region changes its size or colours within an epoch.')
          if (existing.version === version) {
            if (!existing.body.equals(body))
              refuse('a caption region changes without a new version.')
            continue
          }
        } else {
          if (regions.size >= DVB_LIMITS.regionsPerEpoch)
            refuse('an epoch has too many caption regions.')
          let bits = width * height * depth
          for (const r of regions.values()) bits += r.width * r.height * r.depth
          if (bits > DVB_LIMITS.pixelBufferBits)
            refuse('the caption regions exceed the subtitle decoder’s pixel memory.')
          reserve(width * height * 2 + 512)
        }
        reserve(128 + list.length * 48)
        const region: Region = existing ?? {
          width,
          height,
          depth,
          compatibility,
          clut,
          version,
          body,
          objects: [],
          pixels: new Uint16Array(width * height).fill(256),
          changed: true,
          snapshot: null,
          drawn: new Map(),
        }
        region.version = version
        region.body = body
        region.objects = list
        if (fill) {
          charge(width * height)
          region.pixels.fill(background)
          region.changed = true
          region.drawn = new Map()
        }
        regions.set(id, region)
        current.modified.add(id)
        continue
      }
      if (kind === 0x12) {
        // CLUT definition (§7.2.4), on either page.
        if (length < 2) refuse('a caption palette is malformed.')
        const id = body[0]
        let family: Family | undefined
        if (!current.skip) {
          const key = `${pageId}:${id}`
          if (shared && families.has(`${isComposition ? ancillary : composition}:${id}`))
            refuse('two caption pages define the same palette.')
          family = families.get(key)
          if (!family) {
            if (families.size >= DVB_LIMITS.clutsPerEpoch) refuse('an epoch has too many palettes.')
            reserve(256)
            family = { tables: {}, serial: 0 }
            families.set(key, family)
          }
        }
        // Validate and apply one entry at a time. Retaining an updates list
        // would allocate attacker-sized objects/child arrays outside reserve,
        // including for pre-acquisition segments that will be discarded.
        let changed = !!family && !family.serial
        for (let o = 2; o < length;) {
          if (o + 2 > length) refuse('a caption palette is malformed.')
          const index = body[o],
            flags = body[o + 1],
            selected = flags & 0xe0
          if (selected !== 0x80 && selected !== 0x40 && selected !== 0x20)
            refuse('a caption palette entry is malformed.')
          const depth: 2 | 4 | 8 = selected === 0x80 ? 2 : selected === 0x40 ? 4 : 8
          let y: number, cr: number, cb: number, t: number
          if (flags & 1) {
            if (o + 6 > length) refuse('a caption palette is truncated.')
            y = body[o + 2]
            cr = body[o + 3]
            cb = body[o + 4]
            t = body[o + 5]
            o += 6
          } else {
            if (o + 4 > length) refuse('a caption palette is truncated.')
            const v = body.readUInt16BE(o + 2)
            y = (v >> 10) << 2
            cr = ((v >> 6) & 15) << 4
            cb = ((v >> 2) & 15) << 4
            t = (v & 3) << 6
            o += 4
          }
          if (index >= 1 << depth) refuse('a caption palette entry is outside its table.')
          // Skipped/invisible data still receives every syntax/bounds check.
          if (!family) continue
          let table = family.tables[depth]
          if (!table) {
            reserve(1 << (depth + 2))
            table = family.tables[depth] = new Uint8Array(DVB_DEFAULT_CLUTS[depth])
          }
          // Y = 0 is full transparency (§7.2.4).
          const alpha = y ? alphaOf(t) : 0
          if (!y) {
            y = 16
            cr = cb = 128
          }
          const at = index * 4
          if (
            table[at] !== y ||
            table[at + 1] !== cr ||
            table[at + 2] !== cb ||
            table[at + 3] !== alpha
          ) {
            table[at] = y
            table[at + 1] = cr
            table[at + 2] = cb
            table[at + 3] = alpha
            changed = true
          }
        }
        if (family && changed) family.serial = ++familySerial
        continue
      }
      if (kind === 0x13) {
        // Object data (§7.2.5), on either page.
        if (length < 3) refuse('a caption image is malformed.')
        const object = body.readUInt16BE(0),
          method = (body[2] >> 2) & 3,
          nonModifying = !!(body[2] & 0x02)
        if (method === 1) refuse('this track uses character-coded captions, which cannot be shown.')
        if (method === 2)
          refuse('this track uses progressive (UHD) image coding, which cannot be shown yet.')
        if (method === 3) refuse('a caption image uses a reserved coding.')
        if (length < 7) refuse('a caption image is malformed.')
        const top = body.readUInt16BE(3),
          bottom = body.readUInt16BE(5),
          stuffing = length - 7 - top - bottom
        if (stuffing < 0 || stuffing > 1) refuse('a caption image has malformed field lengths.')
        if (!top) refuse('a caption image has no pixel data.')
        let targets: { region: Region; x: number; y: number }[] = []
        if (!current.skip) {
          const pageOf = objectPages.get(object)
          if (pageOf !== undefined && pageOf !== pageId)
            refuse('two caption pages define the same image.')
          if (pageOf === undefined) {
            if (objectPages.size >= DVB_LIMITS.objectsPerEpoch)
              refuse('an epoch has too many caption images.')
            reserve(64)
            objectPages.set(object, pageId)
          }
          for (const region of regions.values())
            for (const o of region.objects)
              if (o.object === object) targets.push({ region, x: o.x, y: o.y })
          reserve(64 + targets.length * 32)
          current.sent.add(object)
        } else targets = []
        const topField = field(body, 7, 7 + top, 0, targets, nonModifying, null)
        if (bottom) field(body, 7 + top, 7 + top + bottom, 1, targets, nonModifying, topField)
        // No bottom data: the top field also applies to the bottom field (§7.2.5.1).
        else field(body, 7, 7 + top, 1, targets, nonModifying, null)
        for (const t of targets) {
          const key = `${t.x},${t.y}`
          let drawn = t.region.drawn.get(object)
          if (!drawn) t.region.drawn.set(object, (drawn = new Set()))
          drawn.add(key)
        }
        continue
      }
      // Disparity (3D), alternative CLUT (non-BT.601 colour), private, stuffing
      // and reserved segments carry nothing a BT.601 2D picture uses (§7.2.0.2).
    }
  }
  if (set) finish()
  if (instance) expire(Infinity)
  // Assigned by the segment visitors; TS does not follow that through the closures.
  const display =
    (canvas as { width: number; height: number } | null) ??
    refuse('the caption track has no displayable page.')
  scratch = new Uint8Array(0)
  return {
    width: display.width,
    height: display.height,
    screens,
    objects,
    palettes,
    forcedObjects: 0,
    // Retained after indexing: snapshots, palettes, crops, objects and screens.
    // The input, packet copies and decoder state were charged while indexing.
    bytes: kept,
  }
}
