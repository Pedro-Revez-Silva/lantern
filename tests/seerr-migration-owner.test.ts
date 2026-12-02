import assert from 'node:assert/strict'
import { test } from 'node:test'
import { seerrFixture } from './helpers/seerr-migration.ts'

test('Node parks the entire Seerr management namespace when Go owns it', async (t) => {
  const fixture = await seerrFixture(t)
  fixture.store.options.nativeSeerrMigration = true
  const root = 'manage/seerr-migration'
  for (const [path, method] of [
    [root, 'GET'],
    [`${root}/migrations`, 'POST'],
    [`${root}/holds`, 'GET'],
    [`${root}/watchlists`, 'POST'],
    [`${root}/unknown`, 'PATCH'],
  ]) {
    const reply = await fixture.call(path, method)
    assert.equal(reply.status, 503)
    assert.deepEqual(reply.body, {
      error: 'Seerr migration is served by Lantern’s native backend.',
    })
  }
  assert.equal(fixture.seerr.log.length, 0)
  fixture.store.options.nativeSeerrMigration = false
  assert.equal((await fixture.call(`${root}/migrations`, 'POST')).status, 201)
})
