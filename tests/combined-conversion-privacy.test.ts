import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BASE,
  conversionFixture,
  convert,
  fourRanges,
  confirmBody,
} from './helpers/combined-conversion.ts'
import { databaseState, stateChanges } from './helpers/segment-storage.ts'

test('converted source summaries and repeated receipts withhold former bindings outside current age access', async (t) => {
  const f = await conversionFixture(t)
  f.store.run(
    "INSERT INTO titles(id,name,kind,year,age_rating) VALUES('former-hidden','Private Former Series','series',2020,18)",
  )
  f.store.run(
    "INSERT INTO episodes VALUES('former-hidden-episode','former-hidden',2,7,'Private Former Episode')",
  )
  const correction = await f.json<{ id: string; digest: string }>(
    'POST',
    'manage/file-bindings/previews',
    {
      fileId: f.fileId,
      expectedRevision: 0,
      targetTitleId: 'former-hidden',
      targetEpisodeId: 'former-hidden-episode',
      note: 'Synthetic reviewed correction',
    },
    201,
  )
  await f.json(
    'POST',
    `manage/file-bindings/previews/${correction.id}/confirm`,
    confirmBody(correction),
  )
  const { preview, receipt } = await convert(f, { ranges: fourRanges() })
  assert.equal(receipt.before?.titleName, 'Private Former Series')
  assert.equal(receipt.before?.episodeName, 'Private Former Episode')
  const audit = f.store.one(
    'SELECT before FROM combined_episode_conversions WHERE id=?',
    receipt.conversionId,
  )!.before
  f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.ownerId)
  assert.equal((await f.request('GET', 'titles/former-hidden')).status, 404)
  const baseline = databaseState(f.store.db)
  const listed = await f.request('GET', 'manage/combined-episodes/titles/show')
  const replayed = await f.request('POST', `${BASE}/${preview.id}/confirm`, confirmBody(preview))
  assert.equal(listed.status, 200)
  assert.equal(replayed.status, 200)
  for (const response of [listed, replayed]) {
    const text = JSON.stringify(response.data)
    for (const hidden of ['Private Former Series', 'Private Former Episode', 'former-hidden'])
      assert.equal(text.includes(hidden), false, 'a hidden former binding is not returned')
  }
  assert.equal((replayed.data as { before: unknown }).before, null)
  assert.deepEqual(stateChanges(baseline, databaseState(f.store.db)).tables, [])
  assert.equal(
    f.store.one('SELECT before FROM combined_episode_conversions WHERE id=?', receipt.conversionId)!
      .before,
    audit,
  )
  // The immutable original facts remain available to an authorised profile.
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.ownerId)
  const visible = await f.request('POST', `${BASE}/${preview.id}/confirm`, confirmBody(preview))
  assert.equal(visible.status, 200)
  assert.equal(
    (visible.data as { before: { titleName: string } }).before.titleName,
    'Private Former Series',
  )
  f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.ownerId)
  f.store.run("UPDATE titles SET age_rating=18 WHERE id='show'")
  assert.equal((await f.request('GET', 'manage/combined-episodes/titles/show')).status, 404)
  assert.equal(
    (await f.request('POST', `${BASE}/${preview.id}/confirm`, confirmBody(preview))).status,
    404,
  )
})
