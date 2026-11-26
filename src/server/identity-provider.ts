import { z } from 'zod'
import type {
  IdentityProviderAccount,
  IdentityProviderBootstrap,
  IdentityProviderHousehold,
  IdentityProviderInvitation,
  IdentityProviderStart,
} from '../lib/identity-provider.ts'
import type { Profile } from '../lib/types.ts'
import { active, attachAccount, bootstrap, requireManager } from './domain.ts'
import {
  identityProviderConfig,
  identityProviderState,
  type IdentityProviderConfig,
} from './identity-provider-config.ts'
import {
  ProviderError,
  authorizationUrl,
  completeAuthorization,
  newAuthorizationSecrets,
  type AuthorizationRequest,
  type VerifiedIdentity,
} from './identity-provider-oidc.ts'
import { attachedAccount, identityEvent, revokeHousehold } from './sessions.ts'
import { WAITING_FOR_FIRST_SIGN_IN } from './account-setup.ts'
import {
  HttpError,
  checkPassword,
  digest,
  fail,
  hashPassword,
  id,
  type Row,
  type Store,
} from './store.ts'

const ATTEMPT_MS = 10 * 60000
const PROOF_MS = 5 * 60000
const INVITATION_MS = 24 * 3600000
const MAX_PENDING_ATTEMPTS = 200
const AUTH_TIME_TOLERANCE_S = 30
const BROWSER_COOKIE = 'lantern_oidc_browser'
const NO_LOCAL_PASSWORD = 'identity-provider:no-local-password:'
const MIGRATION_PENDING = 'jellyfin-migration-pending:'

type Purpose = 'sign-in' | 'invitation' | 'link' | 'password'
type Outcome =
  | 'signed-in'
  | 'linked'
  | 'password'
  | 'denied'
  | 'unavailable'
  | 'failed'
  | 'expired'
  | 'browser'
  | 'not-linked'
  | 'disabled'
  | 'conflict'
  | 'mismatch'

export type NativeSession = { device: string; cookie: string }
export type IdentityProviderRoute = {
  store: Store
  request: Request
  url: URL
  method: string
  path: string
  device: string | null
  newSession: () => NativeSession
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
  limit: (key: string, maximum?: number) => void
}

const ensured = new WeakSet<Store>()
const buckets = new WeakMap<Store, Map<string, { count: number; expires: number }>>()

function limitPerServer(store: Store, key: string, maximum: number) {
  const now = Date.now()
  const server = buckets.get(store) ?? new Map<string, { count: number; expires: number }>()
  buckets.set(store, server)
  const bucket = server.get(key)
  if (!bucket || bucket.expires < now) server.set(key, { count: 1, expires: now + 60000 })
  else if (++bucket.count > maximum)
    fail(429, 'Too many single sign-on attempts. Try again in a minute.')
}
export function ensureIdentityProviderSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS identity_provider_links (
      issuer TEXT NOT NULL, subject TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id),
      method TEXT NOT NULL CHECK(method IN ('owner','invitation','created')), created_by TEXT,
      created_at INTEGER NOT NULL, last_sign_in_at INTEGER,
      PRIMARY KEY(issuer,subject), UNIQUE(account_id,issuer)
    );
    CREATE TABLE IF NOT EXISTS identity_provider_attempts (
      state_hash TEXT PRIMARY KEY,
      purpose TEXT NOT NULL CHECK(purpose IN ('sign-in','invitation','link','password')),
      browser_hash TEXT NOT NULL, verifier TEXT NOT NULL, nonce TEXT NOT NULL,
      issuer TEXT NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
      device_token TEXT, account_id TEXT, profile_id TEXT, credential_hash TEXT, invitation_hash TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS identity_provider_attempts_browser ON identity_provider_attempts(browser_hash);
    CREATE TABLE IF NOT EXISTS identity_provider_invitations (
      token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id),
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS identity_provider_proofs (
      device_token TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id),
      profile_id TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL,
      verified_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(device_token,account_id)
    );
  `)
  ensured.add(store)
}

export function hasLocalPassword(password: string) {
  return password.startsWith('scrypt:')
}

export function identityProviderBootstrap(store: Store): IdentityProviderBootstrap | null {
  try {
    const current = identityProviderState(store)
    return current.state === 'ready'
      ? { name: current.config.name, origin: current.config.origin }
      : null
  } catch {
    return null
  }
}

export function identityProviderSignInRoutes(store: Store): Map<string, string> {
  let current: ReturnType<typeof identityProviderState>
  try {
    current = identityProviderState(store)
  } catch {
    return new Map()
  }
  if (
    current.state !== 'ready' ||
    !store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='identity_provider_links'")
  )
    return new Map()
  const { config } = current
  return new Map(
    store
      .all(
        `SELECT l.account_id FROM identity_provider_links l JOIN accounts a ON a.id=l.account_id
         WHERE l.issuer=? AND a.disabled=0 AND a.id<>'demo-household'`,
        config.issuer,
      )
      .map((r) => [r.account_id as string, config.name]),
  )
}

const json = (value: unknown, status = 200, headers?: Headers) => {
  const response = Response.json(value, { status, headers })
  response.headers.set('Cache-Control', 'no-store')
  response.headers.set('X-Content-Type-Options', 'nosniff')
  return response
}

function readCookie(request: Request, name: string) {
  return (
    request.headers
      .get('Cookie')
      ?.split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? null
  )
}

function browserCookie(config: IdentityProviderConfig, value: string, maxAge: number) {
  return `${BROWSER_COOKIE}=${value}; Path=/api/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.secure ? '; Secure' : ''}`
}

function account(store: Store, accountId: string) {
  return store.one('SELECT * FROM accounts WHERE id=?', accountId)
}

function linkFor(store: Store, issuer: string, subject: string) {
  return store.one(
    'SELECT * FROM identity_provider_links WHERE issuer=? AND subject=?',
    issuer,
    subject,
  )
}

function accountLink(store: Store, issuer: string, accountId: string) {
  return store.one(
    'SELECT * FROM identity_provider_links WHERE issuer=? AND account_id=?',
    issuer,
    accountId,
  )
}

function migrationPending(store: Store, accountId: string) {
  if (
    !store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migration_activations'",
    )
  )
    return false
  return !!store.one(
    `SELECT 1 FROM jellyfin_migration_activations v JOIN accounts a ON a.id=v.account_id
     WHERE v.account_id=? AND ${WAITING_FOR_FIRST_SIGN_IN}`,
    accountId,
  )
}

function currentProfile(route: IdentityProviderRoute): { device: string; profile: Profile } {
  if (!route.device) return fail(401, 'Sign in to continue.')
  const profile = active(route.store, route.device)
  const expected = route.request.headers.get('X-Lantern-Profile')
  if (expected && expected !== profile.id)
    fail(409, 'The active profile changed. Choose your profile again.')
  return { device: route.device, profile }
}

function owner(route: IdentityProviderRoute) {
  const { device, profile } = currentProfile(route)
  const row = requireManager(route.store, profile)
  if (row.id === 'demo-household')
    fail(403, 'Single sign-on is unavailable for the public demo household.')
  return { device, profile, account: attachedAccount(route.store, device, profile.accountId) }
}

async function householdPassword(
  store: Store,
  device: string,
  accountId: string,
  password: string,
) {
  const row = attachedAccount(store, device, accountId)
  if (!hasLocalPassword(row.password) || !(await checkPassword(password, row.password)))
    fail(403, 'The household password is incorrect.')
  return () => {
    const live = attachedAccount(store, device, accountId)
    if (live.password !== row.password) fail(409, 'Household access changed. Sign in again.')
    return live
  }
}

async function administrator(route: IdentityProviderRoute, password: string) {
  const { device, profile } = currentProfile(route)
  const admin = requireManager(route.store, profile, true)
  if (admin.id === 'demo-household') fail(403, 'Use a native administrator account.')
  const proof = await householdPassword(route.store, device, admin.id, password)
  return {
    device,
    profile,
    check: () => {
      proof()
      if (active(route.store, device).id !== profile.id) fail(409, 'The active profile changed.')
      return requireManager(route.store, profile, true)
    },
  }
}

function startAttempt(
  route: IdentityProviderRoute,
  config: IdentityProviderConfig,
  purpose: Purpose,
  bound: {
    device?: string
    accountId?: string
    profileId?: string
    credential?: string
    invitation?: string
  },
) {
  const { store } = route
  const now = Date.now()
  store.run('DELETE FROM identity_provider_attempts WHERE expires_at<=?', now)
  store.run('DELETE FROM identity_provider_proofs WHERE expires_at<=?', now)
  if (
    store.one<{ n: number }>('SELECT COUNT(*) n FROM identity_provider_attempts')!.n >=
    MAX_PENDING_ATTEMPTS
  )
    fail(429, 'Too many single sign-on attempts are waiting. Try again in a few minutes.')
  const existing = readCookie(route.request, BROWSER_COOKIE)
  const browser = existing && /^[a-f0-9]{64}$/.test(existing) ? existing : id() + id()
  const secrets = newAuthorizationSecrets()
  const request: AuthorizationRequest = {
    ...secrets,
    prompt: purpose === 'sign-in' ? null : 'login',
    maxAge: purpose === 'password' ? 0 : null,
  }
  store.run(
    `INSERT INTO identity_provider_attempts (state_hash,purpose,browser_hash,verifier,nonce,issuer,client_id,redirect_uri,
     device_token,account_id,profile_id,credential_hash,invitation_hash,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    digest(secrets.state),
    purpose,
    digest(browser),
    secrets.verifier,
    secrets.nonce,
    config.issuer,
    config.clientId,
    config.redirectUri,
    bound.device ?? null,
    bound.accountId ?? null,
    bound.profileId ?? null,
    bound.credential ? digest(bound.credential) : null,
    bound.invitation ?? null,
    now,
    now + ATTEMPT_MS,
  )
  return { request, browser }
}

const startInput = z.discriminatedUnion('purpose', [
  z.object({ purpose: z.literal('sign-in') }).strict(),
  z
    .object({ purpose: z.literal('invitation'), invitation: z.string().regex(/^[a-f0-9]{64}$/) })
    .strict(),
  z
    .object({
      purpose: z.literal('link'),
      accountId: z.string().min(1).max(100),
      password: z.string().min(1).max(256),
    })
    .strict(),
  z.object({ purpose: z.literal('password') }).strict(),
])

async function start(route: IdentityProviderRoute): Promise<Response> {
  const { store, request } = route
  const config = identityProviderConfig(store)
  const origin = request.headers.get('Origin')
  if (origin && origin !== config.origin)
    return json(
      {
        error: `Start single sign-on from ${config.origin}.`,
        code: 'identity-provider-origin',
        origin: config.origin,
      },
      409,
    )
  limitPerServer(route.store, 'start', 60)
  const input = await route.parse(startInput)
  let bound: Parameters<typeof startAttempt>[3] = {}
  if (input.purpose === 'invitation') {
    const invitation = store.one(
      'SELECT * FROM identity_provider_invitations WHERE token_hash=? AND expires_at>?',
      digest(input.invitation),
      Date.now(),
    )
    if (!invitation) fail(404, 'This invitation has expired or was already used.')
    bound = { invitation: invitation!.token_hash, accountId: invitation!.account_id }
  } else if (input.purpose === 'link') {
    const { device, profile } = owner(route)
    if (input.accountId !== profile.accountId)
      fail(403, 'Link single sign-on to your own household.')
    route.limit(`manage:${device}`)
    const check = await householdPassword(store, device, profile.accountId, input.password)
    const live = check()
    if (accountLink(store, config.issuer, live.id))
      fail(409, 'This household is already linked to single sign-on.')
    bound = { device, accountId: live.id, profileId: profile.id, credential: live.password }
  } else if (input.purpose === 'password') {
    const { device, profile, account: row } = owner(route)
    if (!accountLink(store, config.issuer, row.id))
      fail(409, 'This household is not linked to single sign-on.')
    if (hasLocalPassword(row.password)) fail(409, 'Use Change password for this household.')
    if (row.password.startsWith(MIGRATION_PENDING))
      fail(409, 'This household moved from Jellyfin. Ask an administrator to finish its sign-in.')
    bound = { device, accountId: row.id, profileId: profile.id }
  }
  const attempt = startAttempt(route, config, input.purpose, bound)
  let url: string
  try {
    url = await authorizationUrl(store, config, attempt.request)
  } catch (error) {
    store.run(
      'DELETE FROM identity_provider_attempts WHERE state_hash=?',
      digest(attempt.request.state),
    )
    if (error instanceof ProviderError)
      fail(502, `${config.name} is unavailable right now. You can still sign in with a password.`)
    throw error
  }
  const headers = new Headers({ 'Set-Cookie': browserCookie(config, attempt.browser, 600) })
  return json({ authorizationUrl: url } satisfies IdentityProviderStart, 200, headers)
}

function redirect(config: IdentityProviderConfig, target: string, cookies: string[]) {
  const headers = new Headers({
    Location: `${config.origin}${target}`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  })
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  return new Response(null, { status: 303, headers })
}

function outcomeTarget(purpose: Purpose | null, outcome: Outcome, landing = '/profiles') {
  if (outcome === 'signed-in') return landing
  const page = purpose === 'link' || purpose === 'password' ? '/household' : '/signin'
  return `${page}?sso=${outcome}`
}

function refuseSignIn(store: Store, accountId: string, reason: string) {
  identityEvent(store, accountId, null, 'identity-provider-sign-in-refused', null, { reason })
}

function signIn(
  route: IdentityProviderRoute,
  config: IdentityProviderConfig,
  identity: VerifiedIdentity,
  accountId: string,
): { outcome: Outcome; session?: NativeSession; landing?: string } {
  const { store } = route
  const live = account(store, accountId)
  const link = linkFor(store, identity.issuer, identity.subject)
  if (!live || !link || link.account_id !== accountId) return { outcome: 'not-linked' }
  if (live.disabled || live.id === 'demo-household') {
    refuseSignIn(store, accountId, 'disabled')
    return { outcome: 'disabled' }
  }
  const now = Date.now()
  const session = route.newSession()
  attachAccount(store, session.device, accountId)
  store.run(
    'UPDATE account_sessions SET expires_at=MIN(expires_at,?) WHERE device_token=? AND account_id=?',
    now + config.sessionMs,
    session.device,
    accountId,
  )
  store.run(
    'UPDATE identity_provider_links SET last_sign_in_at=? WHERE issuer=? AND subject=?',
    now,
    identity.issuer,
    identity.subject,
  )
  identityEvent(store, accountId, null, 'identity-provider-signed-in', null, {
    provider: config.name,
  })
  const selected = store.one(
    'SELECT active_profile_id FROM devices WHERE token=?',
    session.device,
  )?.active_profile_id
  return { outcome: 'signed-in', session, landing: selected ? '/' : '/profiles' }
}

function createdUsername(store: Store, identity: VerifiedIdentity) {
  const preferred = identity.preferredUsername?.normalize('NFKC').trim().toLowerCase() ?? ''
  if (
    /^[a-z0-9][a-z0-9._-]{2,59}$/.test(preferred) &&
    !store.one('SELECT 1 FROM accounts WHERE username=?', preferred)
  )
    return preferred
  for (;;) {
    const candidate = `sso-${id().slice(0, 10)}`
    if (!store.one('SELECT 1 FROM accounts WHERE username=?', candidate)) return candidate
  }
}

function creationMarker(identity: VerifiedIdentity) {
  return `identity-provider:${digest(`${identity.issuer}\0${identity.subject}`)}`
}

function createAccount(store: Store, config: IdentityProviderConfig, identity: VerifiedIdentity) {
  const accountId = id(),
    profileId = id(),
    name = identity.name?.trim() || identity.preferredUsername?.trim() || 'New household'
  store.run(
    `INSERT INTO accounts (id,username,name,password,is_admin,can_request,can_record,external_id)
     VALUES (?,?,?,?,0,0,0,?)`,
    accountId,
    createdUsername(store, identity),
    name.slice(0, 60),
    NO_LOCAL_PASSWORD + id(),
    creationMarker(identity),
  )
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,'amber',1)",
    profileId,
    accountId,
    name.slice(0, 40),
  )
  store.run(
    "INSERT INTO identity_provider_links (issuer,subject,account_id,method,created_by,created_at) VALUES (?,?,?,'created',NULL,?)",
    identity.issuer,
    identity.subject,
    accountId,
    Date.now(),
  )
  identityEvent(store, accountId, null, 'identity-provider-account-created', accountId, {
    provider: config.name,
    name,
  })
  return accountId
}

function completeSignIn(
  route: IdentityProviderRoute,
  config: IdentityProviderConfig,
  identity: VerifiedIdentity,
) {
  return route.store.transaction(() => {
    const link = linkFor(route.store, identity.issuer, identity.subject)
    if (link) return signIn(route, config, identity, link.account_id)
    if (
      !config.createGroup ||
      !identity.groups.includes(config.createGroup) ||
      route.store.one('SELECT 1 FROM accounts WHERE external_id=?', creationMarker(identity))
    )
      return { outcome: 'not-linked' as Outcome }
    return signIn(route, config, identity, createAccount(route.store, config, identity))
  })
}

function completeInvitation(
  route: IdentityProviderRoute,
  config: IdentityProviderConfig,
  identity: VerifiedIdentity,
  attempt: Row,
) {
  const { store } = route
  return store.transaction(() => {
    const invitation = store.one(
      'SELECT * FROM identity_provider_invitations WHERE token_hash=? AND expires_at>?',
      attempt.invitation_hash,
      Date.now(),
    )
    if (!invitation || invitation.account_id !== attempt.account_id)
      return { outcome: 'expired' as Outcome }
    const target = account(store, invitation.account_id)
    if (!target || target.disabled) {
      if (target) refuseSignIn(store, target.id, 'disabled')
      return { outcome: 'disabled' as Outcome }
    }
    const existing = linkFor(store, identity.issuer, identity.subject)
    if (existing && existing.account_id !== target.id) return { outcome: 'conflict' as Outcome }
    if (!existing) {
      if (accountLink(store, identity.issuer, target.id)) return { outcome: 'conflict' as Outcome }
      store.run(
        "INSERT INTO identity_provider_links (issuer,subject,account_id,method,created_by,created_at) VALUES (?,?,?,'invitation',?,?)",
        identity.issuer,
        identity.subject,
        target.id,
        invitation.created_by,
        Date.now(),
      )
    }
    store.run('DELETE FROM identity_provider_invitations WHERE token_hash=?', invitation.token_hash)
    identityEvent(store, target.id, null, 'identity-provider-invitation-claimed', target.id, {
      provider: config.name,
    })
    return signIn(route, config, identity, target.id)
  })
}

function boundOwner(route: IdentityProviderRoute, attempt: Row) {
  const { store } = route
  if (!route.device || route.device !== attempt.device_token) return null
  try {
    const profile = active(store, route.device)
    if (profile.id !== attempt.profile_id || profile.accountId !== attempt.account_id) return null
    requireManager(store, profile)
    return attachedAccount(store, route.device, attempt.account_id)
  } catch (error) {
    if (error instanceof HttpError) return null
    throw error
  }
}

function completeLink(
  route: IdentityProviderRoute,
  config: IdentityProviderConfig,
  identity: VerifiedIdentity,
  attempt: Row,
): { outcome: Outcome } {
  const { store } = route
  return store.transaction(() => {
    const live = boundOwner(route, attempt)
    if (!live || digest(live.password) !== attempt.credential_hash) return { outcome: 'expired' }
    const existing = linkFor(store, identity.issuer, identity.subject)
    if (existing) return { outcome: existing.account_id === live.id ? 'linked' : 'conflict' }
    if (accountLink(store, identity.issuer, live.id)) return { outcome: 'conflict' }
    store.run(
      "INSERT INTO identity_provider_links (issuer,subject,account_id,method,created_by,created_at) VALUES (?,?,?,'owner',?,?)",
      identity.issuer,
      identity.subject,
      live.id,
      attempt.profile_id,
      Date.now(),
    )
    identityEvent(store, live.id, attempt.profile_id, 'identity-provider-linked', live.id, {
      provider: config.name,
    })
    return { outcome: 'linked' }
  })
}

function completePasswordProof(
  route: IdentityProviderRoute,
  identity: VerifiedIdentity,
  attempt: Row,
): { outcome: Outcome } {
  const { store } = route
  if (
    identity.authTime === null ||
    identity.authTime < Math.floor(attempt.created_at / 1000) - AUTH_TIME_TOLERANCE_S
  )
    return { outcome: 'mismatch' }
  return store.transaction(() => {
    const live = boundOwner(route, attempt)
    if (!live || hasLocalPassword(live.password)) return { outcome: 'expired' }
    const link = accountLink(store, identity.issuer, live.id)
    if (!link || link.subject !== identity.subject) return { outcome: 'mismatch' }
    const now = Date.now()
    store.run(
      `INSERT INTO identity_provider_proofs (device_token,account_id,profile_id,issuer,subject,verified_at,expires_at)
       VALUES (?,?,?,?,?,?,?) ON CONFLICT(device_token,account_id) DO UPDATE SET profile_id=excluded.profile_id,
       issuer=excluded.issuer,subject=excluded.subject,verified_at=excluded.verified_at,expires_at=excluded.expires_at`,
      route.device,
      live.id,
      attempt.profile_id,
      identity.issuer,
      identity.subject,
      now,
      now + PROOF_MS,
    )
    identityEvent(store, live.id, attempt.profile_id, 'identity-provider-reauthenticated', live.id)
    return { outcome: 'password' }
  })
}

async function callback(route: IdentityProviderRoute): Promise<Response> {
  const { store, url, request } = route
  const config = identityProviderConfig(store)
  limitPerServer(route.store, 'callback', 120)
  const cookies: string[] = []
  const finish = (
    purpose: Purpose | null,
    outcome: Outcome,
    session?: NativeSession,
    landing?: string,
  ) => {
    if (session) cookies.push(session.cookie)
    return redirect(config, outcomeTarget(purpose, outcome, landing), cookies)
  }
  const state = url.searchParams.get('state')
  if (!state || state.length > 512) return finish(null, 'expired')
  const attempt = store.one(
    'DELETE FROM identity_provider_attempts WHERE state_hash=? RETURNING *',
    digest(state),
  )
  if (!attempt || attempt.expires_at <= Date.now()) return finish(null, 'expired')
  const purpose = attempt.purpose as Purpose
  const browser = readCookie(request, BROWSER_COOKIE)
  if (!browser || !/^[a-f0-9]{64}$/.test(browser) || digest(browser) !== attempt.browser_hash)
    return finish(purpose, 'browser')
  if (
    !store.one(
      'SELECT 1 FROM identity_provider_attempts WHERE browser_hash=?',
      attempt.browser_hash,
    )
  )
    cookies.push(browserCookie(config, '', 0))
  if (
    attempt.issuer !== config.issuer ||
    attempt.client_id !== config.clientId ||
    attempt.redirect_uri !== config.redirectUri
  )
    return finish(purpose, 'expired')
  let identity: VerifiedIdentity
  try {
    identity = await completeAuthorization(store, config, url, {
      state,
      nonce: attempt.nonce,
      verifier: attempt.verifier,
      prompt: null,
      maxAge: purpose === 'password' ? 0 : null,
    })
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error
    return finish(
      purpose,
      error.kind === 'denied' ? 'denied' : error.kind === 'unavailable' ? 'unavailable' : 'failed',
    )
  }
  let result: { outcome: Outcome; session?: NativeSession; landing?: string }
  try {
    result =
      purpose === 'sign-in'
        ? completeSignIn(route, config, identity)
        : purpose === 'invitation'
          ? completeInvitation(route, config, identity, attempt)
          : purpose === 'link'
            ? completeLink(route, config, identity, attempt)
            : completePasswordProof(route, identity, attempt)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    result = { outcome: error.status === 401 || error.status === 403 ? 'disabled' : 'failed' }
  }
  return finish(purpose, result.outcome, result.session, result.landing)
}

function proofFor(store: Store, device: string, accountId: string) {
  return store.one(
    'SELECT * FROM identity_provider_proofs WHERE device_token=? AND account_id=? AND expires_at>?',
    device,
    accountId,
    Date.now(),
  )
}

function household(route: IdentityProviderRoute): IdentityProviderHousehold {
  const config = identityProviderConfig(route.store)
  const { device, profile } = currentProfile(route)
  const base = { provider: { name: config.name } }
  if (!profile.isManager || profile.accountId === 'demo-household')
    return { ...base, account: null }
  const { account: row } = owner(route)
  const link = accountLink(route.store, config.issuer, row.id)
  const proof = proofFor(route.store, device, row.id)
  return {
    ...base,
    account: {
      id: row.id,
      name: row.name,
      linked: !!link,
      linkedAt: link?.created_at ?? null,
      lastSignInAt: link?.last_sign_in_at ?? null,
      hasLocalPassword: hasLocalPassword(row.password),
      movedFromJellyfin: row.password.startsWith(MIGRATION_PENDING),
      proofExpiresAt: proof && proof.profile_id === profile.id ? proof.expires_at : null,
    },
  }
}

async function setPassword(route: IdentityProviderRoute): Promise<Response> {
  const { store } = route
  identityProviderConfig(store)
  const { device, profile, account: row } = owner(route)
  route.limit(`manage:${device}`)
  const input = await route.parse(z.object({ password: z.string().min(8).max(256) }).strict())
  if (!proofFor(store, device, row.id))
    fail(403, 'Confirm your identity with single sign-on first.')
  const encoded = await hashPassword(input.password)
  const next = store.transaction(() => {
    const proof = store.one(
      'DELETE FROM identity_provider_proofs WHERE device_token=? AND account_id=? AND expires_at>? RETURNING *',
      device,
      row.id,
      Date.now(),
    )
    const live = attachedAccount(store, device, row.id)
    if (!proof || proof.profile_id !== profile.id)
      fail(403, 'Confirm your identity with single sign-on first.')
    if (active(store, device).id !== profile.id) fail(409, 'The active profile changed.')
    requireManager(store, profile)
    if (hasLocalPassword(live.password) || live.password !== row.password)
      fail(409, 'Household access changed. Try again.')
    store.run('UPDATE accounts SET password=? WHERE id=?', encoded, row.id)
    const session = route.newSession()
    store.run('UPDATE devices SET active_profile_id=? WHERE token=?', profile.id, session.device)
    identityEvent(store, row.id, profile.id, 'identity-provider-password-set', row.id)
    return session
  })
  return json(bootstrap(store, next.device), 200, new Headers({ 'Set-Cookie': next.cookie }))
}

const passwordInput = z
  .object({ accountId: z.string().min(1).max(100), password: z.string().min(1).max(256) })
  .strict()

async function unlinkOwn(route: IdentityProviderRoute): Promise<Response> {
  const { store } = route
  const config = identityProviderConfig(store)
  const { device, profile } = owner(route)
  route.limit(`manage:${device}`)
  const input = await route.parse(passwordInput)
  if (input.accountId !== profile.accountId) fail(403, 'Manage your own household here.')
  const check = await householdPassword(store, device, profile.accountId, input.password)
  store.transaction(() => {
    const live = check()
    if (active(store, device).id !== profile.id) fail(409, 'The active profile changed.')
    requireManager(store, profile)
    const link = accountLink(store, config.issuer, live.id)
    if (!link) fail(404, 'This household is not linked to single sign-on.')
    store.run(
      'DELETE FROM identity_provider_links WHERE issuer=? AND account_id=?',
      config.issuer,
      live.id,
    )
    store.run('DELETE FROM identity_provider_proofs WHERE account_id=?', live.id)
    revokeHousehold(store, live.id, device)
    identityEvent(store, live.id, profile.id, 'identity-provider-unlinked', live.id, {
      provider: config.name,
    })
  })
  return json(bootstrap(store, device))
}

function managedAccounts(store: Store, config: IdentityProviderConfig): IdentityProviderAccount[] {
  return store
    .all(
      `SELECT a.id,a.name,a.username,a.password,a.disabled,l.created_at linked_at,l.method,l.last_sign_in_at,
       i.expires_at invitation_expires_at FROM accounts a
       LEFT JOIN identity_provider_links l ON l.account_id=a.id AND l.issuer=?
       LEFT JOIN identity_provider_invitations i ON i.account_id=a.id AND i.expires_at>?
       WHERE a.id<>'demo-household' ORDER BY a.name,a.rowid`,
      config.issuer,
      Date.now(),
    )
    .map((a) => ({
      id: a.id,
      name: a.name,
      username: a.username,
      disabled: !!a.disabled,
      linked: a.linked_at != null,
      linkedAt: a.linked_at ?? null,
      linkMethod: a.method ?? null,
      lastSignInAt: a.last_sign_in_at ?? null,
      hasLocalPassword: hasLocalPassword(a.password),
      pendingMigration: migrationPending(store, a.id),
      invitationExpiresAt: a.invitation_expires_at ?? null,
    }))
}

async function invite(route: IdentityProviderRoute): Promise<Response> {
  const { store } = route
  const config = identityProviderConfig(store)
  route.limit(`manage:${route.device}`)
  const input = await route.parse(passwordInput)
  const admin = await administrator(route, input.password)
  const raw = id() + id()
  const expiresAt = Date.now() + INVITATION_MS
  store.transaction(() => {
    admin.check()
    const target = account(store, input.accountId)
    if (!target || target.id === 'demo-household') fail(404, 'Household unavailable.')
    if (target!.disabled) fail(409, 'Enable this household before inviting it.')
    if (accountLink(store, config.issuer, target!.id))
      fail(409, 'This household is already linked to single sign-on.')
    store.run(
      `INSERT INTO identity_provider_invitations (token_hash,account_id,created_by,created_at,expires_at) VALUES (?,?,?,?,?)
       ON CONFLICT(account_id) DO UPDATE SET token_hash=excluded.token_hash,created_by=excluded.created_by,
       created_at=excluded.created_at,expires_at=excluded.expires_at`,
      digest(raw),
      target!.id,
      admin.profile.id,
      Date.now(),
      expiresAt,
    )
    identityEvent(
      store,
      target!.id,
      admin.profile.id,
      'identity-provider-invitation-created',
      target!.id,
      {
        provider: config.name,
      },
    )
  })
  return json(
    {
      url: `${config.origin}/signin?sso-invitation=${raw}`,
      expiresAt,
    } satisfies IdentityProviderInvitation,
    201,
  )
}

async function manageChange(route: IdentityProviderRoute, action: 'cancel' | 'unlink') {
  const { store } = route
  const config = identityProviderConfig(store)
  route.limit(`manage:${route.device}`)
  const input = await route.parse(passwordInput)
  const admin = await administrator(route, input.password)
  store.transaction(() => {
    admin.check()
    const target = account(store, input.accountId)
    if (!target || target.id === 'demo-household') fail(404, 'Household unavailable.')
    if (action === 'cancel') {
      if (
        !store.run('DELETE FROM identity_provider_invitations WHERE account_id=?', target!.id)
          .changes
      )
        fail(404, 'No invitation is waiting for this household.')
      identityEvent(
        store,
        target!.id,
        admin.profile.id,
        'identity-provider-invitation-cancelled',
        target!.id,
      )
      return
    }
    if (!accountLink(store, config.issuer, target!.id))
      fail(404, 'This household is not linked to single sign-on.')
    store.run(
      'DELETE FROM identity_provider_links WHERE issuer=? AND account_id=?',
      config.issuer,
      target!.id,
    )
    store.run('DELETE FROM identity_provider_proofs WHERE account_id=?', target!.id)
    revokeHousehold(
      store,
      target!.id,
      target!.id === admin.profile.accountId ? admin.device : undefined,
    )
    identityEvent(store, target!.id, admin.profile.id, 'identity-provider-unlinked', target!.id, {
      provider: config.name,
    })
  })
  return json({ accounts: managedAccounts(store, config) })
}

export async function routeIdentityProvider(
  route: IdentityProviderRoute,
): Promise<Response | null> {
  const { store, method, path } = route
  identityProviderConfig(store)
  ensureIdentityProviderSchema(store)
  if (path === 'auth/oidc/start' && method === 'POST') return start(route)
  if (path === 'auth/oidc/callback' && method === 'GET') return callback(route)
  if (path === 'auth/oidc/household' && method === 'GET') return json(household(route))
  if (path === 'auth/oidc/password' && method === 'POST') return setPassword(route)
  if (path === 'auth/oidc/unlink' && method === 'POST') return unlinkOwn(route)
  if (path === 'auth/oidc/manage' && method === 'GET') {
    const config = identityProviderConfig(store)
    const { profile } = currentProfile(route)
    if (requireManager(store, profile, true).id === 'demo-household')
      fail(403, 'Use a native administrator account.')
    return json({ accounts: managedAccounts(store, config) })
  }
  if (path === 'auth/oidc/manage/invitation' && method === 'POST') return invite(route)
  if (path === 'auth/oidc/manage/invitation/cancel' && method === 'POST')
    return manageChange(route, 'cancel')
  if (path === 'auth/oidc/manage/unlink' && method === 'POST') return manageChange(route, 'unlink')
  return null
}
