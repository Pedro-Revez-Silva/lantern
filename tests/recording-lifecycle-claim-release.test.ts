/** Recording metadata claims must commit their release and have exact recovery evidence. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { id } from '../src/server/store.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { recordingMediaScope } from '../src/server/archive-claims.ts'
import { lifecycleFixture } from './helpers/recording-lifecycle.ts'
const blockRelease = (f: Awaited<ReturnType<typeof lifecycleFixture>>) =>
  f.store.db.exec(`
  CREATE TRIGGER fixture_busy_release BEFORE DELETE ON media_claims
  WHEN OLD.kind='lifecycle' BEGIN SELECT RAISE(ABORT,'database is locked'); END;
`)

test('a release failure rolls back recovery, then exact expired metadata ownership permits retry', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const hidden = await f.hide('A'),
    before = f.native()
  const review = await f.recoveryReview(hidden.operation.id, 'A')
  blockRelease(f)
  const result = await f.confirm('recovery', review.body)
  assert.equal(
    result.status,
    503,
    'release is part of the same commit, so no available state can be stranded',
  )
  assert.equal((await f.status('A')).state, 'hidden')
  assert.equal(f.native(), before)
  const own = f.store.one(
    'SELECT k.* FROM recording_lifecycle_metadata_claims k JOIN media_claims c ON c.id=k.claim_id ORDER BY k.at DESC LIMIT 1',
  )!
  assert.ok(own)
  assert.equal(
    f.store.one('SELECT owner FROM media_claims WHERE id=?', own.claim_id)!.owner,
    own.owner,
  )
  f.store.db.exec('DROP TRIGGER fixture_busy_release')
  assert.ok(
    (await f.status('A')).recoverReasons.includes('in-use'),
    'an unexpired claim is never retired',
  )
  f.store.run('UPDATE media_claims SET lease_until=1 WHERE id=?', own.claim_id)
  assert.equal((await f.status('A')).canRecover, true)
  assert.equal(f.store.one('SELECT 1 FROM media_claims WHERE id=?', own.claim_id), undefined)
  const retried = await f.confirm('recovery', review.body)
  assert.equal(retried.status, 200, retried.body.error)
  assert.equal(retried.body.operation.items[0].current, 'available')
  const viewer = await f.call(`recordings/${f.ids.A}/viewer`, 'POST', {})
  assert.equal(viewer.status, 201)
  assert.equal(
    (await f.call(`recordings/${f.ids.A}/viewer/${viewer.body.id}`, 'DELETE', {})).status,
    200,
  )
  assert.equal((await f.confirm('recovery', review.body)).body.replayed, true)
  assert.equal(f.native(), before)
})

test('metadata reconciliation never retires a foreign, changed-owner or changed-scope claim', async (t) => {
  for (const changed of ['owner', 'scope', 'foreign'])
    await t.test(changed, async (t) => {
      const f = await lifecycleFixture(t)
      await f.enable()
      if (changed === 'foreign') {
        const foreign = acquireMediaClaim(f.store, 'lifecycle', [recordingMediaScope(f.ids.K)])
        f.store.run("UPDATE media_claims SET lease_until=1 WHERE kind='lifecycle'")
        assert.ok((await f.status('K')).hideReasons.includes('in-use'))
        assert.equal(
          f.store.one("SELECT COUNT(*) n FROM media_claims WHERE kind='lifecycle'")!.n,
          1,
        )
        foreign.release()
        return
      }
      const hidden = await f.hide('A'),
        review = await f.recoveryReview(hidden.operation.id, 'A')
      blockRelease(f)
      assert.equal((await f.confirm('recovery', review.body)).status, 503)
      f.store.db.exec('DROP TRIGGER fixture_busy_release')
      const own = f.store.one(
        'SELECT k.* FROM recording_lifecycle_metadata_claims k JOIN media_claims c ON c.id=k.claim_id ORDER BY k.at DESC LIMIT 1',
      )!
      f.store.run('UPDATE media_claims SET lease_until=1 WHERE id=?', own.claim_id)
      if (changed === 'owner')
        f.store.run('UPDATE media_claims SET owner=? WHERE id=?', id(), own.claim_id)
      else
        f.store.run(
          'UPDATE media_claim_resources SET target_id=? WHERE claim_id=?',
          f.ids.B,
          own.claim_id,
        )
      await f.status(changed === 'scope' ? 'B' : 'A')
      assert.ok(
        f.store.one('SELECT 1 FROM media_claims WHERE id=?', own.claim_id),
        'unproven ownership remains protective',
      )
      if (changed === 'owner')
        f.store.run('UPDATE media_claims SET owner=? WHERE id=?', own.owner, own.claim_id)
      else
        f.store.run(
          'UPDATE media_claim_resources SET target_id=? WHERE claim_id=?',
          f.ids.A,
          own.claim_id,
        )
      assert.equal((await f.status('A')).canRecover, true)
      assert.equal(f.store.one('SELECT 1 FROM media_claims WHERE id=?', own.claim_id), undefined)
    })
})

test('successful metadata decisions release ownership inside their actual SQLite write transaction', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const observed: boolean[] = []
  f.store.db.function('fixture_release_transaction', () => {
    observed.push(f.store.db.isTransaction)
    return f.store.db.isTransaction ? 1 : 0
  })
  f.store.db.exec(`CREATE TRIGGER fixture_atomic_release BEFORE DELETE ON media_claims
    WHEN OLD.kind='lifecycle' AND fixture_release_transaction()=0
    BEGIN SELECT RAISE(ABORT,'protection release must be atomic'); END`)
  const hidden = await f.hide('A')
  const review = await f.recoveryReview(hidden.operation.id, 'A')
  assert.equal((await f.confirm('recovery', review.body)).status, 200)
  assert.deepEqual(observed, [true, true])
  assert.equal(f.store.one("SELECT COUNT(*) n FROM media_claims WHERE kind='lifecycle'")!.n, 0)
})

test('management reads recheck current authority after settling an expired metadata reservation', async (t) => {
  for (const path of ['status', 'recordings'])
    for (const change of ['is_admin', 'disabled'] as const)
      await t.test(`${path}: ${change}`, async (t) => {
        const f = await lifecycleFixture(t)
        await f.enable()
        const review = await f.hideReview('A')
        blockRelease(f)
        assert.equal((await f.confirm('hide', review.body)).status, 503)
        f.store.db.exec('DROP TRIGGER fixture_busy_release')
        f.store.run("UPDATE media_claims SET lease_until=1 WHERE kind='lifecycle'")
        const peer = new DatabaseSync(join(f.root, 'lantern.db'))
        const transaction = f.store.transaction.bind(f.store)
        let committed = false
        // A second connection commits at the new settlement's transaction
        // boundary, after the request's initial authorization. The independent
        // process probe additionally verifies the real SQLite lock wait.
        f.store.transaction = (fn) => {
          if (!committed) {
            peer
              .prepare(`UPDATE accounts SET ${change}=? WHERE id=?`)
              .run(change === 'disabled' ? 1 : 0, f.owner.accountId)
            committed = true
          }
          return transaction(fn)
        }
        try {
          const response = await f.life(path === 'status' ? path : `recordings/${f.ids.K}`)
          assert.equal(committed, true)
          assert.equal(response.status, 403)
          assert.equal(response.body.title, undefined)
          assert.equal(response.body.policy, undefined)
        } finally {
          f.store.transaction = transaction
          peer.close()
        }
      })
})
