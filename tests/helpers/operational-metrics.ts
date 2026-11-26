/** Synthetic fixtures for operational metrics tests. Never touches real data or services. */
import type { MetricsClock } from '../../src/server/operational-metrics.ts'
import type { Store } from '../../src/server/store.ts'
import { createHash } from 'node:crypto'

/** A controllable clock: monotonic and wall time move only when the test says so. */
export function manualClock(start = 1000, wall = Date.UTC(2026, 10, 8, 12)) {
  let mono = start,
    offset = 0
  const clock: MetricsClock & { advance: (ms: number) => void; step: number } = {
    step: 0,
    monotonic: () => {
      const value = mono
      mono += clock.step
      offset += clock.step
      return value
    },
    wall: () => wall + offset,
    advance: (ms: number) => {
      mono += ms
      offset += ms
    },
  }
  return clock
}

/** A short digest of every table's rows plus the schema, for unchanged-state checks. */
export function stateDigest(store: Store) {
  const hash = createHash('sha256')
  const tables = store
    .all("SELECT name,sql FROM sqlite_master WHERE type IN ('table','index') ORDER BY name")
    .map((r) => {
      hash.update(`${r.name}\n${r.sql ?? ''}\n`)
      return r.name as string
    })
  for (const table of tables) {
    if (!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)) continue
    for (const row of store.all(`SELECT * FROM "${table}" ORDER BY rowid`))
      hash.update(JSON.stringify(row))
  }
  return hash.digest('hex').slice(0, 16)
}

/** Every object key in a JSON value, as a sorted set of dotted paths without array indices. */
export function keyPaths(value: unknown, prefix = '', out = new Set<string>()) {
  if (Array.isArray(value)) for (const item of value) keyPaths(item, `${prefix}[]`, out)
  else if (value && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key
      out.add(path)
      keyPaths(child, path, out)
    }
  return out
}
