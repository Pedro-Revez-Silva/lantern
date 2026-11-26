import type { Store } from './store.ts'
import { compareNames } from './name-order.ts'
import { compareCodeUnits } from './code-units.ts'

type Row = Record<string, any>

export const explicitlyLinked = `(t.id IN (SELECT title_id FROM title_metadata)
  OR (json_valid(t.external_ids) AND json_extract(t.external_ids,'$.tmdb') IS NOT NULL))`

export function identitiesRecorded(store: Store) {
  return !!store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata_source_identities'",
  )
}

export function exactIdentities(store: Store) {
  const index = new Map<string, Set<string>>()
  const sources = [
    `SELECT m.title_id id, m.kind||':'||m.provider_id key FROM title_metadata m
     JOIN titles t ON t.id=m.title_id AND t.kind=m.kind`,
    `SELECT id, kind||':'||CAST(json_extract(external_ids,'$.tmdb') AS TEXT) key FROM titles
     WHERE json_valid(external_ids) AND json_extract(external_ids,'$.tmdb') IS NOT NULL`,
    ...(identitiesRecorded(store)
      ? [
          `SELECT i.title_id id, i.kind||':'||i.provider_id key FROM metadata_source_identities i
           JOIN titles t ON t.id=i.title_id AND t.kind=i.kind
           WHERE i.provider='tmdb' AND NOT ${explicitlyLinked}`,
        ]
      : []),
  ]
  for (const sql of sources)
    for (const row of store.all(sql))
      index.set(row.key, (index.get(row.key) ?? new Set<string>()).add(row.id))
  return index
}

export type IdentityRank = { row: Row; owned: boolean; requested: boolean }

export function preferredTitle(
  a: IdentityRank,
  b: IdentityRank,
  names: (a: string, b: string) => number = compareCodeUnits,
) {
  return (
    Number(b.owned) - Number(a.owned) ||
    Number(b.requested) - Number(a.requested) ||
    Number(b.row.year ?? 0) - Number(a.row.year ?? 0) ||
    names(String(a.row.name), String(b.row.name)) ||
    compareCodeUnits(String(a.row.id), String(b.row.id))
  )
}

export function oneCardPerIdentity(
  rows: Row[],
  identities: Map<string, Set<string>>,
  owned: Set<string>,
  requested: Set<string>,
) {
  const parent = new Map(rows.map((row) => [String(row.id), String(row.id)]))
  const root = (id: string): string => {
    const next = parent.get(id)!
    return next === id ? id : root(next)
  }
  for (const members of identities.values()) {
    const shown = [...members].filter((id) => parent.has(id))
    for (const id of shown.slice(1)) parent.set(root(id), root(shown[0]))
  }
  const best = new Map<string, IdentityRank>()
  for (const row of rows) {
    const rank = { row, owned: owned.has(row.id), requested: requested.has(row.id) }
    const group = root(String(row.id))
    const current = best.get(group)
    if (!current || preferredTitle(rank, current, compareNames) < 0) best.set(group, rank)
  }
  const kept = new Set([...best.values()].map((rank) => rank.row.id))
  return rows.filter((row) => kept.has(row.id))
}

const unchangedSince = new WeakMap<Store, Map<string, { version: string; value: unknown }>>()

export function untilNextWrite<T>(store: Store, name: string, compute: () => T): T {
  const version = String(
    store.one("SELECT total_changes() || ':' || data_version version FROM pragma_data_version")!
      .version,
  )
  let entries = unchangedSince.get(store)
  if (!entries) unchangedSince.set(store, (entries = new Map()))
  const cached = entries.get(name)
  if (cached && cached.version === version) return cached.value as T
  const value = compute()
  if (entries.size >= 16) entries.delete(entries.keys().next().value!)
  entries.set(name, { version, value })
  return value
}

export type TitleIdentity = {
  provider: 'tmdb'
  kind: 'movie' | 'series'
  providerId: number
  source: 'linked' | 'reviewed'
}

export function titleIdentity(store: Store, title: Row): TitleIdentity | null {
  const kind = title.kind === 'series' ? 'series' : 'movie'
  const linked = new Set<number>()
  const metadata = store.one(
    'SELECT provider_id FROM title_metadata WHERE title_id=? AND kind=?',
    title.id,
    kind,
  )
  if (metadata) linked.add(Number(metadata.provider_id))
  const external = store.one(
    "SELECT CAST(json_extract(external_ids,'$.tmdb') AS TEXT) tmdb FROM titles WHERE id=? AND json_valid(external_ids)",
    title.id,
  )?.tmdb
  if (external != null && /^[1-9][0-9]{0,9}$/.test(String(external))) linked.add(Number(external))
  if (linked.size > 1) return null
  if (linked.size === 1)
    return { provider: 'tmdb', kind, providerId: [...linked][0], source: 'linked' }
  if (
    external != null ||
    store.one('SELECT 1 FROM title_metadata WHERE title_id=?', title.id) ||
    !identitiesRecorded(store)
  )
    return null
  const reviewed = store
    .all(
      "SELECT DISTINCT provider_id FROM metadata_source_identities WHERE title_id=? AND kind=? AND provider='tmdb'",
      title.id,
      kind,
    )
    .map((row) => Number(row.provider_id))
  return reviewed.length === 1 && Number.isSafeInteger(reviewed[0]) && reviewed[0] > 0
    ? { provider: 'tmdb', kind, providerId: reviewed[0], source: 'reviewed' }
    : null
}
