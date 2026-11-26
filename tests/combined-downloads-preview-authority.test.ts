import assert from 'node:assert/strict'
import { test } from 'node:test'
import { previewFixture } from './helpers/combined-download-previews.ts'

test('candidate write rechecks authority after its final SQLite lock wait', async (t) => {
  const f = await previewFixture(t)
  const result = await f.duringWrite(f.inspect, [
    `UPDATE profiles SET is_manager=0 WHERE id='${f.ownerId}'`,
  ])
  assert.equal(result.status, 403, result.text)
  assert.equal(f.candidateCount(), 0)
  await f.unchanged()
})

test('candidate write rechecks the bound source after its final SQLite lock wait', async (t) => {
  const f = await previewFixture(t)
  const result = await f.duringWrite(f.inspect, [
    `UPDATE acquisition_downloader_bindings SET endpoint='0123456789abcdef0123456789abcdef' WHERE job_id='${f.job.id}'`,
  ])
  assert.equal(result.status, 409, result.text)
  assert.equal(f.candidateCount(), 0)
  await f.unchanged()
})

test('review write rechecks authority after its final SQLite lock wait', async (t) => {
  const f = await previewFixture(t)
  const candidate = await f.inspect()
  assert.equal(candidate.status, 200, candidate.text)
  const result = await f.duringWrite(
    () => f.propose(candidate.json.candidateId),
    [`UPDATE profiles SET is_manager=0 WHERE id='${f.ownerId}'`],
  )
  assert.equal(result.status, 403, result.text)
  assert.equal(f.previewCount(), 0)
  await f.unchanged()
})

test('a candidate expiring during the review write wait cannot produce a fresh review', async (t) => {
  const f = await previewFixture(t)
  const candidate = await f.inspect()
  assert.equal(candidate.status, 200, candidate.text)
  const result = await f.duringWrite(
    () => f.propose(candidate.json.candidateId),
    ['SELECT 1'],
    () => {
      f.store.run(
        'UPDATE combined_download_staging SET expires_at=? WHERE id=?',
        Date.now() + 500,
        candidate.json.candidateId,
      )
    },
  )
  assert.equal(result.status, 404, result.text)
  assert.equal(f.previewCount(), 0)
  await f.unchanged()
})

test('review write rechecks all-profile history after its final SQLite lock wait', async (t) => {
  const f = await previewFixture(t)
  const candidate = await f.inspect()
  assert.equal(candidate.status, 200, candidate.text)
  const result = await f.duringWrite(
    () => f.propose(candidate.json.candidateId),
    [
      `INSERT INTO progress(profile_id,title_id,item_id,position,duration,completed) VALUES('${f.ownerId}','preview','preview-e1',1,2,0)`,
    ],
  )
  assert.equal(result.status, 409, result.text)
  assert.equal(f.previewCount(), 0)
  assert.equal(f.store.one("SELECT position FROM progress WHERE item_id='preview-e1'")!.position, 1)
  await f.unchanged()
})

test('unchanged candidate and review writes still succeed after the same lock waits', async (t) => {
  const f = await previewFixture(t)
  const candidate = await f.duringWrite(f.inspect, ['SELECT 1'])
  assert.equal(candidate.status, 200, candidate.text)
  assert.equal(f.candidateCount(), 1)
  const review = await f.duringWrite(() => f.propose(candidate.json.candidateId), ['SELECT 1'])
  assert.equal(review.status, 201, review.text)
  assert.equal(f.previewCount(), 1)
  assert.equal(review.json.ranges.length, 2)
  await f.unchanged()
})

test('an episode changed during the review write wait never yields contradictory review facts', async (t) => {
  const f = await previewFixture(t)
  const candidate = await f.inspect()
  assert.equal(candidate.status, 200, candidate.text)
  const result = await f.duringWrite(
    () => f.propose(candidate.json.candidateId),
    ["UPDATE episodes SET name='Changed during preview wait' WHERE id='preview-e1'"],
  )
  assert.equal(result.status, 409, result.text)
  assert.equal(f.previewCount(), 0)
  await f.unchanged()
})
