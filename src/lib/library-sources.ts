// Read-only library contracts shared by the server and the web client. These
// DTOs never carry filesystem paths, provider settings or credentials: library
// folders are operator configuration, not user input.

export type LibraryKind = 'movies' | 'series' | 'mixed'
export const LIBRARY_KINDS: readonly LibraryKind[] = ['movies', 'series', 'mixed']
/** Stable operator-chosen identifier, safe to use in URLs and filters. */
export const LIBRARY_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
/** Identifier of the compatibility library created from LANTERN_MEDIA_ROOT. */
export const LEGACY_LIBRARY_ID = 'media'

/** Outcome of the most recent scan of one library. */
export type LibraryScanState =
  | 'never-scanned'
  | 'ready'
  | 'offline'
  | 'failed'
  | 'interrupted'
  /** Configuration problem: overlaps another library, downloads, caches or recordings. */
  | 'invalid'
  /** Files remain catalogued under a library id that is no longer configured. */
  | 'unconfigured'

export type LibrarySource = {
  id: string
  name: string
  kind: LibraryKind
  /** True for the compatibility library derived from LANTERN_MEDIA_ROOT. */
  legacy: boolean
  /** Live reachability: configured, valid and its folder resolves to a directory now. */
  available: boolean
  state: LibraryScanState
  /** Operator-facing explanation. Never contains filesystem paths. */
  message: string | null
  lastScan: string | null
  lastSuccess: string | null
  /** Present catalogue files that belong to this library. */
  files: number
  titles: number
  /** Present files whose container was readable by ffprobe (not a codec/playability check). */
  probed: number
  /** Present files ffprobe could not read; they remain listed by filename semantics. */
  unprobed: number
  /** Files skipped by the last successful scan because they did not fit the library kind. */
  skipped: number
}

export type LibrarySourcesStatus = {
  libraries: LibrarySource[]
  /** Set when LANTERN_LIBRARIES is malformed; configured libraries then fail closed. */
  configurationError: string | null
  /** Present library files catalogued before library membership existed; assigned on next scan. */
  unassignedFiles: number
}

export type LibraryScanOutcome = {
  id: string
  name: string
  state: Exclude<LibraryScanState, 'never-scanned' | 'unconfigured'>
  message: string | null
  /** Files catalogued by this scan. */
  files: number
  titles: number
  /** Files ffprobe inspected during this scan. */
  probed: number
  /** Files whose earlier successful probe was reused because size/mtime/identity were unchanged. */
  reused: number
  /** Files ffprobe could not read during this scan. */
  unprobed: number
  skipped: number
  /** Files of this library marked missing by this scan. */
  missing: number
}

export type LibraryScanResult = {
  files: number
  titles: number
  libraries: LibraryScanOutcome[]
}
