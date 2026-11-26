/**
 * Reviewed recording-orphan workflow across real backups and restores
 * (docs/recording-orphan-workflow.md): createBackup/restoreBackup from
 * operations.ts, the restored database pointed at the original archive
 * ("restored over" staged media) or at the fresh restored archive, and the
 * recording-removal readers that must recognize, not parse, orphan journals.
 */
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { appendFile, chmod, lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../src/server/store.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { setRecordingPurgeTestHooks, recordingPurgeIdle } from '../src/server/recording-purge.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import {
  orphanWorkflowFixture,
  type OrphanWorkflowFixture,
} from './helpers/recording-orphan-workflow.ts'

after(releaseHelper)

async function backup(f: OrphanWorkflowFixture, name: string) {
  return (
    await createBackup({
      database: f.database,
      recordingsRoot: f.recordingsRoot,
      destination: join(f.root, 'backups', name),
    })
  ).destination
}
/** Restore a backup and serve the restored database over `archive` (default: the live one). */
async function restore(
  f: OrphanWorkflowFixture,
  t: import('node:test').TestContext,
  source: string,
  name: string,
  archive?: 'fresh',
) {
  const destination = join(f.root, 'restored', name)
  await restoreBackup({ source, destination })
  const store = new Store(join(destination, 'lantern.sqlite'), {
    demo: false,
    recordingsRoot: archive === 'fresh' ? join(destination, 'recordings') : f.recordingsRoot,
    mediaFilesystemHelper: f.helper,
  })
  t.after(async () => {
    await recordingPurgeIdle(store)
    store.close()
  })
  f.use(store)
  return store
}
const purgeReconcile = async (f: OrphanWorkflowFixture) => {
  const review = await f.request('manage/recording-purge/reconcile-previews', 'POST', {})
  assert.equal(review.status, 201, review.text)
  const done = await f.request(
    `manage/recording-purge/reconcile-previews/${review.body.id}/confirm`,
    'POST',
    { digest: review.body.digest, acknowledge: true },
  )
  assert.equal(done.status, 200, done.text)
}

test('a pre-operation backup restored over staged media: purge readers gate, reconciliation adopts, recovery returns intact bytes', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const early = await backup(f, 'before-stage')
  const inode = (await lstat(f.published(f.orphans.one), { bigint: true })).ino
  const { operation } = await f.stage(f.orphans.one, f.orphans.two)
  const store = await restore(f, t, early, 'over')
  // Restore turned staging off and requires both reconciliations.
  let status = (await f.orphan('status')).body
  assert.equal(status.policy.state, 'off')
  assert.deepEqual(status.reconcile.reasons, ['restored'])
  assert.ok(status.reasons.includes('removal-reconcile-required'))
  assert.equal((await f.orphan(`operations/${operation.id}`)).status, 404, 'unknown to this backup')
  // Recording removal recognizes the unknown orphan journal without parsing it as a removal,
  // and its own reconciliation proceeds without adopting it.
  await purgeReconcile(f)
  status = (await f.orphan('status')).body
  assert.ok(!status.reasons.includes('removal-reconcile-required'))
  // An ordinary removal review is gated by the unknown orphan journal, not misparsed.
  setRecordingPurgeTestHooks(store, { clockOffset: 8 * 24 * 3600 * 1000, replyWaitMs: 15000 })
  const life = (path: string, body?: unknown) =>
    f.request(`manage/recording-lifecycle/${path}`, body === undefined ? 'GET' : 'POST', body)
  const purge = (path: string, body?: unknown) =>
    f.request(`manage/recording-purge/${path}`, body === undefined ? 'GET' : 'POST', body)
  const reviewed = async (call: typeof life, path: string, body: unknown) => {
    const r = await call(path, body)
    assert.equal(r.status, 201, r.text)
    const done = await call(`${path}/${r.body.id}/confirm`, {
      digest: r.body.digest,
      acknowledge: true,
    })
    assert.equal(done.status, 200, done.text)
  }
  await reviewed(life, 'policy-previews', {
    action: 'enable',
    expectedRevision: (await life('status')).body.policy.revision,
  })
  for (let n = 0; n < 50 && !(await purge('status')).body.lifecycleActive; n++)
    await new Promise((r) => setTimeout(r, 20))
  await reviewed(purge, 'policy-previews', {
    action: 'enable',
    expectedRevision: (await purge('status')).body.policy.revision,
  })
  await reviewed(life, 'hide-previews', {
    items: [{ id: f.ids.K, revision: (await life(`recordings/${f.ids.K}`)).body.revision }],
  })
  const k = (await life(`recordings/${f.ids.K}`)).body
  const items = [{ id: f.ids.K, revision: k.revision, operationId: k.operationId }]
  const gated = await purge('purge-previews', { items })
  assert.equal(gated.status, 409, gated.text)
  assert.match(gated.body.error, /orphan reconciliation/)
  const { review, receipt } = await f.reconcile()
  assert.equal(receipt.reconciled, 1)
  assert.equal(
    (await purge('purge-previews', { items })).status,
    201,
    'adopted orphan evidence coexists',
  )
  assert.match(review.findings.join(' '), /orphan staging this database does not know/)
  const adopted = (await f.orphan(`operations/${operation.id}`)).body
  assert.equal(adopted.adopted, true)
  assert.deepEqual(
    adopted.items.map((i: any) => [i.outcome, i.location, i.recoverable]),
    [
      ['staged', 'private', true],
      ['staged', 'private', true],
    ],
  )
  assert.equal((await f.orphan('status')).body.reconcile.required, false)
  // Adoption never forged owner evidence or deleted another claim.
  assert.equal(
    Number(
      store.one('SELECT COUNT(*) n FROM recording_orphan_claims WHERE operation=?', operation.id)!
        .n,
    ),
    0,
  )
  const back = await f.recover(operation.id)
  assert.equal(back.operation.state, 'complete')
  assert.equal((await lstat(f.published(f.orphans.one), { bigint: true })).ino, inode)
  assert.deepEqual(await readFile(f.published(f.orphans.one)), f.orphanBytes.one)
  assert.deepEqual(await readFile(f.published(f.orphans.two)), f.orphanBytes.two)
})

test('a post-staging backup restored into a fresh archive honestly reports the retained files missing', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const { operation } = await f.stage(f.orphans.one)
  const late = await backup(f, 'after-stage')
  await restore(f, t, late, 'fresh', 'fresh')
  const status = (await f.orphan('status')).body
  assert.equal(status.policy.state, 'off')
  assert.deepEqual(status.reconcile.reasons.sort(), ['restored', 'unverified'])
  // Until reconciled, the restored record is not offered for recovery.
  assert.equal((await f.orphan(`operations/${operation.id}`)).body.canRecover, false)
  await purgeReconcile(f)
  await f.reconcile()
  const op = (await f.orphan(`operations/${operation.id}`)).body
  assert.deepEqual(
    op.items.map((i: any) => [i.outcome, i.location, i.recoverable]),
    [['staged', 'missing', false]],
  )
  assert.equal(op.counts.missing, 1)
  assert.equal(op.counts.privateBytes, 0)
  assert.equal((await f.orphan('status')).body.reconcile.required, false)
})

test('a post-staging backup restored over an archive whose media was since returned adopts the return and offers nothing stale', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const { operation } = await f.stage(f.orphans.one)
  const between = await backup(f, 'after-stage')
  const { operation: returned } = await f.recover(operation.id)
  const afterReturn = await backup(f, 'after-return')
  await restore(f, t, between, 'between')
  const before = (await f.orphan(`operations/${operation.id}`)).body
  assert.equal(before.canRecover, false, 'restored state waits for reconciliation')
  await purgeReconcile(f)
  const { review } = await f.reconcile()
  assert.match(review.findings.join(' '), /orphan recovery this database does not know/)
  const stage = (await f.orphan(`operations/${operation.id}`)).body
  assert.deepEqual(
    stage.items.map((i: any) => [i.outcome, i.location, i.recoverable]),
    [['staged', 'published', false]],
  )
  const adopted = (await f.orphan(`operations/${returned.id}`)).body
  assert.equal(adopted.adopted, true)
  assert.equal(adopted.items[0].outcome, 'returned')
  assert.deepEqual(await readFile(f.published(f.orphans.one)), f.orphanBytes.one)
  // A backup taken after the return restores with nothing to adopt, only to verify.
  await restore(f, t, afterReturn, 'after-return')
  await purgeReconcile(f)
  const second = await f.reconcile()
  assert.equal(second.receipt.reconciled, 2)
  assert.equal((await f.orphan(`operations/${operation.id}`)).body.items[0].location, 'published')
})

test('an invalid orphan journal is preserved and refuses both reconciliations instead of being guessed', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const early = await backup(f, 'before-stage')
  const { operation } = await f.stage(f.orphans.one)
  await restore(f, t, early, 'corrupt')
  const journal = join(f.recordingsRoot, 'lifecycle', 'journal', operation.id + '.jsonl')
  await chmod(journal, 0o600)
  await appendFile(journal, '{"format":"lantern-recording-orphan-journal-v1"}\n')
  const tree = await f.tree()
  const orphanReview = await f.orphan('reconcile-previews', 'POST', {})
  assert.equal(orphanReview.status, 503, orphanReview.text)
  assert.match(orphanReview.body.error, /orphan media journal is invalid/)
  const purge = await f.request('manage/recording-purge/reconcile-previews', 'POST', {})
  assert.equal(purge.status, 503, purge.text)
  assert.match(purge.body.error, /orphan media journal is invalid/)
  assert.deepEqual(await f.tree(), tree, 'everything preserved')
})
