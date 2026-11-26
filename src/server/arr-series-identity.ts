import type { Row } from './store.ts'

const CANONICAL_DECIMAL = /^[1-9][0-9]{0,15}$/

export function providerId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

export function storedId(value: unknown): number | null {
  if (typeof value === 'number') return providerId(value)
  if (typeof value !== 'string' || !CANONICAL_DECIMAL.test(value)) return null
  return providerId(Number(value))
}

export function tvdbIdentity(prior: Row, kind: string, data: Row): Row {
  if (kind !== 'series') return {}
  const value = providerId(data?.external_ids?.tvdb_id)
  if (value == null) return {}
  if (prior.tvdb == null) return { tvdb: value }
  if (storedId(prior.tvdb) === value) return {}
  return { tvdb_conflict: value }
}

export function seriesTvdb(title: Row): { tvdb: number } | { problem: string } {
  let ids: Row = {}
  try {
    ids = JSON.parse(title.external_ids) ?? {}
  } catch {
    return { problem: 'This series has no readable provider identity.' }
  }
  if (ids.tvdb_conflict != null)
    return {
      problem:
        'This series has two different TVDB identities from its provider metadata. Resolve them before routing it to Sonarr.',
    }
  const tvdb = storedId(ids.tvdb)
  if (tvdb == null)
    return {
      problem:
        ids.tvdb == null
          ? 'This series has no TVDB identity in its provider metadata, so Sonarr cannot be asked for it exactly. Nothing was sent.'
          : 'This series’ stored TVDB identity is not a positive whole number, so Sonarr cannot be asked for it exactly. Nothing was sent.',
    }
  return { tvdb }
}
