import { DatabaseSync } from 'node:sqlite'
import { canonicalDatabasePath, lockDatabaseDirectory } from './database-owner.ts'
import { demoEnabled } from './demo-mode.ts'
import { fail, type Store } from './store.ts'

const setting = 'LANTERN_FILE_RECORD_OWNER'
const group = 'library-scanning'
const combinedReview = 'combined-review'

function selectedRoutes(env: NodeJS.ProcessEnv) {
  return new Set((env.LANTERN_NATIVE_ROUTES ?? '').split(',').map((name) => name.trim()))
}
const unavailable = 'File record management is owned by lanternd.'

export function fileRecordOwner(env: NodeJS.ProcessEnv) {
  const owner = env[setting] || 'node'
  if (owner !== 'node' && owner !== 'lanternd')
    throw new Error(`${setting} must be node or lanternd.`)
  const selected = selectedRoutes(env)
  if (selected.has(group) !== (owner === 'lanternd'))
    throw new Error(`${group} and ${setting}=lanternd must be selected together.`)
  if (owner === 'lanternd' && demoEnabled(env))
    throw new Error(`${setting}=lanternd requires LANTERN_DEMO=false.`)
  if (
    selected.has(combinedReview) &&
    [group, 'vod', 'jellyfin'].some((name) => !selected.has(name))
  )
    throw new Error(
      `${combinedReview} requires ${group}, vod and jellyfin to be selected explicitly.`,
    )
  return owner
}

export function requireNodeVodAdmission(store: Store) {
  if (
    store.options.fileRecordOwner === 'lanternd' &&
    selectedRoutes(process.env).has(combinedReview)
  )
    fail(503, 'VOD playback is owned by lanternd during combined episode review.')
}

export function lockNodeFileRecords(database: string): () => void {
  return lockNodeDatabaseOwner(database, '.file-records-lock', 'file record')
}

export function lockNodeSubtitleOwner(database: string): () => void {
  return lockNodeDatabaseOwner(database, '.subtitle-owner-lock', 'subtitle request')
}

export function lockNodeRecordingCleanup(database: string): () => void {
  return lockNodeDatabaseOwner(database, '.recording-cleanup-lock', 'recording cleanup')
}

export function lockNodeDatabaseOwner(database: string, suffix: string, work: string): () => void {
  if (database === ':memory:') return () => {}
  const resolved = canonicalDatabasePath(database)
  let release: (() => void) | undefined
  let lock: DatabaseSync | undefined
  try {
    release = lockDatabaseDirectory(resolved, suffix)
    lock = new DatabaseSync(resolved + suffix)
    lock.exec('BEGIN IMMEDIATE')
  } catch (error) {
    lock?.close()
    release?.()
    throw new Error(`Could not lock ${work} ownership for this database.`, { cause: error })
  }
  return () => {
    try {
      lock?.close()
      lock = undefined
    } finally {
      release?.()
    }
  }
}

export function requireNodeFileRecords(store: Store) {
  if (store.options.fileRecordOwner === 'lanternd') fail(503, unavailable)
}

const tables = [
  'titles',
  'episodes',
  'files',
  'subtitles',
  'library_sources',
  'library_probes',
  'catalogued_file_identities',
  'title_metadata',
  'title_redirects',
  'title_consolidations',
  'file_episode_sources',
  'file_episode_coordinates',
  'file_binding_previews',
  'file_binding_current',
  'file_binding_corrections',
  'combined_episode_sets',
]

export function protectFileRecords(store: Store) {
  if (store.options.fileRecordOwner !== 'lanternd') return
  store.db.exec('CREATE INDEX IF NOT EXISTS native_library_scan_file_path ON files(path)')
  for (const table of tables)
    for (const operation of ['INSERT', 'UPDATE', 'DELETE'])
      store.db.exec(`CREATE TEMP TRIGGER native_file_records_${table}_${operation}
        BEFORE ${operation} ON main.${table} BEGIN SELECT RAISE(ABORT, '${unavailable}'); END`)
  store.checkConsolidatedReferences = consolidatedReferenceFence(store)
  store.checkConsolidatedReferences()
}

function consolidatedReferenceFence(store: Store) {
  let schema: number | undefined
  return () => {
    const current = store.one<{ schema_version: number }>(
      'PRAGMA main.schema_version',
    )!.schema_version
    if (schema === current) return
    const validName = /^[a-z][a-z0-9_]*$/
    for (const row of store.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table'",
    )) {
      if (!validName.test(row.name) || row.name.startsWith('sqlite_') || tables.includes(row.name))
        continue
      const columns = store.all<{ name: string }>(`PRAGMA main.table_info(${row.name})`)
      let reference: string | undefined
      if (columns.some((column) => column.name === 'title_id')) reference = 'NEW.title_id'
      else if (row.name === 'external_identities')
        reference = `CASE WHEN NEW.kind='series' THEN NEW.native_id END`
      else if (row.name === 'media_keep_current')
        reference = `CASE WHEN NEW.scope='title' THEN NEW.scope_id END`
      if (!reference) continue
      for (const operation of ['INSERT', 'UPDATE'])
        store.db
          .exec(`CREATE TEMP TRIGGER IF NOT EXISTS native_title_reference_${row.name}_${operation}
          BEFORE ${operation} ON main.${row.name}
          WHEN EXISTS (SELECT 1 FROM title_redirects WHERE old_id=${reference})
          BEGIN SELECT RAISE(ABORT, 'This title was consolidated. Open the surviving title.'); END`)
    }
    if (!store.db.isTransaction) schema = current
  }
}

const deferred = [
  'acquisition',
  'downloads',
  'manage/acquisition-upgrades',
  'manage/arr',
  'manage/combined-downloads',
  'manage/combined-episodes',
  'manage/episode-parts',
  'manage/file-bindings',
  'manage/library-retention',
  'manage/media-lifecycle',
  'manage/media-purge',
  'manage/title-consolidations',
]

export function checkNodeFileRecordRoute(store: Store, path: string) {
  if (deferred.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)))
    requireNodeFileRecords(store)
}
