import { test } from 'node:test'
import assert from 'node:assert/strict'
import { link, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { id, Store, HttpError } from '../src/server/store.ts'
import { selectProfile } from '../src/server/domain.ts'
import { scanLibrary } from '../src/server/library.ts'
import { bindingFixture, snapshot, sha256 } from './helpers/file-bindings.ts'
import { conversionFixture, convert } from './helpers/combined-conversion.ts'
import { identityFixture } from './helpers/dvr-episode-identity.ts'
import { scheduleRecording } from '../src/server/dvr.ts'
import { ensureDvrEditSchema } from '../src/server/dvr-edits.ts'
import {
  catalogueIdentity,
  ensureCatalogueIdentitySchema,
} from '../src/server/catalogue-identities.ts'
import {
  clearRestoredKeepReviews,
  confirmKeepRelease,
  ensureMediaKeepSchema,
  filePermanentlyKept,
  fileProtection,
  keepMedia,
  mediaKeepStatus,
  previewKeepRelease,
  recordingPermanentlyKept,
} from '../src/server/media-keep.ts'
import { MEDIA_KEEP_LIMITS, type MediaKeepScope } from '../src/lib/media-keep.ts'

const code = (status: number) => (e: unknown) => e instanceof HttpError && e.status === status
const request = (scope: MediaKeepScope, expectedRevision = 0) => ({
  scope,
  expectedRevision,
  requestId: id(),
  note: 'Synthetic operator decision',
})
const release = (preview: { digest: string }) => ({ digest: preview.digest, acknowledge: true })

test('keep guards and status are read-only before enablement and never interpret unknown history as inactivity', async (t) => {
  const f = await bindingFixture(t)
  const before = snapshot(f.store),
    schema = f.store.all('SELECT name,sql FROM sqlite_master ORDER BY name')
  const bytes = await sha256(f.paths.alpha)
  assert.equal(filePermanentlyKept(f.store, f.files.alpha.id), false)
  assert.equal(recordingPermanentlyKept(f.store, 'missing'), false)
  const state = mediaKeepStatus(f.store, f.owner, { kind: 'file', id: f.files.alpha.id })
  assert.equal(state.kept, false)
  assert.equal(state.effectiveKept, false)
  assert.equal(state.revision, 0)
  assert.deepEqual(f.store.all('SELECT name,sql FROM sqlite_master ORDER BY name'), schema)
  assert.deepEqual(snapshot(f.store), before)
  assert.equal(await sha256(f.paths.alpha), bytes)
})

test('positive protection and reviewed release replay exactly once and report newer protection truthfully', async (t) => {
  const f = await bindingFixture(t)
  const before = snapshot(f.store),
    bytes = await sha256(f.paths.alpha)
  const scope: MediaKeepScope = { kind: 'file', id: f.files.alpha.id },
    body = request(scope)
  const kept = keepMedia(f.store, f.owner, body)
  assert.equal(kept.status.kept, true)
  assert.equal(kept.status.revision, 1)
  assert.equal(filePermanentlyKept(f.store, scope.id), true)
  assert.equal(keepMedia(f.store, f.owner, { ...body }).replayed, true)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_keep_changes')!.n, 1)
  assert.throws(
    () => keepMedia(f.store, f.owner, { ...body, scope: { kind: 'file', id: f.files.beta.id } }),
    code(409),
  )
  const review = previewKeepRelease(f.store, f.owner, { scope, expectedRevision: 1 })
  assert.match(review.explanation, /separately reviewed cleanup/)
  assert.equal(filePermanentlyKept(f.store, scope.id), true, 'a review does not remove protection')
  assert.throws(
    () =>
      confirmKeepRelease(f.store, f.owner, review.id, { ...release(review), acknowledge: false }),
    code(400),
  )
  const removed = confirmKeepRelease(f.store, f.owner, review.id, release(review))
  assert.equal(removed.status.kept, false)
  assert.equal(removed.status.revision, 2)
  assert.equal(confirmKeepRelease(f.store, f.owner, review.id, release(review)).replayed, true)
  keepMedia(f.store, f.owner, request(scope, 2))
  const oldReply = confirmKeepRelease(f.store, f.owner, review.id, release(review))
  assert.equal(oldReply.replayed, true)
  assert.equal(oldReply.superseded, true)
  assert.equal(oldReply.appliedRevision, 2)
  assert.equal(oldReply.status.kept, true, 'a repeated release never overwrites a later keep')
  assert.equal(oldReply.status.revision, 3)
  const firstReply = keepMedia(f.store, f.owner, body)
  assert.equal(firstReply.superseded, true)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_keep_changes')!.n, 3)
  for (const text of [JSON.stringify(kept), JSON.stringify(review), JSON.stringify(oldReply)]) {
    assert.equal(text.includes(f.root), false)
    assert.equal(text.includes('Alpha (2020).mp4'), false)
  }
  assert.throws(() => f.store.run('UPDATE media_keep_changes SET note=?', 'changed'), /immutable/)
  assert.throws(() => f.store.run('DELETE FROM media_keep_changes'), /immutable/)
  assert.deepEqual(snapshot(f.store), before)
  assert.equal(await sha256(f.paths.alpha), bytes)
})

test('file and native-item protections follow recorded moves and keep other independent protections intact', async (t) => {
  const f = await bindingFixture(t)
  const native: MediaKeepScope = { kind: 'title', id: f.files.alpha.title_id }
  keepMedia(f.store, f.owner, request(native))
  assert.equal(filePermanentlyKept(f.store, f.files.alpha.id), true)
  assert.equal(
    filePermanentlyKept(f.store, f.files.beta.id),
    false,
    'identical bytes in a different file are not inferred to be the same protected item',
  )
  const oldHash = await sha256(f.paths.alpha),
    moved = join(f.films, 'Moved Alpha (2020).mp4')
  await rename(f.paths.alpha, moved)
  await scanLibrary(f.store)
  const movedId = f.store.one('SELECT id FROM files WHERE path=? AND present=1', moved)!.id
  assert.notEqual(movedId, f.files.alpha.id)
  assert.equal(
    filePermanentlyKept(f.store, movedId),
    true,
    'native keep on a recorded physical alias remains protective',
  )
  const fileScope: MediaKeepScope = { kind: 'file', id: movedId }
  const status = mediaKeepStatus(f.store, f.owner, fileScope)
  assert.equal(status.kept, false)
  assert.equal(status.effectiveKept, true)
  assert.equal(status.protectedByAnotherScope, true)
  keepMedia(f.store, f.owner, request(fileScope))
  const review = previewKeepRelease(f.store, f.owner, { scope: native, expectedRevision: 1 })
  confirmKeepRelease(f.store, f.owner, review.id, release(review))
  assert.equal(
    filePermanentlyKept(f.store, movedId),
    true,
    'an independent file keep still applies',
  )
  assert.equal(await sha256(moved), oldHash)

  const episodeScope: MediaKeepScope = { kind: 'episode', id: f.files.gamma1.episode_id! }
  keepMedia(f.store, f.owner, request(episodeScope))
  assert.equal(filePermanentlyKept(f.store, f.files.gamma1.id), true)
  assert.equal(filePermanentlyKept(f.store, f.files.gamma2.id), false)
  keepMedia(f.store, f.owner, request({ kind: 'title', id: f.files.gamma1.title_id }))
  const episodeReview = previewKeepRelease(f.store, f.owner, {
    scope: episodeScope,
    expectedRevision: 1,
  })
  const receipt = confirmKeepRelease(f.store, f.owner, episodeReview.id, release(episodeReview))
  assert.equal(receipt.status.kept, false)
  assert.equal(receipt.status.effectiveKept, true)
  assert.equal(filePermanentlyKept(f.store, f.files.gamma1.id), true)
  assert.equal(filePermanentlyKept(f.store, f.files.gamma2.id), true)
})

test('keeping one reviewed episode range protects its entire combined source', async (t) => {
  const f = await conversionFixture(t)
  await convert(f)
  const source = await sha256(f.source.path)
  keepMedia(f.store, f.owner, request({ kind: 'episode', id: 'show-e4' }))
  assert.equal(filePermanentlyKept(f.store, f.fileId), true)
  const state = mediaKeepStatus(f.store, f.owner, { kind: 'file', id: f.fileId })
  assert.equal(state.target.combined, true)
  assert.equal(state.kept, false)
  assert.equal(state.effectiveKept, true)
  assert.equal(await sha256(f.source.path), source)
})

test('cleanup protection refuses missing, offline and unattested identity evidence without changing it', async (t) => {
  const f = await bindingFixture(t, { persistent: true })
  keepMedia(f.store, f.owner, request({ kind: 'file', id: f.files.alpha.id }))
  const alias = join(f.root, 'fresh-alias.mp4'),
    away = join(f.root, 'offline-alpha.mp4')
  await link(f.paths.alpha, alias)
  const identity = catalogueIdentity(alias),
    independent = catalogueIdentity(f.paths.beta)
  // Model a pre-identity-table backup with a keep flag: no observations can be invented.
  f.store.db.exec('DROP TABLE catalogued_file_identities')
  const peer = new Store(f.database, f.storeOptions)
  t.after(() => peer.close())
  const schema = peer.all('SELECT name,sql FROM sqlite_master ORDER BY name')
  assert.equal(fileProtection(peer, 'uncatalogued-alias', identity), 'unknown')
  assert.equal(fileProtection(peer, f.files.beta.id), 'unknown')
  assert.deepEqual(peer.all('SELECT name,sql FROM sqlite_master ORDER BY name'), schema)
  await rename(f.paths.alpha, away)
  ensureCatalogueIdentitySchema(peer)
  assert.equal(
    fileProtection(peer, f.files.beta.id, independent),
    'unknown',
    'an offline kept source is not unprotected',
  )
  await rename(away, f.paths.alpha)
  assert.equal(
    fileProtection(peer, f.files.beta.id, independent),
    'unknown',
    'a returned source still needs an observation',
  )
  const prepared = new Store(f.database, f.storeOptions)
  t.after(() => prepared.close())
  ensureCatalogueIdentitySchema(prepared)
  const before = prepared.all('SELECT * FROM catalogued_file_identities ORDER BY file_id,path')
  assert.equal(fileProtection(prepared, 'uncatalogued-alias', identity), 'kept')
  assert.equal(
    fileProtection(prepared, f.files.beta.id, independent),
    'unprotected',
    'equal bytes do not make a separate inode an alias',
  )
  assert.deepEqual(
    prepared.all('SELECT * FROM catalogued_file_identities ORDER BY file_id,path'),
    before,
  )
  await rename(f.paths.alpha, away)
  assert.equal(
    fileProtection(prepared, f.files.beta.id, independent),
    'unknown',
    'historical identity is not proof of current availability',
  )
  await rename(away, f.paths.alpha)
})

test('native recording association is explicit; matching guide text alone never inherits a keep', async (t) => {
  const f = await identityFixture(t)
  await f.link('One episode', 'native-episode')
  const ruled = await f.rule({ channelIds: [f.alpha.id] })
  assert.equal(ruled.receipt!.status, 200)
  const recording = f.recordings()[0]
  const manual = await scheduleRecording(f.store, f.owner, f.alpha.id, {
    programmeId: f.programme(f.alpha.id, 'Native series').id,
  })
  keepMedia(f.store, () => f.owner, request({ kind: 'title', id: 'native-series' }))
  assert.equal(recordingPermanentlyKept(f.store, recording.id), true)
  assert.equal(recordingPermanentlyKept(f.store, manual.id), false)
  ensureDvrEditSchema(f.store)
  const trim = (source: string) => {
    const copy = id(),
      job = id(),
      now = Date.now()
    f.store.run(
      `INSERT INTO dvr_recordings(id,profile_id,channel_id,programme_id,title,starts_at,ends_at,age_rating,source_key,state,created_at,updated_at)
       SELECT ?,profile_id,channel_id,programme_id,title,starts_at,ends_at,age_rating,source_key,'complete',?,? FROM dvr_recordings WHERE id=?`,
      copy,
      now,
      now,
      source,
    )
    f.store.run(
      `INSERT INTO dvr_edit_jobs(id,source_id,requester_id,requested_start,requested_end,start_time,end_time,source_revision,confirmation,copy_title,state,copy_id,created_at,updated_at)
       VALUES (?,?,?,0,1,0,1,'fixture-revision',?,'Synthetic trim','complete',?,?,?)`,
      job,
      source,
      f.owner.id,
      id(),
      copy,
      now,
      now,
    )
    f.store.run(
      'INSERT INTO dvr_edit_links VALUES (?,?,?,0,1,25,?,?,?,?)',
      copy,
      source,
      job,
      'fixture-revision',
      id(),
      '{}',
      now,
    )
    return copy
  }
  const first = trim(recording.id),
    second = trim(first),
    independent = trim(manual.id)
  assert.equal(
    recordingPermanentlyKept(f.store, first),
    true,
    'a trim inherits its source native episode protection',
  )
  assert.equal(recordingPermanentlyKept(f.store, second), true, 'protection follows repeated trims')
  const state = mediaKeepStatus(f.store, () => f.owner, { kind: 'recording', id: second })
  assert.equal(state.kept, false)
  assert.equal(state.effectiveKept, true)
  assert.equal(state.protectedByAnotherScope, true)
  keepMedia(f.store, () => f.owner, request({ kind: 'recording', id: independent }))
  assert.equal(
    recordingPermanentlyKept(f.store, manual.id),
    false,
    'a copy keep does not protect its ancestor',
  )
  const copyReview = previewKeepRelease(f.store, () => f.owner, {
    scope: { kind: 'recording', id: independent },
    expectedRevision: 1,
  })
  confirmKeepRelease(f.store, () => f.owner, copyReview.id, release(copyReview))
  assert.equal(recordingPermanentlyKept(f.store, independent), false)
  keepMedia(f.store, () => f.owner, request({ kind: 'recording', id: manual.id }))
  assert.equal(recordingPermanentlyKept(f.store, manual.id), true)
  assert.equal(
    recordingPermanentlyKept(f.store, independent),
    true,
    'a direct source keep protects its copy',
  )
  // Corrupt legacy ancestry must terminate without manufacturing protection.
  f.store.run('UPDATE dvr_edit_links SET source_id=? WHERE recording_id=?', second, first)
  assert.equal(recordingPermanentlyKept(f.store, second), false)
})

test('release refuses stale source facts, expired reviews, digest changes and stale native profile limits', async (t) => {
  const f = await bindingFixture(t)
  const scope: MediaKeepScope = { kind: 'file', id: f.files.alpha.id }
  keepMedia(f.store, f.owner, request(scope))
  const preview = () => previewKeepRelease(f.store, f.owner, { scope, expectedRevision: 1 })
  let review = preview()
  assert.throws(
    () =>
      confirmKeepRelease(f.store, f.owner, review.id, {
        ...release(review),
        digest: '0'.repeat(64),
      }),
    code(409),
  )
  assert.throws(
    () => confirmKeepRelease(f.store, f.owner, review.id, release(review), review.expiresAt),
    code(409),
  )
  f.store.run('UPDATE files SET title_id=? WHERE id=?', f.files.beta.title_id, scope.id)
  assert.throws(() => confirmKeepRelease(f.store, f.owner, review.id, release(review)), code(409))
  f.store.run('UPDATE files SET title_id=? WHERE id=?', f.files.alpha.title_id, scope.id)
  review = preview()
  const oldProfile = f.owner()
  f.store.run('UPDATE profiles SET age_limit=8 WHERE id=?', f.ownerId)
  assert.throws(
    () => confirmKeepRelease(f.store, () => oldProfile, review.id, release(review)),
    code(409),
  )
  assert.throws(() => mediaKeepStatus(f.store, f.owner, scope), code(404))
  assert.equal(filePermanentlyKept(f.store, scope.id), true)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_keep_changes')!.n, 1)
  assert.equal(MEDIA_KEEP_LIMITS.previewMs, 600000)
})

test('authority is rechecked inside the write after a competing committed permission change', async (t) => {
  const f = await bindingFixture(t, { persistent: true })
  const peer = new Store(f.database, f.storeOptions)
  t.after(() => peer.close())
  const captured = f.owner(),
    original = f.store.transaction.bind(f.store)
  f.store.transaction = (fn) => {
    peer.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.ownerId)
    return original(fn)
  }
  assert.throws(
    () => keepMedia(f.store, () => captured, request({ kind: 'file', id: f.files.alpha.id })),
    code(403),
  )
  f.store.transaction = original
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_keep_changes')!.n, 0)
  assert.equal(filePermanentlyKept(f.store, f.files.alpha.id), false)
  peer.run('UPDATE profiles SET is_manager=1 WHERE id=?', f.ownerId)
  const scope: MediaKeepScope = { kind: 'file', id: f.files.alpha.id }
  keepMedia(f.store, f.owner, request(scope))
  const preview = previewKeepRelease(f.store, f.owner, { scope, expectedRevision: 1 })
  const releaseActor = f.owner()
  f.store.transaction = (fn) => {
    peer.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.ownerId)
    return original(fn)
  }
  assert.throws(
    () => confirmKeepRelease(f.store, () => releaseActor, preview.id, release(preview)),
    code(403),
  )
  f.store.transaction = original
  assert.equal(filePermanentlyKept(f.store, f.files.alpha.id), true)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_keep_changes')!.n, 1)
})

test('native administrator, strict body and actor binding guards protect release and keep metadata', async (t) => {
  const f = await bindingFixture(t)
  const scope: MediaKeepScope = { kind: 'title', id: f.files.alpha.title_id },
    body = request(scope)
  keepMedia(f.store, f.owner, body)
  const review = previewKeepRelease(f.store, f.owner, { scope, expectedRevision: 1 })
  await selectProfile(f.store, f.device, f.guestId)
  assert.throws(() => keepMedia(f.store, f.owner, request(scope, 1)), code(403))
  assert.throws(() => confirmKeepRelease(f.store, f.owner, review.id, release(review)), code(403))
  await selectProfile(f.store, f.device, 'deputy')
  assert.throws(() => confirmKeepRelease(f.store, f.owner, review.id, release(review)), code(404))
  assert.throws(() => keepMedia(f.store, f.owner, body), code(409))
  await selectProfile(f.store, f.device, f.ownerId)
  assert.throws(() => keepMedia(f.store, f.owner, { ...body, path: f.paths.alpha }), code(400))
  assert.throws(
    () =>
      keepMedia(f.store, f.owner, {
        ...request(scope, 1),
        scope: { kind: 'filesystem', id: f.paths.alpha },
      }),
    code(400),
  )
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.ownerId)
  assert.equal(
    filePermanentlyKept(f.store, f.files.alpha.id),
    true,
    'positive protection survives the confirming actor being disabled',
  )
})

test('transaction rollback cannot poison schema readiness, and restore hook keeps protections and confirmed receipts', async (t) => {
  const f = await bindingFixture(t, { persistent: true })
  assert.throws(
    () =>
      f.store.transaction(() => {
        ensureMediaKeepSchema(f.store)
        throw new Error('intentional rollback')
      }),
    /intentional rollback/,
  )
  assert.equal(
    f.store.one("SELECT 1 FROM sqlite_master WHERE name='media_keep_current'"),
    undefined,
  )
  const scope: MediaKeepScope = { kind: 'file', id: f.files.alpha.id }
  keepMedia(f.store, f.owner, request(scope))
  const first = previewKeepRelease(f.store, f.owner, { scope, expectedRevision: 1 })
  confirmKeepRelease(f.store, f.owner, first.id, release(first))
  keepMedia(f.store, f.owner, request(scope, 2))
  previewKeepRelease(f.store, f.owner, { scope, expectedRevision: 3 })
  const copy = join(f.root, 'keep-backup.sqlite')
  await backup(f.store.db, copy)
  const restored = new DatabaseSync(copy)
  try {
    restored.exec('BEGIN IMMEDIATE')
    clearRestoredKeepReviews(restored)
    restored.exec('COMMIT')
    assert.equal(
      restored
        .prepare('SELECT kept FROM media_keep_current WHERE scope=? AND scope_id=?')
        .get('file', scope.id)!.kept,
      1,
    )
    assert.equal(
      restored
        .prepare('SELECT COUNT(*) n FROM media_keep_previews WHERE confirmed_at IS NULL')
        .get()!.n,
      0,
    )
    assert.equal(
      restored
        .prepare('SELECT COUNT(*) n FROM media_keep_previews WHERE confirmed_at IS NOT NULL')
        .get()!.n,
      1,
    )
    assert.equal(restored.prepare('SELECT COUNT(*) n FROM media_keep_changes').get()!.n, 3)
  } finally {
    restored.close()
  }
})
