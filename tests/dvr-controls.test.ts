import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tvFixture, guideXml, listing } from './helpers/tv.ts'
import { tvGuide, refreshTv, classifyChannel } from '../src/server/tv.ts'
import {
  scheduleRecording,
  recordings,
  recordingDetails,
  editRecordingMetadata,
  DvrWorker,
} from '../src/server/dvr.ts'
import { Store, id } from '../src/server/store.ts'
import { active, profiles, selectProfile } from '../src/server/domain.ts'
import { editProfile, editAccount } from '../src/server/identity.ts'

async function fixture(t: TestContext, persistent = false) {
  const f = await tvFixture(t, persistent)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.state.playlistId = 'guide-family'
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, channel.id, 6)
  return { ...f, channel }
}
test('recording permission is independent of requests and cannot exceed the household ceiling', async (t) => {
  const f = await fixture(t),
    { store, owner, channel } = f
  store.run('UPDATE profiles SET can_request=0 WHERE id=?', owner.id)
  assert.equal(active(store, f.device).canRequest, false)
  assert.equal(active(store, f.device).canRecord, true)
  const allowed = await scheduleRecording(store, owner, channel.id, { durationSeconds: 60 })
  store.run('UPDATE accounts SET can_record=0 WHERE id=?', owner.accountId)
  assert.equal(active(store, f.device).canRecord, false)
  await assert.rejects(
    scheduleRecording(store, owner, channel.id, { durationSeconds: 60 }),
    /Recording is disabled/,
  )
  const worker = new DvrWorker(store)
  await worker.tick()
  await worker.settled()
  assert.equal(recordingDetails(store, owner, allowed.id).state, 'blocked')
  store.run('UPDATE accounts SET can_record=1 WHERE id=?', owner.accountId)
  store.run('UPDATE profiles SET can_request=1,can_record=0 WHERE id=?', owner.id)
  assert.equal(active(store, f.device).canRequest, true)
  assert.equal(active(store, f.device).canRecord, false)
  await assert.rejects(
    scheduleRecording(store, owner, channel.id, { durationSeconds: 60 }),
    /Recording is disabled/,
  )
})

for (const authority of ['profile', 'household'])
  test(`record capture rechecks ${authority} recording permission after an upstream network wait`, async (t) => {
    const f = await fixture(t)
    const recording = await scheduleRecording(f.store, f.owner, f.channel.id, {
      durationSeconds: 60,
    })
    let interrupted = false
    f.state.beforeManifest = async () => {
      interrupted = true
      if (authority === 'profile')
        f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.owner.id)
      else f.store.run('UPDATE accounts SET can_record=0 WHERE id=?', f.owner.accountId)
    }
    const worker = new DvrWorker(f.store)
    await worker.tick()
    await worker.settled()
    assert.equal(interrupted, true)
    assert.equal(recordingDetails(f.store, f.owner, recording.id).state, 'blocked')
    assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_fragments')!.n, 0)
  })
test('profile and household recording controls invalidate access, retain history and enforce the ceiling after password proof', async (t) => {
  const f = await fixture(t),
    { store, owner, child } = f
  const input = {
    accountId: owner.accountId,
    profileId: child.id,
    password: 'public-guide-fixture',
    name: child.name,
    avatar: child.avatar,
    ageLimit: 12,
    canRequest: true,
    canRecord: false,
    disabled: false,
  }
  await editProfile(store, f.device, input)
  assert.equal(profiles(store, f.device).find((p) => p.id === child.id)!.canRecord, false)
  assert.equal(profiles(store, f.device).find((p) => p.id === child.id)!.canRequest, true)
  await editAccount(store, f.device, owner, 'public-guide-fixture', owner.accountId, {
    name: owner.accountName,
    ageLimit: null,
    canRequest: true,
    canRecord: false,
    isAdmin: true,
    disabled: false,
    requestLimit: 20,
    requiresApproval: false,
  })
  await selectProfile(store, f.device, owner.id)
  assert.equal(active(store, f.device).canRecord, false)
  await assert.rejects(
    editProfile(store, f.device, { ...input, canRecord: true }),
    /Recording is disabled/,
  )
  assert.ok(store.one('SELECT id FROM identity_events WHERE kind=?', 'account-updated'))
})
test('guide padding persists the actual bounded capture window without changing programme identity', async (t) => {
  const f = await fixture(t)
  const start = Math.ceil(Date.now() / 1000) * 1000 + 600000,
    end = start + 3600000
  f.state.guide = guideXml(listing(start, end, 'Future family'))
  await refreshTv(f.store, true)
  const programme = f.store.one('SELECT id FROM tv_programmes WHERE channel_id=?', f.channel.id)!
  const recording = await scheduleRecording(f.store, f.owner, f.channel.id, {
    programmeId: programme.id,
    paddingBeforeSeconds: 120,
    paddingAfterSeconds: 300,
  })
  assert.equal(recording.startsAt, start - 120000)
  assert.equal(recording.endsAt, end + 300000)
  assert.equal(recording.paddingBeforeSeconds, 120)
  assert.equal(recording.paddingAfterSeconds, 300)
  assert.equal(
    f.store.one('SELECT programme_id FROM dvr_recordings WHERE id=?', recording.id)!.programme_id,
    programme.id,
  )
  assert.equal(
    f.store.one('SELECT starts_at FROM tv_programmes WHERE id=?', programme.id)!.starts_at,
    new Date(start).toISOString(),
  )
  await assert.rejects(
    scheduleRecording(f.store, f.owner, f.channel.id, {
      programmeId: programme.id,
      paddingBeforeSeconds: -1,
    }),
    /Padding/,
  )
  await assert.rejects(
    scheduleRecording(f.store, f.owner, f.channel.id, {
      durationSeconds: 60,
      paddingAfterSeconds: 60,
    }),
    /guide programmes/,
  )
  f.store.run(
    'UPDATE tv_programmes SET starts_at=?,ends_at=? WHERE id=?',
    new Date(Date.now() - 600000).toISOString(),
    new Date(Date.now() - 1000).toISOString(),
    programme.id,
  )
  await assert.rejects(
    scheduleRecording(f.store, f.owner, f.channel.id, {
      programmeId: programme.id,
      paddingAfterSeconds: 300,
    }),
    /has not ended/,
  )
})
test('recording keyset pages retain equal-time rows, do not repeat after new inserts, and bind cursors to the profile and filters', async (t) => {
  const f = await fixture(t),
    { store, owner, channel } = f
  const insert = (name: string, at: number, age = 6) => {
    const key = id()
    store.run(
      "INSERT INTO dvr_recordings (id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'fixture','complete',0,0)",
      key,
      owner.id,
      channel.id,
      name,
      at,
      at + 1000,
      age,
    )
    return key
  }
  const expected = new Set(
    Array.from({ length: 107 }, (_, i) => insert('Recording ' + i, 1000 + Math.floor(i / 10))),
  )
  const first = recordings(store, owner, { limit: '30' })
  assert.equal(first.items.length, 30)
  assert.ok(first.nextCursor)
  const newer = insert('New recording', 999999)
  const seen = new Set(first.items.map((r) => r.id))
  let cursor: string | null = first.nextCursor
  while (cursor) {
    const page = recordings(store, owner, { limit: '30', cursor })
    for (const row of page.items) {
      assert.equal(seen.has(row.id), false)
      seen.add(row.id)
    }
    cursor = page.nextCursor
  }
  assert.deepEqual(seen, expected)
  assert.equal(seen.has(newer), false)
  assert.throws(
    () => recordings(store, owner, { limit: '30', cursor: first.nextCursor!, q: 'changed' }),
    /page expired/,
  )
  assert.throws(
    () => recordings(store, f.child, { limit: '30', cursor: first.nextCursor! }),
    /page expired/,
  )
  assert.throws(() => recordings(store, owner, { cursor: 'invalid', limit: '30' }), /page expired/)
  assert.throws(() => recordings(store, owner, { limit: '0' }), /page size/)
})
test('existing databases inherit the previous recording permission once and preserve an independent choice across restart', async (t) => {
  const f = await fixture(t, true)
  f.store.run('UPDATE profiles SET can_request=0 WHERE id=?', f.owner.id)
  f.store.db.exec(
    'ALTER TABLE profiles DROP COLUMN can_record; ALTER TABLE accounts DROP COLUMN can_record',
  )
  f.store.close()
  const reopened = new Store(f.path, { recordingsRoot: join(f.root, 'archive') })
  try {
    assert.equal(
      reopened.one('SELECT can_record FROM profiles WHERE id=?', f.owner.id)!.can_record,
      0,
    )
    reopened.run('UPDATE profiles SET can_request=1 WHERE id=?', f.owner.id)
  } finally {
    reopened.close()
  }
  const again = new Store(f.path)
  try {
    assert.equal(again.one('SELECT can_record FROM profiles WHERE id=?', f.owner.id)!.can_record, 0)
  } finally {
    again.close()
  }
})
test('recording metadata edits preserve capture identity, age classification, media and personal history and require management access', async (t) => {
  const f = await fixture(t),
    { store, owner, child, channel } = f
  const recording = await scheduleRecording(store, owner, channel.id, { durationSeconds: 60 })
  const before = store.one('SELECT * FROM dvr_recordings WHERE id=?', recording.id)!
  store.run(
    'INSERT INTO dvr_progress VALUES (?,?,?,?,?,?)',
    recording.id,
    child.id,
    5,
    10,
    0,
    Date.now(),
  )
  const updated = editRecordingMetadata(store, owner, recording.id, {
    title: 'Family programme',
    description: 'A useful label.',
  })
  assert.equal(updated.title, 'Family programme')
  assert.notEqual(updated.metadataRevision, recording.metadataRevision)
  assert.throws(
    () =>
      editRecordingMetadata(store, owner, recording.id, {
        title: 'Stale edit',
        description: '',
        revision: recording.metadataRevision,
      }),
    /Recording details changed/,
  )
  assert.equal(recordingDetails(store, owner, recording.id).title, 'Family programme')
  const after = store.one('SELECT * FROM dvr_recordings WHERE id=?', recording.id)!
  for (const key of [
    'profile_id',
    'programme_id',
    'channel_id',
    'starts_at',
    'ends_at',
    'source_key',
    'age_rating',
    'master',
  ])
    assert.equal(after[key], before[key])
  assert.equal(
    store.one('SELECT position FROM dvr_progress WHERE recording_id=?', recording.id)!.position,
    5,
  )
  assert.ok(updated.events.some((event) => event.kind === 'metadata-updated'))
  const run = store.run
  store.run = (sql, ...values) => {
    if (sql.startsWith('INSERT INTO dvr_events')) throw new Error('Audit fixture failed')
    return run.call(store, sql, ...values)
  }
  try {
    assert.throws(
      () =>
        editRecordingMetadata(store, owner, recording.id, {
          title: 'Must roll back',
          description: '',
        }),
      /Audit fixture/,
    )
    assert.equal(
      store.one('SELECT title FROM dvr_recordings WHERE id=?', recording.id)!.title,
      'Family programme',
    )
  } finally {
    store.run = run
  }
  assert.throws(
    () => editRecordingMetadata(store, child, recording.id, { title: 'No', description: '' }),
    /owner or a manager/,
  )
  assert.throws(
    () => editRecordingMetadata(store, owner, recording.id, { title: '', description: '' }),
    /Use a title/,
  )
  store.run('UPDATE dvr_recordings SET age_rating=18 WHERE id=?', recording.id)
  assert.throws(
    () =>
      editRecordingMetadata(store, { ...owner, ageLimit: 12 }, recording.id, {
        title: 'Restricted',
        description: '',
      }),
    /content limits/,
  )
})
