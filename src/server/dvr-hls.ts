import { fail } from './store.ts'
export type HlsRange = { length: number; offset: number }
export type HlsPart = {
  uri: string
  sequence: number
  duration: number
  at: number | null
  discontinuity: boolean
  range: HlsRange | null
  map: { uri: string; range: HlsRange | null } | null
  key: { uri: string; iv: string } | null
}
export function attributes(line: string) {
  return Object.fromEntries(
    [...line.matchAll(/([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g)].map((m) => [m[1], m[2] ?? m[3]]),
  )
}
export function hlsTracks(text: string) {
  if (!text.trimStart().startsWith('#EXTM3U') || text.length > 4_000_000)
    fail(502, 'The recording source returned an invalid playlist.')
  const lines = text.split(/\r?\n/),
    tracks: {
      uri: string
      line: number
      attrs: Record<string, string>
      kind: 'video' | 'audio' | 'subtitle'
    }[] = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
      const a = attributes(lines[i]),
        uri = lines[i + 1]?.trim()
      if (!uri || uri.startsWith('#')) fail(502, 'Invalid recording variant.')
      tracks.push({ uri, line: i + 1, attrs: a, kind: 'video' })
    }
    if (lines[i].startsWith('#EXT-X-MEDIA:')) {
      const a = attributes(lines[i])
      if (a.URI && ['AUDIO', 'SUBTITLES'].includes(a.TYPE))
        tracks.push({
          uri: a.URI,
          line: i,
          attrs: a,
          kind: a.TYPE === 'AUDIO' ? 'audio' : 'subtitle',
        })
    }
  }
  if (tracks.length > 24) fail(502, 'This recording has too many HLS tracks.')
  return tracks
}
function range(value: string | undefined, prior: number): HlsRange | null {
  if (!value) return null
  const m = /^(\d+)(?:@(\d+))?$/.exec(value)
  if (!m) fail(502, 'Invalid HLS byte range.')
  const length = Number(m![1]),
    offset = m![2] ? Number(m![2]) : prior
  if (
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > 24 * 1048576 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    fail(502, 'Invalid HLS byte range.')
  return { length, offset }
}
export function hlsParts(text: string) {
  if (!text.trimStart().startsWith('#EXTM3U') || text.length > 4_000_000)
    fail(502, 'Invalid recording media playlist.')
  const result: HlsPart[] = []
  let sequence = 0,
    duration: number | null = null,
    at: number | null = null,
    discontinuity = false,
    byRange: string | undefined,
    previousUri = '',
    previousEnd = 0,
    map: HlsPart['map'] = null,
    keyUri: string | null = null,
    iv: string | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) sequence = Number(line.split(':')[1])
    else if (line.startsWith('#EXTINF:')) {
      duration = Number(line.slice(8).split(',')[0])
      if (!Number.isFinite(duration) || duration <= 0 || duration > 3600)
        fail(502, 'Invalid HLS fragment duration.')
    } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      at = Date.parse(line.slice(25))
      if (!Number.isFinite(at)) fail(502, 'Invalid HLS programme time.')
    } else if (line === '#EXT-X-DISCONTINUITY') discontinuity = true
    else if (line.startsWith('#EXT-X-BYTERANGE:')) byRange = line.slice(17)
    else if (line.startsWith('#EXT-X-MAP:')) {
      const a = attributes(line)
      if (!a.URI) fail(502, 'Invalid HLS initialization fragment.')
      map = { uri: a.URI, range: range(a.BYTERANGE, 0) }
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = attributes(line)
      if (a.METHOD === 'NONE') {
        keyUri = null
        iv = null
      } else {
        if (a.METHOD !== 'AES-128' || (a.KEYFORMAT && a.KEYFORMAT !== 'identity') || !a.URI)
          fail(502, 'This recording uses an unsupported encryption method.')
        if (a.IV && !/^0x[\da-fA-F]{1,32}$/.test(a.IV))
          fail(502, 'Invalid HLS initialization vector.')
        keyUri = a.URI
        iv = a.IV ?? null
      }
    } else if (line && !line.startsWith('#')) {
      if (duration == null) fail(502, 'A recording fragment has no duration.')
      if (!Number.isSafeInteger(sequence) || sequence < 0) fail(502, 'Invalid HLS media sequence.')
      const r = range(byRange, line === previousUri ? previousEnd : 0)
      if (byRange && !byRange.includes('@') && line !== previousUri)
        fail(502, 'An implicit HLS byte range has no previous resource.')
      result.push({
        uri: line,
        sequence,
        duration: duration!,
        at,
        discontinuity,
        range: r,
        map,
        key: keyUri
          ? { uri: keyUri, iv: iv ?? '0x' + BigInt(sequence).toString(16).padStart(32, '0') }
          : null,
      })
      sequence++
      if (at != null) at += duration! * 1000
      duration = null
      discontinuity = false
      byRange = undefined
      previousUri = line
      previousEnd = r ? r.offset + r.length : 0
    }
  }
  if (result.length > 10000) fail(502, 'This recording playlist exceeds its fragment limit.')
  return { parts: result, ended: text.includes('#EXT-X-ENDLIST') }
}
