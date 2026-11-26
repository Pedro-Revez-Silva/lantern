import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  bindExternalIdentity,
  ensureExternalIdentitiesSchema,
} from '../src/server/external-identities.ts'
import { FRESH_INSTANCE, freshSeerrStore, profileChoice } from './helpers/fresh-seerr-store.ts'

test('a Seerr move starts as before when the external identity table exists but is empty', async (t) => {
  const f = await freshSeerrStore(t)
  ensureExternalIdentitiesSchema(f.store)
  assert.equal(f.identityTablePresent(), true)
  const started = await f.startMove()
  assert.equal(started.status, 201)
  assert.equal(started.body.state, 'reading')
  assert.deepEqual(started.body.profiles, [
    profileChoice(f.owner, 'Pedro', null),
    profileChoice(f.sofia, 'Sofia', null),
  ])
})

test('a Seerr move start shows the Seerr person an earlier move linked to a profile', async (t) => {
  const f = await freshSeerrStore(t)
  bindExternalIdentity(f.store, {
    source: 'seerr',
    serverId: FRESH_INSTANCE,
    kind: 'user',
    externalId: '7',
    nativeId: f.sofia,
  })
  const started = await f.startMove()
  assert.equal(started.status, 201)
  assert.equal(started.body.state, 'reading')
  assert.deepEqual(started.body.profiles, [
    profileChoice(f.owner, 'Pedro', null),
    profileChoice(f.sofia, 'Sofia', '7'),
  ])
})
