export type AppleDistributionKind = 'adhoc' | 'enterprise' | 'sideload'
export type AppleStoreScheme = 'altstore-classic' | 'altstore' | 'sidestore'

export type AppleRelease = {
  schemaVersion: 1
  bundleId: 'local.lantern.apple'
  buildNumber: number
  versionName: string
  sha256: string
  sizeBytes: number
  minOSVersion: string
  ipaPath: string
  manifestPath: string | null
  altstoreSourcePath: string | null
  homeServer: string
  distributionKind: AppleDistributionKind
}

export type AppleTicket = {
  buildNumber: number
  sha256: string
  manifestPath: string
  expiresAt: number
}

export type AppleStoreGrant = {
  id: string
  sourcePath: string
  expiresAt: number
  buildNumber: number
  sha256: string
}

export type AppleStoreGrantItem = {
  id: string
  createdAt: number
  expiresAt: number
}

export const APPLE_BUNDLE_ID = 'local.lantern.apple'

const VERSION_COMPONENT = '(?:0|[1-9][0-9]{0,3})'
const VERSION_PATTERN = new RegExp(`^${VERSION_COMPONENT}\\.${VERSION_COMPONENT}\\.${VERSION_COMPONENT}$`)
const OS_COMPONENT = '(?:0|[1-9][0-9]?)'
const MIN_OS_PATTERN = new RegExp(`^(?:1[7-9]|[2-9][0-9])\\.${OS_COMPONENT}(?:\\.${OS_COMPONENT})?$`)
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const HEX32_PATTERN = /^[0-9a-f]{32}$/
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const TICKET_PATH_PREFIX = '/api/apple-app/manifest/'
const SOURCE_PATH_PREFIX = '/api/apple-app/altstore/'
const RELEASE_KEYS = [
  'schemaVersion',
  'bundleId',
  'buildNumber',
  'versionName',
  'sha256',
  'sizeBytes',
  'minOSVersion',
  'ipaPath',
  'manifestPath',
  'altstoreSourcePath',
  'homeServer',
  'distributionKind',
] as const
const TICKET_KEYS = ['buildNumber', 'sha256', 'manifestPath', 'expiresAt'] as const
const GRANT_KEYS = ['id', 'sourcePath', 'expiresAt', 'buildNumber', 'sha256'] as const
const GRANT_ITEM_KEYS = ['id', 'createdAt', 'expiresAt'] as const
const TICKET_TTL_MS = 300_000
const GRANT_MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000
const CLOCK_SKEW_MS = 60_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)
}

function validStrictIPv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return false
    if (Number(part) > 255) return false
  }
  return true
}

function validStrictHost(host: string): boolean {
  if (!host || host.length > 253 || host.endsWith('.')) return false
  if (host.startsWith('[') || host.endsWith(']')) {
    return host.startsWith('[') && host.endsWith(']') && host.length > 2
  }
  if (host !== host.toLowerCase()) return false
  const labels = host.split('.')
  for (const label of labels) {
    if (!label || label.length > 63 || label.startsWith('-') || label.endsWith('-')) return false
    if (!/^[a-z0-9-]+$/.test(label)) return false
  }
  const last = labels[labels.length - 1]
  if (/^[0-9]+$/.test(last) || last.startsWith('0x')) return validStrictIPv4(host)
  return true
}

function canonicalHttpsOrigin(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value !== value.trim()) return null
  if (!value.startsWith('https://')) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    return null
  if (!validStrictHost(url.hostname)) return null
  if (url.origin !== value) return null
  return value
}

function isCanonicalOpaqueToken(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 43) return false
  let last = -1
  for (let index = 0; index < value.length; index++) {
    const code = BASE64URL_ALPHABET.indexOf(value[index])
    if (code < 0) return false
    if (index === value.length - 1) last = code
  }
  return last >= 0 && last % 4 === 0
}

function validManifestPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(TICKET_PATH_PREFIX) || !value.endsWith('.plist')) return false
  const token = value.slice(TICKET_PATH_PREFIX.length, -'.plist'.length)
  return value === `${TICKET_PATH_PREFIX}${token}.plist` && isCanonicalOpaqueToken(token)
}

function validSourcePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(SOURCE_PATH_PREFIX) || !value.endsWith('.json')) return false
  const token = value.slice(SOURCE_PATH_PREFIX.length, -'.json'.length)
  return value === `${SOURCE_PATH_PREFIX}${token}.json` && isCanonicalOpaqueToken(token)
}

function validBuildNumber(value: unknown): value is number {
  return isFiniteInteger(value) && value >= 1 && value <= 9999
}

function validSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_PATTERN.test(value)
}

function validExpectedRelease(value: unknown): value is { buildNumber: number; sha256: string } {
  return isRecord(value) && validBuildNumber(value.buildNumber) && validSha256(value.sha256)
}

export function validateAppleRelease(value: unknown, expectedOrigin?: string): AppleRelease | null {
  if (!isRecord(value) || !hasExactKeys(value, RELEASE_KEYS)) return null
  if (value.schemaVersion !== 1) return null
  if (value.bundleId !== APPLE_BUNDLE_ID) return null
  if (!validBuildNumber(value.buildNumber)) return null
  if (typeof value.versionName !== 'string' || !VERSION_PATTERN.test(value.versionName)) return null
  if (!validSha256(value.sha256)) return null
  if (!isFiniteInteger(value.sizeBytes) || value.sizeBytes < 1 || value.sizeBytes > 268_435_456) return null
  if (typeof value.minOSVersion !== 'string' || !MIN_OS_PATTERN.test(value.minOSVersion)) return null
  if (value.distributionKind !== 'adhoc' && value.distributionKind !== 'enterprise' && value.distributionKind !== 'sideload')
    return null
  const homeServer = canonicalHttpsOrigin(value.homeServer)
  if (!homeServer) return null
  if (expectedOrigin !== undefined) {
    const expected = canonicalHttpsOrigin(expectedOrigin)
    if (!expected || homeServer !== expected) return null
  }
  if (value.ipaPath !== `/api/apple-app/${value.buildNumber}-${value.sha256}.ipa`) return null
  if (value.distributionKind === 'sideload') {
    if (value.manifestPath !== null) return null
    if (
      value.altstoreSourcePath !== null &&
      value.altstoreSourcePath !== '/api/apple-app/altstore/{ticket}.json'
    )
      return null
  } else {
    if (
      value.manifestPath !== null &&
      value.manifestPath !== '/api/apple-app/manifest/{ticket}.plist'
    )
      return null
    if (value.altstoreSourcePath !== null) return null
  }
  return value as AppleRelease
}

export function validateAppleTicket(
  value: unknown,
  expected: { buildNumber: number; sha256: string },
  now = Date.now(),
): AppleTicket | null {
  if (!validExpectedRelease(expected)) return null
  if (!isRecord(value) || !hasExactKeys(value, TICKET_KEYS)) return null
  if (value.buildNumber !== expected.buildNumber) return null
  if (value.sha256 !== expected.sha256) return null
  if (!validManifestPath(value.manifestPath)) return null
  if (!isFiniteInteger(value.expiresAt)) return null
  if (value.expiresAt <= now || value.expiresAt > now + TICKET_TTL_MS + CLOCK_SKEW_MS) return null
  return value as AppleTicket
}

export function validateAppleStoreGrant(
  value: unknown,
  expected: { buildNumber: number; sha256: string },
  now = Date.now(),
): AppleStoreGrant | null {
  if (!validExpectedRelease(expected)) return null
  if (!isRecord(value) || !hasExactKeys(value, GRANT_KEYS)) return null
  if (typeof value.id !== 'string' || !HEX32_PATTERN.test(value.id)) return null
  if (!validSourcePath(value.sourcePath)) return null
  if (value.buildNumber !== expected.buildNumber) return null
  if (value.sha256 !== expected.sha256) return null
  if (!isFiniteInteger(value.expiresAt)) return null
  if (value.expiresAt <= now || value.expiresAt > now + GRANT_MAX_TTL_MS + CLOCK_SKEW_MS) return null
  return value as AppleStoreGrant
}

export function validateAppleStoreGrantList(value: unknown): AppleStoreGrantItem[] | null {
  if (!isRecord(value) || !hasExactKeys(value, ['items'])) return null
  if (!Array.isArray(value.items) || value.items.length > 64) return null
  const items: AppleStoreGrantItem[] = []
  const seen = new Set<string>()
  for (const item of value.items) {
    if (!isRecord(item) || !hasExactKeys(item, GRANT_ITEM_KEYS)) return null
    if (typeof item.id !== 'string' || !HEX32_PATTERN.test(item.id) || seen.has(item.id)) return null
    if (!isFiniteInteger(item.createdAt) || item.createdAt <= 0 || item.createdAt > Number.MAX_SAFE_INTEGER) return null
    if (!isFiniteInteger(item.expiresAt) || item.expiresAt <= item.createdAt || item.expiresAt > Number.MAX_SAFE_INTEGER)
      return null
    seen.add(item.id)
    items.push({ id: item.id, createdAt: item.createdAt, expiresAt: item.expiresAt })
  }
  return items
}

export function makeOtaInstallUrl(manifestPath: string, origin: string): string | null {
  const base = canonicalHttpsOrigin(origin)
  if (!base || !validManifestPath(manifestPath)) return null
  return `itms-services://?action=download-manifest&url=${encodeURIComponent(`${base}${manifestPath}`)}`
}

export function makeStoreLink(store: AppleStoreScheme, sourcePath: string, origin: string): string | null {
  const base = canonicalHttpsOrigin(origin)
  if (!base || !validSourcePath(sourcePath)) return null
  const scheme = store === 'altstore-classic' ? 'altstore-classic' : store === 'altstore' ? 'altstore' : 'sidestore'
  return `${scheme}://source?url=${encodeURIComponent(`${base}${sourcePath}`)}`
}

export function makeSourceUrl(sourcePath: string, origin: string): string | null {
  const base = canonicalHttpsOrigin(origin)
  if (!base || !validSourcePath(sourcePath)) return null
  return `${base}${sourcePath}`
}

export function makeConnectUrl(origin: string): string | null {
  const base = canonicalHttpsOrigin(origin)
  if (!base) return null
  return `lantern://connect?server=${encodeURIComponent(base)}`
}

export function isAppleMobileBrowser(
  source: string | { userAgent?: string; maxTouchPoints?: number; platform?: string },
  maxTouchPoints = 0,
  platform = '',
) {
  const userAgent = typeof source === 'string' ? source : (source.userAgent ?? '')
  const touches = typeof source === 'string' ? maxTouchPoints : (source.maxTouchPoints ?? 0)
  const devicePlatform = typeof source === 'string' ? platform : (source.platform ?? '')
  if (/\b(iPhone|iPad|iPod)\b/i.test(userAgent)) return true
  return touches > 1 && (/\bMacintosh\b/i.test(userAgent) || devicePlatform === 'MacIntel')
}
