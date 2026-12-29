import { acquisitionMissing } from './acquisition-config.ts'
import { arrConfiguration } from './arr-config.ts'
import type { Store } from './store.ts'

function tableExists(store: Store, name: string) {
  return !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
}

function arrRouteConnected(store: Store) {
  const { targets } = arrConfiguration(store)
  for (const [table, filter] of [
    ['arr_routes', "kind='movie' AND tier='standard'"],
    ['arr_series_routes', "kind='series' AND tier='standard'"],
  ]) {
    if (!tableExists(store, table)) continue
    const route = store.one(`SELECT target_id FROM ${table} WHERE ${filter} LIMIT 1`)
    if (route && targets.some((target) => target.id === route.target_id)) return true
  }
  return false
}

export function acquisitionConnected(store: Store) {
  return acquisitionMissing(store.options).length === 0 || arrRouteConnected(store)
}
