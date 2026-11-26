/**
 * Bounded pause/rewind for a narrow class of provider HLS channels.
 *
 * One slot-owned archive polls the provider's own rolling media playlists
 * (directly, or behind a master with up to three aligned variants), fetches
 * every new segment in order, proves it independently decodable with a strict
 * local MPEG-TS/H.264/AAC inspection plus a bounded pipe-only FFprobe decode,
 * and keeps validated muxed media under dense local names in the
 * channel's private live-cache reservation. Snapshots reuse the native
 * immutable VOD view contract (docs/live-timeshift.md); ordinary live and DVR
 * never read these files. Identity-key AES-128 segments are decrypted before
 * validation. Bounded B-frame streams align whole AAC frames across cuts;
 * video is never transcoded or re-timed. Clear or AES-128 fragmented-MP4 (`EXT-X-MAP`)
 * streams are strictly parsed and repackaged into the same MPEG-TS shape
 * before the same validation (src/server/provider-fmp4.ts).
 * See docs/provider-hls-timeshift.md and docs/provider-fmp4-timeshift.md.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { HttpError, fail, type Row, type Store } from './store.ts'
import { attributeList } from './hls-quality.ts'
import {
  decryptProviderAes128,
  parseProviderAesKey,
  providerSequenceIv,
  ProviderAesError,
  type ProviderAesKey,
} from './provider-hls-aes.ts'
import {
  ProviderFmp4,
  ProviderFmp4Error,
  checkFmp4Probe,
  fmp4RoundingSlack,
  fmp4ProbeArgs,
  parseProviderFragment,
  parseProviderInit,
  providerFmp4Limits,
  type Fmp4Fragment,
  type Fmp4Init,
  type Fmp4Summary,
} from './provider-fmp4.ts'
import { copyPlan, type CopyPlan } from './tv-remux.ts'
import { ProviderAudioTs } from './provider-hls-audio-ts.ts'
import { ProviderAudioGroup, parseProviderAudioMaster } from './provider-hls-audio.ts'
import {
  PTS_MODULUS,
  audioPes,
  frameTime,
  servedSegment,
  tsDelta,
  type AudioPes,
} from './provider-hls-reorder.ts'
import { language, type LiveCache } from './tv-transport.ts'
import {
  ProviderLadder,
  ProviderCohort,
  ProviderAlignmentError,
  PROVIDER_ALIGNMENT,
  providerLadderLimits,
  type ProviderInterval,
} from './provider-hls-ladder.ts'
import {
  timeshiftLimits,
  type TimeshiftBlock,
  type TimeshiftFacts,
  type TimeshiftOwner,
  type TimeshiftSnapshot,
} from './tv-timeshift.ts'

export const providerTimeshiftLimits = Object.freeze({
  minSegmentSeconds: 1,
  maxSegmentSeconds: 6,
  segmentBytes: 8 * 1048576,
  /** Aggregate mux-rate ceiling used for reservation and per-segment admission. */
  muxBitsPerSecond: 8_000_000,
  manifestBytes: 4_000_000,
  manifestSegments: 64,
  /** Parsed tag text (URI lines excluded) of one playlist. */
  metadataBytes: 262144,
  uriLength: 12000,
  /** Contiguous validated segments before the buffer is offered. */
  readySegments: 3,
  /** Whole read (every redirect hop, headers and body). Hops keep sourceFetch's 10 s. */
  readMs: 20000,
  /** Upper bound of "no progress" for an established sampler; also 3 x target. */
  stallMs: 20000,
  validatorMs: 5000,
  validatorOutput: 1048576,
  validatorErrors: 8192,
  maxVideoFrames: 1000,
  maxAudioFrames: 1024,
  maxPackets: 100000,
  readersPerOwner: 32,
  readChunk: 65536,
  /** A held snapshot read cannot pin a pruned file for longer than this. */
  readerMs: 30000,
  /** Serialized snapshot playlist bound per view. */
  viewBytes: 262144,
  /** Measure the reservation directory at least this often. */
  measureMs: 2000,
  /** Ticks of 90 kHz rounding tolerated on a single timestamp. */
  tickSlack: 2,
  /** Reordered video: first-picture presentation delay after its decode time, in frames. */
  maxReorderDelayFrames: 4,
  /**
   * ...and in seconds: always under the shortest (1 s) segment, so a player
   * that anchors at a fragment's first decode time still shows that
   * fragment's first picture, and moved audio stays bounded.
   */
  maxReorderDelaySeconds: 0.5,
  /** Reordered video: largest presentation-after-decode distance of any picture, in frames. */
  maxReorderSpanFrames: 16,
  /** Reordered video: largest decoder reorder depth FFprobe may report. */
  maxDecoderReorder: 4,
  /** One fragmented-MP4 initialization section, read afresh for every segment. */
  mapBytes: providerFmp4Limits.initBytes,
})
const L = providerTimeshiftLimits
const MiB = 1048576

/** Whole configured window, conservatively reserved before any media is sampled. */
export function providerReservation(windowSeconds: number) {
  const span = windowSeconds + 40
  return (
    Math.ceil(1.5 * (L.muxBitsPerSecond / 8) * span) +
    // Block rounding and per-file overhead of the most segments that can exist.
    (Math.ceil(span / L.minSegmentSeconds) + 4) * 4096 +
    // Two exclusive partial files.
    2 * L.segmentBytes +
    // Bounded read buffers.
    L.readersPerOwner * L.readChunk
  )
}

// ---------------------------------------------------------------------------
// Safe, URL-free explanations.

const refusalText = (detail: string) =>
  `Pause and rewind are not available for this channel’s stream type: ${detail}. Live TV still works.`
const interruptionText = (detail: string) =>
  `The pause buffer for this channel was interrupted because ${detail}. Live TV continues.`
/** The stream is outside the supported shape. `detail` never contains addresses or tokens. */
export class ArchiveRefusal extends HttpError {
  readonly detail: string
  constructor(detail: string) {
    super(409, refusalText(detail))
    this.detail = detail
  }
}
/** No explicit, effectively unrestricted viewer remains for the slot. */
export class ArchiveIdle extends HttpError {
  constructor() {
    super(499, 'No eligible viewer remains for the pause buffer.')
  }
}
const refuse = (detail: string): never => {
  throw new ArchiveRefusal(detail)
}
const why = {
  encrypted: 'it is encrypted or uses session keys',
  fmp4: 'its fragmented MP4 initialization declaration is invalid or unsupported',
  fmp4MapIv: 'its encrypted MP4 initialization section needs an explicit encryption IV',
  fmp4Init: 'its fragmented MP4 initialization section is malformed or unsupported',
  ranges: 'it uses byte-range segments',
  lowLatency: 'it uses low-latency HLS parts',
  gaps: 'it signals missing media segments',
  ended: 'it is not a rolling live stream',
  renditions: 'it offers several versions or alternate renditions',
  tags: 'its playlist uses features Lantern does not buffer',
  duration: 'its segments are outside 1 to 6 seconds',
  malformed: 'its playlist is malformed or too large',
  media: 'it is not a clear single-programme H.264 and AAC-LC MPEG-TS stream',
  format:
    'its video or audio format is outside clear 8-bit 4:2:0 progressive SDR H.264 with one AAC-LC track',
  reordered: 'its video uses reordered (B-frame) pictures deeper than Lantern supports',
  timing: 'its video timestamps are not a valid, constant-rate decode and presentation order',
  leading: 'its segments start with pictures that present before their first keyframe (open GOP)',
  reorderedClock: 'its programme clock is carried on the audio track of reordered video',
  wrap: 'the channel’s 26.5-hour MPEG timestamp clock wrapped',
  keyframes: 'its segments do not each start with an independent keyframe',
  rate: 'its segments exceed 8 MiB or 8 Mbit/s',
  untruthful: 'its playlist does not describe its stream accurately',
  decode: 'a segment could not be decoded cleanly',
  timeline: 'the channel timeline changed or has a gap',
  changed: 'the channel’s playlist changed its renditions or segment addresses',
  config: 'the channel changed its streams or encoding',
  stalled: 'the channel stopped advancing',
  missed: 'part of the stream was missed',
  read: 'the channel could not be read in time',
  cache: 'the live cache allowance was reached',
  storage: 'buffered segments could not be stored',
  private: 'the provider marks its segments private, uncacheable, cookie-bearing or encoded',
} as const
/** Runtime failures interrupt; anything else is a property of the stream's shape. */
const runtimeFailures: ReadonlySet<string> = new Set([
  why.read,
  why.stalled,
  why.missed,
  why.cache,
  why.storage,
  why.timeline,
  why.changed,
  why.config,
  why.wrap,
])
const runtimeFailure = (detail: string) => runtimeFailures.has(detail)
/** Fixed fMP4 explanations, mapped onto the shared reasons where one exists. */
function fmp4Detail(error: ProviderFmp4Error): string {
  switch (error.code) {
    case 'format':
    case 'encrypted':
    case 'keyframes':
    case 'timing':
    case 'untruthful':
    case 'rate':
    case 'timeline':
    case 'config':
      return why[error.code]
    default:
      return error.message
  }
}

// ---------------------------------------------------------------------------
// Strict playlist parsing (pure).

const safeInt = (value: string) => {
  if (!/^\d{1,15}$/.test(value)) return null
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : null
}
function resolveUri(value: string, base: string) {
  if (value.length > L.uriLength) refuse(why.malformed)
  let url: URL
  try {
    url = new URL(value, base)
  } catch {
    return refuse(why.malformed)
  }
  if (!['http:', 'https:'].includes(url.protocol)) refuse(why.tags)
  return url.href
}
function lines(text: string) {
  if (text.length > L.manifestBytes) refuse(why.malformed)
  const all = text.split(/\r?\n/)
  if (all[0]?.replace(/^﻿/, '').trim() !== '#EXTM3U') refuse(why.malformed)
  return all.slice(1).map((l) => l.trim())
}
const tagOf = (line: string) => {
  const colon = line.indexOf(':')
  return colon < 0
    ? { tag: line, value: '' }
    : { tag: line.slice(0, colon), value: line.slice(colon + 1) }
}
const masterTags = new Set(['#EXT-X-STREAM-INF', '#EXT-X-MEDIA', '#EXT-X-I-FRAME-STREAM-INF'])
/** True when the text is a multivariant (master) playlist. */
export function isMasterPlaylist(text: string) {
  return text.split(/\r?\n/).some((l) => masterTags.has(tagOf(l.trim()).tag))
}

export type ProviderMap = Readonly<{
  uri: string
  /** The declaration at EXT-X-MAP, independent of later media-key changes. */
  encryption?: ProviderAesKey
}>
export type ProviderSegment = {
  seq: number
  uri: string
  duration: number
  epoch: number
  /** Server-only declaration. Keys are fetched afresh, never pooled or persisted. */
  encryption?: ProviderAesKey
  /** Server-only fragmented-MP4 initialization section, read afresh for every segment. */
  map?: ProviderMap
}
export type ProviderMedia = {
  /** Canonical header facts compared across polls (topology). */
  header: string
  target: number
  sequence: number
  /** Provider-declared sequence base; advances as old boundary tags roll out. */
  discontinuitySequence: number
  segments: ProviderSegment[]
}
/**
 * Parse a provider media playlist under the strict archive rules. Anything
 * outside the supported shape throws ArchiveRefusal; ordinary live is unaffected.
 */
export function parseProviderMedia(text: string, base: string): ProviderMedia {
  let version: number | null = null,
    target: number | null = null,
    sequence: number | null = null,
    discontinuity: number | null = null,
    epochTags = 0,
    pendingEpoch = false,
    independent = false,
    event = false,
    pending: number | null = null,
    metadata = 0,
    minimumVersion = 1
  let encryption: ProviderAesKey | null = null,
    map: ProviderMap | null = null
  const segments: ProviderSegment[] = []
  const once = (current: unknown) => {
    if (current != null) refuse(why.malformed)
  }
  for (const line of lines(text)) {
    if (!line) continue
    if (!line.startsWith('#')) {
      if (pending == null) refuse(why.malformed)
      segments.push({
        seq: (sequence ?? 0) + segments.length,
        uri: resolveUri(line, base),
        duration: pending!,
        epoch: (discontinuity ?? 0) + epochTags,
        ...(encryption ? { encryption } : {}),
        ...(map ? { map } : {}),
      })
      pending = null
      pendingEpoch = false
      if (segments.length > L.manifestSegments) refuse(why.malformed)
      continue
    }
    if (!line.startsWith('#EXT')) continue // comment
    metadata += line.length
    if (metadata > L.metadataBytes) refuse(why.malformed)
    const { tag, value } = tagOf(line)
    switch (tag) {
      case '#EXT-X-VERSION': {
        once(version)
        const v = safeInt(value)
        if (v == null || v < 1 || v > 7) refuse(why.tags)
        version = v
        break
      }
      case '#EXT-X-TARGETDURATION': {
        once(target)
        const v = safeInt(value)
        if (v == null) refuse(why.malformed)
        if (v! < L.minSegmentSeconds || v! > L.maxSegmentSeconds) refuse(why.duration)
        target = v
        break
      }
      case '#EXT-X-MEDIA-SEQUENCE':
        once(sequence)
        if (segments.length || pending != null) refuse(why.malformed)
        sequence = safeInt(value) ?? refuse(why.malformed)
        break
      case '#EXT-X-DISCONTINUITY-SEQUENCE':
        once(discontinuity)
        if (segments.length || pending != null || epochTags) refuse(why.malformed)
        discontinuity = safeInt(value) ?? refuse(why.malformed)
        break
      case '#EXT-X-DISCONTINUITY':
        if (line !== tag || ++epochTags > L.manifestSegments) refuse(why.malformed)
        pendingEpoch = true
        break
      case '#EXTINF': {
        if (pending != null) refuse(why.malformed)
        const m = /^(\d{1,3}(?:\.\d{1,9})?)(?:,.{0,1024})?$/.exec(value)
        const d = m ? Number(m[1]) : NaN
        if (!Number.isFinite(d) || d <= 0) refuse(why.malformed)
        pending = d
        break
      }
      case '#EXT-X-PLAYLIST-TYPE':
        if (value === 'EVENT') event = true
        else refuse(why.ended)
        break
      case '#EXT-X-ENDLIST':
        refuse(why.ended)
        break
      case '#EXT-X-INDEPENDENT-SEGMENTS':
        independent = true
        break
      case '#EXT-X-PROGRAM-DATE-TIME':
        // Ignored metadata: never clock evidence.
        if (value.length > 64) refuse(why.malformed)
        break
      case '#EXT-X-ALLOW-CACHE':
        break
      case '#EXT-X-BITRATE':
        if (safeInt(value) == null) refuse(why.malformed)
        break
      case '#EXT-X-KEY': {
        try {
          encryption = parseProviderAesKey(value, base)
        } catch (error) {
          if (error instanceof ProviderAesError) refuse(error.message)
          throw error
        }
        minimumVersion = Math.max(minimumVersion, encryption?.minimumVersion ?? 1)
        break
      }
      case '#EXT-X-SESSION-KEY':
        refuse(why.encrypted)
        break
      case '#EXT-X-MAP': {
        // RFC 8216 4.3.2.5: a quoted URI, optionally BYTERANGE; nothing else.
        const attributes = attributeList(value) ?? refuse(why.fmp4)
        if (attributes.has('BYTERANGE')) refuse(why.ranges)
        const uri = attributes.get('URI')
        if (
          attributes.size !== 1 ||
          !uri ||
          !/^URI="[^"]+"$/.test(value) ||
          /[\u0000-\u001f\u007f]/.test(uri)
        )
          refuse(why.fmp4)
        // RFC 8216 4.3.2.5: a map has no media sequence to supply an IV.
        // Its key is the one in effect HERE, even after media keys rotate.
        if (encryption && !encryption.iv) refuse(why.fmp4MapIv)
        map = Object.freeze({ uri: resolveUri(uri!, base), ...(encryption ? { encryption } : {}) })
        break
      }
      case '#EXT-X-BYTERANGE':
        refuse(why.ranges)
        break
      case '#EXT-X-PART':
      case '#EXT-X-PART-INF':
      case '#EXT-X-SERVER-CONTROL':
      case '#EXT-X-SKIP':
      case '#EXT-X-PRELOAD-HINT':
      case '#EXT-X-RENDITION-REPORT':
        refuse(why.lowLatency)
        break
      case '#EXT-X-GAP':
        refuse(why.gaps)
        break
      case '#EXT-X-STREAM-INF':
      case '#EXT-X-MEDIA':
      case '#EXT-X-I-FRAME-STREAM-INF':
      case '#EXT-X-I-FRAMES-ONLY':
        refuse(why.renditions)
        break
      default:
        refuse(why.tags)
    }
  }
  if (pending != null || pendingEpoch || target == null || !segments.length) refuse(why.malformed)
  if (segments.some((s) => s.map)) {
    // Every segment of an fMP4 playlist has a map applied; EXT-X-MAP needs version 6.
    if (segments.some((s) => !s.map) || (version ?? 1) < 6) refuse(why.fmp4)
  }
  if ((version ?? 1) < minimumVersion) refuse(why.malformed)
  for (const s of segments) if (Math.round(s.duration) > target!) refuse(why.malformed)
  return {
    header: JSON.stringify([version, target, independent, event]),
    target: target!,
    sequence: sequence ?? 0,
    discontinuitySequence: discontinuity ?? 0,
    segments,
  }
}

export type ProviderMaster = {
  header: string
  /** Resolved variant address (raw, including any query). */
  variant: string
  /** The variant's declared attribute text, verbatim. */
  attributes: string
  declared: Map<string, string>
  version: number | null
  independent: boolean
}
const variantKeys = new Set([
  'BANDWIDTH',
  'AVERAGE-BANDWIDTH',
  'CODECS',
  'RESOLUTION',
  'FRAME-RATE',
  'PROGRAM-ID',
  'CLOSED-CAPTIONS',
  'VIDEO-RANGE',
  'HDCP-LEVEL',
  'SCORE',
  'STABLE-VARIANT-ID',
])
/** Strict original master topology: no alternate audio/subtitles or session keys. */
function parseMasterVariants(text: string, base: string, maximum: number): ProviderMaster[] {
  let version: number | null = null,
    independent = false,
    pending: string | null = null,
    metadata = 0
  const found: { attributes: string; uri: string }[] = []
  for (const line of lines(text)) {
    if (!line) continue
    if (!line.startsWith('#')) {
      if (pending == null) refuse(why.malformed)
      const uri = resolveUri(line, base)
      if (found.some((v) => v.uri === uri)) refuse(why.renditions)
      found.push({ attributes: pending!, uri })
      pending = null
      continue
    }
    if (!line.startsWith('#EXT')) continue
    metadata += line.length
    if (metadata > L.metadataBytes) refuse(why.malformed)
    const { tag, value } = tagOf(line)
    if (tag === '#EXT-X-VERSION') {
      if (version != null) refuse(why.malformed)
      const v = safeInt(value)
      if (v == null || v < 1 || v > 7) refuse(why.tags)
      version = v
    } else if (tag === '#EXT-X-INDEPENDENT-SEGMENTS') independent = true
    else if (tag === '#EXT-X-STREAM-INF') {
      if (pending != null || found.length >= maximum) refuse(why.renditions)
      pending = value
    } else if (tag === '#EXT-X-MEDIA' || tag === '#EXT-X-I-FRAME-STREAM-INF') refuse(why.renditions)
    else if (tag === '#EXT-X-SESSION-KEY') refuse(why.encrypted)
    else refuse(why.tags)
  }
  if (pending != null || !found.length) refuse(why.malformed)
  return found.map((entry) => {
    const declared = attributeList(entry.attributes) ?? refuse(why.malformed)
    for (const key of declared.keys()) if (!variantKeys.has(key)) refuse(why.renditions)
    if (safeInt(declared.get('BANDWIDTH') ?? '') == null) refuse(why.malformed)
    if (declared.has('CLOSED-CAPTIONS') && declared.get('CLOSED-CAPTIONS') !== 'NONE')
      refuse(why.renditions)
    if (declared.has('VIDEO-RANGE') && declared.get('VIDEO-RANGE') !== 'SDR') refuse(why.format)
    if (declared.has('HDCP-LEVEL') && declared.get('HDCP-LEVEL') !== 'NONE') refuse(why.encrypted)
    return {
      header: JSON.stringify([version, independent, entry.attributes, entry.uri]),
      variant: entry.uri,
      attributes: entry.attributes,
      declared,
      version,
      independent,
    }
  })
}
/** Historical strict single-rendition parser; its existing contract is unchanged. */
export function parseProviderMaster(text: string, base: string): ProviderMaster {
  return parseMasterVariants(text, base, 1)[0]
}
/** All original variants, bounded before any read or allocation; quality caps never reduce admission. */
export function parseProviderVariants(text: string, base: string): ProviderMaster[] {
  return parseMasterVariants(text, base, providerLadderLimits.variants)
}
const topology = (members: ProviderMaster[]) => JSON.stringify(members.map((m) => m.header))

/** The validated stream must match whatever the master declares. */
export function checkDeclared(master: ProviderMaster, plan: CopyPlan) {
  const d = master.declared
  const resolution = d.get('RESOLUTION')
  if (resolution != null && resolution !== `${plan.width}x${plan.height}`) refuse(why.untruthful)
  const codecs = d.get('CODECS')
  if (codecs != null) {
    const list = codecs.split(',').map((c) => c.trim().toLowerCase())
    const expected = [plan.videoCodec.toLowerCase(), 'mp4a.40.2']
    if (list.length !== 2 || !expected.every((c) => list.includes(c))) refuse(why.untruthful)
  }
  const rate = d.get('FRAME-RATE')
  if (rate != null) {
    const value = Number(rate)
    if (!Number.isFinite(value) || Math.abs(value - plan.fps) / plan.fps > 0.01)
      refuse(why.untruthful)
  }
}

// ---------------------------------------------------------------------------
// Strict MPEG-TS / H.264 / ADTS inspection of one complete segment (pure).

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
const aacRates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000]

export type TsFacts = {
  programme: number
  pmtPid: number
  pcrPid: number
  /** Exact PAT/PMT section bytes: stable stream topology. */
  tables: string
  packets: number
  video: {
    pid: number
    /** PTS of the first access unit, which is also the earliest presentation (closed GOP). */
    first: number
    /** DTS of the first access unit. */
    firstDts: number
    /** Latest presentation timestamp. */
    last: number
    frames: number
    /** Smallest and largest step of the sorted presentation grid. */
    minDelta: number
    maxDelta: number
    /** Smallest and largest step between consecutive decode timestamps. */
    dtsMinDelta: number
    dtsMaxDelta: number
    /** first - firstDts: 0 without reordering. */
    delay: number
    /** Largest PTS - DTS of any access unit. */
    span: number
    /** Sorted presentation timestamps (unwrapped within the segment). */
    pts: number[]
    sps: string
    pps: string
  }
  audio: {
    pid: number
    first: number
    frames: number
    sampleRate: number
    channels: number
    language: string
    audioType: number
    /** Largest PES timestamp deviation from the frame-count prediction, in ticks. */
    jitter: number
  }
}
const bad = (detail: string = why.media): never => refuse(detail)
/** Reject unsupported decoder allocations from the SPS before spawning FFprobe. */
export function inspectProviderSps(nal: Buffer) {
  if (nal.length < 5 || nal.length > 65536 || (nal[0] & 0x1f) !== 7) bad(why.format)
  const rbsp = Buffer.allocUnsafe(nal.length - 1)
  let size = 0
  for (let i = 1; i < nal.length; i++) {
    if (i >= 3 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) {
      if (i + 1 >= nal.length || nal[i + 1] > 3) bad(why.format)
      continue
    }
    rbsp[size++] = nal[i]
  }
  let offset = 0
  const bit = () => {
    if (offset >= size * 8) bad(why.format)
    return (rbsp[offset >> 3] >> (7 - (offset++ & 7))) & 1
  }
  const bits = (count: number) => {
    let value = 0
    for (let i = 0; i < count; i++) value = value * 2 + bit()
    return value
  }
  const ue = () => {
    let zeroes = 0
    while (!bit()) if (++zeroes > 30) bad(why.format)
    return 2 ** zeroes - 1 + bits(zeroes)
  }
  const se = () => {
    const value = ue()
    return value & 1 ? (value + 1) / 2 : -value / 2
  }
  const profile = bits(8),
    constraints = bits(8),
    level = bits(8)
  if (![66, 77, 100].includes(profile) || constraints & 3 || ue() > 31) bad(why.format)
  // Baseline/Main imply 8-bit 4:2:0. High signals these before any dimensions.
  if (profile === 100) {
    if (ue() !== 1 || ue() !== 0 || ue() !== 0 || bit()) bad(why.format)
    if (bit()) {
      for (let matrix = 0; matrix < 8; matrix++) {
        if (!bit()) continue
        let last = 8,
          next = 8
        for (let i = 0; i < (matrix < 6 ? 16 : 64); i++) {
          if (next) next = (((last + se()) % 256) + 256) % 256
          last = next || last
        }
      }
    }
  }
  if (ue() > 12) bad(why.format) // log2_max_frame_num_minus4
  const order = ue()
  if (order === 0) {
    if (ue() > 12) bad(why.format)
  } else if (order === 1) {
    bit()
    se()
    se()
    const cycle = ue()
    if (cycle > 255) bad(why.format)
    for (let i = 0; i < cycle; i++) se()
  } else if (order !== 2) bad(why.format)
  const references = ue()
  bit() // gaps_in_frame_num_value_allowed_flag
  const columns = ue() + 1,
    rows = ue() + 1
  // Coded dimensions bound allocation even if the display is heavily cropped.
  if (columns > 256 || rows > 144 || !bit()) bad(why.format)
  bit() // direct_8x8_inference_flag; progressive streams only
  let horizontalCrop = 0,
    verticalCrop = 0
  if (bit()) {
    horizontalCrop = ue() + ue()
    verticalCrop = ue() + ue()
  }
  if (horizontalCrop * 2 >= columns * 16 || verticalCrop * 2 >= rows * 16) bad(why.format)
  // H.264 Annex A MaxDpbMbs, through the supported level 5.1. Validate the
  // reference budget too: a small cropped picture cannot hide a huge DPB.
  const dpb: Record<number, number> = {
    10: 396,
    11: 900,
    12: 2376,
    13: 2376,
    20: 2376,
    21: 4752,
    22: 8100,
    30: 8100,
    31: 18000,
    32: 20480,
    40: 32768,
    41: 32768,
    42: 34816,
    50: 110400,
    51: 184320,
  }
  const budget = level === 11 && constraints & 16 ? 396 : dpb[level]
  if (!budget || references > Math.min(16, Math.floor(budget / (columns * rows)))) bad(why.format)
}
function timestamp(b: Uint8Array, o: number) {
  if (!(b[o] & 1) || !(b[o + 2] & 1) || !(b[o + 4] & 1)) bad()
  return (
    ((b[o] >> 1) & 7) * 1073741824 +
    ((b[o + 1] << 22) | ((b[o + 2] >> 1) << 15) | (b[o + 3] << 7) | (b[o + 4] >> 1))
  )
}
type Pes = { chunks: Buffer[]; size: number }
/**
 * Inspect a complete segment: one clear programme, exactly one H.264 and one
 * ADTS AAC-LC stream, PSI before media, no scrambling/CA/continuity errors,
 * PES starting inside the segment, video starting with SPS+PPS+IDR, strictly
 * increasing decode timestamps, every picture presented at or after its
 * decode time, no picture presented before the first (closed GOP), unique
 * presentation timestamps, and whole AAC frames with continuous timestamps.
 * Timestamps are compared on the modular 33-bit clock; a segment that
 * crosses the wrap is refused explicitly.
 */
export function inspectTs(data: Buffer, options: { initialDiscontinuity?: boolean } = {}): TsFacts {
  if (!data.length || data.length % 188) bad()
  const packets = data.length / 188
  if (packets > L.maxPackets) bad(why.rate)
  const continuity = new Map<number, number>()
  const seenPids = new Set<number>()
  const sections = new Map<number, Buffer[]>()
  let pat: Buffer | null = null,
    pmt: Buffer | null = null,
    programme = -1,
    pmtPid = -1,
    pcrPid = -1,
    videoPid = -1,
    audioPid = -1,
    audioLanguage = 'und',
    audioType = 0
  const pes = new Map<number, Pes>()
  const video = {
    first: -1,
    firstDts: -1,
    lastDts: -1,
    frames: 0,
    dtsMinDelta: Infinity,
    dtsMaxDelta: 0,
    span: 0,
    pts: [] as number[],
    sps: null as Buffer | null,
    pps: null as Buffer | null,
  }
  // Every timestamp is unwrapped against the segment's first one. Media of
  // one segment spans seconds, so leaving [0, 2^33) means it crosses the wrap.
  let reference = -1
  const unwrap = (raw: number) => {
    if (reference < 0) reference = raw
    const value = reference + tsDelta(raw, reference)
    if (value < 0 || value >= PTS_MODULUS) bad(why.wrap)
    return value
  }
  const audio = { first: -1, frames: 0, rate: 0, channels: 0, expected: -1, step: 0, jitter: 0 }

  const section = (pid: number, buf: Buffer) => {
    if (buf.length < 12 || !(buf[1] & 0x80) || crc32(buf) !== 0) bad()
    if (!(buf[5] & 1)) return // not yet applicable
    if (buf[6] !== 0 || buf[7] !== 0) bad()
    if (pid === 0) {
      if (buf[0] !== 0) bad()
      if (pat) {
        if (!pat.equals(buf)) bad(why.config)
        return
      }
      const programs: [number, number][] = []
      for (let o = 8; o + 4 <= buf.length - 4; o += 4) {
        const number = (buf[o] << 8) | buf[o + 1],
          target = ((buf[o + 2] & 0x1f) << 8) | buf[o + 3]
        if (number) programs.push([number, target])
      }
      if (programs.length !== 1) bad()
      pat = buf
      ;[programme, pmtPid] = programs[0]
      return
    }
    if (buf[0] !== 2 || ((buf[3] << 8) | buf[4]) !== programme) bad()
    if (pmt) {
      if (!pmt.equals(buf)) bad(why.config)
      return
    }
    pcrPid = ((buf[8] & 0x1f) << 8) | buf[9]
    const infoLength = ((buf[10] & 0x0f) << 8) | buf[11]
    const descriptors = (
      from: number,
      to: number,
      onDescriptor?: (tag: number, d: Buffer) => void,
    ) => {
      for (let o = from; o < to;) {
        if (o + 2 > to) bad()
        const tag = buf[o],
          length = buf[o + 1]
        if (o + 2 + length > to) bad()
        if (tag === 0x09) bad(why.encrypted) // CA descriptor
        onDescriptor?.(tag, buf.subarray(o + 2, o + 2 + length))
        o += 2 + length
      }
    }
    descriptors(12, 12 + infoLength)
    for (let o = 12 + infoLength; o < buf.length - 4;) {
      if (o + 5 > buf.length - 4) bad()
      const type = buf[o],
        pid = ((buf[o + 1] & 0x1f) << 8) | buf[o + 2],
        length = ((buf[o + 3] & 0x0f) << 8) | buf[o + 4]
      if (o + 5 + length > buf.length - 4) bad()
      if (type === 0x1b && videoPid < 0) {
        videoPid = pid
        descriptors(o + 5, o + 5 + length)
      } else if (type === 0x0f && audioPid < 0) {
        audioPid = pid
        let seen = false
        descriptors(o + 5, o + 5 + length, (tag, d) => {
          if (tag !== 0x0a) return
          if (seen || d.length !== 4) bad()
          seen = true
          audioLanguage = language(d.subarray(0, 3).toString('latin1'))
          audioType = d[3]
        })
      } else bad()
      o += 5 + length
    }
    if (videoPid < 0 || audioPid < 0 || videoPid === audioPid) bad()
    pmt = buf
  }
  const psi = (pid: number, payload: Uint8Array, start: boolean) => {
    let open = sections.get(pid)
    let p = 0
    const take = (bytes: Uint8Array) => {
      open!.push(Buffer.from(bytes))
      const joined = Buffer.concat(open!)
      if (joined.length > 1024) bad()
      open = [joined]
      sections.set(pid, open)
      if (joined.length >= 3) {
        const total = 3 + (((joined[1] & 0x0f) << 8) | joined[2])
        if (joined.length >= total) {
          sections.delete(pid)
          open = undefined
          section(pid, joined.subarray(0, total))
          return total
        }
      }
      return -1
    }
    if (start) {
      const pointer = payload[0]
      if (pointer + 1 > payload.length) bad()
      if (open) take(payload.subarray(1, 1 + pointer))
      sections.delete(pid)
      p = 1 + pointer
      while (p < payload.length && payload[p] !== 0xff) {
        open = []
        sections.set(pid, open)
        const used = take(payload.subarray(p))
        if (used < 0) return
        p += used
      }
    } else if (open) take(payload)
  }
  const finish = (pid: number) => {
    const state = pes.get(pid)
    if (!state) return
    pes.delete(pid)
    const buf = Buffer.concat(state.chunks, state.size)
    if (buf.length < 9 || buf[0] !== 0 || buf[1] !== 0 || buf[2] !== 1) bad()
    const id = buf[3],
      declared = (buf[4] << 8) | buf[5]
    const isVideo = pid === videoPid
    if (isVideo ? id < 0xe0 || id > 0xef : id < 0xc0 || id > 0xdf) bad()
    if (declared && buf.length !== 6 + declared) bad()
    if ((buf[6] & 0xc0) !== 0x80) bad()
    if ((buf[6] >> 4) & 3) bad(why.encrypted)
    const flags = buf[7] >> 6,
      header = buf[8]
    if (9 + header > buf.length || (flags !== 2 && flags !== 3)) bad()
    const pts = unwrap(timestamp(buf, 9))
    const dts = flags === 3 ? unwrap(timestamp(buf, 14)) : pts
    const payload = buf.subarray(9 + header)
    if (isVideo) accessUnit(pts, dts, payload)
    else {
      // Audio is never reordered.
      if (dts !== pts) bad(why.timing)
      audioFrames(pts, payload)
    }
  }
  const accessUnit = (pts: number, dts: number, payload: Buffer) => {
    if (++video.frames > L.maxVideoFrames) bad(why.rate)
    // A picture is never presented before it is decoded.
    if (pts < dts) bad(why.timing)
    if (video.frames > 1) {
      const delta = dts - video.lastDts
      if (delta <= 0) bad(why.timing)
      video.dtsMinDelta = Math.min(video.dtsMinDelta, delta)
      video.dtsMaxDelta = Math.max(video.dtsMaxDelta, delta)
    } else {
      video.first = pts
      video.firstDts = dts
    }
    video.lastDts = dts
    video.span = Math.max(video.span, pts - dts)
    video.pts.push(pts)
    let idr = 0,
      slices = 0,
      sps = false,
      pps = false
    const units: [number, number][] = []
    for (let i = 0; i + 3 <= payload.length; i++)
      if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 1) {
        units.push([i + 3, -1])
        i += 2
      }
    if (!units.length || units[0][0] > 4) bad()
    for (let k = 0; k < units.length; k++) {
      let end = k + 1 < units.length ? units[k + 1][0] - 3 : payload.length
      while (end > units[k][0] && payload[end - 1] === 0) end--
      const nal = payload.subarray(units[k][0], end)
      if (!nal.length || nal[0] & 0x80) bad()
      const type = nal[0] & 0x1f
      // Parameter sets must precede the first slice of the first access unit,
      // and every repetition must be byte-identical.
      if (type === 7 && !slices) sps = true
      if (type === 8 && !slices) pps = true
      if (type === 7) {
        if (video.sps && !video.sps.equals(nal)) bad(why.config)
        if (!video.sps) inspectProviderSps(nal)
        video.sps ??= Buffer.from(nal)
      } else if (type === 8) {
        if (video.pps && !video.pps.equals(nal)) bad(why.config)
        video.pps ??= Buffer.from(nal)
      } else if (type === 5 || type === 1) {
        slices++
        if (type === 5) idr++
      } else if (![6, 9, 10, 12].includes(type)) bad(why.format)
    }
    if (!slices || (idr && idr !== slices)) bad()
    if (video.frames === 1 && (!idr || !sps || !pps)) bad(why.keyframes)
  }
  const audioFrames = (pts: number, payload: Buffer) => {
    if (audio.first < 0) audio.first = pts
    else audio.jitter = Math.max(audio.jitter, Math.abs(pts - audio.expected))
    let q = 0,
      count = 0
    while (q < payload.length) {
      if (payload.length - q < 7) bad()
      if (payload[q] !== 0xff || (payload[q + 1] & 0xf6) !== 0xf0) bad()
      const crcAbsent = payload[q + 1] & 1,
        profile = payload[q + 2] >> 6,
        rate = aacRates[(payload[q + 2] >> 2) & 0xf],
        channels = ((payload[q + 2] & 1) << 2) | (payload[q + 3] >> 6),
        length = ((payload[q + 3] & 3) << 11) | (payload[q + 4] << 3) | (payload[q + 5] >> 5),
        blocks = payload[q + 6] & 3
      if (profile !== 1 || !rate || channels < 1 || channels > 7 || blocks) bad(why.format)
      if (length < (crcAbsent ? 7 : 9) || q + length > payload.length) bad()
      if (audio.rate && (audio.rate !== rate || audio.channels !== channels)) bad(why.config)
      audio.rate = rate
      audio.channels = channels
      audio.step = (1024 * 90000) / rate
      q += length
      count++
    }
    if (!count) bad()
    audio.frames += count
    if (audio.frames > L.maxAudioFrames) bad(why.rate)
    audio.expected = audio.first + audio.frames * audio.step
  }

  for (let i = 0; i < packets; i++) {
    const o = i * 188
    if (data[o] !== 0x47) bad()
    const b1 = data[o + 1],
      b3 = data[o + 3]
    if (b1 & 0x80) bad()
    const start = !!(b1 & 0x40),
      pid = ((b1 & 0x1f) << 8) | data[o + 2]
    const firstPacket = !seenPids.has(pid)
    seenPids.add(pid)
    if (b3 >> 6) bad(why.encrypted)
    const control = (b3 >> 4) & 3
    if (!control) bad()
    let p = o + 4
    if (control & 2) {
      const length = data[o + 4]
      if (control === 2 ? length !== 183 : length > 182) bad()
      if (length && data[o + 5] & 0x80 && !(options.initialDiscontinuity && firstPacket))
        bad(why.timeline)
      p = o + 5 + length
    }
    if (pid === 0x1fff) continue
    if (pid === 1) bad(why.encrypted) // conditional access table
    if (!(control & 1)) continue
    const counter = b3 & 0xf,
      previous = continuity.get(pid)
    if (previous != null && counter !== ((previous + 1) & 0xf)) bad(why.timeline)
    continuity.set(pid, counter)
    const payload = data.subarray(p, o + 188)
    if (pid === 0) psi(0, payload, start)
    else if (pid === pmtPid) psi(pid, payload, start)
    else if (pmt && (pid === videoPid || pid === audioPid)) {
      if (start) {
        finish(pid)
        pes.set(pid, { chunks: [], size: 0 })
      }
      const state = pes.get(pid) ?? bad(why.keyframes)
      state.chunks.push(payload)
      state.size += payload.length
    } else if (pid <= 0x1f || (pmt && pid === pcrPid)) continue
    else bad(pmt ? why.media : why.keyframes)
  }
  finish(videoPid)
  finish(audioPid)
  if (!video.frames || !audio.frames || !video.sps || !video.pps) bad()
  if (sections.size) bad()
  // Presentation grid: unique, and nothing presents before the first
  // (keyframe) picture, so each segment is a closed group of pictures.
  const sorted = [...video.pts].sort((a, b) => a - b)
  if (sorted[0] !== video.first) bad(why.leading)
  let minDelta = Infinity,
    maxDelta = 0
  for (let i = 1; i < sorted.length; i++) {
    const delta = sorted[i] - sorted[i - 1]
    if (delta <= 0) bad(why.timing)
    minDelta = Math.min(minDelta, delta)
    maxDelta = Math.max(maxDelta, delta)
  }
  return {
    programme,
    pmtPid,
    pcrPid,
    tables: Buffer.concat([pat!, pmt!]).toString('hex'),
    packets,
    video: {
      pid: videoPid,
      first: video.first,
      firstDts: video.firstDts,
      last: sorted.at(-1)!,
      frames: video.frames,
      minDelta: video.frames > 1 ? minDelta : 0,
      maxDelta,
      dtsMinDelta: video.frames > 1 ? video.dtsMinDelta : 0,
      dtsMaxDelta: video.dtsMaxDelta,
      delay: video.first - video.firstDts,
      span: video.span,
      pts: sorted,
      sps: video.sps!.toString('hex'),
      pps: video.pps!.toString('hex'),
    },
    audio: {
      pid: audioPid,
      first: audio.first,
      frames: audio.frames,
      sampleRate: audio.rate,
      channels: audio.channels,
      language: audioLanguage,
      audioType,
      jitter: audio.jitter,
    },
  }
}

// ---------------------------------------------------------------------------
// Bounded local decode check: pipe only, no network protocol, no repair.

const validatorGates = new WeakMap<Store, { active: number; queue: (() => void)[] }>()
async function validatorSlot(store: Store, limit: number, signal: AbortSignal) {
  let gate = validatorGates.get(store)
  if (!gate) validatorGates.set(store, (gate = { active: 0, queue: [] }))
  while (gate.active >= Math.max(1, limit)) {
    if (signal.aborted) throw signal.reason
    await new Promise<void>((resolve) => {
      const wake = () => {
        signal.removeEventListener('abort', wake)
        const at = gate!.queue.indexOf(wake)
        if (at >= 0) gate!.queue.splice(at, 1)
        resolve()
      }
      gate!.queue.push(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }
  if (signal.aborted) throw signal.reason
  gate.active++
  let released = false
  return () => {
    if (released) return
    released = true
    gate!.active--
    gate!.queue[0]?.()
  }
}
/** Active validator processes for a Store (test/diagnostic seam; no creation). */
export function providerValidatorsActive(store: Store) {
  return validatorGates.get(store)?.active ?? 0
}
/**
 * Decode one complete segment from memory with FFprobe: stream facts, codec
 * extradata, decoded frame/packet counts and each decoded frame's stream and
 * presentation timestamp (bounded by the inspector's frame limits).
 */
export function probeSegment(data: Buffer, signal: AbortSignal): Promise<Row> {
  return probe(
    [
      '-v',
      'error',
      '-max_alloc',
      '67108864',
      '-protocol_whitelist',
      'pipe',
      '-f',
      'mpegts',
      '-err_detect',
      'crccheck+bitstream+buffer',
      '-probesize',
      String(Math.max(32, data.length)),
      '-analyzeduration',
      String(L.maxSegmentSeconds * 2 * 1_000_000),
      '-count_frames',
      '-count_packets',
      '-show_streams',
      '-show_programs',
      '-show_data',
      '-show_frames',
      '-show_entries',
      'frame=stream_index,pts',
      '-of',
      'json',
      '-i',
      'pipe:0',
    ],
    data,
    signal,
  )
}
/**
 * Demux one fragmented-MP4 segment (with its initialization section) from
 * memory with FFmpeg's own ISO BMFF reader, under the same bounds: no
 * protocol but the pipe, no external data references.
 */
export function probeFragment(data: Buffer, signal: AbortSignal): Promise<Row> {
  return probe(fmp4ProbeArgs(data.length), data, signal)
}
/** One bounded FFprobe run over an in-memory input; any complaint refuses. */
function probe(args: string[], data: Buffer, signal: AbortSignal): Promise<Row> {
  return new Promise((resolveResult, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const p = spawn('ffprobe', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let output = '',
      errors = '',
      failure: Error | null = null
    const kill = (error: Error) => {
      failure ??= error
      p.kill('SIGKILL')
    }
    const abort = () =>
      kill(signal.reason instanceof Error ? signal.reason : new HttpError(499, 'Cancelled.'))
    const timer = setTimeout(() => kill(new ArchiveRefusal(why.decode)), L.validatorMs)
    signal.addEventListener('abort', abort, { once: true })
    p.stdout.setEncoding('utf8')
    p.stdout.on('data', (chunk: string) => {
      output += chunk
      if (output.length > L.validatorOutput) kill(new ArchiveRefusal(why.media))
    })
    p.stderr.setEncoding('utf8')
    p.stderr.on('data', (chunk: string) => {
      errors += chunk
      if (errors.length > L.validatorErrors) kill(new ArchiveRefusal(why.decode))
    })
    p.stdin.on('error', () => {})
    p.stdin.end(data)
    p.on('error', () => (failure ??= new ArchiveRefusal(why.decode)))
    p.on('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (failure) return reject(failure)
      // Any decoder or demuxer complaint is a refusal, never a repair.
      if (code !== 0 || errors.trim()) return reject(new ArchiveRefusal(why.decode))
      try {
        resolveResult(JSON.parse(output))
      } catch {
        reject(new ArchiveRefusal(why.decode))
      }
    })
  })
}
const rational = (value: unknown) => {
  const m = /^(\d{1,9})\/(\d{1,9})$/.exec(String(value ?? ''))
  return m && Number(m[1]) > 0 && Number(m[2]) > 0 ? { num: Number(m[1]), den: Number(m[2]) } : null
}
type Probed = { plan: CopyPlan; step: number; config: string; delay: number }
/** Combine FFprobe's decode facts with the TS inspection. Pure. */
export function checkProbe(facts: TsFacts, probe: Row): Probed {
  const programs = (probe.programs ?? []) as Row[]
  const streams = (probe.streams ?? []) as Row[]
  if (programs.length !== 1 || Number(programs[0].program_num) !== facts.programme) bad()
  if (streams.length !== 2) bad()
  const videoStream = streams.find((s) => s.codec_type === 'video'),
    audioStream = streams.find((s) => s.codec_type === 'audio')
  if (!videoStream || !audioStream) bad()
  if (Number(videoStream!.id) !== facts.video.pid || Number(audioStream!.id) !== facts.audio.pid)
    bad(why.media)
  // Decoder reorder depth: zero, or a small bounded depth for reordered video.
  const depth = Number(videoStream!.has_b_frames)
  if (!Number.isSafeInteger(depth) || depth < 0 || depth > L.maxDecoderReorder) bad(why.reordered)
  if (facts.video.delay && !depth) bad(why.timing)
  let plan: CopyPlan
  try {
    plan = copyPlan(streams, language)
  } catch (error) {
    // Copy-mode advice does not apply here; report the provider shape only.
    if (error instanceof HttpError) return bad(why.format)
    throw error
  }
  if (plan.audios.length !== 1) bad(why.format)
  const audio = plan.audios[0]
  if (
    Number(audioStream!.sample_rate) !== facts.audio.sampleRate ||
    audio.language !== facts.audio.language
  )
    bad(why.media)
  // Decoded counts equal the parsed access units: nothing was dropped or invented.
  if (
    Number(videoStream!.nb_read_frames) !== facts.video.frames ||
    Number(videoStream!.nb_read_packets) !== facts.video.frames ||
    Number(audioStream!.nb_read_frames) !== facts.audio.frames
  )
    bad(why.decode)
  const rate = rational(videoStream!.r_frame_rate) ?? bad(why.format)
  const step = (90000 * rate.den) / rate.num
  // Film/NTSC frame periods need not be integral 90 kHz ticks. PTS and DTS
  // are rounded independently, so the same delay can alternate by one tick.
  // Bind the clock contract to its whole-frame delay, rejecting any delay
  // outside the existing timestamp slack instead of accepting arbitrary drift.
  const delayFrames = Math.round(facts.video.delay / step)
  const delay = delayFrames * step
  if (Math.abs(facts.video.delay - delay) > L.tickSlack) bad(why.timing)
  const off = (min: number, max: number) => min < step - L.tickSlack || max > step + L.tickSlack
  // Constant-rate decode order and a complete, gap-free presentation grid.
  if (
    facts.video.frames > 1 &&
    (off(facts.video.minDelta, facts.video.maxDelta) ||
      off(facts.video.dtsMinDelta, facts.video.dtsMaxDelta))
  )
    bad(facts.video.delay ? why.timing : why.timeline)
  // Bounded reordering, checked before any allocation that depends on it.
  if (
    facts.video.delay >
      Math.min(L.maxReorderDelayFrames * step, L.maxReorderDelaySeconds * 90000) + L.tickSlack ||
    facts.video.span > L.maxReorderSpanFrames * step + L.tickSlack
  )
    bad(why.reordered)
  if (facts.video.delay && facts.pcrPid === facts.audio.pid) bad(why.reorderedClock)
  if (facts.audio.jitter > L.tickSlack) bad(why.timeline)
  // Every decoded picture, in output order, is exactly one parsed picture.
  const decoded = ((probe.frames ?? []) as Row[])
    .filter((frame) => Number(frame.stream_index) === Number(videoStream!.index))
    .map((frame) => Number(frame.pts))
  if (
    decoded.length !== facts.video.frames ||
    decoded.some((pts, i) => !Number.isSafeInteger(pts) || tsDelta(pts, facts.video.pts[i]) !== 0)
  )
    bad(why.decode)
  return {
    plan,
    step,
    delay,
    config: JSON.stringify([
      facts.programme,
      facts.pmtPid,
      facts.pcrPid,
      facts.tables,
      facts.video.sps,
      facts.video.pps,
      plan,
      rate,
      facts.audio.sampleRate,
      facts.audio.channels,
      facts.audio.audioType,
      // The presentation delay is fixed per channel: one clock contract per archive.
      delayFrames,
    ]),
  }
}

/**
 * Source-relative clock across admitted segments. Local zero is the first
 * admitted video timestamp; every later segment must continue exactly
 * (frame-count predicted, nonaccumulating) for video and audio.
 */
export class ProviderTimeline {
  zero: { video: number; audio: number } | null = null
  config: string | null = null
  step = 0
  audioStep = 0
  videoFrames = 0
  audioFrames = 0
  advertised = 0
  /**
   * `lead` bounds how far, in 90 kHz ticks, the segment's audio may lead its
   * first picture (and end before its last) beyond one AAC frame. For MPEG-TS
   * it is the stream's own first-picture decode delay. Normalized fMP4 passes
   * its measured reorder distance instead, and `granularity`: the ticks of
   * one unit of its track and movie clocks, by which a packager's own
   * rounding may move a track edge (docs/provider-fmp4-timeshift.md).
   */
  admit(
    facts: TsFacts,
    probed: Probed,
    extinf: number,
    bytes: number,
    lead = probed.delay,
    granularity = 0,
  ) {
    const fresh = this.config == null
    if (!fresh && probed.config !== this.config) bad(why.config)
    const step = probed.step,
      audioStep = (1024 * 90000) / facts.audio.sampleRate,
      frame = step / 90000,
      tolerance = Math.max(0.05, frame)
    const seconds = (facts.video.frames * step) / 90000
    if (seconds < L.minSegmentSeconds - 1e-9 || seconds > L.maxSegmentSeconds + 1e-9)
      bad(why.duration)
    if (Math.abs(extinf - seconds) > tolerance) bad(why.untruthful)
    if ((bytes * 8) / seconds > L.muxBitsPerSecond || bytes > L.segmentBytes) bad(why.rate)
    const slack = L.tickSlack
    const offset = tsDelta(facts.audio.first, facts.video.first),
      end = offset + facts.audio.frames * audioStep - facts.video.frames * step
    // Untouched bytes: AAC access units need not land on video frame edges,
    // but stay within one AAC frame of them at both ends. With reordered
    // video a segmenter interleaves audio by decode time, so the audio may
    // also lead by the (bounded, constant) presentation delay; served
    // snapshots realign those frames (docs/provider-bframes.md).
    const allowance = lead + audioStep + slack + granularity,
      trailing = audioStep + slack + granularity
    if (offset < -allowance || offset > trailing || end < -allowance || end > trailing)
      bad(why.timeline)
    if (!fresh) {
      // Modular prediction: an exact continuation across the 33-bit wrap is
      // named explicitly instead of being reported as an arbitrary gap.
      const video = this.zero!.video + this.videoFrames * this.step,
        audio = this.zero!.audio + this.audioFrames * this.audioStep
      const drift = Math.max(
        Math.abs(tsDelta(facts.video.first, video)),
        Math.abs(tsDelta(facts.audio.first, audio)),
      )
      if (drift <= slack && (video >= PTS_MODULUS || audio >= PTS_MODULUS)) bad(why.wrap)
      if (
        Math.abs(facts.video.first - video) > slack ||
        Math.abs(facts.audio.first - audio) > slack
      )
        bad(why.timeline)
      const total = this.advertised + extinf,
        decoded = ((this.videoFrames + facts.video.frames) * step) / 90000
      if (Math.abs(total - decoded) > tolerance) bad(why.untruthful)
    }
    const start = (this.videoFrames * step) / 90000
    if (fresh) {
      this.zero = { video: facts.video.first, audio: facts.audio.first }
      this.config = probed.config
      this.step = step
      this.audioStep = audioStep
    }
    this.videoFrames += facts.video.frames
    this.audioFrames += facts.audio.frames
    this.advertised += extinf
    return { start, duration: seconds }
  }
}

/**
 * Concatenate explicitly labelled provider clock epochs on one local clock.
 * Timestamp gaps/resets never create an epoch themselves. Track/codec facts
 * remain identical across epochs; every segment still decodes independently.
 */
export class ProviderEpochTimeline {
  private sourceEpoch: number | null = null
  private timeline: ProviderTimeline | null = null
  private config: string | null = null
  private offset = 0
  private end = 0
  private localEpoch = -1
  isNew(epoch: number) {
    return this.sourceEpoch !== epoch
  }
  admit(
    facts: TsFacts,
    probed: Probed,
    extinf: number,
    bytes: number,
    epoch: number,
    lead = probed.delay,
    granularity = 0,
  ) {
    if (
      !Number.isSafeInteger(epoch) ||
      epoch < 0 ||
      (this.sourceEpoch != null && epoch < this.sourceEpoch)
    )
      bad(why.timeline)
    if (this.config != null && probed.config !== this.config) bad(why.config)
    const changed = this.isNew(epoch),
      timeline = changed ? new ProviderTimeline() : this.timeline!,
      clock = timeline.admit(facts, probed, extinf, bytes, lead, granularity)
    if (changed) {
      this.offset = this.end
      this.localEpoch++
      this.sourceEpoch = epoch
      this.timeline = timeline
      this.config = probed.config
    }
    const start = this.offset + clock.start
    this.end = start + clock.duration
    return { start, duration: clock.duration, epoch: this.localEpoch }
  }
}

/** A fragmented-MP4 segment after strict parsing and MPEG-TS packetization. */
type Normalized = { init: Fmp4Init; fragment: Fmp4Fragment; data: Buffer; summary: Fmp4Summary }
/**
 * The inspected MPEG-TS must be exactly what was packaged: every parsed
 * picture and AAC frame once, at its normalized timestamps, with the map's
 * parameter sets and the decoded format the initialization section declared.
 */
function checkNormalized({ init, fragment, summary }: Normalized, facts: TsFacts, probed: Probed) {
  const pts = [...summary.videoPts].sort((a, b) => a - b)
  if (
    facts.video.frames !== fragment.video.length ||
    facts.audio.frames !== fragment.audio.length ||
    facts.video.pts.some((p, i) => tsDelta(p, pts[i]) !== 0) ||
    tsDelta(facts.video.firstDts, summary.videoDts[0]) !== 0 ||
    tsDelta(facts.audio.first, summary.audioPts[0]) !== 0
  )
    bad(why.decode)
  if (
    facts.video.sps !== init.video.sps.toString('hex') ||
    facts.video.pps !== init.video.pps.toString('hex')
  )
    bad(why.config)
  if (
    probed.plan.width !== init.video.width ||
    probed.plan.height !== init.video.height ||
    probed.plan.videoCodec.toLowerCase() !== init.video.codec ||
    facts.audio.sampleRate !== init.audio.sampleRate ||
    facts.audio.channels !== init.audio.channelConfig
  )
    bad(why.untruthful)
}

// ---------------------------------------------------------------------------
// Slot-owned sampler and archive owner.

// Sampling must not run in the creator's request or job async context.
const detached = AsyncLocalStorage.snapshot()
const archiveName = (n: number) => `seg0-${String(n).padStart(9, '0')}.ts`
const archivePattern = /^seg0-(\d{9})\.ts$/
const round = (n: number) => Math.round(n * 1000) / 1000
const accountedVary = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'authorization',
  'range',
  'user-agent',
])

export type ProviderArchiveState =
  'starting' | 'recording' | 'interrupted' | 'refused' | 'capacity' | 'stopped'
type Entry = {
  seq: number
  /** Dense local epoch; provider sequence numbers never leave the server. */
  epoch: number
  name: string
  start: number
  duration: number
  size: number
  blocks: number
  hash: string
  readers: number
  pruned: boolean
}
type Reader = { destroy: (error: unknown) => void; closed: Promise<void> }
/** A validated reordered provider segment held for one-segment lookahead. */
type Held = {
  local: number
  epoch: number
  start: number
  duration: number
  raw: Buffer
  facts: TsFacts
  probed: Probed
  /** Audio-lead allowance in ticks (see ProviderTimeline.admit). */
  lead: number
  initial: boolean
  pes: AudioPes[]
  /** Its first own audio frame (earlier frames were served with the previous segment). */
  lo: number
  /** Frames of the previous provider segment that present within this one. */
  head: { pes: AudioPes[]; lo: number; hi: number } | null
}
export type ProviderArchiveOptions = {
  store: Store
  cache: LiveCache
  /** Window fixed for this archive's reservation. */
  retainSeconds: number
  /** Current configured window; lowered values prune, 0 stops the archive. */
  window: () => number
  /** Global bound on concurrent validators (never above the tuner limit). */
  validators: () => number
  /** The viewer's already-read, authorized root manifest. */
  root: { address: string; url: string; text: string }
  /**
   * Authorized provider read with the sampler's own checks at every hop
   * (pooled with overlapping identical reads, or direct).
   */
  read: (
    url: string,
    kind: 'root' | 'resource',
    signal: AbortSignal,
  ) => Promise<{ response: Response; url: string }>
  /** Dedicated authorized direct fetch: keys must never enter the shared read pool. */
  readKey?: (url: string, signal: AbortSignal) => Promise<{ response: Response; url: string }>
  /** Source binding plus at least one eligible explicit viewer. Throws ArchiveIdle when none. */
  check: () => void
}

type ProviderRenditionOptions = ProviderArchiveOptions & {
  member?: {
    master: ProviderMaster
    topology: string
    index: number
    cohort: ProviderCohort
    audioOnly?: boolean
  }
}

export class ProviderRendition implements TimeshiftOwner {
  readonly kind = 'provider' as const
  /** Unique generation identity: views from another archive never match. */
  readonly generation: object = Object.freeze({})
  readonly retainSeconds: number
  readonly reservation: number
  state: ProviderArchiveState = 'starting'
  /** Safe explanation for refused/interrupted states. */
  message: string | null = null
  private options: ProviderRenditionOptions
  private top: { master: ProviderMaster } | { master: null }
  private allocation: { dir: string; key: string } | null = null
  private entries: Entry[] = []
  private byName = new Map<string, Entry>()
  private nextLocal = 0
  /** Reordered video: the validated provider segment awaiting its successor. */
  private held: Held | null = null
  /** Reordered video: presentation delay of every picture's first decode, in 90 kHz ticks. */
  private delay = 0
  /** The segmenter's bounded interleave distance survives a later P-only GOP. */
  private fmp4Lead = 0
  /** Running continuity counter of the served audio PID. */
  private audioCounter = 0
  private timeline = new ProviderEpochTimeline()
  /** Segment format, fixed by the first ingested segment. */
  private format: 'ts' | 'fmp4' | null = null
  /** Fragmented-MP4 normalization state (admitted map configuration, clock, counters). */
  private fmp4: ProviderFmp4
  private audioOutput = new ProviderAudioTs()
  private controller = new AbortController()
  private loop: Promise<void> = Promise.resolve()
  private shutdown: Promise<void> | null = null
  private failure: unknown = null
  private readers = new Set<Reader>()
  private committedBlocks = 0
  private deferredBlocks = 0
  private scratch = 0
  private measuredAt = 0
  /** Last measured allocated bytes of this archive's directory (no filesystem access). */
  bytes = 0
  private timers = new Set<ReturnType<typeof setTimeout>>()
  constructor(options: ProviderRenditionOptions) {
    this.options = options
    this.fmp4 = new ProviderFmp4({ presentationOrigin: !!options.member })
    this.retainSeconds = options.retainSeconds
    this.reservation = providerReservation(options.retainSeconds)
    let master: ProviderMaster | null = null,
      media: ProviderMedia | null = null
    try {
      if (options.member) master = options.member.master
      else if (isMasterPlaylist(options.root.text))
        master = parseProviderMaster(options.root.text, options.root.url)
      else media = parseProviderMedia(options.root.text, options.root.url)
    } catch (error) {
      this.top = { master: null }
      this.refuseNow(error)
      return
    }
    this.top = { master }
    try {
      // Whole window reserved up front from the 8 Mbit/s ceiling; never evicts.
      this.allocation = options.cache.allocate(this.reservation)
    } catch (error) {
      if (error instanceof HttpError && error.status === 503) {
        this.state = 'capacity'
        return
      }
      this.refuseNow(new ArchiveRefusal(why.storage))
      return
    }
    this.loop = new Promise<void>((resolve) =>
      detached(() => {
        void this.run(master, media).finally(resolve)
      }),
    )
  }
  private refuseNow(error: unknown) {
    this.state = 'refused'
    this.message = error instanceof ArchiveRefusal ? error.message : refusalText(why.malformed)
  }
  get active() {
    return this.state === 'starting' || this.state === 'recording'
  }
  /** Gate contribution: null when snapshots are available. */
  block(): TimeshiftBlock | null {
    switch (this.state) {
      case 'refused':
        return { reason: 'provider', message: this.message ?? undefined }
      case 'capacity':
        return { reason: 'capacity' }
      case 'stopped':
        return { reason: 'restart' }
      case 'interrupted':
        return { reason: 'interrupted', message: this.message ?? undefined }
      default:
        return this.bounds() ? null : { reason: 'starting' }
    }
  }
  facts(): TimeshiftFacts {
    const bounds = this.bounds()
    return {
      state:
        this.state === 'capacity'
          ? 'capacity'
          : this.state === 'interrupted'
            ? 'interrupted'
            : this.active
              ? 'recording'
              : 'off',
      reservedSeconds: this.allocation ? this.retainSeconds : 0,
      retainedSeconds: bounds ? Math.round(bounds.live - bounds.oldest) : 0,
      retainedBytes: this.active ? this.committedBlocks : 0,
    }
  }
  /** Called once per second by the live manager, and when a lease leaves. */
  watch() {
    if (!this.active) return
    try {
      if (this.options.window() <= 0) throw new ArchiveIdle()
      this.options.check()
    } catch (error) {
      this.end(error)
    }
  }
  private end(error: unknown) {
    if (!this.active) return
    if (error instanceof ProviderAlignmentError) error = new ArchiveRefusal(PROVIDER_ALIGNMENT)
    if (error instanceof ArchiveIdle) this.state = 'stopped'
    else if (
      error instanceof ArchiveRefusal &&
      this.state === 'starting' &&
      !runtimeFailure(error.detail)
    ) {
      // Discovered before the buffer was offered: the stream's shape is unsupported.
      this.state = 'refused'
      this.message = error.message
    } else {
      this.state = 'interrupted'
      this.message = interruptionText(
        error instanceof ArchiveRefusal
          ? error.detail
          : error instanceof HttpError && error.status === 409
            ? 'the channel source changed'
            : why.read,
      )
    }
    this.options.member?.cohort.cancel()
    void this.close().catch(() => {})
  }
  private assertActive() {
    if (!this.active || this.controller.signal.aborted)
      throw new HttpError(499, 'The pause buffer stopped.')
  }
  private check() {
    this.assertActive()
    this.options.check()
    this.options.member?.cohort.check()
  }
  private wait(ms: number) {
    return new Promise<void>((resolve, reject) => {
      const signal = this.controller.signal
      if (signal.aborted) return reject(new HttpError(499, 'The pause buffer stopped.'))
      const done = () => {
        clearTimeout(timer)
        this.timers.delete(timer)
        signal.removeEventListener('abort', done)
        if (signal.aborted) reject(new HttpError(499, 'The pause buffer stopped.'))
        else resolve()
      }
      const timer = setTimeout(done, ms)
      this.timers.add(timer)
      signal.addEventListener('abort', done, { once: true })
    })
  }
  /** One authorized read with a whole-read deadline; returns the open response. */
  private async open(url: string, kind: 'root' | 'resource' | 'key', parent?: AbortSignal) {
    this.check()
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(new ArchiveRefusal(why.read)), L.readMs)
    this.timers.add(timer)
    const signal = AbortSignal.any([
      this.controller.signal,
      deadline.signal,
      ...(parent ? [parent] : []),
      ...(this.options.member ? [this.options.member.cohort.signal] : []),
    ])
    const release = () => {
      clearTimeout(timer)
      this.timers.delete(timer)
    }
    try {
      signal.throwIfAborted()
      const result =
        kind === 'key'
          ? await (this.options.readKey?.(url, signal) ?? refuse(why.encrypted))
          : await this.options.read(url, kind, signal)
      try {
        this.check()
      } catch (error) {
        await result.response.body?.cancel().catch(() => {})
        throw error
      }
      return { ...result, signal, release }
    } catch (error) {
      release()
      if (deadline.signal.aborted) throw new ArchiveRefusal(why.read)
      throw error
    }
  }
  /** Read a bounded body with this sampler's checks before and after every pull. */
  private async body(
    response: Response,
    limit: number,
    signal: AbortSignal,
    sink?: (chunk: Uint8Array) => Promise<void>,
    tooLarge: string = limit === L.segmentBytes ? why.rate : why.malformed,
  ) {
    const reader = response.body?.getReader()
    if (!reader) return Buffer.alloc(0)
    const chunks: Uint8Array[] = []
    let size = 0
    const cancel = () => void reader.cancel().catch(() => {})
    signal.addEventListener('abort', cancel, { once: true })
    try {
      while (true) {
        this.check()
        const part = await reader.read()
        this.check()
        if (signal.aborted) throw new ArchiveRefusal(why.read)
        if (part.done) break
        size += part.value.length
        if (size > limit) throw new ArchiveRefusal(tooLarge)
        await sink?.(part.value)
        chunks.push(part.value)
      }
    } catch (error) {
      cancel()
      throw signal.aborted && !this.controller.signal.aborted ? new ArchiveRefusal(why.read) : error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    return Buffer.concat(chunks, size)
  }
  private async text(url: string, kind: 'root' | 'resource') {
    const { response, url: final, signal, release } = await this.open(url, kind)
    try {
      const encoding = (response.headers.get('Content-Encoding') ?? '').trim().toLowerCase()
      const length = response.headers.get('Content-Length')
      if (
        response.status !== 200 ||
        (encoding && encoding !== 'identity') ||
        (length != null && (!/^\d{1,15}$/.test(length.trim()) || Number(length) > L.manifestBytes))
      ) {
        await response.body?.cancel().catch(() => {})
        throw new ArchiveRefusal(response.status === 200 ? why.malformed : why.read)
      }
      const data = await this.body(response, L.manifestBytes, signal)
      if (length != null && data.length !== Number(length)) throw new ArchiveRefusal(why.read)
      return { text: data.toString('utf8'), url: final }
    } finally {
      release()
    }
  }
  /** Exactly one transient identity key; private/no-store is expected for keys. */
  private async key(address: string, parent: AbortSignal) {
    const { response, signal, release } = await this.open(address, 'key', parent)
    const key = Buffer.alloc(16)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
      size = 0
    const cancel = () => void reader?.cancel().catch(() => {})
    try {
      const encoding = (response.headers.get('Content-Encoding') ?? '').trim().toLowerCase()
      const length = response.headers.get('Content-Length')
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {})
        throw new ArchiveRefusal(why.read)
      }
      if (
        response.headers.has('Set-Cookie') ||
        (encoding && encoding !== 'identity') ||
        (length != null && !/^0*16$/.test(length.trim()))
      ) {
        await response.body?.cancel().catch(() => {})
        throw new ProviderAesError('key')
      }
      reader = response.body?.getReader()
      if (!reader) throw new ProviderAesError('key')
      signal.addEventListener('abort', cancel, { once: true })
      while (true) {
        this.check()
        signal.throwIfAborted()
        const part = await reader.read()
        this.check()
        signal.throwIfAborted()
        if (part.done) break
        if (size + part.value.length > key.length) throw new ProviderAesError('key')
        key.set(part.value, size)
        size += part.value.length
      }
      if (size !== key.length) throw new ProviderAesError('key')
      return key
    } catch (error) {
      key.fill(0)
      cancel()
      throw error instanceof ProviderAesError ? new ArchiveRefusal(error.message) : error
    } finally {
      signal.removeEventListener('abort', cancel)
      release()
    }
  }
  /** Ciphertext and its key are discarded before the plaintext enters validation. */
  private async decrypted(
    segment: ProviderSegment,
    response: Response,
    signal: AbortSignal,
    length: string | null,
  ) {
    const ciphertext = await this.body(response, L.segmentBytes, signal)
    if (length != null && ciphertext.length !== Number(length)) throw new ArchiveRefusal(why.read)
    return this.decrypt(ciphertext, segment.encryption!, signal, segment.seq)
  }
  /** Both resource types share strict padding, transient keys and authority checks. */
  private async decrypt(
    ciphertext: Buffer,
    declaration: ProviderAesKey,
    signal: AbortSignal,
    sequence?: number,
  ) {
    // Reject impossible ciphertext before requesting any key.
    if (!ciphertext.length || ciphertext.length % 16)
      throw new ArchiveRefusal(new ProviderAesError('cipher').message)
    const key = await this.key(declaration.uri, signal)
    try {
      this.check()
      signal.throwIfAborted()
      return decryptProviderAes128(
        ciphertext,
        key,
        declaration.iv ? Buffer.from(declaration.iv, 'hex') : providerSequenceIv(sequence!),
      )
    } catch (error) {
      throw error instanceof ProviderAesError ? new ArchiveRefusal(error.message) : error
    } finally {
      key.fill(0)
    }
  }
  /**
   * Archived media responses (segments and fMP4 maps): never private/no-store,
   * cookie-bearing, varied or encoded, bounded by Content-Length. Returns the
   * declared length.
   */
  private async mediaHeaders(response: Response, limit: number, mapped: boolean) {
    const h = response.headers
    const type = (h.get('Content-Type') ?? '').split(';')[0].trim()
    const encoding = (h.get('Content-Encoding') ?? '').trim().toLowerCase()
    const length = h.get('Content-Length')
    const vary = (h.get('Vary') ?? '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean)
    // Media types are never format evidence; fMP4 servers also use the
    // ISO BMFF registrations. Bytes are classified by strict parsing only.
    const media = mapped
      ? /^(?:video\/|audio\/mp4$|application\/(?:octet-stream|mp4)$|binary\/octet-stream$)/i
      : /^(?:video\/|application\/octet-stream$|binary\/octet-stream$)/i
    // Same eligibility principles as pooled sharing: never archive responses
    // marked private/no-store, cookie-bearing, varied or encoded.
    if (
      response.status !== 200 ||
      h.has('Set-Cookie') ||
      /(?:^|[\s,])(?:no-store|private)(?:$|[\s,=])/i.test(h.get('Cache-Control') ?? '') ||
      vary.some((v) => !accountedVary.has(v)) ||
      (encoding && encoding !== 'identity') ||
      (type && !media.test(type)) ||
      (length != null && (!/^\d{1,15}$/.test(length.trim()) || Number(length) > limit))
    ) {
      await response.body?.cancel().catch(() => {})
      throw new ArchiveRefusal(
        response.status !== 200
          ? why.read
          : length != null && Number(length) > limit
            ? limit === L.segmentBytes
              ? why.rate
              : why.fmp4Init
            : type && !media.test(type)
              ? why.media
              : why.private,
      )
    }
    return length
  }
  /** Fetch, validate and commit one provider segment under its dense local name. */
  private async ingest(segment: ProviderSegment) {
    const mapped = !!segment.map
    // A running archive never switches between MPEG-TS and fragmented MP4.
    if ((this.format ??= mapped ? 'fmp4' : 'ts') !== (mapped ? 'fmp4' : 'ts'))
      throw new ArchiveRefusal(why.config)
    const local = this.nextLocal,
      name = archiveName(local),
      dir = this.allocation!.dir,
      partial = join(dir, `${name}.tmp`)
    const { response, signal, release } = await this.open(segment.uri, 'resource')
    let file: FileHandle | null = null,
      written = 0
    try {
      const length = await this.mediaHeaders(response, L.segmentBytes, mapped)
      this.cacheSafe()
      file = await open(
        partial,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      )
      let hash = createHash('sha256')
      const write = async (chunk: Uint8Array) => {
        this.check()
        signal.throwIfAborted()
        // Bound every write by what is left of this archive's reservation.
        if (this.used() + Math.ceil((written + chunk.length) / 4096) * 4096 > this.reservation)
          throw new ArchiveRefusal(why.cache)
        hash.update(chunk)
        await file!.write(chunk)
        written += chunk.length
        this.scratch = Math.ceil(written / 4096) * 4096
      }
      const initial = this.timeline.isNew(segment.epoch)
      let data = segment.encryption
        ? await this.decrypted(segment, response, signal, length)
        : await this.body(response, L.segmentBytes, signal, mapped ? undefined : write)
      let normalized: Normalized | null = null
      if (mapped) {
        // Provider fMP4 bytes stay in memory; only the normalized MPEG-TS is stored.
        if (!segment.encryption && length != null && data.length !== Number(length))
          throw new ArchiveRefusal(why.read)
        normalized = await this.normalize(segment, data, initial)
        data = normalized.data
        await write(data)
      } else if (segment.encryption) await write(data)
      else if (length != null && data.length !== Number(length)) throw new ArchiveRefusal(why.read)
      let info = await file.stat()
      await file.close()
      file = null
      this.check()
      const facts = inspectTs(data, { initialDiscontinuity: initial })
      const probed = await this.decoded(facts, data)
      if (!local && this.top.master) checkDeclared(this.top.master, probed.plan)
      let lead = probed.delay,
        granularity = 0
      if (normalized) {
        granularity = fmp4RoundingSlack(normalized.init)
        checkNormalized(normalized, facts, probed)
        // ISO BMFF decode times do not identify the segmenter's interleaving
        // delay. Keep the largest admitted reorder distance for this archive:
        // a later P-only GOP still has the same segmenter interleave delay.
        // Every candidate remains within the existing reorder-delay bounds.
        this.fmp4Lead = Math.max(
          this.fmp4Lead,
          probed.delay,
          Math.min(
            facts.video.span,
            L.maxReorderDelayFrames * probed.step,
            L.maxReorderDelaySeconds * 90000,
          ),
        )
        lead = this.fmp4Lead + granularity
      }
      const clock = this.timeline.admit(
        facts,
        probed,
        segment.duration,
        data.length,
        segment.epoch,
        lead - granularity,
        granularity,
      )
      const member = this.options.member
      if (member) {
        const sourceTick = (track: Fmp4Init['video'] | Fmp4Init['audio'], pts: bigint) => {
          const init = normalized!.init,
            ts = BigInt(track.timescale),
            movie = BigInt(init.movieTimescale)
          const n = 90000n * ((pts - track.mediaTime) * movie + track.empty * ts),
            d = ts * movie
          return n < 0n ? -((-n + d / 2n) / d) : (n + d / 2n) / d
        }
        const videoPts = normalized?.fragment.video.map((v) => v.dt + BigInt(v.cto))
        await member.cohort.admit(member.index, {
          seq: segment.seq,
          epoch: segment.epoch,
          format: mapped ? 'fmp4' : 'ts',
          video: normalized
            ? sourceTick(
                normalized.init.video,
                videoPts!.reduce((a, b) => (a < b ? a : b)),
              )
            : BigInt(facts.video.first),
          audio: normalized
            ? sourceTick(normalized.init.audio, normalized.fragment.audio[0].dt)
            : BigInt(facts.audio.first),
          outputVideo: BigInt(facts.video.first),
          outputDts: BigInt(facts.video.firstDts),
          outputAudio: BigInt(facts.audio.first),
          frames: facts.video.frames,
          audioFrames: facts.audio.frames,
          step: probed.step,
          delay: probed.delay,
          rate: facts.audio.sampleRate,
          channels: facts.audio.channels,
          language: facts.audio.language,
          audioType: facts.audio.audioType,
          start: clock.start,
          duration: clock.duration,
        })
        this.check()
      }
      if (probed.delay) {
        // Reordered video: this segment's leading audio belongs to the
        // previous served segment, so it is held (in memory, bounded by the
        // 8 MiB segment limit) until the next segment arrives.
        this.delay = probed.delay
        await unlink(partial)
        this.scratch = 0
        this.nextLocal++
        await this.realign({
          local,
          epoch: clock.epoch,
          start: clock.start,
          duration: clock.duration,
          raw: data,
          facts,
          probed,
          lead,
          initial,
          pes: audioPes(data, facts.audio.pid),
          lo: 0,
          head: null,
        })
        return
      }
      if (this.options.member?.audioOnly) {
        data = await this.externalAudio(facts, data)
        this.cacheSafe()
        if (this.used() + Math.ceil(data.length / 4096) * 4096 > this.reservation)
          throw new ArchiveRefusal(why.cache)
        file = await open(partial, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW)
        await file.writeFile(data)
        info = await file.stat()
        await file.close()
        file = null
        hash = createHash('sha256').update(data)
      }
      // Recheck immediately before the atomic publication.
      this.check()
      await rename(partial, join(dir, name))
      this.scratch = 0
      this.nextLocal++
      this.commit({
        seq: local,
        epoch: clock.epoch,
        name,
        start: clock.start,
        duration: clock.duration,
        size: data.length,
        blocks: info.blocks * 512,
        hash: hash.digest('hex'),
        readers: 0,
        pruned: false,
      })
    } catch (error) {
      await file?.close().catch(() => {})
      await unlink(partial).catch(() => {})
      this.scratch = 0
      throw error
    } finally {
      release()
    }
  }
  /**
   * Read the segment's initialization section afresh, after the segment body:
   * a provider that replaces its map before serving re-encoded media is always
   * seen, and no map bytes are trusted from an earlier read. The map must
   * parse to exactly the archive's admitted configuration.
   */
  private async mapBytes(map: ProviderMap) {
    const { response, signal, release } = await this.open(map.uri, 'resource')
    try {
      // An otherwise maximum-sized init can require a complete padding block.
      const limit = L.mapBytes + (map.encryption ? 16 : 0)
      const length = await this.mediaHeaders(response, limit, true)
      const data = await this.body(response, limit, signal, undefined, why.fmp4Init)
      if (length != null && data.length !== Number(length)) throw new ArchiveRefusal(why.read)
      const plaintext = map.encryption ? await this.decrypt(data, map.encryption, signal) : data
      if (plaintext.length > L.mapBytes) throw new ArchiveRefusal(why.fmp4Init)
      return plaintext
    } finally {
      release()
    }
  }
  /** Strictly parse, cross-check with FFmpeg's ISO BMFF reader, and repackage as MPEG-TS. */
  private async normalize(segment: ProviderSegment, raw: Buffer, epoch: boolean) {
    const map = await this.mapBytes(segment.map!)
    this.check()
    try {
      const init = this.fmp4.admit(map, (bytes) => {
        const parsed = parseProviderInit(bytes)
        // Decoder allocations are admitted from the SPS before any FFmpeg run.
        inspectProviderSps(parsed.video.sps)
        return parsed
      })
      const fragment = parseProviderFragment(raw, init)
      await this.demuxed(map, raw, init, fragment)
      this.check()
      return { init, fragment, ...this.fmp4.convert(raw, init, fragment, epoch, L.segmentBytes) }
    } catch (error) {
      throw error instanceof ProviderFmp4Error ? new ArchiveRefusal(fmp4Detail(error)) : error
    }
  }
  /** FFmpeg's own demux of the provider bytes must agree sample for sample. */
  private async demuxed(map: Buffer, raw: Buffer, init: Fmp4Init, fragment: Fmp4Fragment) {
    const free = await validatorSlot(
      this.options.store,
      this.options.validators(),
      this.controller.signal,
    )
    try {
      this.check()
      const probe = await probeFragment(Buffer.concat([map, raw]), this.controller.signal)
      checkFmp4Probe(raw, init, fragment, probe)
    } finally {
      free()
      this.check()
    }
  }
  /** Bounded FFprobe decode of one segment under the shared validator gate. */
  private async decoded(facts: TsFacts, data: Buffer) {
    const free = await validatorSlot(
      this.options.store,
      this.options.validators(),
      this.controller.signal,
    )
    try {
      this.check()
      return checkProbe(facts, await probeSegment(data, this.controller.signal))
    } finally {
      free()
      this.check()
    }
  }
  /** Validate the actual audio-only bytes before their atomic publication. */
  private async externalAudio(facts: TsFacts, data: Buffer) {
    const output = this.audioOutput.audio(data)
    const free = await validatorSlot(
      this.options.store,
      this.options.validators(),
      this.controller.signal,
    )
    try {
      this.check()
      const decoded = await probeSegment(output, this.controller.signal)
      const streams = (decoded.streams ?? []) as Row[],
        frames = (decoded.frames ?? []) as Row[]
      const a = streams[0],
        step = (1024 * 90000) / facts.audio.sampleRate
      if (
        streams.length !== 1 ||
        !a ||
        a.codec_type !== 'audio' ||
        a.codec_name !== 'aac' ||
        a.profile !== 'LC' ||
        Number(a.sample_rate) !== facts.audio.sampleRate ||
        Number(a.channels) !== facts.audio.channels ||
        Number(a.nb_read_frames) !== facts.audio.frames ||
        Number(a.nb_read_packets) !== facts.audio.frames ||
        frames.length !== facts.audio.frames ||
        frames.some(
          (f, i) =>
            !Number.isSafeInteger(Number(f.pts)) ||
            Math.abs(tsDelta(Number(f.pts), Math.round(facts.audio.first + i * step))) >
              L.tickSlack,
        )
      )
        bad(why.decode)
      return output
    } finally {
      free()
      this.check()
    }
  }
  private commit(entry: Entry) {
    this.entries.push(entry)
    this.byName.set(entry.name, entry)
    this.committedBlocks += entry.blocks
    this.prune()
    this.measure(true)
    if (this.state === 'starting' && this.bounds()) this.state = 'recording'
  }
  /**
   * Reordered video, one-segment lookahead: publish the previously held
   * segment with its audio realigned to its presentation interval, then hold
   * `next`. Within one epoch, AAC frames starting before `next`'s first
   * picture move from `next` to the held segment's end, and frames of the
   * held segment starting at or after it move to `next`'s start. Frames
   * before local zero, or before the first picture after an explicit
   * discontinuity, precede every served picture and are not served.
   */
  private async realign(next: Held) {
    const held = this.held
    const step = (1024 * 90000) / next.facts.audio.sampleRate
    const times = (h: Held) =>
      h.pes.flatMap((p) => p.frames.map((_, i) => frameTime(p, i, step, h.facts.video.first)))
    const nextTimes = times(next)
    // Frames presented before `next`'s first picture are never its own.
    next.lo = nextTimes.findIndex((t) => t >= next.facts.video.first)
    if (next.lo < 0) next.lo = nextTimes.length
    if (held) {
      const heldTimes = times(held)
      const continuous = held.epoch === next.epoch
      const cut = held.facts.video.first + tsDelta(next.facts.video.first, held.facts.video.first)
      let hi = continuous ? heldTimes.findIndex((t) => t >= cut) : -1
      if (hi < 0) hi = heldTimes.length
      if (continuous && hi < heldTimes.length)
        next.head = { pes: held.pes, lo: hi, hi: heldTimes.length }
      const tail =
        continuous && next.lo ? { raw: next.raw, pes: next.pes, lo: 0, hi: next.lo } : null
      const frames =
        (held.head ? held.head.hi - held.head.lo : 0) + (hi - held.lo) + (tail ? tail.hi : 0)
      const first = held.head
        ? times({ ...held, pes: held.head.pes })[held.head.lo]
        : hi > held.lo
          ? heldTimes[held.lo]
          : tail
            ? nextTimes[0]
            : null
      const built = servedSegment({
        raw: held.raw,
        pid: held.facts.audio.pid,
        pes: held.pes,
        lo: held.lo,
        hi,
        head: held.head,
        tail,
        step,
        counter: this.audioCounter,
      })
      if (built.data.length > L.segmentBytes) bad(why.rate)
      await this.publishServed(held, built.data, { frames, first, continuous, step })
      this.audioCounter = built.counter
    }
    this.held = next
  }
  /** Verify and atomically publish one realigned segment under its dense local name. */
  private async publishServed(
    held: Held,
    data: Buffer,
    expected: { frames: number; first: number | null; continuous: boolean; step: number },
  ) {
    const name = archiveName(held.local),
      dir = this.allocation!.dir,
      partial = join(dir, `${name}.tmp`)
    // Exactly the held segment's video, PSI and timing; only audio moved.
    const facts = inspectTs(data, { initialDiscontinuity: held.initial })
    const slack = L.tickSlack,
      v = held.facts.video
    const offset = tsDelta(facts.audio.first, v.first),
      end = offset + facts.audio.frames * expected.step - v.frames * held.probed.step
    if (
      JSON.stringify(facts.video) !== JSON.stringify(v) ||
      facts.tables !== held.facts.tables ||
      facts.pcrPid !== held.facts.pcrPid ||
      facts.audio.frames !== expected.frames ||
      expected.first == null ||
      Math.abs(tsDelta(facts.audio.first, Math.round(expected.first))) > slack ||
      offset < -slack ||
      offset > expected.step + slack ||
      end > expected.step + slack ||
      end < (expected.continuous ? -slack : -(held.lead + expected.step + slack))
    )
      bad(why.decode)
    const probed = await this.decoded(facts, data)
    if (probed.config !== held.probed.config) bad(why.decode)
    if (this.options.member?.audioOnly) data = await this.externalAudio(facts, data)
    this.cacheSafe()
    if (this.used() + Math.ceil(data.length / 4096) * 4096 > this.reservation)
      throw new ArchiveRefusal(why.cache)
    let file: FileHandle | null = null
    try {
      file = await open(
        partial,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      )
      await file.writeFile(data)
      this.scratch = Math.ceil(data.length / 4096) * 4096
      const info = await file.stat()
      await file.close()
      file = null
      // Recheck immediately before the atomic publication.
      this.check()
      await rename(partial, join(dir, name))
      this.scratch = 0
      this.commit({
        seq: held.local,
        epoch: held.epoch,
        name,
        start: held.start,
        duration: held.duration,
        size: data.length,
        blocks: info.blocks * 512,
        hash: createHash('sha256').update(data).digest('hex'),
        readers: 0,
        pruned: false,
      })
    } catch (error) {
      await file?.close().catch(() => {})
      await unlink(partial).catch(() => {})
      this.scratch = 0
      throw error
    }
  }
  private used() {
    return this.committedBlocks + this.deferredBlocks
  }
  private cacheSafe() {
    try {
      this.options.cache.safe()
    } catch {
      throw new ArchiveRefusal(why.storage)
    }
  }
  /** Actual allocated bytes against the reservation and the global allowance. */
  private measure(force = false) {
    if (!this.allocation || (!force && Date.now() - this.measuredAt < L.measureMs)) return
    this.measuredAt = Date.now()
    let size: number
    try {
      size = this.options.cache.bytes(this.allocation.dir)
    } catch {
      throw new ArchiveRefusal(why.storage)
    }
    this.bytes = size
    if (
      size > this.reservation ||
      this.options.cache.measured() > this.options.cache.maximum * 0.95
    )
      throw new ArchiveRefusal(why.cache)
  }
  /** Prune by window and by 80 % of the reservation; held views never pin bytes. */
  private prune() {
    const window = Math.min(this.retainSeconds, Math.max(0, this.options.window())),
      budget = Math.floor(this.reservation * timeshiftLimits.budgetFraction),
      last = this.entries.at(-1)
    if (!last) return
    const live = last.start + last.duration
    while (
      this.entries.length &&
      (this.entries[0].start < live - window - 0.001 || this.used() > budget)
    )
      this.drop(this.entries.shift()!)
  }
  private drop(entry: Entry) {
    entry.pruned = true
    this.byName.delete(entry.name)
    this.committedBlocks -= entry.blocks
    if (entry.readers) this.deferredBlocks += entry.blocks
    else this.remove(entry)
  }
  private remove(entry: Entry) {
    if (!this.allocation || !archivePattern.test(entry.name)) return
    void unlink(join(this.allocation.dir, entry.name)).catch(() => {})
  }
  private async run(master: ProviderMaster | null, initial: ProviderMedia | null) {
    try {
      const options = this.options
      let mediaUrl = master ? master.variant : options.root.url
      const mediaKind: 'root' | 'resource' = master ? 'resource' : 'root'
      const mediaAddress = master ? master.variant : options.root.address
      let playlist: ProviderMedia
      if (initial) playlist = initial
      else {
        const fetched = await this.text(mediaAddress, mediaKind)
        if (isMasterPlaylist(fetched.text)) throw new ArchiveRefusal(why.renditions)
        playlist = parseProviderMedia(fetched.text, fetched.url)
        mediaUrl = fetched.url
      }
      // Local zero: the latest complete advertised segment. No pre-tune history.
      let next = options.member
          ? await options.member.cohort.prepare(options.member.index, playlist.segments.at(-1)!.seq)
          : playlist.segments.at(-1)!.seq,
        lastRoot = Date.now(),
        advanced = Date.now()
      const pollMs = Math.max(500, playlist.target * 500),
        stallMs = Math.min(L.stallMs, 3 * playlist.target * 1000)
      while (true) {
        for (const segment of playlist.segments) {
          if (segment.seq < next) continue
          await this.ingest(segment)
          next = segment.seq + 1
          advanced = Date.now()
        }
        this.measure()
        await this.wait(pollMs)
        if (master && Date.now() - lastRoot >= playlist.target * 1000) {
          // The original root must keep describing exactly the same single rendition.
          const root = await this.text(options.root.address, 'root')
          let again: ProviderMaster
          try {
            if (options.member) {
              const members = parseProviderVariants(root.text, root.url)
              if (topology(members) !== options.member.topology)
                throw new ArchiveRefusal(why.changed)
              again = members[options.member.index]
            } else again = parseProviderMaster(root.text, root.url)
          } catch {
            throw new ArchiveRefusal(why.changed)
          }
          if (again.header !== master.header) throw new ArchiveRefusal(why.changed)
          lastRoot = Date.now()
        }
        const fetched = await this.text(mediaAddress, mediaKind)
        if (fetched.url !== mediaUrl) throw new ArchiveRefusal(why.changed)
        let current: ProviderMedia
        try {
          current = parseProviderMedia(fetched.text, fetched.url)
        } catch (error) {
          throw error instanceof ArchiveRefusal ? new ArchiveRefusal(error.detail) : error
        }
        if (current.header !== playlist.header) throw new ArchiveRefusal(why.changed)
        if (current.sequence < playlist.sequence) throw new ArchiveRefusal(why.timeline)
        if (current.discontinuitySequence < playlist.discontinuitySequence)
          throw new ArchiveRefusal(why.timeline)
        const previous = new Map(playlist.segments.map((s) => [s.seq, s]))
        for (const s of current.segments) {
          const old = previous.get(s.seq)
          // An already-seen sequence keeps its exact address and duration.
          if (
            old &&
            (old.uri !== s.uri ||
              old.duration !== s.duration ||
              old.epoch !== s.epoch ||
              old.encryption?.uri !== s.encryption?.uri ||
              old.encryption?.iv !== s.encryption?.iv ||
              old.map?.uri !== s.map?.uri ||
              old.map?.encryption?.uri !== s.map?.encryption?.uri ||
              old.map?.encryption?.iv !== s.map?.encryption?.iv)
          )
            throw new ArchiveRefusal(why.changed)
        }
        const newest = current.segments.at(-1)!.seq
        if (newest < playlist.segments.at(-1)!.seq) throw new ArchiveRefusal(why.timeline)
        if (current.segments[0].seq > next) throw new ArchiveRefusal(why.missed)
        if (newest < next && Date.now() - advanced > stallMs) throw new ArchiveRefusal(why.stalled)
        playlist = current
      }
    } catch (error) {
      if (!this.controller.signal.aborted) this.end(error)
    }
  }
  bounds(): { oldest: number; live: number } | null {
    if (this.state !== 'recording' && this.state !== 'starting') return null
    if (this.entries.length < L.readySegments) return null
    const first = this.entries[0],
      last = this.entries.at(-1)!,
      live = last.start + last.duration
    if (live - first.start <= Math.max(timeshiftLimits.liveGuardSeconds, last.duration)) return null
    return { oldest: round(first.start), live: round(live) }
  }
  /** Internal ladder guard: duration at the shared, end-exclusive boundary. */
  boundaryDuration(end: number) {
    return this.entries.find((e) => Math.abs(e.start + e.duration - end) < 0.001)?.duration ?? 0
  }
  snapshot(target: number | 'oldest', interval?: ProviderInterval): TimeshiftSnapshot {
    const own =
      this.bounds() ?? fail(409, 'The pause buffer is not ready yet. Try again in a few seconds.')
    const bounds = interval ?? own
    if (bounds.oldest < own.oldest - 0.001 || bounds.live > own.live + 0.001)
      fail(
        410,
        'This part of the pause buffer has expired. Return to live or choose a later point.',
      )
    const list = this.entries.filter(
      (e) => e.start >= bounds.oldest - 0.001 && e.start + e.duration <= bounds.live + 0.001,
    )
    if (!list.length) fail(409, 'The pause buffer is not ready yet. Try again in a few seconds.')
    const guard = Math.max(timeshiftLimits.liveGuardSeconds, list.at(-1)!.duration)
    let at = target === 'oldest' ? bounds.oldest : target,
      clamped = false
    if (at < bounds.oldest - 0.001)
      fail(
        410,
        'That point is no longer in the pause buffer. Choose the oldest available point or return to live.',
      )
    if (at > bounds.live - guard) {
      at = bounds.live - guard
      clamped = true
    }
    const chosen = [...list].reverse().find((e) => e.start <= at + 0.001) ?? list[0]
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...list.map((e) => e.duration)))}`,
      `#EXT-X-MEDIA-SEQUENCE:${list[0].seq}`,
      `#EXT-X-DISCONTINUITY-SEQUENCE:${list[0].epoch}`,
      '#EXT-X-PLAYLIST-TYPE:VOD',
      // Proven: every segment starts with SPS+PPS+IDR and is a closed group of
      // pictures; reordered segments also carry their own presentation's audio.
      '#EXT-X-INDEPENDENT-SEGMENTS',
      ...list.flatMap((e, i) => [
        ...(i && e.epoch !== list[i - 1].epoch ? ['#EXT-X-DISCONTINUITY'] : []),
        `#EXTINF:${e.duration.toFixed(6)},`,
        e.name,
      ]),
      '#EXT-X-ENDLIST',
      '',
    ].join('\n')
    if (playlist.length > L.viewBytes)
      fail(503, 'The pause buffer is too large to show right now. Return to live or try again.')
    return {
      start: bounds.oldest,
      end: bounds.live,
      position: round(chosen.start),
      live: bounds.live,
      oldest: bounds.oldest,
      clamped,
      playlists: [playlist],
      names: new Set(list.map((e) => e.name)),
      presentationDelay: this.presentationDelay,
    }
  }
  /**
   * Seconds by which every served segment's first picture is presented after
   * its first decode timestamp (0 without reordering). Fixed per archive.
   */
  get presentationDelay() {
    return this.delay / 90000
  }
  /**
   * The view's top-level playlist: the original master's single variant,
   * declared exactly as the provider declared it, pointing at the snapshot; a
   * direct media root has no master, so its snapshot playlist is top-level.
   */
  async master(view: Pick<TimeshiftSnapshot, 'playlists'>) {
    const master = this.top.master
    if (!master) return Buffer.from(view.playlists[0])
    return Buffer.from(
      [
        '#EXTM3U',
        ...(master.version != null ? [`#EXT-X-VERSION:${master.version}`] : []),
        ...(master.independent ? ['#EXT-X-INDEPENDENT-SEGMENTS'] : []),
        `#EXT-X-STREAM-INF:${master.attributes}`,
        'stream0.m3u8',
        '',
      ].join('\n'),
    )
  }
  /**
   * A retained snapshot segment, streamed in bounded chunks. `verify` is the
   * caller's lease/view/entitlement check, rerun on every pull. Logically
   * pruned entries never reopen; a pruned file is unlinked once its last
   * bounded reader ends.
   */
  async segment(generation: object, name: string, verify: () => void, head: boolean) {
    const expired = () =>
      fail(
        410,
        'This part of the pause buffer has expired. Return to live or choose a later point.',
      )
    const entry = this.byName.get(name)
    if (
      generation !== this.generation ||
      !this.active ||
      !entry ||
      entry.pruned ||
      !this.allocation
    )
      return expired()
    if (head) return null
    if (this.readers.size >= L.readersPerOwner)
      fail(503, 'Too many paused-range reads are in progress. Try again shortly.')
    entry.readers++
    let file: FileHandle | null = null,
      settled = false,
      finishing: Promise<void> | null = null,
      inFlight: Promise<unknown> | null = null,
      settle!: () => void
    const closed = new Promise<void>((resolve) => (settle = resolve))
    const finish = (): Promise<void> => {
      if (finishing) return finishing
      settled = true
      clearTimeout(timer)
      this.timers.delete(timer)
      finishing = (async () => {
        // Cancellation can race an open that has acquired a real descriptor
        // but has not returned it yet. Keep this reader/charge until all I/O
        // settles and any acquired handle is closed.
        await inFlight?.catch(() => {})
        await file?.close().catch(() => {})
        this.readers.delete(reader)
        entry.readers--
        if (entry.pruned && !entry.readers) {
          this.deferredBlocks -= entry.blocks
          this.remove(entry)
        }
        settle()
      })()
      return finishing
    }
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null
    const reader: Reader = {
      destroy: (error) => {
        try {
          controller?.error(error)
        } catch {}
        void finish()
      },
      closed,
    }
    this.readers.add(reader)
    const timer = setTimeout(
      () => reader.destroy(new HttpError(504, 'The paused-range read took too long.')),
      L.readerMs,
    )
    this.timers.add(timer)
    try {
      this.cacheSafe()
      const opening = open(
        join(this.allocation.dir, name),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      )
      inFlight = opening.then((handle) => {
        file = handle
      })
      file = await opening
      inFlight = null
      if (settled) expired()
      const statting = file.stat()
      inFlight = statting
      const info = await statting
      inFlight = null
      if (settled || !info.isFile() || info.size !== entry.size) expired()
      verify()
    } catch (error) {
      await finish()
      if (error instanceof HttpError && !(error instanceof ArchiveRefusal)) throw error
      expired()
    }
    let position = 0
    const buffer = Buffer.alloc(L.readChunk)
    return new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          controller = c
        },
        pull: async (c) => {
          try {
            verify()
            if (settled || !this.active || generation !== this.generation) expired()
            const reading = file!.read(buffer, 0, buffer.length, position)
            inFlight = reading
            const { bytesRead } = await reading
            inFlight = null
            if (settled) expired()
            verify()
            if (!bytesRead) {
              if (position !== entry.size) expired()
              c.close()
              await finish()
              return
            }
            position += bytesRead
            c.enqueue(Buffer.from(buffer.subarray(0, bytesRead)))
          } catch (error) {
            try {
              c.error(error)
            } catch {}
            await finish()
          }
        },
        cancel: () => finish(),
      },
      { highWaterMark: 0 },
    )
  }
  /** Abort and settle all owned work, delete owned files, then release the reservation. */
  close(): Promise<void> {
    this.shutdown ??= (async () => {
      if (this.active) this.state = 'stopped'
      this.controller.abort(new HttpError(499, 'The pause buffer stopped.'))
      await this.loop
      for (const reader of [...this.readers])
        reader.destroy(new HttpError(410, 'This paused range has ended.'))
      await Promise.all([...this.readers].map((r) => r.closed))
      for (const timer of this.timers) clearTimeout(timer)
      this.timers.clear()
      this.entries = []
      this.held = null
      this.byName.clear()
      this.committedBlocks = 0
      this.deferredBlocks = 0
      this.scratch = 0
      if (this.allocation) {
        try {
          // Deletes only this archive's own directory; failure keeps the charge.
          this.options.cache.release(this.allocation.key)
          this.allocation = null
          this.bytes = 0
        } catch (error) {
          this.failure = error
        }
      }
    })()
    return this.shutdown.then(() => {
      if (this.failure) throw this.failure
    })
  }
  /** Diagnostics for tests: counts only, no names, paths or addresses. */
  get diagnostics() {
    return {
      state: this.state,
      entries: this.entries.length,
      readers: this.readers.size,
      timers: this.timers.size,
      reserved: this.allocation ? this.reservation : 0,
      scratch: this.scratch,
      deferred: this.deferredBlocks,
    }
  }
  /** Reordered video: provider segments held in memory for lookahead (0 or 1). */
  get lookahead() {
    return this.held ? 1 : 0
  }
}

/** Public archive facade: the original single path or a fully admitted bounded ladder. */
export class ProviderTimeshift implements TimeshiftOwner {
  private owner: ProviderRendition | ProviderLadder
  constructor(options: ProviderArchiveOptions) {
    if (isMasterPlaylist(options.root.text) && /#EXT-X-MEDIA:/.test(options.root.text)) {
      let audio: ReturnType<typeof parseProviderAudioMaster> | null = null
      try {
        audio = parseProviderAudioMaster(options.root.text, options.root.url)
      } catch {}
      if (audio) {
        this.owner = new ProviderAudioGroup(options, audio)
        return
      }
    }
    let members: ProviderMaster[] | null = null
    if (isMasterPlaylist(options.root.text)) {
      try {
        members = parseProviderVariants(options.root.text, options.root.url)
      } catch {
        /* The original path retains its fixed, safe refusal for invalid masters. */
      }
    }
    if (members && members.length > 1) {
      const header = topology(members)
      this.owner = new ProviderLadder(
        options,
        members,
        providerReservation(options.retainSeconds),
        (master, index, cohort) =>
          new ProviderRendition({
            ...options,
            member: { master, index, cohort, topology: header },
          }),
      )
      return
    }
    this.owner = new ProviderRendition(options)
  }
  get kind() {
    return this.owner.kind
  }
  get generation() {
    return this.owner.generation
  }
  get retainSeconds() {
    return this.owner.retainSeconds
  }
  get reservation() {
    return this.owner.reservation
  }
  get state() {
    return this.owner.state
  }
  get message() {
    return this.owner.message
  }
  get active() {
    return this.owner.active
  }
  get bytes() {
    return this.owner.bytes
  }
  get presentationDelay() {
    return this.owner.presentationDelay
  }
  get lookahead() {
    return this.owner.lookahead
  }
  get diagnostics() {
    return this.owner.diagnostics
  }
  watch() {
    this.owner.watch()
  }
  block() {
    return this.owner.block()
  }
  bounds() {
    return this.owner.bounds()
  }
  facts() {
    return this.owner.facts()
  }
  snapshot(target: number | 'oldest') {
    return this.owner.snapshot(target)
  }
  master(view: Pick<TimeshiftSnapshot, 'playlists'>) {
    return this.owner.master(view)
  }
  segment(generation: object, name: string, verify: () => void, head: boolean) {
    return this.owner.segment(generation, name, verify, head)
  }
  close() {
    return this.owner.close()
  }
}
