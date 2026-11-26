// Browser-safe guide episode/repeat evidence and the recurring-rule airing
// policy. Everything here describes what a programme guide ASSERTS about one
// broadcast. None of it is verified media, series or episode identity.
//
// XMLTV semantics follow the official DTD (github.com/XMLTV/xmltv, xmltv.dtd):
// - <new/> is EMPTY: "the first screened programme from a new show that has
//   never been shown on television before". It is the only positive newness
//   label Lantern accepts.
// - <previously-shown/> means the programme was shown before. Its ABSENCE "does
//   not say for certain that the programme is brand new", so absence is unknown.
// - <premiere> "doesn't have a clear meaning" (it may mark the first showing of
//   a new run of an old film), so it is shown as a label but never counts as new.
// - episode-num system="xmltv_ns" is "season.episode.part", each zero-based,
//   each optionally "index/total", any part may be omitted and spaces are
//   insignificant. The default system is "onscreen": free text copied from the
//   credits, displayed but never parsed into numbers.
// This file must not import server code.

export type GuideNewness =
  /** The guide carries a well-formed <new/> and no repeat label. */
  | 'new'
  /** The guide carries <previously-shown> and no <new/>. */
  | 'repeat'
  /** The guide carries both, or a malformed new label next to a repeat label. */
  | 'conflicting'
  /** Nothing usable: absent, malformed or unsupported labels. Never treated as new. */
  | 'unknown'

/** One-based display numbers derived from a well-formed xmltv_ns value. */
export type GuideCoordinates = {
  status:
    | 'absent'
    /** Every xmltv_ns value is well-formed and they agree. */
    | 'listed'
    /** Several xmltv_ns values disagree, or one is malformed next to a valid one. */
    | 'conflicting'
    /** Present but not understood (wrong field count, non-numeric, index ≥ total…). */
    | 'invalid'
  season: number | null
  seasonTotal: number | null
  episode: number | null
  episodeTotal: number | null
  part: number | null
  partTotal: number | null
}

/**
 * Public, browser-safe guide labels for one broadcast. They are the guide
 * provider's assertions, not verified identity. Hidden (null) whenever the
 * programme is restricted for the viewer.
 */
export type GuideEpisodeLabel = {
  newness: GuideNewness
  /** The guide shows a premiere label. Its meaning varies by channel; never counts as new. */
  premiere: boolean
  coordinates: GuideCoordinates
  /** Bounded "onscreen" episode text from the guide, e.g. "S01E05", or null. */
  onScreen: string | null
}

export const guideIdentifierSystems = [
  'dd_progid',
  'thetvdb.com',
  'themoviedb.org',
  'imdb.com',
] as const
export type GuideIdentifierSystem = (typeof guideIdentifierSystems)[number]

/** Server-side evidence. Provider identifiers and notes never leave the server. */
export type GuideEpisodeEvidence = GuideEpisodeLabel & {
  identifiers: { system: GuideIdentifierSystem; value: string }[]
  /** episode-num values with an unsupported system or a malformed supported value. */
  unsupported: number
  /** Bounded internal codes such as "malformed-new"; never shown to viewers. */
  notes: string[]
}

export const guideEvidenceLimits = {
  episodeNumbers: 16,
  episodeNumberLength: 200,
  identifiers: 8,
  onScreenLength: 32,
  /** Five digits keeps year-style season numbers while bounding storage and display. */
  numberDigits: 5,
} as const

const emptyCoordinates = (): GuideCoordinates => ({
  status: 'absent',
  season: null,
  seasonTotal: null,
  episode: null,
  episodeTotal: null,
  part: null,
  partTotal: null,
})

/**
 * Parses one xmltv_ns value. Returns null when it is not well-formed: exactly
 * three dot-separated fields (any may be empty), each "index" or "index/total"
 * with zero-based index < total. Spaces are ignored, as the DTD allows.
 */
export function parseXmltvNs(text: string): Omit<GuideCoordinates, 'status'> | null {
  const compact = text.replace(/\s+/gu, '')
  if (!compact || compact.length > 40) return null
  const fields = compact.split('.')
  if (fields.length !== 3) return null
  const digits = guideEvidenceLimits.numberDigits
  const pattern = new RegExp(`^(\\d{1,${digits}})(?:/(\\d{1,${digits}}))?$`)
  const parsed: [number | null, number | null][] = []
  for (const field of fields) {
    if (field === '') {
      parsed.push([null, null])
      continue
    }
    const m = pattern.exec(field)
    if (!m) return null
    const index = Number(m[1]),
      total = m[2] === undefined ? null : Number(m[2])
    if (total !== null && (total < 1 || index >= total)) return null
    parsed.push([index + 1, total])
  }
  return {
    season: parsed[0][0],
    seasonTotal: parsed[0][1],
    episode: parsed[1][0],
    episodeTotal: parsed[1][1],
    part: parsed[2][0],
    partTotal: parsed[2][1],
  }
}

/** Format checks for provider identifier systems; anything else is unsupported. */
const identifierPatterns: Record<GuideIdentifierSystem, RegExp> = {
  // Schedules Direct / DataDirect programme IDs, with or without the dot.
  dd_progid: /^(?:EP|SH|MV|SP)\d{8}\.?\d{4}$/,
  // Systems the DTD lists for common metadatabases (proposed in 2013).
  'thetvdb.com': /^(?:series|episode)\/\d{1,10}$/,
  'themoviedb.org': /^movie\/\d{1,10}$/,
  'imdb.com': /^title\/tt\d{7,10}$/,
}

const safeOnScreen = (value: string) => {
  const text = value.normalize('NFKC').replace(/\s+/gu, ' ').trim()
  return text.length >= 1 &&
    text.length <= guideEvidenceLimits.onScreenLength &&
    !text.includes('://') &&
    /^[\p{L}\p{N} .,:;#/()'’+&-]+$/u.test(text)
    ? text
    : null
}

/**
 * Raw XMLTV evidence elements for one programme, already reduced to strings by
 * the parser. `present` flags distinguish an empty element from a missing one.
 */
export type RawGuideEvidence = {
  episodeNumbers: { system: string; text: string }[]
  /** Number of episode-num elements before bounding. */
  episodeNumberCount: number
  /** Each <new> occurrence: true when it is EMPTY (no attributes, children or text). */
  newLabels: boolean[]
  /** Each <previously-shown> occurrence: true when it is EMPTY apart from attributes. */
  repeatLabels: boolean[]
  premiere: boolean
}

/** Builds bounded evidence. Returns null when the programme carries none of these fields. */
export function guideEvidence(raw: RawGuideEvidence): GuideEpisodeEvidence | null {
  if (!raw.episodeNumberCount && !raw.newLabels.length && !raw.repeatLabels.length && !raw.premiere)
    return null
  const notes = new Set<string>()
  const coordinates = emptyCoordinates()
  const identifiers: GuideEpisodeEvidence['identifiers'] = []
  let unsupported = 0,
    onScreen: string | null = null,
    onScreenConflict = false
  const tooMany = raw.episodeNumberCount > guideEvidenceLimits.episodeNumbers
  if (tooMany) {
    notes.add('too-many-episode-numbers')
    coordinates.status = 'invalid'
    unsupported = raw.episodeNumberCount
  } else {
    const valid: Omit<GuideCoordinates, 'status'>[] = []
    let invalid = 0
    for (const { system: rawSystem, text } of raw.episodeNumbers) {
      // The DTD's default system is "onscreen".
      const system = rawSystem.trim() || 'onscreen'
      if (text.length > guideEvidenceLimits.episodeNumberLength) {
        unsupported++
        notes.add('long-episode-number')
        if (system === 'xmltv_ns') invalid++
        continue
      }
      if (system === 'xmltv_ns') {
        const parsed = parseXmltvNs(text)
        if (parsed) valid.push(parsed)
        else invalid++
      } else if (system === 'onscreen') {
        const label = safeOnScreen(text)
        if (!label) notes.add('unsupported-onscreen')
        else if (onScreen && onScreen !== label) onScreenConflict = true
        else onScreen = label
      } else if ((guideIdentifierSystems as readonly string[]).includes(system)) {
        const value = text.trim()
        if (identifierPatterns[system as GuideIdentifierSystem].test(value)) {
          if (
            identifiers.length < guideEvidenceLimits.identifiers &&
            !identifiers.some((i) => i.system === system && i.value === value)
          )
            identifiers.push({ system: system as GuideIdentifierSystem, value })
        } else {
          unsupported++
          notes.add('malformed-identifier')
        }
      } else unsupported++
    }
    const distinct = new Set(valid.map((v) => JSON.stringify(v)))
    if (valid.length && distinct.size === 1 && !invalid) {
      Object.assign(coordinates, valid[0], { status: 'listed' })
      if (Object.values(valid[0]).every((v) => v === null)) coordinates.status = 'absent'
    } else if (valid.length) coordinates.status = 'conflicting'
    else if (invalid) coordinates.status = 'invalid'
    if (onScreenConflict) {
      onScreen = null
      notes.add('conflicting-onscreen')
    }
  }
  const wellFormedNew = raw.newLabels.some(Boolean),
    malformedNew = raw.newLabels.some((v) => !v),
    repeat = raw.repeatLabels.length > 0
  if (malformedNew) notes.add('malformed-new')
  if (raw.repeatLabels.some((v) => !v)) notes.add('malformed-previously-shown')
  const newness: GuideNewness =
    repeat && (wellFormedNew || malformedNew)
      ? 'conflicting'
      : wellFormedNew && !malformedNew
        ? 'new'
        : repeat
          ? 'repeat'
          : 'unknown'
  return {
    newness,
    premiere: raw.premiere,
    coordinates,
    onScreen,
    identifiers,
    unsupported,
    notes: [...notes].slice(0, 8),
  }
}

/** The safe subset a viewer may see. */
export const guideEpisodeLabel = (
  evidence: GuideEpisodeEvidence | null,
): GuideEpisodeLabel | null =>
  evidence
    ? {
        newness: evidence.newness,
        premiere: evidence.premiere,
        coordinates: { ...evidence.coordinates },
        onScreen: evidence.onScreen,
      }
    : null

/** Short, source-attributed text such as "S2 E5 of 12 · Guide: new". Empty when nothing to say. */
export function guideEpisodeText(label: GuideEpisodeLabel | null | undefined) {
  if (!label) return ''
  const parts: string[] = []
  const c = label.coordinates
  if (c.status === 'listed') {
    const number: string[] = []
    if (c.season != null) number.push(`S${c.season}`)
    if (c.episode != null)
      number.push(`E${c.episode}${c.episodeTotal != null ? ` of ${c.episodeTotal}` : ''}`)
    if (c.part != null && c.partTotal !== 1)
      number.push(`Part ${c.part}${c.partTotal != null ? ` of ${c.partTotal}` : ''}`)
    if (number.length) parts.push(number.join(' '))
  } else if (label.onScreen) parts.push(label.onScreen)
  const flag =
    label.newness === 'new'
      ? 'Guide: new'
      : label.newness === 'repeat'
        ? 'Guide: repeat'
        : label.newness === 'conflicting'
          ? 'Guide: new/repeat labels conflict'
          : ''
  if (flag) parts.push(flag)
  if (label.premiere) parts.push('Guide: premiere')
  return parts.join(' · ')
}

// ---------------------------------------------------------- airing policy

export const dvrRuleAiringPolicies = ['all-airings', 'guide-new-only'] as const
/**
 * Which exact-title airings a recurring rule schedules.
 * - all-airings: every matching airing, including repeats (the default).
 * - guide-new-only: only airings the guide explicitly labels new (<new/>) with
 *   no repeat label. Unknown, conflicting and repeat airings are skipped.
 */
export type DvrRuleAiringPolicy = (typeof dvrRuleAiringPolicies)[number]
export const defaultAiringPolicy: DvrRuleAiringPolicy = 'all-airings'
export const isDvrRuleAiringPolicy = (value: unknown): value is DvrRuleAiringPolicy =>
  typeof value === 'string' && (dvrRuleAiringPolicies as readonly string[]).includes(value)
export const airingPolicyLabel: Record<DvrRuleAiringPolicy, string> = {
  'all-airings': 'All matching airings',
  'guide-new-only': 'Only guide-labelled new broadcasts',
}
export const airingPolicyExplanation: Record<DvrRuleAiringPolicy, string> = {
  'all-airings':
    'Every future airing with this exact title on this channel is scheduled, including repeats.',
  'guide-new-only':
    'Only airings the programme guide explicitly labels as new, with no repeat label, are scheduled. Airings the guide marks as repeats, labels inconsistently or does not label at all are skipped, so this depends on the provider’s guide data. Many guides never label new airings. Lantern does not verify episodes, match renamed episodes or promise a complete series.',
}

/** Readable, bounded skip reasons; viewer-facing and free of titles or identifiers. */
export const guideSkipReasons = {
  unknown: 'The guide does not label this airing as new.',
  repeat: 'The guide labels this airing as a repeat.',
  conflicting: 'The guide’s new and repeat labels for this airing conflict.',
  source: 'This airing’s guide labels are not from the channel’s current guide source.',
  missing: 'The guide no longer lists this airing.',
  unavailable: 'The channel guide is unavailable, so this airing’s guide labels cannot be checked.',
} as const
export const guideSkipMessages = new Set<string>(Object.values(guideSkipReasons))

/**
 * New-only eligibility for one broadcast. Only a positive, uncontradicted
 * guide label qualifies; missing data is never treated as new.
 */
export function guideNewEligibility(
  newness: GuideNewness | null | undefined,
): { eligible: true } | { eligible: false; reason: string } {
  if (newness === 'new') return { eligible: true }
  if (newness === 'repeat') return { eligible: false, reason: guideSkipReasons.repeat }
  if (newness === 'conflicting') return { eligible: false, reason: guideSkipReasons.conflicting }
  return { eligible: false, reason: guideSkipReasons.unknown }
}
