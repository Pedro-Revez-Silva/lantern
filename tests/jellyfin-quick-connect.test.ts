import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleRequest } from '../src/server/http.ts'
import { handleJellyfinRequest } from '../src/server/jellyfin-compat/router.ts'
import { Store } from '../src/server/store.ts'
import { compatFixture, passwords, type Fixture } from './helpers/jellyfin-compat-fixture.ts'
import { identityProviderFixture, users } from './helpers/identity-provider.ts'

const ORIGIN = 'http://lantern.test'

function nativeClient(store: () => Store, origin = ORIGIN) {
  let cookie = ''
  const absorb = (response: Response) => {
    const set = response.headers.get('Set-Cookie')
    if (set?.startsWith('lantern_device=')) cookie = set.split(';')[0]
  }
  return {
    get cookie() {
      return cookie
    },
    set cookie(value: string) {
      cookie = value
    },
    async api(path: string, body?: unknown) {
      const response = await handleRequest(
        store(),
        new Request(`${origin}/api/${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Lantern-Request': '1',
            ...(cookie ? { Cookie: cookie } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      absorb(response)
      return { status: response.status, body: await response.json() }
    },
    async quickConnect(
      method: 'GET' | 'POST',
      code: string,
      init: { profile?: string; binding?: string; headers?: Record<string, string> } = {},
    ) {
      const response = await handleJellyfinRequest(
        store(),
        new Request(`${origin}/jellyfin/QuickConnect/Authorize?code=${code}`, {
          method,
          headers: {
            Cookie: cookie,
            'X-Lantern-Request': '1',
            Origin: origin,
            ...(init.profile ? { 'X-Lantern-Profile': init.profile } : {}),
            ...(init.binding ? { 'X-Lantern-Quick-Connect': init.binding } : {}),
            ...init.headers,
          },
        }),
        '/jellyfin',
      )
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : null }
    },
  }
}

async function signedIn(f: Fixture, username: 'alice' | 'bob', profileId: string, pin?: string) {
  const client = nativeClient(() => f.store)
  assert.equal(
    (await client.api('auth/login', { username, password: passwords[username] })).status,
    200,
  )
  assert.equal((await client.api('profiles/select', { profileId, pin })).status, 200)
  return client
}

async function initiate(f: Fixture, deviceId: string) {
  const started = await f.json('POST', '/QuickConnect/Initiate', {
    deviceId,
    headers: {
      Authorization: `MediaBrowser Client="Jellyfin Android TV", Device="Living room TV", DeviceId="${deviceId}", Version="0.18.11"`,
    },
  })
  assert.equal(started.status, 200)
  return started.body as { Code: string; Secret: string }
}

test('bootstrap advertises Quick Connect only when it works, without creating compatibility state', async (t) => {
  const off = await compatFixture(t, { compat: null })
  const client = nativeClient(() => off.store)
  assert.equal((await client.api('bootstrap')).body.jellyfinQuickConnect, false)
  const disabled = await compatFixture(t, { compat: { enabled: true, quickConnect: 'off' } })
  assert.equal(
    (await nativeClient(() => disabled.store).api('bootstrap')).body.jellyfinQuickConnect,
    false,
  )
  const broken = await compatFixture(t, { compat: { enabled: true, serverId: 'not-a-guid' } })
  const brokenBoot = await nativeClient(() => broken.store).api('bootstrap')
  assert.equal(brokenBoot.status, 200)
  assert.equal(brokenBoot.body.jellyfinQuickConnect, false)
  const invalid = await compatFixture(t, { compat: { enabled: 'sometimes' } })
  assert.equal(
    (await nativeClient(() => invalid.store).api('bootstrap')).body.jellyfinQuickConnect,
    false,
  )
  const adapterOff = await compatFixture(t, { compat: { enabled: 'off', quickConnect: 'on' } })
  assert.equal(
    (await nativeClient(() => adapterOff.store).api('bootstrap')).body.jellyfinQuickConnect,
    false,
  )
  for (const f of [off, disabled, broken, invalid, adapterOff])
    assert.equal(
      f.store.one("SELECT COUNT(*) n FROM settings WHERE key LIKE 'jellyfin-compat:%'")!.n,
      0,
    )
  const on = await compatFixture(t)
  assert.equal(
    (await nativeClient(() => on.store).api('bootstrap')).body.jellyfinQuickConnect,
    true,
  )
  assert.equal(
    on.store.one("SELECT COUNT(*) n FROM settings WHERE key='jellyfin-compat:signing-key'")!.n,
    0,
  )
})

test('preview shows the pending app without approving; approval binds the displayed profile and request', async (t) => {
  const f = await compatFixture(t)
  const client = await signedIn(f, 'alice', f.aliceOwner)
  const pending = await initiate(f, 'tv-preview')
  assert.equal(
    (await client.quickConnect('GET', pending.Code, { headers: { 'X-Lantern-Request': '' } }))
      .status,
    403,
  )
  assert.equal((await client.quickConnect('GET', pending.Code)).status, 409)
  const preview = await client.quickConnect('GET', pending.Code, { profile: f.aliceOwner })
  assert.equal(preview.status, 200)
  assert.equal(preview.body.AppName, 'Jellyfin Android TV')
  assert.equal(preview.body.AppVersion, '0.18.11')
  assert.equal(preview.body.DeviceName, 'Living room TV')
  assert.equal(preview.body.ProfileId, f.aliceOwner)
  assert.match(preview.body.Binding, /^[a-f0-9]{32}$/)
  assert.equal(JSON.stringify(preview.body).includes(pending.Secret), false)
  assert.equal(
    (await f.json('GET', `/QuickConnect/Connect?secret=${pending.Secret}`)).body.Authenticated,
    false,
  )
  assert.equal(
    (await client.quickConnect('POST', pending.Code, { profile: f.aliceOwner })).status,
    409,
  )
  const crossOrigin = await client.quickConnect('POST', pending.Code, {
    profile: f.aliceOwner,
    binding: preview.body.Binding,
    headers: { Origin: 'http://evil.example' },
  })
  assert.equal(crossOrigin.status, 403)
  const approved = await client.quickConnect('POST', pending.Code, {
    profile: f.aliceOwner,
    binding: preview.body.Binding,
  })
  assert.equal(approved.status, 200)
  assert.equal(approved.body, true)
  assert.equal(
    (
      await client.quickConnect('POST', pending.Code, {
        profile: f.aliceOwner,
        binding: preview.body.Binding,
      })
    ).status,
    404,
  )
  const exchanged = await f.json('POST', '/Users/AuthenticateWithQuickConnect', {
    body: { Secret: pending.Secret },
    deviceId: 'tv-preview',
  })
  assert.equal(exchanged.status, 200)
  assert.equal(exchanged.body.User.Name, 'alice')
  const event = f.store.one(
    "SELECT * FROM identity_events WHERE kind='jellyfin-quick-connect-approved' ORDER BY at DESC LIMIT 1",
  )!
  assert.equal(event.actor_id, f.aliceOwner)
  assert.deepEqual(JSON.parse(event.detail), {
    client: 'Jellyfin Android TV',
    device: 'Living room TV',
  })
})

test('a profile switch after preview refuses the stale approval instead of approving the new profile', async (t) => {
  const f = await compatFixture(t)
  const client = await signedIn(f, 'alice', f.aliceOwner)
  const pending = await initiate(f, 'tv-stale')
  const preview = await client.quickConnect('GET', pending.Code, { profile: f.aliceOwner })
  assert.equal((await client.api('profiles/select', { profileId: f.kids })).status, 200)
  const stale = await client.quickConnect('POST', pending.Code, {
    profile: f.aliceOwner,
    binding: preview.body.Binding,
  })
  assert.equal(stale.status, 409)
  assert.equal(
    f.store.one('SELECT approved_at FROM jellyfin_compat_quick_connect WHERE code=?', pending.Code)!
      .approved_at,
    null,
  )
  const kids = await client.quickConnect('POST', pending.Code, {
    profile: f.kids,
    binding: preview.body.Binding,
  })
  assert.equal(kids.status, 200)
  const exchanged = await f.json('POST', '/Users/AuthenticateWithQuickConnect', {
    body: { Secret: pending.Secret },
    deviceId: 'tv-stale',
  })
  assert.equal(exchanged.body.User.Name, 'alice/Kids')
})

test('a reused code for a different app, expiry and the per-profile attempt limit refuse approval', async (t) => {
  const f = await compatFixture(t)
  const client = await signedIn(f, 'alice', f.aliceOwner)
  const first = await initiate(f, 'tv-first')
  const preview = await client.quickConnect('GET', first.Code, { profile: f.aliceOwner })
  f.store.run('DELETE FROM jellyfin_compat_quick_connect WHERE code=?', first.Code)
  const second = await initiate(f, 'tv-second')
  f.store.run(
    'UPDATE jellyfin_compat_quick_connect SET code=? WHERE code=?',
    first.Code,
    second.Code,
  )
  const reused = await client.quickConnect('POST', first.Code, {
    profile: f.aliceOwner,
    binding: preview.body.Binding,
  })
  assert.equal(reused.status, 409)
  assert.equal(
    f.store.one(
      'SELECT approved_at FROM jellyfin_compat_quick_connect WHERE device_id=?',
      'tv-second',
    )!.approved_at,
    null,
  )
  f.store.run('UPDATE jellyfin_compat_quick_connect SET expires_at=?', Date.now() - 1)
  assert.equal(
    (await client.quickConnect('GET', first.Code, { profile: f.aliceOwner })).status,
    404,
  )
  const bob = await signedIn(f, 'bob', f.bobOwner)
  const statuses: number[] = []
  for (let i = 0; i < 11; i++)
    statuses.push((await bob.quickConnect('GET', '000000', { profile: f.bobOwner })).status)
  assert.deepEqual(statuses, [...Array(10).fill(404), 429])
  const live = await initiate(f, 'tv-limited')
  assert.equal((await bob.quickConnect('GET', live.Code, { profile: f.bobOwner })).status, 429)
  assert.equal((await client.quickConnect('GET', live.Code, { profile: f.aliceOwner })).status, 200)
})

test('PIN profiles must be unlocked; disabled profiles and revoked approvals stop working', async (t) => {
  const f = await compatFixture(t)
  const client = nativeClient(() => f.store)
  await client.api('auth/login', { username: 'alice', password: passwords.alice })
  const pending = await initiate(f, 'tv-pin')
  assert.equal((await client.quickConnect('GET', pending.Code, { profile: f.locked })).status, 401)
  assert.equal(
    (await client.api('profiles/select', { profileId: f.locked, pin: '0000' })).status,
    403,
  )
  assert.equal((await client.quickConnect('GET', pending.Code, { profile: f.locked })).status, 401)
  assert.equal(
    (await client.api('profiles/select', { profileId: f.locked, pin: '2468' })).status,
    200,
  )
  const preview = await client.quickConnect('GET', pending.Code, { profile: f.locked })
  assert.equal(preview.status, 200)
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.locked)
  assert.equal(
    (
      await client.quickConnect('POST', pending.Code, {
        profile: f.locked,
        binding: preview.body.Binding,
      })
    ).status,
    403,
  )
  f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', f.locked)
  const owner = await signedIn(f, 'alice', f.aliceOwner)
  const tv = await initiate(f, 'tv-revoke')
  const tvPreview = await owner.quickConnect('GET', tv.Code, { profile: f.aliceOwner })
  await owner.quickConnect('POST', tv.Code, {
    profile: f.aliceOwner,
    binding: tvPreview.body.Binding,
  })
  const token = (
    await f.json('POST', '/Users/AuthenticateWithQuickConnect', {
      body: { Secret: tv.Secret },
      deviceId: 'tv-revoke',
    })
  ).body.AccessToken
  assert.equal((await f.json('GET', '/Users/Me', { token, deviceId: 'tv-revoke' })).status, 200)
  const household = await owner.api('household')
  const grant = household.body.devices.find((d: { label: string }) =>
    d.label.startsWith('Jellyfin'),
  )
  assert.ok(grant, JSON.stringify(household.body.devices))
  const revoked = await owner.api('household/devices', {
    action: 'revoke',
    sessionId: grant.id,
    password: passwords.alice,
  })
  assert.equal(revoked.status, 200)
  assert.equal((await f.json('GET', '/Users/Me', { token, deviceId: 'tv-revoke' })).status, 401)
})

test('official clients keep the token form of Quick Connect without native headers', async (t) => {
  const f = await compatFixture(t)
  const phone = await f.login('alice', passwords.alice, 'phone-1')
  const pending = await initiate(f, 'tv-official')
  assert.equal(
    (
      await f.json('GET', `/QuickConnect/Authorize?code=${pending.Code}`, {
        token: phone.AccessToken,
        deviceId: 'phone-1',
      })
    ).status,
    405,
  )
  const approved = await f.json('POST', `/QuickConnect/Authorize?code=${pending.Code}`, {
    token: phone.AccessToken,
    deviceId: 'phone-1',
  })
  assert.equal(approved.status, 200)
})

test('a browser signed in with single sign-on approves a Jellyfin app for its unlocked profile', async (t) => {
  const f = await identityProviderFixture(t, {
    storeOptions: {
      jellyfinCompat: { enabled: true, serverId: '0123456789abcdef0123456789abcdef' },
    },
  })
  const owner = f.browser()
  await owner.login(f.usernames.alice, 'alice-household-password')
  await owner.select(f.aliceOwner)
  const started = await owner.start(
    { purpose: 'link', accountId: f.alice, password: 'alice-household-password' },
    f.aliceOwner,
  )
  await owner.callback(f.issuer.authorize(started.body.authorizationUrl, users.alice.subject))
  const sso = f.browser()
  await f.signInWithProvider(sso, users.alice.subject)
  assert.equal((await sso.select(f.aliceKid)).status, 200)
  const boot = await sso.bootstrap()
  assert.equal(boot.jellyfinQuickConnect, true)
  const tv = await handleJellyfinRequest(
    f.store,
    new Request('http://127.0.0.1:4317/jellyfin/QuickConnect/Initiate', {
      method: 'POST',
      headers: {
        Authorization:
          'MediaBrowser Client="Jellyfin Web", Device="Firefox", DeviceId="sso-tv", Version="10.10.7"',
      },
    }),
    '/jellyfin',
  )
  const pending = await tv.json()
  const client = nativeClient(() => f.store, 'http://127.0.0.1:4317')
  client.cookie = `lantern_device=${sso.jar.get('lantern_device')}`
  const preview = await client.quickConnect('GET', pending.Code, { profile: f.aliceKid })
  assert.equal(preview.status, 200)
  assert.equal(preview.body.ProfileName, 'Kid')
  const approved = await client.quickConnect('POST', pending.Code, {
    profile: f.aliceKid,
    binding: preview.body.Binding,
  })
  assert.equal(approved.status, 200)
  const row = f.store.one(
    'SELECT profile_id FROM jellyfin_compat_quick_connect WHERE code=?',
    pending.Code,
  )!
  assert.equal(row.profile_id, f.aliceKid)
})
