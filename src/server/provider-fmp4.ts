/**
 * Fragmented-MP4 (CMAF-style) provider HLS normalization. Pure: no I/O.
 *
 * Lantern's provider pause buffer serves immutable MPEG-TS snapshots to the
 * existing web and Samsung clients. For an `EXT-X-MAP` provider stream this
 * module strictly parses the initialization section (ftyp + moov with one
 * clear avc1 track and one clear AAC-LC mp4a track, empty sample tables, mvex)
 * and each media segment (moof/mdat pairs with movie-fragment-relative
 * addressing), proves every sample's address, size, decode time and
 * composition offset, and repackages exactly the same H.264 NAL units and AAC
 * access units into MPEG-TS: length prefixes become start codes, the avcC
 * parameter sets precede each IDR, an access-unit delimiter leads each
 * picture and each raw AAC frame gets a 7-byte ADTS header derived from the
 * AudioSpecificConfig. No picture or audio frame is decoded, re-encoded,
 * added, dropped, repeated or reordered.
 *
 * Timestamps follow ISO/IEC 14496-12 edit semantics (an optional leading
 * empty edit, then one edit with media rate 1): presentation time =
 * composition time - media_time + empty-edit duration, on one rational clock
 * shared by both tracks. TS decode times use one admitted composition shift
 * for the archive, so a picture is never
 * presented before it is decoded and equivalent packagings (non-negative or
 * signed composition offsets) normalize to the same timeline.
 * See docs/provider-fmp4-timeshift.md.
 */
import { createHash } from 'node:crypto'

export const providerFmp4Limits = Object.freeze({
  /** Whole initialization section. */
  initBytes: 65536,
  initBoxes: 256,
  segmentBoxes: 8192,
  depth: 8,
  /** Movie fragments per media segment (one per picture is the densest real layout). */
  fragments: 2048,
  runsPerTraf: 64,
  videoSamples: 1000,
  audioSamples: 1024,
  nalsPerSample: 256,
  parameterSetBytes: 4096,
  /** Largest absolute edit/composition offset accepted, in seconds. */
  offsetSeconds: 10,
})
const F = providerFmp4Limits

const descriptions = {
  init: 'its fragmented MP4 initialization section is malformed or unsupported',
  media:
    'its fragmented MP4 segments are malformed or are not one clear H.264 and one AAC-LC track',
  format:
    'its video or audio format is outside clear 8-bit 4:2:0 progressive SDR H.264 with one AAC-LC track',
  encrypted: 'it is encrypted or uses session keys',
  reference: 'its fragmented MP4 uses external data references or absolute data offsets',
  edits: 'its fragmented MP4 edit lists are not one supported presentation offset per track',
  keyframes: 'its segments do not each start with an independent keyframe',
  timing: 'its video timestamps are not a valid, constant-rate decode and presentation order',
  untruthful: 'its playlist does not describe its stream accurately',
  rate: 'its segments exceed 8 MiB or 8 Mbit/s',
  timeline: 'the channel timeline changed or has a gap',
  config: 'the channel changed its streams or encoding',
} as const
export type ProviderFmp4Code = keyof typeof descriptions
/** Fixed, address-free explanation; never contains bytes, URLs or offsets. */
export class ProviderFmp4Error extends Error {
  readonly code: ProviderFmp4Code
  constructor(code: ProviderFmp4Code) {
    super(descriptions[code])
    this.code = code
  }
}
const fail = (code: ProviderFmp4Code): never => {
  throw new ProviderFmp4Error(code)
}

// ---------------------------------------------------------------------------
// Bounded box reading.

type Box = { type: string; start: number; body: number; end: number }
type Budget = { left: number; code: ProviderFmp4Code }
/** Direct children of [from, to). Sizes, nesting and counts are bounded before use. */
function boxes(data: Buffer, from: number, to: number, budget: Budget): Box[] {
  const out: Box[] = []
  for (let o = from; o < to;) {
    if (--budget.left < 0 || to - o < 8) fail(budget.code)
    let size = data.readUInt32BE(o),
      header = 8
    const type = data.toString('latin1', o + 4, o + 8)
    if (size === 1) {
      if (to - o < 16) fail(budget.code)
      const large = data.readBigUInt64BE(o + 8)
      if (large > BigInt(to - o)) fail(budget.code)
      size = Number(large)
      header = 16
    } else if (size === 0) fail(budget.code) // "to end of file" is never needed here
    if (size < header || size > to - o) fail(budget.code)
    if (type === 'uuid') fail(budget.code) // vendor extensions are never trusted
    out.push({ type, start: o, body: o + header, end: o + size })
    o += size
  }
  return out
}
class Cursor {
  private data: Buffer
  at: number
  private end: number
  private code: ProviderFmp4Code
  constructor(data: Buffer, at: number, end: number, code: ProviderFmp4Code) {
    this.data = data
    this.at = at
    this.end = end
    this.code = code
  }
  private need(n: number) {
    if (n < 0 || this.at + n > this.end) fail(this.code)
  }
  get left() {
    return this.end - this.at
  }
  u8() {
    this.need(1)
    return this.data[this.at++]
  }
  u16() {
    this.need(2)
    const v = this.data.readUInt16BE(this.at)
    this.at += 2
    return v
  }
  u24() {
    this.need(3)
    const v = this.data.readUIntBE(this.at, 3)
    this.at += 3
    return v
  }
  u32() {
    this.need(4)
    const v = this.data.readUInt32BE(this.at)
    this.at += 4
    return v
  }
  i32() {
    this.need(4)
    const v = this.data.readInt32BE(this.at)
    this.at += 4
    return v
  }
  u64() {
    this.need(8)
    const v = this.data.readBigUInt64BE(this.at)
    this.at += 8
    return v
  }
  i64() {
    this.need(8)
    const v = this.data.readBigInt64BE(this.at)
    this.at += 8
    return v
  }
  bytes(n: number) {
    this.need(n)
    const v = this.data.subarray(this.at, this.at + n)
    this.at += n
    return v
  }
  skip(n: number) {
    this.need(n)
    this.at += n
  }
  done() {
    if (this.at !== this.end) fail(this.code)
  }
}
const cursor = (data: Buffer, box: Box, code: ProviderFmp4Code) =>
  new Cursor(data, box.body, box.end, code)
/** Full-box version/flags with an allowed version set. */
function full(c: Cursor, versions: number[], code: ProviderFmp4Code) {
  const version = c.u8(),
    flags = c.u24()
  if (!versions.includes(version)) fail(code)
  return { version, flags }
}
const one = (list: Box[], type: string, code: ProviderFmp4Code) => {
  const found = list.filter((b) => b.type === type)
  if (found.length !== 1) fail(code)
  return found[0]
}
const optional = (list: Box[], type: string, code: ProviderFmp4Code) => {
  const found = list.filter((b) => b.type === type)
  if (found.length > 1) fail(code)
  return found[0] ?? null
}
/** Every child must be known; anything else (DRM, references, vendor data) refuses. */
function only(list: Box[], allowed: string[], code: ProviderFmp4Code) {
  for (const b of list) {
    if (b.type === 'pssh' || b.type === 'sinf' || b.type === 'senc' || b.type === 'tenc')
      fail('encrypted')
    if (!allowed.includes(b.type)) fail(code)
  }
}
const identity = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000]

// ---------------------------------------------------------------------------
// Initialization section.

export type Fmp4Track = {
  id: number
  timescale: number
  /** Media time of the presented edit (0 without an edit list). */
  mediaTime: bigint
  /** Leading empty-edit duration in movie timescale units. */
  empty: bigint
  defaults: { duration: number; size: number; flags: number }
}
export type Fmp4Init = {
  movieTimescale: number
  video: Fmp4Track & {
    width: number
    height: number
    lengthSize: number
    sps: Buffer
    pps: Buffer
    /** avcC profile/compatibility/level, which must equal the SPS bytes. */
    codec: string
  }
  audio: Fmp4Track & {
    sampleRate: number
    channels: number
    rateIndex: number
    channelConfig: number
    language: string
  }
  /** Canonical decode/presentation configuration; byte-different maps with equal config are equivalent. */
  config: string
  hash: string
}

function readMvhd(data: Buffer, box: Box) {
  const c = cursor(data, box, 'init')
  const { version } = full(c, [0, 1], 'init')
  c.skip(version ? 16 : 8) // creation/modification
  const timescale = c.u32()
  c.skip(version ? 8 : 4) // duration (informational)
  c.skip(4 + 2 + 2 + 8) // rate, volume, reserved
  for (const value of identity) if (c.u32() !== value) fail('format')
  c.skip(24 + 4) // pre_defined, next_track_ID
  c.done()
  if (!timescale) fail('init')
  return timescale
}
function readTkhd(data: Buffer, box: Box) {
  const c = cursor(data, box, 'init')
  const { version, flags } = full(c, [0, 1], 'init')
  c.skip(version ? 16 : 8)
  const id = c.u32()
  c.skip(4) // reserved
  c.skip(version ? 8 : 4) // duration
  c.skip(8 + 2 + 2 + 2 + 2) // reserved, layer, alternate_group, volume, reserved
  // Display transforms (rotation, mirroring) cannot be carried into MPEG-TS.
  for (const value of identity) if (c.u32() !== value) fail('format')
  const width = c.u32(),
    height = c.u32()
  c.done()
  if (!id || !(flags & 1)) fail('init')
  return { id, width, height }
}
/** At most one leading empty edit, then exactly one edit at media rate 1. */
function readElst(data: Buffer, edts: Box | null) {
  if (!edts) return { mediaTime: 0n, empty: 0n }
  const children = boxes(data, edts.body, edts.end, { left: 4, code: 'init' })
  only(children, ['elst'], 'init')
  const c = cursor(data, one(children, 'elst', 'init'), 'edits')
  const { version } = full(c, [0, 1], 'edits')
  const count = c.u32()
  if (count < 1 || count > 2 || c.left !== count * (version ? 20 : 12)) fail('edits')
  const entries: { duration: bigint; time: bigint; rate: number; fraction: number }[] = []
  for (let i = 0; i < count; i++)
    entries.push({
      duration: version ? c.u64() : BigInt(c.u32()),
      time: version ? c.i64() : BigInt(c.i32()),
      rate: c.u16(),
      fraction: c.u16(),
    })
  c.done()
  const empty = count === 2 ? entries[0] : null,
    edit = entries.at(-1)!
  if (empty && empty.time !== -1n) fail('edits')
  // The final edit's duration is not applied: a rolling live stream has no
  // known end (and MSE permits a duration of 0 meaning "all media").
  if (edit.time < 0n || edit.rate !== 1 || edit.fraction !== 0) fail('edits')
  return { mediaTime: edit.time, empty: empty?.duration ?? 0n }
}
function readMdhd(data: Buffer, box: Box) {
  const c = cursor(data, box, 'init')
  const { version } = full(c, [0, 1], 'init')
  c.skip(version ? 16 : 8)
  const timescale = c.u32()
  c.skip(version ? 8 : 4)
  const packed = c.u16()
  c.skip(2)
  c.done()
  if (!timescale || packed & 0x8000) fail('init')
  const language = [10, 5, 0].map((s) => ((packed >> s) & 31) + 0x60)
  if (packed && language.some((ch) => ch < 0x61 || ch > 0x7a)) fail('init')
  return { timescale, language: packed ? String.fromCharCode(...language) : 'und' }
}
function readHdlr(data: Buffer, box: Box) {
  const c = cursor(data, box, 'init')
  full(c, [0], 'init')
  c.skip(4)
  return c.bytes(4).toString('latin1')
}
/** Exactly one self-contained data reference: no external files, URLs or URNs. */
function readDinf(data: Buffer, box: Box) {
  const children = boxes(data, box.body, box.end, { left: 4, code: 'init' })
  only(children, ['dref'], 'init')
  const dref = one(children, 'dref', 'init')
  const c = cursor(data, dref, 'reference')
  full(c, [0], 'reference')
  if (c.u32() !== 1) fail('reference')
  const entries = boxes(data, c.at, dref.end, { left: 2, code: 'reference' })
  if (entries.length !== 1 || entries[0].type !== 'url ') fail('reference')
  const u = cursor(data, entries[0], 'reference')
  const { flags } = full(u, [0], 'reference')
  // Flag 1: the media is in the same file; no location string may follow.
  if (flags !== 1) fail('reference')
  u.done()
}
/** Sample tables must exist and be empty: the initialization section carries no samples. */
function readEmptyTables(data: Buffer, children: Box[]) {
  only(
    children,
    [
      'stsd',
      'stts',
      'stsc',
      'stsz',
      'stz2',
      'stco',
      'co64',
      'ctts',
      'stss',
      'sdtp',
      'sgpd',
      'sbgp',
    ],
    'init',
  )
  for (const type of ['stts', 'stsc']) one(children, type, 'init')
  if (!!optional(children, 'stsz', 'init') === !!optional(children, 'stz2', 'init')) fail('init')
  if (!!optional(children, 'stco', 'init') === !!optional(children, 'co64', 'init')) fail('init')
  for (const box of children) {
    if (box.type === 'stsd') continue
    const c = cursor(data, box, 'init')
    full(c, [0, 1, 2], 'init')
    if (box.type === 'sgpd' || box.type === 'sbgp') {
      // Sample-group descriptions are informational, except encryption groups.
      if (c.bytes(4).toString('latin1') === 'seig') fail('encrypted')
      continue
    }
    if (box.type === 'sdtp') {
      c.done() // one byte per sample: none
      continue
    }
    if (box.type === 'stsz') {
      if (c.u32() !== 0) fail('init') // constant sample size
    } else if (box.type === 'stz2') c.skip(4)
    if (c.u32() !== 0) fail('init') // entry or sample count
    c.done()
  }
  return one(children, 'stsd', 'init')
}
function avcC(data: Buffer, box: Box) {
  const c = cursor(data, box, 'init')
  if (c.u8() !== 1) fail('init')
  const profile = c.u8(),
    compatibility = c.u8(),
    level = c.u8()
  const length = c.u8()
  if ((length & 0xfc) !== 0xfc || (length & 3) === 2) fail('init')
  const sets = c.u8()
  if ((sets & 0xe0) !== 0xe0 || (sets & 0x1f) !== 1) fail('format')
  const spsLength = c.u16()
  if (spsLength < 4 || spsLength > F.parameterSetBytes) fail('format')
  const sps = Buffer.from(c.bytes(spsLength))
  if (c.u8() !== 1) fail('format')
  const ppsLength = c.u16()
  if (ppsLength < 1 || ppsLength > F.parameterSetBytes) fail('format')
  const pps = Buffer.from(c.bytes(ppsLength))
  if (c.left) {
    // High-profile extension: 8-bit 4:2:0 and no SPS extensions only.
    if (![100, 110, 122, 144].includes(profile) || c.left !== 4) fail('format')
    if (c.u8() !== 0xfd || c.u8() !== 0xf8 || c.u8() !== 0xf8 || c.u8() !== 0) fail('format')
  }
  c.done()
  if ((sps[0] & 0x9f) !== 0x07 || (pps[0] & 0x9f) !== 0x08) fail('format')
  if (sps[1] !== profile || sps[2] !== compatibility || sps[3] !== level) fail('init')
  return {
    lengthSize: (length & 3) + 1,
    sps,
    pps,
    codec: `avc1.${[profile, compatibility, level].map((n) => n.toString(16).padStart(2, '0')).join('')}`,
  }
}
function readAvc1(data: Buffer, entry: Box) {
  const c = new Cursor(data, entry.body, entry.end, 'init')
  if (!c.bytes(6).equals(Buffer.alloc(6)) || c.u16() !== 1) fail('init')
  c.skip(16)
  const width = c.u16(),
    height = c.u16()
  c.skip(4 + 4 + 4) // resolutions, reserved
  if (c.u16() !== 1) fail('init') // frame_count
  c.skip(32 + 2 + 2) // compressorname, depth, pre_defined
  const children = boxes(data, c.at, entry.end, { left: 16, code: 'init' })
  only(children, ['avcC', 'pasp', 'btrt', 'colr'], 'format')
  const config = avcC(data, one(children, 'avcC', 'init'))
  const pasp = optional(children, 'pasp', 'init')
  if (pasp) {
    const p = cursor(data, pasp, 'init')
    const h = p.u32(),
      v = p.u32()
    p.done()
    if (!h || h !== v) fail('format')
  }
  const colr = optional(children, 'colr', 'init')
  if (colr) {
    // Only SDR colour descriptions: TS carries colour in the SPS alone.
    const k = cursor(data, colr, 'format')
    if (k.bytes(4).toString('latin1') !== 'nclx') fail('format')
    const primaries = k.u16(),
      transfer = k.u16(),
      matrix = k.u16(),
      range = k.u8()
    k.done()
    if (
      ![1, 2, 5, 6].includes(primaries) ||
      ![1, 2, 6].includes(transfer) ||
      ![1, 2, 5, 6].includes(matrix) ||
      range & 0x80
    )
      fail('format')
  }
  if (!width || !height) fail('init')
  return { width, height, ...config }
}
/** Variable-length MPEG-4 descriptor size, at most four bytes. */
function descriptor(c: Cursor, tag: number) {
  if (c.u8() !== tag) fail('format')
  let size = 0
  for (let i = 0; i < 4; i++) {
    const b = c.u8()
    size = (size << 7) | (b & 0x7f)
    if (!(b & 0x80)) return size
  }
  return fail('init')
}
const aacRates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000]
/** AudioSpecificConfig: plain AAC-LC, 1024-sample frames, no PCE, no explicit SBR/PS. */
function audioSpecificConfig(asc: Buffer) {
  let bit = 0
  const read = (n: number) => {
    let v = 0
    for (let i = 0; i < n; i++, bit++) {
      if (bit >= asc.length * 8) fail('format')
      v = v * 2 + ((asc[bit >> 3] >> (7 - (bit & 7))) & 1)
    }
    return v
  }
  const objectType = read(5),
    rateIndex = read(4)
  if (objectType !== 2 || rateIndex > 11) fail('format')
  const channelConfig = read(4)
  if (channelConfig < 1 || channelConfig > 7) fail('format')
  // GASpecificConfig: frameLengthFlag, dependsOnCoreCoder, extensionFlag.
  if (read(1) || read(1) || read(1)) fail('format')
  const rest = asc.length * 8 - bit
  if (rest >= 16 && asc.readUInt16BE(bit >> 3) >> (16 - 11 - (bit & 7)) === 0x2b7) {
    // Backward-compatible signalling: only "SBR absent" is plain AAC-LC.
    read(11)
    if (read(5) !== 5 || read(1)) fail('format')
  }
  while (bit < asc.length * 8) if (read(1)) fail('format')
  if (asc.length > 8) fail('format')
  return { rateIndex, channelConfig, sampleRate: aacRates[rateIndex] }
}
function readMp4a(data: Buffer, entry: Box) {
  const c = new Cursor(data, entry.body, entry.end, 'init')
  if (!c.bytes(6).equals(Buffer.alloc(6)) || c.u16() !== 1) fail('init')
  if (c.u16() !== 0) fail('format') // QuickTime sound description versions
  c.skip(6)
  const channels = c.u16()
  c.skip(2 + 2 + 2)
  const rate = c.u32()
  if (rate & 0xffff) fail('init')
  const children = boxes(data, c.at, entry.end, { left: 8, code: 'init' })
  only(children, ['esds', 'btrt'], 'format')
  const e = cursor(data, one(children, 'esds', 'init'), 'init')
  full(e, [0], 'init')
  descriptor(e, 3)
  e.skip(2) // ES_ID
  const esFlags = e.u8()
  if (esFlags & 0x40) fail('reference') // URL_Flag: external stream
  if (esFlags & 0x80) e.skip(2)
  if (esFlags & 0x20) e.skip(2)
  descriptor(e, 4)
  if (e.u8() !== 0x40 || e.u8() >> 2 !== 5) fail('format') // MPEG-4 audio stream
  e.skip(3 + 4 + 4)
  const ascLength = descriptor(e, 5)
  if (ascLength < 2 || ascLength > 8) fail('format')
  const asc = audioSpecificConfig(Buffer.from(e.bytes(ascLength)))
  if (e.left) {
    const sl = descriptor(e, 6)
    e.skip(sl)
  }
  e.done()
  const expected = asc.channelConfig === 7 ? 8 : asc.channelConfig
  // Older MP4 muxers (including FFmpeg 5.1) write the reserved channelcount
  // value 2 for every AAC layout. The exact AudioSpecificConfig remains the
  // authority, followed by the normal actual-media demux/decode checks. Do not
  // interpret that placeholder as stereo, or accept arbitrary contradictions.
  if (rate >>> 16 !== asc.sampleRate || (channels !== expected && channels !== 2))
    fail('untruthful')
  return { channels: expected, ...asc }
}
function readTrex(data: Buffer, box: Box) {
  const c = cursor(data, box, 'init')
  full(c, [0], 'init')
  const id = c.u32()
  if (c.u32() !== 1) fail('init') // default sample description index
  const duration = c.u32(),
    size = c.u32(),
    flags = c.u32()
  c.done()
  return { id, defaults: { duration, size, flags } }
}

/**
 * Parse one initialization section: ftyp then moov (optional free/skip, pdin
 * or sidx are ignored, as MSE does), exactly one clear video (avc1) and one
 * clear audio (mp4a AAC-LC) track with empty sample tables and mvex/trex.
 */
export function parseProviderInit(data: Buffer): Fmp4Init {
  if (!data.length || data.length > F.initBytes) fail('init')
  const top = boxes(data, 0, data.length, { left: 16, code: 'init' })
  if (top[0]?.type !== 'ftyp') fail('init')
  only(top, ['ftyp', 'moov', 'free', 'skip', 'pdin', 'sidx'], 'init')
  one(top, 'ftyp', 'init')
  const moov = one(top, 'moov', 'init')
  const budget: Budget = { left: F.initBoxes, code: 'init' }
  const movie = boxes(data, moov.body, moov.end, budget)
  only(movie, ['mvhd', 'trak', 'mvex', 'udta', 'meta', 'iods', 'free', 'skip'], 'init')
  const movieTimescale = readMvhd(data, one(movie, 'mvhd', 'init'))
  const traks = movie.filter((b) => b.type === 'trak')
  const mvex = one(movie, 'mvex', 'init')
  if (traks.length !== 2 || mvex.start < traks[1].start) fail('media')
  const tracks = traks.map((trak) => {
    const t = boxes(data, trak.body, trak.end, budget)
    only(t, ['tkhd', 'edts', 'mdia', 'udta', 'meta', 'free', 'skip'], 'media')
    const header = readTkhd(data, one(t, 'tkhd', 'init'))
    const edit = readElst(data, optional(t, 'edts', 'init'))
    const mdia = boxes(data, one(t, 'mdia', 'init').body, one(t, 'mdia', 'init').end, budget)
    only(mdia, ['mdhd', 'hdlr', 'minf', 'udta'], 'init')
    const media = readMdhd(data, one(mdia, 'mdhd', 'init'))
    const handler = readHdlr(data, one(mdia, 'hdlr', 'init'))
    if (handler !== 'vide' && handler !== 'soun') fail('media')
    const minf = boxes(data, one(mdia, 'minf', 'init').body, one(mdia, 'minf', 'init').end, budget)
    only(minf, [handler === 'vide' ? 'vmhd' : 'smhd', 'dinf', 'stbl'], 'init')
    readDinf(data, one(minf, 'dinf', 'init'))
    const stbl = one(minf, 'stbl', 'init')
    const stsd = readEmptyTables(data, boxes(data, stbl.body, stbl.end, budget))
    const s = cursor(data, stsd, 'init')
    full(s, [0], 'init')
    if (s.u32() !== 1) fail('init')
    const entries = boxes(data, s.at, stsd.end, { left: 2, code: 'init' })
    if (entries.length !== 1) fail('init')
    const entry = entries[0]
    if (['encv', 'enca'].includes(entry.type)) fail('encrypted')
    if (handler === 'vide' && entry.type !== 'avc1') fail('format')
    if (handler === 'soun' && entry.type !== 'mp4a') fail('format')
    const offsetLimit = BigInt(F.offsetSeconds)
    if (
      edit.mediaTime > offsetLimit * BigInt(media.timescale) ||
      edit.empty > offsetLimit * BigInt(movieTimescale)
    )
      fail('edits')
    return { handler, header, edit, media, entry }
  })
  const video = tracks.find((t) => t.handler === 'vide'),
    audio = tracks.find((t) => t.handler === 'soun')
  if (!video || !audio || video.header.id === audio.header.id) fail('media')
  const mv = boxes(data, mvex.body, mvex.end, budget)
  only(mv, ['mehd', 'trex'], 'init')
  const trex = mv.filter((b) => b.type === 'trex').map((b) => readTrex(data, b))
  if (trex.length !== 2) fail('init')
  const defaults = (id: number) => (trex.find((t) => t.id === id) ?? fail('init')).defaults
  const avc = readAvc1(data, video!.entry)
  // Track header display size equals the coded sample-entry size (square pixels).
  if (video!.header.width !== avc.width * 65536 || video!.header.height !== avc.height * 65536)
    fail('untruthful')
  const aac = readMp4a(data, audio!.entry)
  const init: Omit<Fmp4Init, 'config' | 'hash'> = {
    movieTimescale,
    video: {
      id: video!.header.id,
      timescale: video!.media.timescale,
      ...video!.edit,
      defaults: defaults(video!.header.id),
      width: avc.width,
      height: avc.height,
      lengthSize: avc.lengthSize,
      sps: avc.sps,
      pps: avc.pps,
      codec: avc.codec,
    },
    audio: {
      id: audio!.header.id,
      timescale: audio!.media.timescale,
      ...audio!.edit,
      defaults: defaults(audio!.header.id),
      sampleRate: aac.sampleRate,
      channels: aac.channels,
      rateIndex: aac.rateIndex,
      channelConfig: aac.channelConfig,
      language: audio!.media.language,
    },
  }
  // Every audio frame must be exactly 1024 samples on the track's own clock.
  if ((1024 * init.audio.timescale) % init.audio.sampleRate) fail('format')
  const canonical = (t: object) =>
    Object.entries(t).map(([k, v]) => [
      k,
      Buffer.isBuffer(v) ? v.toString('hex') : typeof v === 'bigint' ? String(v) : v,
    ])
  return {
    ...init,
    config: JSON.stringify([movieTimescale, canonical(init.video), canonical(init.audio)]),
    hash: createHash('sha256').update(data).digest('hex'),
  }
}

// ---------------------------------------------------------------------------
// Media segments.

export type Fmp4Sample = {
  /** Decode time in the track's media timescale. */
  dt: bigint
  duration: number
  size: number
  /** Absolute offset in the segment. */
  offset: number
  /** Signed composition offset in media units (0 for audio). */
  cto: number
  sync: boolean
}
export type Fmp4Fragment = { video: Fmp4Sample[]; audio: Fmp4Sample[] }
/** Timestamps written for one normalized segment (33-bit), in sample order. */
export type Fmp4Summary = { videoPts: number[]; videoDts: number[]; audioPts: number[] }

/** Extra audio-edge rounding slack: never more than 2 ms, even for coarse clocks. */
export function fmp4RoundingSlack(init: Fmp4Init) {
  const movie = init.video.empty || init.audio.empty ? Math.ceil(90000 / init.movieTimescale) : 0
  return Math.min(180, Math.ceil(90000 / init.video.timescale) + movie)
}
const NON_SYNC = 0x10000

function readTrun(
  data: Buffer,
  box: Box,
  track: Fmp4Track,
  header: { duration?: number; size?: number; flags?: number },
  base: number,
  cursorOffset: number | null,
  dt: bigint,
  out: Fmp4Sample[],
  limit: number,
) {
  const c = cursor(data, box, 'media')
  const { version, flags } = full(c, [0, 1], 'media')
  if (flags & ~0xf05 || (flags & 4 && flags & 0x400)) fail('media')
  const count = c.u32()
  const entry = [0x100, 0x200, 0x400, 0x800].filter((f) => flags & f).length * 4
  const fixed = (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0)
  if (!count || out.length + count > limit || c.left !== fixed + count * entry) fail('media')
  let position: number
  if (flags & 1) position = base + c.i32()
  else if (cursorOffset != null) position = cursorOffset
  else position = base
  const first = flags & 4 ? c.u32() : null
  for (let i = 0; i < count; i++) {
    const duration = flags & 0x100 ? c.u32() : (header.duration ?? track.defaults.duration)
    const size = flags & 0x200 ? c.u32() : (header.size ?? track.defaults.size)
    const sampleFlags =
      flags & 0x400
        ? c.u32()
        : i === 0 && first != null
          ? first
          : (header.flags ?? track.defaults.flags)
    const cto = flags & 0x800 ? (version ? c.i32() : c.u32()) : 0
    if (!duration || !size || position + size > data.length || position < 0) fail('media')
    out.push({ dt, duration, size, offset: position, cto, sync: !(sampleFlags & NON_SYNC) })
    dt += BigInt(duration)
    position += size
  }
  c.done()
  return { dt, position }
}

/**
 * Parse one media segment: optional styp, ignored sidx/prft/free/skip, then
 * one or more moof each followed by its mdat(s). Every sample must lie in an
 * mdat that follows its moof (before the next moof); the samples tile every
 * mdat exactly, without gaps, overlaps or out-of-range data. Track
 * fragments carry tfdt; decode times are contiguous within the segment.
 */
export function parseProviderFragment(data: Buffer, init: Fmp4Init): Fmp4Fragment {
  const budget: Budget = { left: F.segmentBoxes, code: 'media' }
  const top = boxes(data, 0, data.length, budget)
  only(top, ['styp', 'sidx', 'prft', 'free', 'skip', 'moof', 'mdat'], 'media')
  if (top.slice(1).some((b) => b.type === 'styp')) fail('media')
  const out: Fmp4Fragment = { video: [], audio: [] }
  const next = { video: null as bigint | null, audio: null as bigint | null }
  let fragments = 0,
    sequence = -1
  for (let k = 0; k < top.length; k++) {
    if (top[k].type === 'mdat' && !fragments) fail('media')
    if (top[k].type !== 'moof') continue
    if (++fragments > F.fragments) fail('media')
    const moof = top[k]
    const mdats: Box[] = []
    for (let j = k + 1; j < top.length && top[j].type !== 'moof'; j++)
      if (top[j].type === 'mdat') mdats.push(top[j])
    if (!mdats.length) fail('media')
    const children = boxes(data, moof.body, moof.end, budget)
    only(children, ['mfhd', 'traf'], 'media')
    if (children[0]?.type !== 'mfhd') fail('media')
    const m = cursor(data, one(children, 'mfhd', 'media'), 'media')
    full(m, [0], 'media')
    const number = m.u32()
    m.done()
    if (number <= sequence) fail('media')
    sequence = number
    const trafs = children.filter((b) => b.type === 'traf')
    if (!trafs.length || trafs.length > 2) fail('media')
    const seen = new Set<number>()
    const ranges: [number, number][] = []
    for (const traf of trafs) {
      const t = boxes(data, traf.body, traf.end, budget)
      only(t, ['tfhd', 'tfdt', 'trun', 'sdtp', 'sgpd', 'sbgp', 'subs'], 'media')
      for (const g of t)
        if (
          (g.type === 'sgpd' || g.type === 'sbgp') &&
          data.toString('latin1', g.body + 4, g.body + 8) === 'seig'
        )
          fail('encrypted')
      if (t[0]?.type !== 'tfhd') fail('media')
      const h = cursor(data, one(t, 'tfhd', 'media'), 'media')
      const { flags } = full(h, [0], 'media')
      if (flags & 1) fail('reference') // absolute base data offset
      if (flags & 0x10000 || flags & ~0x2003b) fail('media')
      if (trafs.length > 1 && !(flags & 0x20000)) fail('reference')
      const id = h.u32()
      if (seen.has(id)) fail('media')
      seen.add(id)
      const kind = id === init.video.id ? 'video' : id === init.audio.id ? 'audio' : fail('media')
      const track = kind === 'video' ? init.video : init.audio
      if (flags & 2 && h.u32() !== 1) fail('config')
      const header = {
        duration: flags & 8 ? h.u32() : undefined,
        size: flags & 0x10 ? h.u32() : undefined,
        flags: flags & 0x20 ? h.u32() : undefined,
      }
      h.done()
      const d = cursor(data, one(t, 'tfdt', 'media'), 'media')
      const { version } = full(d, [0, 1], 'media')
      let dt = version ? d.u64() : BigInt(d.u32())
      d.done()
      const previous = next[kind]
      if (previous != null && dt !== previous) fail('timeline')
      const runs = t.filter((b) => b.type === 'trun')
      if (!runs.length || runs.length > F.runsPerTraf) fail('media')
      let position: number | null = null
      const list = out[kind]
      const before = list.length
      for (const run of runs) {
        const r = readTrun(
          data,
          run,
          track,
          header,
          moof.start,
          position,
          dt,
          list,
          kind === 'video' ? F.videoSamples : F.audioSamples,
        )
        dt = r.dt
        position = r.position
      }
      next[kind] = dt
      for (let i = before; i < list.length; i++)
        ranges.push([list[i].offset, list[i].offset + list[i].size])
    }
    // The samples of this fragment tile its mdat payloads exactly.
    ranges.sort((a, b) => a[0] - b[0])
    let r = 0
    for (const mdat of mdats) {
      let at = mdat.body
      while (r < ranges.length && ranges[r][0] < mdat.end) {
        if (ranges[r][0] !== at || ranges[r][1] > mdat.end) fail('media')
        at = ranges[r][1]
        r++
      }
      if (at !== mdat.end) fail('media')
    }
    if (r !== ranges.length) fail('media')
  }
  if (!out.video.length || !out.audio.length) fail('media')
  return out
}

// ---------------------------------------------------------------------------
// MPEG-TS packetization.

export const fmp4Pids = Object.freeze({ pmt: 0x1000, video: 0x100, audio: 0x101, programme: 1 })
/** Local timestamp origin offset: keeps leading audio and decode times positive. */
const BASE = 900000n
const TS_MODULUS = 2n ** 33n

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i << 24
    for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1
    table[i] = c >>> 0
  }
  return table
})()
function crc32(data: Uint8Array) {
  let c = 0xffffffff
  for (const b of data) c = ((c << 8) ^ crcTable[((c >>> 24) ^ b) & 0xff]) >>> 0
  return c >>> 0
}
function sectionWithCrc(body: number[]) {
  const out = Buffer.alloc(body.length + 4)
  Buffer.from(body).copy(out)
  out.writeUInt32BE(crc32(out.subarray(0, body.length)), body.length)
  return out
}
function patSection() {
  const length = 5 + 4 + 4
  return sectionWithCrc([
    0x00,
    0xb0 | (length >> 8),
    length & 0xff,
    0x00,
    0x01,
    0xc1,
    0x00,
    0x00,
    fmp4Pids.programme >> 8,
    fmp4Pids.programme & 0xff,
    0xe0 | (fmp4Pids.pmt >> 8),
    fmp4Pids.pmt & 0xff,
  ])
}
function pmtSection(language: string) {
  const audioInfo = language === 'und' ? [] : [0x0a, 4, ...Buffer.from(language, 'latin1'), 0]
  const streams = [
    0x1b,
    0xe0 | (fmp4Pids.video >> 8),
    fmp4Pids.video & 0xff,
    0xf0,
    0x00,
    0x0f,
    0xe0 | (fmp4Pids.audio >> 8),
    fmp4Pids.audio & 0xff,
    0xf0 | (audioInfo.length >> 8),
    audioInfo.length & 0xff,
    ...audioInfo,
  ]
  const length = 9 + streams.length + 4
  return sectionWithCrc([
    0x02,
    0xb0 | (length >> 8),
    length & 0xff,
    fmp4Pids.programme >> 8,
    fmp4Pids.programme & 0xff,
    0xc1,
    0x00,
    0x00,
    0xe0 | (fmp4Pids.video >> 8),
    fmp4Pids.video & 0xff,
    0xf0,
    0x00,
    ...streams,
  ])
}
function writeStamp(out: Buffer, at: number, prefix: number, value: bigint) {
  const v = Number(value)
  out[at] = (prefix << 4) | (Math.floor(v / 1073741824) << 1) | 1
  out[at + 1] = (v >>> 22) & 0xff
  out[at + 2] = (((v >>> 15) & 0x7f) << 1) | 1
  out[at + 3] = (v >>> 7) & 0xff
  out[at + 4] = ((v & 0x7f) << 1) | 1
}
/** PES with PTS (and DTS when it differs). Video PES may be unbounded (length 0). */
export function pes(streamId: number, payload: Buffer, pts: bigint, dts: bigint | null) {
  const header = Buffer.alloc(dts == null ? 14 : 19)
  header[0] = 0
  header[1] = 0
  header[2] = 1
  header[3] = streamId
  header[6] = 0x84 // marker bits, data alignment
  header[7] = dts == null ? 0x80 : 0xc0
  header[8] = dts == null ? 5 : 10
  writeStamp(header, 9, dts == null ? 2 : 3, pts)
  if (dts != null) writeStamp(header, 14, 1, dts)
  const length = header.length - 6 + payload.length
  header.writeUInt16BE(length > 0xffff ? 0 : length, 4)
  if (length > 0xffff && streamId < 0xe0) fail('media')
  return Buffer.concat([header, payload])
}

/** Running continuity counters per PID (kept by the caller across segments). */
export type Fmp4Counters = Map<number, number>
export class TsWriter {
  readonly packets: Buffer[] = []
  size = 0
  private counters: Fmp4Counters
  private limit: number
  constructor(counters: Fmp4Counters, limit: number) {
    this.counters = counters
    this.limit = limit
  }
  private next(pid: number) {
    const value = this.counters.get(pid) ?? 0
    this.counters.set(pid, (value + 1) & 0xf)
    return value
  }
  private push(packet: Buffer) {
    this.size += 188
    if (this.size > this.limit) fail('rate')
    this.packets.push(packet)
  }
  psi(pid: number, section: Buffer) {
    const packet = Buffer.alloc(188, 0xff)
    packet[0] = 0x47
    packet[1] = 0x40 | (pid >> 8)
    packet[2] = pid & 0xff
    packet[3] = 0x10 | this.next(pid)
    packet[4] = 0 // pointer field
    section.copy(packet, 5)
    this.push(packet)
  }
  /** One PES; the first packet may carry a PCR (27 MHz base/extension) and random-access flag. */
  pes(pid: number, data: Buffer, pcr: bigint | null, randomAccess: boolean) {
    for (let o = 0, first = true; o < data.length; first = false) {
      const packet = Buffer.alloc(188, 0xff)
      packet[0] = 0x47
      packet[1] = (first ? 0x40 : 0) | (pid >> 8)
      packet[2] = pid & 0xff
      const field: number[] = []
      if (first && (pcr != null || randomAccess)) {
        field.push((randomAccess ? 0x40 : 0) | (pcr != null ? 0x10 : 0))
        if (pcr != null) {
          const base = Number(pcr % TS_MODULUS)
          field.push(
            Math.floor(base / 33554432) & 0xff,
            Math.floor(base / 131072) & 0xff,
            Math.floor(base / 512) & 0xff,
            Math.floor(base / 2) & 0xff,
            ((base & 1) << 7) | 0x7e,
            0,
          )
        }
      }
      const room = 184 - (field.length ? 1 + field.length : 0)
      const left = data.length - o
      let adaptation = field.length ? 1 + field.length : 0
      if (left < room) adaptation = 184 - left // stuffing in the adaptation field
      const take = 184 - adaptation
      if (adaptation) {
        packet[3] = 0x30 | this.next(pid)
        packet[4] = adaptation - 1
        if (adaptation > 1) {
          packet[5] = field[0] ?? 0
          for (let i = 1; i < field.length; i++) packet[5 + i] = field[i]
        }
      } else packet[3] = 0x10 | this.next(pid)
      data.copy(packet, 4 + adaptation, o, o + take)
      o += take
      this.push(packet)
    }
  }
}

const floorDiv = (a: bigint, b: bigint) => {
  const q = a / b
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q
}
/** round(n / d) with halves rounded up, for any sign. */
const roundDiv = (n: bigint, d: bigint) => floorDiv(2n * n + d, 2n * d)

/**
 * Per-archive normalization state: the admitted configuration, the current
 * epoch's clock origin, expected next decode times and TS counters.
 */
export class ProviderFmp4 {
  private init: Fmp4Init | null = null
  /** The admitted configuration; a map that parses to anything else is refused. */
  config: string | null = null
  private origin: { n: bigint; d: bigint } | null = null
  private presentationOrigin: boolean
  private expected: { video: bigint; audio: bigint } | null = null
  /** Fixed across segments and epochs; an all-P GOP must not change the player clock. */
  private decodeShift: number | null = null
  private counters: Fmp4Counters = new Map()
  constructor(options: { presentationOrigin?: boolean } = {}) {
    this.presentationOrigin = options.presentationOrigin === true
  }
  /**
   * Validate a freshly read initialization section against the admitted
   * configuration. Identical bytes reuse the parsed form; different bytes
   * must parse to exactly the same configuration.
   */
  admit(bytes: Buffer, parse = parseProviderInit): Fmp4Init {
    const hash = createHash('sha256').update(bytes).digest('hex')
    const init = this.init && this.init.hash === hash ? this.init : parse(bytes)
    if (this.config != null && init.config !== this.config) fail('config')
    this.config ??= init.config
    this.init = init
    return init
  }
  /** 90 kHz ticks (before the 33-bit modulus) of a media time on `track`. */
  private ticks(init: Fmp4Init, track: Fmp4Track, media: bigint) {
    const ts = BigInt(track.timescale),
      mts = BigInt(init.movieTimescale),
      scale = ts * mts,
      source = (media - track.mediaTime) * mts + track.empty * ts,
      origin = this.origin!
    return roundDiv(90000n * (source * origin.d - origin.n * scale), scale * origin.d) + BASE
  }
  /**
   * Normalize one parsed segment to MPEG-TS. `epoch` is true at the first
   * admitted segment and at each explicit discontinuity: only then may the
   * decode timeline start anew (a reset is never inferred).
   */
  convert(data: Buffer, init: Fmp4Init, fragment: Fmp4Fragment, epoch: boolean, limit: number) {
    if (init.config !== this.config) fail('config')
    const { video, audio } = fragment
    if (epoch || !this.expected) {
      const ts = BigInt(init.video.timescale)
      if (this.presentationOrigin) {
        // Equivalent tfdt/edit-list decompositions must have the same served
        // clock in every ladder member. Keep the origin exact until ticks().
        const first = video.reduce(
          (pts, s) => (s.dt + BigInt(s.cto) < pts ? s.dt + BigInt(s.cto) : pts),
          video[0].dt + BigInt(video[0].cto),
        )
        const movie = BigInt(init.movieTimescale)
        this.origin = {
          n: (first - init.video.mediaTime) * movie + init.video.empty * ts,
          d: ts * movie,
        }
      } else this.origin = { n: video[0].dt, d: ts }
    } else if (video[0].dt !== this.expected.video || audio[0].dt !== this.expected.audio)
      fail('timeline')
    const frame = video[0].duration
    const audioFrame = (1024 * init.audio.timescale) / init.audio.sampleRate
    if (video.some((s) => s.duration !== frame)) fail('timing')
    if (audio.some((s) => s.duration !== audioFrame || s.cto !== 0)) fail('media')
    const offsetLimit = F.offsetSeconds * init.video.timescale
    if (video.some((s) => Math.abs(s.cto) > offsetLimit)) fail('timing')
    if (!video[0].sync) fail('keyframes')
    const minimum = video.reduce((m, s) => Math.min(m, s.cto), Infinity)
    const shift = this.decodeShift ?? minimum
    // A later GOP may need less reordering, but cannot move DTS beyond a PTS.
    // A stream requiring more delay needs a fresh archive, not silent retiming.
    if (minimum < shift) fail('timing')
    type Unit = { key: bigint; video: boolean; pes: Buffer; pcr: bigint | null; sync: boolean }
    const units: Unit[] = []
    const summary: Fmp4Summary = { videoPts: [], videoDts: [], audioPts: [] }
    for (const s of video) {
      const pts = this.ticks(init, init.video, s.dt + BigInt(s.cto)),
        dts = this.ticks(init, init.video, s.dt + BigInt(shift))
      if (pts < 0n || dts < 0n) fail('timing')
      const payload = annexB(data, s, init)
      units.push({
        key: dts,
        video: true,
        pes: pes(0xe0, payload, pts % TS_MODULUS, pts === dts ? null : dts % TS_MODULUS),
        pcr: dts - 9000n < 0n ? 0n : dts - 9000n,
        sync: s.sync,
      })
      summary.videoPts.push(Number(pts % TS_MODULUS))
      summary.videoDts.push(Number(dts % TS_MODULUS))
    }
    const adts = adtsHeader(init)
    for (const s of audio) {
      const pts = this.ticks(init, init.audio, s.dt)
      if (pts < 0n) fail('timing')
      const frameBytes = data.subarray(s.offset, s.offset + s.size)
      if (frameBytes.length + 7 > 0x1fff) fail('media')
      units.push({
        key: pts,
        video: false,
        pes: pes(
          0xc0,
          Buffer.concat([adts(frameBytes.length + 7), frameBytes]),
          pts % TS_MODULUS,
          null,
        ),
        pcr: null,
        sync: false,
      })
      summary.audioPts.push(Number(pts % TS_MODULUS))
    }
    // Interleave by decode time (audio presentation equals its decode time).
    units.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.video ? -1 : 1))
    const writer = new TsWriter(this.counters, limit)
    writer.psi(0, patSection())
    writer.psi(fmp4Pids.pmt, pmtSection(init.audio.language))
    for (const u of units)
      writer.pes(u.video ? fmp4Pids.video : fmp4Pids.audio, u.pes, u.pcr, u.video && u.sync)
    this.decodeShift ??= shift
    this.expected = {
      video: video.at(-1)!.dt + BigInt(frame),
      audio: audio.at(-1)!.dt + BigInt(audioFrame),
    }
    return { data: Buffer.concat(writer.packets, writer.size), summary }
  }
}
function adtsHeader(init: Fmp4Init) {
  const { rateIndex, channelConfig } = init.audio
  return (length: number) =>
    Buffer.from([
      0xff,
      0xf1, // MPEG-4, layer 0, no CRC
      (1 << 6) | (rateIndex << 2) | ((channelConfig >> 2) & 1), // AAC-LC
      ((channelConfig & 3) << 6) | ((length >> 11) & 3),
      (length >> 3) & 0xff,
      ((length & 7) << 5) | 0x1f,
      0xfc, // buffer fullness 0x7FF (VBR), one raw data block
    ])
}
const START = Buffer.from([0, 0, 0, 1])
/**
 * Length-prefixed NAL units of one sample as Annex B. Each NAL must be a
 * well-formed emulation-prevented unit (no start-code pattern inside, no
 * trailing zero byte) so start codes cannot be forged or shifted. An access
 * unit delimiter leads the picture; an IDR sample without in-band parameter
 * sets is preceded by the avcC SPS and PPS (byte-identical in-band sets are
 * left as they are; any other in-band set is a configuration change).
 */
function annexB(data: Buffer, s: Fmp4Sample, init: Fmp4Init) {
  const { lengthSize, sps, pps } = init.video
  const nals: Buffer[] = []
  for (let o = s.offset, end = s.offset + s.size; o < end;) {
    if (end - o < lengthSize || nals.length >= F.nalsPerSample) fail('media')
    const size = data.readUIntBE(o, lengthSize)
    o += lengthSize
    if (!size || size > end - o) fail('media')
    const nal = data.subarray(o, o + size)
    o += size
    if (nal[0] & 0x80 || nal[size - 1] === 0) fail('media')
    for (let i = 2; i < size; i++)
      if (nal[i - 2] === 0 && nal[i - 1] === 0 && nal[i] <= 2) fail('media')
    nals.push(nal)
  }
  if (!nals.length) fail('media')
  const types = nals.map((n) => n[0] & 0x1f)
  const firstSlice = types.findIndex((t) => t === 1 || t === 5)
  if (firstSlice < 0) fail('media')
  if (types.slice(1).includes(9)) fail('media')
  const idr = types.includes(5)
  if (idr !== s.sync) fail('keyframes')
  const leading = types.slice(0, firstSlice)
  const hasSps = leading.includes(7),
    hasPps = leading.includes(8)
  for (const [k, n] of nals.entries()) {
    if (types[k] === 7 && !n.equals(sps)) fail('config')
    if (types[k] === 8 && !n.equals(pps)) fail('config')
  }
  if (hasSps !== hasPps) fail('media')
  const out: Buffer[] = []
  const aud = types[0] === 9
  if (!aud) out.push(START, Buffer.from([0x09, 0xf0]))
  let k = 0
  if (aud) out.push(START, nals[k++])
  if (idr && !hasSps) out.push(START, sps, START, pps)
  for (; k < nals.length; k++) out.push(START, nals[k])
  return Buffer.concat(out)
}

// ---------------------------------------------------------------------------
// Independent cross-check against FFmpeg's own ISO BMFF demuxer.

/** FFprobe arguments: demux only, from memory, no external references or protocols. */
export const fmp4ProbeArgs = (bytes: number) => [
  '-v',
  'error',
  '-max_alloc',
  '67108864',
  '-protocol_whitelist',
  'pipe',
  '-f',
  'mp4',
  '-enable_drefs',
  '0',
  '-ignore_editlist',
  '0',
  '-probesize',
  String(Math.max(32, bytes)),
  '-show_entries',
  'stream=index,id,codec_type,codec_name:packet=stream_index,pts,dts,size,flags,data_hash',
  '-show_data_hash',
  'MD5',
  '-of',
  'json',
  '-i',
  'pipe:0',
]
const rescaleNear = (a: bigint, b: bigint, c: bigint) => (a * b + c / 2n) / c
/**
 * FFmpeg must demux exactly the same samples in the same order: equal sizes,
 * equal payload digests, decode times equal to tfdt minus its edit-derived
 * offset, video keyframe flags equal to the sync flags, and composition
 * offsets that differ only by FFmpeg's nondecreasing negative-CTO bookkeeping
 * shift. With multiple fragments FFmpeg can discover a larger negative CTO
 * after already emitting packets. Only shifts that actually occur as running
 * maxima in these samples are allowed. They never supply Lantern's clock.
 */
export function checkFmp4Probe(
  data: Buffer,
  init: Fmp4Init,
  fragment: Fmp4Fragment,
  probe: Record<string, unknown>,
) {
  const streams = (probe.streams ?? []) as Record<string, unknown>[]
  const packets = (probe.packets ?? []) as Record<string, unknown>[]
  if (streams.length !== 2) fail('media')
  for (const [kind, track] of [
    ['video', init.video],
    ['audio', init.audio],
  ] as const) {
    const stream = streams.find((s) => Number(s.id) === track.id)
    const expectedCodec = kind === 'video' ? 'h264' : 'aac'
    if (!stream || stream.codec_type !== kind || stream.codec_name !== expectedCodec) fail('media')
    const own = packets.filter((p) => Number(p.stream_index) === Number(stream!.index))
    const samples = fragment[kind]
    if (own.length !== samples.length) fail('media')
    const offset =
      track.mediaTime -
      (track.empty
        ? rescaleNear(track.empty, BigInt(track.timescale), BigInt(init.movieTimescale))
        : 0n)
    let shift = 0
    const allowedShifts = new Set([0])
    let maximum = 0
    for (const s of samples) {
      maximum = Math.max(maximum, -s.cto)
      allowedShifts.add(maximum)
    }
    samples.forEach((s, i) => {
      const p = own[i]
      const digest = createHash('md5')
        .update(data.subarray(s.offset, s.offset + s.size))
        .digest('hex')
      if (Number(p.size) !== s.size || p.data_hash !== `MD5:${digest}`) fail('media')
      if (BigInt(String(p.dts)) !== s.dt - offset) fail('media')
      const k = Number(p.pts) - Number(p.dts) - s.cto
      if (!Number.isSafeInteger(k) || k < shift || !allowedShifts.has(k)) fail('media')
      shift = k
      if (kind === 'video' && String(p.flags ?? '').startsWith('K') !== s.sync) fail('keyframes')
    })
    if (kind === 'audio' && shift !== 0) fail('media')
  }
}
