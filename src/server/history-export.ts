/**
 * Personal viewing-history export (see docs/history-export.md).
 *
 * Guarantees:
 * - Only the active native profile's own rows. There is no profile, account or
 *   administrator parameter, and demo profiles cannot export.
 * - The profile is re-read inside one SQLite read transaction, so every section
 *   comes from the same snapshot and a profile, device or age-limit change since
 *   the request was authorized fails with 409 instead of exporting stale scope.
 * - Ownership and the age limit are applied in SQL before any limit. The export
 *   is complete or it fails: counts are checked against documented maximums
 *   before rows are read, and the serialized size is checked before sending.
 * - Read-only: no materialization, no viewing-session insertion, no progress
 *   writes, no schema creation, no external calls.
 * - Explicit projection. Session keys, source keys/items, import labels and
 *   bindings, file paths, device data and other profiles never leave the server.
 */
import type { Profile } from '../lib/types.ts'
import {
  HISTORY_EXPORT_FORMAT,
  HISTORY_EXPORT_MAX_BYTES,
  HISTORY_EXPORT_MAX_EVENTS,
  HISTORY_EXPORT_MAX_IMPORTED,
  HISTORY_EXPORT_PATH,
  HISTORY_EXPORT_SCHEMA_VERSION,
  historyExportFilename,
  type HistoryExport,
  type HistoryExportEpisode,
  type HistoryExportEvent,
  type HistoryExportImportedRecord,
  type HistoryExportTitle,
} from '../lib/history-export.ts'
import { Store, fail, type Row } from './store.ts'
import { titleScopeSql } from './library-access.ts'
import { groupDigits } from './code-units.ts'

export type HistoryExportLimits = { events: number; imported: number; bytes: number }
const DEFAULT_LIMITS: HistoryExportLimits = {
  events: HISTORY_EXPORT_MAX_EVENTS,
  imported: HISTORY_EXPORT_MAX_IMPORTED,
  bytes: HISTORY_EXPORT_MAX_BYTES,
}

const AGE = '(? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?))'
const TITLE_COLUMNS =
  't.name title_name,t.kind title_kind,t.year title_year,t.external_ids title_external_ids,m.provider_id title_tmdb'
const SQLITE_TIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)(Z|[+-]\d{2}:\d{2})?$/

/** SQLite `CURRENT_TIMESTAMP` text is UTC without a zone; anything unrecognisable becomes null. */
function sqliteTime(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = SQLITE_TIME.exec(value)
  if (!match) return null
  const at = Date.parse(`${match[1]}T${match[2]}${match[3] ?? 'Z'}`)
  return Number.isFinite(at) ? new Date(at).toISOString() : null
}
function isoTime(value: unknown): string | null {
  if (typeof value === 'number')
    return Number.isFinite(value) ? new Date(value).toISOString() : null
  if (typeof value !== 'string' || value.length > 40) return null
  const at = Date.parse(value)
  return Number.isFinite(at) ? new Date(at).toISOString() : null
}
const seconds = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
/** A stored duration of 0 means Lantern did not know the runtime. */
const runtime = (value: unknown) => {
  const s = seconds(value)
  return s && s > 0 ? s : null
}
const count = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

function providerId(value: unknown, pattern: RegExp) {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : ''
  return pattern.test(text) ? text : null
}
function title(r: Row): HistoryExportTitle {
  let ids: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(r.title_external_ids ?? '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ids = parsed
  } catch {}
  return {
    lanternId: r.title_id,
    name: r.title_name,
    kind: r.title_kind === 'series' ? 'series' : 'movie',
    year: Number.isInteger(r.title_year) && r.title_year > 0 ? r.title_year : null,
    providerIds: {
      tmdb: providerId(ids.tmdb ?? r.title_tmdb, /^[1-9]\d{0,11}$/),
      imdb: providerId(ids.imdb, /^tt\d{5,12}$/),
      tvdb: providerId(ids.tvdb, /^[1-9]\d{0,11}$/),
    },
  }
}
function episode(r: Row): HistoryExportEpisode | null {
  if (r.title_kind !== 'series' || r.item_id === r.title_id) return null
  const known = r.episode_id != null
  return {
    lanternId: r.item_id,
    season: known ? r.season : null,
    number: known ? r.number : null,
    name: known ? r.episode_name : null,
  }
}
function event(r: Row): HistoryExportEvent {
  const manual = r.source === 'manual'
  const completed = !!r.completed
  return {
    id: r.id,
    source: manual ? 'manual' : 'playback',
    action: manual ? (completed ? 'marked-watched' : 'marked-unwatched') : 'played',
    title: title(r),
    episode: episode(r),
    completed,
    // A manual change stores the runtime (watched) or 0 (unwatched) as its
    // position; that is not a reported playback position.
    reportedPositionSeconds: manual ? null : seconds(r.position),
    mediaDurationSeconds: runtime(r.duration),
    startedAt: sqliteTime(r.started_at),
    updatedAt: sqliteTime(r.updated_at),
  }
}
function imported(r: Row): HistoryExportImportedRecord {
  return {
    title: title(r),
    episode: episode(r),
    completed: r.completed == null ? null : !!r.completed,
    sourcePositionSeconds: seconds(r.position),
    mediaDurationSeconds: runtime(r.duration),
    sourcePlayCount: count(r.play_count),
    sourceLastPlayedAt: isoTime(r.source_last_played_at),
    importedAt: isoTime(r.imported_at),
  }
}

const tooLarge = (what: string, found: number, limit: number) =>
  fail(
    413,
    `Your viewing history has ${groupDigits(found)} ${what}, more than the ${groupDigits(limit)} this server exports in one file. Nothing was downloaded. Ask your server administrator for help exporting it.`,
  )

/**
 * Builds the export from one consistent read snapshot. `fresh` must re-read the
 * active profile for the requesting device (the HTTP adapter passes the
 * parent's `checkedProfile`); it runs inside the read transaction.
 */
export function buildHistoryExport(
  store: Store,
  current: Profile,
  fresh: () => Profile,
  options: { now?: number; limits?: Partial<HistoryExportLimits> } = {},
): HistoryExport {
  if (current.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot export viewing history.')
  const limits = { ...DEFAULT_LIMITS, ...options.limits }
  const own = !store.db.isTransaction
  if (own) store.db.exec('BEGIN DEFERRED')
  try {
    // First read in the transaction: establishes the snapshot every section uses.
    const profile = fresh()
    if (
      profile.id !== current.id ||
      profile.accountId !== current.accountId ||
      profile.ageLimit !== current.ageLimit
    )
      fail(409, 'Your profile or its access changed. Choose your profile again, then retry.')
    const age = [profile.ageLimit, profile.ageLimit] as const
    const scope = titleScopeSql(store, profile)
    const sessionCounts = store.one(
      `SELECT COALESCE(SUM(v.source='playback'),0) playback,COALESCE(SUM(v.source='manual'),0) manual,COUNT(*) total
       FROM viewing_sessions v JOIN titles t ON t.id=v.title_id WHERE v.profile_id=? AND ${AGE} AND ${scope.sql}`,
      profile.id,
      ...age,
      ...scope.params,
    )!
    if (sessionCounts.total > limits.events)
      tooLarge('viewing entries', sessionCounts.total, limits.events)
    // Imported provenance lives in tables created by history-import. Their
    // absence means nothing was imported; the export never creates them.
    const importTable = !!store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_import_entries'",
    )
    const importedCount = importTable
      ? (store.one(
          `SELECT COUNT(*) n FROM history_import_entries h JOIN titles t ON t.id=h.title_id
           WHERE h.profile_id=? AND h.kind='progress' AND ${AGE} AND ${scope.sql}`,
          profile.id,
          ...age,
          ...scope.params,
        )!.n as number)
      : 0
    if (importedCount > limits.imported)
      tooLarge('imported history records', importedCount, limits.imported)
    const events = store
      .all(
        `SELECT v.id,v.title_id,v.item_id,v.source,v.position,v.duration,v.completed,v.started_at,v.updated_at,
         ${TITLE_COLUMNS},e.id episode_id,e.name episode_name,e.season,e.number
         FROM viewing_sessions v JOIN titles t ON t.id=v.title_id
         LEFT JOIN title_metadata m ON m.title_id=t.id
         LEFT JOIN episodes e ON e.id=v.item_id AND e.title_id=v.title_id
         WHERE v.profile_id=? AND ${AGE} AND ${scope.sql}
         ORDER BY v.updated_at DESC,v.id DESC LIMIT ?`,
        profile.id,
        ...age,
        ...scope.params,
        limits.events + 1,
      )
      .map(event)
    const importedRecords = importTable
      ? store
          .all(
            `SELECT h.title_id,h.item_id,h.position,h.duration,h.completed,h.play_count,h.source_last_played_at,h.imported_at,
             ${TITLE_COLUMNS},e.id episode_id,e.name episode_name,e.season,e.number
             FROM history_import_entries h JOIN titles t ON t.id=h.title_id
             LEFT JOIN title_metadata m ON m.title_id=t.id
             LEFT JOIN episodes e ON e.id=h.item_id AND e.title_id=h.title_id
             WHERE h.profile_id=? AND h.kind='progress' AND ${AGE} AND ${scope.sql}
             ORDER BY h.imported_at DESC,h.source_key,h.source_item LIMIT ?`,
            profile.id,
            ...age,
            ...scope.params,
            limits.imported + 1,
          )
          .map(imported)
      : []
    // Same snapshot, so these always agree; a mismatch would mean a partial file.
    if (events.length !== sessionCounts.total || importedRecords.length !== importedCount)
      fail(500, 'Your viewing history changed while it was being read. Nothing was downloaded.')
    return {
      format: HISTORY_EXPORT_FORMAT,
      schemaVersion: HISTORY_EXPORT_SCHEMA_VERSION,
      exportedAt: new Date(options.now ?? Date.now()).toISOString(),
      complete: true,
      profile: { name: profile.name },
      scope: {
        ageLimit: profile.ageLimit,
        included: [
          'Playback sessions Lantern recorded for this profile (source "playback").',
          'Watched and unwatched changes made in Lantern (source "manual").',
          'Viewing history imported into this profile from another server, as recorded at import time (importedRecords).',
        ],
        excluded: [
          profile.ageLimit == null
            ? 'Nothing is hidden by an age limit on this profile.'
            : `Titles rated above ${profile.ageLimit} or without a rating, under this profile's age limit.`,
          'Other profiles, and any household or administrator view.',
          'Favourites, requests, reports, notifications and recordings.',
          'Resume positions on their own: each item’s current progress is not a separate record.',
          'Measured watch time: positions are where playback was reported, not how long you watched.',
          'Source account links, source item identifiers and file locations.',
        ],
      },
      units: { positions: 'seconds', durations: 'seconds', timestamps: 'UTC ISO 8601' },
      counts: {
        playbackSessions: Number(sessionCounts.playback),
        manualChanges: Number(sessionCounts.manual),
        importedRecords: importedCount,
      },
      events,
      importedRecords,
    }
  } finally {
    // Read-only snapshot: nothing to keep.
    if (own && store.db.isTransaction) store.db.exec('ROLLBACK')
  }
}

/** Serializes with the byte limit applied; never returns a truncated document. */
export function serializeHistoryExport(
  document: HistoryExport,
  maxBytes = HISTORY_EXPORT_MAX_BYTES,
): string {
  const text = JSON.stringify(document)
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxBytes)
    fail(
      413,
      `Your viewing history export would be ${Math.ceil(bytes / 1048576)} MB, more than the ${Math.floor(maxBytes / 1048576)} MB this server sends in one file. Nothing was downloaded. Ask your server administrator for help exporting it.`,
    )
  return text
}

/**
 * HTTP adapter for `GET /api/history-export`. Returns null for other paths.
 * Errors are thrown as `HttpError` for the parent's normal JSON error handling.
 * The parent must already have authenticated the device, resolved `current`
 * (including the `X-Lantern-Profile` check) and applied its rate limit.
 */
export function routeHistoryExport(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  now?: number
  limits?: Partial<HistoryExportLimits>
}): Response | null {
  const { store, current, fresh, method, path } = context
  if (path !== HISTORY_EXPORT_PATH) return null
  if (method !== 'GET') return fail(404, 'Unknown endpoint.')
  const document = buildHistoryExport(store, current, fresh, {
    now: context.now,
    limits: context.limits,
  })
  const text = serializeHistoryExport(document, context.limits?.bytes ?? HISTORY_EXPORT_MAX_BYTES)
  return new Response(text, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${historyExportFilename(document.exportedAt)}"`,
      'Content-Length': String(Buffer.byteLength(text, 'utf8')),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
