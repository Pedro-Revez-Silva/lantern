import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../src/server/store.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import {
  confirmRecordingPurgeReconcile,
  previewRecordingPurgeReconcile,
  recordingPurgeStatus,
} from '../src/server/recording-purge.ts'
import { recordingLifecycleRecording } from '../src/server/recording-lifecycle.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { purgeFixture, type PurgeFixture } from './helpers/recording-purge.ts'

after(releaseHelper)
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )
async function reconcile(f: PurgeFixture, store = f.store) {
  const fresh = () => f.owner
  const review = await previewRecordingPurgeReconcile(store, fresh, {})
  return confirmRecordingPurgeReconcile(store, fresh, review.id, {
    digest: review.digest,
    acknowledge: true,
  })
}

for (const legacy of [false, true])
  test(`restore ${legacy ? 'before lifecycle existed' : 'after hides'} adopts shared-only purges and remains backup-able`, async (t) => {
    const f = await purgeFixture(t)
    if (!legacy) await f.prepare('A', 'B', 'T')
    const before = await createBackup({
      database: f.path,
      recordingsRoot: f.recordingsRoot,
      destination: join(f.root, 'before'),
    })
    if (legacy) await f.prepare('A', 'B', 'T')
    assert.equal((await f.removeAll('B')).operation.counts.candidates, 0)
    assert.equal((await f.removeAll('T')).operation.counts.candidates, 0)
    assert.equal((await f.removeAll('A')).operation.counts.removed, 4)
    assert.equal(await exists(f.assetPath(f.hashes.shared)), false)
    const restored = await restoreBackup({
      source: before.destination,
      destination: join(f.root, 'restored'),
    })
    const store = new Store(restored.database, {
      demo: false,
      recordingsRoot: f.recordingsRoot,
      mediaFilesystemHelper: f.store.options.mediaFilesystemHelper,
    })
    t.after(() => store.close())
    assert.ok(recordingPurgeStatus(store, () => f.owner).reconcile.required)
    await reconcile(f, store)
    for (const key of ['A', 'B', 'T'] as const) {
      const status = recordingLifecycleRecording(store, () => f.owner, f.ids[key])
      assert.equal(status.state, 'purged')
      assert.equal(status.canRecover, false, 'no absent shared recording is offered for recovery')
    }
    assert.equal(recordingPurgeStatus(store, () => f.owner).reconcile.required, false)
    assert.ok(
      await createBackup({
        database: restored.database,
        recordingsRoot: f.recordingsRoot,
        destination: join(f.root, 'after'),
      }),
    )
    assert.equal(
      await exists(f.assetPath(f.hashes.shared)),
      false,
      'reconciliation never recreates bytes',
    )
    assert.equal(recordingPurgeStatus(store, () => f.owner).policy.state, 'off')
  })

test('an outcome write failure after a durable removal receipt requires explicit reconciliation', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A')
  // Deterministic equivalent of the independently reproduced cross-process
  // SQLITE_BUSY: fail only the SQL write after an actual removal was receipted.
  f.store.db
    .exec(`CREATE TEMP TRIGGER refuse_removed_outcome BEFORE UPDATE OF outcome ON recording_purge_assets
    WHEN NEW.outcome='removed' BEGIN SELECT RAISE(ABORT,'fixture outcome write failure'); END`)
  const result = await f.removeAll('A')
  assert.equal(result.operation.state, 'interrupted')
  assert.ok((await f.purge('status')).body.reconcile.required)
  assert.equal((await f.status('A')).state, 'purged')
  assert.equal((await f.status('A')).canRecover, false)
  const before = await Promise.all(
    [f.hashes.exclusive, f.hashes.key].map((hash) => exists(f.assetPath(hash))),
  )
  assert.equal(
    before.filter((present) => !present).length,
    1,
    'one real removal preceded the failed SQL write',
  )
  f.store.db.exec('DROP TRIGGER refuse_removed_outcome')
  await reconcile(f)
  const operation = (await f.purge(`operations/${result.operation.id}`)).body
  assert.equal(operation.counts.removed, 1)
  assert.equal(operation.counts.retained, 1)
  assert.equal(operation.state, 'partial')
  assert.equal((await f.purge('status')).body.reconcile.required, false)
  assert.equal((await f.status('A')).canRecover, false)
  assert.deepEqual(
    await Promise.all([f.hashes.exclusive, f.hashes.key].map((hash) => exists(f.assetPath(hash)))),
    before,
  )
})
