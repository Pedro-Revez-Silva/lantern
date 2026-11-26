import * as oauth from 'oauth4webapi'
import type { Store } from './store.ts'
import {
  acceptableProviderEndpoint,
  type IdentityProviderConfig,
} from './identity-provider-config.ts'

const FETCH_TIMEOUT_MS = 5000
const MAX_RESPONSE_BYTES = 262144
const METADATA_TTL_MS = 3600000

export type ProviderFailure = 'denied' | 'unavailable' | 'invalid'

export class ProviderError extends Error {
  readonly kind: ProviderFailure
  constructor(kind: ProviderFailure) {
    super(`identity provider ${kind}`)
    this.kind = kind
  }
}

export type VerifiedIdentity = {
  issuer: string
  subject: string
  name: string | null
  preferredUsername: string | null
  groups: string[]
  authTime: number | null
}

type Provider = {
  key: string
  metadata: oauth.AuthorizationServer
  client: oauth.Client
  clientAuth: oauth.ClientAuth
  jwks: oauth.JWKSCacheInput
  fetchedAt: number
}

const providers = new WeakMap<Store, Provider>()

async function readBounded(response: Response) {
  const declared = Number(response.headers.get('content-length'))
  if (declared > MAX_RESPONSE_BYTES) throw new ProviderError('unavailable')
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  if (reader)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel()
        throw new ProviderError('unavailable')
      }
      chunks.push(value)
    }
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

const boundedFetch = async (url: string, init: oauth.CustomFetchOptions<string, unknown>) => {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body as BodyInit | undefined,
    redirect: 'manual',
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  })
  const body = await readBounded(response)
  return new Response(response.status === 204 || response.status === 304 ? null : body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

function transport(config: IdentityProviderConfig) {
  return {
    [oauth.customFetch]: boundedFetch,
    [oauth.allowInsecureRequests]: config.insecureTransport,
  }
}

function clientAuthentication(config: IdentityProviderConfig): oauth.ClientAuth {
  if (config.clientAuth === 'client_secret_basic')
    return oauth.ClientSecretBasic(config.clientSecret!)
  if (config.clientAuth === 'client_secret_post')
    return oauth.ClientSecretPost(config.clientSecret!)
  return oauth.None()
}

function configKey(config: IdentityProviderConfig) {
  return JSON.stringify([
    config.issuer,
    config.clientId,
    config.clientAuth,
    config.clientSecret,
    config.redirectUri,
  ])
}

function isTransportFailure(error: unknown) {
  if (error instanceof ProviderError) return error.kind === 'unavailable'
  if (!(error instanceof Error)) return false
  if (['AbortError', 'TimeoutError'].includes(error.name)) return true
  if (error instanceof TypeError && error.message === 'fetch failed') return true
  if (error instanceof oauth.ResponseBodyError) return error.status >= 500
  if (error instanceof oauth.OperationProcessingError)
    return (
      error.code === oauth.RESPONSE_IS_NOT_CONFORM &&
      error.cause instanceof Response &&
      error.cause.status >= 500
    )
  return false
}

function classify(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error
  if (error instanceof oauth.AuthorizationResponseError)
    return new ProviderError(
      ['access_denied', 'login_required', 'consent_required', 'interaction_required'].includes(
        error.error,
      )
        ? 'denied'
        : 'invalid',
    )
  return new ProviderError(isTransportFailure(error) ? 'unavailable' : 'invalid')
}

async function discover(store: Store, config: IdentityProviderConfig) {
  const key = configKey(config)
  const cached = providers.get(store)
  if (cached && cached.key === key && Date.now() - cached.fetchedAt < METADATA_TTL_MS) return cached
  const expected = new URL(config.issuer)
  let metadata: oauth.AuthorizationServer
  try {
    const response = await oauth.discoveryRequest(expected, {
      algorithm: 'oidc',
      ...transport(config),
    })
    metadata = await oauth.processDiscoveryResponse(expected, response)
  } catch (error) {
    throw classify(error)
  }
  if (
    metadata.issuer !== config.issuer ||
    ![metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri].every((url) =>
      acceptableProviderEndpoint(url, config.insecureTransport),
    ) ||
    (metadata.response_types_supported && !metadata.response_types_supported.includes('code')) ||
    (metadata.code_challenge_methods_supported &&
      !metadata.code_challenge_methods_supported.includes('S256'))
  )
    throw new ProviderError('invalid')
  const provider: Provider = {
    key,
    metadata,
    client: { client_id: config.clientId },
    clientAuth: clientAuthentication(config),
    jwks: cached?.key === key ? cached.jwks : {},
    fetchedAt: Date.now(),
  }
  providers.set(store, provider)
  return provider
}

export function forgetProvider(store: Store) {
  providers.delete(store)
}

export type AuthorizationRequest = {
  state: string
  nonce: string
  verifier: string
  prompt: 'login' | null
  maxAge: number | null
}

export function newAuthorizationSecrets() {
  return {
    state: oauth.generateRandomState(),
    nonce: oauth.generateRandomNonce(),
    verifier: oauth.generateRandomCodeVerifier(),
  }
}

export async function authorizationUrl(
  store: Store,
  config: IdentityProviderConfig,
  request: AuthorizationRequest,
) {
  const provider = await discover(store, config)
  const url = new URL(provider.metadata.authorization_endpoint!)
  url.searchParams.set('client_id', config.clientId)
  url.searchParams.set('redirect_uri', config.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', config.scopes.join(' '))
  url.searchParams.set('state', request.state)
  url.searchParams.set('nonce', request.nonce)
  url.searchParams.set('code_challenge', await oauth.calculatePKCECodeChallenge(request.verifier))
  url.searchParams.set('code_challenge_method', 'S256')
  if (request.prompt) url.searchParams.set('prompt', request.prompt)
  if (request.maxAge !== null) url.searchParams.set('max_age', String(request.maxAge))
  return url.href
}

function stringClaim(value: unknown, limit = 200) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit ? value : null
}

export async function completeAuthorization(
  store: Store,
  config: IdentityProviderConfig,
  callback: URL,
  request: AuthorizationRequest,
): Promise<VerifiedIdentity> {
  const provider = await discover(store, config)
  try {
    const parameters = oauth.validateAuthResponse(
      provider.metadata,
      provider.client,
      callback.searchParams,
      request.state,
    )
    const options = { ...transport(config), [oauth.jwksCache]: provider.jwks }
    const response = await oauth.authorizationCodeGrantRequest(
      provider.metadata,
      provider.client,
      provider.clientAuth,
      parameters,
      config.redirectUri,
      request.verifier,
      options,
    )
    const result = await oauth.processAuthorizationCodeResponse(
      provider.metadata,
      provider.client,
      response,
      {
        expectedNonce: request.nonce,
        requireIdToken: true,
        ...(request.maxAge === null ? {} : { maxAge: request.maxAge }),
      },
    )
    await oauth.validateApplicationLevelSignature(provider.metadata, response, options)
    const claims = oauth.getValidatedIdTokenClaims(result)!
    const subject = stringClaim(claims.sub, 255)
    if (!subject || claims.iss !== config.issuer) throw new ProviderError('invalid')
    const groups = claims[config.groupsClaim]
    return {
      issuer: claims.iss,
      subject,
      name: stringClaim(claims.name, 60),
      preferredUsername: stringClaim(claims.preferred_username, 100),
      groups: Array.isArray(groups)
        ? groups.filter((g): g is string => typeof g === 'string').slice(0, 200)
        : [],
      authTime: typeof claims.auth_time === 'number' ? claims.auth_time : null,
    }
  } catch (error) {
    const failure = classify(error)
    if (failure.kind === 'invalid') forgetProvider(store)
    throw failure
  }
}
