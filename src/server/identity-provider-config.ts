import { fail, type Store } from './store.ts'

export const OIDC_CALLBACK_PATH = '/api/auth/oidc/callback'

export type IdentityProviderOptions = {
  enabled?: boolean | string
  issuer?: string
  clientId?: string
  clientSecret?: string
  clientAuth?: string
  redirectUri?: string
  name?: string
  scopes?: string
  createGroup?: string
  groupsClaim?: string
  sessionHours?: number | string
}

export type ClientAuthMethod = 'client_secret_basic' | 'client_secret_post' | 'none'

export type IdentityProviderConfig = {
  issuer: string
  clientId: string
  clientSecret: string | null
  clientAuth: ClientAuthMethod
  redirectUri: string
  origin: string
  secure: boolean
  insecureTransport: boolean
  name: string
  scopes: string[]
  createGroup: string | null
  groupsClaim: string
  sessionMs: number
}

export type IdentityProviderState =
  | { state: 'off' }
  | { state: 'misconfigured'; problem: string }
  | { state: 'ready'; config: IdentityProviderConfig }

export function identityProviderOptionsFromEnv(
  env: Record<string, string | undefined> = process.env,
): IdentityProviderOptions | undefined {
  if (env.LANTERN_OIDC === undefined) return undefined
  return {
    enabled: env.LANTERN_OIDC,
    issuer: env.LANTERN_OIDC_ISSUER,
    clientId: env.LANTERN_OIDC_CLIENT_ID,
    clientSecret: env.LANTERN_OIDC_CLIENT_SECRET,
    clientAuth: env.LANTERN_OIDC_CLIENT_AUTH,
    redirectUri: env.LANTERN_OIDC_REDIRECT_URI,
    name: env.LANTERN_OIDC_NAME,
    scopes: env.LANTERN_OIDC_SCOPES,
    createGroup: env.LANTERN_OIDC_CREATE_GROUP,
    groupsClaim: env.LANTERN_OIDC_GROUPS_CLAIM,
    sessionHours: env.LANTERN_OIDC_SESSION_HOURS,
  }
}

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost'])
const PRINTABLE = /^[\x21-\x7e]+$/

export function acceptableProviderEndpoint(value: unknown, loopbackTransport: boolean) {
  if (typeof value !== 'string') return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.username || url.password || url.hash) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && loopbackTransport && LOOPBACK.has(url.hostname)
}

class Misconfigured extends Error {}
const refuse = (problem: string): never => {
  throw new Misconfigured(problem)
}

function onOff(value: boolean | string | undefined) {
  if (
    value === undefined ||
    value === '' ||
    value === false ||
    value === 'off' ||
    value === 'false'
  )
    return false
  if (value === true || value === 'on' || value === 'true') return true
  return refuse('LANTERN_OIDC must be on or off.')
}

function endpoint(value: string | undefined, label: string) {
  const text = value?.trim() ?? ''
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return refuse(`${label} must be an absolute URL.`)
  }
  if (url.username || url.password) refuse(`${label} must not contain credentials.`)
  if (url.search || url.hash) refuse(`${label} must not contain a query or fragment.`)
  const loopback = LOOPBACK.has(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    refuse(`${label} must use https (plain http is accepted only for a loopback address).`)
  return { text, url, insecure: url.protocol === 'http:' }
}

function parse(options: IdentityProviderOptions): IdentityProviderConfig | null {
  if (!onOff(options.enabled)) return null
  const issuer = endpoint(options.issuer, 'LANTERN_OIDC_ISSUER')
  const redirect = endpoint(options.redirectUri, 'LANTERN_OIDC_REDIRECT_URI')
  if (redirect.url.pathname !== OIDC_CALLBACK_PATH)
    refuse(`LANTERN_OIDC_REDIRECT_URI must end with ${OIDC_CALLBACK_PATH}.`)
  const clientId = options.clientId?.trim() ?? ''
  if (!PRINTABLE.test(clientId) || clientId.length > 200)
    refuse('LANTERN_OIDC_CLIENT_ID must be set.')
  const secret = options.clientSecret?.trim() || null
  if (secret && (!PRINTABLE.test(secret) || secret.length > 1000))
    refuse('LANTERN_OIDC_CLIENT_SECRET contains unsupported characters.')
  const auth = (options.clientAuth?.trim() ||
    (secret ? 'client_secret_basic' : 'none')) as ClientAuthMethod
  if (!['client_secret_basic', 'client_secret_post', 'none'].includes(auth))
    refuse('LANTERN_OIDC_CLIENT_AUTH must be client_secret_basic, client_secret_post or none.')
  if (auth === 'none' && secret)
    refuse('LANTERN_OIDC_CLIENT_AUTH=none cannot be combined with a client secret.')
  if (auth !== 'none' && !secret) refuse(`LANTERN_OIDC_CLIENT_AUTH=${auth} needs a client secret.`)
  const scopes = (options.scopes?.trim() || 'openid profile').split(/\s+/)
  if (!scopes.includes('openid')) refuse('LANTERN_OIDC_SCOPES must include openid.')
  if (scopes.length > 12 || scopes.some((s) => !PRINTABLE.test(s) || s.length > 100))
    refuse('LANTERN_OIDC_SCOPES contains an unsupported scope.')
  const name = options.name?.trim() || 'single sign-on'
  if (!/^[\x20-\x7e]{1,40}$/.test(name)) refuse('LANTERN_OIDC_NAME must be 1-40 plain characters.')
  const createGroup = options.createGroup?.trim() || null
  if (createGroup && !/^[\x20-\x7e]{1,200}$/.test(createGroup))
    refuse('LANTERN_OIDC_CREATE_GROUP must be 1-200 plain characters.')
  const groupsClaim = options.groupsClaim?.trim() || 'groups'
  if (!/^[A-Za-z0-9_.:/-]{1,100}$/.test(groupsClaim))
    refuse('LANTERN_OIDC_GROUPS_CLAIM must be a claim name.')
  const hours =
    options.sessionHours === undefined || options.sessionHours === ''
      ? 720
      : Number(options.sessionHours)
  if (!Number.isInteger(hours) || hours < 1 || hours > 720)
    refuse('LANTERN_OIDC_SESSION_HOURS must be a whole number from 1 to 720.')
  if (issuer.insecure !== redirect.insecure)
    refuse('Use https for both the issuer and the callback, or loopback http for both.')
  return {
    issuer: issuer.text,
    clientId,
    clientSecret: secret,
    clientAuth: auth,
    redirectUri: redirect.url.href,
    origin: redirect.url.origin,
    secure: redirect.url.protocol === 'https:',
    insecureTransport: issuer.insecure,
    name,
    scopes,
    createGroup,
    groupsClaim,
    sessionMs: hours * 3600000,
  }
}

export function identityProviderState(store: Store): IdentityProviderState {
  const options = store.options.identityProvider
  if (!options) return { state: 'off' }
  try {
    const config = parse(options)
    return config ? { state: 'ready', config } : { state: 'off' }
  } catch (error) {
    if (error instanceof Misconfigured) return { state: 'misconfigured', problem: error.message }
    throw error
  }
}

export function identityProviderConfig(store: Store): IdentityProviderConfig {
  const current = identityProviderState(store)
  if (current.state === 'off') return fail(404, 'Single sign-on is not enabled on this server.')
  if (current.state === 'misconfigured')
    return fail(503, 'Single sign-on is misconfigured. Ask the server operator to check it.')
  return current.config
}
