import { LIBRARY_ID_PATTERN } from '../lib/library-sources.ts'
import { resolveLibraries } from './library-sources.ts'
import { fail, type Store } from './store.ts'

export const EXTERNAL_SOURCES = ['jellyfin', 'seerr'] as const
export const EXTERNAL_ENTITY_KINDS = [
  'user',
  'library',
  'movie',
  'series',
  'season',
  'episode',
  'media-source',
] as const

export type ExternalSource = (typeof EXTERNAL_SOURCES)[number]
export type ExternalEntityKind = (typeof EXTERNAL_ENTITY_KINDS)[number]
export type ExternalEntityBinding = {
  source: ExternalSource
  serverId: string
  kind: ExternalEntityKind
  externalId: string
  nativeId: string
}
export type ExternalIdentityKey = Omit<ExternalEntityBinding, 'nativeId'>
export type NativeIdentityKey = Omit<ExternalEntityBinding, 'externalId'>

const ensured = new WeakSet<Store>()
const IDENTIFIER = /^[\x21-\x7e]{1,200}$/

export function ensureExternalIdentitiesSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS external_identities (
      source TEXT NOT NULL CHECK(source IN ('jellyfin','seerr')),
      server_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('user','library','movie','series','season','episode','media-source')),
      external_id TEXT NOT NULL,
      native_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(source,server_id,kind,external_id)
    );
    CREATE INDEX IF NOT EXISTS external_identities_native ON external_identities(source,server_id,kind,native_id);
    CREATE INDEX IF NOT EXISTS external_identities_external ON external_identities(source,server_id,external_id);
  `)
  ensured.add(store)
}

export function seasonNativeId(titleId: string, season: number) {
  return `${titleId}:${season}`
}

export function parseSeasonNativeId(nativeId: string) {
  const match = /^(.+):(0|[1-9]\d{0,3})$/.exec(nativeId)
  return match ? { titleId: match[1], season: Number(match[2]) } : null
}

function requireIdentifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value))
    return fail(400, `The external identity ${field} is invalid.`)
  return value
}

function requireKey(key: { source: unknown; serverId: unknown; kind: unknown }) {
  if (!EXTERNAL_SOURCES.includes(key.source as ExternalSource))
    fail(400, 'The external identity source is invalid.')
  if (!EXTERNAL_ENTITY_KINDS.includes(key.kind as ExternalEntityKind))
    fail(400, 'The external identity kind is invalid.')
  requireIdentifier(key.serverId, 'server')
}

function nativeExists(store: Store, kind: ExternalEntityKind, nativeId: string) {
  switch (kind) {
    case 'user':
      return !!store.one('SELECT 1 FROM profiles WHERE id=?', nativeId)
    case 'library':
      return (
        LIBRARY_ID_PATTERN.test(nativeId) &&
        resolveLibraries(store).libraries.some((library) => library.id === nativeId)
      )
    case 'movie':
    case 'series':
      return !!store.one('SELECT 1 FROM titles WHERE id=? AND kind=?', nativeId, kind)
    case 'season': {
      const season = parseSeasonNativeId(nativeId)
      return (
        !!season &&
        !!store.one(
          `SELECT 1 FROM titles t WHERE t.id=? AND t.kind='series' AND (
            EXISTS (SELECT 1 FROM title_seasons s WHERE s.title_id=t.id AND s.number=?) OR
            EXISTS (SELECT 1 FROM episodes e WHERE e.title_id=t.id AND e.season=?))`,
          season.titleId,
          season.season,
          season.season,
        )
      )
    }
    case 'episode':
      return !!store.one('SELECT 1 FROM episodes WHERE id=?', nativeId)
    case 'media-source':
      return !!store.one('SELECT 1 FROM files WHERE id=?', nativeId)
  }
}

const bindingOf = (row: Record<string, any>): ExternalEntityBinding => ({
  source: row.source,
  serverId: row.server_id,
  kind: row.kind,
  externalId: row.external_id,
  nativeId: row.native_id,
})

export function lookupExternalIdentity(
  store: Store,
  key: ExternalIdentityKey,
): ExternalEntityBinding | null {
  ensureExternalIdentitiesSchema(store)
  requireKey(key)
  const row = store.one(
    'SELECT * FROM external_identities WHERE source=? AND server_id=? AND kind=? AND external_id=?',
    key.source,
    key.serverId,
    key.kind,
    requireIdentifier(key.externalId, 'id'),
  )
  return row ? bindingOf(row) : null
}

export function externalIdentitiesForNative(
  store: Store,
  key: NativeIdentityKey,
): ExternalEntityBinding[] {
  ensureExternalIdentitiesSchema(store)
  requireKey(key)
  return store
    .all(
      'SELECT * FROM external_identities WHERE source=? AND server_id=? AND kind=? AND native_id=? ORDER BY created_at,rowid',
      key.source,
      key.serverId,
      key.kind,
      requireIdentifier(key.nativeId, 'native id'),
    )
    .map(bindingOf)
}

export function externalIdentitiesById(
  store: Store,
  key: Omit<ExternalIdentityKey, 'kind'>,
): ExternalEntityBinding[] {
  ensureExternalIdentitiesSchema(store)
  requireKey({ ...key, kind: 'movie' })
  return store
    .all(
      'SELECT * FROM external_identities WHERE source=? AND server_id=? AND external_id=? ORDER BY kind',
      key.source,
      key.serverId,
      requireIdentifier(key.externalId, 'id'),
    )
    .map(bindingOf)
}

export function bindExternalIdentity(
  store: Store,
  binding: ExternalEntityBinding,
): ExternalEntityBinding {
  ensureExternalIdentitiesSchema(store)
  requireKey(binding)
  const externalId = requireIdentifier(binding.externalId, 'id')
  const nativeId = requireIdentifier(binding.nativeId, 'native id')
  const existing = lookupExternalIdentity(store, binding)
  if (existing) {
    if (existing.nativeId !== nativeId)
      fail(409, 'This external identity is already bound to another native record.')
    return existing
  }
  if (!nativeExists(store, binding.kind, nativeId))
    fail(404, 'The native record for this external identity does not exist.')
  if (
    binding.kind === 'user' &&
    externalIdentitiesForNative(store, { ...binding, nativeId }).length
  )
    fail(409, 'This native profile is already bound to another external user.')
  store.run(
    'INSERT INTO external_identities (source,server_id,kind,external_id,native_id,created_at) VALUES (?,?,?,?,?,?)',
    binding.source,
    binding.serverId,
    binding.kind,
    externalId,
    nativeId,
    Date.now(),
  )
  return {
    source: binding.source,
    serverId: binding.serverId,
    kind: binding.kind,
    externalId,
    nativeId,
  }
}
