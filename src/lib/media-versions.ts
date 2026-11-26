/**
 * Alternate files ("versions") of one movie or one episode.
 *
 * A version is an existing catalogue file row. Lantern never infers an edition
 * from a filename: a version only carries a name when an operator reviewed it
 * and saved a label. Unlabelled versions are numbered by their stable catalogue
 * order. No DTO here carries a filesystem path, a library folder or a provider
 * secret.
 */

export const MEDIA_EDITIONS = [
  'theatrical',
  'extended',
  'directors-cut',
  'unrated',
  'remastered',
  'special',
  'other',
] as const
export type MediaEdition = (typeof MEDIA_EDITIONS)[number]
export const EDITION_NAMES: Record<MediaEdition, string> = {
  theatrical: 'Theatrical',
  extended: 'Extended',
  'directors-cut': 'Director’s cut',
  unrated: 'Unrated',
  remastered: 'Remastered',
  special: 'Special edition',
  other: 'Other edition',
}

export type MediaVersionSubtitle = { id: string; language: string; label: string }

/**
 * Where a version's resume position comes from.
 * - `version`: progress saved while this exact file was playing.
 * - `legacy`: the item's ordinary progress, written by a version-unaware client
 *   (or before versions existed). Version-unaware clients always play the
 *   default file, so this basis is only ever reported for the default file.
 * - `none`: no position recorded for this file. Start from the beginning.
 */
export type MediaVersionResumeBasis = 'version' | 'legacy' | 'none'
export type MediaVersionResume = {
  position: number
  duration: number
  completed: boolean
  basis: MediaVersionResumeBasis
}

export type MediaVersion = {
  /** The physical catalogue file (for a reviewed range: the combined file). */
  fileId: string
  /**
   * `file`: a whole file. `segment`: one reviewed range of a combined file.
   * `parts`: one episode joined from reviewed ordered files (docs/episode-parts.md);
   * `fileId` is then only its first member, which never opens alone.
   */
  sourceKind?: 'file' | 'segment' | 'parts'
  segmentId?: string | null
  partsId?: string | null
  /** Contract, member count and membership digest of a multipart source. */
  parts?: import('./episode-parts').PartsVersionFacts | null
  /** Unique version identity (`file:<id>` or `segment:<id>`). Clients key state by it. */
  versionKey?: string
  /** Playback modes this version may use; a reviewed range allows Auto only. */
  allowedModes?: ('auto' | 'direct' | 'remux')[]
  /** Reviewed source-clock bounds of a range; null for a whole file. */
  range?: { start: number; end: number } | null
  /** Whole combined-file size of a range (never the episode's own bytes). */
  containerSizeBytes?: number | null
  /** 1-based catalogue order among the currently available versions. */
  ordinal: number
  /** Operator-reviewed name, or null when nobody has reviewed this file. */
  label: string | null
  edition: MediaEdition | null
  note: string | null
  reviewed: boolean
  /** `label`, else the edition name, else `Version <ordinal>`. Never a filename. */
  displayName: string
  /** The file ordinary Title/Episode DTOs and version-unaware clients play. */
  isDefault: boolean
  /** The version this profile last watched (or the default). */
  selected: boolean
  /** Library probe duration in seconds; 0 when unknown. */
  duration: number
  resolution: string | null
  /** Container family derived from the stored MIME type, e.g. `MP4`. */
  container: string
  sizeBytes: number | null
  origin: 'library' | 'download' | 'demo' | 'other'
  /** Operator display name of the library, never its folder. */
  libraryName: string | null
  /** Readable sidecar subtitles that belong to this file only. */
  subtitles: MediaVersionSubtitle[]
  resume: MediaVersionResume
}

export type MediaVersionList = {
  titleId: string
  episodeId: string | null
  itemId: string
  versions: MediaVersion[]
  /** Whole-file default/selection only: null when it is a reviewed range. */
  defaultFileId: string | null
  selectedFileId: string | null
  defaultVersionKey?: string | null
  selectedVersionKey?: string | null
  /** True when the last-watched version is no longer available for this item. */
  selectionUnavailable: boolean
}

export type MediaVersionEvent = {
  action: 'label' | 'clear'
  before: { label: string | null; edition: MediaEdition | null; note: string | null }
  after: { label: string | null; edition: MediaEdition | null; note: string | null }
  actorName: string | null
  at: number
}
export type MediaVersionAdminFile = {
  fileId: string
  /** Ordinal shown to viewers, or null while the file is unavailable. */
  ordinal: number | null
  available: boolean
  isDefault: boolean
  label: string | null
  edition: MediaEdition | null
  note: string | null
  /** Optimistic-concurrency token for label edits. 0 means never labelled. */
  revision: number
  labelledBy: string | null
  labelledAt: number | null
  duration: number
  resolution: string | null
  container: string
  sizeBytes: number | null
  origin: MediaVersion['origin']
  libraryName: string | null
  subtitles: number
  history: MediaVersionEvent[]
  /** Set when this file is one reviewed part of a joined episode (never a version alone). */
  parts?: { partsId: string; ordinal: number; count: number } | null
}
export type MediaVersionAdminItem = {
  episodeId: string | null
  season: number | null
  number: number | null
  name: string
  files: MediaVersionAdminFile[]
}
export type MediaVersionAdmin = {
  titleId: string
  titleName: string
  kind: 'movie' | 'series'
  items: MediaVersionAdminItem[]
}

export type MediaVersionLabelInput = {
  label: string | null
  edition: MediaEdition | null
  note?: string | null
  expectedRevision: number
}

export const VERSION_TIMING_NOTICE =
  'Different editions can have different running times, scene order and timing, so Lantern never carries a position from one version to another.'

export function editionName(edition: MediaEdition | null | undefined) {
  return edition ? EDITION_NAMES[edition] : null
}
export function versionDisplayName(
  label: string | null,
  edition: MediaEdition | null,
  ordinal: number,
) {
  return label || editionName(edition) || `Version ${ordinal}`
}

function clockLabel(seconds: number) {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0)),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60),
    r = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}
export { clockLabel as versionClock }

/** One-line, path-free description for pickers: `Director’s cut · 1080p · 2:14:05 · MP4`. */
/** The key clients use for a version; older servers send no key. */
export const versionKeyOf = (version: Pick<MediaVersion, 'fileId' | 'versionKey'>) =>
  version.versionKey ?? `file:${version.fileId}`
/**
 * Picker value of a version: the file id for a whole file (unchanged from
 * before ranges existed), the version key for a reviewed range.
 */
export const versionChoice = (
  version: Pick<MediaVersion, 'fileId' | 'segmentId' | 'versionKey' | 'partsId'>,
) => (version.segmentId || version.partsId ? versionKeyOf(version) : version.fileId)
export function versionSummary(version: MediaVersion) {
  return [
    version.displayName,
    version.sourceKind === 'segment' ? 'Reviewed episode range' : null,
    version.sourceKind === 'parts' && version.parts
      ? `Joined from ${version.parts.count} files`
      : null,
    version.resolution,
    version.duration > 0 ? clockLabel(version.duration) : null,
    version.container,
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * Safe resume point for a version. Only a position recorded for this exact
 * file (or the legacy item position of the default file) is offered; completed
 * versions replay from zero. Never derived from another version's timeline.
 */
export function versionResumePoint(
  version: Pick<MediaVersion, 'resume'>,
  local?: { position: number; duration: number; completed: boolean },
) {
  const source =
    local ?? (version.resume.basis === 'none' ? null : (version.resume as MediaVersionResume))
  // Same rule as ordinary resume: a completed item replays, otherwise resume
  // exactly where this file stopped (players clamp to the file's duration).
  if (!source || source.completed) return 0
  return Math.max(0, source.position)
}

/** Explicit copy shown before a version switch, shared by web and TV clients. */
export function versionSwitchPrompt(
  from: Pick<MediaVersion, 'displayName'>,
  to: MediaVersion,
  currentPosition: number,
  resumeAt: number,
) {
  return {
    heading: `Switch to ${to.displayName}?`,
    body: `${VERSION_TIMING_NOTICE} Your place in ${from.displayName}${
      currentPosition > 0 ? ` (${clockLabel(currentPosition)})` : ''
    } stays saved for that version.`,
    resume: resumeAt > 0 ? `Resume ${to.displayName} at ${clockLabel(resumeAt)}` : null,
    restart: `Start ${to.displayName} from the beginning`,
    cancel: `Keep watching ${from.displayName}`,
  }
}
