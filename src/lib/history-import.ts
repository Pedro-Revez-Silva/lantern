/**
 * Viewing-history migration contracts shared by the server, web client and tests.
 *
 * The server accepts two upload shapes (see docs/history-import.md):
 * - `lantern.history-snapshot.v1`: a precisely documented normalized snapshot.
 * - A Jellyfin `/Users/{userId}/Items` page (`{ Items, TotalRecordCount }`) that
 *   includes `ProviderIds` and the default per-user `UserData`.
 * Neither shape may contain authentication responses, tokens or passwords.
 */
export const HISTORY_SNAPSHOT_FORMAT = 'lantern.history-snapshot.v1'
/** Upload body limit (bytes, UTF-8). Larger libraries are imported page by page. */
export const HISTORY_IMPORT_MAX_BYTES = 4 * 1024 * 1024
/** Maximum source items per upload. */
export const HISTORY_IMPORT_MAX_ITEMS = 5000
/** Review/commit body limit (bytes, UTF-8). */
export const HISTORY_DECISIONS_MAX_BYTES = 512 * 1024
/** A preview is bound to its digest and expires after this many milliseconds. */
export const HISTORY_PREVIEW_TTL_MS = 30 * 60 * 1000

export type HistoryImportStatus =
  /** Will be applied on commit. */
  | 'ready'
  /** Lantern already holds this state (natively or from an earlier import). */
  | 'already'
  /** Lantern holds different native state; it is kept unless explicitly overridden. */
  | 'conflict'
  /** The series is identified but the episode needs an explicit reviewed mapping. */
  | 'review'
  /** No visible Lantern title has a stable provider identity for this entry. */
  | 'unmatched'
  /** The identity resolves to several Lantern items, or several entries target one item. */
  | 'ambiguous'
  /** Source values failed validation (times, ticks, duplicates). */
  | 'invalid'
  /** Nothing safely importable (for example episode favourites or unknown runtime). */
  | 'skipped'

export type HistoryImportEntry = {
  /** Opaque per-preview reference. Raw source identifiers and paths are never returned. */
  ref: string
  kind: 'progress' | 'favorite'
  sourceType: 'movie' | 'series' | 'episode'
  sourceName: string
  sourceSeriesName: string | null
  sourceSeason: number | null
  sourceEpisode: number | null
  status: HistoryImportStatus
  reason: string
  /** Only present when the target is visible to the active profile. */
  target: {
    titleId: string
    titleName: string
    episodeId: string | null
    season: number | null
    episode: number | null
    episodeName: string | null
  } | null
  /** Visible matched series, offered for an explicit episode mapping on review entries. */
  seriesTitleId: string | null
  source: {
    completed: boolean
    positionSeconds: number
    durationSeconds: number
    playCount: number
    /** The actual last-played time reported by the source, never the import time. */
    lastPlayedAt: string | null
    favorite: boolean
  }
  /** The active profile's own current Lantern state for the target. */
  native: { completed: boolean; positionSeconds: number; updatedAt: string } | null
  /** A conflict may be overridden only when the source state is known to be newer. */
  overridable: boolean
  overridden: boolean
  /** A reviewed episode mapping (from this preview or a previous import) is applied. */
  mapped: boolean
}

export type HistoryImportSummary = Record<HistoryImportStatus, number> & {
  /** Source items with no importable user state or unsupported item types. */
  ignored: number
}

export type HistoryImportPreview = {
  id: string
  digest: string
  state: 'pending' | 'committed' | 'expired' | 'superseded'
  expiresAt: number
  createdAt: number
  source: {
    format: 'lantern' | 'jellyfin'
    label: string
    exportedAt: string | null
    /** The upload is one page of a larger export (TotalRecordCount > Items.length). */
    partial: boolean
    items: number
  }
  /** `new` requires explicit confirmation; `blocked` means another source user is linked. */
  binding: 'new' | 'bound' | 'blocked'
  summary: HistoryImportSummary
  entries: HistoryImportEntry[]
  importId: string | null
}

export type HistoryImportResult = {
  importId: string
  previewId: string
  importedAt: number
  duplicate: boolean
  applied: { progress: number; favorites: number }
  kept: number
  summary: HistoryImportSummary
}

export type HistoryImportRecord = {
  kind: 'progress' | 'favorite'
  titleId: string
  titleName: string
  episodeName: string | null
  season: number | null
  episode: number | null
  completed: boolean | null
  positionSeconds: number | null
  sourceLastPlayedAt: string | null
  importedAt: number
}

export type HistoryImportOverview = {
  bindings: { ref: string; label: string; linkedAt: number }[]
  pending: { id: string; expiresAt: number } | null
  imports: {
    id: string
    importedAt: number
    label: string
    sourceExportedAt: string | null
    progress: number
    favorites: number
  }[]
  records: HistoryImportRecord[]
}

export type HistoryImportUpload = { sourceUser: string; snapshot: unknown }
export type HistoryImportDecisions = {
  digest: string
  mappings: { ref: string; episodeId: string | null }[]
  overrides: string[]
}
export type HistoryImportCommit = { digest: string; confirmBinding: boolean }
