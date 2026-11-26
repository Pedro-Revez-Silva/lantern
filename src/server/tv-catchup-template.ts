/**
 * Pure provider catch-up helpers (docs/provider-catchup.md): playlist hint
 * capture, the bounded template substitution set and strict finite-HLS
 * playlist parsing. No I/O, no store access and no imports from tv.ts, so the
 * playlist parser can call it without an import cycle.
 *
 * Provider declarations (`catchup`, `catchup-source`, `catchup-days`) follow
 * the Kodi IPTV Simple conventions. They are candidates only: nothing here
 * enables catch-up, guesses an archive address or proves that a provider
 * actually serves the declared interval.
 */
import { attributeList } from './hls-quality.ts'

/** Raw, bounded playlist declarations of one channel. Server memory only. */
export type CatchupHint = { mode: string; source: string; days: string }

export const catchupLimits = {
  source: 2048,
  mode: 32,
  days: 8,
  maxDays: 30,
  playlistBytes: 4_000_000,
  segments: 20_000,
  variants: 6,
  segmentSeconds: 60,
  programmeMs: 8 * 3600000,
  /** An unrestricted archive may be longer than its guide slot by at most this. */
  slackMs: 10 * 60000,
  tokenFormat: 32,
} as const

/**
 * Supported declarations of one `#EXTINF` attribute set, bounded. Returns
 * undefined when the channel declares nothing about catch-up. Oversized values
 * are kept as an explicit invalid marker so review can say why.
 */
export function catchupHint(attributes: Record<string, string>): CatchupHint | undefined {
  const mode = attributes['catchup'] ?? attributes['catchup-type']
  const source = attributes['catchup-source']
  const days = attributes['catchup-days']
  if (mode === undefined && source === undefined && days === undefined) return undefined
  const bounded = (value: string | undefined, limit: number) =>
    value === undefined ? '' : value.length > limit ? '\u0000' : value.trim()
  return {
    mode: bounded(mode, catchupLimits.mode),
    source: bounded(source, catchupLimits.source),
    days: bounded(days, catchupLimits.days),
  }
}

export type CatchupTemplate = {
  mode: 'default' | 'append'
  source: string
  days: number
  /** Distinct substitution names used, for review facts (never the template). */
  tokens: string[]
}
export type CatchupRefusal = { ok: false; reason: string }

const FORMAT = /^[YmdHMS\-:._/]{1,32}$/
const DIVIDER = /^[1-9]\d{0,4}$/
const NAMES = {
  plain: new Set(['utc', 'utcend', 'lutc', 'duration', 'Y', 'm', 'd', 'H', 'M', 'S']),
  dollar: new Set(['start', 'end', 'now', 'timestamp']),
  formatted: new Set(['utc', 'utcend', 'lutc']),
  dollarFormatted: new Set(['start', 'end', 'now', 'timestamp']),
}
type Token = {
  raw: string
  kind: 'start' | 'end' | 'now' | 'duration' | 'offset' | 'part'
  divider?: number
  format?: string
  part?: string
}
function token(raw: string, dollar: boolean, body: string): Token | null {
  const colon = body.indexOf(':')
  const name = colon < 0 ? body : body.slice(0, colon),
    arg = colon < 0 ? null : body.slice(colon + 1)
  const time = (n: string) =>
    n === 'utc' || n === 'start'
      ? 'start'
      : n === 'utcend' || n === 'end'
        ? 'end'
        : n === 'lutc' || n === 'now' || n === 'timestamp'
          ? 'now'
          : null
  if (dollar) {
    if (!NAMES.dollar.has(name)) return null
    if (arg === null) return { raw, kind: time(name)! }
    if (!NAMES.dollarFormatted.has(name) || !FORMAT.test(arg)) return null
    return { raw, kind: time(name)!, format: arg }
  }
  if (name === 'duration' || name === 'offset') {
    if (arg === null) return name === 'duration' ? { raw, kind: 'duration', divider: 1 } : null
    if (!DIVIDER.test(arg) || Number(arg) > 86400) return null
    return { raw, kind: name, divider: Number(arg) }
  }
  if (!NAMES.plain.has(name)) return null
  if (name.length === 1) return arg === null ? { raw, kind: 'part', part: name } : null
  if (arg === null) return { raw, kind: time(name)! }
  if (!NAMES.formatted.has(name) || !FORMAT.test(arg)) return null
  return { raw, kind: time(name)!, format: arg }
}
/** Every substitution of a template, or null when any part is unknown or unbalanced. */
function tokens(source: string): Token[] | null {
  const found: Token[] = []
  const rest = source.replace(/(\$?)\{([^{}]*)\}/g, (raw, dollar: string, body: string) => {
    const parsed = token(raw, dollar === '$', body)
    if (parsed) found.push(parsed)
    else found.push({ raw: '\u0000', kind: 'part' })
    return ''
  })
  if (found.some((t) => t.raw === '\u0000') || /[{}]/.test(rest)) return null
  return found
}
const pad = (value: number, width = 2) => String(value).padStart(width, '0')
function formatUtc(seconds: number, format: string) {
  const d = new Date(seconds * 1000)
  const parts: Record<string, string> = {
    Y: String(d.getUTCFullYear()),
    m: pad(d.getUTCMonth() + 1),
    d: pad(d.getUTCDate()),
    H: pad(d.getUTCHours()),
    M: pad(d.getUTCMinutes()),
    S: pad(d.getUTCSeconds()),
  }
  return [...format].map((c) => parts[c] ?? c).join('')
}

/** Coarsest complete UTC boundary represented by a format or split date parts. */
function timeResolution(format: string) {
  const level = ['S', 'M', 'H', 'd', 'm', 'Y'].findIndex((part) => format.includes(part))
  if (level < 0) throw new CatchupPlaylistError('alignment')
  return level
}
function calendarBoundary(seconds: number, level: number, direction: 'up' | 'down') {
  let floor: number
  if (level < 4) {
    const unit = [1, 60, 3600, 86400][level]
    floor = Math.floor(seconds / unit) * unit
    return direction === 'up' && floor < seconds ? floor + unit : floor
  }
  const date = new Date(seconds * 1000),
    year = date.getUTCFullYear(),
    month = level === 5 ? 0 : date.getUTCMonth()
  floor = Date.UTC(year, month, 1) / 1000
  return direction === 'up' && floor < seconds
    ? Date.UTC(level === 5 ? year + 1 : year, level === 5 ? 0 : month + 1, 1) / 1000
    : floor
}

function validUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Parse one channel's declaration. Only Kodi's `default` (full template) and
 * `append` modes are supported; every other mode, a missing window, an unknown
 * substitution or a template that cannot form an HTTP(S) address is refused
 * with a fixed, address-free reason. Never partly expanded.
 */
export function parseCatchup(
  hint: CatchupHint | undefined,
  liveAddress: string | undefined,
): { ok: true; template: CatchupTemplate } | CatchupRefusal {
  if (!hint) return { ok: false, reason: 'This channel’s playlist declares no catch-up.' }
  if (hint.mode === '\u0000' || hint.source === '\u0000' || hint.days === '\u0000')
    return { ok: false, reason: 'This channel’s catch-up declaration is too long.' }
  const mode = hint.mode.toLowerCase()
  if (mode !== 'default' && mode !== 'append')
    return {
      ok: false,
      reason: mode
        ? 'This channel declares a catch-up mode Lantern does not support yet. Only default and append templates are supported.'
        : 'This channel’s playlist declares catch-up details without a catch-up mode.',
    }
  if (!/^[1-9]\d?$/.test(hint.days) || Number(hint.days) > catchupLimits.maxDays)
    return {
      ok: false,
      reason: `This channel does not declare a catch-up window of 1 to ${catchupLimits.maxDays} whole days.`,
    }
  if (!hint.source)
    return { ok: false, reason: 'This channel declares catch-up without an archive template.' }
  const found = tokens(hint.source)
  if (!found)
    return {
      ok: false,
      reason:
        'This channel’s archive template uses a substitution Lantern does not support. Nothing was expanded.',
    }
  if (!found.some((t) => t.kind === 'start' || t.kind === 'offset' || t.kind === 'part'))
    return {
      ok: false,
      reason: 'This channel’s archive template does not include the programme start time.',
    }
  if (mode === 'append' && !liveAddress)
    return { ok: false, reason: 'This channel has no current address to append to.' }
  const template: CatchupTemplate = {
    mode,
    source: hint.source,
    days: Number(hint.days),
    tokens: [...new Set(found.map((t) => t.raw))].sort(),
  }
  const sample = expandCatchup(
    template,
    liveAddress,
    { start: 1_700_000_000_000, end: 1_700_003_600_000, now: 1_700_007_200_000 },
    'outward',
  )
  if (!validUrl(sample))
    return {
      ok: false,
      reason: 'This channel’s archive template does not form an HTTP or HTTPS address.',
    }
  return { ok: true, template }
}

/**
 * Expand a parsed template for one exact interval (milliseconds, whole
 * seconds). Inward start/end date tokens use coherent representable boundaries;
 * durations are measured from the latest start implied by any offset token.
 * Thus combining coarse offsets/durations cannot extend beyond the interval.
 * An interval too short for its template refuses rather than emitting zero.
 */
export function expandCatchup(
  template: CatchupTemplate,
  liveAddress: string | undefined,
  interval: { start: number; end: number; now: number },
  rounding: 'inward' | 'outward',
) {
  let start = Math.floor(interval.start / 1000),
    end = Math.floor(interval.end / 1000)
  const inward = rounding === 'inward',
    now = Math.floor(interval.now / 1000)
  const parsed = tokens(template.source)
  if (!parsed || ![interval.start, interval.end, interval.now].every(Number.isFinite))
    throw new CatchupPlaylistError('malformed')
  let latestStart = start
  if (inward) {
    const parts = parsed
        .filter((t) => t.kind === 'part')
        .map((t) => t.part)
        .join(''),
      startLevels = parsed
        .filter((t) => t.kind === 'start' && t.format)
        .map((t) => timeResolution(t.format!)),
      endLevels = parsed
        .filter((t) => t.kind === 'end' && t.format)
        .map((t) => timeResolution(t.format!))
    if (parts) startLevels.push(timeResolution(parts))
    start = calendarBoundary(Math.ceil(interval.start / 1000), Math.max(0, ...startLevels), 'up')
    end = calendarBoundary(end, Math.max(0, ...endLevels), 'down')
    const instant = interval.now / 1000
    latestStart = Math.max(
      start,
      ...parsed
        .filter((t) => t.kind === 'offset')
        .map((t) => instant - Math.floor((instant - start) / t.divider!) * t.divider!),
    )
    if (
      latestStart >= end ||
      parsed.some((t) => t.kind === 'duration' && Math.floor((end - latestStart) / t.divider!) < 1)
    )
      throw new CatchupPlaylistError('alignment')
  }
  const round = (value: number) => (inward ? Math.floor(value) : Math.ceil(value))
  const expanded = template.source.replace(
    /(\$?)\{([^{}]*)\}/g,
    (raw, dollar: string, body: string) => {
      const t = token(raw, dollar === '$', body)!
      if (t.kind === 'duration')
        return String(round((end - (inward ? latestStart : start)) / t.divider!))
      if (t.kind === 'offset')
        return String(round(((inward ? interval.now / 1000 : now) - start) / t.divider!))
      if (t.kind === 'part') return formatUtc(start, t.part!)
      const value = t.kind === 'start' ? start : t.kind === 'end' ? end : now
      return t.format ? formatUtc(value, t.format) : String(value)
    },
  )
  return template.mode === 'append' ? `${liveAddress}${expanded}` : expanded
}

/** Stable identity of a declaration for review bindings (never shown). */
export const templateFingerprint = (template: CatchupTemplate) =>
  JSON.stringify([template.mode, template.source, template.days])

// ---------------------------------------------------------------- playlists

export type CatchupProblem =
  | 'encrypted'
  | 'drm'
  | 'fmp4'
  | 'byterange'
  | 'llhls'
  | 'gap'
  | 'live'
  | 'renditions'
  | 'tags'
  | 'malformed'
  | 'size'
  | 'length'
  | 'alignment'
  | 'media'
  | 'cap'
export const catchupProblemMessages: Record<CatchupProblem, string> = {
  encrypted: 'This archive uses encryption, which catch-up does not support yet.',
  drm: 'This archive declares DRM or protected output, which Lantern does not support.',
  fmp4: 'This archive uses fragmented-MP4 media, which catch-up does not support yet.',
  byterange: 'This archive uses byte-range segments, which catch-up does not support yet.',
  llhls: 'This archive uses low-latency HLS features, which catch-up does not support.',
  gap: 'This archive declares missing media, so Lantern will not play it.',
  live: 'This archive is not a finished programme playlist, so Lantern cannot play it as catch-up.',
  renditions:
    'This archive offers alternate audio, subtitle or caption renditions, which catch-up does not support yet.',
  tags: 'This archive playlist uses features Lantern does not support yet.',
  malformed: 'The provider returned an invalid archive playlist.',
  size: 'The archive playlist is too large for catch-up.',
  length: 'The archive is much longer than this programme, so Lantern will not play it.',
  alignment:
    'This archive could not be shown to stay within this programme’s times, so it cannot play on profiles with content limits.',
  media: 'The archive returned media Lantern cannot play. Catch-up supports MPEG-TS segments only.',
  cap: 'This archive offers no version within the selected quality cap.',
}
export class CatchupPlaylistError extends Error {
  readonly problem: CatchupProblem
  constructor(problem: CatchupProblem) {
    super(catchupProblemMessages[problem])
    this.problem = problem
  }
}
const refuse = (problem: CatchupProblem): never => {
  throw new CatchupPlaylistError(problem)
}
const tagName = (line: string) => /^#(EXT[A-Z0-9-]*)/.exec(line)?.[1] ?? null
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/

export type CatchupSegment = {
  uri: string
  duration: number
  discontinuity: boolean
  /** Provider-declared wall time of the segment start (ms), when known. */
  at: number | null
}
export type CatchupMedia = { segments: CatchupSegment[]; total: number; target: number }
export type CatchupVariant = { attributes: string; uri: string; height: number | null }
export type CatchupRoot =
  { kind: 'master'; variants: CatchupVariant[] } | { kind: 'media'; media: CatchupMedia }

/** Is this a multivariant playlist? Malformed text is refused, never guessed. */
export function parseCatchupRoot(text: string): CatchupRoot {
  const lines = playlistLines(text)
  return lines.some((l) => tagName(l) === 'EXT-X-STREAM-INF')
    ? { kind: 'master', variants: parseMaster(lines) }
    : { kind: 'media', media: parseCatchupMedia(text) }
}
function playlistLines(text: string) {
  if (text.length > catchupLimits.playlistBytes) refuse('size')
  const lines = text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
  if (lines[0] !== '#EXTM3U') refuse('malformed')
  return lines
}
function parseMaster(lines: string[]): CatchupVariant[] {
  const variants: CatchupVariant[] = []
  let pending: { attributes: string; height: number | null } | null = null
  for (const line of lines.slice(1)) {
    if (!line) continue
    if (!line.startsWith('#')) {
      if (!pending) refuse('malformed')
      variants.push({ ...pending!, uri: line })
      pending = null
      if (variants.length > catchupLimits.variants) refuse('tags')
      continue
    }
    const name = tagName(line)
    if (!name) continue
    if (pending) refuse('malformed')
    switch (name) {
      case 'EXT-X-VERSION':
      case 'EXT-X-INDEPENDENT-SEGMENTS':
        break
      // Trick-play and opaque session metadata are not forwarded; nothing selects them.
      case 'EXT-X-I-FRAME-STREAM-INF':
      case 'EXT-X-SESSION-DATA':
        break
      case 'EXT-X-SESSION-KEY':
        refuse('drm')
        break
      case 'EXT-X-MEDIA':
        refuse('renditions')
        break
      case 'EXT-X-STREAM-INF': {
        const attrs = attributeList(line.slice('#EXT-X-STREAM-INF:'.length))
        if (!attrs || !/^\d+$/.test(attrs.get('BANDWIDTH') ?? '')) refuse('malformed')
        if (attrs!.has('AUDIO') || attrs!.has('SUBTITLES') || attrs!.has('VIDEO'))
          refuse('renditions')
        const cc = attrs!.get('CLOSED-CAPTIONS')
        if (cc !== undefined && cc !== 'NONE') refuse('renditions')
        const hdcp = attrs!.get('HDCP-LEVEL')
        if (hdcp !== undefined && hdcp !== 'NONE') refuse('drm')
        const range = attrs!.get('VIDEO-RANGE')
        if (range !== undefined && range !== 'SDR') refuse('tags')
        if (attrs!.has('STABLE-VARIANT-ID') || attrs!.has('PATHWAY-ID')) refuse('tags')
        const resolution = attrs!.get('RESOLUTION')
        const match = resolution ? /^(\d{1,5})x(\d{1,5})$/.exec(resolution) : null
        if (resolution && !match) refuse('malformed')
        pending = {
          attributes: line.slice('#EXT-X-STREAM-INF:'.length),
          height: match ? Number(match[2]) : null,
        }
        break
      }
      default:
        if (name === 'EXTINF' || name.startsWith('EXT-X-')) refuse('tags')
    }
  }
  if (pending || !variants.length) refuse('malformed')
  return variants
}
/** Strict finite (ENDLIST) MPEG-TS media playlist. */
export function parseCatchupMedia(text: string): CatchupMedia {
  const lines = playlistLines(text)
  const segments: CatchupSegment[] = []
  let duration: number | null = null,
    discontinuity = false,
    at: number | null = null,
    ended = false,
    total = 0,
    target = 0
  for (const line of lines.slice(1)) {
    if (!line) continue
    if (ended) refuse('malformed')
    if (!line.startsWith('#')) {
      if (duration == null) refuse('malformed')
      segments.push({ uri: line, duration: duration!, discontinuity, at })
      if (segments.length > catchupLimits.segments) refuse('size')
      total += duration!
      target = Math.max(target, duration!)
      duration = null
      discontinuity = false
      at = null
      continue
    }
    const name = tagName(line)
    if (!name) continue
    const value = line.slice(name.length + 2)
    switch (name) {
      case 'EXT-X-VERSION':
        if (!/^[1-7]$/.test(value)) refuse('malformed')
        break
      case 'EXT-X-TARGETDURATION':
        if (!/^\d{1,2}$/.test(value) || !Number(value)) refuse('malformed')
        break
      case 'EXT-X-MEDIA-SEQUENCE':
      case 'EXT-X-DISCONTINUITY-SEQUENCE':
        if (!/^\d{1,10}$/.test(value)) refuse('malformed')
        break
      case 'EXT-X-PLAYLIST-TYPE':
        if (value !== 'VOD' && value !== 'EVENT') refuse('malformed')
        break
      case 'EXT-X-INDEPENDENT-SEGMENTS':
      case 'EXT-X-ALLOW-CACHE':
        break
      case 'EXTINF': {
        const seconds = Number(/^([0-9]+(?:\.[0-9]+)?)(?:,.*)?$/.exec(value)?.[1] ?? NaN)
        if (!Number.isFinite(seconds) || seconds <= 0 || seconds > catchupLimits.segmentSeconds)
          refuse('malformed')
        if (duration != null) refuse('malformed')
        duration = seconds
        break
      }
      case 'EXT-X-DISCONTINUITY':
        discontinuity = true
        break
      case 'EXT-X-PROGRAM-DATE-TIME': {
        if (!ISO.test(value) || !Number.isFinite(Date.parse(value))) refuse('malformed')
        const year = Number(value.slice(0, 4)),
          month = Number(value.slice(5, 7)),
          day = Number(value.slice(8, 10)),
          leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0),
          days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
        if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) refuse('malformed')
        at = Date.parse(value)
        break
      }
      case 'EXT-X-ENDLIST':
        ended = true
        break
      case 'EXT-X-KEY':
        if (value !== 'METHOD=NONE') refuse('encrypted')
        break
      case 'EXT-X-SESSION-KEY':
        refuse('drm')
        break
      case 'EXT-X-MAP':
        refuse('fmp4')
        break
      case 'EXT-X-BYTERANGE':
        refuse('byterange')
        break
      case 'EXT-X-PART':
      case 'EXT-X-PART-INF':
      case 'EXT-X-SERVER-CONTROL':
      case 'EXT-X-PRELOAD-HINT':
      case 'EXT-X-SKIP':
      case 'EXT-X-RENDITION-REPORT':
        refuse('llhls')
        break
      case 'EXT-X-GAP':
        refuse('gap')
        break
      case 'EXT-X-STREAM-INF':
      case 'EXT-X-MEDIA':
      case 'EXT-X-I-FRAME-STREAM-INF':
        refuse('malformed')
        break
      default:
        refuse('tags')
    }
  }
  if (duration != null) refuse('malformed')
  if (!ended) refuse('live')
  if (!segments.length) refuse('malformed')
  if (total * 1000 > catchupLimits.programmeMs + catchupLimits.slackMs) refuse('length')
  return { segments, total, target }
}

/**
 * Provider wall-clock interval of every segment from PROGRAM-DATE-TIME: the
 * first segment and every discontinuity must carry one; otherwise times
 * continue from the previous segment's declared duration. Null when unknown.
 */
export function segmentTimes(media: CatchupMedia): { start: number; end: number }[] | null {
  const times: { start: number; end: number }[] = []
  let clock: number | null = null
  for (const [index, segment] of media.segments.entries()) {
    if (segment.at != null) clock = segment.at
    else if (index === 0 || segment.discontinuity) return null
    const start: number = clock!,
      end: number = start + segment.duration * 1000
    times.push({ start, end })
    clock = end
  }
  return times
}
/** Do all segments lie within [start, end] (1 ms rounding allowed, never outward beyond that)? */
export function withinInterval(media: CatchupMedia, start: number, end: number) {
  const times = segmentTimes(media)
  return !!times && times.every((t) => t.start >= start - 1 && t.end <= end + 1)
}
