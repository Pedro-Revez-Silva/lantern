import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DeviceCredentials, type KeyManager } from '../clients/tizen/credentials.ts'

const origin = 'https://lantern.example',
  token = 'a'.repeat(64)
function fixture() {
  const data = new Map<string, string>()
  const api: KeyManager = {
    getData: ({ name }) => {
      if (!data.has(name)) throw { name: 'NotFoundError' }
      return data.get(name)!
    },
    removeData: ({ name }) => {
      if (!data.delete(name)) throw { name: 'NotFoundError' }
    },
    saveData: (name, raw, password, success) => {
      assert.equal(password, null)
      data.set(name, raw)
      success()
    },
  }
  return { data, api, credentials: new DeviceCredentials(origin, api) }
}
test('TV sign-in is remembered only through the app KeyManager alias and remains bound to its server and expiry', async () => {
  const f = fixture(),
    expiresAt = Date.now() + 86400000
  assert.equal(await f.credentials.read(), null)
  assert.equal(await f.credentials.remember(token, expiresAt), true)
  assert.equal(f.data.size, 1)
  const restarted = new DeviceCredentials(origin, f.api)
  assert.deepEqual(await restarted.read(), { version: 1, origin, token, expiresAt })
  assert.equal(await new DeviceCredentials('https://another.example', f.api).read(), null)
  assert.equal(f.data.size, 0)
  await f.credentials.remember(token, expiresAt)
  const name = [...f.data.keys()][0]
  f.data.set(name, JSON.stringify({ version: 1, origin, token, expiresAt: 0 }))
  assert.equal(await f.credentials.read(), null)
  assert.equal(f.data.size, 0)
})
test('malformed or unavailable secure storage never becomes a browser-storage fallback', async () => {
  const f = fixture()
  f.data.set('lantern.tv.device.v1', '{malformed')
  assert.equal(await f.credentials.read(), null)
  assert.equal(f.data.size, 0)
  const absent = new DeviceCredentials(origin)
  assert.equal(absent.available, false)
  assert.equal(await absent.remember(token, Date.now() + 10000), false)
  const broken = new DeviceCredentials(origin, {
    ...f.api,
    saveData: (_n, _d, _p, _s, fail) => fail({ name: 'UnknownError' }),
  })
  assert.equal(await broken.remember(token, Date.now() + 10000), false)
  assert.equal(await broken.read(), null)
  const denied = Object.defineProperty({ ...f.api }, 'getData', {
    get: () => {
      throw new Error('Unavailable platform API')
    },
  })
  assert.equal(await new DeviceCredentials(origin, denied).read(), null)
})
test('disconnect waits for an outstanding secure save before removing it, preventing late credential resurrection', async () => {
  const f = fixture()
  let complete: (() => void) | undefined
  f.api.saveData = (name, raw, _password, success) => {
    complete = () => {
      f.data.set(name, raw)
      success()
    }
  }
  const save = f.credentials.remember(token, Date.now() + 10000)
  await Promise.resolve()
  const clear = f.credentials.forget()
  assert.ok(complete)
  complete()
  assert.equal(await save, true)
  assert.equal(await clear, true)
  assert.equal(f.data.size, 0)
})
