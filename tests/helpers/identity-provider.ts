import type { TestContext } from 'node:test'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id } from '../../src/server/store.ts'
import { createAccount } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import {
  identityProviderState,
  type IdentityProviderOptions,
} from '../../src/server/identity-provider-config.ts'
import { ensureIdentityProviderSchema } from '../../src/server/identity-provider.ts'
import { nativeIdentityProvider } from './identity-provider-native.ts'
import {
  controlledIssuer,
  type ControlledIssuer,
  type IssuerUser,
} from './identity-provider-issuer.ts'

export const ORIGIN = 'http://127.0.0.1:48433'
export const REDIRECT = `${ORIGIN}/api/auth/oidc/callback`
export const passwords = { alice: 'alice-household-password', bob: 'bob-household-password' }
export const users: Record<string, IssuerUser> = {
  alice: { subject: 'idp-alice-0001', name: 'Alice Idp', preferredUsername: 'alice' },
  bob: { subject: 'idp-bob-0002', name: 'Bob Idp', preferredUsername: 'bob' },
  carol: {
    subject: 'idp-carol-0003',
    name: 'Carol',
    preferredUsername: 'alice',
    groups: ['lantern', 'admins'],
  },
  mallory: { subject: 'idp-mallory-0004', name: 'Mallory', preferredUsername: 'mallory' },
}

export type Reply = { status: number; body: any; headers: Headers; location: string | null }

export class Browser {
  readonly jar = new Map<string, string>()
  readonly store: () => Store
  readonly origin: string
  readonly dispatch: (request: Request) => Promise<Response>
  constructor(
    store: () => Store,
    origin = ORIGIN,
    dispatch = (request: Request) => handleRequest(store(), request),
  ) {
    this.store = store
    this.origin = origin
    this.dispatch = dispatch
  }
  cookieHeader() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ')
  }
  absorb(headers: Headers) {
    for (const cookie of headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split(';')
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]
      if (attributes.some((a) => a.trim() === 'Max-Age=0') || !value) this.jar.delete(name)
      else this.jar.set(name, value)
    }
  }
  async send(
    method: string,
    path: string,
    init: { body?: unknown; profile?: string; headers?: Record<string, string> } = {},
  ): Promise<Reply> {
    const headers = new Headers(init.headers)
    if (this.jar.size) headers.set('Cookie', this.cookieHeader())
    if (method !== 'GET') {
      headers.set('X-Lantern-Request', '1')
      if (!headers.has('Origin')) headers.set('Origin', this.origin)
      headers.set('Content-Type', 'application/json')
    }
    if (init.profile) headers.set('X-Lantern-Profile', init.profile)
    const url = path.startsWith('http') ? path : `${ORIGIN}${path}`
    const response = await this.dispatch(
      new Request(url, {
        method,
        headers,
        body:
          init.body === undefined
            ? method === 'GET'
              ? undefined
              : '{}'
            : JSON.stringify(init.body),
      }),
    )
    this.absorb(response.headers)
    const text = await response.text()
    let body: any = text
    try {
      body = text ? JSON.parse(text) : null
    } catch {}
    return {
      status: response.status,
      body,
      headers: response.headers,
      location: response.headers.get('Location'),
    }
  }
  async login(username: string, password: string) {
    const reply = await this.send('POST', '/api/auth/login', { body: { username, password } })
    if (reply.status !== 200)
      throw new Error(`login ${username} ${reply.status} ${JSON.stringify(reply.body)}`)
    return reply
  }
  async select(profileId: string, pin?: string) {
    return this.send('POST', '/api/profiles/select', { body: { profileId, pin } })
  }
  async start(body: Record<string, string>, profile?: string) {
    return this.send('POST', '/api/auth/oidc/start', { body, profile })
  }
  async callback(url: string) {
    return this.send('GET', url)
  }
  async bootstrap() {
    return (await this.send('GET', '/api/bootstrap')).body
  }
}

export async function identityProviderFixture(
  t: TestContext,
  options: {
    provider?: Partial<IdentityProviderOptions> | null
    storeOptions?: Record<string, unknown>
  } = {},
) {
  const base = process.env.LANTERN_TEST_IDENTITY_TMPDIR ?? resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'identity-provider-'))
  const dbPath = join(root, 'lantern.db')
  const suffix = id().slice(0, 8)
  const usernames = { alice: `alice-${suffix}`, bob: `bob-${suffix}` }
  const issuer: ControlledIssuer = await controlledIssuer({
    clientSecret: id(),
    users: Object.values(users).map((u) =>
      u.preferredUsername === 'alice' ? { ...u, preferredUsername: usernames.alice } : u,
    ),
  })
  const providerOptions = (): IdentityProviderOptions | undefined =>
    options.provider === null
      ? undefined
      : {
          enabled: 'on',
          issuer: issuer.issuer,
          clientId: issuer.clientId,
          clientSecret: issuer.clientSecret,
          redirectUri: REDIRECT,
          name: 'Household SSO',
          ...options.provider,
        }
  const storeOptions = { identityProvider: providerOptions(), ...options.storeOptions }
  let store = new Store(dbPath, storeOptions)
  const binary = process.env.LANTERN_TEST_NATIVE_IDENTITY
  const native = binary ? nativeIdentityProvider(binary, root, dbPath) : undefined
  const prepareNative = () => {
    if (!native) return
    if (identityProviderState(store).state === 'ready') ensureIdentityProviderSchema(store)
    native.reopen()
  }
  const browserSession = () =>
    new Browser(
      () => store,
      ORIGIN,
      native ? (request) => native.send(request, store.options.identityProvider) : undefined,
    )
  prepareNative()
  t.after(async () => {
    await native?.close()
    store.close()
    await issuer.close()
    await rm(root, { recursive: true, force: true })
  })
  const alice = await createAccount(store, usernames.alice, passwords.alice, 'Alice')
  const bob = await createAccount(store, usernames.bob, passwords.bob, 'Bob')
  store.run('UPDATE accounts SET is_admin=1 WHERE id=?', alice)
  const aliceOwner = store.one('SELECT id FROM profiles WHERE account_id=?', alice)!.id as string
  const bobOwner = store.one('SELECT id FROM profiles WHERE account_id=?', bob)!.id as string
  const aliceKid = id()
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES (?,?,'Kid','blue',8)",
    aliceKid,
    alice,
  )
  const fixture = {
    usernames,
    root,
    dbPath,
    issuer,
    alice,
    bob,
    aliceOwner,
    aliceKid,
    bobOwner,
    get store() {
      return store
    },
    configure(next: Partial<IdentityProviderOptions> | null) {
      store.options.identityProvider =
        next === null ? undefined : { ...providerOptions()!, ...next }
      prepareNative()
    },
    reopen() {
      store.close()
      store = new Store(dbPath, store.options)
      prepareNative()
      return store
    },
    browser() {
      return browserSession()
    },
    async ownerBrowser(username: 'alice' | 'bob', profileId: string) {
      const browser = browserSession()
      await browser.login(usernames[username], passwords[username])
      const selected = await browser.select(profileId)
      if (selected.status !== 200) throw new Error(`select ${selected.status}`)
      return browser
    },
    async signInWithProvider(
      browser: Browser,
      subject: string,
      body: Record<string, string> = { purpose: 'sign-in' },
      profile?: string,
    ) {
      const started = await browser.start(body, profile)
      if (started.status !== 200) return { started, callback: null }
      const callback = await browser.callback(
        issuer.authorize(started.body.authorizationUrl, subject),
      )
      return { started, callback }
    },
    links() {
      return store
        .all(
          'SELECT issuer,subject,account_id,method FROM identity_provider_links ORDER BY account_id',
        )
        .map((row) => ({ ...row }))
    },
    async databaseText() {
      store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      return (await readFile(dbPath)).toString('latin1')
    },
  }
  return fixture
}

export type IdentityProviderFixture = Awaited<ReturnType<typeof identityProviderFixture>>
