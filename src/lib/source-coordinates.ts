/**
 * Shared, browser-safe contract for reviewed absolute-number and calendar-date
 * source aliases. See docs/source-coordinate-aliases.md.
 *
 * A source coordinate is how ONE reviewed source (a library namespace or a
 * Prowlarr indexer, optionally a `-GROUP` suffix) names ONE episode without a
 * season/episode marker: an absolute number (`Show - 107`) or an air date
 * (`Show 2024-01-05`). Lantern never derives a native episode from such a
 * coordinate. Only an operator-reviewed alias maps it to one existing native
 * episode of the chosen series; there is no default numbering, no absolute
 * order computed from season sizes and no date → season/year inference.
 */

export const SOURCE_COORDINATE_KINDS = ['absolute', 'date'] as const
export type SourceCoordinateKind = (typeof SOURCE_COORDINATE_KINDS)[number]

export const SOURCE_COORDINATE_LIMITS = {
  /** How long a reviewed alias change stays confirmable. */
  previewMinutes: 10,
  /** How long a confirmed review answers a repeated confirmation. */
  replayHours: 24,
  absoluteMax: 9999,
  minYear: 1900,
  maxYear: 2099,
  evidenceMin: 5,
  evidenceMax: 2000,
  /** Alias rows returned per source in the admin context. */
  listed: 500,
  /** Alias-change history entries returned per series. */
  history: 30,
} as const

export type SourceCoordinate = { kind: SourceCoordinateKind; value: string }

/** Proleptic Gregorian check without Date.parse/Date overflow normalisation. */
export function validCalendarDate(year: number, month: number, day: number) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
  if (year < SOURCE_COORDINATE_LIMITS.minYear || year > SOURCE_COORDINATE_LIMITS.maxYear)
    return false
  if (month < 1 || month > 12 || day < 1) return false
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  return day <= days
}

/**
 * The canonical stored value of an operator-entered coordinate, or null.
 * Absolute: a whole number 0–9999 written with digits only (leading zeros are
 * dropped: `007` → `7`). Date: strict ISO `YYYY-MM-DD` of a real calendar day.
 */
export function canonicalCoordinate(kind: SourceCoordinateKind, raw: string): string | null {
  const text = String(raw ?? '').trim()
  if (kind === 'absolute') {
    if (!/^\d{1,4}$/.test(text)) return null
    const value = Number(text)
    return value <= SOURCE_COORDINATE_LIMITS.absoluteMax ? String(value) : null
  }
  if (kind === 'date') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
    if (!match) return null
    return validCalendarDate(Number(match[1]), Number(match[2]), Number(match[3])) ? text : null
  }
  return null
}

export function coordinateLabel(coordinate: SourceCoordinate) {
  return coordinate.kind === 'absolute'
    ? `Absolute episode ${coordinate.value}`
    : `Air date ${coordinate.value}`
}

export type RecognizedCoordinate =
  | { kind: 'none' }
  | { kind: 'coordinate'; coordinate: SourceCoordinate; index: number }
  | { kind: 'ambiguous'; reason: string }

const AMBIGUOUS = {
  combined: 'Combined, ranged or versioned absolute/date numbers need review.',
  multiple: 'Several absolute/date numbers in one name need review.',
  mixed: 'Absolute or date numbering mixed with other numbering needs review.',
  calendar: 'This date is not a real calendar day.',
  pack: 'Batch or complete absolute/date releases need review.',
} as const
export const COORDINATE_REASONS = AMBIGUOUS

/**
 * Conservative recognition of ONE absolute or date coordinate in a filename
 * (without extension) or release title. Supported forms, and nothing else:
 *
 *  - absolute: `<text> - NN`, a space-hyphen-space separator after some text,
 *    2–4 digits, then the end of the name, whitespace, `[` or `(`.
 *    `Show - 07 (1080p)`, `[Group] Show - 107 [ABCD1234]`.
 *    Not: single digits, 5+ digits, 4-digit years 1900–2099, `1080p`/`720i`,
 *    `07v2`, `07.5`, `07-08`, `07 ~ 08`, `07 & 08`, `07+08`, `Show.107`, `E07`.
 *  - date: `YYYY-MM-DD` or `YYYY.MM.DD` (one separator kind), not adjacent to
 *    other digits, year 1900–2099 and a real calendar day.
 *
 * Several coordinates, an absolute and a date together, `batch`/`complete`
 * wording, ranged/versioned numbers or an impossible date are `ambiguous`.
 * Whether a name ALSO has season/episode markers is decided by the caller.
 */
export function recognizeCoordinate(name: string): RecognizedCoordinate {
  const text = String(name ?? '')
  const found: { coordinate: SourceCoordinate; index: number }[] = [],
    dates: [number, number][] = []
  for (const match of text.matchAll(/(?<![0-9])((?:19|20)\d{2})([-.])(\d{2})\2(\d{2})(?![0-9])/g)) {
    const [year, month, day] = [Number(match[1]), Number(match[3]), Number(match[4])]
    if (!validCalendarDate(year, month, day))
      return { kind: 'ambiguous', reason: AMBIGUOUS.calendar }
    if (/^[ ._-]*v\d/i.test(text.slice(match.index! + match[0].length)))
      return { kind: 'ambiguous', reason: AMBIGUOUS.combined }
    found.push({
      coordinate: { kind: 'date', value: `${match[1]}-${match[3]}-${match[4]}` },
      index: match.index!,
    })
    dates.push([match.index!, match.index! + match[0].length])
  }
  for (const match of text.matchAll(/(?<=\S) - (\d+)(?![0-9])/g)) {
    const digits = match[1],
      start = match.index! + 3,
      tail = text.slice(match.index! + match[0].length)
    if (dates.some(([from, to]) => start >= from && start < to)) continue // `Show - 2024-01-05`
    if (/^[pi](?![a-z])/i.test(tail)) continue // a resolution such as 1080p
    if (/^\s*(?:[-~&+,]|and\s|to\s)\s*\d/i.test(tail) || /^v\d/i.test(tail) || /^[.,]\d/.test(tail))
      return { kind: 'ambiguous', reason: AMBIGUOUS.combined }
    if (!/^(?:$|[\s[(])/.test(tail)) continue
    if (digits.length < 2 || digits.length > 4 || /^(?:19|20)\d{2}$/.test(digits)) continue
    found.push({
      coordinate: { kind: 'absolute', value: String(Number(digits)) },
      index: match.index!,
    })
  }
  if (!found.length) return { kind: 'none' }
  if (found.length > 1)
    return {
      kind: 'ambiguous',
      reason:
        new Set(found.map((f) => f.coordinate.kind)).size > 1
          ? AMBIGUOUS.mixed
          : AMBIGUOUS.multiple,
    }
  if (/(?:^|[^a-z])(?:batch|complete)(?:$|[^a-z])/i.test(text))
    return { kind: 'ambiguous', reason: AMBIGUOUS.pack }
  return { kind: 'coordinate', ...found[0] }
}

/** Whether an alias target is a native episode, an explicit do-not-match, or absent. */
export type CoordinateAliasState =
  { state: 'none' } | { state: 'blocked' } | { state: 'mapped'; episode: CoordinateEpisode }

export type CoordinateEpisode = {
  id: string
  season: number
  number: number
  name: string
}

export type CoordinateAlias = SourceCoordinate & {
  /** Null: explicit do-not-match. */
  episodeId: string | null
  evidence: string
  updatedAt: number
}

export type CoordinateSourceSummary = {
  id: string
  name: string
  kind: 'library' | 'prowlarr'
  indexerId: number
  group: string
  mode: 'review' | 'native' | 'aliases'
  revision: string
}

export type CoordinatePreview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  titleId: string
  titleName: string
  source: CoordinateSourceSummary
  coordinate: SourceCoordinate
  current: CoordinateAliasState
  proposed: CoordinateAliasState
  evidence: string
  effects: {
    /** Applies only to files/releases matched after confirmation. */
    futureOnly: true
    /** Files already recorded with this exact coordinate keep their binding. */
    filesWithThisCoordinate: number
    /** Files already bound to the proposed episode (another version may be added later). */
    targetFiles: number
    /** In-progress downloads of this series whose release review must be repeated. */
    pendingDownloads: number
    /** The source pauses all matching until its rule is changed. */
    matchingPaused: boolean
  }
}

export type CoordinateReceipt = {
  changeId: string
  replayed: boolean
  at: number
  titleId: string
  sourceId: string
  coordinate: SourceCoordinate
  from: CoordinateAliasState
  to: CoordinateAliasState
  /** Source revision this change produced. */
  revision: string
  current: {
    /** The alias as stored NOW; may differ from `to` after a later change. */
    state: CoordinateAliasState
    revision: string | null
    superseded: boolean
  }
}

export type CoordinateHistoryEntry = {
  id: string
  at: number
  actorName: string | null
  sourceId: string
  coordinate: SourceCoordinate
  from: CoordinateAliasState
  to: CoordinateAliasState
  evidence: string
}
