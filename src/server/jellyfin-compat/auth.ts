import { randomInt } from 'node:crypto'
import { active, attachAccount, authenticate, profiles, requireManager } from '../domain.ts'
import { SESSION_DURATION, attachGrant, identityEvent, touchGrant } from '../sessions.ts'
import { HttpError, digest, fail, id, type Row, type Store } from '../store.ts'
import type { Profile } from '../../lib/types.ts'
import { compatConfig, type JellyfinCompatConfig } from './config.ts'
import { CompatIds } from './ids.ts'

export type ClientInfo = { client: string; device: string; deviceId: string; version: string }
export type CompatDeviceRow = {
  device_token: string
  key_id: string
  kind: 'session' | 'api-key'
  profile_id: string
  account_id: string
  client: string
  device_name: string
  device_id: string
  app_version: string
  created_at: number
  last_seen_at: number | null
  capabilities: string
}
export type CompatContext = {
  store: Store
  config: JellyfinCompatConfig
  ids: CompatIds
  device: string
  profile: Profile
  row: CompatDeviceRow
}

const TOKEN = /^[a-f0-9]{32}$/
const QUICK_CONNECT_MS = 10 * 60000
const API_KEY_RENEW_MS = 7 * 86400000
const REVEAL_MS = 5 * 60000
const attemptsByStore = new WeakMap<Store, Map<string, { count: number; expires: number }>>()
const revealed = new WeakMap<
  Store,
  Map<string, { token: string; creator: string; until: number }>
>()

export function limitAttempts(store: Store, key: string, maximum = 10) {
  const attempts =
    attemptsByStore.get(store) ?? new Map<string, { count: number; expires: number }>()
  attemptsByStore.set(store, attempts)
  const now = Date.now()
  if (attempts.size > 5000) for (const [k, v] of attempts) if (v.expires < now) attempts.delete(k)
  const bucket = attempts.get(key)
  if (!bucket || bucket.expires < now) attempts.set(key, { count: 1, expires: now + 60000 })
  else if (++bucket.count > maximum) fail(429, 'Too many attempts. Please try again in a minute.')
}

function headerFields(value: string | null) {
  const fields = new Map<string, string>()
  if (!value) return fields
  const body = value.replace(/^\s*(MediaBrowser|Emby)\s+/i, '')
  for (const match of body.matchAll(/([A-Za-z]+)="([^"]*)"/g)) {
    let decoded = match[2]
    try {
      decoded = decodeURIComponent(match[2].replace(/\+/g, ' '))
    } catch {}
    fields.set(match[1].toLowerCase(), decoded)
  }
  return fields
}

function queryValue(url: URL, ...names: string[]) {
  for (const [key, value] of url.searchParams) if (names.includes(key.toLowerCase())) return value
  return null
}

const clip = (value: string | undefined, fallback: string) =>
  (value ?? '').trim().slice(0, 100) || fallback

export function clientInfo(request: Request, url: URL): ClientInfo {
  const fields = headerFields(
    request.headers.get('Authorization') ?? request.headers.get('X-Emby-Authorization'),
  )
  return {
    client: clip(fields.get('client'), 'Jellyfin client'),
    device: clip(fields.get('device'), 'Unknown device'),
    deviceId: clip(fields.get('deviceid') ?? queryValue(url, 'deviceid') ?? undefined, ''),
    version: clip(fields.get('version'), '0'),
  }
}

export function requestToken(request: Request, url: URL) {
  const fields = headerFields(
    request.headers.get('Authorization') ?? request.headers.get('X-Emby-Authorization'),
  )
  return (
    fields.get('token') ||
    request.headers.get('X-Emby-Token') ||
    request.headers.get('X-MediaBrowser-Token') ||
    queryValue(url, 'api_key', 'apikey') ||
    null
  )
}

function compatDevice(store: Store, device: string) {
  return store.one<CompatDeviceRow>(
    'SELECT c.* FROM jellyfin_compat_devices c JOIN devices d ON d.token=c.device_token WHERE c.device_token=? AND d.expires_at>?',
    device,
    Date.now(),
  )
}

function liveProfile(store: Store, device: string, profileId: string) {
  let profile: Profile
  try {
    profile = active(store, device)
  } catch (error) {
    if (error instanceof HttpError) return fail(401, 'This Jellyfin sign-in is no longer valid.')
    throw error
  }
  if (profile.id !== profileId) return fail(401, 'This Jellyfin sign-in is no longer valid.')
  return profile
}

function withoutWaiting(store: Store, write: () => void) {
  const timeout = store.one<{ timeout: number }>('PRAGMA busy_timeout')!.timeout
  try {
    store.db.exec('PRAGMA busy_timeout=0')
    write()
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('errcode' in error) ||
      ![5, 6].includes(Number(error.errcode) & 0xff)
    )
      throw error
  } finally {
    store.db.exec('PRAGMA busy_timeout=' + timeout)
  }
}

export function contextForDevice(
  store: Store,
  config: JellyfinCompatConfig,
  ids: CompatIds,
  device: string,
): CompatContext {
  const row = compatDevice(store, device) ?? fail(401, 'This Jellyfin sign-in is no longer valid.')
  const profile = liveProfile(store, device, row.profile_id)
  return { store, config, ids, device, profile, row }
}

export function authenticateRequest(
  store: Store,
  config: JellyfinCompatConfig,
  ids: CompatIds,
  request: Request,
  url: URL,
): CompatContext {
  const raw = requestToken(request, url)
  if (!raw || !TOKEN.test(raw)) return fail(401, 'Sign in to continue.')
  const context = contextForDevice(store, config, ids, digest(raw))
  const now = Date.now()
  if (context.row.kind === 'api-key') renewApiKey(store, context)
  touchGrant(store, context.device, context.profile.accountId)
  if (context.row.last_seen_at == null || context.row.last_seen_at < now - 60000)
    withoutWaiting(store, () =>
      store.run(
        'UPDATE jellyfin_compat_devices SET last_seen_at=? WHERE device_token=? AND (last_seen_at IS NULL OR last_seen_at<?)',
        now,
        context.device,
        now - 60000,
      ),
    )
  return context
}

function apiKeyRenewalDue(store: Store, context: CompatContext) {
  const grant = store.one<{ expires_at: number }>(
    'SELECT MIN(s.expires_at,d.expires_at) expires_at FROM account_sessions s JOIN devices d ON d.token=s.device_token WHERE s.device_token=? AND s.account_id=?',
    context.device,
    context.profile.accountId,
  )
  return !!grant && grant.expires_at <= Date.now() + SESSION_DURATION - API_KEY_RENEW_MS
}

function renewApiKey(store: Store, context: CompatContext) {
  if (!apiKeyRenewalDue(store, context)) return
  withoutWaiting(store, () =>
    store.transaction(() => {
      const current = contextForDevice(store, context.config, context.ids, context.device)
      if (
        current.row.kind !== 'api-key' ||
        current.row.key_id !== context.row.key_id ||
        current.profile.id !== context.profile.id ||
        current.profile.accountId !== context.profile.accountId
      )
        fail(401, 'This Jellyfin sign-in is no longer valid.')
      if (!apiKeyRenewalDue(store, current)) return
      store.run(
        'UPDATE devices SET expires_at=? WHERE token=?',
        Date.now() + SESSION_DURATION,
        context.device,
      )
      attachGrant(store, context.device, context.profile.accountId)
    }),
  )
}

function parseHandle(handle: string) {
  const normalized = handle.normalize('NFKC').trim()
  const slash = normalized.indexOf('/')
  return slash < 0
    ? { username: normalized.toLowerCase(), profileName: null }
    : {
        username: normalized.slice(0, slash).trim().toLowerCase(),
        profileName: normalized.slice(slash + 1).trim(),
      }
}

function chooseProfile(store: Store, accountId: string, profileName: string | null): Row {
  const rows = store.all(
    'SELECT * FROM profiles WHERE account_id=? AND disabled=0 ORDER BY is_manager DESC,rowid',
    accountId,
  )
  const matches = profileName
    ? rows.filter((row) => String(row.name).toLowerCase() === profileName.toLowerCase())
    : rows.filter((row) => row.is_manager)
  if (matches.length !== 1) return fail(401, 'The username or password is incorrect.')
  if (matches[0].pin)
    return fail(401, 'This profile is protected by a PIN. Connect it with Quick Connect instead.')
  return matches[0]
}

function writeToken(
  store: Store,
  accountId: string,
  profileId: string,
  client: ClientInfo,
  kind: 'session' | 'api-key',
  credential?: string,
) {
  const raw = id()
  const device = digest(raw)
  const live = store.one('SELECT password,disabled FROM accounts WHERE id=?', accountId)
  if (!live || live.disabled || (credential && live.password !== credential))
    fail(401, 'Household access changed. Sign in again.')
  if (kind === 'session')
    for (const previous of store.all<{ device_token: string }>(
      "SELECT device_token FROM jellyfin_compat_devices WHERE profile_id=? AND device_id=? AND kind='session'",
      profileId,
      client.deviceId,
    ))
      store.run('DELETE FROM devices WHERE token=?', previous.device_token)
  store.run(
    'INSERT INTO devices (token,expires_at) VALUES (?,?)',
    device,
    Date.now() + SESSION_DURATION,
  )
  attachAccount(store, device, accountId)
  store.run('UPDATE devices SET active_profile_id=? WHERE token=?', profileId, device)
  if (!profiles(store, device).some((profile) => profile.id === profileId))
    fail(401, 'This profile cannot sign in.')
  store.run(
    'UPDATE account_sessions SET label=? WHERE device_token=? AND account_id=?',
    `${kind === 'api-key' ? 'Jellyfin API key' : 'Jellyfin'} · ${client.client} · ${client.device}`.slice(
      0,
      120,
    ),
    device,
    accountId,
  )
  store.run(
    'INSERT INTO jellyfin_compat_devices (device_token,key_id,kind,profile_id,account_id,client,device_name,device_id,app_version,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    device,
    id(),
    kind,
    profileId,
    accountId,
    client.client,
    client.device,
    client.deviceId,
    client.version,
    Date.now(),
    Date.now(),
  )
  identityEvent(
    store,
    accountId,
    profileId,
    kind === 'api-key' ? 'jellyfin-api-key-created' : 'jellyfin-signed-in',
    null,
    { client: client.client, device: client.device },
  )
  return { raw, device }
}

export function issueToken(
  store: Store,
  accountId: string,
  profileId: string,
  client: ClientInfo,
  kind: 'session' | 'api-key',
) {
  if (!client.deviceId) fail(400, 'The client did not identify its device.')
  return store.transaction(() => writeToken(store, accountId, profileId, client, kind))
}

export async function authenticateByName<T>(
  store: Store,
  username: unknown,
  password: unknown,
  client: ClientInfo,
  respond: (issued: ReturnType<typeof writeToken>) => T,
) {
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim())
    return fail(400, 'Enter a username and password.')
  if (username.length > 200 || password.length > 256)
    return fail(400, 'Check the fields and try again.')
  const handle = parseHandle(username)
  limitAttempts(store, `jellyfin-login:${handle.username}`)
  const account = store.one<Row>('SELECT id FROM accounts WHERE username=?', handle.username)
  if (!account || (account.id === 'demo-household' && !store.options.demo))
    return fail(401, 'The username or password is incorrect.')
  let authenticated: { accountId: string; credential: string }
  try {
    authenticated = await authenticate(store, handle.username, password)
  } catch (error) {
    if (error instanceof HttpError && error.status !== 429)
      return fail(401, 'The username or password is incorrect.')
    throw error
  }
  chooseProfile(store, authenticated.accountId, handle.profileName)
  if (!client.deviceId) fail(400, 'The client did not identify its device.')
  return store.transaction(() => {
    const profile = chooseProfile(store, authenticated.accountId, handle.profileName)
    return respond(
      writeToken(
        store,
        authenticated.accountId,
        profile.id,
        client,
        'session',
        authenticated.credential,
      ),
    )
  })
}

export function logout(store: Store, context: CompatContext) {
  store.transaction(() => {
    identityEvent(
      store,
      context.profile.accountId,
      context.profile.id,
      'jellyfin-signed-out',
      null,
      {
        client: context.row.client,
      },
    )
    store.run('DELETE FROM devices WHERE token=?', context.device)
  })
}

export function initiateQuickConnect(
  store: Store,
  config: JellyfinCompatConfig,
  client: ClientInfo,
) {
  if (!config.quickConnect) fail(401, 'Quick Connect is disabled on this server.')
  if (!client.deviceId) fail(400, 'The client did not identify its device.')
  limitAttempts(store, 'jellyfin-quick-connect', 30)
  store.run('DELETE FROM jellyfin_compat_quick_connect WHERE expires_at<?', Date.now())
  if (store.one<{ n: number }>('SELECT COUNT(*) n FROM jellyfin_compat_quick_connect')!.n >= 100)
    fail(429, 'Too many pending Quick Connect requests. Try again later.')
  const secret = id() + id()
  let code = ''
  do code = String(randomInt(0, 1000000)).padStart(6, '0')
  while (store.one('SELECT 1 FROM jellyfin_compat_quick_connect WHERE code=?', code))
  const now = Date.now()
  store.run(
    'INSERT INTO jellyfin_compat_quick_connect (secret_hash,code,client,device_name,device_id,app_version,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)',
    digest(secret),
    code,
    client.client,
    client.device,
    client.deviceId,
    client.version,
    now,
    now + QUICK_CONNECT_MS,
  )
  return quickConnectState(store, secret)
}

function pendingBySecret(store: Store, secret: unknown) {
  if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret))
    return fail(404, 'Unknown Quick Connect request.')
  return (
    store.one<Row>(
      'SELECT * FROM jellyfin_compat_quick_connect WHERE secret_hash=? AND expires_at>?',
      digest(secret),
      Date.now(),
    ) ?? fail(404, 'Unknown Quick Connect request.')
  )
}

export function quickConnectState(store: Store, secret: unknown) {
  const row = pendingBySecret(store, secret)
  return {
    Authenticated: !!row.approved_at,
    Secret: secret as string,
    Code: row.code,
    DeviceId: row.device_id,
    DeviceName: row.device_name,
    AppName: row.client,
    AppVersion: row.app_version,
    DateAdded: new Date(row.created_at).toISOString(),
  }
}

const SWITCHED_OFF: unknown[] = [undefined, '', false, 'off', 'false']

export function quickConnectAvailable(store: Store) {
  const options = store.options.jellyfinCompat
  if (!options || SWITCHED_OFF.includes(options.enabled)) return false
  if (SWITCHED_OFF.slice(2).includes(options.quickConnect)) return false
  try {
    return compatConfig(store)?.quickConnect === true
  } catch {
    return false
  }
}

export function quickConnectBinding(row: Row) {
  return digest(`lantern-quick-connect-binding\0${row.secret_hash}`).slice(0, 32)
}

function pendingByCode(store: Store, profile: Profile, code: unknown) {
  limitAttempts(store, `jellyfin-quick-connect-authorize:${profile.id}`)
  if (typeof code !== 'string' || !/^\d{6}$/.test(code))
    return fail(404, 'Unknown Quick Connect code.')
  return (
    store.one<Row>(
      'SELECT * FROM jellyfin_compat_quick_connect WHERE code=? AND expires_at>? AND approved_at IS NULL',
      code,
      Date.now(),
    ) ?? fail(404, 'Unknown Quick Connect code.')
  )
}

export function previewQuickConnect(store: Store, profile: Profile, code: unknown) {
  const row = pendingByCode(store, profile, code)
  return {
    Code: row.code,
    AppName: row.client,
    AppVersion: row.app_version,
    DeviceName: row.device_name,
    DateAdded: new Date(row.created_at).toISOString(),
    ExpiresAt: new Date(row.expires_at).toISOString(),
    Binding: quickConnectBinding(row),
    ProfileId: profile.id,
    ProfileName: profile.name,
  }
}

export function authorizeQuickConnect(
  store: Store,
  profile: Profile,
  code: unknown,
  binding?: string | null,
) {
  pendingByCode(store, profile, code)
  return store.transaction(() => {
    const row =
      store.one<Row>(
        'SELECT * FROM jellyfin_compat_quick_connect WHERE code=? AND expires_at>? AND approved_at IS NULL',
        code as string,
        Date.now(),
      ) ?? fail(404, 'Unknown Quick Connect code.')
    if (binding != null && binding !== quickConnectBinding(row))
      fail(409, 'This code now belongs to a different app. Look it up again.')
    store.run(
      'UPDATE jellyfin_compat_quick_connect SET profile_id=?,account_id=?,approved_at=? WHERE secret_hash=?',
      profile.id,
      profile.accountId,
      Date.now(),
      row.secret_hash,
    )
    identityEvent(store, profile.accountId, profile.id, 'jellyfin-quick-connect-approved', null, {
      client: row.client,
      device: row.device_name,
    })
    return true
  })
}

export function authenticateWithQuickConnect(store: Store, secret: unknown, client: ClientInfo) {
  const row = pendingBySecret(store, secret)
  if (!row.approved_at || !row.profile_id)
    return fail(401, 'This Quick Connect request is not approved.')
  if (!client.deviceId) return fail(400, 'The client did not identify its device.')
  store.run('DELETE FROM jellyfin_compat_quick_connect WHERE secret_hash=?', row.secret_hash)
  const profile = store.one<Row>('SELECT * FROM profiles WHERE id=? AND disabled=0', row.profile_id)
  if (!profile || profile.account_id !== row.account_id)
    return fail(401, 'This profile cannot sign in.')
  return issueToken(store, row.account_id, row.profile_id, client, 'session')
}

export function nativeCookieProfile(store: Store, request: Request, url: URL): Profile | null {
  const raw = request.headers
    .get('Cookie')
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('lantern_device='))
    ?.slice('lantern_device='.length)
  if (!raw || !/^[a-f0-9]{64}$/.test(raw)) return null
  if (request.headers.get('X-Lantern-Request') !== '1')
    fail(403, 'This request must originate from Lantern.')
  const origin = request.headers.get('Origin')
  if (origin && origin !== url.origin) fail(403, 'Cross-origin requests are not allowed.')
  const device = digest(raw)
  if (compatDevice(store, device)) return null
  const profile = active(store, device)
  if (request.headers.get('X-Lantern-Profile') !== profile.id)
    fail(409, 'The active profile changed. Choose your profile again.')
  return profile
}

function requireAdministrator(store: Store, profile: Profile) {
  if (profile.accountId === 'demo-household') fail(403, 'Use a native administrator account.')
  requireManager(store, profile, true)
}

export function createApiKey(store: Store, context: CompatContext, app: unknown) {
  requireAdministrator(store, context.profile)
  const name = typeof app === 'string' ? app.trim() : ''
  if (!/^[\x20-\x7e]{1,60}$/.test(name)) fail(400, 'Name the application for this key.')
  limitAttempts(store, `jellyfin-api-key:${context.profile.accountId}`)
  const issued = issueToken(
    store,
    context.profile.accountId,
    context.profile.id,
    { client: name, device: 'API key', deviceId: `api-key-${id()}`, version: '0' },
    'api-key',
  )
  const reveal = revealed.get(store) ?? new Map()
  revealed.set(store, reveal)
  for (const [key, value] of reveal) if (value.until < Date.now()) reveal.delete(key)
  reveal.set(issued.device, {
    token: issued.raw,
    creator: context.device,
    until: Date.now() + REVEAL_MS,
  })
}

export function listApiKeys(store: Store, context: CompatContext) {
  requireAdministrator(store, context.profile)
  const reveal = revealed.get(store)
  const rows = store.all<CompatDeviceRow & { expires_at: number }>(
    "SELECT c.*,d.expires_at FROM jellyfin_compat_devices c JOIN devices d ON d.token=c.device_token WHERE c.kind='api-key' AND c.account_id=? AND d.expires_at>? ORDER BY c.created_at,c.rowid",
    context.profile.accountId,
    Date.now(),
  )
  const items = rows.map((row) => {
    const shown = reveal?.get(row.device_token)
    return {
      Id: 0,
      AccessToken:
        shown && shown.creator === context.device && shown.until > Date.now() ? shown.token : '',
      DeviceId: row.device_id,
      AppName: row.client,
      AppVersion: row.app_version,
      DeviceName: row.device_name,
      UserId: context.ids.id('user', row.profile_id),
      IsActive: true,
      DateCreated: new Date(row.created_at).toISOString(),
      DateRevoked: null,
      DateLastActivity: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null,
      UserName: null,
    }
  })
  return { Items: items, TotalRecordCount: items.length, StartIndex: 0 }
}

export function revokeApiKey(store: Store, context: CompatContext, key: string) {
  requireAdministrator(store, context.profile)
  if (!TOKEN.test(key)) fail(404, 'Unknown API key.')
  store.transaction(() => {
    const row =
      store.one<CompatDeviceRow>(
        "SELECT * FROM jellyfin_compat_devices WHERE device_token=? AND kind='api-key' AND account_id=?",
        digest(key),
        context.profile.accountId,
      ) ?? fail(404, 'Unknown API key.')
    store.run('DELETE FROM devices WHERE token=?', row.device_token)
    identityEvent(
      store,
      context.profile.accountId,
      context.profile.id,
      'jellyfin-api-key-revoked',
      null,
      {
        client: row.client,
      },
    )
  })
}
