import { test } from 'node:test'
import assert from 'node:assert/strict'
import { recoverAccount } from '../src/server/identity.ts'
import {
  ORIGIN,
  REDIRECT,
  identityProviderFixture,
  passwords,
  users,
  type Browser,
} from './helpers/identity-provider.ts'

const outcome = (location: string | null) =>
  location ? new URL(location).searchParams.get('sso') : null

async function link(
  f: Awaited<ReturnType<typeof identityProviderFixture>>,
  browser: Browser,
  accountId: string,
  password: string,
  profile: string,
  subject: string,
) {
  const started = await browser.start({ purpose: 'link', accountId, password }, profile)
  assert.equal(started.status, 200, JSON.stringify(started.body))
  const url = new URL(started.body.authorizationUrl)
  assert.equal(url.searchParams.get('prompt'), 'login')
  return browser.callback(f.issuer.authorize(started.body.authorizationUrl, subject))
}

test('default off: no routes, no tables, native sign-in unchanged', async (t) => {
  const f = await identityProviderFixture(t, { provider: null })
  const browser = f.browser()
  const boot = await browser.bootstrap()
  assert.equal(boot.identityProvider, null)
  assert.equal((await browser.start({ purpose: 'sign-in' })).status, 404)
  assert.equal((await browser.callback(`${REDIRECT}?code=x&state=y`)).status, 404)
  assert.equal((await browser.send('GET', '/api/auth/oidc/household')).status, 404)
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'identity_provider_%'")!.n,
    0,
  )
  await browser.login(f.usernames.alice, passwords.alice)
  assert.equal((await browser.bootstrap()).accounts[0].id, f.alice)
  assert.equal(f.issuer.state.requests.length, 0)
})

test('misconfiguration refuses single sign-on without breaking bootstrap or local sign-in', async (t) => {
  const f = await identityProviderFixture(t, {
    provider: { redirectUri: 'http://lantern.example/api/auth/oidc/callback' },
  })
  const browser = f.browser()
  assert.equal((await browser.send('GET', '/api/bootstrap')).status, 200)
  assert.equal((await browser.bootstrap()).identityProvider, null)
  assert.equal((await browser.start({ purpose: 'sign-in' })).status, 503)
  f.configure({ redirectUri: `${ORIGIN}/api/auth/other` })
  assert.equal((await browser.start({ purpose: 'sign-in' })).status, 503)
  f.configure({ clientAuth: 'none' })
  assert.equal((await browser.start({ purpose: 'sign-in' })).status, 503)
  f.configure({ enabled: 'maybe' })
  assert.equal((await browser.start({ purpose: 'sign-in' })).status, 503)
  await browser.login(f.usernames.alice, passwords.alice)
  assert.equal(f.issuer.state.requests.length, 0)
})

test('an unknown subject never claims an account by matching name; nothing is created', async (t) => {
  const f = await identityProviderFixture(t)
  const browser = f.browser()
  assert.deepEqual((await browser.bootstrap()).identityProvider, {
    name: 'Household SSO',
    origin: ORIGIN,
  })
  const { started, callback } = await f.signInWithProvider(browser, users.alice.subject)
  const url = new URL(started.body.authorizationUrl)
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('redirect_uri'), REDIRECT)
  assert.equal(url.searchParams.get('scope'), 'openid profile')
  assert.ok(url.searchParams.get('nonce') && url.searchParams.get('state'))
  assert.equal(url.searchParams.get('prompt'), null)
  assert.equal(callback!.status, 303)
  assert.equal(callback!.location, `${ORIGIN}/signin?sso=not-linked`)
  assert.equal((await browser.bootstrap()).accounts.length, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM accounts')!.n, 2)
  assert.deepEqual(f.links(), [])
  assert.equal(f.store.one('SELECT COUNT(*) n FROM identity_provider_attempts')!.n, 0)
})

test('owner links with household password; then single sign-on opens only that household', async (t) => {
  const f = await identityProviderFixture(t)
  const alice = await f.ownerBrowser('alice', f.aliceOwner)
  const wrong = await alice.start(
    { purpose: 'link', accountId: f.alice, password: 'nope' },
    f.aliceOwner,
  )
  assert.equal(wrong.status, 403)
  const other = await alice.start(
    { purpose: 'link', accountId: f.bob, password: passwords.alice },
    f.aliceOwner,
  )
  assert.equal(other.status, 403)
  const linked = await link(f, alice, f.alice, passwords.alice, f.aliceOwner, users.alice.subject)
  assert.equal(linked.location, `${ORIGIN}/household?sso=linked`)
  assert.deepEqual(f.links(), [
    { issuer: f.issuer.issuer, subject: users.alice.subject, account_id: f.alice, method: 'owner' },
  ])
  const status = await alice.send('GET', '/api/auth/oidc/household', { profile: f.aliceOwner })
  assert.equal(status.body.account.linked, true)
  assert.equal(status.body.account.hasLocalPassword, true)

  const tv = f.browser()
  const { callback } = await f.signInWithProvider(tv, users.alice.subject)
  assert.equal(callback!.status, 303)
  assert.equal(callback!.location, `${ORIGIN}/profiles`)
  assert.ok(tv.jar.get('lantern_device'))
  const boot = await tv.bootstrap()
  assert.deepEqual(
    boot.accounts.map((a: any) => a.id),
    [f.alice],
  )
  assert.deepEqual(boot.profiles.map((p: any) => p.id).sort(), [f.aliceOwner, f.aliceKid].sort())
  assert.equal(boot.activeProfile, null)
  const kinds = f.store
    .all('SELECT kind FROM identity_events WHERE account_id=? ORDER BY at,rowid', f.alice)
    .map((e) => e.kind)
  assert.deepEqual(kinds.slice(-3), [
    'signed-in',
    'identity-provider-linked',
    'identity-provider-signed-in',
  ])
  const session = f.store.one(
    'SELECT s.expires_at FROM account_sessions s WHERE s.account_id=? ORDER BY created_at DESC LIMIT 1',
    f.alice,
  )!
  assert.ok(session.expires_at <= Date.now() + 720 * 3600000)

  const bob = await f.ownerBrowser('bob', f.bobOwner)
  const conflict = await link(f, bob, f.bob, passwords.bob, f.bobOwner, users.alice.subject)
  assert.equal(conflict.location, `${ORIGIN}/household?sso=conflict`)
  const bobLinked = await link(f, bob, f.bob, passwords.bob, f.bobOwner, users.bob.subject)
  assert.equal(bobLinked.location, `${ORIGIN}/household?sso=linked`)
  const again = await bob.start(
    { purpose: 'link', accountId: f.bob, password: passwords.bob },
    f.bobOwner,
  )
  assert.equal(again.status, 409)
  const bobTv = f.browser()
  await f.signInWithProvider(bobTv, users.bob.subject)
  assert.deepEqual(
    (await bobTv.bootstrap()).accounts.map((a: any) => a.id),
    [f.bob],
  )
  assert.equal(f.links().length, 2)
})

test('callback replay, concurrent callbacks, missing browser binding and foreign state are refused', async (t) => {
  const f = await identityProviderFixture(t)
  const owner = await f.ownerBrowser('alice', f.aliceOwner)
  await link(f, owner, f.alice, passwords.alice, f.aliceOwner, users.alice.subject)

  const first = f.browser()
  const started = await first.start({ purpose: 'sign-in' })
  const callback = f.issuer.authorize(started.body.authorizationUrl, users.alice.subject)
  const [a, b] = await Promise.all([first.callback(callback), first.callback(callback)])
  const outcomes = [a.location, b.location].sort()
  assert.deepEqual(outcomes, [`${ORIGIN}/profiles`, `${ORIGIN}/signin?sso=expired`].sort())
  const replay = await first.callback(callback)
  assert.equal(outcome(replay.location), 'expired')

  const victim = f.browser()
  await victim.start({ purpose: 'sign-in' })
  const attacker = f.browser()
  const attackerStart = await attacker.start({ purpose: 'sign-in' })
  const forged = await victim.callback(
    f.issuer.authorize(attackerStart.body.authorizationUrl, users.alice.subject),
  )
  assert.equal(outcome(forged.location), 'browser')
  assert.equal((await victim.bootstrap()).accounts.length, 0)

  const stranger = f.browser()
  const started2 = await stranger.start({ purpose: 'sign-in' })
  stranger.jar.delete('lantern_oidc_browser')
  const unbound = await stranger.callback(
    f.issuer.authorize(started2.body.authorizationUrl, users.alice.subject),
  )
  assert.equal(outcome(unbound.location), 'browser')
  assert.equal((await stranger.bootstrap()).accounts.length, 0)
  assert.equal(outcome((await stranger.callback(`${REDIRECT}?code=abc`)).location), 'expired')
})

test('authorization code injection fails PKCE; denial and expiry change nothing', async (t) => {
  const f = await identityProviderFixture(t)
  const owner = await f.ownerBrowser('alice', f.aliceOwner)
  await link(f, owner, f.alice, passwords.alice, f.aliceOwner, users.alice.subject)
  const victim = f.browser()
  const victimStart = await victim.start({ purpose: 'sign-in' })
  const attacker = f.browser()
  const attackerStart = await attacker.start({ purpose: 'sign-in' })
  const stolen = new URL(
    f.issuer.authorize(attackerStart.body.authorizationUrl, users.alice.subject),
  )
  const injected = new URL(REDIRECT)
  injected.searchParams.set('code', stolen.searchParams.get('code')!)
  injected.searchParams.set(
    'state',
    new URL(victimStart.body.authorizationUrl).searchParams.get('state')!,
  )
  injected.searchParams.set('iss', f.issuer.issuer)
  assert.equal(outcome((await victim.callback(injected.href)).location), 'failed')
  assert.equal((await victim.bootstrap()).accounts.length, 0)

  const denied = f.browser()
  const deniedStart = await denied.start({ purpose: 'sign-in' })
  assert.equal(
    outcome((await denied.callback(f.issuer.deny(deniedStart.body.authorizationUrl))).location),
    'denied',
  )

  const late = f.browser()
  const lateStart = await late.start({ purpose: 'sign-in' })
  f.store.run('UPDATE identity_provider_attempts SET expires_at=?', Date.now() - 1)
  const lateCallback = f.issuer.authorize(lateStart.body.authorizationUrl, users.alice.subject)
  assert.equal(outcome((await late.callback(lateCallback)).location), 'expired')
  assert.equal((await late.bootstrap()).accounts.length, 0)
})

test('ID token checks: nonce, audience, issuer, signature, key, algorithm and expiry', async (t) => {
  const f = await identityProviderFixture(t)
  const owner = await f.ownerBrowser('alice', f.aliceOwner)
  await link(f, owner, f.alice, passwords.alice, f.aliceOwner, users.alice.subject)
  const cases: [string, typeof f.issuer.state.tamper][] = [
    ['wrong nonce', { nonce: 'not-the-nonce' }],
    ['wrong audience', { audience: 'another-client' }],
    ['extra audience', { audience: ['lantern-client', 'another-client'] }],
    ['wrong issuer', { issuer: 'https://evil.example/' }],
    ['unknown key', { signWith: 'rogue' }],
    ['forged signature on a published kid', { signWith: 'rogue-same-kid' }],
    ['unsigned', { signWith: 'none' }],
    ['expired', { expiresIn: -120 }],
  ]
  for (const [label, tamper] of cases) {
    f.issuer.state.tamper = tamper
    const browser = f.browser()
    const { callback } = await f.signInWithProvider(browser, users.alice.subject)
    assert.equal(outcome(callback!.location), 'failed', label)
    assert.equal((await browser.bootstrap()).accounts.length, 0, label)
  }
  f.issuer.state.tamper = { algorithm: 'ES256' }
  const ec = f.browser()
  assert.equal(
    (await f.signInWithProvider(ec, users.alice.subject)).callback!.location,
    `${ORIGIN}/profiles`,
  )
  f.issuer.state.tamper = { signWith: 'rogue' }
  f.issuer.state.published = ['rsa', 'ec', 'rogue']
  const throttled = f.browser()
  assert.equal(
    outcome((await f.signInWithProvider(throttled, users.alice.subject)).callback!.location),
    'failed',
    'an unknown kid within 60 seconds of the last JWKS download is refused',
  )
  const rotatedIn = f.browser()
  assert.equal(
    (await f.signInWithProvider(rotatedIn, users.alice.subject)).callback!.location,
    `${ORIGIN}/profiles`,
    'after a refused token the next sign-in downloads the newly published key',
  )
  f.issuer.state.tamper = {}
  f.issuer.state.published = ['ec', 'rogue']
  const jwksBefore = f.issuer.state.requests.filter((r) => r.path.endsWith('/jwks')).length
  const cached = f.browser()
  assert.equal(
    (await f.signInWithProvider(cached, users.alice.subject)).callback!.location,
    `${ORIGIN}/profiles`,
    'a removed key stays trusted only for the bounded JWKS cache window',
  )
  assert.equal(f.issuer.state.requests.filter((r) => r.path.endsWith('/jwks')).length, jwksBefore)
  f.reopen()
  const rotatedOut = f.browser()
  assert.equal(
    outcome((await f.signInWithProvider(rotatedOut, users.alice.subject)).callback!.location),
    'failed',
  )
})

test('discovered endpoints must be https (or loopback http in loopback mode) without credentials or executable schemes', async (t) => {
  const f = await identityProviderFixture(t)
  const unsafe: Record<string, string>[] = [
    { authorization_endpoint: 'javascript:globalThis.executed=true;void(0)//' },
    { authorization_endpoint: 'data:text/html,<script>alert(1)</script>' },
    { authorization_endpoint: 'http://idp.example/authorize' },
    { authorization_endpoint: 'https://user:secret@idp.example/authorize' },
    { authorization_endpoint: 'https://idp.example/authorize#fragment' },
    { token_endpoint: 'http://idp.example/token' },
    { jwks_uri: 'ftp://idp.example/jwks' },
  ]
  for (const endpoints of unsafe) {
    f.issuer.state.discoveryEndpoints = endpoints
    f.reopen()
    const browser = f.browser()
    const started = await browser.start({ purpose: 'sign-in' })
    assert.equal(started.status, 502, JSON.stringify(endpoints))
    assert.equal(started.body.authorizationUrl, undefined)
  }
  assert.equal(f.store.one('SELECT COUNT(*) n FROM identity_provider_attempts')!.n, 0)
  f.issuer.state.discoveryEndpoints = {}
  f.reopen()
  const started = await f.browser().start({ purpose: 'sign-in' })
  assert.equal(started.status, 200)
  assert.equal(new URL(started.body.authorizationUrl).protocol, 'http:')
})

test('changed issuer: discovery mismatch refuses, and the same subject at another issuer is not linked', async (t) => {
  const f = await identityProviderFixture(t)
  const owner = await f.ownerBrowser('alice', f.aliceOwner)
  await link(f, owner, f.alice, passwords.alice, f.aliceOwner, users.alice.subject)
  f.issuer.state.discoveryIssuer = 'https://evil.example/'
  f.configure({ issuer: f.issuer.issuer.replace('/lantern/', '/other/') })
  f.issuer.issuerPath = '/application/o/other/'
  assert.equal((await f.browser().start({ purpose: 'sign-in' })).status, 502)
  f.issuer.state.discoveryIssuer = null
  const browser = f.browser()
  const { callback } = await f.signInWithProvider(browser, users.alice.subject)
  assert.equal(outcome(callback!.location), 'not-linked')
  assert.equal((await browser.bootstrap()).accounts.length, 0)
})

test('provider outage keeps local sign-in; token endpoint failure and timeout change nothing', async (t) => {
  const f = await identityProviderFixture(t)
  const owner = await f.ownerBrowser('alice', f.aliceOwner)
  await link(f, owner, f.alice, passwords.alice, f.aliceOwner, users.alice.subject)
  const browser = f.browser()
  const started = await browser.start({ purpose: 'sign-in' })
  f.issuer.state.tokenStatus = 500
  assert.equal(
    outcome(
      (
        await browser.callback(
          f.issuer.authorize(started.body.authorizationUrl, users.alice.subject),
        )
      ).location,
    ),
    'unavailable',
  )
  f.issuer.state.tokenStatus = 200
  f.issuer.state.tokenDelayMs = 6500
  const slow = f.browser()
  const slowStarted = await slow.start({ purpose: 'sign-in' })
  const begun = Date.now()
  assert.equal(
    outcome(
      (
        await slow.callback(
          f.issuer.authorize(slowStarted.body.authorizationUrl, users.alice.subject),
        )
      ).location,
    ),
    'unavailable',
  )
  assert.ok(Date.now() - begun < 6400)
  f.issuer.state.tokenDelayMs = 0
  f.issuer.state.down = true
  f.reopen()
  const down = await f.browser().start({ purpose: 'sign-in' })
  assert.equal(down.status, 502)
  await f.browser().login(f.usernames.alice, passwords.alice)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM identity_provider_attempts')!.n, 0)
})

test('disabled and revoked households: refused before, during and after the callback', async (t) => {
  const f = await identityProviderFixture(t)
  const owner = await f.ownerBrowser('bob', f.bobOwner)
  await link(f, owner, f.bob, passwords.bob, f.bobOwner, users.bob.subject)
  f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', f.bob)
  const before = f.browser()
  assert.equal(
    outcome((await f.signInWithProvider(before, users.bob.subject)).callback!.location),
    'disabled',
  )
  f.store.run('UPDATE accounts SET disabled=0 WHERE id=?', f.bob)
  f.issuer.state.beforeToken = () => {
    f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', f.bob)
  }
  const during = f.browser()
  assert.equal(
    outcome((await f.signInWithProvider(during, users.bob.subject)).callback!.location),
    'disabled',
  )
  assert.equal((await during.bootstrap()).accounts.length, 0)
  f.issuer.state.beforeToken = null
  f.store.run('UPDATE accounts SET disabled=0 WHERE id=?', f.bob)
  assert.ok(
    f.store.one(
      "SELECT 1 FROM identity_events WHERE account_id=? AND kind='identity-provider-sign-in-refused'",
      f.bob,
    ),
  )

  const tv = f.browser()
  await f.signInWithProvider(tv, users.bob.subject)
  assert.equal((await tv.bootstrap()).accounts.length, 1)
  const devices = await owner.send('GET', '/api/household', { profile: f.bobOwner })
  const tvSession = devices.body.devices.find((d: any) => !d.current)
  const revoke = await owner.send('POST', '/api/household/devices', {
    profile: f.bobOwner,
    body: { action: 'revoke', sessionId: tvSession.id, password: passwords.bob },
  })
  assert.equal(revoke.status, 200, JSON.stringify(revoke.body))
  assert.equal((await tv.bootstrap()).accounts.length, 0)
})

test('callback origin is the configured one; Host and X-Forwarded-Host are ignored', async (t) => {
  const f = await identityProviderFixture(t)
  const browser = f.browser()
  const foreign = await browser.send('POST', 'http://lantern.lan:48433/api/auth/oidc/start', {
    body: { purpose: 'sign-in' },
    headers: { Origin: 'http://lantern.lan:48433' },
  })
  assert.equal(foreign.status, 409)
  assert.equal(foreign.body.code, 'identity-provider-origin')
  const started = await browser.start({ purpose: 'sign-in' })
  assert.match(
    started.headers.get('Set-Cookie')!,
    /lantern_oidc_browser=[a-f0-9]{64}; Path=\/api\/auth\/oidc; HttpOnly; SameSite=Lax; Max-Age=600$/,
  )
  const callback = f.issuer.authorize(started.body.authorizationUrl, users.mallory.subject)
  const reply = await browser.send('GET', callback, {
    headers: {
      Host: 'evil.example',
      'X-Forwarded-Host': 'evil.example',
      'X-Forwarded-Proto': 'https',
    },
  })
  assert.equal(reply.location, `${ORIGIN}/signin?sso=not-linked`)
  assert.equal(reply.headers.get('Referrer-Policy'), 'no-referrer')
  assert.equal(reply.headers.get('Cache-Control'), 'no-store')
})

test('administrator invitation links an account once, including a household without a password', async (t) => {
  const f = await identityProviderFixture(t)
  const admin = await f.ownerBrowser('alice', f.aliceOwner)
  const nonAdmin = await f.ownerBrowser('bob', f.bobOwner)
  assert.equal(
    (await nonAdmin.send('GET', '/api/auth/oidc/manage', { profile: f.bobOwner })).status,
    403,
  )
  const refused = await nonAdmin.send('POST', '/api/auth/oidc/manage/invitation', {
    profile: f.bobOwner,
    body: { accountId: f.bob, password: passwords.bob },
  })
  assert.equal(refused.status, 403)
  const invitation = await admin.send('POST', '/api/auth/oidc/manage/invitation', {
    profile: f.aliceOwner,
    body: { accountId: f.bob, password: passwords.alice },
  })
  assert.equal(invitation.status, 201)
  const token = new URL(invitation.body.url).searchParams.get('sso-invitation')!
  assert.equal(new URL(invitation.body.url).origin, ORIGIN)
  assert.equal(
    f.store.one('SELECT token_hash FROM identity_provider_invitations')!.token_hash.length,
    64,
  )
  assert.ok(!(await f.databaseText()).includes(token))
  const listed = await admin.send('GET', '/api/auth/oidc/manage', { profile: f.aliceOwner })
  assert.ok(listed.body.accounts.find((a: any) => a.id === f.bob).invitationExpiresAt > Date.now())

  const claimant = f.browser()
  const { callback } = await f.signInWithProvider(claimant, users.bob.subject, {
    purpose: 'invitation',
    invitation: token,
  })
  assert.equal(callback!.location, `${ORIGIN}/`)
  assert.deepEqual(
    (await claimant.bootstrap()).accounts.map((a: any) => a.id),
    [f.bob],
  )
  assert.deepEqual(
    f.links().map((l) => [l.account_id, l.method]),
    [[f.bob, 'invitation']],
  )
  assert.equal((await f.browser().start({ purpose: 'invitation', invitation: token })).status, 404)

  const pendingId = 'pending-household'
  f.store.run(
    'INSERT INTO accounts (id,username,name,password,can_request,can_record) VALUES (?,?,?,?,0,0)',
    pendingId,
    'moved',
    'Moved person',
    'jellyfin-migration-pending:fixture',
  )
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('moved-owner',?,'Moved','amber',1)",
    pendingId,
  )
  const moved = await admin.send('POST', '/api/auth/oidc/manage/invitation', {
    profile: f.aliceOwner,
    body: { accountId: pendingId, password: passwords.alice },
  })
  const movedToken = new URL(moved.body.url).searchParams.get('sso-invitation')!
  const conflict = f.browser()
  assert.equal(
    outcome(
      (
        await f.signInWithProvider(conflict, users.bob.subject, {
          purpose: 'invitation',
          invitation: movedToken,
        })
      ).callback!.location,
    ),
    'conflict',
  )
  const again = await admin.send('POST', '/api/auth/oidc/manage/invitation', {
    profile: f.aliceOwner,
    body: { accountId: pendingId, password: passwords.alice },
  })
  const movedBrowser = f.browser()
  await f.signInWithProvider(movedBrowser, users.mallory.subject, {
    purpose: 'invitation',
    invitation: new URL(again.body.url).searchParams.get('sso-invitation')!,
  })
  const boot = await movedBrowser.bootstrap()
  assert.deepEqual(
    boot.accounts.map((a: any) => a.id),
    [pendingId],
  )
  assert.equal(
    f.store.one('SELECT password FROM accounts WHERE id=?', pendingId)!.password,
    'jellyfin-migration-pending:fixture',
  )
  const household = await movedBrowser.send('GET', '/api/auth/oidc/household', {
    profile: 'moved-owner',
  })
  assert.equal(household.body.account.movedFromJellyfin, true)
  assert.equal((await movedBrowser.start({ purpose: 'password' }, 'moved-owner')).status, 409)
})

test('group policy creates a non-administrator household; names and groups never grant ownership', async (t) => {
  const f = await identityProviderFixture(t, { provider: { createGroup: 'lantern' } })
  const outsider = f.browser()
  assert.equal(
    outcome((await f.signInWithProvider(outsider, users.mallory.subject)).callback!.location),
    'not-linked',
  )
  const carol = f.browser()
  const { callback } = await f.signInWithProvider(carol, users.carol.subject)
  assert.equal(callback!.location, `${ORIGIN}/`)
  const boot = await carol.bootstrap()
  assert.equal(boot.accounts.length, 1)
  const created = f.store.one('SELECT * FROM accounts WHERE id=?', boot.accounts[0].id)!
  assert.notEqual(created.id, f.alice)
  assert.match(created.username, /^sso-[a-f0-9]{10}$/)
  assert.equal(created.is_admin, 0)
  assert.equal(created.can_request, 0)
  assert.equal(created.can_record, 0)
  assert.ok(!created.password.startsWith('scrypt:'))
  assert.equal(boot.accounts[0].isAdmin, false)
  const login = await f.browser().send('POST', '/api/auth/login', {
    body: { username: created.username, password: created.password },
  })
  assert.equal(login.status, 401)
  const again = f.browser()
  await f.signInWithProvider(again, users.carol.subject)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM accounts')!.n, 3)
})

test('external-only owner: no password bypass; fresh re-authentication sets a local password', async (t) => {
  const f = await identityProviderFixture(t, { provider: { createGroup: 'lantern' } })
  const carol = f.browser()
  await f.signInWithProvider(carol, users.carol.subject)
  const boot = await carol.bootstrap()
  const accountId = boot.accounts[0].id
  const profileId = boot.activeProfile.id
  const revoke = await carol.send('POST', '/api/household/devices', {
    profile: profileId,
    body: { action: 'revoke-others', password: 'anything-at-all' },
  })
  assert.equal(revoke.status, 403)
  assert.equal(
    (
      await carol.send('POST', '/api/auth/oidc/password', {
        profile: profileId,
        body: { password: 'new-local-password' },
      })
    ).status,
    403,
  )

  const stale = await carol.start({ purpose: 'password' }, profileId)
  assert.equal(new URL(stale.body.authorizationUrl).searchParams.get('max_age'), '0')
  f.issuer.state.tamper = { authTime: Math.floor(Date.now() / 1000) - 3600 }
  assert.equal(
    outcome(
      (await carol.callback(f.issuer.authorize(stale.body.authorizationUrl, users.carol.subject)))
        .location,
    ),
    'failed',
  )
  f.issuer.state.tamper = {}
  const wrongPerson = await carol.start({ purpose: 'password' }, profileId)
  assert.equal(
    outcome(
      (
        await carol.callback(
          f.issuer.authorize(wrongPerson.body.authorizationUrl, users.mallory.subject),
        )
      ).location,
    ),
    'mismatch',
  )
  const otherDevice = f.browser()
  await f.signInWithProvider(otherDevice, users.carol.subject)
  const confirm = await carol.start({ purpose: 'password' }, profileId)
  const proof = await carol.callback(
    f.issuer.authorize(confirm.body.authorizationUrl, users.carol.subject),
  )
  assert.equal(proof.location, `${ORIGIN}/household?sso=password`)
  const status = await carol.send('GET', '/api/auth/oidc/household', { profile: profileId })
  assert.ok(status.body.account.proofExpiresAt > Date.now())
  const elsewhere = await otherDevice.send('POST', '/api/auth/oidc/password', {
    profile: (await otherDevice.bootstrap()).activeProfile.id,
    body: { password: 'new-local-password' },
  })
  assert.equal(elsewhere.status, 403)
  const before = carol.jar.get('lantern_device')
  const set = await carol.send('POST', '/api/auth/oidc/password', {
    profile: profileId,
    body: { password: 'new-local-password' },
  })
  assert.equal(set.status, 200)
  assert.notEqual(carol.jar.get('lantern_device'), before)
  assert.equal(set.body.activeProfile.id, profileId)
  assert.equal(
    (
      await carol.send('POST', '/api/auth/oidc/password', {
        profile: profileId,
        body: { password: 'another-password' },
      })
    ).status,
    403,
  )
  const username = f.store.one('SELECT username FROM accounts WHERE id=?', accountId)!.username
  await f.browser().login(username, 'new-local-password')
  const nowAllowed = await carol.send('POST', '/api/household/devices', {
    profile: profileId,
    body: { action: 'revoke-others', password: 'new-local-password' },
  })
  assert.equal(nowAllowed.status, 200, JSON.stringify(nowAllowed.body))
  assert.equal((await carol.start({ purpose: 'password' }, profileId)).status, 409)
  const kinds = f.store
    .all('SELECT kind FROM identity_events WHERE account_id=? ORDER BY at,rowid', accountId)
    .map((e) => e.kind)
  assert.ok(kinds.includes('identity-provider-reauthenticated'))
  assert.ok(kinds.includes('identity-provider-password-set'))
})

test('local administrator recovery and unlink keep native control', async (t) => {
  const f = await identityProviderFixture(t, { provider: { createGroup: 'lantern' } })
  const carol = f.browser()
  await f.signInWithProvider(carol, users.carol.subject)
  const accountId = (await carol.bootstrap()).accounts[0].id
  const username = f.store.one('SELECT username FROM accounts WHERE id=?', accountId)!.username
  f.issuer.state.down = true
  await recoverAccount(f.store, username, 'operator-recovered-password')
  assert.equal((await carol.bootstrap()).accounts.length, 0)
  const recovered = f.browser()
  await recovered.login(username, 'operator-recovered-password')
  f.issuer.state.down = false
  const profile = (await recovered.bootstrap()).activeProfile.id
  const other = f.browser()
  await f.signInWithProvider(other, users.carol.subject)
  assert.equal((await other.bootstrap()).accounts.length, 1)
  const unlinked = await recovered.send('POST', '/api/auth/oidc/unlink', {
    profile,
    body: { accountId, password: 'operator-recovered-password' },
  })
  assert.equal(unlinked.status, 200)
  assert.equal((await other.bootstrap()).accounts.length, 0)
  assert.equal((await recovered.bootstrap()).accounts.length, 1)
  const fresh = f.browser()
  assert.equal(
    outcome((await f.signInWithProvider(fresh, users.carol.subject)).callback!.location),
    'not-linked',
  )
  assert.equal((await fresh.bootstrap()).accounts.length, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM accounts')!.n, 3)

  const admin = await f.ownerBrowser('alice', f.aliceOwner)
  const owner = await f.ownerBrowser('bob', f.bobOwner)
  await link(f, owner, f.bob, passwords.bob, f.bobOwner, users.bob.subject)
  const bobTv = f.browser()
  await f.signInWithProvider(bobTv, users.bob.subject)
  const removed = await admin.send('POST', '/api/auth/oidc/manage/unlink', {
    profile: f.aliceOwner,
    body: { accountId: f.bob, password: passwords.alice },
  })
  assert.equal(removed.status, 200)
  assert.equal((await bobTv.bootstrap()).accounts.length, 0)
  assert.equal((await owner.bootstrap()).accounts.length, 0)
  assert.equal(
    outcome((await f.signInWithProvider(f.browser(), users.bob.subject)).callback!.location),
    'not-linked',
  )
})

test('provider codes and tokens are never stored; attempts do not outlive their callback', async (t) => {
  const f = await identityProviderFixture(t)
  const owner = await f.ownerBrowser('alice', f.aliceOwner)
  await link(f, owner, f.alice, passwords.alice, f.aliceOwner, users.alice.subject)
  for (let i = 0; i < 3; i++) await f.signInWithProvider(f.browser(), users.alice.subject)
  const text = await f.databaseText()
  assert.ok(f.issuer.issuedSecrets.length >= 12)
  for (const secret of f.issuer.issuedSecrets) assert.ok(!text.includes(secret))
  assert.ok(!text.includes(f.issuer.clientSecret))
  assert.equal(f.store.one('SELECT COUNT(*) n FROM identity_provider_attempts')!.n, 0)
  const columns = f.store.all('PRAGMA table_info(identity_provider_links)').map((c) => c.name)
  assert.deepEqual(columns, [
    'issuer',
    'subject',
    'account_id',
    'method',
    'created_by',
    'created_at',
    'last_sign_in_at',
  ])
})

test('single sign-on management and household management share the device limit', async (t) => {
  const f = await identityProviderFixture(t)
  const admin = await f.ownerBrowser('alice', f.aliceOwner)
  for (let count = 0; count < 10; count++) {
    const reply =
      count % 2 === 0
        ? await admin.send('POST', '/api/auth/oidc/manage/invitation', {
            profile: f.aliceOwner,
            body: { accountId: f.bob, password: 'incorrect' },
          })
        : await admin.send('POST', '/api/household/devices', {
            profile: f.aliceOwner,
            body: { action: 'revoke-others', password: 'incorrect' },
          })
    assert.equal(reply.status, 403)
  }
  const refused = await admin.send('POST', '/api/auth/oidc/manage/invitation', {
    profile: f.aliceOwner,
    body: { accountId: f.bob, password: passwords.alice },
  })
  assert.equal(refused.status, 429)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM identity_provider_invitations')!.n, 0)
})
