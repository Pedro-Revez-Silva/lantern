import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digest } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import { detachGrant } from '../src/server/sessions.ts'
import { handleJellyfinRequest } from '../src/server/jellyfin-compat/router.ts'
import {
  SERVER_ID,
  compatFixture,
  passwords,
  type FixtureRequest,
} from './helpers/jellyfin-compat-fixture.ts'

test('the adapter is off by default and native routes are unchanged', async (t) => {
  const f = await compatFixture(t, { compat: null })
  const response = await f.request('GET', '/System/Info/Public')
  assert.equal(response.status, 404)
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), null)
  const off = await compatFixture(t, { compat: { enabled: 'off' } })
  assert.equal((await off.request('POST', '/Users/AuthenticateByName', { body: {} })).status, 404)
  const native = await handleRequest(f.store, new Request('http://lantern.test/api/health'))
  assert.deepEqual(await native.json(), { ok: true })
})

test('misconfigured identifiers refuse instead of half-working', async (t) => {
  const f = await compatFixture(t, { compat: { enabled: true, serverId: 'not-a-guid' } })
  assert.equal((await f.request('GET', '/System/Info/Public')).status, 503)
})

test('public discovery is honest and private system info needs a token', async (t) => {
  const f = await compatFixture(t)
  const info = await f.json('GET', '/System/Info/Public')
  assert.equal(info.status, 200)
  assert.equal(info.body.Id, SERVER_ID)
  assert.equal(info.body.ProductName, 'Jellyfin Server')
  assert.equal(info.body.ServerName, 'Lantern')
  assert.equal(info.body.Version, '10.11.11')
  assert.equal(info.headers.get('Access-Control-Allow-Origin'), '*')
  assert.equal((await f.json('GET', '/System/Info')).status, 401)
  assert.deepEqual((await f.json('GET', '/Users/Public')).body, [])
  const lower = await f.json('GET', '/system/info/public')
  assert.equal(lower.body.Id, SERVER_ID)
})

test('native credentials bind a profile; wrong, unknown and PIN-protected logins are refused', async (t) => {
  let fetched = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    fetched++
    throw new Error('no upstream')
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = original
  })
  const f = await compatFixture(t, { storeOptions: { jellyfinUrl: 'http://127.0.0.1:9' } })
  const bad = await f.json('POST', '/Users/AuthenticateByName', {
    body: { Username: 'alice', Pw: 'wrong' },
  })
  assert.equal(bad.status, 401)
  const unknown = await f.json('POST', '/Users/AuthenticateByName', {
    body: { Username: 'carol', Pw: 'x' },
  })
  assert.equal(unknown.status, 401)
  assert.equal(fetched, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM accounts')!.n, 2)
  const pin = await f.json('POST', '/Users/AuthenticateByName', {
    body: { Username: 'alice/Locked', Pw: passwords.alice },
  })
  assert.equal(pin.status, 401)
  assert.match(pin.body.title, /Quick Connect/)
  const owner = await f.login('alice', passwords.alice)
  assert.equal(owner.ServerId, SERVER_ID)
  assert.equal(owner.User.Name, 'alice')
  assert.equal(owner.User.Policy.IsAdministrator, true)
  assert.match(owner.AccessToken, /^[a-f0-9]{32}$/)
  const kids = await f.login('ALICE/kids', passwords.alice, 'device-2')
  assert.equal(kids.User.Name, 'alice/Kids')
  assert.equal(kids.User.Policy.IsAdministrator, false)
  assert.equal(kids.User.Policy.MaxParentalRating, 8)
  assert.notEqual(kids.User.Id, owner.User.Id)
  const lowerBody = await f.json('POST', '/Users/AuthenticateByName', {
    body: { username: 'bob', pw: passwords.bob },
    deviceId: 'device-3',
  })
  assert.equal(lowerBody.status, 200)
  assert.equal(lowerBody.body.User.Policy.IsAdministrator, false)
  const noDevice = await f.json('POST', '/Users/AuthenticateByName', {
    body: { Username: 'bob', Pw: passwords.bob },
    headers: { Authorization: 'MediaBrowser Client="x", Version="1"' },
  })
  assert.equal(noDevice.status, 400)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM devices WHERE token=?', digest(owner.AccessToken))!.n,
    1,
  )
  assert.equal(
    f.store.all('SELECT token FROM devices').some((d) => d.token === owner.AccessToken),
    false,
  )
})

test('token transports, per-device replacement, logout and native revocation', async (t) => {
  const f = await compatFixture(t)
  const first = await f.login('alice', passwords.alice)
  const transports: FixtureRequest[] = [
    { token: first.AccessToken },
    { headers: { 'X-Emby-Token': first.AccessToken, Authorization: '' } },
    { headers: { Authorization: `MediaBrowser Token="${first.AccessToken}"` } },
  ]
  for (const init of transports)
    assert.equal((await f.json('GET', '/Users/Me', init)).status, 200, JSON.stringify(init))
  assert.equal(
    (
      await f.json('GET', `/Users/Me?api_key=${first.AccessToken}`, {
        headers: { Authorization: '' },
      })
    ).status,
    200,
  )
  assert.equal((await f.json('GET', '/Users/Me', { token: 'f'.repeat(32) })).status, 401)
  assert.equal((await f.json('GET', '/Users/Me', { token: 'not-a-token' })).status, 401)
  const second = await f.login('alice', passwords.alice)
  assert.equal((await f.json('GET', '/Users/Me', { token: first.AccessToken })).status, 401)
  assert.equal((await f.json('GET', '/Users/Me', { token: second.AccessToken })).status, 200)
  const other = await f.login('alice', passwords.alice, 'device-9')
  assert.equal(
    (await f.request('POST', '/Sessions/Logout', { token: second.AccessToken })).status,
    204,
  )
  assert.equal((await f.json('GET', '/Users/Me', { token: second.AccessToken })).status, 401)
  assert.equal((await f.json('GET', '/Users/Me', { token: other.AccessToken })).status, 200)
  const session = f.store.one(
    'SELECT label FROM account_sessions WHERE device_token=?',
    digest(other.AccessToken),
  )!
  assert.match(session.label, /^Jellyfin · Fixture · Test/)
  detachGrant(f.store, digest(other.AccessToken), f.alice)
  assert.equal((await f.json('GET', '/Users/Me', { token: other.AccessToken })).status, 401)
  const disabled = await f.login('bob', passwords.bob)
  f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', f.bob)
  assert.equal((await f.json('GET', '/Users/Me', { token: disabled.AccessToken })).status, 401)
  f.store.run('UPDATE accounts SET disabled=0 WHERE id=?', f.bob)
  const profile = await f.login('alice/Kids', passwords.alice, 'device-k')
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.kids)
  assert.equal((await f.json('GET', '/Users/Me', { token: profile.AccessToken })).status, 401)
  f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', f.kids)
  f.store.run(
    'UPDATE devices SET active_profile_id=NULL WHERE token=?',
    digest(profile.AccessToken),
  )
  assert.equal((await f.json('GET', '/Users/Me', { token: profile.AccessToken })).status, 401)
  const expired = await f.login('alice', passwords.alice, 'device-e')
  f.store.run(
    'UPDATE devices SET expires_at=? WHERE token=?',
    Date.now() - 1,
    digest(expired.AccessToken),
  )
  assert.equal((await f.json('GET', '/Users/Me', { token: expired.AccessToken })).status, 401)
})

test('a native browser device token is never accepted as a Jellyfin token', async (t) => {
  const f = await compatFixture(t)
  const login = await handleRequest(
    f.store,
    new Request('http://lantern.test/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Lantern-Request': '1' },
      body: JSON.stringify({ username: 'alice', password: passwords.alice }),
    }),
  )
  const cookie = login.headers.get('Set-Cookie')!.split(';')[0].split('=')[1]
  assert.equal((await f.json('GET', '/Users/Me', { token: cookie.slice(0, 32) })).status, 401)
  assert.equal((await f.json('GET', '/Users/Me', { token: cookie })).status, 401)
})

test('userId parameters cannot select another person', async (t) => {
  const f = await compatFixture(t)
  const alice = await f.login('alice', passwords.alice)
  const bob = await f.login('bob', passwords.bob, 'device-b')
  assert.equal(
    (await f.json('GET', `/Users/${bob.User.Id}`, { token: alice.AccessToken })).status,
    403,
  )
  assert.equal(
    (await f.json('GET', `/Items?userId=${bob.User.Id}`, { token: alice.AccessToken })).status,
    403,
  )
  assert.equal(
    (await f.json('GET', `/Users/${bob.User.Id}/Views`, { token: alice.AccessToken })).status,
    403,
  )
  assert.equal(
    (await f.json('GET', `/Users/${alice.User.Id}/Views`, { token: alice.AccessToken })).status,
    200,
  )
  const bobUsers = await f.json('GET', '/Users', { token: bob.AccessToken })
  assert.deepEqual(
    bobUsers.body.map((u: { Id: string }) => u.Id),
    [bob.User.Id],
  )
  const adminUsers = await f.json('GET', '/Users', { token: alice.AccessToken })
  assert.equal(adminUsers.body.length, 4)
  assert.equal(adminUsers.body.find((u: { Id: string }) => u.Id === bob.User.Id).Name, 'bob')
})

test('Quick Connect binds the approving profile once, including PIN profiles via a native session', async (t) => {
  const f = await compatFixture(t)
  assert.equal((await f.json('GET', '/QuickConnect/Enabled')).body, true)
  const started = await f.json('POST', '/QuickConnect/Initiate', { deviceId: 'tv-1' })
  assert.equal(started.status, 200)
  assert.match(started.body.Code, /^\d{6}$/)
  assert.equal(started.body.Authenticated, false)
  const early = await f.json('POST', '/Users/AuthenticateWithQuickConnect', {
    body: { Secret: started.body.Secret },
    deviceId: 'tv-1',
  })
  assert.equal(early.status, 401)
  const kids = await f.login('alice/Kids', passwords.alice, 'phone')
  const bob = await f.login('bob', passwords.bob, 'phone-b')
  assert.equal(
    (
      await f.json(
        'POST',
        `/QuickConnect/Authorize?code=${started.body.Code}&userId=${bob.User.Id}`,
        { token: kids.AccessToken },
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await f.json('POST', `/QuickConnect/Authorize?code=${started.body.Code}`, {
        token: kids.AccessToken,
      })
    ).body,
    true,
  )
  assert.equal(
    (await f.json('GET', `/QuickConnect/Connect?secret=${started.body.Secret}`)).body.Authenticated,
    true,
  )
  const exchangingDevice = await f.json('POST', '/Users/AuthenticateWithQuickConnect', {
    body: { Secret: started.body.Secret },
    deviceId: 'tv-2',
  })
  assert.equal(exchangingDevice.status, 200, exchangingDevice.text)
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM jellyfin_compat_devices WHERE device_id='tv-2' AND kind='session'",
    )!.n,
    1,
  )
  const again = await f.json('POST', '/QuickConnect/Initiate', { deviceId: 'tv-1' })
  await f.json('POST', `/QuickConnect/Authorize?code=${again.body.Code}`, {
    token: kids.AccessToken,
  })
  const done = await f.json('POST', '/Users/AuthenticateWithQuickConnect', {
    body: { Secret: again.body.Secret },
    deviceId: 'tv-1',
  })
  assert.equal(done.status, 200)
  assert.equal(done.body.User.Id, kids.User.Id)
  const reuse = await f.json('POST', '/Users/AuthenticateWithQuickConnect', {
    body: { Secret: again.body.Secret },
    deviceId: 'tv-1',
  })
  assert.equal(reuse.status, 404)

  const login = await handleRequest(
    f.store,
    new Request('http://lantern.test/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Lantern-Request': '1' },
      body: JSON.stringify({ username: 'alice', password: passwords.alice }),
    }),
  )
  const cookie = login.headers.get('Set-Cookie')!.split(';')[0]
  const select = await handleRequest(
    f.store,
    new Request('http://lantern.test/api/profiles/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Lantern-Request': '1', Cookie: cookie },
      body: JSON.stringify({ profileId: f.locked, pin: '2468' }),
    }),
  )
  assert.equal(select.status, 200)
  const pending = await f.json('POST', '/QuickConnect/Initiate', { deviceId: 'tv-locked' })
  const forged = await handleJellyfinRequest(
    f.store,
    new Request(`http://lantern.test/jellyfin/QuickConnect/Authorize?code=${pending.body.Code}`, {
      method: 'POST',
      headers: { Cookie: cookie },
    }),
    '/jellyfin',
  )
  assert.equal(forged.status, 403)
  const native = { Cookie: cookie, 'X-Lantern-Request': '1', 'X-Lantern-Profile': f.locked }
  const preview = await handleJellyfinRequest(
    f.store,
    new Request(`http://lantern.test/jellyfin/QuickConnect/Authorize?code=${pending.body.Code}`, {
      headers: native,
    }),
    '/jellyfin',
  )
  assert.equal(preview.status, 200)
  const { Binding } = await preview.json()
  const approved = await handleJellyfinRequest(
    f.store,
    new Request(`http://lantern.test/jellyfin/QuickConnect/Authorize?code=${pending.body.Code}`, {
      method: 'POST',
      headers: { ...native, Origin: 'http://lantern.test', 'X-Lantern-Quick-Connect': Binding },
    }),
    '/jellyfin',
  )
  assert.equal(approved.status, 200)
  const locked = await f.json('POST', '/Users/AuthenticateWithQuickConnect', {
    body: { Secret: pending.body.Secret },
    deviceId: 'tv-locked',
  })
  assert.equal(locked.status, 200)
  assert.equal(locked.body.User.Name, 'alice/Locked')
  const disabled = await compatFixture(t, { compat: { enabled: true, quickConnect: 'off' } })
  assert.equal((await disabled.json('GET', '/QuickConnect/Enabled')).body, false)
  assert.equal((await disabled.json('POST', '/QuickConnect/Initiate')).status, 401)
})

test('administrator API keys: Seerr create/list contract, one-time reveal, revocation', async (t) => {
  const f = await compatFixture(t)
  const bob = await f.login('bob', passwords.bob, 'b')
  assert.equal(
    (await f.request('POST', '/Auth/Keys?App=Seerr', { token: bob.AccessToken })).status,
    403,
  )
  const alice = await f.login('alice', passwords.alice, 'seerr-device')
  assert.equal(
    (await f.request('POST', '/Auth/Keys?App=Seerr', { token: alice.AccessToken })).status,
    204,
  )
  const keys = await f.json('GET', '/Auth/Keys', { token: alice.AccessToken })
  const key = keys.body.Items.reverse().find(
    (item: { AppName: string }) => item.AppName === 'Seerr',
  )
  assert.match(key.AccessToken, /^[a-f0-9]{32}$/)
  const other = await f.login('alice', passwords.alice, 'other-device')
  const hidden = await f.json('GET', '/Auth/Keys', { token: other.AccessToken })
  assert.equal(hidden.body.Items[0].AccessToken, '')
  const system = await f.json('GET', '/System/Info', { token: key.AccessToken })
  assert.equal(system.body.Id, SERVER_ID)
  const views = await f.json('GET', '/Library/MediaFolders', { token: key.AccessToken })
  assert.equal(views.status, 200)
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM jellyfin_compat_devices WHERE device_token=?',
      key.AccessToken,
    )!.n,
    0,
  )
  assert.equal(
    (await f.request('DELETE', `/Auth/Keys/${key.AccessToken}`, { token: alice.AccessToken }))
      .status,
    204,
  )
  assert.equal((await f.json('GET', '/System/Info', { token: key.AccessToken })).status, 401)
})

test('unsupported surfaces answer with honest protocol errors', async (t) => {
  const f = await compatFixture(t)
  const alice = await f.login('alice', passwords.alice)
  for (const [method, path] of [
    ['GET', '/LiveTv/Channels'],
    ['GET', '/Plugins'],
    ['POST', '/Library/Refresh'],
    ['GET', '/Library/VirtualFolders'],
    ['DELETE', '/Items/0123456789abcdef0123456789abcdef'],
    ['POST', '/Users/New'],
    ['GET', '/System/Configuration'],
    ['POST', '/Playlists'],
    ['GET', '/Items/0123456789abcdef0123456789abcdef/Similar'],
  ])
    assert.equal(
      (await f.request(method, path, { token: alice.AccessToken })).status,
      501,
      `${method} ${path}`,
    )
  assert.equal((await f.request('GET', '/Nope', { token: alice.AccessToken })).status, 404)
  const options = await f.request('OPTIONS', '/Users/AuthenticateByName')
  assert.equal(options.status, 204)
})

test('a sign-in revoked while its request body is still arriving writes nothing', async (t) => {
  const f = await compatFixture(t)
  const { AccessToken: token } = await f.login('alice', passwords.alice)
  let push: (chunk: Uint8Array) => void = () => {}
  let close: () => void = () => {}
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (chunk) => controller.enqueue(chunk)
      close = () => controller.close()
    },
  })
  const pending = handleJellyfinRequest(
    f.store,
    new Request('http://lantern.test/jellyfin/DisplayPreferences/usersettings?client=web', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `MediaBrowser Client="Fixture", Device="Test", DeviceId="device-1", Version="1.0", Token="${token}"`,
      },
      body,
      duplex: 'half',
    } as RequestInit),
    '/jellyfin',
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  f.store.run('DELETE FROM devices WHERE token=?', digest(token))
  push(new TextEncoder().encode('{"SortBy":"DatePlayed"}'))
  close()
  assert.equal((await pending).status, 401)
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM sqlite_master WHERE name='jellyfin_compat_display_preferences'",
    )!.n
      ? f.store.one('SELECT COUNT(*) n FROM jellyfin_compat_display_preferences')!.n
      : 0,
    0,
  )
})

test('a failed sign-in response rolls back the device replacement', async (t) => {
  const f = await compatFixture(t)
  const prior = await f.login('alice', passwords.alice)
  f.store.run("UPDATE profiles SET preferences='null' WHERE id=?", f.aliceOwner)
  const tokens = f.store.all('SELECT token FROM devices ORDER BY token')
  const aliases = f.store.all('SELECT alias FROM jellyfin_compat_aliases ORDER BY alias')
  const result = await f.json('POST', '/Users/AuthenticateByName', {
    body: { Username: 'alice', Pw: passwords.alice },
  })
  assert.equal(result.status, 500)
  assert.deepEqual(f.store.all('SELECT token FROM devices ORDER BY token'), tokens)
  assert.deepEqual(f.store.all('SELECT alias FROM jellyfin_compat_aliases ORDER BY alias'), aliases)
  f.store.run("UPDATE profiles SET preferences='{}' WHERE id=?", f.aliceOwner)
  assert.equal((await f.json('GET', '/System/Info', { token: prior.AccessToken })).status, 200)
})

test('a refused user lookup leaves no alias for the signed-in user', async (t) => {
  const f = await compatFixture(t)
  const session = await f.login('alice', passwords.alice)
  const user = session.User.Id
  f.store.run("DELETE FROM jellyfin_compat_aliases WHERE kind='user' AND native_id=?", f.aliceOwner)
  const aliases = () => f.store.all('SELECT alias FROM jellyfin_compat_aliases ORDER BY alias')
  const before = aliases()
  const other = user === 'f'.repeat(32) ? 'e'.repeat(32) : 'f'.repeat(32)
  const auth = { token: session.AccessToken }
  assert.equal((await f.json('GET', `/System/Info?UserId=${other}`, auth)).status, 403)
  assert.deepEqual(aliases(), before)
  assert.equal((await f.json('GET', `/Users/${other}?UserId=${user}`, auth)).status, 403)
  assert.deepEqual(aliases(), before)
  assert.equal((await f.json('GET', `/System/Info?UserId=${user}`, auth)).status, 200)
  assert.equal(
    f.store.one(
      "SELECT alias FROM jellyfin_compat_aliases WHERE kind='user' AND native_id=?",
      f.aliceOwner,
    )!.alias,
    user,
  )
})

test('catalogue requests renew both API key expiries only for a live profile', async (t) => {
  const f = await compatFixture(t)
  const { AccessToken: token } = await f.login('alice', passwords.alice)
  const device = digest(token)
  const shortened = Date.now() + 86400000
  f.store.run("UPDATE jellyfin_compat_devices SET kind='api-key' WHERE device_token=?", device)
  const shorten = () => {
    f.store.run('UPDATE devices SET expires_at=? WHERE token=?', shortened, device)
    f.store.run('UPDATE account_sessions SET expires_at=? WHERE device_token=?', shortened, device)
  }
  const expiries = () => [
    f.store.one('SELECT expires_at FROM devices WHERE token=?', device)!.expires_at,
    f.store.one('SELECT expires_at FROM account_sessions WHERE device_token=?', device)!.expires_at,
  ]
  shorten()
  assert.equal((await f.request('GET', '/Items?Recursive=true', { token })).status, 200)
  assert.ok(expiries().every((expiry) => expiry > shortened + 28 * 86400000))

  shorten()
  const transaction = f.store.transaction.bind(f.store)
  f.store.transaction = <T>(fn: () => T) => {
    f.store.transaction = transaction
    f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.aliceOwner)
    return transaction(fn)
  }
  assert.equal((await f.request('GET', '/Items?Recursive=true', { token })).status, 401)
  assert.deepEqual(expiries(), [shortened, shortened])
})
