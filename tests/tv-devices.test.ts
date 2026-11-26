import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Store, id, digest, hashPassword } from '../src/server/store.ts'
import { createAccount, attachAccount, selectProfile, profiles } from '../src/server/domain.ts'
import { detachGrant } from '../src/server/sessions.ts'
import { createPairing } from '../src/server/tv-devices.ts'
import { handleRequest } from '../src/server/http.ts'

const password = 'public-native-tv-fixture'
async function fixture(t: TestContext) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const account = await createAccount(store, 'tv-owner', password, 'TV household')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  await selectProfile(store, device, owner.id)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('child',?,'Child','blue',8)",
    account,
  )
  store.run("INSERT INTO titles (id,name,age_rating) VALUES ('film','Fixture',12)")
  const web = (
    path: string,
    method = 'GET',
    data?: unknown,
    profile = owner.id,
    origin = 'http://lantern.local',
  ) =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        Origin: origin,
        'X-Lantern-Request': '1',
        'X-Lantern-Profile': profile,
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    })
  const native = (token: string, path: string, method = 'GET', data?: unknown, profile?: string) =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Authorization: `LanternDevice ${token}`,
        Origin: 'null',
        'X-Lantern-Request': '1',
        ...(profile ? { 'X-Lantern-Profile': profile } : {}),
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    })
  const pair = createPairing(store, 'Living room TV')
  const approve = () =>
    handleRequest(store, web('tv-pairing/approve', 'POST', { code: pair.code, password }))
  const poll = () =>
    handleRequest(
      store,
      new Request('http://lantern.local/api/tv-pairing/status', {
        headers: { Authorization: `LanternPair ${pair.token}`, Origin: 'null' },
      }),
    )
  return { store, account, device, raw, owner, web, native, pair, approve, poll }
}
test('TV pairing requires household review and password, reveals a secret only to the TV and uses digest-only persistence', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(await (await f.poll()).json(), { state: 'pending' })
  assert.equal((await handleRequest(f.store, f.native(f.pair.token, 'catalogue'))).status, 401)
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.web('tv-pairing/approve', 'POST', { code: f.pair.code, password: 'wrong-password' }),
      )
    ).status,
    403,
  )
  const details = await (await handleRequest(f.store, f.web(`tv-pairing/${f.pair.code}`))).json()
  assert.equal(details.label, 'Living room TV')
  assert.equal(JSON.stringify(details).includes(f.pair.token), false)
  assert.equal((await f.approve()).status, 200)
  assert.equal((await (await f.poll()).json()).state, 'approved')
  assert.equal((await f.poll()).status, 401)
  assert.equal((await f.approve()).status, 404)
  assert.equal(
    JSON.stringify(f.store.all('SELECT * FROM tv_pairing')).includes(f.pair.token),
    false,
  )
  assert.equal(
    JSON.stringify(f.store.all('SELECT * FROM native_devices')).includes(f.pair.token),
    false,
  )
})
test('paired native API has credential-free CORS and still enforces PIN/profile ceilings, stale writes and revocation', async (t) => {
  const f = await fixture(t)
  await f.approve()
  await f.poll()
  let response = await handleRequest(
    f.store,
    f.native(f.pair.token, 'profiles/select', 'POST', { profileId: f.owner.id }),
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*')
  assert.equal(response.headers.get('Access-Control-Allow-Credentials'), null)
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.native(f.pair.token, 'favorites/film', 'POST', { favorite: true }, 'child'),
      )
    ).status,
    409,
  )
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.native(f.pair.token, 'favorites/film', 'POST', { favorite: true }, f.owner.id),
      )
    ).status,
    200,
  )
  await handleRequest(
    f.store,
    f.native(f.pair.token, 'profiles/select', 'POST', { profileId: 'child' }),
  )
  response = await handleRequest(f.store, f.native(f.pair.token, 'catalogue'))
  assert.deepEqual(await response.json(), [])
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.native(f.pair.token, 'favorites/film', 'POST', { favorite: true }, 'child'),
      )
    ).status,
    404,
  )
  detachGrant(f.store, digest(f.pair.token), f.account)
  assert.equal((await handleRequest(f.store, f.native(f.pair.token, 'catalogue'))).status, 401)
})
test('a web cookie cannot be promoted to native authorization or bypass cross-origin mutation checks', async (t) => {
  const f = await fixture(t)
  assert.equal((await handleRequest(f.store, f.native(f.raw, 'catalogue'))).status, 401)
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.web('favorites/film', 'POST', { favorite: true }, f.owner.id, 'https://foreign.example'),
      )
    ).status,
    403,
  )
  const preflight = await handleRequest(
    f.store,
    new Request('http://lantern.local/api/catalogue', {
      method: 'OPTIONS',
      headers: {
        Origin: 'null',
        'Access-Control-Request-Headers': 'authorization,x-lantern-profile',
      },
    }),
  )
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('Access-Control-Allow-Credentials'), null)
  assert.equal((await handleRequest(f.store, f.native('0'.repeat(64), 'catalogue'))).status, 401)
})
test('pairing expires and a non-manager cannot review or approve a code', async (t) => {
  const f = await fixture(t)
  await selectProfile(f.store, f.device, 'child')
  assert.equal(
    (await handleRequest(f.store, f.web(`tv-pairing/${f.pair.code}`, 'GET', undefined, 'child')))
      .status,
    403,
  )
  await selectProfile(f.store, f.device, f.owner.id)
  f.store.run('UPDATE tv_pairing SET expires_at=0')
  assert.equal((await f.poll()).status, 401)
  assert.equal((await f.approve()).status, 404)
})
test('native disconnect destroys its own device grant and cannot be used by an ordinary browser device', async (t) => {
  const f = await fixture(t)
  await f.approve()
  await f.poll()
  assert.equal(
    (await handleRequest(f.store, f.web('tv-devices/disconnect', 'POST', {}))).status,
    403,
  )
  assert.equal(
    (await handleRequest(f.store, f.native(f.pair.token, 'tv-devices/disconnect', 'POST', {})))
      .status,
    200,
  )
  assert.equal((await handleRequest(f.store, f.native(f.pair.token, 'catalogue'))).status, 401)
  assert.ok(f.store.one('SELECT token FROM devices WHERE token=?', f.device))
})
test('TV approval rejects stale profile context and rechecks authority after asynchronous password verification', async (t) => {
  const f = await fixture(t)
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.web('tv-pairing/approve', 'POST', { code: f.pair.code, password }, 'child'),
      )
    ).status,
    409,
  )
  const result = f.approve()
  f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', f.account)
  assert.equal((await result).status, 403)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM native_devices')!.n, 0)
})
test('pairing never bypasses an existing profile PIN', async (t) => {
  const f = await fixture(t)
  f.store.run('UPDATE profiles SET pin=? WHERE id=?', await hashPassword('1234'), f.owner.id)
  await f.approve()
  await f.poll()
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.native(f.pair.token, 'profiles/select', 'POST', { profileId: f.owner.id }),
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.native(f.pair.token, 'profiles/select', 'POST', { profileId: f.owner.id, pin: '1234' }),
      )
    ).status,
    200,
  )
})
