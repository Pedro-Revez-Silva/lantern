import { fail } from './store.ts'

// Server-side quality caps for live channels and recordings. A cap is a maximum
// video height in pixels, matching film/series caps and the web live player:
// a variant is kept only when its declared RESOLUTION height is known and does
// not exceed the cap. Nothing is transcoded, relabelled or invented; when no
// declared variant fits, the request fails with 422 instead of serving a larger
// picture. Media playlists, alternate audio/subtitle/caption renditions,
// session keys and every other tag are preserved byte-for-byte.

export const maximumQualityCap = 2160

/** Parse `cap=<height>` from a media URL. Absent means Auto (no filtering). */
export function requestedQualityCap(url: URL): number | null {
  const values = url.searchParams.getAll('cap')
  if (!values.length) return null
  if (
    values.length > 1 ||
    !/^[1-9]\d{0,3}$/.test(values[0]) ||
    Number(values[0]) > maximumQualityCap
  )
    fail(400, `Choose a quality cap between 1p and ${maximumQualityCap}p, or Auto.`)
  return Number(values[0])
}

/** Append the cap to a Lantern media link so nested playlists stay filtered. */
export function withQualityCap(link: string, cap: number | null) {
  return cap == null ? link : `${link}${link.includes('?') ? '&' : '?'}cap=${cap}`
}

/** RFC 8216 §4.2 attribute list. Returns null when malformed. */
export function attributeList(text: string): Map<string, string> | null {
  const attrs = new Map<string, string>()
  let i = 0
  while (i < text.length) {
    const name = /^[A-Z0-9-]+=/.exec(text.slice(i))
    if (!name) return null
    const key = name[0].slice(0, -1)
    i += name[0].length
    let value: string
    if (text[i] === '"') {
      const end = text.indexOf('"', i + 1)
      if (end < 0) return null
      value = text.slice(i + 1, end)
      i = end + 1
    } else {
      const end = text.indexOf(',', i)
      value = text.slice(i, end < 0 ? text.length : end)
      i = end < 0 ? text.length : end
    }
    if (attrs.has(key)) return null
    attrs.set(key, value)
    if (i < text.length) {
      if (text[i] !== ',') return null
      i++
    }
  }
  return attrs
}

const audioCodec = /^(?:mp4a|ac-3|ec-3|ac-4|opus|flac|fLaC|mp3|alac|dts[a-z])(?:\.|$)/i

function declaredHeight(attrs: Map<string, string> | null) {
  const match = /^(\d{1,5})x(\d{1,5})$/.exec(attrs?.get('RESOLUTION') ?? '')
  const height = match ? Number(match[2]) : 0
  return match && Number(match[1]) > 0 && height > 0 ? height : null
}
function audioOnly(attrs: Map<string, string> | null) {
  const codecs = attrs?.get('CODECS')
  if (!codecs || attrs?.has('RESOLUTION')) return false
  const list = codecs.split(',').map((codec) => codec.trim())
  return list.length > 0 && list.every((codec) => audioCodec.test(codec))
}
const tag = (line: string, name: string) => line.trimStart().startsWith(`#${name}:`)
const tagAttrs = (line: string) => attributeList(line.trim().replace(/^#[A-Z0-9-]+:/, ''))

export type CappedPlaylist = {
  text: string
  /** Raw (unresolved) URIs a capped player may fetch from this playlist. */
  allowed: Set<string>
  /** Declared heights that remain, highest first. */
  heights: number[]
  multivariant: boolean
}

/**
 * Filter a multivariant playlist to variants within `cap`.
 *
 * `top` marks the playlist a player opens first. A top-level media playlist,
 * or a multivariant playlist without any declared height within the cap,
 * cannot be shown to stay within the cap and fails with 422. Nested media
 * playlists (`top: false`) are returned unchanged.
 */
export function capPlaylist(
  text: string,
  cap: number,
  options: { top: boolean; subject?: string },
): CappedPlaylist {
  const subject = options.subject ?? 'stream'
  const lines = text.split(/\r?\n/)
  const multivariant = lines.some((line) => tag(line, 'EXT-X-STREAM-INF'))
  if (!multivariant) {
    if (options.top)
      fail(
        422,
        `This ${subject} offers a single version without a declared resolution, so Lantern cannot keep it within ${cap}p. Choose Auto or watch at source quality.`,
      )
    return { text, allowed: new Set(), heights: [], multivariant }
  }
  const removed = new Set<number>(),
    allowed = new Set<string>(),
    kept: number[] = [],
    declared: number[] = [],
    videoGroups = new Set<string>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (tag(line, 'EXT-X-STREAM-INF')) {
      let uri = i + 1
      while (uri < lines.length && (!lines[uri].trim() || lines[uri].trimStart().startsWith('#')))
        uri++
      if (uri >= lines.length) fail(502, `The ${subject} playlist has a variant without a URI.`)
      const attrs = tagAttrs(line),
        height = declaredHeight(attrs)
      if (height != null) declared.push(height)
      const keep = height != null ? height <= cap : audioOnly(attrs)
      if (keep) {
        if (height != null) kept.push(height)
        allowed.add(lines[uri].trim())
        const group = attrs?.get('VIDEO')
        if (group) videoGroups.add(group)
      } else removed.add(i).add(uri)
      i = uri
    } else if (tag(line, 'EXT-X-I-FRAME-STREAM-INF')) {
      const attrs = tagAttrs(line),
        height = declaredHeight(attrs),
        uri = attrs?.get('URI')
      if (height != null && height <= cap && uri) allowed.add(uri)
      else removed.add(i)
    }
  }
  if (!kept.length) {
    const lowest = declared.length ? Math.min(...declared) : null
    fail(
      422,
      lowest != null
        ? `No version of this ${subject} fits within ${cap}p. The lowest available is ${lowest}p. Choose a higher quality, Auto or watch at source quality.`
        : `This ${subject} does not declare its resolution, so Lantern cannot keep it within ${cap}p. Choose Auto or watch at source quality.`,
    )
  }
  for (let i = 0; i < lines.length; i++) {
    if (!tag(lines[i], 'EXT-X-MEDIA')) continue
    const attrs = tagAttrs(lines[i])
    // Alternate video renditions are kept only for retained variants. Audio,
    // subtitle and closed-caption groups are always preserved.
    if (attrs?.get('TYPE') === 'VIDEO' && !videoGroups.has(attrs.get('GROUP-ID') ?? '')) {
      removed.add(i)
      continue
    }
    const uri = attrs?.get('URI')
    if (uri) allowed.add(uri)
  }
  return {
    text: lines.filter((_, i) => !removed.has(i)).join('\n'),
    allowed,
    heights: [...new Set(kept)].sort((a, b) => b - a),
    multivariant,
  }
}
