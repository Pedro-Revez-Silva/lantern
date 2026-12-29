import { acquisitionMissing } from './acquisition-config.ts'
import { arrTarget } from './arr-config.ts'
import type { Store } from './store.ts'

function tableExists(store: Store, name: string) {
  return !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
}

function arrRouteConnected(store: Store) {
  for (const [table, filter, app] of [
    ['arr_routes', "kind='movie' AND tier='standard'", 'radarr'],
    ['arr_series_routes', "kind='series' AND tier='standard'", 'sonarr'],
  ]) {
    if (!tableExists(store, table)) continue
    for (const route of store.all(
      `SELECT target_id, config_revision FROM ${table} WHERE ${filter}`,
    )) {
      let target
      try {
        target = arrTarget(store, String(route.target_id))
      } catch {
        continue
      }
      if (target.app === app && target.revision === route.config_revision) return true
    }
  }
  return false
}

export function acquisitionConnected(store: Store) {
  return acquisitionMissing(store.options).length === 0 || arrRouteConnected(store)
}
