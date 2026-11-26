import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freshSeerrStore, profileChoice } from './helpers/fresh-seerr-store.ts'

test('a Seerr move starts on a database that has never stored an external identity', async (t) => {
  const f = await freshSeerrStore(t)
  assert.equal(f.identityTablePresent(), false)
  const started = await f.startMove()
  assert.equal(started.status, 201)
  assert.equal(started.body.state, 'reading')
  assert.deepEqual(started.body.profiles, [
    profileChoice(f.owner, 'Pedro', null),
    profileChoice(f.sofia, 'Sofia', null),
  ])
})
