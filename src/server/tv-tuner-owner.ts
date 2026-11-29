import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { CacheLease } from './cache-lease.ts'
import { fail, type Store } from './store.ts'

const conflict = 'TV ownership conflict:'
const tunerUnavailable = 'Live TV and recording tuners are owned by lanternd.'
const guideUnavailable = 'TV guide refresh and settings are owned by lanternd.'

export function tvTunerOwner(value?: string): 'node' | 'lanternd' {
  if (!value || value === 'node') return 'node'
  if (value === 'lanternd') return value
  return fail(503, 'LANTERN_TV_TUNER_OWNER must be node or lanternd.')
}

export function tvOwnership(env: NodeJS.ProcessEnv) {
  const tuner = tvTunerOwner(env.LANTERN_TV_TUNER_OWNER)
  const groups = (env.LANTERN_NATIVE_ROUTES ?? '').split(',').map((name) => name.trim())
  const playback = groups.includes('tv-playback')
  const guide = groups.includes('tv-dvr')
  if ((playback || guide) !== (tuner === 'lanternd'))
    throw new Error(
      `${conflict} LANTERN_TV_TUNER_OWNER=lanternd requires explicit tv-playback or tv-dvr selection, and vice versa.`,
    )
  if (guide && groups.includes('tv-guide'))
    throw new Error(`${conflict} tv-dvr and the Node-backed tv-guide cannot be selected together.`)
  if (tuner === 'lanternd' && env.LANTERN_RECORDINGS_ROOT)
    throw new Error(
      `${conflict} native TV ownership requires recordings to be unconfigured until DVR capture is ported.`,
    )
  if (playback) {
    const minutes = env.LANTERN_IPTV_TIMESHIFT_MINUTES?.trim() ?? ''
    if (/^(?:[1-9]|[12][0-9]|30)$/.test(minutes))
      throw new Error(
        `${conflict} native live playback requires LANTERN_IPTV_TIMESHIFT_MINUTES=0 until the pause buffer is ported.`,
      )
    if (env.LANTERN_IPTV_CATCHUP?.trim() === 'reviewed')
      throw new Error(
        `${conflict} native live playback requires LANTERN_IPTV_CATCHUP=off until catch-up is ported.`,
      )
    if (env.LANTERN_IPTV_PROGRAM_SELECTIONS?.trim())
      throw new Error(
        `${conflict} native live playback requires an empty LANTERN_IPTV_PROGRAM_SELECTIONS until the selected-programme transport is ported.`,
      )
  }
  return { tuner, guide }
}

function takeLease(path: string, resource: string) {
  try {
    return new CacheLease(path)
  } catch {
    throw new Error(`${conflict} cannot acquire the ${resource} lock for this database.`)
  }
}

export function configureTVTunerOwner(database: string, ownership: ReturnType<typeof tvOwnership>) {
  if (database === ':memory:' || ownership.guide) return {}
  const path = resolve(database)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const invalidDatabase = `${conflict} the physical TV database path could not be verified.`
  let physical: string
  try {
    physical = realpathSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(invalidDatabase)
    physical = join(realpathSync(dirname(path)), basename(path))
  }
  const info = statSync(physical, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error(invalidDatabase)
  const tuner =
    ownership.tuner === 'node' ? takeLease(physical + '.tv-tuners', 'live TV tuner') : undefined
  try {
    const guide = takeLease(physical + '.tv-guide-writer', 'TV guide writer')
    return { tuner, guide }
  } catch (error) {
    tuner?.close()
    throw error
  }
}

export function nodeOwnsTVTuners(store: Store) {
  return store.options.tvTunerOwner !== 'lanternd'
}

export function requireNodeTVTuners(store: Store) {
  if (!nodeOwnsTVTuners(store)) fail(503, tunerUnavailable)
  store.options.tvTunerLock?.assertHeld()
}

export function checkNodeTVGuideRoute(store: Store, path: string, method: string) {
  if (!store.options.nativeTVGuide) return
  const [root, section, key] = path.split('/')
  if (root !== 'tv') return
  if (
    (method === 'GET' &&
      (path === 'tv' || (section === 'channel' && key) || path === 'tv/manage')) ||
    (method === 'POST' &&
      (path === 'tv/refresh' ||
        (section === 'favorite' && key) ||
        (section === 'manage' && (key === 'mapping' || key === 'rating')))) ||
    (method === 'PATCH' && section === 'channel' && key)
  )
    fail(503, guideUnavailable)
}
