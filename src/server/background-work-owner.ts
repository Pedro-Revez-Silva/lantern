import type { AutomationSettings } from '../lib/types.ts'
import { fail, type Store } from './store.ts'
import { lockNodeDatabaseOwner } from './file-record-owner.ts'

const setting = 'LANTERN_BACKGROUND_WORK_OWNER'
const group = 'background-work'

export function requireNodeBackgroundWork(env: NodeJS.ProcessEnv) {
  const owner = env[setting] || 'node'
  if (owner !== 'node' && owner !== 'lanternd')
    throw new Error(`${setting} must be node or lanternd.`)
  const selected = (env.LANTERN_NATIVE_ROUTES ?? '')
    .split(',')
    .some((name) => name.trim() === group)
  if (selected !== (owner === 'lanternd'))
    throw new Error(`${group} and ${setting}=lanternd must be selected together.`)
  if (owner === 'lanternd')
    throw new Error('Node cannot start with lanternd ownership until background work is ported.')
}

export function lockNodeBackgroundWork(database: string) {
  return lockNodeDatabaseOwner(database, '.background-work-lock', 'background work')
}

const fileBackgroundKinds = ['library', 'acquire', 'upgrade'] as const

export function requireNodeFileBackgroundWork(
  store: Store,
  config: Pick<AutomationSettings, 'library' | 'acquisition'>,
  kind?: string,
) {
  if (store.options.fileRecordOwner !== 'lanternd') return
  const blocked = kind
    ? fileBackgroundKinds.some((fileKind) => kind === fileKind)
    : config.library || config.acquisition
  if (blocked)
    fail(
      503,
      'Scheduled library and acquisition jobs require the file record owner to run background work.',
    )
}

export function checkNodeFileBackgroundStartup(
  store: Store,
  config: Pick<AutomationSettings, 'library' | 'acquisition'>,
) {
  if (store.options.fileRecordOwner !== 'lanternd') return
  requireNodeFileBackgroundWork(store, config)
  const pending = store.one(
    `SELECT kind FROM background_jobs
     WHERE kind IN ('library','acquire','upgrade') AND state IN ('queued','waiting','retry','running','review') LIMIT 1`,
  )
  if (pending) requireNodeFileBackgroundWork(store, config, pending.kind)
}

export function requireNodeTVBackgroundWork(
  store: Store,
  config: Pick<AutomationSettings, 'iptv'>,
  kind?: string,
) {
  if (store.options.nativeTVGuide && (kind === undefined ? config.iptv : kind === 'iptv'))
    fail(503, 'Scheduled IPTV refresh requires the TV guide owner to run background work.')
}
