import type { AutomationSettings } from '../lib/types.ts'
import { fail, type Store } from './store.ts'
import { lockNodeDatabaseOwner } from './file-record-owner.ts'
import { acquisitionMissing } from './acquisition-config.ts'
import { demoEnabled } from './demo-mode.ts'

const setting = 'LANTERN_BACKGROUND_WORK_OWNER'
const group = 'background-work'

function nativeAcquisitionGroup(env: NodeJS.ProcessEnv, name: string) {
  const groups = new Set((env.LANTERN_NATIVE_ROUTES ?? '').split(',').map((name) => name.trim()))
  if (!groups.has(name)) return false
  if (
    !['acquisition', group, 'library-scanning', 'request-review'].every((name) =>
      groups.has(name),
    ) ||
    env[setting] !== 'lanternd' ||
    env.LANTERN_FILE_RECORD_OWNER !== 'lanternd'
  )
    throw new Error(
      `${name} requires acquisition, library-scanning, background-work and request-review with lanternd ownership.`,
    )
  return true
}

export function arrOwnedByGo(env: NodeJS.ProcessEnv) {
  return nativeAcquisitionGroup(env, 'arr')
}

export function acquisitionOwnedByGo(env: NodeJS.ProcessEnv) {
  return nativeAcquisitionGroup(env, 'acquisition')
}

export function upgradesOwnedByGo(env: NodeJS.ProcessEnv) {
  return nativeAcquisitionGroup(env, 'acquisition-upgrades')
}

export function requireNodeBackgroundWork(env: NodeJS.ProcessEnv) {
  const owner = env[setting] || 'node'
  if (owner !== 'node' && owner !== 'lanternd')
    throw new Error(`${setting} must be node or lanternd.`)
  const selected = (env.LANTERN_NATIVE_ROUTES ?? '')
    .split(',')
    .some((name) => name.trim() === group)
  if (selected !== (owner === 'lanternd'))
    throw new Error(`${group} and ${setting}=lanternd must be selected together.`)
  if (owner === 'lanternd' && demoEnabled(env))
    throw new Error(`${setting}=lanternd requires LANTERN_DEMO=false.`)
  return owner
}

export function lockNodeBackgroundWork(database: string) {
  return lockNodeDatabaseOwner(database, '.background-work-lock', 'background work')
}

const fileBackgroundKinds = ['library', 'acquire', 'upgrade'] as const

export function requireNodeBackgroundWriter(store: Store) {
  if (store.options.backgroundWorkOwner === 'lanternd')
    fail(503, 'Background work is owned by lanternd.')
}

function arrConfigured(raw: string | undefined) {
  if (!raw?.trim()) return false
  try {
    const list = JSON.parse(raw)
    return !Array.isArray(list) || list.length !== 0
  } catch {
    return true
  }
}

export function checkLanterndBackgroundStartup(
  store: Store,
  config: Pick<AutomationSettings, 'library' | 'iptv' | 'acquisition'>,
) {
  const { nativeArr, nativeAcquisition, nativeUpgrades } = store.options
  if (!nativeAcquisition && !acquisitionMissing(store.options).length)
    throw new Error(
      'Downloading is configured through LANTERN_PROWLARR_URL, LANTERN_PROWLARR_KEY and the selected downloader.',
    )
  if (!nativeArr && arrConfigured(store.options.arr?.targets))
    throw new Error('Downloading is configured through LANTERN_ARR_TARGETS.')
  for (const [table, filter] of [
    ['arr_routes', "kind='movie' AND tier='standard'"],
    ['arr_series_routes', "kind='series' AND tier='standard'"],
    ['arr_submissions', "tier='standard' AND resolved_at IS NULL"],
    ['arr_series_submissions', "tier='standard' AND resolved_at IS NULL"],
  ]) {
    if (
      !nativeArr &&
      store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table) &&
      store.one(`SELECT 1 FROM ${table} WHERE ${filter} LIMIT 1`)
    )
      throw new Error(`Downloading is configured in ${table}.`)
  }
  const supported = ['library', 'iptv']
  if (nativeAcquisition) supported.push('acquire')
  if (nativeUpgrades) supported.push('upgrade')
  if (config.acquisition && !nativeAcquisition)
    throw new Error('settings.automation.acquisition is enabled.')
  if (
    config.acquisition &&
    !nativeUpgrades &&
    store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_upgrade_policies'",
    ) &&
    store.one("SELECT 1 FROM acquisition_upgrade_policies WHERE state='active' LIMIT 1")
  )
    throw new Error('Active acquisition_upgrade_policies require a native upgrade job owner.')
  if (store.options.fileRecordOwner !== 'lanternd') {
    if (config.library) throw new Error('settings.automation.library has no native owner.')
    supported.splice(supported.indexOf('library'), 1)
  }
  if (!store.options.nativeTVGuide) {
    if (config.iptv) throw new Error('settings.automation.iptv has no native owner.')
    supported.splice(supported.indexOf('iptv'), 1)
  }
  const pending = store.all<{ kind: string; state: string; count: number }>(
    `SELECT kind,state,COUNT(*) count FROM background_jobs
     WHERE state NOT IN ('completed','failed','cancelled') GROUP BY kind,state ORDER BY kind,state`,
  )
  const blocked = pending.filter(({ kind }) => !supported.includes(kind))
  if (blocked.length)
    throw new Error(
      'Outstanding background_jobs rows have no native owner: ' +
        blocked
          .map(
            ({ count, kind, state }) =>
              `${count} ${JSON.stringify(kind)} (${JSON.stringify(state)})`,
          )
          .join(', '),
    )
}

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
