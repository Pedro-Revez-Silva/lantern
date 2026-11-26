/**
 * Reviewed multi-episode ranges ("combined episode segments").
 *
 * One previously uncatalogued physical file in a configured series or mixed
 * library is registered, after explicit administrator review, as two to eight
 * immutable, ordered, nonoverlapping half-open ranges `[start, end)` of as
 * many distinct existing episodes of one existing series. Lantern never
 * infers the episodes, numbers or boundaries from the filename, the running
 * time or each other. The combined
 * file itself is never a whole-file playable version: it plays only through a
 * bounded Auto session of one reviewed range, on an episode-relative clock.
 *
 * No DTO here carries a filesystem path for viewers. Administrator navigation
 * DTOs carry library-relative names only. See docs/combined-episode-segments.md.
 */

import type { CombinedConversionSummary } from './combined-conversion.ts'

export const COMBINED_LIMITS = {
  /** A review (and its candidate token) stays confirmable this long. */
  previewMinutes: 10,
  /** A confirmed review answers repeated confirmation requests this long. */
  replayHours: 24,
  /** Directory entries per page. */
  pageEntries: 100,
  /** Maximum navigation depth below a library root. */
  depth: 16,
  /** Open navigation/candidate tokens per administrator profile. */
  tokens: 200,
  /** Pending reviews across the server. */
  pendingReviews: 50,
  evidenceLength: 200,
  /** Video packets inspected per candidate (about 2.3 hours at 24 fps). */
  maxFrames: 200000,
  /** Reviewed ranges (episodes) per registered file. */
  minRanges: 2,
  maxRanges: 8,
} as const

/** Review wording for the supported embedded bitmap formats. */
export const SEGMENT_PGS_NOTICE =
  'PGS and DVD captions can be burned into each episode in Auto (All or Forced only). DVB captions support All only. Captions stay inside that episode’s reviewed frames.'
/** Reasons shown on web and Samsung, also enforced by the server. */
export const SEGMENT_MODE_REASON =
  'Reviewed episode ranges play in Auto only: Original and Remux would expose the whole combined file.'
export const SEGMENT_EVIDENCE_NOTICE =
  'Caption checks are not available for reviewed episode ranges. Checks of the whole combined file do not describe this episode’s timing.'
export const SEGMENT_UNSUPPORTED_CLIENT =
  'This episode plays from a reviewed range of a combined file, which this server or app version cannot open.'

export type PlayableKind = 'file' | 'segment' | 'parts'
/**
 * What an episode (or a film) plays by default. `fileId` is always the real
 * physical catalogue file; `segmentId` is set for a reviewed range only.
 * `duration` is the item's own duration (a segment's relative duration).
 */
export type Playable = {
  kind: PlayableKind
  fileId: string
  segmentId: string | null
  /**
   * A reviewed multipart episode (docs/episode-parts.md): `fileId` is then only
   * its first member's catalogue id, which never opens alone.
   */
  partsId?: string | null
  versionKey: string
  duration: number
}
export const fileVersionKey = (fileId: string) => `file:${fileId}`
export const segmentVersionKey = (segmentId: string) => `segment:${segmentId}`
/** True when the item has a valid whole file or a valid reviewed range. */
export const isPlayable = (item: { fileId: string | null; playable?: Playable | null }) =>
  Boolean(item.fileId || item.playable)

/** Seconds as `h:mm:ss.mmm` (or `m:ss.mmm`) for reviewed boundaries. */
export function preciseClock(seconds: number) {
  const ms = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000)),
    h = Math.floor(ms / 3600000),
    m = Math.floor((ms % 3600000) / 60000),
    s = Math.floor((ms % 60000) / 1000),
    rest = String(ms % 1000).padStart(3, '0')
  return h
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${rest}`
    : `${m}:${String(s).padStart(2, '0')}.${rest}`
}
/**
 * Parses an operator-entered source time: seconds (`95.5`), `m:ss(.fff)` or
 * `h:mm:ss(.fff)`. Returns null for anything else; never guesses.
 */
export function parseClock(value: string): number | null {
  const text = value.trim()
  if (!text || text.length > 20) return null
  if (/^\d+(\.\d{1,6})?$/.test(text)) return Number(text)
  const m = /^(?:(\d+):)?([0-5]?\d):([0-5]\d(?:\.\d{1,6})?)$/.exec(text)
  if (!m) return null
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3])
}
/** Path-free qualifier shown beside a version name. */
export function segmentRangeLabel(start: number, end: number) {
  return `Reviewed episode range ${preciseClock(start)}–${preciseClock(end)} of a combined file`
}

export type CombinedLibrary = { id: string; name: string; kind: 'series' | 'mixed'; root: string }
export type CombinedEntryStatus =
  'candidate' | 'catalogued' | 'registered' | 'linked' | 'unsupported'
export type CombinedDirectoryEntry =
  | { kind: 'directory'; name: string; token: string }
  | {
      kind: 'video'
      name: string
      /** Present only for a selectable candidate. */
      token: string | null
      /**
       * Present only for a `catalogued` file with exactly one catalogue
       * record: opens the separate reviewed conversion
       * (`manage/combined-episodes/conversions/:token`), which checks eligibility.
       */
      conversionToken?: string | null
      status: CombinedEntryStatus
      reason: string | null
      sizeBytes: number
    }
export type CombinedDirectoryPage = {
  library: { id: string; name: string }
  /** Library-relative folder for administrators; never an absolute path. */
  folder: string
  parent: string | null
  entries: CombinedDirectoryEntry[]
  /** Opaque cursor for the next page, or null. */
  next: string | null
  expiresAt: number
}
export type CombinedAudioTrack = {
  index: number
  language: string
  label: string
  codec: string
}
export type CombinedCandidateFacts = {
  candidateId: string
  name: string
  libraryName: string
  sizeBytes: number
  /** Container duration on the source clock (seconds). */
  duration: number
  frameRate: string
  frames: number
  width: number
  height: number
  videoCodec: string
  audio: CombinedAudioTrack[]
  textCaptions: number
  sidecarCaptions: number
  bitmapCaptions: number
  expiresAt: number
}
export type CombinedRangeInput = { episodeId: string; start: number; end: number }
export type CombinedEpisodeRef = {
  episodeId: string
  season: number
  number: number
  name: string
}
export type CombinedReviewedRange = CombinedEpisodeRef & {
  /** 1..n in source order. */
  ordinal: number
  requested: { start: number; end: number }
  /** Exact decoded frames: [firstFrame, endFrame) on the source clock. */
  effective: { start: number; end: number; firstFrame: number; endFrame: number }
  /** The episode's own duration (seconds). */
  duration: number
}
export type CombinedExcludedPart = {
  kind: 'head' | 'gap' | 'tail'
  /** Ordinal of the range this part follows (null for the head). */
  after: number | null
  start: number
  end: number
  firstFrame: number
  endFrame: number
}
export type CombinedPreview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  title: { id: string; name: string }
  candidate: CombinedCandidateFacts
  /** 2–8 ranges in source order. */
  ranges: CombinedReviewedRange[]
  /**
   * Every part of the source no episode plays, in source order: the head
   * before the first range, each gap after range `after` (adjacent ranges have
   * none) and the tail after the last range. Frames are [firstFrame, endFrame).
   */
  excluded: CombinedExcludedPart[]
  captions: { text: number; sidecars: number; bitmap: number }
  evidence: string | null
}
export type CombinedReceipt = {
  setId: string
  fileId: string
  replayed: boolean
  at: number
  title: { id: string; name: string } | null
  segments: { segmentId: string; ordinal: number; episodeId: string }[]
  available: boolean
}
export type CombinedRegistrationSegment = CombinedEpisodeRef & {
  segmentId: string
  ordinal: number
  start: number
  end: number
  duration: number
}
export type CombinedRegistration = {
  setId: string
  fileId: string
  available: boolean
  unavailable: 'missing' | 'replaced' | 'library' | 'download' | null
  at: number
  actorName: string | null
  name: string
  sourceDuration: number
  evidence: string | null
  segments: CombinedRegistrationSegment[]
  /** Set when an already catalogued whole file was converted (combined-conversion.ts). */
  conversion?: CombinedConversionSummary | null
}
export type CombinedTitleRegistrations = {
  titleId: string
  titleName: string
  kind: 'movie' | 'series'
  registrations: CombinedRegistration[]
}

export const UNAVAILABLE_TEXT: Record<NonNullable<CombinedRegistration['unavailable']>, string> = {
  missing:
    'Unavailable: the combined file is missing, moved or renamed. Relocation review is not supported yet.',
  replaced:
    'Unavailable: the combined file changed on disk since review. Changed bytes are never re-attested.',
  library: 'Unavailable: its library is offline, changed or invalid.',
  download:
    'Unavailable: its download folder is offline or its download-root mapping changed since import.',
}
