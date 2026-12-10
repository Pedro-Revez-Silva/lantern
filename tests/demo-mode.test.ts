import assert from 'node:assert/strict'
import test from 'node:test'
import { demoEnabled, signupAllowed } from '../src/server/demo-mode.ts'
import { startProductionEntry } from './helpers/production-entry.ts'

const disabled = [undefined, '', 'false', 'False', '0', 'no', 'off', '1', 'yes', 'TRUE', ' true']

test('demo mode and its default sign-up need the exact value true', () => {
  for (const value of disabled) {
    const env = value === undefined ? {} : { LANTERN_DEMO: value }
    assert.equal(demoEnabled(env), false, `LANTERN_DEMO=${value}`)
    assert.equal(signupAllowed(env), false, `LANTERN_DEMO=${value}`)
    assert.equal(signupAllowed({ ...env, LANTERN_ALLOW_SIGNUP: 'true' }), true)
  }
  assert.equal(demoEnabled({ LANTERN_DEMO: 'true' }), true)
  assert.equal(signupAllowed({ LANTERN_DEMO: 'true' }), true)
  assert.equal(signupAllowed({ LANTERN_DEMO: 'true', LANTERN_ALLOW_SIGNUP: 'false' }), false)
})

test('the production server opens the demo only when asked', { timeout: 120_000 }, async (t) => {
  for (const value of [undefined, 'False', '0', 'no', 'true']) {
    const call = await startProductionEntry(t, value === undefined ? {} : { LANTERN_DEMO: value })
    const enabled = value === 'true'
    const bootstrap = await (await call('/api/bootstrap')).json()
    assert.equal(bootstrap.demo, enabled, `LANTERN_DEMO=${value}`)
    const signIn = await call('/api/auth/demo', { method: 'POST', body: '{}' })
    assert.equal(signIn.status, enabled ? 200 : 404, `LANTERN_DEMO=${value}`)
  }
})

test(
  'the production server refuses registration unless sign-up is allowed',
  { timeout: 120_000 },
  async (t) => {
    const cases: [Record<string, string>, boolean][] = [
      [{}, false],
      [{ LANTERN_DEMO: 'false' }, false],
      [{ LANTERN_DEMO: 'false', LANTERN_ALLOW_SIGNUP: 'false' }, false],
      [{ LANTERN_DEMO: 'true', LANTERN_ALLOW_SIGNUP: 'false' }, false],
      [{ LANTERN_DEMO: 'true' }, true],
      [{ LANTERN_ALLOW_SIGNUP: 'true' }, true],
    ]
    for (const [env, allowed] of cases) {
      const message = JSON.stringify(env)
      const call = await startProductionEntry(t, env)
      const bootstrap = await (await call('/api/bootstrap')).json()
      assert.equal(bootstrap.allowSignup, allowed, message)
      const response = await call('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          username: 'visitor',
          password: 'fixture password',
          name: 'Visitor',
        }),
      })
      const answer = await response.json()
      assert.equal(response.status, allowed ? 200 : 403, message)
      if (!allowed) assert.equal(answer.error, 'Household registration is disabled.', message)
    }
  },
)
