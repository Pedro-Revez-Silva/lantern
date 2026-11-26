import { test } from 'node:test'
import assert from 'node:assert/strict'
import { refreshJob } from '../src/server/acquisition.ts'
import { requestTitle } from '../src/server/domain.ts'
import { confirmFileBinding, previewFileBinding } from '../src/server/file-bindings.ts'
import { mediaVersions } from '../src/server/media-versions.ts'
import {
  attempt,
  qualityIntent,
  reviewAndConfirm,
  sha256,
  upgradeFixture,
  work,
} from './helpers/acquisition-upgrades.ts'

const OLD = { size: '1280x720', color: 'red', frequency: 440 }
const HD = { size: '1920x1080', color: 'blue', frequency: 880 }

test('a definitive byte refusal retires tracking, preserves the payload and allows a different reviewed release', async (t) => {
  const f = await upgradeFixture(t)
  const old = await f.film('film', 'Recovery Fixture', 2026, OLD)
  const original = await sha256(old.path)
  f.offer('Recovery Fixture 2026 English 1080p')
  await reviewAndConfirm(f, 'film')
  f.enableAutomation()
  await work(f.store, 3)
  const refusedPayload = await f.finish(f.state.torrents[0], OLD)
  const payloadHash = await sha256(refusedPayload)
  await work(f.store, 3)
  const refused = attempt(f.store)!
  assert.equal(refused.state, 'refused')
  assert.equal(
    f.store.one('SELECT state FROM download_jobs WHERE id=?', refused.job_id)!.state,
    'failed',
  )
  // Explicit refresh and earlier-build nonterminal rows cannot revive tracking.
  f.store.run("UPDATE download_jobs SET state='validating' WHERE id=?", refused.job_id)
  await refreshJob(f.store, f.owner(), refused.job_id)
  assert.equal(
    f.store.one('SELECT state FROM download_jobs WHERE id=?', refused.job_id)!.state,
    'failed',
  )
  requestTitle(f.store, f.owner(), 'film')
  const search = await f.call('acquisition/film/search', 'POST', {})
  const same = search.json.results.find(
    (r: { name: string }) => r.name === 'Recovery Fixture 2026 English 1080p',
  )
  assert.ok(same)
  const retrySame = await f.call('acquisition/film/dispatch', 'POST', {
    candidateId: same.id,
    evidence: '',
  })
  assert.equal(retrySame.status, 409)
  assert.match(retrySame.json.error, /refused upgrade/)
  assert.equal(f.state.adds.length, 1, 'the retained refused payload is never resubmitted')

  f.offer('Recovery Fixture 2026 English 1080p BluRay')
  await reviewAndConfirm(f, 'film', qualityIntent())
  await work(f.store, 5)
  assert.equal(f.state.adds.length, 2)
  assert.notEqual(f.state.adds[0].savepath, f.state.adds[1].savepath)
  await f.finish(f.state.torrents.at(-1)!, HD)
  await work(f.store, 3)
  assert.equal(attempt(f.store)!.state, 'promoted')
  assert.equal(
    f.store.one('SELECT state FROM acquisition_upgrade_attempts WHERE id=?', refused.id)!.state,
    'refused',
  )
  assert.equal(await sha256(old.path), original)
  assert.equal(await sha256(refusedPayload), payloadHash)
  assert.equal(f.state.torrents.length, 2, 'no downloader removal or seeding change')
})

test('an ignored destination refusal does not block an ordinary different film release', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Destination Fixture', 2026, OLD)
  f.offer('Destination Fixture 2026 English 1080p')
  await reviewAndConfirm(f, 'film')
  f.state.ignoreSavePath = true
  f.enableAutomation()
  await work(f.store, 3)
  const refused = attempt(f.store)!
  assert.equal(refused.state, 'refused')
  assert.equal(
    f.store.one('SELECT state FROM download_jobs WHERE id=?', refused.job_id)!.state,
    'failed',
  )
  f.state.ignoreSavePath = false
  requestTitle(f.store, f.owner(), 'film')
  f.offer('Destination Fixture 2026 English 1080p BluRay')
  const search = await f.call('acquisition/film/search', 'POST', {})
  const candidate = search.json.results.find((r: { name: string }) => r.name.endsWith('BluRay'))
  assert.ok(candidate)
  const dispatched = await f.call('acquisition/film/dispatch', 'POST', {
    candidateId: candidate.id,
    evidence: '',
  })
  assert.equal(dispatched.status, 200, dispatched.text)
  assert.equal(f.state.adds.length, 2)
  assert.equal(f.state.torrents.length, 2)
})

test('unknown submission remains active and is never retired or replaced by another upgrade', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Unknown Fixture', 2026, OLD)
  f.offer('Unknown Fixture 2026 English 1080p')
  await reviewAndConfirm(f, 'film')
  f.state.dropBeforeRegister = true
  f.enableAutomation()
  await work(f.store, 3)
  const before = attempt(f.store)!
  assert.equal(before.state, 'tracking')
  assert.equal(
    f.store.one('SELECT state FROM download_jobs WHERE id=?', before.job_id)!.state,
    'unknown',
  )
  f.offer('Unknown Fixture 2026 English 1080p BluRay')
  await reviewAndConfirm(f, 'film')
  await work(f.store, 4)
  assert.equal(f.state.adds.length, 1)
  assert.equal(
    f.store.one('SELECT state FROM download_jobs WHERE id=?', before.job_id)!.state,
    'unknown',
  )
})

test('binding reviews use promoted defaults on both sides, and completion describes the historical promotion', async (t) => {
  const f = await upgradeFixture(t)
  // Old catalogue ordering is deliberately lower than either promoted file.
  await f.film('source', 'Source Fixture', 2026, OLD)
  await f.film('target', 'Target Fixture', 2026, OLD)
  f.enableAutomation()
  for (const [id, name] of [
    ['source', 'Source Fixture'],
    ['target', 'Target Fixture'],
  ]) {
    f.offer(`${name} 2026 English 1080p`)
    await reviewAndConfirm(f, id)
    await work(f.store, 3)
    await f.finish(f.state.torrents.at(-1)!, HD)
    await work(f.store, 3)
  }
  const promoted = f.store.one(
    "SELECT to_file_id FROM media_default_promotions WHERE title_id='source'",
  )!.to_file_id
  const targetDefault = mediaVersions(f.store, f.owner(), 'target', null).defaultFileId
  const preview = (fileId: string) =>
    previewFileBinding(f.store, f.owner(), {
      fileId,
      expectedRevision: 0,
      targetTitleId: 'target',
      targetEpisodeId: null,
    })
  const old = preview('source-old')
  assert.equal(old.effects.source.defaultChanges, false)
  assert.equal(
    old.effects.target.becomesDefault,
    false,
    'an earlier row does not replace a promoted target default',
  )
  const upgraded = preview(promoted)
  assert.equal(upgraded.effects.source.defaultChanges, true)
  assert.equal(upgraded.effects.target.becomesDefault, false)
  confirmFileBinding(f.store, f.owner, upgraded.id, { digest: upgraded.digest, acknowledge: true })
  assert.equal(mediaVersions(f.store, f.owner(), 'source', null).defaultFileId, 'source-old')
  assert.equal(mediaVersions(f.store, f.owner(), 'target', null).defaultFileId, targetDefault)
  // Earlier completed policies are still completed: a correction never re-enables them.
  const policy = (await f.call('manage/acquisition-upgrades/titles/source')).json.items[0].policy
  assert.equal(policy.state, 'satisfied')
  assert.doesNotMatch(policy.message, /is the default/)
  assert.match(policy.message, /became the default|promoted/)
})
