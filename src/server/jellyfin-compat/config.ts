import { randomBytes } from 'node:crypto'
import { fail, type Store } from '../store.ts'

export const COMPAT_API_VERSION = '10.11.11'
export const COMPAT_PRODUCT = 'Jellyfin Server'
export const COMPAT_BASE_PATH = '/jellyfin'

export type JellyfinCompatOptions = {
  enabled?: boolean | string
  serverId?: string
  serverName?: string
  legacyServerId?: string
  quickConnect?: boolean | string
}
export type JellyfinCompatConfig = {
  enabled: true
  serverId: string
  serverName: string
  legacyServerId: string | null
  quickConnect: boolean
}

const SERVER_ID_SETTING = 'jellyfin-compat:server-id'
const SIGNING_SETTING = 'jellyfin-compat:signing-key'
const GUID = /^[0-9a-f]{32}$/

export function normalizeGuid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const plain = value.replace(/[{}-]/g, '').toLowerCase()
  return GUID.test(plain) ? plain : null
}

export function jellyfinCompatOptionsFromEnv(
  env: Record<string, string | undefined> = process.env,
): JellyfinCompatOptions | undefined {
  if (env.LANTERN_JELLYFIN_COMPAT === undefined) return undefined
  return {
    enabled: env.LANTERN_JELLYFIN_COMPAT,
    serverId: env.LANTERN_JELLYFIN_COMPAT_SERVER_ID,
    serverName: env.LANTERN_JELLYFIN_COMPAT_SERVER_NAME,
    legacyServerId: env.LANTERN_JELLYFIN_COMPAT_LEGACY_SERVER_ID,
    quickConnect: env.LANTERN_JELLYFIN_COMPAT_QUICK_CONNECT,
  }
}

function flag(value: boolean | string | undefined, fallback: boolean) {
  if (value === undefined || value === '') return fallback
  if (value === true || value === 'on' || value === 'true') return true
  if (value === false || value === 'off' || value === 'false') return false
  return null
}

function storedSetting(store: Store, key: string, create: () => string) {
  const existing = store.one<{ value: string }>('SELECT value FROM settings WHERE key=?', key)
  if (existing) return existing.value
  store.run('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)', key, create())
  return store.one<{ value: string }>('SELECT value FROM settings WHERE key=?', key)!.value
}

export function signingKey(store: Store) {
  return storedSetting(store, SIGNING_SETTING, () => randomBytes(32).toString('hex'))
}

export function compatConfig(store: Store): JellyfinCompatConfig | null {
  const options = store.options.jellyfinCompat
  if (!options) return null
  const enabled = flag(options.enabled, false)
  if (enabled === false) return null
  const quickConnect = flag(options.quickConnect, true)
  if (enabled === null || quickConnect === null)
    return fail(503, 'The Jellyfin-compatible API is misconfigured.')
  const configured = options.serverId ? normalizeGuid(options.serverId) : undefined
  const legacy = options.legacyServerId ? normalizeGuid(options.legacyServerId) : undefined
  if (configured === null || legacy === null)
    return fail(503, 'The Jellyfin-compatible API server identifiers must be 32-digit GUIDs.')
  const serverName = (options.serverName ?? 'Lantern').trim().slice(0, 64) || 'Lantern'
  return {
    enabled: true,
    serverId:
      configured ?? storedSetting(store, SERVER_ID_SETTING, () => randomBytes(16).toString('hex')),
    serverName,
    legacyServerId: legacy ?? null,
    quickConnect,
  }
}
