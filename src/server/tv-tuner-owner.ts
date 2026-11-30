import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { CacheLease } from './cache-lease.ts'
import { lockDatabaseDirectory } from './database-owner.ts'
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
  const capture = groups.includes('dvr-hls-capture')
  if ((playback || guide) !== (tuner === 'lanternd'))
    throw new Error(
      `${conflict} LANTERN_TV_TUNER_OWNER=lanternd requires explicit tv-playback or tv-dvr selection, and vice versa.`,
    )
  if (guide && groups.includes('tv-guide'))
    throw new Error(`${conflict} tv-dvr and the Node-backed tv-guide cannot be selected together.`)
  if (capture && !guide)
    throw new Error(`${conflict} dvr-hls-capture requires explicit tv-dvr selection.`)
  if (capture && !env.LANTERN_RECORDINGS_ROOT)
    throw new Error(`${conflict} dvr-hls-capture requires a configured recordings root.`)
  if (tuner === 'lanternd' && env.LANTERN_RECORDINGS_ROOT && !capture)
    throw new Error(
      `${conflict} native TV ownership with recording storage requires explicit dvr-hls-capture selection.`,
    )
  return { tuner, guide, ...(capture ? { capture } : {}) }
}

function takeLease(database: string, suffix: string, resource: string) {
  let release: (() => void) | undefined
  try {
    release = lockDatabaseDirectory(database, suffix)
    const sidecar = new CacheLease(database + suffix)
    return {
      assertHeld: () => sidecar.assertHeld(),
      close: () => {
        try {
          sidecar.close()
        } finally {
          release?.()
        }
      },
    }
  } catch (cause) {
    release?.()
    throw new Error(`${conflict} cannot acquire the ${resource} lock for this database.`, { cause })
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
    ownership.tuner === 'node' ? takeLease(physical, '.tv-tuners', 'live TV tuner') : undefined
  try {
    const guide = takeLease(physical, '.tv-guide-writer', 'TV guide writer')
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

export function checkNodeDVRCaptureRoute(store: Store, path: string, method: string) {
  if (!store.options.nativeDVRCapture) return
  const [root, , section] = path.split('/')
  if (
    path === 'tv/programmes' ||
    path.startsWith('tv/programmes/') ||
    (root === 'recordings' &&
      ((method === 'GET' && path === 'recordings/plan') ||
        (method === 'POST' &&
          ['schedule', 'control', 'priority', 'metadata'].includes(section)))) ||
    path === 'manage/tuner-policy' ||
    path.startsWith('manage/tuner-policy/') ||
    root === 'dvr-rules' ||
    root === 'dvr-episodes' ||
    root === 'recording-edits'
  )
    fail(503, 'DVR capture and scheduling are owned by lanternd.')
}

export function checkNodeTVCatchupRoute(store: Store) {
  if (store.options.nativeTVCatchup) fail(503, 'Live TV catch-up is owned by lanternd.')
}
