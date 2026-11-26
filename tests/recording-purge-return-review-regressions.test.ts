/**
 * Independent staged-return review R1/R2 and prevention of the R3 publisher
 * path. Generated content-addressed media, real SQLite, real no-clobber helper
 * and production routes/functions. No unlink is simulated as a successful move.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { backup as sqliteBackup } from 'node:sqlite'
import { chmod, readFile, writeFile, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { Store, id } from '../src/server/store.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { keepMedia } from '../src/server/media-keep.ts'
import {
  recordingPurgeIdle,
  recordingPurgeOperation,
  recordingPurgeRecording,
  previewRecordingPurgeReconcile,
  confirmRecordingPurgeReconcile,
  setRecordingPurgeTestHooks,
} from '../src/server/recording-purge.ts'
import {
  previewRecordingPurgeReturn,
  confirmRecordingPurgeReturn,
  recordingPurgeReturn,
} from '../src/server/recording-purge-return.ts'
import {
  recordingLifecycleRecording,
  previewRecordingRecovery,
  confirmRecordingReview,
} from '../src/server/recording-lifecycle.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { returnFixture, type ReturnFixture } from './helpers/recording-purge-return.ts'
import { DAY } from './helpers/recording-purge.ts'
import { purgePaths } from '../src/server/recording-purge-fs.ts'
import { readReturnJournal } from '../src/server/recording-purge-return-fs.ts'

after(releaseHelper)
const fresh = (f: ReturnFixture) => () => f.owner
const native = (store: Store) =>
  JSON.stringify(
    [
      'dvr_recordings',
      'dvr_tracks',
      'dvr_fragments',
      'dvr_events',
      'dvr_progress',
      'dvr_edit_jobs',
      'dvr_edit_links',
      'progress',
      'viewing_sessions',
      'titles',
      'episodes',
    ].map((name) => store.all('SELECT rowid,* FROM ' + name + ' ORDER BY rowid')),
  )

async function reconcile(f: ReturnFixture, store: Store) {
  const r = await previewRecordingPurgeReconcile(store, fresh(f), {})
  await confirmRecordingPurgeReconcile(store, fresh(f), r.id, {
    digest: r.digest,
    acknowledge: true,
  })
}
async function giveBack(f: ReturnFixture, store: Store, operation: string) {
  const r = await previewRecordingPurgeReturn(store, fresh(f), { operationId: operation })
  const receipt = await confirmRecordingPurgeReturn(store, fresh(f), r.id, {
    digest: r.digest,
    acknowledge: true,
  })
  await recordingPurgeIdle(store)
  const result = recordingPurgeReturn(store, fresh(f), receipt.return.id)
  assert.equal(result.state, 'returned')
  return { review: r, receipt, result }
}
async function recover(f: ReturnFixture, store: Store) {
  const s = recordingLifecycleRecording(store, fresh(f), f.ids.A)
  const r = previewRecordingRecovery(store, fresh(f), {
    operationId: s.operationId,
    items: [{ id: f.ids.A, revision: s.revision }],
  })
  await confirmRecordingReview(store, fresh(f), 'recover', r.id, {
    digest: r.digest,
    acknowledge: true,
  })
  assert.equal(recordingLifecycleRecording(store, fresh(f), f.ids.A).state, 'available')
}
async function continuation(
  f: ReturnFixture,
  operation: string,
  stop?: () => Promise<void> | void,
) {
  const r = await f.purge('continue-previews', 'POST', { operationId: operation })
  assert.equal(r.status, 201, r.text)
  let once = false
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * DAY,
    replyWaitMs: 10000,
    point: async (name) => {
      if (name === 'claimed' && stop && !once) {
        once = true
        await stop()
      }
    },
  })
  const done = await f.confirm('continue', r.body)
  await recordingPurgeIdle(f.store)
  if (!f.store.closed) {
    assert.equal(done.status, 200, done.text)
    setRecordingPurgeTestHooks(f.store, { clockOffset: 8 * DAY, replyWaitMs: 10000 })
    return done.body.operation.id as string
  }
  const disk = new Store(f.path, { demo: false })
  try {
    return String(
      disk.one(
        "SELECT id FROM recording_purge_operations WHERE action='continue' ORDER BY rowid DESC LIMIT 1",
      )!.id,
    )
  } finally {
    disk.close()
  }
}
async function whilePrivateReadOnly(f: ReturnFixture, run: () => Promise<void>) {
  const paths = [
    ...new Set(
      Object.keys(await f.privateFiles()).map((name) =>
        dirname(join(f.recordingsRoot, 'lifecycle', 'items', name)),
      ),
    ),
  ]
  for (const p of paths) await chmod(p, 0o500)
  try {
    await run()
  } finally {
    for (const p of paths) await chmod(p, 0o700)
  }
}

for (const legacy of [false, true])
  test(`R1: a ${legacy ? 'pre-lifecycle' : 'pre-hide'} backup can return intact staged media into a new reviewed hide`, async (t) => {
    const f = await returnFixture(t),
      before = native(f.store),
      published = await f.published()
    let database = f.path
    if (legacy) {
      database = join(f.root, 'legacy.sqlite')
      await sqliteBackup(f.store.db, database)
      const old = new Store(database, { demo: false })
      try {
        old.db.exec('PRAGMA foreign_keys=OFF')
        for (const { name } of old.all(
          "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'recording_lifecycle_%' OR name='dvr_recording_media')",
        ))
          old.db.exec('DROP TABLE ' + name)
        old.db.exec('PRAGMA foreign_keys=ON')
        assert.deepEqual(old.all('PRAGMA foreign_key_check'), [])
      } finally {
        old.close()
      }
    }
    const backup = await createBackup({
      database,
      recordingsRoot: f.recordingsRoot,
      destination: join(f.root, 'before-hide'),
    })
    await f.prepare('A')
    const root = await f.stage('keep', 'A'),
      staged = await f.privateFiles()
    assert.equal(root.counts.removed, 0)
    const restored = await restoreBackup({
      source: backup.destination,
      destination: join(f.root, 'restored'),
    })
    const current = new Store(restored.database, {
      demo: false,
      recordingsRoot: f.recordingsRoot,
      mediaFilesystemHelper: f.store.options.mediaFilesystemHelper,
    })
    t.after(() => current.close())
    await reconcile(f, current)
    const state = recordingPurgeRecording(current, fresh(f), f.ids.A)
    assert.equal(state.state, 'purged')
    assert.equal(state.return?.canReview, true)
    assert.equal(
      current.one(
        'SELECT prior_state FROM recording_purge_operation_items WHERE operation_id=? AND recording_id=?',
        root.id,
        f.ids.A,
      )!.prior_state,
      'available',
    )
    assert.deepEqual(await f.privateFiles(), staged)
    // A keep and both restored policies off do not prevent returning kept bytes.
    keepMedia(current, fresh(f), {
      scope: { kind: 'recording', id: f.ids.A },
      expectedRevision: 0,
      requestId: id(),
    })
    const { review, receipt } = await giveBack(f, current, root.id)
    assert.match(review.explanation, /backup predates.*hide/i)
    assert.equal(recordingLifecycleRecording(current, fresh(f), f.ids.A).state, 'hidden')
    assert.equal(
      recordingLifecycleRecording(current, fresh(f), f.ids.A).operationId,
      receipt.return.id,
    )
    const operation = current.one(
      'SELECT * FROM recording_lifecycle_operations WHERE id=?',
      receipt.return.id,
    )!
    assert.equal(operation.action, 'hide')
    assert.equal(operation.review_id, 'return:' + receipt.return.id)
    const item = current.one(
      'SELECT * FROM recording_lifecycle_operation_items WHERE operation_id=?',
      receipt.return.id,
    )!
    assert.equal(item.prior_state, 'purged')
    assert.equal(item.prior_operation_id, root.id)
    assert.equal(
      current.one(
        'SELECT prior_state FROM recording_purge_operation_items WHERE operation_id=? AND recording_id=?',
        root.id,
        f.ids.A,
      )!.prior_state,
      'available',
      'no historical evidence is rewritten',
    )
    assert.deepEqual(await f.published(), published)
    assert.deepEqual(await f.privateFiles(), {})
    assert.equal(native(current), before)
    await recover(f, current)
    for (const k of ['exclusive', 'key', 'shared', 'init'] as const)
      assert.deepEqual(await readFile(f.assetPath(f.hashes[k])), f.bytes[k])
    assert.equal(native(current), before)
    await createBackup({
      database: restored.database,
      recordingsRoot: f.recordingsRoot,
      destination: join(f.root, 'after-return'),
    })
    const replay = await confirmRecordingPurgeReturn(current, fresh(f), review.id, {
      digest: review.digest,
      acknowledge: true,
    })
    assert.equal(replay.replayed, true)
    assert.equal(
      current.one(
        'SELECT COUNT(*) n FROM recording_lifecycle_operations WHERE id=?',
        receipt.return.id,
      )!.n,
      1,
    )
    assert.deepEqual(current.all('PRAGMA foreign_key_check'), [])
  })

for (const oldOutcome of [null, 'retained', 'in-use'] as const)
  test(`R2: a stopped continuation preserves its private source${oldOutcome ? ' including legacy ' + oldOutcome : ''}`, async (t) => {
    const f = await returnFixture(t)
    await f.prepare('A')
    const before = native(f.store),
      root = await f.stage('readonly', 'A'),
      staged = await f.privateFiles()
    const stopped = await continuation(f, root.id, async () => void (await f.disablePurge()))
    const rows = f.store.all('SELECT * FROM recording_purge_assets WHERE operation_id=?', stopped)
    assert.equal(rows.length, 2)
    assert.ok(rows.every((r) => r.outcome === 'staged' && r.owner === root.id))
    if (oldOutcome)
      f.store.run(
        'UPDATE recording_purge_assets SET outcome=? WHERE operation_id=?',
        oldOutcome,
        stopped,
      )
    await f.enablePurge()
    let next!: string
    await whilePrivateReadOnly(f, async () => {
      next = await continuation(f, stopped)
    })
    const dto = recordingPurgeOperation(f.store, fresh(f), next)
    assert.equal(dto.counts.removed, 0)
    assert.equal(dto.counts.missing, 0)
    assert.equal(dto.counts.staged, 2)
    assert.ok(dto.counts.chargedBytes > 0)
    assert.deepEqual(await f.privateFiles(), staged)
    await f.giveBack(root.id)
    await f.recover('A')
    assert.equal(native(f.store), before)
  })

for (const foreign of [false, true])
  test(`R2: unjournaled inherited slots are observed after Store close${foreign ? ', refusing a foreign replacement' : ''}`, async (t) => {
    const f = await returnFixture(t)
    await f.prepare('A')
    const root = await f.stage('readonly', 'A'),
      staged = await f.privateFiles()
    const stopped = await continuation(f, root.id, () => f.store.close())
    const current = new Store(f.path, {
      demo: false,
      recordingsRoot: f.recordingsRoot,
      mediaFilesystemHelper: f.store.options.mediaFilesystemHelper,
    })
    t.after(() => current.close())
    current.run('UPDATE media_claims SET lease_until=1')
    const name = Object.keys(staged)[0],
      replacement = Buffer.from('foreign media; preserve it')
    if (foreign) await writeFile(join(f.recordingsRoot, 'lifecycle', 'items', name), replacement)
    await reconcile(f, current)
    const dto = recordingPurgeOperation(current, fresh(f), stopped)
    assert.equal(dto.counts.missing, 0)
    if (foreign) {
      assert.equal(dto.counts.unknown, 1)
      assert.deepEqual(
        await readFile(join(f.recordingsRoot, 'lifecycle', 'items', name)),
        replacement,
      )
      await assert.rejects(
        previewRecordingPurgeReturn(current, fresh(f), { operationId: root.id }),
        { status: 409 },
      )
      assert.equal(recordingLifecycleRecording(current, fresh(f), f.ids.A).state, 'purged')
    } else {
      assert.equal(dto.counts.staged, 2)
      assert.deepEqual(await f.privateFiles(), staged)
      await giveBack(f, current, root.id)
      await recover(f, current)
    }
  })

test('R3 prevention: a same-hash publisher cannot make a stopped continuation stage a second private copy', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  const root = await f.stage('readonly', 'A'),
    staged = await f.privateFiles()
  const stopped = await continuation(f, root.id, async () => void (await f.disablePurge()))
  for (const k of ['exclusive', 'key'] as const) {
    const ticket = await f.storage.putHeld(f.bytes[k], 'capture')
    ticket.release()
  }
  const published = await f.published()
  await f.enablePurge()
  let next!: string
  await whilePrivateReadOnly(f, async () => {
    next = await continuation(f, stopped)
  })
  const dto = recordingPurgeOperation(f.store, fresh(f), next)
  assert.equal(dto.counts.removed, 0)
  assert.equal(dto.counts.missing, 0)
  assert.equal(dto.counts.staged, 2)
  assert.deepEqual(await f.privateFiles(), staged, 'exactly the two original private copies')
  const returned = await f.giveBack(root.id)
  assert.equal(returned.result.counts.returned, 0)
  assert.equal(returned.result.counts.matching, 2)
  assert.equal(returned.result.counts.stillPrivate, 2)
  assert.deepEqual(await f.privateFiles(), staged)
  assert.deepEqual(await f.published(), published)
  await f.recover('A')
})

/**
 * Seed only the pointer-loss metadata of the older producer, then use the real
 * publisher and native effects to create its already-reachable duplicate state.
 * The independent frozen-code probe separately reproduces it without seeding.
 */
async function legacyDuplicates(f: ReturnFixture) {
  await f.prepare('A')
  const root = await f.stage('readonly', 'A')
  const stopped = await continuation(f, root.id, async () => void (await f.disablePurge()))
  f.store.run(
    "UPDATE recording_purge_assets SET outcome='retained',owner=NULL,item_id=NULL,identity=NULL WHERE operation_id=?",
    stopped,
  )
  for (const k of ['exclusive', 'key'] as const) {
    const p = await f.storage.putHeld(f.bytes[k], 'capture')
    p.release()
  }
  await f.enablePurge()
  const review = await f.purge('continue-previews', 'POST', { operationId: stopped })
  assert.equal(review.status, 201, review.text)
  const locked = new Set<string>()
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * DAY,
    replyWaitMs: 10000,
    point: async (name, detail) => {
      if (name !== 'moved') return
      const owner = join(f.recordingsRoot, 'lifecycle', 'items', detail.operation)
      for (const item of await readdir(owner)) {
        const path = join(owner, item)
        if (!locked.has(path) && (await readdir(path)).includes('main')) {
          await chmod(path, 0o500)
          locked.add(path)
        }
      }
    },
  })
  let result
  try {
    result = await f.confirm('continue', review.body)
    await recordingPurgeIdle(f.store)
  } finally {
    for (const p of locked) await chmod(p, 0o700)
  }
  assert.equal(result.status, 200, result.text)
  const dto = recordingPurgeOperation(f.store, fresh(f), result.body.operation.id)
  assert.equal(dto.counts.removed, 0)
  assert.equal(dto.counts.staged, 2)
  assert.equal(Object.keys(await f.privateFiles()).length, 4)
  setRecordingPurgeTestHooks(f.store, { clockOffset: 8 * DAY, replyWaitMs: 10000 })
  return root.id
}

test('R3: an existing duplicate chain returns one exact copy per hash, preserves all others and restores through a v2 journal', async (t) => {
  const f = await returnFixture(t),
    root = await legacyDuplicates(f),
    before = native(f.store),
    privateBefore = await f.privateFiles()
  const backup = await createBackup({
    database: f.path,
    recordingsRoot: f.recordingsRoot,
    destination: join(f.root, 'duplicate-before-return'),
  })
  const done = await f.giveBack(root)
  assert.deepEqual([done.review.counts.move, done.review.counts.matching], [2, 2])
  assert.deepEqual(
    [done.result.counts.returned, done.result.counts.matching, done.result.counts.stillPrivate],
    [2, 2, 2],
  )
  assert.ok(done.result.counts.privateBytes > 0)
  const privateAfter = await f.privateFiles(),
    published = await f.published()
  assert.equal(Object.keys(privateAfter).length, 2)
  for (const original of Object.values(privateBefore))
    assert.ok(
      [...Object.values(privateAfter), ...Object.values(published)].some(
        (p) => JSON.stringify(p) === JSON.stringify(original),
      ),
      'every exact inode and its bytes is preserved',
    )
  const paths = purgePaths(f.recordingsRoot),
    archive = String(
      f.store.one("SELECT value FROM settings WHERE key='recording_storage_id'")!.value,
    )
  const journal = await readReturnJournal(paths, archive, done.receipt.return.id)
  assert.equal(journal.items.size, 4)
  assert.equal(journal.receipts.size, 2)
  const first = JSON.parse(
    (await readFile(join(paths.journal, done.receipt.return.id + '.jsonl'), 'utf8')).split('\n')[0],
  )
  assert.equal(first.format, 'lantern-recording-purge-return-journal-v2')
  assert.equal(native(f.store), before)
  // A restored DB predating the return adopts every copy, without retrying it.
  const restored = await restoreBackup({
    source: backup.destination,
    destination: join(f.root, 'duplicate-restored'),
  })
  const current = new Store(restored.database, {
    demo: false,
    recordingsRoot: f.recordingsRoot,
    mediaFilesystemHelper: f.store.options.mediaFilesystemHelper,
  })
  t.after(() => current.close())
  await reconcile(f, current)
  const adopted = recordingPurgeReturn(current, fresh(f), done.receipt.return.id)
  assert.equal(adopted.state, 'returned')
  assert.equal(adopted.counts.stillPrivate, 2)
  assert.deepEqual(await f.privateFiles(), privateAfter)
  assert.deepEqual(await f.published(), published)
  await recover(f, current)
  assert.equal(native(current), before)
  await createBackup({
    database: restored.database,
    recordingsRoot: f.recordingsRoot,
    destination: join(f.root, 'duplicate-after-return'),
  })
})

test('R3: a duplicate-copy return interrupted after a real move reconciles and can be reviewed again', async (t) => {
  const f = await returnFixture(t),
    root = await legacyDuplicates(f),
    before = native(f.store)
  const r = await f.returnReview(root)
  assert.equal(r.status, 201, r.text)
  let once = false
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * DAY,
    replyWaitMs: 10000,
    point: (name) => {
      if (name === 'return-moved' && !once) {
        once = true
        f.store.close()
      }
    },
  })
  await f.returnConfirm(r.body)
  await recordingPurgeIdle(f.store)
  const current = new Store(f.path, {
    demo: false,
    recordingsRoot: f.recordingsRoot,
    mediaFilesystemHelper: f.store.options.mediaFilesystemHelper,
  })
  t.after(() => current.close())
  current.run('UPDATE media_claims SET lease_until=1')
  await reconcile(f, current)
  assert.equal(recordingLifecycleRecording(current, fresh(f), f.ids.A).state, 'purged')
  await giveBack(f, current, root)
  await recover(f, current)
  assert.equal(Object.keys(await f.privateFiles()).length, 2)
  assert.equal(native(current), before)
})
