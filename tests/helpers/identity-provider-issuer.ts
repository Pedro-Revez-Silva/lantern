import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'

export type IssuerUser = {
  subject: string
  name?: string
  preferredUsername?: string
  email?: string
  groups?: string[]
}

export type TokenTamper = {
  nonce?: string
  audience?: string | string[]
  issuer?: string
  subject?: string
  expiresIn?: number
  authTime?: number
  signWith?: 'rogue' | 'rogue-same-kid' | 'none'
  algorithm?: 'RS256' | 'ES256'
}

export type IssuedCode = {
  code: string
  user: IssuerUser
  clientId: string
  redirectUri: string
  challenge: string
  nonce: string
  authTime: number
}

type Key = { kid: string; alg: 'RS256' | 'ES256'; privateKey: CryptoKey; publicJwk: JsonWebKey }

const subtle = globalThis.crypto.subtle
const b64u = (value: Uint8Array | string) =>
  Buffer.from(typeof value === 'string' ? Buffer.from(value) : value).toString('base64url')

async function newKey(alg: 'RS256' | 'ES256', kid: string): Promise<Key> {
  const pair =
    alg === 'RS256'
      ? await subtle.generateKey(
          {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
          },
          true,
          ['sign', 'verify'],
        )
      : await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const publicJwk = await subtle.exportKey('jwk', pair.publicKey)
  return {
    kid,
    alg,
    privateKey: pair.privateKey,
    publicJwk: { ...publicJwk, kid, alg, use: 'sig' } as JsonWebKey,
  }
}

async function signJwt(key: Key | null, alg: string, kid: string, claims: Record<string, unknown>) {
  const header = b64u(JSON.stringify({ alg, kid, typ: 'JWT' }))
  const payload = b64u(JSON.stringify(claims))
  const input = `${header}.${payload}`
  if (!key) return `${input}.`
  const signature = await subtle.sign(
    key.alg === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash: 'SHA-256' },
    key.privateKey,
    Buffer.from(input),
  )
  return `${input}.${b64u(new Uint8Array(signature))}`
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString()
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export async function controlledIssuer(
  options: {
    clientId?: string
    clientSecret?: string
    path?: string
    users?: IssuerUser[]
    port?: number
  } = {},
) {
  const clientId = options.clientId ?? 'lantern-client'
  const clientSecret = options.clientSecret ?? 'controlled-client-secret'
  const users = new Map((options.users ?? []).map((u) => [u.subject, u]))
  const keys = {
    rsa: await newKey('RS256', 'rsa-1'),
    ec: await newKey('ES256', 'ec-1'),
    rogue: await newKey('RS256', 'rogue-1'),
  }
  const codes = new Map<string, IssuedCode>()
  const issuedSecrets: string[] = []
  const state = {
    discoveryIssuer: null as string | null,
    discoveryEndpoints: {} as Record<string, string>,
    down: false,
    tokenStatus: 200,
    tokenDelayMs: 0,
    tamper: {} as TokenTamper,
    beforeToken: null as null | ((code: IssuedCode) => void | Promise<void>),
    published: ['rsa', 'ec'] as ('rsa' | 'ec' | 'rogue')[],
    requests: [] as { method: string; path: string }[],
  }
  let base = ''
  let issuerPath = options.path ?? '/application/o/lantern/'
  const issuer = () => `${base}${issuerPath}`

  async function issueTokens(entry: IssuedCode) {
    const now = Math.floor(Date.now() / 1000)
    const t = state.tamper
    const algorithm = t.algorithm ?? 'RS256'
    const own = algorithm === 'ES256' ? keys.ec : keys.rsa
    const signer =
      t.signWith === 'rogue' ? keys.rogue : t.signWith === 'rogue-same-kid' ? keys.rogue : own
    const kid = t.signWith === 'rogue-same-kid' ? own.kid : signer.kid
    const claims: Record<string, unknown> = {
      iss: t.issuer ?? issuer(),
      sub: t.subject ?? entry.user.subject,
      aud: t.audience ?? entry.clientId,
      exp: now + (t.expiresIn ?? 300),
      iat: now,
      auth_time: t.authTime ?? entry.authTime,
      nonce: t.nonce ?? entry.nonce,
      name: entry.user.name,
      preferred_username: entry.user.preferredUsername,
      email: entry.user.email,
      groups: entry.user.groups ?? [],
    }
    const idToken = await signJwt(
      t.signWith === 'none' ? null : signer,
      t.signWith === 'none' ? 'none' : signer.alg,
      kid,
      claims,
    )
    const accessToken = randomBytes(24).toString('hex')
    const refreshToken = randomBytes(24).toString('hex')
    issuedSecrets.push(idToken, accessToken, refreshToken)
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: 300,
      id_token: idToken,
    }
  }

  function clientAuthenticated(header: string) {
    const match = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header)
    if (!match) return false
    const decoded = Buffer.from(match[1], 'base64').toString()
    const split = decoded.indexOf(':')
    if (split < 0) return false
    const form = (value: string) => decodeURIComponent(value.replace(/\+/g, ' '))
    return (
      form(decoded.slice(0, split)) === clientId && form(decoded.slice(split + 1)) === clientSecret
    )
  }

  function send(
    response: ServerResponse,
    status: number,
    body: unknown,
    type = 'application/json',
  ) {
    response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
    response.end(typeof body === 'string' ? body : JSON.stringify(body))
  }

  function authorizeParams(url: URL) {
    const p = url.searchParams
    if (p.get('client_id') !== clientId) return 'unknown client'
    if (p.get('response_type') !== 'code') return 'unsupported response type'
    if (p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge'))
      return 'pkce required'
    if (!p.get('state') || !p.get('nonce') || !p.get('redirect_uri')) return 'missing parameter'
    return null
  }

  function grant(url: URL, user: IssuerUser) {
    const p = url.searchParams
    const code = randomBytes(18).toString('hex')
    issuedSecrets.push(code)
    codes.set(code, {
      code,
      user,
      clientId: p.get('client_id')!,
      redirectUri: p.get('redirect_uri')!,
      challenge: p.get('code_challenge')!,
      nonce: p.get('nonce')!,
      authTime: Math.floor(Date.now() / 1000),
    })
    const callback = new URL(p.get('redirect_uri')!)
    callback.searchParams.set('code', code)
    callback.searchParams.set('state', p.get('state')!)
    callback.searchParams.set('iss', issuer())
    return callback.href
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? '/', base)
    state.requests.push({ method: request.method ?? 'GET', path: url.pathname })
    if (state.down) return send(response, 503, { error: 'temporarily_unavailable' })
    if (url.pathname === `${issuerPath}.well-known/openid-configuration`)
      return send(response, 200, {
        issuer: state.discoveryIssuer ?? issuer(),
        authorization_endpoint: `${issuer()}authorize`,
        token_endpoint: `${issuer()}token`,
        jwks_uri: `${issuer()}jwks`,
        ...state.discoveryEndpoints,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256', 'ES256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
        authorization_response_iss_parameter_supported: true,
      })
    if (url.pathname === `${issuerPath}jwks`)
      return send(response, 200, { keys: state.published.map((name) => keys[name].publicJwk) })
    if (url.pathname === `${issuerPath}authorize` && request.method === 'GET') {
      const problem = authorizeParams(url)
      if (problem) return send(response, 400, problem, 'text/plain')
      const buttons = [...users.values()]
        .map(
          (u) =>
            `<button name="subject" value="${escape(u.subject)}">${escape(u.name ?? u.subject)}</button>`,
        )
        .join('')
      return send(
        response,
        200,
        `<!doctype html><meta name="viewport" content="width=device-width"><title>Controlled identity provider</title>
<style>body{font:16px system-ui;margin:2rem;background:#f4f1ea}form{display:grid;gap:.75rem;max-width:22rem}button{padding:.8rem;font:inherit}</style>
<h1>Controlled test identity provider</h1><p>Synthetic users only. Choose who signs in.</p>
<form method="post" action="${escape(url.pathname + url.search)}">${buttons}<button name="deny" value="1">Cancel</button></form>`,
        'text/html; charset=utf-8',
      )
    }
    if (url.pathname === `${issuerPath}authorize` && request.method === 'POST') {
      const form = new URLSearchParams(await readBody(request))
      const problem = authorizeParams(url)
      if (problem) return send(response, 400, problem, 'text/plain')
      if (form.get('deny')) {
        const callback = new URL(url.searchParams.get('redirect_uri')!)
        callback.searchParams.set('error', 'access_denied')
        callback.searchParams.set('state', url.searchParams.get('state')!)
        callback.searchParams.set('iss', issuer())
        response.writeHead(302, { Location: callback.href })
        return response.end()
      }
      const user = users.get(form.get('subject') ?? '')
      if (!user) return send(response, 400, 'unknown user', 'text/plain')
      response.writeHead(302, { Location: grant(url, user) })
      return response.end()
    }
    if (url.pathname === `${issuerPath}token` && request.method === 'POST') {
      const body = new URLSearchParams(await readBody(request))
      if (!clientAuthenticated(request.headers.authorization ?? ''))
        return send(response, 401, { error: 'invalid_client' })
      const entry = codes.get(body.get('code') ?? '')
      codes.delete(body.get('code') ?? '')
      if (!entry || body.get('grant_type') !== 'authorization_code')
        return send(response, 400, { error: 'invalid_grant' })
      if (body.get('redirect_uri') !== entry.redirectUri)
        return send(response, 400, { error: 'invalid_grant' })
      const verifier = body.get('code_verifier') ?? ''
      if (createHash('sha256').update(verifier).digest('base64url') !== entry.challenge)
        return send(response, 400, { error: 'invalid_grant', error_description: 'pkce' })
      if (state.beforeToken) await state.beforeToken(entry)
      if (state.tokenDelayMs) await new Promise((r) => setTimeout(r, state.tokenDelayMs))
      if (state.tokenStatus !== 200)
        return send(response, state.tokenStatus, { error: 'server_error' })
      return send(response, 200, await issueTokens(entry))
    }
    return send(response, 404, { error: 'not_found' })
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { error: 'server_error' })
      else response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return {
    clientId,
    clientSecret,
    state,
    keys,
    codes,
    issuedSecrets,
    get issuer() {
      return issuer()
    },
    set issuerPath(value: string) {
      issuerPath = value
    },
    addUser(user: IssuerUser) {
      users.set(user.subject, user)
    },
    authorize(authorizationUrl: string, subject: string) {
      const url = new URL(authorizationUrl)
      if (!url.href.startsWith(`${issuer()}authorize`)) throw new Error('foreign authorization url')
      const problem = authorizeParams(url)
      if (problem) throw new Error(problem)
      const user = users.get(subject)
      if (!user) throw new Error(`unknown user ${subject}`)
      return grant(url, user)
    },
    deny(authorizationUrl: string) {
      const url = new URL(authorizationUrl)
      const callback = new URL(url.searchParams.get('redirect_uri')!)
      callback.searchParams.set('error', 'access_denied')
      callback.searchParams.set('state', url.searchParams.get('state')!)
      callback.searchParams.set('iss', issuer())
      return callback.href
    },
    close() {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export type ControlledIssuer = Awaited<ReturnType<typeof controlledIssuer>>
