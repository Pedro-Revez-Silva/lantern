import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/server/store.ts'
import { createAccount } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'

const password = 'public-throttle-fixture'

function login(store: Store, username: string, secret: string) {
  return handleRequest(
    store,
    new Request('http://lantern.local/api/auth/login', {
      method: 'POST',
      headers: {
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
        Origin: 'http://lantern.local',
      },
      body: JSON.stringify({ username, password: secret }),
    }),
  )
}

test('every lone-surrogate spelling of one stored username shares one sign-in allowance', async (t) => {
  const store = new Store(':memory:', { demo: false })
  t.after(() => store.close())
  await createAccount(store, 'throttle�key', password, 'Throttle')
  const statuses: number[] = []
  for (let i = 0; i < 10; i++)
    statuses.push((await login(store, 'throttle�key', 'wrong-guess')).status)
  assert.deepEqual(statuses, Array(10).fill(401))
  for (const spelling of [
    'throttle\ud800key',
    'throttle\udbffkey',
    'throttle\udc00key',
    'Throttle\ud801KEY',
    ' throttle�key ',
  ])
    for (const secret of ['wrong-guess', password])
      assert.equal((await login(store, spelling, secret)).status, 429, JSON.stringify(spelling))
})
