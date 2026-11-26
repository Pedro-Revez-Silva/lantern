import { fail } from './store.ts'

/**
 * Embedded PGS (`hdmv_pgs_subtitle`) burn-in for adaptive VOD.
 *
 * A PGS track is a sequence of display sets. Each display set (PCS … END)
 * changes what is on screen from its PCS presentation time until the next
 * display set, and may reuse objects/palettes defined by earlier display sets
 * of the same epoch. A random eight-second chunk therefore cannot be rendered
 * from the packets inside it alone.
 *
 * Lantern extracts the track once per physical source and stream (stream copy,
 * no decoding) and runs the PGS state machine once over it. Every display set
 * is resolved into an immutable "screen": object bitmaps by definition and the
 * palette snapshot in force. Rendering a chunk is then a binary search plus the
 * screens overlapping that chunk, independent of where the chunk starts. Tracks
 * beyond the limits below are refused with a visible reason.
 */
export const PGS_RENDERER = 'pgs-burn-v2'
/** Whole-file frame membership; range rendering has its own unchanged clock. */
export const BITMAP_FRAME_RENDERER = 'bitmap-whole-frames-v1'
/**
 * Forced-object-only output (PCS `forced_on_flag`) has its own derived-chunk
 * identity: All, Forced and Off never share frames unless a chunk shows nothing.
 */
export const PGS_FORCED_RENDERER = 'pgs-burn-forced-v1'
/** Which composition objects of the chosen track are drawn. */
export type PgsSelection = 'all' | 'forced-only'
export const PGS_CODEC = 'hdmv_pgs_subtitle'
export const PGS_LIMITS = {
  /** Extracted elementary stream (stream-copied track) bytes. */
  trackBytes: 48 * 1048576,
  /** Conservative input, object, palette and metadata allocation budget. */
  indexBytes: 64 * 1048576,
  displaySets: 30000,
  /** Distinct visible screens within one eight-second chunk. */
  screensPerChunk: 48,
  /** Pixels of all screens' bounding boxes within one chunk. */
  chunkPixels: 4 * 1048576,
  decodedPixels: 4 * 1048576,
  objectsPerComposition: 2,
  /** Extraction reads the whole file (no decoding), once per track. */
  extractionMs: 180000,
  /** Largest PTS, so 32-bit 90 kHz timestamps cannot wrap. */
  maximumSeconds: 13 * 3600,
  /** Unambiguous wrapped negative PTS, outside the supported positive range. */
  preStartSeconds: 60,
}

type Composition = {
  object: number
  x: number
  y: number
  /** Object-local source rectangle; its top-left is drawn at composition x/y. */
  crop?: { x: number; y: number; width: number; height: number }
  /**
   * PCS composition `forced_on_flag` (0x40). Per composition object and display
   * set, never per track; absent (not false) when unmarked so default data is unchanged.
   */
  forced?: true
  /**
   * Palette serial of this placement when it differs per placement (DVB regions
   * each have their own CLUT); absent for PGS/DVD, which use the screen's.
   */
  palette?: number
}
type PgsObject = {
  width: number
  height: number
  rle: Buffer
  /**
   * Pixel decoder of another bitmap format sharing this renderer (DVD SPU,
   * dvd-captions.ts; DVB region snapshots, dvb-captions.ts), already validated
   * at index time; PGS objects use `walkObject`.
   */
  decode?: (pixels: Uint8Array) => void
}
/** One resolved display set: what is visible from `at` until the next screen. */
type Screen = { at: number; palette: number; objects: Composition[] }
export type PgsTrack = {
  width: number
  height: number
  screens: Screen[]
  /** Object definitions by serial (each ODS completion creates a new serial). */
  objects: PgsObject[]
  /** Palette snapshots (256 × Y,Cr,Cb,A) by serial. */
  palettes: Uint8Array[]
  /** Resolved composition objects carrying the forced mark, across the whole track. */
  forcedObjects: number
  bytes: number
}

const refuse = (reason: string) => fail(409, `These burned-in captions can't be shown: ${reason}`)
/** Builds a bounded index from one extracted track (PGS by default; DVD in dvd-captions.ts). */
type TrackParser = (data: Buffer, maximumBytes: number) => PgsTrack

/** Bounded LRU. Serial loading reserves space before input/index allocation. */
export class PgsIndexCache {
  private entries = new Map<
    string,
    { promise: Promise<PgsTrack>; bytes: number; readers: number }
  >()
  private serial: Promise<void> = Promise.resolve()
  private closed = false
  private limits: { bytes: number; tracks: number; perTrackBytes: number }
  constructor(limits = { bytes: 96 * 1048576, tracks: 8, perTrackBytes: PGS_LIMITS.indexBytes }) {
    this.limits = { ...limits }
  }
  get bytes() {
    return [...this.entries.values()].reduce((total, entry) => total + entry.bytes, 0)
  }
  get size() {
    return this.entries.size
  }
  close() {
    this.closed = true
    this.entries.clear()
  }
  acquire(
    key: string,
    read: (maximumBytes: number) => Promise<Buffer>,
    parse: TrackParser = indexPgs,
  ) {
    const promise = this.get(key, read, parse)
    const record = this.entries.get(key)!
    record.readers++
    let held = true
    const release = () => {
      if (held) {
        held = false
        record.readers--
      }
    }
    return promise.then(
      (track) => ({ track, release }),
      (error) => {
        release()
        throw error
      },
    )
  }
  get(
    key: string,
    read: (maximumBytes: number) => Promise<Buffer>,
    parse: TrackParser = indexPgs,
  ): Promise<PgsTrack> {
    if (this.closed) fail(499, 'Playback was cancelled.')
    const existing = this.entries.get(key)
    if (existing) {
      this.entries.delete(key)
      this.entries.set(key, existing)
      return existing.promise
    }
    for (const [k, entry] of this.entries) {
      if (this.entries.size < this.limits.tracks) break
      if (entry.bytes && !entry.readers) this.entries.delete(k)
    }
    if (this.entries.size >= this.limits.tracks)
      fail(503, 'The caption index queue is full. Retry shortly.')
    const promise = this.serial.then(async () => {
      if (this.closed) fail(499, 'Playback was cancelled.')
      const maximum = Math.min(this.limits.bytes, this.limits.perTrackBytes)
      for (const [k, entry] of this.entries) {
        if (this.bytes + maximum <= this.limits.bytes) break
        if (entry.bytes && !entry.readers) this.entries.delete(k)
      }
      if (this.bytes + maximum > this.limits.bytes)
        fail(503, 'The caption index memory budget is busy. Retry shortly.')
      const data = await read(maximum)
      if (this.closed) fail(499, 'Playback was cancelled.')
      const track = parse(data, maximum)
      record.bytes = track.bytes
      return track
    })
    const record = { promise, bytes: 0, readers: 0 }
    this.entries.set(key, record)
    this.serial = promise.then(
      () => {},
      () => {},
    )
    void promise.catch(() => {
      if (this.entries.get(key) === record) this.entries.delete(key)
    })
    return promise
  }
}

/**
 * Parses a raw PGS elementary stream (the FFmpeg `sup` muxer output of a stream
 * copy). Each segment is `PG`, 32-bit PTS and DTS (90 kHz), type, length.
 * Timestamps are relative to the source's start time, because extraction does
 * not copy input timestamps. Late positive timestamps must not be interpreted
 * as signed 32-bit values; only the small unambiguous pre-start range wraps.
 */
export function indexPgs(data: Buffer, maximumBytes = PGS_LIMITS.indexBytes): PgsTrack {
  if (data.length > PGS_LIMITS.trackBytes) refuse('the caption track is too large.')
  let bytes = data.length
  const reserve = (amount: number) => {
    if (amount > maximumBytes - bytes) refuse('the caption index exceeds its memory budget.')
    bytes += amount
  }
  reserve(0)
  const screens: Screen[] = [],
    objects: PgsObject[] = [],
    palettes: Uint8Array[] = []
  // Current epoch state: object id -> serial; palette id -> working table.
  let objectIds = new Map<number, number>(),
    paletteIds = new Map<number, { table: Uint8Array; serial: number | null }>()
  const pending = new Map<
    number,
    { width: number; height: number; length: number; received: number; parts: Buffer[] }
  >()
  let width = 0,
    height = 0,
    forcedObjects = 0,
    pcs: { at: number; palette: number; objects: Composition[] } | null = null,
    previous = -Infinity,
    offset = 0
  while (offset < data.length) {
    if (data.length - offset < 13 || data[offset] !== 0x50 || data[offset + 1] !== 0x47)
      refuse('the caption track is malformed.')
    let pts = data.readUInt32BE(offset + 2)
    if (pts > PGS_LIMITS.maximumSeconds * 90000) {
      const negative = pts - 2 ** 32
      if (negative < -PGS_LIMITS.preStartSeconds * 90000 || negative >= 0)
        refuse('caption times are outside the supported range.')
      pts = negative
    }
    const type = data[offset + 10],
      size = data.readUInt16BE(offset + 11),
      body = data.subarray(offset + 13, offset + 13 + size)
    if (body.length !== size) refuse('the caption track is truncated.')
    offset += 13 + size
    if (type === 0x16) {
      // Presentation composition segment.
      if (pcs) refuse('the caption track is malformed.')
      if (size < 11) refuse('the caption track is malformed.')
      const planeWidth = body.readUInt16BE(0),
        planeHeight = body.readUInt16BE(2),
        state = body[7],
        palette = body[9],
        count = body[10]
      if (!planeWidth || !planeHeight) refuse('the caption canvas has no size.')
      if ((width && width !== planeWidth) || (height && height !== planeHeight))
        refuse('the caption canvas changes size.')
      width = planeWidth
      height = planeHeight
      if (count > PGS_LIMITS.objectsPerComposition) refuse('a caption has too many images.')
      const at = pts / 90000
      if (at < previous) refuse('caption times go backwards.')
      if (at > PGS_LIMITS.maximumSeconds) refuse('the caption track is too long.')
      previous = at
      if (state & 0x80) {
        // Epoch start: earlier objects and palettes can no longer be referenced.
        objectIds = new Map()
        paletteIds = new Map()
        pending.clear()
      }
      const list: Composition[] = []
      let cursor = 11
      for (let i = 0; i < count; i++) {
        if (size - cursor < 8) refuse('the caption track is malformed.')
        const object = body.readUInt16BE(cursor),
          flags = body[cursor + 3]
        const placement: Composition = {
          object,
          x: body.readUInt16BE(cursor + 4),
          y: body.readUInt16BE(cursor + 6),
        }
        cursor += 8
        if (flags & 0x80) {
          if (size - cursor < 8) refuse('a cropped caption rectangle is truncated.')
          reserve(64)
          placement.crop = {
            x: body.readUInt16BE(cursor),
            y: body.readUInt16BE(cursor + 2),
            width: body.readUInt16BE(cursor + 4),
            height: body.readUInt16BE(cursor + 6),
          }
          if (!placement.crop.width || !placement.crop.height)
            refuse('a cropped caption rectangle is empty.')
          cursor += 8
        }
        // Independent of crop (0xC0 is both). Retained metadata is charged first.
        if (flags & 0x40) {
          reserve(16)
          placement.forced = true
        }
        list.push(placement)
      }
      if (cursor !== size) refuse('the caption track is malformed.')
      pcs = { at, palette, objects: list }
    } else if (type === 0x14) {
      // Palette definition: id, version, then (entry, Y, Cr, Cb, A) quintuples.
      if (!pcs || size < 2 || (size - 2) % 5) refuse('the caption track is malformed.')
      const current = paletteIds.get(body[0])
      // Mutate an unpublished palette in place. Only screens retain snapshots;
      // thousands of updates in one display set must not retain thousands of them.
      let table = current?.table
      if (!current || current.serial !== null) {
        if (!current && paletteIds.size >= 8) refuse('an epoch has too many palettes.')
        reserve(1152)
        table = current ? new Uint8Array(current.table) : new Uint8Array(1024)
      }
      for (let cursor = 2; cursor < size; cursor += 5)
        table!.set(body.subarray(cursor + 1, cursor + 5), body[cursor] * 4)
      paletteIds.set(body[0], { table: table!, serial: null })
    } else if (type === 0x15) {
      // Object definition, possibly fragmented over several segments.
      if (!pcs || size < 4) refuse('the caption track is malformed.')
      const object = body.readUInt16BE(0),
        sequence = body[3]
      let part: Buffer
      if (sequence & 0x80) {
        if (size < 11) refuse('the caption track is malformed.')
        const length = body.readUIntBE(4, 3) - 4,
          objectWidth = body.readUInt16BE(7),
          objectHeight = body.readUInt16BE(9)
        if (length <= 0 || !objectWidth || !objectHeight) refuse('a caption image is malformed.')
        if (objectWidth > Math.min(4096, width) || objectHeight > Math.min(4096, height))
          refuse('a caption image is larger than its canvas.')
        if (pending.has(object)) refuse('a caption image has overlapping fragments.')
        if (!objectIds.has(object) && objectIds.size + pending.size >= 64)
          refuse('an epoch has too many images.')
        reserve(192)
        pending.set(object, {
          width: objectWidth,
          height: objectHeight,
          length,
          received: 0,
          parts: [],
        })
        part = body.subarray(11)
      } else part = body.subarray(4)
      const entry = pending.get(object) ?? refuse('a caption image is incomplete.')
      if (!part.length || part.length > entry.length - entry.received)
        refuse('a caption image has malformed data length.')
      reserve(128)
      entry.parts.push(part)
      entry.received += part.length
      if (sequence & 0x40) {
        if (entry.received !== entry.length) refuse('a caption image is incomplete.')
        if (entry.parts.length > 1) reserve(entry.length)
        const rle =
          entry.parts.length === 1 ? entry.parts[0] : Buffer.concat(entry.parts, entry.length)
        const image = { width: entry.width, height: entry.height, rle }
        walkObject(image)
        objects.push(image)
        objectIds.set(object, objects.length - 1)
        pending.delete(object)
      }
    } else if (type === 0x17) {
      if (!pcs) refuse('the caption track is malformed.')
    } else if (type === 0x80) {
      if (size || pending.size) refuse('the caption track is malformed.')
      const set = pcs ?? refuse('the caption track is malformed.')
      let palette = -1
      if (set.objects.length) {
        const current =
          paletteIds.get(set.palette) ?? refuse('a caption refers to a missing palette.')
        if (current.serial === null) {
          reserve(16)
          current.serial = palettes.length
          palettes.push(current.table)
        }
        palette = current.serial
      }
      reserve(128 + set.objects.length * 64)
      const resolved = set.objects.map((c) => {
        const serial = objectIds.get(c.object) ?? refuse('a caption refers to a missing image.')
        const image = objects[serial]
        if (
          c.crop &&
          (c.crop.x + c.crop.width > image.width || c.crop.y + c.crop.height > image.height)
        )
          refuse('a cropped caption rectangle lies outside its image.')
        if (
          c.x + (c.crop?.width ?? image.width) > width ||
          c.y + (c.crop?.height ?? image.height) > height
        )
          refuse('a caption image lies outside its canvas.')
        return { ...c, object: serial }
      })
      for (const c of resolved) if (c.forced) forcedObjects++
      screens.push({ at: set.at, palette, objects: resolved })
      if (screens.length > PGS_LIMITS.displaySets) refuse('the caption track has too many changes.')
      pcs = null
    } else refuse('the caption track contains an unknown segment.')
  }
  if (pcs) refuse('the caption track is truncated.')
  return {
    width,
    height,
    screens,
    objects,
    palettes,
    forcedObjects,
    bytes,
  }
}

/** PGS run-length decoding into palette indexes; same rules as FFmpeg's decoder. */
function walkObject(object: PgsObject, pixels?: Uint8Array) {
  const { width, height, rle } = object
  let cursor = 0,
    count = 0,
    lines = 0
  const byte = () =>
    cursor < rle.length ? rle[cursor++] : refuse('a caption image has truncated RLE data.')
  while (cursor < rle.length && lines < height) {
    let color = byte(),
      run = 1
    if (color === 0) {
      const flags = byte()
      run = flags & 0x3f
      if (flags & 0x40) run = (run << 8) + byte()
      color = flags & 0x80 ? byte() : 0
      if (!run && flags) refuse('a caption image has a malformed run.')
    }
    if (run > 0) {
      if (count + run > (lines + 1) * width) refuse('a caption image has a malformed row.')
      pixels?.fill(color, count, count + run)
      count += run
    } else if (!run) {
      if (count !== (lines + 1) * width) refuse('a caption image has an incomplete row.')
      lines++
    }
  }
  if (count !== width * height || cursor !== rle.length)
    refuse('a caption image has malformed RLE data.')
}

export type ChunkOverlay = {
  /** Chunk-relative interval [from, to) in seconds. */
  from: number
  to: number
  x: number
  y: number
  width: number
  height: number
  /** Row offset of this screen inside the atlas. */
  row: number
}

/**
 * Screens visible during [start, start + length), media-relative seconds.
 * Identical consecutive screens merge. Empty screens (erase) produce nothing.
 * Forced-only selection filters each screen's composition objects first, so
 * unselected objects take no screen, decode or atlas budget; a screen left with
 * no object is nothing visible. The forced mark never affects All identity: a
 * flag-only change of the same picture still merges, as before it was parsed.
 */
function visibleScreens(track: PgsTrack, start: number, length: number, selection: PgsSelection) {
  const end = start + length,
    screens = track.screens
  let low = 0,
    high = screens.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (screens[middle].at <= start) low = middle + 1
    else high = middle
  }
  const visible: { screen: Screen; from: number; to: number; identity: string }[] = []
  for (let i = Math.max(0, low - 1); i < screens.length && screens[i].at < end; i++) {
    const shown = screens[i],
      from = Math.max(shown.at, start),
      to = Math.min(screens[i + 1]?.at ?? Infinity, end)
    if (to <= from) continue
    const objects =
      selection === 'forced-only' ? shown.objects.filter((c) => c.forced) : shown.objects
    if (!objects.length) continue
    const screen = objects === shown.objects ? shown : { ...shown, objects }
    // Exactly the pre-forced JSON of each placement (object, x, y[, crop]).
    const identity = JSON.stringify(objects.map(({ forced: _forced, ...placement }) => placement))
    const last = visible.at(-1)
    if (
      last &&
      last.to === from &&
      last.screen.palette === screen.palette &&
      last.identity === identity
    ) {
      last.to = to
      continue
    }
    visible.push({ screen, from, to, identity })
    if (visible.length > PGS_LIMITS.screensPerChunk)
      fail(503, 'These burned-in captions change too often for the bounded renderer.')
  }
  return visible
}

/** Metadata only: cache-key selection never allocates an atlas or decodes pixels. */
export function chunkHasCaptions(
  track: PgsTrack,
  start: number,
  length: number,
  selection: PgsSelection = 'all',
) {
  return visibleScreens(track, start, length, selection).length > 0
}

export function chunkCaptions(
  track: PgsTrack,
  start: number,
  length: number,
  selection: PgsSelection = 'all',
) {
  const visible = visibleScreens(track, start, length, selection)
  if (!visible.length) return null
  const unique = new Set(visible.flatMap(({ screen }) => screen.objects.map((o) => o.object)))
  let decodedPixels = 0
  for (const serial of unique) {
    const object = track.objects[serial]
    decodedPixels += object.width * object.height
    if (decodedPixels > PGS_LIMITS.decodedPixels)
      fail(503, 'These burned-in captions exceed the decoded image memory budget.')
  }
  const decoded = new Map<number, Uint8Array>()
  const layouts = visible.map(({ screen, from, to }) => {
    let left = Infinity,
      top = Infinity,
      right = 0,
      bottom = 0
    for (const c of screen.objects) {
      const o = track.objects[c.object]
      left = Math.min(left, c.x)
      top = Math.min(top, c.y)
      right = Math.max(right, Math.min(track.width, c.x + (c.crop?.width ?? o.width)))
      bottom = Math.max(bottom, Math.min(track.height, c.y + (c.crop?.height ?? o.height)))
    }
    // Even geometry keeps 4:2:0 chroma placement exact after overlay.
    left = Math.min(left, track.width - 1) & ~1
    top = Math.min(top, track.height - 1) & ~1
    const w = Math.max(2, (right - left + 1) & ~1),
      h = Math.max(2, (bottom - top + 1) & ~1)
    return { screen, from, to, left, top, width: w, height: h }
  })
  const atlasWidth = Math.max(...layouts.map((l) => l.width)),
    atlasHeight = layouts.reduce((n, l) => n + l.height, 0)
  if (atlasWidth * atlasHeight > PGS_LIMITS.chunkPixels)
    fail(503, 'These burned-in captions are too large for the bounded renderer.')
  const plane = atlasWidth * atlasHeight,
    atlas = Buffer.alloc(plane * 4)
  // Y, U(Cb), V(Cr) neutral; alpha 0 (transparent).
  atlas.fill(16, 0, plane)
  atlas.fill(128, plane, plane * 3)
  const overlays: ChunkOverlay[] = []
  let row = 0
  for (const layout of layouts) {
    for (const c of layout.screen.objects) {
      const palette = track.palettes[c.palette ?? layout.screen.palette]
      const object = track.objects[c.object]
      let pixels = decoded.get(c.object)
      if (!pixels) {
        pixels = new Uint8Array(object.width * object.height)
        if (object.decode) object.decode(pixels)
        else walkObject(object, pixels)
        decoded.set(c.object, pixels)
      }
      const crop = c.crop ?? { x: 0, y: 0, width: object.width, height: object.height }
      for (let y = 0; y < crop.height; y++) {
        const ty = c.y + y - layout.top
        if (ty < 0 || ty >= layout.height || c.y + y >= track.height) continue
        for (let x = 0; x < crop.width; x++) {
          const tx = c.x + x - layout.left
          if (tx < 0 || tx >= layout.width || c.x + x >= track.width) continue
          const p = pixels[(y + crop.y) * object.width + x + crop.x] * 4,
            alpha = palette[p + 3]
          if (!alpha) continue
          const at = (row + ty) * atlasWidth + tx
          // Later objects draw over earlier ones (straight alpha "over").
          const under = atlas[plane * 3 + at],
            out = alpha + (under * (255 - alpha)) / 255,
            mix = (top: number, bottom: number) =>
              Math.round((top * alpha + (bottom * under * (255 - alpha)) / 255) / out)
          atlas[at] = mix(palette[p], atlas[at])
          atlas[plane + at] = mix(palette[p + 2], atlas[plane + at])
          atlas[plane * 2 + at] = mix(palette[p + 1], atlas[plane * 2 + at])
          atlas[plane * 3 + at] = Math.round(out)
        }
      }
    }
    overlays.push({
      from: layout.from - start,
      to: layout.to - start,
      x: layout.left,
      y: layout.top,
      width: layout.width,
      height: layout.height,
      row,
    })
    row += layout.height
  }
  return { atlas, width: atlasWidth, height: atlasHeight, overlays }
}

/**
 * Filter graph for one chunk: captions are composited in the source picture's
 * coordinate space (the PGS canvas equals the coded video size), then scaled
 * with the picture. All values are server-computed numbers.
 */
export function burnInFilter(
  videoStream: number,
  overlays: ChunkOverlay[],
  tail: string[],
  grid: { phase: number; fps: number; start: number },
  head: string[] = [],
  atlasInput = 1,
): string {
  // Whole-file Auto presents round(k * 90000 / fps) + phase, even after
  // seeking or holding the last picture. Decide membership on those integer
  // timestamps, then put the filter threshold BETWEEN adjacent frames. A
  // decimal approximation of the cue itself can fall after an exact tie.
  const time = (value: number) => {
    if (!Number.isFinite(value)) return '1e9'
    const ticks = (value + grid.start) * 90000,
      target = Math.ceil(ticks - Number.EPSILON * Math.max(1, Math.abs(ticks)) * 8),
      pts = (frame: number) => Math.round((frame * 90000) / grid.fps) + grid.phase
    let frame = Math.ceil(((target - grid.phase - 0.5) * grid.fps) / 90000)
    // Correct only division noise at a rounding boundary, using the actual
    // integer grid rather than a tolerance that could admit a later cue.
    if (pts(frame) < target) frame++
    if (pts(frame - 1) >= target) frame--
    return (((pts(frame - 1) + pts(frame)) / 2 - grid.start * 90000) / 90000).toFixed(9)
  }
  const parts: string[] = []
  if (overlays.length > 1)
    parts.push(
      `[${atlasInput}:v]split=${overlays.length}${overlays.map((_, i) => `[a${i}]`).join('')}`,
    )
  let previous = `[0:${videoStream}]`
  if (head.length) {
    parts.push(`${previous}${head.join(',')}[picture]`)
    previous = '[picture]'
  }
  overlays.forEach((o, i) => {
    const input = overlays.length > 1 ? `[a${i}]` : `[${atlasInput}:v]`
    parts.push(`${input}crop=${o.width}:${o.height}:0:${o.row}[c${i}]`)
    parts.push(
      `${previous}[c${i}]overlay=x=${o.x}:y=${o.y}:eof_action=repeat:enable='gte(t,${time(o.from)})*lt(t,${time(o.to)})'[o${i}]`,
    )
    previous = `[o${i}]`
  })
  parts.push(`${previous}${tail.join(',')}[v]`)
  return parts.join(';')
}

/** Why a probed subtitle stream can or cannot be burned into this source. */
export function burnInCapability(
  stream: { codec_name?: string },
  video: {
    sample_aspect_ratio?: string
    color_transfer?: string
    side_data_list?: { rotation?: number }[]
    tags?: { rotate?: string }
  },
  duration: number,
): { available: boolean; reason: string | null } | null {
  const codec = stream.codec_name ?? ''
  if (['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text'].includes(codec)) return null
  if (codec !== PGS_CODEC)
    return { available: false, reason: 'This caption format cannot be shown yet.' }
  if (['smpte2084', 'arib-std-b67'].includes(video.color_transfer ?? ''))
    return { available: false, reason: 'Burned-in captions are not available for HDR video yet.' }
  const rotation = Number(
    video.side_data_list?.find((x) => x.rotation != null)?.rotation || video.tags?.rotate || 0,
  )
  if (rotation % 360)
    return { available: false, reason: 'Burned-in captions are not available for rotated video.' }
  const sar = String(video.sample_aspect_ratio || '1:1')
  if (!['1:1', '0:1', 'N/A'].includes(sar))
    return {
      available: false,
      reason: 'Burned-in captions are not available for non-square pixels yet.',
    }
  if (duration > PGS_LIMITS.maximumSeconds)
    return { available: false, reason: 'This video is too long for burned-in captions.' }
  return { available: true, reason: null }
}
