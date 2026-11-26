import type { PlaybackLevel } from './types'

/**
 * Viewer-chosen fixed quality for web Auto playback (docs/playback-quality.md).
 * Pure helpers: they map the playback engine's variants onto the session's
 * admitted levels and describe what the viewer may choose. Nothing here talks to
 * the server, changes preferences or decides Auto's adaptation.
 */

/** One Hls.js level as the engine exposes it, read defensively. */
export type EngineLevel = {
  width?: number
  height?: number
  url?: readonly string[] | string
  uri?: string
}

/** A session level the engine can select exactly, with the engine's current index. */
export type FixedQuality = { id: string; height: number; index: number }

/**
 * What this attempt's player can do with quality. `hls`: Media Source playback
 * with exactly these selectable levels. `native`: the browser's own HLS adapts
 * by itself; only the Auto cap applies there. Absent until the attempt is ready.
 */
export type QualityEngine =
  { kind: 'hls'; levels: { id: string; height: number }[] } | { kind: 'native' }

/** The viewer's fixed choice, valid only within the playback it was made in. */
export type FixedChoice = { scope: string; id: string; height: number }

const LEVEL_URI = /\/playback\/([^/?#]+)\/level\/([^/?#]+)\.m3u8(?:[?#]|$)/,
  RELATIVE_URI = /(?:^|\/)level\/([^/?#]+)\.m3u8(?:[?#]|$)/

const uriOf = (level: EngineLevel) =>
  typeof level.uri === 'string'
    ? level.uri
    : Array.isArray(level.url)
      ? level.url[0]
      : typeof level.url === 'string'
        ? level.url
        : undefined
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

/**
 * Maps the engine's levels onto this session's admitted levels. The variant
 * URI the server wrote (`level/<id>.m3u8`) identifies a level; array position
 * never does, because the engine may filter or reorder variants. A URI of
 * another session, or encoded facts that disagree with the session's, is not
 * offered. Without a URI, a level matches only one session level of exactly
 * its encoded size. A session level reached twice is ambiguous and not offered.
 */
export function fixedQualities(
  session: readonly PlaybackLevel[],
  engine: readonly EngineLevel[],
  sessionId?: string,
): FixedQuality[] {
  const byId = new Map(session.map((level) => [level.id, level]))
  const found: { level: PlaybackLevel; index: number }[] = []
  engine.forEach((level, index) => {
    const uri = uriOf(level)
    let match: PlaybackLevel | undefined
    if (uri !== undefined) {
      const absolute = LEVEL_URI.exec(uri),
        id = absolute ? absolute[2] : RELATIVE_URI.exec(uri)?.[1]
      if (absolute && sessionId && absolute[1] !== sessionId) return
      match = id === undefined ? undefined : byId.get(id)
      if (
        match &&
        positive(level.width) &&
        positive(level.height) &&
        (level.width !== match.width || level.height !== match.videoHeight)
      )
        match = undefined
    } else if (positive(level.width) && positive(level.height)) {
      const sized = session.filter(
        (candidate) => candidate.width === level.width && candidate.videoHeight === level.height,
      )
      match = sized.length === 1 ? sized[0] : undefined
    }
    if (match) found.push({ level: match, index })
  })
  const reached = new Map<string, number>()
  for (const entry of found) reached.set(entry.level.id, (reached.get(entry.level.id) ?? 0) + 1)
  return found
    .filter((entry) => reached.get(entry.level.id) === 1)
    .map((entry) => ({ id: entry.level.id, height: entry.level.height, index: entry.index }))
    .sort((a, b) => a.height - b.height)
}

/** The engine level of one session level, or undefined when it is not selectable. */
export const engineIndexOf = (levels: readonly FixedQuality[], id: string) =>
  levels.find((level) => level.id === id)?.index

/** The session level the engine is playing at `index`, if it maps exactly. */
export const levelAtIndex = (levels: readonly FixedQuality[], index: number) =>
  index < 0 ? undefined : levels.find((level) => level.index === index)

/**
 * Highest engine index Auto may use under the viewer's cap (nominal height),
 * or -1 when no mapped level fits. Hls.js caps Auto by index and keeps its
 * levels in bitrate order, so a filtered ladder still caps by height here.
 */
export const cappedIndex = (levels: readonly FixedQuality[], cap: number) =>
  levels.reduce((found, level) => (level.height <= cap ? Math.max(found, level.index) : found), -1)

/** Levels the viewer may choose: admitted, mapped and within the Auto cap. */
export function qualityChoices(
  levels: readonly { id: string; height: number }[],
  cap: number | null,
) {
  const offered = levels.filter((level) => cap == null || level.height <= cap)
  return { offered, hidden: levels.length - offered.length }
}

/** One status line: what was asked for and what is actually on screen. */
export function qualityStatus(input: {
  fixed: { id: string; height: number } | null
  playing: { id: string; height: number } | null
  buffering: boolean
}) {
  const { fixed, playing, buffering } = input
  const now = playing ? `${playing.height}p` : null
  let text: string
  if (!fixed) text = now ? `Auto · playing ${now}` : 'Auto · starting'
  else if (playing?.id === fixed.id) text = `${fixed.height}p selected · playing ${now}`
  else
    text = now
      ? `Switching to ${fixed.height}p · still playing ${now}`
      : `Switching to ${fixed.height}p`
  return buffering ? `${text} · buffering` : text
}

export const NATIVE_QUALITY_NOTICE =
  'This browser plays adaptive video with its own quality choice, so fixed qualities are not available here. The quality cap still limits Auto.'
export const SOURCE_QUALITY_NOTICE =
  'Original and Remux play the file’s own resolution. Choose Auto to pick a quality.'
export const capHiddenNotice = (hidden: number, cap: number) =>
  `${hidden === 1 ? 'One higher quality is' : `${hidden} higher qualities are`} hidden by your quality cap (up to ${cap}p).`
export const fixedUnavailableNotice = (height: number) =>
  `${height}p is not available for this playback, so quality returned to Auto.`
export const fixedAboveCapNotice = (height: number, cap: number) =>
  `${height}p is above your new quality cap, so quality returned to Auto (up to ${cap}p).`
