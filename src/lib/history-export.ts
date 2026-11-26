/**
 * Personal viewing-history export contract shared by the server, web client and
 * tests. The document is a portable, read-only JSON snapshot of the active
 * profile's own permitted history. See docs/history-export.md.
 *
 * It is not an import format: `history-import` does not accept it, and nothing
 * in it should be read as a measured watch duration.
 */
export const HISTORY_EXPORT_FORMAT = 'lantern.viewing-history-export'
export const HISTORY_EXPORT_SCHEMA_VERSION = 1
/** API path (relative to `/api/`). GET only. */
export const HISTORY_EXPORT_PATH = 'history-export'
/** Most native viewing entries (playback sessions plus played-state changes) in one file. */
export const HISTORY_EXPORT_MAX_EVENTS = 50_000
/** Most imported history records in one file. */
export const HISTORY_EXPORT_MAX_IMPORTED = 50_000
/** Largest serialized export, in UTF-8 bytes. */
export const HISTORY_EXPORT_MAX_BYTES = 32 * 1024 * 1024

/** Stable identity of a Lantern title. Provider IDs are null when Lantern does not hold them. */
export type HistoryExportTitle = {
  lanternId: string
  name: string
  kind: 'movie' | 'series'
  year: number | null
  providerIds: { tmdb: string | null; imdb: string | null; tvdb: string | null }
}
/** Present only for series entries. Season/number/name are null when the episode is gone. */
export type HistoryExportEpisode = {
  lanternId: string
  season: number | null
  number: number | null
  name: string | null
}

/**
 * One row Lantern itself recorded for this profile.
 * - `playback`: a playback session; `reportedPositionSeconds` is the last
 *   position the player reported, not time spent watching.
 * - `manual`: the profile marked the item watched or unwatched; there is no
 *   playback position, so `reportedPositionSeconds` is null.
 */
export type HistoryExportEvent = {
  id: string
  source: 'playback' | 'manual'
  action: 'played' | 'marked-watched' | 'marked-unwatched'
  title: HistoryExportTitle
  episode: HistoryExportEpisode | null
  completed: boolean
  reportedPositionSeconds: number | null
  /** Runtime of the media as known when the row was written (not watch time). */
  mediaDurationSeconds: number | null
  /** UTC, ISO 8601. Null only when the stored value is not a recognisable timestamp. */
  startedAt: string | null
  updatedAt: string | null
}

/**
 * Per-item record of history imported from another server, as recorded at import
 * time. It is provenance, not a playback session: it says what the source
 * reported, not what happened in Lantern, and it may differ from the item's
 * current state in Lantern.
 */
export type HistoryExportImportedRecord = {
  title: HistoryExportTitle
  episode: HistoryExportEpisode | null
  completed: boolean | null
  /** Resume position the source reported. */
  sourcePositionSeconds: number | null
  mediaDurationSeconds: number | null
  sourcePlayCount: number | null
  /** The source server's own last-played time; null when the source did not provide one. */
  sourceLastPlayedAt: string | null
  /** When Lantern imported the record (not when it was watched). */
  importedAt: string | null
}

export type HistoryExport = {
  format: typeof HISTORY_EXPORT_FORMAT
  schemaVersion: typeof HISTORY_EXPORT_SCHEMA_VERSION
  /** When this file was produced (UTC, ISO 8601). Not a viewing time. */
  exportedAt: string
  /** Always true: an export that cannot be complete fails instead. */
  complete: true
  profile: { name: string }
  scope: {
    /** The profile's age limit when exported; titles above it (or unrated) are left out. */
    ageLimit: number | null
    included: string[]
    excluded: string[]
  }
  units: {
    positions: 'seconds'
    durations: 'seconds'
    timestamps: 'UTC ISO 8601'
  }
  counts: { playbackSessions: number; manualChanges: number; importedRecords: number }
  /** Native Lantern rows, newest first (`updatedAt` DESC, `id` DESC). */
  events: HistoryExportEvent[]
  /** Imported provenance, newest import first. Never merged into `events`. */
  importedRecords: HistoryExportImportedRecord[]
}

/** `lantern-viewing-history-YYYY-MM-DD.json`, from the export time (UTC). */
export function historyExportFilename(exportedAt: string | number | Date = Date.now()) {
  const at = new Date(exportedAt)
  const day = Number.isNaN(at.getTime()) ? 'export' : at.toISOString().slice(0, 10)
  return `lantern-viewing-history-${day}.json`
}

/** Minimal shape check the client applies before offering the file. */
export function isHistoryExport(value: unknown): value is HistoryExport {
  const v = value as Partial<HistoryExport> | null
  return (
    !!v &&
    typeof v === 'object' &&
    v.format === HISTORY_EXPORT_FORMAT &&
    v.schemaVersion === HISTORY_EXPORT_SCHEMA_VERSION &&
    v.complete === true &&
    Array.isArray(v.events) &&
    Array.isArray(v.importedRecords) &&
    !!v.counts &&
    v.counts.playbackSessions + v.counts.manualChanges === v.events.length &&
    v.counts.importedRecords === v.importedRecords.length
  )
}
