import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lifecycleFixture } from './helpers/recording-lifecycle.ts'

test('production lifecycle receipts name their exact policy, hide and recovery review on apply and replay', async (t) => {
  const f = await lifecycleFixture(t)
  const policy = await f.life('policy-previews', 'POST', { action: 'enable', expectedRevision: 0 })
  assert.equal(policy.status, 201)
  const native = f.native(),
    bytes = await f.archive()
  const check = (body: any, review: any) => {
    assert.equal(body.reviewId, review.id)
    assert.equal(body.digest, review.digest)
  }
  for (let n = 0; n < 2; n++) {
    const applied = await f.life(`policy-previews/${policy.body.id}/confirm`, 'POST', {
      digest: policy.body.digest,
      acknowledge: true,
    })
    assert.equal(applied.status, 200)
    check(applied.body, policy.body)
    assert.equal(applied.body.replayed, n === 1)
  }
  const hide = await f.hideReview('B')
  assert.equal(hide.status, 201)
  const hidden = await f.confirm('hide', hide.body)
  assert.equal(hidden.status, 200)
  check(hidden.body, hide.body)
  const hideReplay = await f.confirm('hide', hide.body)
  assert.equal(hideReplay.status, 200)
  check(hideReplay.body, hide.body)
  assert.equal(hideReplay.body.replayed, true)
  const recover = await f.recoveryReview(hidden.body.operation.id, 'B')
  assert.equal(recover.status, 201)
  for (let n = 0; n < 2; n++) {
    const applied = await f.confirm('recovery', recover.body)
    assert.equal(applied.status, 200)
    check(applied.body, recover.body)
    assert.equal(applied.body.replayed, n === 1)
  }
  assert.equal((await f.status('B')).state, 'available')
  assert.deepEqual(f.native(), native)
  assert.deepEqual(await f.archive(), bytes)
})
