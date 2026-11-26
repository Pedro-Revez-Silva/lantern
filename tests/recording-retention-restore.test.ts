/**
 * Recording retention backup/restore: restore turns retention off with a new
 * revision, drops unconfirmed authority, pending proposals and the worker
 * lease, keeps confirmed receipts/audit and hidden state, and never acts. Old
 * backups without a retention schema keep working, the operations.ts inline
 * island matches the exported reference exactly, and the recording-purge
 * restore fence still refuses retention until the archive is reconciled.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/server/store.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import {
  RECORDING_RETENTION_RESTORE_SQL,
  disableRestoredRecordingRetention,
  recordingRetentionReview,
  recordingRetentionStatus,
  runRecordingRetentionPass,
} from '../src/server/recording-retention.ts'
import { retentionFixture, DAY } from './helpers/recording-retention.ts'

const SRC = resolveSrc('../src/server/operations.ts')
function resolveSrc(path: string) {
  return new URL(path, import.meta.url)
}

test('the operations.ts restore island repeats the exported reference exactly, in order, before the lifecycle block', async () => {
  const source = await readFile(SRC, 'utf8')
  const start = source.indexOf('// BEGIN recording-retention restore island')
  const end = source.indexOf('// END recording-retention restore island')
  assert.ok(start > 0 && end > start)
  const island = source.slice(start, end)
  const literals = [...island.matchAll(/^\s+(['"])(.*)\1,$/gm)].map((m) => m[2])
  assert.deepEqual(literals, RECORDING_RETENTION_RESTORE_SQL)
  assert.ok(
    end < source.indexOf('// RECORDING_LIFECYCLE_RESTORE_SQL'),
    'runs before the lifecycle deletions',
  )
  assert.match(island, /sqlite_master WHERE name='recording_retention_policy'/)
})

test('restore turns retention off and keeps confirmed receipts, audit and hidden state; nothing acts', async (t) => {
  const f = await retentionFixture(t)
  await f.enable()
  const old = Date.now() - 60 * DAY
  for (const key of ['A', 'B', 'K'] as const) f.progress(key, f.owner.id, { at: old })
  await f.configure({ basis: 'completion', days: 30 })
  await f.pass()
  const [p] = await f.proposals()
  // A confirmed manual hide (receipt kept), an unconfirmed manual review (dropped).
  const confirmed = f.ok(await f.review(p.id, [f.ids.A]), 201)
  const receipt = f.ok(
    await f.ret(`review-previews/${confirmed.id}/confirm`, 'POST', {
      digest: confirmed.digest,
      acknowledge: true,
    }),
  )
  const unconfirmed = f.ok(await f.review(p.id, [f.ids.B]), 201)
  const pendingPolicy = f.ok(
    await f.ret('policy-previews', 'POST', {
      action: 'disable',
      expectedRevision: (await f.retentionStatus()).policy.revision,
    }),
    201,
  )
  // An automatic attempt whose reviewed hide committed before the worker crashed.
  f.store.run(
    `INSERT INTO recording_retention_reviews VALUES ('${'c'.repeat(32)}','automatic',NULL,?,?,?,?,?,'[]','x',0,1,'ready',0,NULL,NULL,NULL)`,
    (await f.retentionStatus()).policy.revision,
    f.owner.id,
    f.owner.accountId,
    f.store.one('SELECT review_id FROM recording_lifecycle_operations')!.review_id,
    'd',
  )
  f.store.run(
    "UPDATE recording_retention_worker SET lease_owner='old-worker',lease_until=?",
    Date.now() + 600000,
  )
  const before = f.native()
  const revision = (await f.retentionStatus()).policy.revision
  const destination = join(f.root, 'retention-backup')
  await createBackup({ database: f.path, recordingsRoot: f.recordingsRoot, destination })
  const restored = await restoreBackup({
    source: destination,
    destination: join(f.root, 'retention-restored'),
  })
  const db = new DatabaseSync(restored.database, { readOnly: true })
  try {
    const policy = db.prepare('SELECT * FROM recording_retention_policy').get()!
    assert.equal(policy.state, 'off')
    assert.equal(policy.revision, revision + 1)
    assert.equal(policy.reason, 'restored')
    const event = db
      .prepare('SELECT * FROM recording_retention_policy_events ORDER BY revision DESC LIMIT 1')
      .get()!
    assert.equal(event.action, 'restored')
    assert.equal(
      db
        .prepare('SELECT COUNT(*) n FROM recording_retention_policy_previews WHERE id=?')
        .get(pendingPolicy.id)!.n,
      0,
    )
    const reviews = db
      .prepare('SELECT id,state,operation_id FROM recording_retention_reviews ORDER BY id')
      .all()
    assert.deepEqual(
      reviews.map((r) => r.id).sort(),
      [confirmed.id, 'c'.repeat(32)].sort(),
      'unconfirmed review dropped',
    )
    assert.ok(!reviews.some((r) => r.id === unconfirmed.id))
    assert.equal(
      reviews.find((r) => r.id === 'c'.repeat(32))!.operation_id,
      receipt.operation.id,
      'a committed hide keeps its truthful receipt',
    )
    assert.equal(
      db
        .prepare("SELECT COUNT(*) n FROM recording_retention_proposals WHERE state='pending'")
        .get()!.n,
      0,
    )
    assert.equal(
      db
        .prepare("SELECT COUNT(*) n FROM recording_retention_proposal_items WHERE state='pending'")
        .get()!.n,
      0,
    )
    const worker = db.prepare('SELECT * FROM recording_retention_worker').get()!
    assert.equal(worker.lease_owner, null)
    assert.equal(worker.policy_revision, null)
    assert.ok(
      Number(db.prepare('SELECT COUNT(*) n FROM recording_retention_audit').get()!.n) > 0,
      'audit kept',
    )
    assert.equal(
      db.prepare('SELECT state FROM dvr_recording_media WHERE recording_id=?').get(f.ids.A)!.state,
      'hidden',
    )
    assert.equal(db.prepare('SELECT state FROM recording_lifecycle_policy').get()!.state, 'off')
  } finally {
    db.close()
  }
  // A store on the restored database: no work runs, receipts stay readable, and
  // the purge restore marker refuses a new policy until reconciliation.
  const store = new Store(restored.database, { demo: false })
  t.after(() => store.close())
  store.options.recordingsRoot = restored.recordingsRoot!
  assert.equal((await runRecordingRetentionPass(store)).outcome, 'off')
  // Restore drops devices; the same native administrator identity is presented directly.
  const actor = f.fresh()
  const fresh = () => actor
  const status = recordingRetentionStatus(store, fresh)
  assert.equal(status.policy.state, 'off')
  assert.ok(status.prerequisites.includes('reconcile-required'))
  assert.ok(status.prerequisites.includes('hide-policy-off'))
  const read = recordingRetentionReview(store, fresh, confirmed.id)
  assert.equal(read.confirmed, true)
  assert.equal(read.receipt!.operation.id, receipt.operation.id)
  assert.equal(read.receipt!.operation.items[0].current, 'hidden')
  assert.equal(f.native(), before)
})

test('an old backup without retention tables restores unchanged; the reference is a no-op there', async (t) => {
  const f = await retentionFixture(t)
  const destination = join(f.root, 'old-backup')
  await createBackup({ database: f.path, recordingsRoot: f.recordingsRoot, destination })
  const restored = await restoreBackup({
    source: destination,
    destination: join(f.root, 'old-restored'),
  })
  const db = new DatabaseSync(restored.database)
  try {
    assert.deepEqual(
      db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'recording_retention%'").all(),
      [],
    )
    disableRestoredRecordingRetention(db)
    assert.deepEqual(
      db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'recording_retention%'").all(),
      [],
    )
  } finally {
    db.close()
  }
})
