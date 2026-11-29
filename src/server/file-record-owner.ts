import { fail, type Store } from './store.ts'

const setting = 'LANTERN_FILE_RECORD_OWNER'
const group = 'library-scanning'
const unavailable = 'File record management is owned by lanternd.'

export function fileRecordOwner(env: NodeJS.ProcessEnv) {
  const owner = env[setting] || 'node'
  if (owner !== 'node' && owner !== 'lanternd')
    throw new Error(`${setting} must be node or lanternd.`)
  const selected = (env.LANTERN_NATIVE_ROUTES ?? '')
    .split(',')
    .some((name) => name.trim() === group)
  if (selected !== (owner === 'lanternd'))
    throw new Error(`${group} and ${setting}=lanternd must be selected together.`)
  if (owner === 'lanternd' && env.LANTERN_DEMO !== 'false')
    throw new Error(`${setting}=lanternd requires LANTERN_DEMO=false.`)
  return owner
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
  'file_episode_sources',
  'file_episode_coordinates',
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
}

const deferred = [
  'acquisition',
  'downloads',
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
