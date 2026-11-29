import { realpathSync } from 'node:fs'
import { CacheLease } from './cache-lease.ts'
import { fail, type Store } from './store.ts'

const locks = new Map<string, CacheLease>()

export function tvTunerOwner(value?: string) {
  if (!value || value === 'node') return 'node'
  if (value === 'lanternd') return value
  return fail(503, 'LANTERN_TV_TUNER_OWNER must be node or lanternd.')
}

export function configureTVTunerOwner(store: Store, database: string) {
  if (!nodeOwnsTVTuners(store) || !store.options.iptvPlaylist) return
  const path = realpathSync(database) + '.tv-tuners'
  let lock = locks.get(path)
  if (!lock) {
    lock = new CacheLease(path)
    locks.set(path, lock)
  }
  lock.assertHeld()
}

export function nodeOwnsTVTuners(store: Store) {
  return tvTunerOwner(store.options.tvTunerOwner) === 'node'
}

export function requireNodeTVTuners(store: Store) {
  if (!nodeOwnsTVTuners(store)) fail(503, 'Live TV and recording tuners are owned by lanternd.')
}
