/**
 * Viewing-history migration: Jellyfin UserData (or a normalized Lantern snapshot)
 * → reviewed, digest-bound, per-profile preview → atomic commit.
 *
 * Guarantees (see docs/history-import.md):
 * - Imports only into the active authenticated profile; payloads cannot name a profile.
 * - Matches only stable provider identities (TMDB/IMDb). Names and paths are never used.
 *   Episodes match automatically only for TMDB-identified series in default/aired order
 *   where Lantern already has that season/episode; everything else needs explicit review.
 * - Never creates viewing sessions, never invents durations or timestamps, never treats
 *   missing user data as "unwatched", and keeps existing native state unless the user
 *   explicitly replaces state the source proves is newer.
 * - Source last-played time is stored separately from import time, with durable
 *   per-source-item provenance so retries and re-imports never duplicate records.
 */
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  HISTORY_DECISIONS_MAX_BYTES,
  HISTORY_IMPORT_MAX_BYTES,
  HISTORY_IMPORT_MAX_ITEMS,
  HISTORY_PREVIEW_TTL_MS,
  HISTORY_SNAPSHOT_FORMAT,
  type HistoryImportEntry,
  type HistoryImportOverview,
  type HistoryImportPreview,
  type HistoryImportResult,
  type HistoryImportStatus,
  type HistoryImportSummary,
} from '../lib/history-import.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { titleScopeSql } from './library-access.ts'
import { visible } from './domain.ts'
import { attachedSeries } from './metadata-attachment.ts'
import { ensureSegmentSchema, segmentManaged, segmentsWithValidity } from './episode-segments.ts'
import { partsManaged } from './episode-parts-store.ts'
import { upgradeManagedItem } from './acquisition-upgrade-defaults.ts'

const TICKS_PER_SECOND = 10_000_000
const MAX_TICKS = 10 * 86400 * TICKS_PER_SECOND
const CLOCK_SKEW_MS = 5 * 60 * 1000
const EARLIEST_PLAYED = Date.UTC(1990, 0, 1)
const PREVIEW_MAX_LIFETIME_MS = 4 * 60 * 60 * 1000
const DAILY_PREVIEW_LIMIT = 60
const COMMIT_MAX_BYTES = 16 * 1024

// ---------------------------------------------------------------------------
// Schema

const ensured = new WeakSet<Store>()
export const historyImportSchema = `
  CREATE TABLE IF NOT EXISTS history_import_previews (
    id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),
    server_key TEXT NOT NULL,source_key TEXT NOT NULL,label TEXT NOT NULL,
    snapshot TEXT NOT NULL,decisions TEXT NOT NULL DEFAULT '{"mappings":{},"overrides":[]}',
    digest TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK(state IN ('pending','committed','expired','superseded')),
    import_id TEXT,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS history_import_previews_profile ON history_import_previews(profile_id,state,created_at);
  CREATE TABLE IF NOT EXISTS history_imports (
    id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),preview_id TEXT UNIQUE NOT NULL,
    server_key TEXT NOT NULL,source_key TEXT NOT NULL,label TEXT NOT NULL,digest TEXT NOT NULL,
    source_exported_at TEXT,imported_at INTEGER NOT NULL,progress INTEGER NOT NULL,favorites INTEGER NOT NULL,
    kept INTEGER NOT NULL,summary TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS history_imports_profile ON history_imports(profile_id,imported_at);
  CREATE TABLE IF NOT EXISTS history_import_entries (
    profile_id TEXT NOT NULL REFERENCES profiles(id),source_key TEXT NOT NULL,source_item TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('progress','favorite')),import_id TEXT NOT NULL REFERENCES history_imports(id),
    title_id TEXT NOT NULL REFERENCES titles(id),item_id TEXT NOT NULL,position REAL,duration REAL,completed INTEGER,
    play_count INTEGER,source_last_played_at TEXT,imported_at INTEGER NOT NULL,
    PRIMARY KEY(profile_id,source_key,source_item,kind)
  );
  CREATE INDEX IF NOT EXISTS history_import_entries_item ON history_import_entries(profile_id,kind,item_id);
  CREATE TABLE IF NOT EXISTS history_import_bindings (
    profile_id TEXT NOT NULL REFERENCES profiles(id),server_key TEXT NOT NULL,source_key TEXT NOT NULL,
    label TEXT NOT NULL,linked_at INTEGER NOT NULL,PRIMARY KEY(profile_id,server_key)
  );
  CREATE TABLE IF NOT EXISTS history_import_mappings (
    profile_id TEXT NOT NULL REFERENCES profiles(id),source_key TEXT NOT NULL,source_item TEXT NOT NULL,
    episode_id TEXT NOT NULL REFERENCES episodes(id),created_at INTEGER NOT NULL,
    PRIMARY KEY(profile_id,source_key,source_item)
  );
`
/** Idempotent. Startup may call it; every entry point also calls it lazily. */
export function ensureHistoryImportSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(historyImportSchema)
  ensured.add(store)
}

// ---------------------------------------------------------------------------
// Snapshot parsing

type Ids = { tmdb?: string; imdb?: string; tvdb?: string }
type SourceItem = {
  key: string
  type: 'movie' | 'series' | 'episode'
  name: string
  ids: Ids
  series: { name: string | null; ids: Ids; order: string | null } | null
  /** The export identified the episode's series item (Jellyfin pages need the Series item). */
  seriesMissing: boolean
  season: number | null
  episode: number | null
  episodeEnd: number | null
  runtime: number | null
  played: boolean
  playCount: number
  position: number
  favorite: boolean
  lastPlayedAt: string | null
  problem: string | null
}
type Snapshot = {
  format: 'lantern' | 'jellyfin'
  exportedAt: string | null
  partial: boolean
  total: number
  ignored: number
  items: SourceItem[]
}
type Decisions = { mappings: Record<string, string | null>; overrides: string[] }

const credentialKey =
  /token$|password|passwd|secret|api_?key|^authorization$|^x-(?:emby|mediabrowser)-|^cookie$/i
function rejectCredentials(value: unknown) {
  const stack: unknown[] = [value]
  let visited = 0
  while (stack.length) {
    const node = stack.pop()
    if (++visited > 2_000_000) fail(413, 'This export is too large to review.')
    if (Array.isArray(node)) for (const child of node) stack.push(child)
    else if (node && typeof node === 'object')
      for (const [key, child] of Object.entries(node)) {
        if (credentialKey.test(key))
          fail(
            400,
            'This file contains authentication data. Export only library items with their user data.',
          )
        if (child && typeof child === 'object') stack.push(child)
      }
  }
}
const isoTime =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?(Z|[+-]\d{2}:\d{2})$/
/** Parses an ISO-8601 instant with an explicit zone. Jellyfin's 7-digit fractions are accepted. */
export function parseSourceTime(value: string) {
  const m = isoTime.exec(value)
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number)
  // .NET DateTime.MinValue (0001-01-01) means "never recorded"; other early years are rejected later.
  if (y < 1000) return { year: y, at: y === 1 ? Number.NEGATIVE_INFINITY : -8.64e15 }
  const ms = Number((m[7] ?? '0').padEnd(3, '0').slice(0, 3))
  const local = Date.UTC(y, mo - 1, d, h, mi, s, ms)
  const check = new Date(local)
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d ||
    check.getUTCHours() !== h ||
    check.getUTCMinutes() !== mi ||
    check.getUTCSeconds() !== s
  )
    return null
  if (m[8] === 'Z') return { year: y, at: local }
  const sign = m[8][0] === '-' ? -1 : 1
  const [oh, om] = m[8].slice(1).split(':').map(Number)
  if (oh > 14 || om > 59) return null
  return { year: y, at: local - sign * (oh * 60 + om) * 60000 }
}
const tmdbId = (v: unknown) =>
  typeof v === 'string' && /^\d{1,10}$/.test(v.trim()) && Number(v) > 0
    ? String(Number(v))
    : typeof v === 'number' && Number.isSafeInteger(v) && v > 0
      ? String(v)
      : undefined
function normalizeIds(raw: unknown): Ids {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const ids: Ids = {}
  for (const [key, value] of Object.entries(raw)) {
    const k = key.toLowerCase()
    if (k === 'tmdb') ids.tmdb = tmdbId(value)
    else if (k === 'imdb' && typeof value === 'string' && /^tt\d{5,10}$/i.test(value.trim()))
      ids.imdb = value.trim().toLowerCase()
    else if (k === 'tvdb') ids.tvdb = tmdbId(value)
  }
  for (const k of Object.keys(ids) as (keyof Ids)[]) if (!ids[k]) delete ids[k]
  return ids
}
const text = (v: unknown, max = 200) =>
  typeof v === 'string'
    ? v
        .replace(/[\u0000-\u001f]/g, ' ')
        .trim()
        .slice(0, max)
    : ''
type RawItem = {
  key: string
  type: SourceItem['type']
  name: unknown
  ids: unknown
  series: { name: unknown; ids: unknown; order: unknown } | null
  seriesMissing: boolean
  season: unknown
  episode: unknown
  episodeEnd: unknown
  runtimeTicks: unknown
  played: unknown
  playCount: unknown
  positionTicks: unknown
  favorite: unknown
  lastPlayed: unknown
}
function normalizeItem(raw: RawItem, sourceKey: string, ceiling: number): SourceItem | null {
  const problems: string[] = []
  const flag = (v: unknown, label: string) => {
    if (v == null) return false
    if (typeof v !== 'boolean') problems.push(`${label} must be true or false.`)
    return v === true
  }
  const integer = (v: unknown, max: number, label: string, min = 0) => {
    if (v == null) return null
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
      problems.push(label)
      return null
    }
    return v
  }
  const played = flag(raw.played, 'Played')
  const favorite = flag(raw.favorite, 'Favourite')
  const positionTicks = integer(raw.positionTicks, MAX_TICKS, 'The resume position is invalid.')
  const runtimeTicks = integer(raw.runtimeTicks, MAX_TICKS, 'The runtime is invalid.')
  const playCount = integer(raw.playCount, 1_000_000, 'The play count is invalid.') ?? 0
  const number = (v: unknown) => integer(v, 10000, 'Season or episode numbers are invalid.')
  const season = number(raw.season),
    episode = number(raw.episode),
    episodeEnd = number(raw.episodeEnd)
  const position = (positionTicks ?? 0) / TICKS_PER_SECOND
  const runtime = runtimeTicks ? runtimeTicks / TICKS_PER_SECOND : null
  if (runtime != null && position > runtime + 1)
    problems.push('The resume position is beyond the runtime.')
  let lastPlayedAt: string | null = null
  if (raw.lastPlayed != null) {
    const parsed = typeof raw.lastPlayed === 'string' ? parseSourceTime(raw.lastPlayed) : null
    if (!parsed) problems.push('The last-played time is not a valid ISO-8601 time with a zone.')
    else if (parsed.year === 1)
      lastPlayedAt = null // .NET DateTime.MinValue: never recorded.
    else if (parsed.at < EARLIEST_PLAYED)
      problems.push('The last-played time is earlier than 1990.')
    else if (parsed.at > ceiling + CLOCK_SKEW_MS)
      problems.push('The last-played time is later than the export.')
    else lastPlayedAt = new Date(parsed.at).toISOString()
  }
  // Series-level played state is derived from episodes; only series favourites are imported.
  if (raw.type === 'series' ? !favorite : !played && position <= 0 && !favorite && !problems.length)
    return null
  return {
    key: digest(`${sourceKey}\0${raw.key}`),
    type: raw.type,
    name: text(raw.name),
    ids: normalizeIds(raw.ids),
    series: raw.series
      ? {
          name: text(raw.series.name) || null,
          ids: normalizeIds(raw.series.ids),
          order: text(raw.series.order, 30) || null,
        }
      : null,
    seriesMissing: raw.seriesMissing,
    season,
    episode,
    episodeEnd,
    runtime,
    played,
    playCount,
    position,
    favorite,
    lastPlayedAt,
    problem: problems[0] ?? null,
  }
}
const providerIdsSchema = z
  .object({
    tmdb: z.union([z.string().max(40), z.number()]).optional(),
    imdb: z.string().max(40).optional(),
    tvdb: z.union([z.string().max(40), z.number()]).optional(),
  })
  .strict()
const nullableNumber = z.number().nullable().optional()
const snapshotItemSchema = z
  .object({
    key: z.string().min(1).max(100),
    type: z.enum(['movie', 'series', 'episode']),
    name: z.string().max(500).optional(),
    providerIds: providerIdsSchema.optional(),
    series: z
      .object({
        name: z.string().max(500).optional(),
        providerIds: providerIdsSchema,
        displayOrder: z.string().max(40).nullable().optional(),
      })
      .strict()
      .optional(),
    season: nullableNumber,
    episode: nullableNumber,
    episodeEnd: nullableNumber,
    runtimeTicks: nullableNumber,
    userData: z
      .object({
        played: z.boolean(),
        playCount: z.number(),
        positionTicks: z.number(),
        favorite: z.boolean(),
        lastPlayedAt: z.string().max(40).nullable(),
      })
      .strict(),
  })
  .strict()
const snapshotSchema = z
  .object({
    format: z.literal(HISTORY_SNAPSHOT_FORMAT),
    source: z
      .object({
        kind: z.literal('jellyfin'),
        server: z.string().trim().min(1).max(100),
        user: z.string().trim().min(1).max(100),
        exportedAt: z.string().max(40),
      })
      .strict(),
    items: z.array(snapshotItemSchema),
  })
  .strict()

type ParsedUpload = { snapshot: Snapshot; server: string }
const sourceKeys = (server: string, user: string) => ({
  serverKey: digest(`jellyfin\0${server}`),
  sourceKey: digest(`jellyfin\0${server}\0${user.trim().toLowerCase()}`),
})
function collect(raws: RawItem[], sourceKey: string, ceiling: number, ignored: number) {
  const items: SourceItem[] = []
  const seen = new Map<string, { item: SourceItem | null; raw: string }>()
  for (const raw of raws) {
    const fingerprint = JSON.stringify(raw)
    const prior = seen.get(raw.key)
    if (prior) {
      // Merged pages may repeat an identical item. Conflicting copies are never guessed.
      if (prior.raw !== fingerprint && prior.item)
        prior.item.problem = 'This source item appears more than once with different values.'
      continue
    }
    const item = normalizeItem(raw, sourceKey, ceiling)
    seen.set(raw.key, { item, raw: fingerprint })
    if (item) items.push(item)
    else ignored++
  }
  return { items, ignored }
}
function parseUpload(raw: unknown, sourceUser: string, now: number): ParsedUpload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    fail(400, 'Upload a Jellyfin items export or a Lantern history snapshot.')
  rejectCredentials(raw)
  const record = raw as Record<string, unknown>
  if (record.format === HISTORY_SNAPSHOT_FORMAT) {
    if (Array.isArray(record.items) && record.items.length > HISTORY_IMPORT_MAX_ITEMS)
      fail(413, `Split the snapshot into parts of at most ${HISTORY_IMPORT_MAX_ITEMS} items.`)
    const parsed = snapshotSchema.safeParse(raw)
    if (!parsed.success)
      return fail(400, 'The snapshot does not follow the lantern.history-snapshot.v1 format.')
    const data = parsed.data
    if (data.source.user.toLowerCase() !== sourceUser.trim().toLowerCase())
      fail(400, 'The source user does not match the snapshot.')
    const exported = parseSourceTime(data.source.exportedAt)
    if (!exported || exported.at > now + CLOCK_SKEW_MS || exported.at < EARLIEST_PLAYED)
      fail(400, 'The snapshot export time is invalid.')
    const { sourceKey } = sourceKeys(data.source.server, sourceUser)
    const raws: RawItem[] = data.items.map((item) => ({
      key: item.key,
      type: item.type,
      name: item.name,
      ids: item.providerIds,
      series: item.series
        ? { name: item.series.name, ids: item.series.providerIds, order: item.series.displayOrder }
        : null,
      seriesMissing: false,
      season: item.season,
      episode: item.episode,
      episodeEnd: item.episodeEnd,
      runtimeTicks: item.runtimeTicks,
      played: item.userData.played,
      playCount: item.userData.playCount,
      positionTicks: item.userData.positionTicks,
      favorite: item.userData.favorite,
      lastPlayed: item.userData.lastPlayedAt,
    }))
    const { items, ignored } = collect(raws, sourceKey, exported!.at, 0)
    return {
      server: data.source.server,
      snapshot: {
        format: 'lantern',
        exportedAt: new Date(exported!.at).toISOString(),
        partial: false,
        total: data.items.length,
        ignored,
        items,
      },
    }
  }
  if (!Array.isArray(record.Items))
    return fail(400, 'Upload a Jellyfin items export or a Lantern history snapshot.')
  const list = record.Items as unknown[]
  if (list.length > HISTORY_IMPORT_MAX_ITEMS)
    fail(413, `Export at most ${HISTORY_IMPORT_MAX_ITEMS} items per upload (use StartIndex/Limit).`)
  const servers = new Set<string>()
  const series = new Map<string, Row>()
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      fail(400, 'The Jellyfin export contains an item that is not an object.')
    const row = item as Row
    if (
      typeof row.Id !== 'string' ||
      !row.Id ||
      row.Id.length > 100 ||
      typeof row.Type !== 'string'
    )
      fail(400, 'Every Jellyfin item needs its Id and Type.')
    if (typeof row.ServerId === 'string' && row.ServerId) servers.add(row.ServerId.slice(0, 100))
    if (row.Type === 'Series') series.set(row.Id, row)
  }
  if (servers.size > 1) fail(400, 'The export mixes items from several Jellyfin servers.')
  const server = [...servers][0] ?? 'unspecified'
  const { sourceKey } = sourceKeys(server, sourceUser)
  const raws: RawItem[] = []
  let ignored = 0
  for (const row of list as Row[]) {
    const type =
      row.Type === 'Movie'
        ? 'movie'
        : row.Type === 'Episode'
          ? 'episode'
          : row.Type === 'Series'
            ? 'series'
            : null
    const data = row.UserData && typeof row.UserData === 'object' ? row.UserData : null
    // Missing user data is unknown, never "unwatched".
    if (!type || !data) {
      ignored++
      continue
    }
    const parent =
      type === 'episode' && typeof row.SeriesId === 'string' ? series.get(row.SeriesId) : null
    raws.push({
      key: row.Id,
      type,
      name: row.Name,
      ids: row.ProviderIds,
      series: parent
        ? { name: parent.Name, ids: parent.ProviderIds, order: parent.DisplayOrder }
        : null,
      seriesMissing: type === 'episode' && !parent,
      season: row.ParentIndexNumber,
      episode: row.IndexNumber,
      episodeEnd: row.IndexNumberEnd,
      runtimeTicks: row.RunTimeTicks,
      played: data.Played,
      playCount: data.PlayCount,
      positionTicks: data.PlaybackPositionTicks,
      favorite: data.IsFavorite,
      lastPlayed: data.LastPlayedDate,
    })
  }
  const collected = collect(raws, sourceKey, now, ignored)
  const total =
    typeof record.TotalRecordCount === 'number' && Number.isSafeInteger(record.TotalRecordCount)
      ? record.TotalRecordCount
      : list.length
  return {
    server,
    snapshot: {
      format: 'jellyfin',
      exportedAt: null,
      partial: total > list.length,
      total: list.length,
      ignored: collected.ignored,
      items: collected.items,
    },
  }
}

// ---------------------------------------------------------------------------
// Matching plan

type Apply =
  | { kind: 'progress'; position: number; duration: number; completed: boolean }
  | { kind: 'favorite' }
type Effect = {
  entry: HistoryImportEntry
  item: SourceItem
  titleId: string | null
  itemId: string | null
  apply: Apply | null
  /** Reviewed mapping explicitly chosen in this preview (persisted on commit). */
  decided: string | null | undefined
}
type Plan = {
  effects: Effect[]
  binding: HistoryImportPreview['binding']
  summary: HistoryImportSummary
  digest: string
}
const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
const nativeTime = (value: string) =>
  Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`)
const NO_TITLE = 'No Lantern title available to this profile has this provider identity.'
const refOf = (item: SourceItem, kind: Effect['entry']['kind']) =>
  `${item.key.slice(0, 24)}${kind === 'favorite' ? 'f' : 'p'}`

/** Longest relative duration of the episode's registered reviewed ranges, valid or not. */
function segmentDuration(store: Store, episodeId: string) {
  ensureSegmentSchema(store)
  const title = store.one('SELECT title_id FROM episodes WHERE id=?', episodeId)
  if (!title) return 0
  return Math.max(
    0,
    ...segmentsWithValidity(store, title.title_id)
      .filter((s) => s.row.episode_id === episodeId)
      .map((s) => s.duration),
  )
}
/** Longest total of the episode's reviewed multipart sources, valid or not. */
function partsDuration(store: Store, episodeId: string) {
  if (!partsManaged(store, episodeId)) return 0
  return Math.max(
    0,
    ...store
      .all('SELECT timeline FROM episode_part_sets WHERE episode_id=?', episodeId)
      .map((r) => Number(JSON.parse(r.timeline).duration) || 0),
  )
}
function planner(store: Store, profile: Profile, sourceKey: string) {
  ensureSegmentSchema(store)
  const providerTitles = (kind: 'movie' | 'series', provider: 'tmdb' | 'imdb', value: string) => {
    const ids = new Set<string>(
      store
        .all(
          `SELECT id FROM titles WHERE kind=? AND json_valid(external_ids) AND LOWER(CAST(json_extract(external_ids,'$.${provider}') AS TEXT))=?`,
          kind,
          value,
        )
        .map((r) => r.id),
    )
    if (provider === 'tmdb')
      for (const r of store.all(
        'SELECT title_id FROM title_metadata WHERE kind=? AND provider_id=?',
        kind,
        Number(value),
      ))
        ids.add(r.title_id)
    return ids
  }
  const titleCache = new Map<string, Row | undefined>()
  const title = (titleId: string) => {
    if (!titleCache.has(titleId))
      titleCache.set(titleId, store.one('SELECT * FROM titles WHERE id=?', titleId))
    return titleCache.get(titleId)
  }
  const resolveCache = new Map<string, ReturnType<typeof resolveUncached>>()
  function resolveUncached(kind: 'movie' | 'series', ids: Ids) {
    if (!ids.tmdb && !ids.imdb)
      return {
        status: 'unmatched' as const,
        reason: ids.tvdb
          ? 'Only a TVDB identity was exported. Lantern matches TMDB or IMDb identities.'
          : 'The export has no TMDB or IMDb identity for this entry.',
      }
    const tmdb = ids.tmdb ? providerTitles(kind, 'tmdb', ids.tmdb) : new Set<string>()
    const imdb = ids.imdb ? providerTitles(kind, 'imdb', ids.imdb) : new Set<string>()
    const all = new Set([...tmdb, ...imdb])
    if (!all.size) return { status: 'unmatched' as const, reason: NO_TITLE }
    // Any hidden candidate is reported exactly like a missing title: no disclosure.
    if ([...all].some((t) => !title(t) || !visible(profile, title(t)!)))
      return { status: 'unmatched' as const, reason: NO_TITLE }
    if (tmdb.size > 1 || imdb.size > 1)
      return {
        status: 'ambiguous' as const,
        reason: 'This provider identity belongs to several Lantern titles.',
      }
    if (tmdb.size && imdb.size && [...tmdb][0] !== [...imdb][0])
      return {
        status: 'ambiguous' as const,
        reason: 'The TMDB and IMDb identities point to different Lantern titles.',
      }
    return {
      status: 'ok' as const,
      title: title([...all][0])!,
      via: tmdb.size ? ('tmdb' as const) : ('imdb' as const),
    }
  }
  const resolve = (kind: 'movie' | 'series', ids: Ids) => {
    const key = `${kind}:${ids.tmdb ?? ''}:${ids.imdb ?? ''}:${ids.tvdb ?? ''}`
    if (!resolveCache.has(key)) resolveCache.set(key, resolveUncached(kind, ids))
    return resolveCache.get(key)!
  }
  const episodesCache = new Map<string, Row[]>()
  const episodes = (titleId: string) => {
    if (!episodesCache.has(titleId))
      episodesCache.set(
        titleId,
        store.all('SELECT * FROM episodes WHERE title_id=? ORDER BY season,number', titleId),
      )
    return episodesCache.get(titleId)!
  }
  const seasonLoaded = (titleId: string, season: number) =>
    !!store.one(
      'SELECT loaded FROM title_seasons WHERE title_id=? AND number=? AND loaded=1',
      titleId,
      season,
    )
  // Segment-aware: a reviewed episode range has its own relative duration; a
  // registered combined file (episode NULL, series title) is never a film runtime.
  const nativeDuration = (titleRow: Row, episodeId: string | null) =>
    Math.max(
      Number(
        store.one(
          episodeId
            ? 'SELECT MAX(duration) d FROM files WHERE episode_id=? AND present=1'
            : 'SELECT MAX(f.duration) d FROM files f WHERE f.title_id=? AND f.episode_id IS NULL AND f.present=1 AND f.id NOT IN (SELECT file_id FROM combined_episode_sets)',
          episodeId ?? titleRow.id,
        )?.d || 0,
      ),
      episodeId ? segmentDuration(store, episodeId) : 0,
      episodeId ? partsDuration(store, episodeId) : 0,
    ) || (episodeId ? 0 : Number(titleRow.duration) || 0)
  const progress = new Map(
    store.all('SELECT * FROM progress WHERE profile_id=?', profile.id).map((r) => [r.item_id, r]),
  )
  const favorites = new Set(
    store
      .all('SELECT title_id FROM favorites WHERE profile_id=?', profile.id)
      .map((r) => r.title_id),
  )
  const prior = new Map<string, Row>()
  for (const r of store.all(
    "SELECT * FROM history_import_entries WHERE profile_id=? AND kind='progress' ORDER BY imported_at",
    profile.id,
  ))
    prior.set(r.item_id, r)
  const stored = new Map(
    store
      .all(
        'SELECT source_item,episode_id FROM history_import_mappings WHERE profile_id=? AND source_key=?',
        profile.id,
        sourceKey,
      )
      .map((r) => [r.source_item, r.episode_id as string]),
  )
  return { resolve, episodes, seasonLoaded, nativeDuration, progress, favorites, prior, stored }
}

function plan(
  store: Store,
  profile: Profile,
  preview: Row,
  snapshot: Snapshot,
  decisions: Decisions,
): Plan {
  const ctx = planner(store, profile, preview.source_key)
  const binding = store.one(
    'SELECT source_key FROM history_import_bindings WHERE profile_id=? AND server_key=?',
    profile.id,
    preview.server_key,
  )
  const bindingState: Plan['binding'] = !binding
    ? 'new'
    : binding.source_key === preview.source_key
      ? 'bound'
      : 'blocked'
  const effects: Effect[] = []
  for (const item of snapshot.items) {
    const base = (kind: HistoryImportEntry['kind']): HistoryImportEntry => ({
      ref: refOf(item, kind),
      kind,
      sourceType: item.type,
      sourceName: item.name,
      sourceSeriesName: item.series?.name ?? null,
      sourceSeason: item.season,
      sourceEpisode: item.episode,
      status: 'skipped',
      reason: '',
      target: null,
      seriesTitleId: null,
      source: {
        completed: item.played,
        positionSeconds: item.position,
        durationSeconds: item.runtime ?? 0,
        playCount: item.playCount,
        lastPlayedAt: item.lastPlayedAt,
        favorite: item.favorite,
      },
      native: null,
      overridable: false,
      overridden: false,
      mapped: false,
    })
    const wantsProgress = item.type !== 'series' && (item.played || item.position > 0)
    const wantsFavorite = item.favorite
    if (item.problem) {
      const entry = base(wantsFavorite && !wantsProgress ? 'favorite' : 'progress')
      effects.push({
        entry: { ...entry, status: 'invalid', reason: item.problem },
        item,
        titleId: null,
        itemId: null,
        apply: null,
        decided: undefined,
      })
      continue
    }
    // Resolve the native target.
    let resolved:
      | { status: 'ok'; titleRow: Row; episode: Row | null; mapped: boolean }
      | { status: HistoryImportStatus; reason: string; seriesTitleId: string | null }
    let decided: string | null | undefined
    if (item.type === 'movie') {
      const r = ctx.resolve('movie', item.ids)
      resolved =
        r.status === 'ok'
          ? { status: 'ok', titleRow: r.title, episode: null, mapped: false }
          : { status: r.status, reason: r.reason, seriesTitleId: null }
    } else if (item.type === 'series') {
      const r = ctx.resolve('series', item.ids)
      resolved =
        r.status === 'ok'
          ? { status: 'ok', titleRow: r.title, episode: null, mapped: false }
          : { status: r.status, reason: r.reason, seriesTitleId: null }
    } else if (!item.series) {
      resolved = {
        status: 'unmatched',
        reason: item.seriesMissing
          ? 'Include the series items (IncludeItemTypes=Series) in the upload so this episode can be identified.'
          : 'The export does not identify this episode’s series.',
        seriesTitleId: null,
      }
    } else {
      const r = ctx.resolve('series', item.series.ids)
      if (r.status !== 'ok') resolved = { status: r.status, reason: r.reason, seriesTitleId: null }
      else {
        const seriesRow = r.title
        const list = ctx.episodes(seriesRow.id)
        const ref = refOf(item, 'progress')
        decided = Object.hasOwn(decisions.mappings, ref) ? decisions.mappings[ref] : undefined
        const mapping = decided === undefined ? ctx.stored.get(item.key) : decided
        const review = (reason: string) =>
          ({ status: 'review', reason, seriesTitleId: seriesRow.id }) as const
        if (mapping) {
          const episode = list.find((e) => e.id === mapping)
          resolved = episode
            ? { status: 'ok', titleRow: seriesRow, episode, mapped: true }
            : review('The reviewed episode mapping no longer matches this series. Choose again.')
        } else if (mapping === null)
          resolved = review('Choose the matching Lantern episode, or leave it out.')
        else if (attachedSeries(store, seriesRow.id))
          // The attachment records provider coordinates as reviewed then. An
          // offline export cannot prove that today's provider order is the same.
          // Only this history item's explicit (or previously saved) choice may
          // authorize its native episode; never reuse the attachment's numbers.
          resolved = review(
            'This series has a reviewed metadata attachment, but provider order may have changed since then. Choose the exact Lantern episode for this history item, or leave it out.',
          )
        else {
          const order = item.series.order?.toLowerCase() ?? ''
          const found =
            item.season != null && item.episode != null
              ? list.find((e) => e.season === item.season && e.number === item.episode)
              : undefined
          resolved =
            r.via !== 'tmdb'
              ? review('The series matched by IMDb only. Confirm the episode numbering.')
              : order && order !== 'aired' && order !== 'default'
                ? review(
                    `The source orders this series as “${item.series.order}”. Confirm the episode.`,
                  )
                : item.season == null || item.episode == null
                  ? review('The export has no season and episode number for this entry.')
                  : item.season === 0
                    ? review(
                        'Special episodes are numbered differently between sources. Confirm the episode.',
                      )
                    : item.episodeEnd != null && item.episodeEnd > item.episode
                      ? review(
                          'This source file covers several episodes. Choose one Lantern episode.',
                        )
                      : found
                        ? { status: 'ok', titleRow: seriesRow, episode: found, mapped: false }
                        : review(
                            ctx.seasonLoaded(seriesRow.id, item.season)
                              ? `Lantern has no S${item.season} E${item.episode} for this series. Choose the episode.`
                              : `Lantern has not loaded season ${item.season} yet. Load it and refresh, or choose the episode.`,
                          )
        }
      }
    }
    const target = (r: { titleRow: Row; episode: Row | null }): HistoryImportEntry['target'] => ({
      titleId: r.titleRow.id,
      titleName: r.titleRow.name,
      episodeId: r.episode?.id ?? null,
      season: r.episode?.season ?? null,
      episode: r.episode?.number ?? null,
      episodeName: r.episode?.name ?? null,
    })
    if (wantsProgress) {
      const entry = base('progress')
      const effect: Effect = { entry, item, titleId: null, itemId: null, apply: null, decided }
      effects.push(effect)
      if (resolved.status !== 'ok') {
        entry.status = resolved.status
        entry.reason = resolved.reason
        entry.seriesTitleId = resolved.seriesTitleId
      } else {
        const itemId = resolved.episode?.id ?? resolved.titleRow.id
        entry.target = target(resolved)
        entry.mapped = resolved.mapped
        entry.seriesTitleId = resolved.episode ? resolved.titleRow.id : null
        effect.titleId = resolved.titleRow.id
        effect.itemId = itemId
        // A reviewed range's own duration wins over another server's runtime.
        // So does a joined episode's total (episode-parts-store.ts).
        const ranged =
          !!resolved.episode &&
          (segmentManaged(store, resolved.episode.id) || partsManaged(store, resolved.episode.id))
        const duration = ranged
          ? ctx.nativeDuration(resolved.titleRow, resolved.episode!.id)
          : (item.runtime ?? ctx.nativeDuration(resolved.titleRow, resolved.episode?.id ?? null))
        entry.source.durationSeconds = duration
        const native = ctx.progress.get(itemId)
        if (native)
          entry.native = {
            completed: !!native.completed,
            positionSeconds: native.position,
            updatedAt: native.updated_at,
          }
        if (!item.played && ranged) {
          // A partial source position has no proof of which physical source or
          // timeline it describes; never adopted as a reviewed range's position.
          entry.status = 'skipped'
          entry.reason =
            'This episode plays from a reviewed range of a combined file, so a partial position cannot be imported without exact source timeline evidence. Watched status can still be imported.'
        } else if (!item.played && upgradeManagedItem(store, resolved.titleRow.id, itemId)) {
          entry.status = 'skipped'
          entry.reason =
            'This item has a reviewed version upgrade, but this export does not identify its file version. Its partial position cannot be assigned to a version. Watched status can still be imported; choose the matching version in Lantern to set its own saved place.'
        } else if (!item.played && duration <= 0) {
          entry.status = 'skipped'
          entry.reason = 'The runtime is unknown, so the resume position cannot be imported.'
        } else if (!item.played && item.position > duration + 1) {
          entry.status = 'invalid'
          entry.reason = 'The resume position is beyond the Lantern runtime.'
        } else {
          const apply: Apply = item.played
            ? { kind: 'progress', position: duration, duration, completed: true }
            : {
                kind: 'progress',
                position: Math.min(item.position, duration),
                duration,
                completed: false,
              }
          const same = (row: Row) =>
            !!row.completed === apply.completed &&
            (apply.completed || Math.abs(row.position - apply.position) < 1)
          const earlier = ctx.prior.get(itemId)
          const importOwned =
            native &&
            earlier &&
            native.activity_order === 0 &&
            !!native.completed === !!earlier.completed &&
            Math.abs(native.position - earlier.position) < 0.5
          if (!native) {
            entry.status = 'ready'
            entry.reason = apply.completed
              ? 'Will be marked watched.'
              : 'Will resume from this position.'
            effect.apply = apply
          } else if (same(native)) {
            entry.status = 'already'
            entry.reason = 'Lantern already has this state.'
          } else if (importOwned) {
            if (
              item.lastPlayedAt &&
              (!earlier.source_last_played_at || item.lastPlayedAt > earlier.source_last_played_at)
            ) {
              entry.status = 'ready'
              entry.reason = 'Updates progress imported earlier with newer source state.'
              effect.apply = apply
            } else {
              entry.status = 'already'
              entry.reason = 'An earlier import set this item and this export is not newer.'
            }
          } else {
            entry.overridable =
              !!item.lastPlayedAt && Date.parse(item.lastPlayedAt) > nativeTime(native.updated_at)
            if (entry.overridable && decisions.overrides.includes(entry.ref)) {
              entry.status = 'ready'
              entry.overridden = true
              entry.reason = 'Replaces older Lantern progress with the newer source state.'
              effect.apply = apply
            } else {
              entry.status = 'conflict'
              entry.reason = entry.overridable
                ? 'Lantern has different progress for this profile. It is kept unless you replace it with the newer source state.'
                : 'Lantern has different or newer progress for this profile. It is kept.'
            }
          }
        }
      }
    }
    if (wantsFavorite) {
      const entry = base('favorite')
      const effect: Effect = {
        entry,
        item,
        titleId: null,
        itemId: null,
        apply: null,
        decided: undefined,
      }
      effects.push(effect)
      if (item.type === 'episode') {
        entry.reason = 'Lantern keeps favourites per title, so episode favourites are not imported.'
      } else if (resolved.status !== 'ok') {
        entry.status = resolved.status
        entry.reason = resolved.reason
      } else {
        entry.target = target(resolved)
        effect.titleId = effect.itemId = resolved.titleRow.id
        if (ctx.favorites.has(resolved.titleRow.id)) {
          entry.status = 'already'
          entry.reason = 'Already a favourite.'
        } else {
          entry.status = 'ready'
          entry.reason = 'Will be added to favourites. No viewing activity is recorded.'
          effect.apply = { kind: 'favorite' }
        }
      }
    }
  }
  // Never pick between several source entries for one native item.
  const byItem = new Map<string, Effect[]>()
  for (const e of effects)
    if (
      e.entry.kind === 'progress' &&
      e.itemId &&
      ['ready', 'already', 'conflict'].includes(e.entry.status)
    )
      byItem.set(e.itemId, [...(byItem.get(e.itemId) ?? []), e])
  for (const group of byItem.values())
    if (group.length > 1)
      for (const e of group) {
        e.entry.status = 'ambiguous'
        e.entry.reason = 'Several entries in this export refer to the same Lantern item.'
        e.entry.overridable = e.entry.overridden = false
        e.apply = null
      }
  const favourited = new Set<string>()
  for (const e of effects)
    if (e.apply?.kind === 'favorite') {
      if (favourited.has(e.titleId!)) {
        e.apply = null
        e.entry.status = 'already'
        e.entry.reason = 'Another entry in this export already adds this favourite.'
      } else favourited.add(e.titleId!)
    }
  const summary: HistoryImportSummary = {
    ready: 0,
    already: 0,
    conflict: 0,
    review: 0,
    unmatched: 0,
    ambiguous: 0,
    invalid: 0,
    skipped: 0,
    ignored: snapshot.ignored,
  }
  for (const e of effects) summary[e.entry.status]++
  const fingerprint = JSON.stringify([
    preview.id,
    bindingState,
    effects.map((e) => [
      e.entry.ref,
      e.entry.status,
      e.titleId,
      e.itemId,
      e.apply,
      e.entry.overridden,
      e.entry.mapped,
      e.decided ?? null,
    ]),
  ])
  return { effects, binding: bindingState, summary, digest: digest(fingerprint) }
}

// ---------------------------------------------------------------------------
// Operations

function guard(profile: Profile) {
  if (profile.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot import viewing history.')
}
function prune(store: Store, now: number) {
  store.run(
    "DELETE FROM history_import_previews WHERE state<>'committed' AND expires_at<?",
    now - 86400000,
  )
}
const UNAVAILABLE = 'This import preview is not available.'
function owned(store: Store, profile: Profile, previewId: string) {
  return (
    store.one(
      'SELECT * FROM history_import_previews WHERE id=? AND profile_id=?',
      previewId,
      profile.id,
    ) ?? fail(404, UNAVAILABLE)
  )
}
function live(store: Store, row: Row, now: number) {
  if (row.state === 'pending' && row.expires_at <= now) {
    store.run(
      `UPDATE history_import_previews SET state='expired',snapshot=json_set(snapshot,'$.items',json('[]')) WHERE id=?`,
      row.id,
    )
    row.state = 'expired'
  }
  if (row.state === 'expired') fail(410, 'This preview expired. Upload the export again.')
  if (row.state === 'superseded') fail(410, 'A newer upload replaced this preview.')
}
function dto(
  row: Row,
  snapshot: Snapshot,
  result: Plan | null,
  importRow?: Row,
): HistoryImportPreview {
  return {
    id: row.id,
    digest: result?.digest ?? row.digest,
    state: row.state,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    source: {
      format: snapshot.format,
      label: row.label,
      exportedAt: snapshot.exportedAt,
      partial: snapshot.partial,
      items: snapshot.total,
    },
    binding: result?.binding ?? 'bound',
    summary: result?.summary ?? (importRow ? JSON.parse(importRow.summary) : emptySummary()),
    entries: result?.effects.map((e) => e.entry) ?? [],
    importId: row.import_id ?? null,
  }
}
const emptySummary = (): HistoryImportSummary => ({
  ready: 0,
  already: 0,
  conflict: 0,
  review: 0,
  unmatched: 0,
  ambiguous: 0,
  invalid: 0,
  skipped: 0,
  ignored: 0,
})
const loadSnapshot = (row: Row) => JSON.parse(row.snapshot) as Snapshot
const loadDecisions = (row: Row) => JSON.parse(row.decisions) as Decisions

/** Parses and stores a new per-profile preview. Any older pending preview is superseded. */
export function createHistoryPreview(
  store: Store,
  profile: Profile,
  upload: { sourceUser: string; snapshot: unknown },
  now = Date.now(),
): HistoryImportPreview {
  ensureHistoryImportSchema(store)
  guard(profile)
  const sourceUser = upload.sourceUser.trim()
  if (!sourceUser || sourceUser.length > 100)
    fail(400, 'Enter the source user name (up to 100 characters).')
  const parsed = parseUpload(upload.snapshot, sourceUser, now)
  const keys = sourceKeys(parsed.server, sourceUser)
  return store.transaction(() => {
    prune(store, now)
    if (
      store.one(
        'SELECT COUNT(*) n FROM history_import_previews WHERE profile_id=? AND created_at>?',
        profile.id,
        now - 86400000,
      )!.n >= DAILY_PREVIEW_LIMIT
    )
      fail(429, 'This profile has reached its daily import preview limit.')
    store.run(
      `UPDATE history_import_previews SET state='superseded',snapshot=json_set(snapshot,'$.items',json('[]')) WHERE profile_id=? AND state='pending'`,
      profile.id,
    )
    const previewId = id()
    store.run(
      `INSERT INTO history_import_previews (id,profile_id,server_key,source_key,label,snapshot,state,created_at,expires_at)
       VALUES (?,?,?,?,?,?,'pending',?,?)`,
      previewId,
      profile.id,
      keys.serverKey,
      keys.sourceKey,
      sourceUser,
      JSON.stringify(parsed.snapshot),
      now,
      now + HISTORY_PREVIEW_TTL_MS,
    )
    const row = owned(store, profile, previewId)
    const result = plan(store, profile, row, parsed.snapshot, loadDecisions(row))
    store.run('UPDATE history_import_previews SET digest=? WHERE id=?', result.digest, previewId)
    return dto({ ...row, digest: result.digest }, parsed.snapshot, result)
  })
}

/** Re-evaluates the stored snapshot against current Lantern state (new digest if it changed). */
export function historyPreview(
  store: Store,
  profile: Profile,
  previewId: string,
  now = Date.now(),
): HistoryImportPreview {
  ensureHistoryImportSchema(store)
  guard(profile)
  const row = owned(store, profile, previewId)
  if (row.state === 'committed') {
    const importRow = store.one('SELECT * FROM history_imports WHERE id=?', row.import_id)
    return dto(row, loadSnapshot(row), null, importRow)
  }
  live(store, row, now)
  return store.transaction(() => {
    const snapshot = loadSnapshot(row)
    const result = plan(store, profile, row, snapshot, loadDecisions(row))
    if (result.digest !== row.digest)
      store.run('UPDATE history_import_previews SET digest=? WHERE id=?', result.digest, row.id)
    return dto(row, snapshot, result)
  })
}

/** Stores reviewed episode mappings and conflict overrides; returns the new digest-bound plan. */
export function decideHistoryPreview(
  store: Store,
  profile: Profile,
  previewId: string,
  input: {
    digest: string
    mappings: { ref: string; episodeId: string | null }[]
    overrides: string[]
  },
  now = Date.now(),
): HistoryImportPreview {
  ensureHistoryImportSchema(store)
  guard(profile)
  const row = owned(store, profile, previewId)
  if (row.state === 'committed') fail(409, 'This preview was already imported.')
  live(store, row, now)
  return store.transaction(() => {
    const fresh = owned(store, profile, previewId)
    if (fresh.digest !== input.digest)
      fail(409, 'This preview changed. Review the latest version before choosing.')
    const snapshot = loadSnapshot(fresh)
    const current = plan(store, profile, fresh, snapshot, loadDecisions(fresh))
    const byRef = new Map(current.effects.map((e) => [e.entry.ref, e]))
    const mappings: Decisions['mappings'] = {}
    for (const m of input.mappings) {
      const effect = byRef.get(m.ref)
      if (!effect || effect.entry.kind !== 'progress' || effect.entry.sourceType !== 'episode')
        fail(400, 'Mappings can only be chosen for episodes.')
      const seriesId = effect!.entry.seriesTitleId
      if (!seriesId) fail(400, 'This episode’s series is not identified, so it cannot be mapped.')
      if (
        m.episodeId !== null &&
        !store.one('SELECT id FROM episodes WHERE id=? AND title_id=?', m.episodeId, seriesId!)
      )
        fail(400, 'Choose an episode from the matched series.')
      mappings[m.ref] = m.episodeId
    }
    const decisions: Decisions = { mappings, overrides: [...new Set(input.overrides)] }
    const next = plan(store, profile, fresh, snapshot, decisions)
    const nextByRef = new Map(next.effects.map((e) => [e.entry.ref, e]))
    for (const ref of decisions.overrides)
      if (!nextByRef.get(ref)?.entry.overridden)
        fail(400, 'Only conflicts where the source state is newer can be replaced.')
    store.run(
      'UPDATE history_import_previews SET decisions=?,digest=?,expires_at=? WHERE id=?',
      JSON.stringify(decisions),
      next.digest,
      Math.min(fresh.created_at + PREVIEW_MAX_LIFETIME_MS, now + HISTORY_PREVIEW_TTL_MS),
      fresh.id,
    )
    return dto({ ...fresh, digest: next.digest }, snapshot, next)
  })
}

function resultOf(importRow: Row, duplicate: boolean): HistoryImportResult {
  return {
    importId: importRow.id,
    previewId: importRow.preview_id,
    importedAt: importRow.imported_at,
    duplicate,
    applied: { progress: importRow.progress, favorites: importRow.favorites },
    kept: importRow.kept,
    summary: JSON.parse(importRow.summary),
  }
}

/**
 * Atomically applies a reviewed preview. `fresh` must re-authenticate the active
 * profile; it is called inside the write transaction, after all async work.
 * The plan is recomputed in the same transaction and must equal the confirmed digest.
 */
export function commitHistoryImport(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: { digest: string; confirmBinding: boolean },
  now = Date.now(),
): HistoryImportResult {
  ensureHistoryImportSchema(store)
  {
    const profile = fresh()
    guard(profile)
    const row = owned(store, profile, previewId)
    if (row.state !== 'committed') live(store, row, now)
  }
  return store.transaction(() => {
    const profile = fresh()
    const row = owned(store, profile, previewId)
    if (row.digest !== input.digest)
      fail(409, 'This preview changed. Review the latest version before importing.')
    if (row.state === 'committed')
      return resultOf(store.one('SELECT * FROM history_imports WHERE id=?', row.import_id)!, true)
    if (row.state !== 'pending' || row.expires_at <= now)
      fail(410, 'This preview is no longer pending. Upload the export again.')
    const snapshot = loadSnapshot(row)
    const decisions = loadDecisions(row)
    const result = plan(store, profile, row, snapshot, decisions)
    if (result.digest !== row.digest)
      fail(
        409,
        'Your Lantern titles, viewing state or profile access changed since this preview. Refresh it and review again.',
      )
    if (result.binding === 'blocked')
      fail(409, 'This profile already imports from a different user on this source server.')
    if (result.binding === 'new' && !input.confirmBinding)
      fail(400, 'Confirm that this source user’s history belongs to your profile.')
    const importId = id()
    let progressCount = 0,
      favoriteCount = 0
    const applied: Effect[] = []
    for (const effect of result.effects) {
      if (!effect.apply) continue
      if (effect.apply.kind === 'progress') {
        store.run(
          `INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order,updated_at) VALUES (?,?,?,?,?,?,0,?)
           ON CONFLICT(profile_id,item_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,activity_order=0,updated_at=excluded.updated_at`,
          profile.id,
          effect.itemId!,
          effect.titleId!,
          effect.apply.position,
          effect.apply.duration,
          effect.apply.completed ? 1 : 0,
          // The row's activity time is the source's own last-played time when known.
          sqlTime(effect.item.lastPlayedAt ? Date.parse(effect.item.lastPlayedAt) : now),
        )
        progressCount++
      } else {
        store.run(
          'INSERT OR IGNORE INTO favorites (profile_id,title_id) VALUES (?,?)',
          profile.id,
          effect.titleId!,
        )
        favoriteCount++
      }
      applied.push(effect)
    }
    store.run(
      `INSERT INTO history_imports (id,profile_id,preview_id,server_key,source_key,label,digest,source_exported_at,imported_at,progress,favorites,kept,summary)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      importId,
      profile.id,
      row.id,
      row.server_key,
      row.source_key,
      row.label,
      row.digest,
      snapshot.exportedAt,
      now,
      progressCount,
      favoriteCount,
      result.summary.conflict,
      JSON.stringify(result.summary),
    )
    for (const effect of applied) {
      const progress = effect.apply!.kind === 'progress' ? effect.apply! : null
      store.run(
        `INSERT INTO history_import_entries (profile_id,source_key,source_item,kind,import_id,title_id,item_id,position,duration,completed,play_count,source_last_played_at,imported_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(profile_id,source_key,source_item,kind) DO UPDATE SET import_id=excluded.import_id,title_id=excluded.title_id,item_id=excluded.item_id,
         position=excluded.position,duration=excluded.duration,completed=excluded.completed,play_count=excluded.play_count,
         source_last_played_at=excluded.source_last_played_at,imported_at=excluded.imported_at`,
        profile.id,
        row.source_key,
        effect.item.key,
        effect.entry.kind,
        importId,
        effect.titleId!,
        effect.itemId!,
        progress?.position ?? null,
        progress?.duration ?? null,
        progress ? (progress.completed ? 1 : 0) : null,
        progress ? effect.item.playCount : null,
        effect.item.lastPlayedAt,
        now,
      )
    }
    for (const effect of result.effects) {
      if (effect.decided === undefined) continue
      if (effect.decided === null)
        store.run(
          'DELETE FROM history_import_mappings WHERE profile_id=? AND source_key=? AND source_item=?',
          profile.id,
          row.source_key,
          effect.item.key,
        )
      else if (effect.entry.mapped)
        store.run(
          `INSERT INTO history_import_mappings (profile_id,source_key,source_item,episode_id,created_at) VALUES (?,?,?,?,?)
           ON CONFLICT(profile_id,source_key,source_item) DO UPDATE SET episode_id=excluded.episode_id,created_at=excluded.created_at`,
          profile.id,
          row.source_key,
          effect.item.key,
          effect.decided,
          now,
        )
    }
    if (result.binding === 'new')
      store.run(
        'INSERT INTO history_import_bindings (profile_id,server_key,source_key,label,linked_at) VALUES (?,?,?,?,?)',
        profile.id,
        row.server_key,
        row.source_key,
        row.label,
        now,
      )
    store.run(
      'UPDATE history_import_previews SET state=\'committed\',import_id=?,snapshot=?,decisions=\'{"mappings":{},"overrides":[]}\' WHERE id=?',
      importId,
      JSON.stringify({ ...snapshot, items: [] }),
      row.id,
    )
    return resultOf(store.one('SELECT * FROM history_imports WHERE id=?', importId)!, false)
  })
}

export function discardHistoryPreview(store: Store, profile: Profile, previewId: string) {
  ensureHistoryImportSchema(store)
  const row = owned(store, profile, previewId)
  if (row.state === 'committed') fail(409, 'This preview was already imported.')
  store.run('DELETE FROM history_import_previews WHERE id=? AND profile_id=?', row.id, profile.id)
  return { ok: true }
}

/** Removes this profile's link to a source user. Imported state and provenance are kept. */
export function unlinkHistorySource(store: Store, profile: Profile, ref: string) {
  ensureHistoryImportSchema(store)
  guard(profile)
  return store.transaction(() => {
    const binding =
      store.one(
        'SELECT * FROM history_import_bindings WHERE profile_id=? AND server_key=?',
        profile.id,
        ref,
      ) ?? fail(404, 'This source link is not available.')
    store.run(
      'DELETE FROM history_import_mappings WHERE profile_id=? AND source_key=?',
      profile.id,
      binding.source_key,
    )
    store.run(
      'DELETE FROM history_import_bindings WHERE profile_id=? AND server_key=?',
      profile.id,
      ref,
    )
    store.run(
      `UPDATE history_import_previews SET state='superseded',snapshot=json_set(snapshot,'$.items',json('[]')) WHERE profile_id=? AND state='pending' AND server_key=?`,
      profile.id,
      ref,
    )
    return { ok: true }
  })
}

/** The active profile's own links, pending preview, recent imports and imported records. */
export function historyImportOverview(
  store: Store,
  profile: Profile,
  now = Date.now(),
): HistoryImportOverview {
  ensureHistoryImportSchema(store)
  const pending = store.one(
    "SELECT id,expires_at FROM history_import_previews WHERE profile_id=? AND state='pending' AND expires_at>? ORDER BY created_at DESC LIMIT 1",
    profile.id,
    now,
  )
  return {
    bindings: store
      .all(
        'SELECT server_key,label,linked_at FROM history_import_bindings WHERE profile_id=? ORDER BY linked_at',
        profile.id,
      )
      .map((r) => ({ ref: r.server_key, label: r.label, linkedAt: r.linked_at })),
    pending: pending ? { id: pending.id, expiresAt: pending.expires_at } : null,
    imports: store
      .all(
        'SELECT * FROM history_imports WHERE profile_id=? ORDER BY imported_at DESC,rowid DESC LIMIT 20',
        profile.id,
      )
      .map((r) => ({
        id: r.id,
        importedAt: r.imported_at,
        label: r.label,
        sourceExportedAt: r.source_exported_at,
        progress: r.progress,
        favorites: r.favorites,
      })),
    records: store
      .all(
        `SELECT h.*,t.name title_name,e.name episode_name,e.season,e.number FROM history_import_entries h
         JOIN titles t ON t.id=h.title_id LEFT JOIN episodes e ON e.id=h.item_id
         WHERE h.profile_id=? AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?))
         AND ${titleScopeSql(store, profile).sql}
         ORDER BY h.imported_at DESC,h.rowid DESC LIMIT 50`,
        profile.id,
        profile.ageLimit,
        profile.ageLimit,
        ...titleScopeSql(store, profile).params,
      )
      .map((r) => ({
        kind: r.kind,
        titleId: r.title_id,
        titleName: r.title_name,
        episodeName: r.episode_name ?? null,
        season: r.season ?? null,
        episode: r.number ?? null,
        completed: r.completed == null ? null : !!r.completed,
        positionSeconds: r.position,
        sourceLastPlayedAt: r.source_last_played_at,
        importedAt: r.imported_at,
      })),
  }
}

// ---------------------------------------------------------------------------
// HTTP adapter

/** Streams a JSON body with a hard byte limit (the common helper caps at 16 KiB). */
export async function readBoundedJson(request: Request, limit: number): Promise<unknown> {
  const declared = Number(request.headers.get('content-length'))
  if (declared > limit) fail(413, 'This upload is too large.')
  if (!request.body) return {}
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      fail(413, 'This upload is too large.')
    }
    chunks.push(value)
  }
  let textBody: string
  try {
    textBody = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch {
    return fail(400, 'The upload is not valid UTF-8 JSON.')
  }
  try {
    return JSON.parse(textBody || '{}')
  } catch {
    return fail(400, 'The upload is not valid JSON.')
  }
}
const uploadSchema = z
  .object({ sourceUser: z.string().trim().min(1).max(100), snapshot: z.unknown() })
  .strict()
const refSchema = z.string().regex(/^[a-f0-9]{24}[pf]$/)
const decisionsSchema = z
  .object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    mappings: z
      .array(z.object({ ref: refSchema, episodeId: z.string().min(1).max(64).nullable() }).strict())
      .max(HISTORY_IMPORT_MAX_ITEMS),
    overrides: z.array(refSchema).max(HISTORY_IMPORT_MAX_ITEMS * 2),
  })
  .strict()
const commitSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), confirmBinding: z.boolean() })
  .strict()
async function parseWith<T>(request: Request, limit: number, schema: z.ZodType<T>) {
  const value = await readBoundedJson(request, limit)
  const parsed = schema.safeParse(value)
  return parsed.success ? parsed.data : fail(400, 'Check the fields and try again.')
}

/**
 * Routes `history-import` and `history-import/...`. Returns null for other paths.
 * `fresh` re-reads the active profile and must fail if it changed (http.ts `checkedProfile`).
 */
export async function routeHistoryImport(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  request: Request
}): Promise<{ status: number; body: unknown } | null> {
  const { store, current, fresh, method, path, request } = context
  if (path !== 'history-import' && !path.startsWith('history-import/')) return null
  const parts = path.split('/')
  if (parts.length === 1 && method === 'GET')
    return { status: 200, body: historyImportOverview(store, current) }
  if (parts[1] === 'previews' && parts.length === 2 && method === 'POST') {
    const input = await parseWith(request, HISTORY_IMPORT_MAX_BYTES, uploadSchema)
    return { status: 201, body: createHistoryPreview(store, fresh(), input) }
  }
  if (parts[1] === 'previews' && parts[2] && /^[a-f0-9]{32}$/.test(parts[2])) {
    const previewId = parts[2]
    if (parts.length === 3 && method === 'GET')
      return { status: 200, body: historyPreview(store, current, previewId) }
    if (parts.length === 4 && method === 'POST') {
      if (parts[3] === 'decisions') {
        const input = await parseWith(request, HISTORY_DECISIONS_MAX_BYTES, decisionsSchema)
        return { status: 200, body: decideHistoryPreview(store, fresh(), previewId, input) }
      }
      if (parts[3] === 'commit') {
        const input = await parseWith(request, COMMIT_MAX_BYTES, commitSchema)
        return { status: 200, body: commitHistoryImport(store, fresh, previewId, input) }
      }
      if (parts[3] === 'discard') {
        await readBoundedJson(request, COMMIT_MAX_BYTES)
        return { status: 200, body: discardHistoryPreview(store, fresh(), previewId) }
      }
    }
  }
  if (
    parts[1] === 'sources' &&
    parts[2] &&
    /^[a-f0-9]{64}$/.test(parts[2]) &&
    parts[3] === 'unlink' &&
    parts.length === 4 &&
    method === 'POST'
  ) {
    await readBoundedJson(request, COMMIT_MAX_BYTES)
    return { status: 200, body: unlinkHistorySource(store, fresh(), parts[2]) }
  }
  return fail(404, 'Unknown history import endpoint.')
}
