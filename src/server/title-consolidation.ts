import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  MAX_ABSORBED_TITLES,
  TITLE_CONSOLIDATION_PATH as PATH,
  type ConsolidationConflict,
  type ConsolidationEpisode,
  type ConsolidationMove,
  type ConsolidationPlan,
  type ConsolidationReceipt,
  type ConsolidationRecord,
  type ConsolidationTitle,
  type ConsolidationWarning,
} from '../lib/title-consolidation.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { parseSeasonNativeId, seasonNativeId } from './external-identities.ts'

export const TITLE_CONSOLIDATION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS title_consolidations (
    id TEXT PRIMARY KEY, survivor_id TEXT NOT NULL REFERENCES titles(id), absorbed TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE, receipt TEXT NOT NULL, snapshot TEXT NOT NULL,
    actor_id TEXT NOT NULL, applied_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS title_redirects (
    old_id TEXT PRIMARY KEY REFERENCES titles(id), title_id TEXT NOT NULL REFERENCES titles(id),
    consolidation_id TEXT NOT NULL REFERENCES title_consolidations(id), created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS title_redirects_target ON title_redirects(title_id);
`

const ensured = new WeakSet<Store>()

export function ensureTitleConsolidationSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(TITLE_CONSOLIDATION_SCHEMA)
  if (!store.db.isTransaction) ensured.add(store)
}

const tablePresent = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)

const redirectsPresent = (store: Store) =>
  ensured.has(store) || tablePresent(store, 'title_redirects')

export function consolidatedTitleIds(store: Store): Set<string> {
  if (!redirectsPresent(store)) return new Set()
  return new Set(store.all('SELECT old_id FROM title_redirects').map((row) => row.old_id as string))
}

export function currentTitleId(store: Store, titleId: string) {
  if (!redirectsPresent(store)) return titleId
  return (
    (store.one('SELECT title_id FROM title_redirects WHERE old_id=?', titleId)?.title_id as
      string | undefined) ?? titleId
  )
}

export function consolidatedTitleSql(store: Store, alias = 't') {
  return redirectsPresent(store)
    ? `NOT EXISTS (SELECT 1 FROM title_redirects consolidated WHERE consolidated.old_id=${alias}.id)`
    : '1'
}

type Moved = { table: string; column: string; label: string; extra?: string }
type Merged = { table: string; key: string; label: string }
type Refused = { table: string; where: string; label: string; code?: 'live-binding' }

const MOVED: Moved[] = [
  { table: 'progress', column: 'title_id', label: 'progress entries' },
  { table: 'viewing_sessions', column: 'title_id', label: 'viewing history sessions' },
  { table: 'media_version_progress', column: 'title_id', label: 'per-version resume points' },
  { table: 'media_version_events', column: 'title_id', label: 'version label changes' },
  { table: 'playback_metrics', column: 'title_id', label: 'playback measurements' },
  { table: 'interests', column: 'title_id', label: 'requests' },
  { table: 'request_events', column: 'title_id', label: 'request events' },
  { table: 'notifications', column: 'title_id', label: 'notifications' },
  { table: 'issues', column: 'title_id', label: 'problem reports' },
  { table: 'playlist_entries', column: 'title_id', label: 'playlist entries' },
  { table: 'file_binding_current', column: 'title_id', label: 'reviewed file bindings' },
  { table: 'seerr_imported_titles', column: 'title_id', label: 'Seerr title links' },
  {
    table: 'seerr_watch_later_ownership',
    column: 'title_id',
    label: 'Watch later entries brought across from Seerr',
  },
  {
    table: 'external_identities',
    column: 'native_id',
    label: 'Jellyfin and Seerr series links',
    extra: "kind='series'",
  },
]

const MERGED: Merged[] = [
  { table: 'favorites', key: 'profile_id', label: 'favourites' },
  { table: 'watchlist', key: 'profile_id', label: 'watchlist entries' },
  { table: 'recommendation_feedback', key: 'profile_id', label: 'likes and hides' },
  { table: 'collection_titles', key: 'collection_id', label: 'collection memberships' },
]

const REFUSED: Refused[] = [
  { table: 'acquisitions', where: 'title_id=?', label: 'an acquisition record' },
  { table: 'acquisition_policies', where: 'title_id=?', label: 'an acquisition policy' },
  { table: 'acquisition_previews', where: 'title_id=?', label: 'an acquisition preview' },
  {
    table: 'acquisition_torrent_identities',
    where: 'title_id=?',
    label: 'downloaded release identities',
  },
  { table: 'acquisition_upgrade_policies', where: 'title_id=?', label: 'an upgrade policy' },
  { table: 'acquisition_upgrade_reviews', where: 'title_id=?', label: 'an upgrade review' },
  { table: 'acquisition_upgrade_attempts', where: 'title_id=?', label: 'upgrade attempts' },
  {
    table: 'download_jobs',
    where: "title_id=? AND state NOT IN ('imported','failed')",
    label: 'an unfinished download',
  },
  {
    table: 'background_jobs',
    where: "(title_id=? OR target=?) AND state IN ('queued','waiting','retry','running')",
    label: 'unfinished background work',
  },
  { table: 'series_sources', where: 'title_id=?', label: 'episode numbering sources' },
  { table: 'metadata_attachments', where: 'title_id=?', label: 'a reviewed provider attachment' },
  {
    table: 'metadata_attachment_episodes',
    where: 'title_id=?',
    label: 'reviewed provider episodes',
  },
  { table: 'episode_part_sets', where: 'title_id=?', label: 'joined episode parts' },
  { table: 'episode_part_grants', where: 'title_id=?', label: 'open joined-episode players' },
  { table: 'episode_part_progress', where: 'title_id=?', label: 'joined-episode progress' },
  { table: 'episode_part_viewings', where: 'title_id=?', label: 'joined-episode viewing history' },
  { table: 'episode_part_reviews', where: 'title_id=?', label: 'joined-episode reviews' },
  { table: 'combined_episode_sets', where: 'title_id=?', label: 'combined episode files' },
  { table: 'combined_download_imports', where: 'title_id=?', label: 'combined download imports' },
  { table: 'episode_segment_grants', where: 'title_id=?', label: 'open combined-episode players' },
  { table: 'episode_segment_progress', where: 'title_id=?', label: 'combined-episode progress' },
  {
    table: 'episode_segment_viewings',
    where: 'title_id=?',
    label: 'combined-episode viewing history',
  },
  { table: 'media_default_promotions', where: 'title_id=?', label: 'default version promotions' },
  {
    table: 'media_default_resume_associations',
    where: 'title_id=?',
    label: 'default version resume links',
  },
  { table: 'dvr_episode_links', where: 'title_id=?', label: 'recording episode links' },
  { table: 'dvr_episode_rules', where: 'title_id=?', label: 'recording episode rules' },
  { table: 'dvr_recording_episode_identity', where: 'title_id=?', label: 'recording identities' },
  { table: 'subtitle_owner_requests', where: 'title_id=?', label: 'subtitle requests' },
  {
    table: 'media_keep_current',
    where: "scope='title' AND scope_id=? AND kept=1",
    label: 'a permanent keep',
  },
]

const SERIES_LEVEL_PROGRESS = [
  ['progress', 'item_id'],
  ['viewing_sessions', 'item_id'],
  ['media_version_progress', 'item_id'],
] as const

const SKIPPED_TABLES = new Set([
  'title_consolidations',
  'title_redirects',
  'titles',
  'episodes',
  'files',
  'title_artwork',
  'title_overrides',
  'title_seasons',
  'title_metadata',
  'jellyfin_compat_aliases',
  'history_import_entries',
  'series_matching_audit',
  'identity_events',
  'metadata_source_links',
  'metadata_source_identities',
  'source_episode_attachments',
  'seerr_watchlist_items',
  ...REFUSED.map((r) => r.table),
])
const HANDLED_COLUMNS = new Map<string, Set<string>>()
for (const { table, column } of [
  ...MOVED,
  ...MERGED.map((merge) => ({ table: merge.table, column: 'title_id' })),
  ...SERIES_LEVEL_PROGRESS.map(([table, column]) => ({ table, column })),
]) {
  const columns = HANDLED_COLUMNS.get(table) ?? new Set<string>()
  HANDLED_COLUMNS.set(table, columns.add(column))
}
const HISTORY_TABLE =
  /(_changes|_events|_audit|_previews|_corrections|_conversions|_snapshots)$|^(jellyfin_migration_|seerr_migrations?$|seerr_migration_|seerr_request_imports$|history_imports?$)/

const likePrefix = (titleId: string) => `${titleId.replace(/[\\%_]/g, (c) => `\\${c}`)}:%`

const ACTIVE_JELLYFIN_MIGRATION = "state IN ('inventory','applying')"

const titleFacts = (store: Store, row: Row): ConsolidationTitle => ({
  id: row.id,
  name: row.name,
  year: Number(row.year),
  ageRating: row.age_rating ?? null,
  episodes: Number(store.one('SELECT COUNT(*) n FROM episodes WHERE title_id=?', row.id)!.n),
  files: Number(store.one('SELECT COUNT(*) n FROM files WHERE title_id=?', row.id)!.n),
})

const count = (store: Store, sql: string, ...values: string[]) =>
  Number(store.one(sql, ...values)?.n ?? 0)

function unknownReferences(store: Store, titleId: string) {
  const found: string[] = []
  for (const table of store.all(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  )) {
    const name = table.name as string
    if (SKIPPED_TABLES.has(name) || HISTORY_TABLE.test(name) || !/^[a-z0-9_]+$/.test(name)) continue
    const handled = HANDLED_COLUMNS.get(name)
    const columns = store
      .all(`PRAGMA table_info(${name})`)
      .filter((column) => /^(TEXT|)$/i.test(String(column.type)))
      .map((column) => column.name as string)
      .filter((column) => /^[a-z0-9_]+$/.test(column) && !handled?.has(column))
    if (!columns.length) continue
    const where = columns
      .map((column) => `${column}=? OR ${column} LIKE ? ESCAPE '\\'`)
      .join(' OR ')
    const values = columns.flatMap(() => [titleId, likePrefix(titleId)])
    if (store.one(`SELECT 1 FROM ${name} WHERE ${where} LIMIT 1`, ...values)) found.push(name)
  }
  return found
}

const schema = z
  .object({
    survivorId: z.string().min(1).max(80),
    absorbedIds: z.array(z.string().min(1).max(80)).min(1).max(MAX_ABSORBED_TITLES),
  })
  .strict()
const confirmSchema = schema.extend({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  acknowledge: z.boolean().optional(),
})

type Planned = ConsolidationPlan & { rows: { survivor: Row; absorbed: Row[] } }

export function planConsolidation(store: Store, raw: unknown): Planned {
  const input = schema.parse(raw)
  ensureTitleConsolidationSchema(store)
  const absorbedIds = [...new Set(input.absorbedIds)]
  const conflicts: ConsolidationConflict[] = []
  const warnings: ConsolidationWarning[] = []
  const refuse = (code: ConsolidationConflict['code'], titleId: string | null, message: string) =>
    conflicts.push({ code, titleId, message })
  const load = (titleId: string) =>
    store.one("SELECT * FROM titles WHERE id=? AND id NOT LIKE 'demo-%'", titleId)
  const survivor = load(input.survivorId) ?? fail(404, 'The surviving title is not available.')
  const absorbedRows = absorbedIds
    .filter((titleId) => titleId !== input.survivorId)
    .map((titleId) => load(titleId) ?? fail(404, 'A title to consolidate is not available.'))
  const consolidated = consolidatedTitleIds(store)
  for (const row of [survivor, ...absorbedRows]) {
    if (row.kind !== 'series')
      refuse('not-series', row.id, `${row.name} is not a series. Only series are consolidated.`)
    if (row.sample)
      refuse('unavailable', row.id, `${row.name} is a sample title and cannot be consolidated.`)
    if (
      consolidated.has(row.id) &&
      (row.id === survivor.id || currentTitleId(store, row.id) !== survivor.id)
    )
      refuse(
        'already-consolidated',
        row.id,
        `${row.name} was already consolidated into another title.`,
      )
  }
  if (absorbedIds.includes(survivor.id) || !absorbedRows.length)
    refuse(
      'same-title',
      survivor.id,
      'The surviving title cannot also be consolidated into itself.',
    )
  if (
    tablePresent(store, 'jellyfin_migrations') &&
    store.one(`SELECT 1 FROM jellyfin_migrations WHERE ${ACTIVE_JELLYFIN_MIGRATION}`)
  )
    refuse(
      'migration-running',
      null,
      'A Jellyfin migration is reading or applying. Wait for it to finish, then review again.',
    )

  const coordinates = new Map<string, string>()
  for (const episode of store.all('SELECT * FROM episodes WHERE title_id=?', survivor.id))
    coordinates.set(`${episode.season}:${episode.number}`, survivor.name)
  const episodes: ConsolidationEpisode[] = []
  for (const row of absorbedRows)
    for (const episode of store.all(
      'SELECT e.*,(SELECT COUNT(*) FROM files f WHERE f.episode_id=e.id) files FROM episodes e WHERE e.title_id=? ORDER BY season,number',
      row.id,
    )) {
      const key = `${episode.season}:${episode.number}`
      const holder = coordinates.get(key)
      if (holder)
        refuse(
          'coordinate-collision',
          row.id,
          `Season ${episode.season} episode ${episode.number} exists in both ${holder} and ${row.name}. Move that file to one episode with “Correct a file's catalogue item”, then review again.`,
        )
      else coordinates.set(key, row.name)
      episodes.push({
        id: episode.id,
        fromTitleId: row.id,
        season: Number(episode.season),
        number: Number(episode.number),
        name: episode.name,
        files: Number(episode.files),
      })
    }

  const groupIds = [survivor.id, ...absorbedRows.map((row) => row.id)]
  const libraries = store
    .all(
      `SELECT DISTINCT COALESCE(library_id,'') library FROM files WHERE title_id IN (${groupIds.map(() => '?').join(',')})`,
      ...groupIds,
    )
    .map((row) => row.library as string)
  if (libraries.length > 1 || libraries.includes(''))
    refuse(
      'mixed-libraries',
      null,
      'These titles keep files in different Lantern libraries, or in none. Consolidating them could show one library’s episodes to people limited to another, so nothing is consolidated.',
    )
  const survivorRating = survivor.age_rating ?? null
  const survivorIdentity = JSON.parse(survivor.external_ids || '{}')
  for (const row of absorbedRows) {
    const rating = row.age_rating ?? null
    if (rating !== null && survivorRating !== null && rating > survivorRating)
      refuse(
        'stricter-classification',
        row.id,
        `${row.name} is classified ${rating}+, stricter than ${survivor.name} (${survivorRating}+). Raise ${survivor.name}'s classification first, so nobody gains access.`,
      )
    else if (rating === null && survivorRating !== null)
      warnings.push({
        code: 'classification-applies',
        titleId: row.id,
        message: `${row.name} has no age classification. Its episodes will use ${survivor.name}'s ${survivorRating}+ and become visible to profiles allowed ${survivorRating}+.`,
      })
    else if (rating !== null && (survivorRating === null || rating < survivorRating))
      warnings.push({
        code: 'becomes-stricter',
        titleId: row.id,
        message: `${row.name}'s episodes will use ${survivor.name}'s ${survivorRating === null ? 'missing classification and be hidden from age-limited profiles' : `${survivorRating}+ classification`}.`,
      })
    const identity = JSON.parse(row.external_ids || '{}')
    const differs = Object.entries(identity).some(
      ([provider, value]) => survivorIdentity[provider] !== value,
    )
    if (
      differs ||
      count(store, 'SELECT COUNT(*) n FROM title_metadata WHERE title_id=?', row.id) ||
      (tablePresent(store, 'metadata_source_identities') &&
        count(store, 'SELECT COUNT(*) n FROM metadata_source_identities WHERE title_id=?', row.id))
    )
      refuse(
        'provider-identity',
        row.id,
        `${row.name} is linked to a metadata provider. Choose it as the surviving title, or consolidate it separately, so no provider link is lost.`,
      )
    if (
      tablePresent(store, 'metadata_source_links') &&
      count(store, 'SELECT COUNT(*) n FROM metadata_source_links WHERE title_id=?', row.id)
    )
      refuse(
        'provider-identity',
        row.id,
        `${row.name} holds metadata imported from Jellyfin, which Lantern keeps unchanged. Choose it as the surviving title, or consolidate it separately.`,
      )
    if (
      tablePresent(store, 'seerr_imported_titles') &&
      count(store, 'SELECT COUNT(*) n FROM seerr_imported_titles WHERE title_id=?', row.id) &&
      count(store, 'SELECT COUNT(*) n FROM seerr_imported_titles WHERE title_id=?', survivor.id)
    )
      refuse(
        'provider-identity',
        row.id,
        `${row.name} and ${survivor.name} are each linked to a different Seerr title.`,
      )
    for (const check of REFUSED) {
      if (!tablePresent(store, check.table)) continue
      const values = check.where.split('?').length - 1
      if (
        count(
          store,
          `SELECT COUNT(*) n FROM ${check.table} WHERE ${check.where}`,
          ...Array(values).fill(row.id),
        )
      )
        refuse(
          'live-binding',
          row.id,
          `${row.name} has ${check.label}. Finish or remove it before consolidating.`,
        )
    }
    for (const [table, column] of SERIES_LEVEL_PROGRESS)
      if (
        row.kind === 'series' &&
        tablePresent(store, table) &&
        count(store, `SELECT COUNT(*) n FROM ${table} WHERE ${column}=?`, row.id)
      )
        refuse(
          'series-level-progress',
          row.id,
          `${row.name} has progress recorded for the series itself rather than an episode.`,
        )
    for (const table of row.kind === 'series' ? unknownReferences(store, row.id) : [])
      refuse(
        'unknown-reference',
        row.id,
        `${row.name} is still used by ${table}. Lantern does not know how to move it, so nothing is consolidated.`,
      )
  }

  const group = [survivor.id, ...absorbedRows.map((row) => row.id)]
  const groupMarks = group.map(() => '?').join(',')
  if (
    count(
      store,
      `SELECT COUNT(*) n FROM (SELECT profile_id FROM recommendation_feedback WHERE title_id IN (${groupMarks})
        GROUP BY profile_id HAVING COUNT(DISTINCT signal)>1)`,
      ...group,
    )
  )
    refuse(
      'differing-feedback',
      null,
      'A profile liked or hid these titles differently. Make their likes and hides agree first.',
    )
  if (
    count(
      store,
      `SELECT COUNT(*) n FROM (SELECT profile_id FROM interests WHERE title_id IN (${groupMarks})
        GROUP BY profile_id HAVING COUNT(*)>1)`,
      ...group,
    )
  )
    refuse(
      'duplicate-request',
      null,
      'A profile has requests for more than one of these titles. Withdraw the extra requests first.',
    )

  const moves: ConsolidationMove[] = [
    { label: 'episodes', rows: episodes.length },
    {
      label: 'media files',
      rows: absorbedRows.reduce((sum, row) => sum + titleFacts(store, row).files, 0),
    },
  ]
  const merged: ConsolidationMove[] = []
  const ids = absorbedRows.map((row) => row.id)
  const marks = ids.map(() => '?').join(',')
  for (const move of MOVED) {
    if (!ids.length || !tablePresent(store, move.table)) continue
    const rows = count(
      store,
      `SELECT COUNT(*) n FROM ${move.table} WHERE ${move.column} IN (${marks})${move.extra ? ` AND ${move.extra}` : ''}`,
      ...ids,
    )
    if (rows) moves.push({ label: move.label, rows })
  }
  for (const merge of MERGED) {
    if (!ids.length || !tablePresent(store, merge.table)) continue
    const rows = count(
      store,
      `SELECT COUNT(*) n FROM ${merge.table} WHERE title_id IN (${marks})`,
      ...ids,
    )
    const kept = count(
      store,
      `SELECT COUNT(DISTINCT ${merge.key}) n FROM ${merge.table} WHERE title_id IN (${marks})
        AND ${merge.key} NOT IN (SELECT ${merge.key} FROM ${merge.table} WHERE title_id=?)`,
      ...ids,
      survivor.id,
    )
    if (kept) moves.push({ label: merge.label, rows: kept })
    if (rows - kept) merged.push({ label: merge.label, rows: rows - kept })
  }
  const seasons = seasonLinks(store, ids)
  if (seasons.length) moves.push({ label: 'Jellyfin season links', rows: seasons.length })
  const survivorFacts = titleFacts(store, survivor)
  const absorbed = absorbedRows.map((row) => titleFacts(store, row))
  const planDigest = digest(
    JSON.stringify({
      survivor: survivorFacts,
      absorbed,
      episodes,
      moves,
      merged,
      evidence: reviewedEvidence(store, groupIds, ids),
      conflicts: conflicts.map((c) => [c.code, c.titleId]),
      warnings: warnings.map((w) => [w.code, w.titleId]),
    }),
  )
  return {
    survivor: survivorFacts,
    absorbed,
    episodes,
    moves,
    merged,
    conflicts,
    warnings,
    digest: planDigest,
    canConfirm: conflicts.length === 0,
    rows: { survivor, absorbed: absorbedRows },
  }
}

const publicPlan = (planned: Planned): ConsolidationPlan => ({
  survivor: planned.survivor,
  absorbed: planned.absorbed,
  episodes: planned.episodes,
  moves: planned.moves,
  merged: planned.merged,
  conflicts: planned.conflicts,
  warnings: planned.warnings,
  digest: planned.digest,
  canConfirm: planned.canConfirm,
})

export function previewConsolidation(store: Store, raw: unknown): ConsolidationPlan {
  return publicPlan(planConsolidation(store, raw))
}

function receiptOf(row: Row, alreadyApplied: boolean): ConsolidationReceipt {
  return { ...JSON.parse(row.receipt), alreadyApplied }
}

function seasonLinks(store: Store, ids: string[]) {
  if (!ids.length || !tablePresent(store, 'external_identities')) return []
  return ids.flatMap((titleId) =>
    store
      .all(
        `SELECT source,server_id,kind,external_id,native_id original FROM external_identities
       WHERE kind='season' AND native_id LIKE ? ESCAPE '\\' ORDER BY source,server_id,external_id`,
        likePrefix(titleId),
      )
      .filter((row) => parseSeasonNativeId(String(row.original))?.titleId === titleId),
  )
}

function reviewedEvidence(store: Store, groupIds: string[], ids: string[]) {
  const marks = groupIds.map(() => '?').join(',')
  const files = store.all(
    `SELECT f.id,f.title_id,f.episode_id,f.path,f.present,f.library_id FROM files f
     WHERE f.title_id IN (${marks}) ORDER BY f.id`,
    ...groupIds,
  )
  const identities = tablePresent(store, 'catalogued_file_identities')
    ? store.all(
        `SELECT c.* FROM catalogued_file_identities c JOIN files f ON f.id=c.file_id
         WHERE f.title_id IN (${marks}) ORDER BY c.file_id,c.path,c.device,c.inode,c.size,c.mtime`,
        ...groupIds,
      )
    : []
  const rows: Record<string, Row[]> = {}
  for (const move of MOVED)
    if (ids.length && tablePresent(store, move.table))
      rows[move.table] = journalRows(store, move.table, move.column, ids, move.extra)
  for (const merge of MERGED)
    if (tablePresent(store, merge.table))
      rows[merge.table] = journalRows(store, merge.table, 'title_id', groupIds)
  return { files, identities, rows, seasons: seasonLinks(store, ids) }
}

function journalRows(store: Store, table: string, column: string, ids: string[], extra?: string) {
  const keys = store
    .all(`PRAGMA table_info(${table})`)
    .filter((info) => Number(info.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((info) => info.name as string)
  const selected = (keys.length ? keys : ['rowid']).join(',')
  return store.all(
    `SELECT ${selected},${column} original FROM ${table} WHERE ${column} IN (${ids.map(() => '?').join(',')})${extra ? ` AND ${extra}` : ''} ORDER BY ${selected}`,
    ...ids,
  )
}

function deletedRows(store: Store, table: string, where: string, ...values: string[]) {
  return store.all(`SELECT * FROM ${table} WHERE ${where}`, ...values)
}

export function confirmConsolidation(
  store: Store,
  actor: () => Profile,
  raw: unknown,
): ConsolidationReceipt {
  const input = confirmSchema.parse(raw)
  ensureTitleConsolidationSchema(store)
  return store.transaction(() => {
    const profile = actor()
    const earlier = store.one('SELECT * FROM title_consolidations WHERE digest=?', input.digest)
    if (earlier) return receiptOf(earlier, true)
    const plan = planConsolidation(store, {
      survivorId: input.survivorId,
      absorbedIds: input.absorbedIds,
    })
    if (plan.digest !== input.digest)
      fail(409, 'These titles changed since you reviewed them. Review again; nothing was changed.')
    if (plan.conflicts.length) fail(409, plan.conflicts[0].message)
    if (plan.warnings.length && !input.acknowledge)
      fail(409, 'Confirm that you accept the classification changes first.')
    const survivorId = plan.survivor.id
    const ids = plan.absorbed.map((title) => title.id)
    const marks = ids.map(() => '?').join(',')
    const consolidationId = id()
    const at = Date.now()
    const removed: Record<string, Row[]> = {}
    const journal: Record<string, Row[]> = {
      episodes: journalRows(store, 'episodes', 'title_id', ids),
      files: journalRows(store, 'files', 'title_id', ids),
    }
    for (const merge of MERGED) {
      if (!tablePresent(store, merge.table)) continue
      const duplicates = `title_id IN (${marks}) AND (EXISTS (SELECT 1 FROM ${merge.table} b WHERE b.${merge.key}=${merge.table}.${merge.key} AND b.title_id=?)
        OR rowid NOT IN (SELECT MIN(rowid) FROM ${merge.table} WHERE title_id IN (${marks}) GROUP BY ${merge.key}))`
      const values = [...ids, survivorId, ...ids]
      const gone = deletedRows(store, merge.table, duplicates, ...values)
      if (gone.length) removed[merge.table] = gone
      store.run(`DELETE FROM ${merge.table} WHERE ${duplicates}`, ...values)
      const kept = journalRows(store, merge.table, 'title_id', ids)
      if (kept.length) journal[merge.table] = kept
      store.run(
        `UPDATE ${merge.table} SET title_id=? WHERE title_id IN (${marks})`,
        survivorId,
        ...ids,
      )
    }
    store.run(`UPDATE episodes SET title_id=? WHERE title_id IN (${marks})`, survivorId, ...ids)
    store.run(`UPDATE files SET title_id=? WHERE title_id IN (${marks})`, survivorId, ...ids)
    const seasons = seasonLinks(store, ids)
    if (seasons.length) journal.seasonLinks = seasons
    for (const season of seasons)
      store.run(
        'UPDATE external_identities SET native_id=? WHERE source=? AND server_id=? AND kind=? AND external_id=?',
        seasonNativeId(survivorId, parseSeasonNativeId(String(season.original))!.season),
        season.source,
        season.server_id,
        season.kind,
        season.external_id,
      )
    for (const move of MOVED) {
      if (!tablePresent(store, move.table)) continue
      const moved = journalRows(store, move.table, move.column, ids, move.extra)
      if (moved.length) journal[move.table] = moved
      store.run(
        `UPDATE ${move.table} SET ${move.column}=? WHERE ${move.column} IN (${marks})${move.extra ? ` AND ${move.extra}` : ''}`,
        survivorId,
        ...ids,
      )
    }
    const receipt: ConsolidationReceipt = {
      id: consolidationId,
      survivorId,
      absorbedIds: ids,
      episodes: plan.episodes.length,
      files: plan.absorbed.reduce((sum, title) => sum + title.files, 0),
      moves: plan.moves,
      merged: plan.merged,
      appliedAt: at,
      alreadyApplied: false,
    }
    store.run(
      'INSERT INTO title_consolidations (id,survivor_id,absorbed,digest,receipt,snapshot,actor_id,applied_at) VALUES (?,?,?,?,?,?,?,?)',
      consolidationId,
      survivorId,
      JSON.stringify(ids),
      plan.digest,
      JSON.stringify(receipt),
      JSON.stringify({ titles: plan.rows.absorbed, moved: journal, removed }),
      profile.id,
      at,
    )
    store.run(
      `UPDATE title_redirects SET title_id=? WHERE title_id IN (${marks})`,
      survivorId,
      ...ids,
    )
    for (const oldId of ids)
      store.run(
        'INSERT OR IGNORE INTO title_redirects (old_id,title_id,consolidation_id,created_at) VALUES (?,?,?,?)',
        oldId,
        survivorId,
        consolidationId,
        at,
      )
    return receipt
  })
}

export function consolidationRecords(store: Store): ConsolidationRecord[] {
  ensureTitleConsolidationSchema(store)
  return store
    .all(
      `SELECT c.*,t.name survivor_name,p.name actor_name FROM title_consolidations c
       JOIN titles t ON t.id=c.survivor_id LEFT JOIN profiles p ON p.id=c.actor_id
       ORDER BY c.applied_at DESC LIMIT 100`,
    )
    .map((row) => {
      const receipt = JSON.parse(row.receipt) as ConsolidationReceipt
      return {
        id: row.id,
        survivorId: row.survivor_id,
        survivorName: row.survivor_name,
        absorbed: (JSON.parse(row.absorbed) as string[]).map((titleId) => {
          const title = store.one('SELECT name,year FROM titles WHERE id=?', titleId)
          return { id: titleId, name: title?.name ?? '', year: Number(title?.year ?? 0) }
        }),
        episodes: receipt.episodes,
        files: receipt.files,
        actorName: row.actor_name ?? '',
        appliedAt: Number(row.applied_at),
      }
    })
}

export async function routeTitleConsolidation(context: {
  store: Store
  administrator: () => Profile
  method: string
  path: string
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, administrator, method, path } = context
  if (path !== PATH && path !== `${PATH}/preview`) return null
  administrator()
  try {
    if (path === PATH && method === 'GET') return { status: 200, body: consolidationRecords(store) }
    if (method !== 'POST') return fail(405, 'Use GET or POST.')
    const body = await context.parse(z.unknown())
    if (path === `${PATH}/preview`) return { status: 200, body: previewConsolidation(store, body) }
    return { status: 200, body: confirmConsolidation(store, administrator, body) }
  } catch (error) {
    if (error instanceof z.ZodError) return fail(400, 'Check the fields and try again.')
    throw error
  }
}
