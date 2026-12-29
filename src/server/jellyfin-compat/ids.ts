import { createHash } from 'node:crypto'
import {
  externalIdentitiesById,
  externalIdentitiesForNative,
  parseSeasonNativeId,
  seasonNativeId,
  type ExternalEntityBinding,
  type ExternalEntityKind,
} from '../external-identities.ts'
import { fail, type Store } from '../store.ts'
import { currentTitleId } from '../title-consolidation.ts'
import { normalizeGuid, signingKey, type JellyfinCompatConfig } from './config.ts'

const ensured = new WeakSet<Store>()

export function ensureCompatSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS jellyfin_compat_aliases (
      alias TEXT PRIMARY KEY, kind TEXT NOT NULL, native_id TEXT NOT NULL, UNIQUE(kind,native_id)
    );
    CREATE TABLE IF NOT EXISTS jellyfin_compat_devices (
      device_token TEXT PRIMARY KEY REFERENCES devices(token) ON DELETE CASCADE ON UPDATE CASCADE,
      key_id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('session','api-key')),
      profile_id TEXT NOT NULL REFERENCES profiles(id), account_id TEXT NOT NULL REFERENCES accounts(id),
      client TEXT NOT NULL, device_name TEXT NOT NULL, device_id TEXT NOT NULL, app_version TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_seen_at INTEGER, capabilities TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS jellyfin_compat_devices_profile ON jellyfin_compat_devices(profile_id,device_id,kind);
    CREATE TABLE IF NOT EXISTS jellyfin_compat_quick_connect (
      secret_hash TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, client TEXT NOT NULL, device_name TEXT NOT NULL,
      device_id TEXT NOT NULL, app_version TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      profile_id TEXT REFERENCES profiles(id), account_id TEXT REFERENCES accounts(id), approved_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS jellyfin_compat_display_preferences (
      profile_id TEXT NOT NULL REFERENCES profiles(id), preference_id TEXT NOT NULL, client TEXT NOT NULL,
      value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(profile_id,preference_id,client)
    );
  `)
  signingKey(store)
  ensured.add(store)
}

const COMPAT_ONLY_KINDS = [
  'media-version',
  'person',
  'playlist',
  'collection',
  'view',
  'genre',
  'studio',
] as const
export type CompatKind = ExternalEntityKind | (typeof COMPAT_ONLY_KINDS)[number]
export type NativeRef = { kind: CompatKind; nativeId: string }
export const ITEM_KINDS: readonly CompatKind[] = ['library', 'movie', 'series', 'season', 'episode']

function aliasOf(config: JellyfinCompatConfig, kind: CompatKind, nativeId: string) {
  return createHash('sha256')
    .update(`lantern-jellyfin-compat:v1\0${config.serverId}\0${kind}\0${nativeId}`)
    .digest('hex')
    .slice(0, 32)
}

const TITLE_KINDS: readonly CompatKind[] = ['movie', 'series']

function current(store: Store, ref: NativeRef): NativeRef {
  if (TITLE_KINDS.includes(ref.kind))
    return { kind: ref.kind, nativeId: currentTitleId(store, ref.nativeId) }
  if (ref.kind !== 'season') return ref
  const season = parseSeasonNativeId(ref.nativeId)
  return season
    ? {
        kind: 'season',
        nativeId: seasonNativeId(currentTitleId(store, season.titleId), season.season),
      }
    : ref
}

export class CompatIds {
  private readonly cache = new Map<string, string>()
  private readonly checkedUsers = new Set<string>()
  readonly store: Store
  readonly config: JellyfinCompatConfig
  constructor(store: Store, config: JellyfinCompatConfig) {
    this.store = store
    this.config = config
    ensureCompatSchema(store)
  }
  id(kind: CompatKind, nativeId: string): string {
    const key = `${kind}\0${nativeId}`
    const cached = this.cache.get(key)
    if (cached) return cached
    const value = this.existingId(kind, nativeId) ?? this.alias(kind, nativeId)
    this.cache.set(key, value)
    return value
  }
  matchesUser(nativeId: string, expected: string | undefined | null) {
    const existing = this.cache.get(`user\0${nativeId}`) ?? this.existingId('user', nativeId)
    if ((existing ?? aliasOf(this.config, 'user', nativeId)) !== expected) return false
    if (!existing) this.checkedUsers.add(nativeId)
    return true
  }
  persistCheckedUsers() {
    for (const nativeId of this.checkedUsers) this.id('user', nativeId)
  }
  nativeNames(values: readonly string[], kind: CompatKind) {
    const names: string[] = []
    const seen = new Set<string>()
    for (const value of values) {
      const guid = normalizeGuid(value)
      if (!guid) continue
      const row = this.store.one<{ native_id: string }>(
        'SELECT native_id FROM jellyfin_compat_aliases WHERE alias=? AND kind=?',
        guid,
        kind,
      )
      if (row?.native_id && !seen.has(row.native_id)) {
        seen.add(row.native_id)
        names.push(row.native_id)
      }
    }
    return names
  }
  private existingId(kind: CompatKind, nativeId: string) {
    const legacy =
      this.config.legacyServerId && !(COMPAT_ONLY_KINDS as readonly CompatKind[]).includes(kind)
        ? externalIdentitiesForNative(this.store, {
            source: 'jellyfin',
            serverId: this.config.legacyServerId,
            kind: kind as ExternalEntityKind,
            nativeId,
          })
            .map((binding) => normalizeGuid(binding.externalId))
            .find((value): value is string => !!value)
        : undefined
    return (
      legacy ??
      this.store.one<{ alias: string }>(
        'SELECT alias FROM jellyfin_compat_aliases WHERE kind=? AND native_id=?',
        kind,
        nativeId,
      )?.alias
    )
  }
  private alias(kind: CompatKind, nativeId: string) {
    const alias = aliasOf(this.config, kind, nativeId)
    this.store.run(
      'INSERT OR IGNORE INTO jellyfin_compat_aliases (alias,kind,native_id) VALUES (?,?,?)',
      alias,
      kind,
      nativeId,
    )
    return alias
  }
  resolve(value: unknown, kinds: readonly CompatKind[] = ITEM_KINDS): NativeRef | null {
    const guid = normalizeGuid(value)
    if (!guid) return null
    if (this.config.legacyServerId) {
      const bindings = externalIdentitiesById(this.store, {
        source: 'jellyfin',
        serverId: this.config.legacyServerId,
        externalId: guid,
      })
      const wanted = bindings.filter((binding) => kinds.includes(binding.kind))
      const coalesced =
        wanted.length === 1 &&
        bindings.every(
          (binding) => binding === wanted[0] || this.ownsMediaSource(wanted[0], binding),
        )
      if (coalesced)
        return current(this.store, { kind: wanted[0].kind, nativeId: wanted[0].nativeId })
      if (wanted.length > 0 || bindings.length > 1) fail(409, 'This item identifier is ambiguous.')
    }
    const row = this.store.one<{ kind: CompatKind; native_id: string }>(
      'SELECT kind,native_id FROM jellyfin_compat_aliases WHERE alias=?',
      guid,
    )
    return row && kinds.includes(row.kind)
      ? current(this.store, { kind: row.kind, nativeId: row.native_id })
      : null
  }
  private ownsMediaSource(item: ExternalEntityBinding, binding: ExternalEntityBinding) {
    if (binding.kind !== 'media-source') return false
    if (item.kind === 'movie')
      return !!this.store.one(
        'SELECT 1 FROM files WHERE id=? AND title_id=? AND episode_id IS NULL',
        binding.nativeId,
        item.nativeId,
      )
    if (item.kind === 'episode')
      return !!this.store.one(
        'SELECT 1 FROM files WHERE id=? AND episode_id=?',
        binding.nativeId,
        item.nativeId,
      )
    return false
  }
  require(value: unknown, kinds: readonly CompatKind[]): NativeRef {
    return this.resolve(value, kinds) ?? fail(404, 'Item not found.')
  }
}
