import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Store, id, digest } from '../src/server/store.ts'
import {
  active,
  attachAccount,
  createAccount,
  profiles,
  selectProfile,
  requestTitle,
} from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'

async function fixture(t: TestContext) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const account = await createAccount(store, 'request-boundary', 'public-request-fixture', 'Owner')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices(token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  store.run(
    "INSERT INTO profiles(id,account_id,name,avatar) VALUES ('viewer',?,'Viewer','blue')",
    account,
  )
  await selectProfile(store, device, owner.id)
  store.run("INSERT INTO titles(id,name,kind,age_rating) VALUES ('film','Fixture film','movie',12)")
  const headers = {
    Origin: 'http://lantern.local',
    'X-Lantern-Request': '1',
    'Content-Type': 'application/json',
    Cookie: `lantern_device=${raw}`,
    'X-Lantern-Profile': owner.id,
  }
  return { store, device, owner: active(store, device), headers }
}

for (const change of ['profile', 'permission', 'age'] as const) {
  test(`request submission rechecks ${change} after reading a delayed HTTP body`, async (t) => {
    const f = await fixture(t)
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start: (value) => {
        controller = value
      },
    })
    const request = new Request('http://lantern.local/api/requests/film', {
      method: 'POST',
      headers: f.headers,
      body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })
    const pending = handleRequest(f.store, request)
    assert.equal(request.body?.locked, true, 'production handler has begun consuming the body')
    if (change === 'profile') await selectProfile(f.store, f.device, 'viewer')
    if (change === 'permission')
      f.store.run('UPDATE profiles SET can_request=0 WHERE id=?', f.owner.id)
    if (change === 'age') f.store.run('UPDATE profiles SET age_limit=7 WHERE id=?', f.owner.id)
    controller.enqueue(new TextEncoder().encode('{"seasons":null}'))
    controller.close()
    const result = await pending
    assert.equal(result.status, change === 'profile' ? 409 : change === 'permission' ? 403 : 404)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM interests')!.n, 0)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM request_events')!.n, 0)
  })
}

test('request tracking rechecks the active profile after asynchronous download refresh', async (t) => {
  const f = await fixture(t)
  requestTitle(f.store, f.owner, 'film')
  const pending = handleRequest(
    f.store,
    new Request('http://lantern.local/api/requests/film', { headers: f.headers }),
  )
  await selectProfile(f.store, f.device, 'viewer')
  const result = await pending
  assert.equal(result.status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM interests WHERE profile_id=?', f.owner.id)!.n, 1)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM interests WHERE profile_id='viewer'")!.n, 0)
})
