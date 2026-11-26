/**
 * Reviewed permanent removal of staged orphan media across real backups and
 * restores (docs/recording-orphan-purge.md): createBackup/restoreBackup from
 * operations.ts with the restored database served over the original archive or
 * the fresh restored archive; explicit orphan then removal reconciliation; two
 * passes converge; recording-removal readers recognize, never misparse, the
 * removal journal; older readers refuse it.
 */
import assert from 'node:assert/strict'
import { test, after, type TestContext } from 'node:test'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../src/server/store.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { recordingPurgeIdle, setRecordingPurgeTestHooks } from '../src/server/recording-purge.ts'
import { purgePaths, readPurgeJournal } from '../src/server/recording-purge-fs.ts'
import { isOrphanJournal, readOrphanJournal } from '../src/server/recording-orphan-journal.ts'
import { readReturnJournal } from '../src/server/recording-purge-return-fs.ts'
import {
  isOrphanPurgeJournal,
  readOrphanPurgeJournal,
} from '../src/server/recording-orphan-purge-journal.ts'
import {
  recordingOrphanPurgeIdle,
  setRecordingOrphanPurgeTestHooks,
} from '../src/server/recording-orphan-purge.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import {
  DAY,
  orphanPurgeFixture,
  type OrphanPurgeFixture,
} from './helpers/recording-orphan-purge.ts'

after(releaseHelper)

async function backup(f: OrphanPurgeFixture, name: string) {
  return (
    await createBackup({
      database: f.database,
      recordingsRoot: f.recordingsRoot,
      destination: join(f.root, 'backups', name),
    })
  ).destination
}
async function restore(
  f: OrphanPurgeFixture,
  t: TestContext,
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
    await recordingOrphanPurgeIdle(store)
    store.close()
  })
  f.use(store)
  return store
}
const recordingPurgeReconcile = async (f: OrphanPurgeFixture) => {
  const review = await f.request('manage/recording-purge/reconcile-previews', 'POST', {})
  if (review.status === 409) return false
  assert.equal(review.status, 201, review.text)
  const done = await f.request(
    `manage/recording-purge/reconcile-previews/${review.body.id}/confirm`,
    'POST',
    { digest: review.body.digest, acknowledge: true },
  )
  assert.equal(done.status, 200, done.text)
  return true
}
/** Orphan reconciliation, then removal reconciliation, as an administrator would. */
async function reconcileAll(f: OrphanPurgeFixture) {
  await recordingPurgeReconcile(f)
  const orphan = await f.orphan('reconcile-previews', 'POST', {})
  if (orphan.status === 201) {
    const done = await f.confirm('reconcile', orphan.body)
    assert.equal(done.status, 200, done.text)
  } else assert.equal(orphan.status, 409, orphan.text)
  const removal = await f.removal('reconcile-previews', 'POST', {})
  if (removal.status === 201) {
    const done = await f.rconfirm('reconcile', removal.body)
    assert.equal(done.status, 200, done.text)
    return removal.body
  }
  assert.equal(removal.status, 409, removal.text)
  return null
}
/** Staged one/two, removed one; returns the stage and removal operations and backups. */
async function scenario(f: OrphanPurgeFixture) {
  await f.prepare()
  const backups: Record<string, string> = {}
  backups['pre-stage'] = await backup(f, 'pre-stage')
  const { operation: stage } = await f.stage(f.orphans.one, f.orphans.two)
  await f.removalPolicy('enable')
  backups['pre-removal'] = await backup(f, 'pre-removal')
  f.advance(8 * DAY)
  const { operation: removal } = await f.purge(stage.id, [f.orphans.one])
  assert.equal(removal.state, 'complete')
  backups['post-removal'] = await backup(f, 'post-removal')
  return { stage, removal, backups }
}

for (const which of ['pre-stage', 'pre-removal', 'post-removal'] as const)
  test(`a ${which} backup restored over the original archive: removal turns off, explicit reconciliation adopts stagings before removals, two passes converge`, async (t) => {
    const f = await orphanPurgeFixture(t)
    const { stage, removal, backups } = await scenario(f)
    const native = f.native()
    const store = await restore(f, t, backups[which], which)
    void store
    const status = (await f.removal('status')).body
    assert.equal(status.policy.state, 'off')
    assert.ok(status.reconcile.reasons.includes('restored'), JSON.stringify(status))
    // Recording removal recognizes the removal journal as orphan work, never a removal.
    const findings = await reconcileAll(f)
    if (which !== 'post-removal') {
      assert.ok(findings, 'the unknown removal is adopted')
      assert.ok(
        findings.findings.some((l: string) =>
          /does not know will be recorded: 1 confirmed removed/.test(l),
        ),
        JSON.stringify(findings.findings),
      )
    }
    // Second pass: nothing left to do anywhere.
    assert.equal(await reconcileAll(f), null)
    assert.equal((await f.removal('status')).body.reconcile.required, false)
    assert.equal((await f.orphan('status')).body.reconcile.required, false)
    const adopted = (await f.removal(`operations/${removal.id}`)).body
    assert.equal(adopted.state, 'complete')
    assert.deepEqual(
      adopted.items.map((i: any) => i.outcome),
      ['removed'],
    )
    assert.equal(adopted.adopted, which !== 'post-removal')
    const staged = (await f.orphan(`operations/${stage.id}`)).body
    const one = staged.items.find((i: any) => i.hash === f.orphans.one)
    const two = staged.items.find((i: any) => i.hash === f.orphans.two)
    // Never revived; the survivor stays recoverable.
    assert.deepEqual([one.removed, one.recoverable], [true, false])
    assert.deepEqual([two.location, two.recoverable], ['private', true])
    await f.recover(stage.id, [f.orphans.two])
    assert.deepEqual(await readFile(f.published(f.orphans.two)), f.orphanBytes.two)
    await assert.rejects(lstat(f.published(f.orphans.one)), /ENOENT/)
    assert.equal(f.native(), native)
  })

test('a post-removal backup restored into a fresh archive reports missing and unknown honestly; nothing is invented', async (t) => {
  const f = await orphanPurgeFixture(t)
  const { stage, removal, backups } = await scenario(f)
  await restore(f, t, backups['post-removal'], 'fresh', 'fresh')
  await reconcileAll(f)
  assert.equal(await reconcileAll(f), null)
  const op = (await f.removal(`operations/${removal.id}`)).body
  // The database's own receipt stays; nothing claims the bytes are anywhere.
  assert.deepEqual(
    op.items.map((i: any) => i.outcome),
    ['removed'],
  )
  const staged = (await f.orphan(`operations/${stage.id}`)).body
  for (const item of staged.items) assert.equal(item.recoverable, false)
  assert.equal(staged.items.find((i: any) => i.hash === f.orphans.two).location, 'missing')
  assert.equal((await f.removal('candidates')).body.stagings.length, 0)
})

test('an interrupted removal restored into a fresh archive stays unknown, never removed', async (t) => {
  const f = await orphanPurgeFixture(t)
  await f.prepare()
  const { operation: stage } = await f.stage(f.orphans.one)
  await f.removalPolicy('enable')
  f.advance(8 * DAY)
  const review = await f.rok(
    'purge-previews',
    { operationId: stage.id, hashes: [f.orphans.one] },
    201,
  )
  // The server stops right after recording the operation, before any journal.
  setRecordingOrphanPurgeTestHooks(f.store, {
    replyWaitMs: 15000,
    point: (name) => {
      if (name === 'after-commit') f.store.close()
    },
  })
  const done = await f.rconfirm('purge', review)
  assert.ok(done.status >= 500, done.text)
  await recordingOrphanPurgeIdle(f.store)
  const taken = await backup(f, 'interrupted')
  await restore(f, t, taken, 'interrupted-fresh', 'fresh')
  f.advance(31000)
  await reconcileAll(f)
  assert.equal(await reconcileAll(f), null)
  const op = (await f.removal('operations')).body.operations[0]
  // No journal and no private file in this archive: unknown, never removed.
  assert.deepEqual(
    op.items.map((i: any) => i.outcome),
    ['unknown'],
  )
  assert.equal(op.state, 'unknown')
})

test('older readers refuse the removal journal; recording removal gates on an unknown one and its reconciliation never adopts it', async (t) => {
  const f = await orphanPurgeFixture(t)
  const { removal, backups } = await scenario(f)
  const paths = purgePaths(f.recordingsRoot)
  const archive = f.store.one("SELECT value FROM settings WHERE key='recording_storage_id'")!.value
  assert.equal(await isOrphanPurgeJournal(paths, removal.id), true)
  const state = await readOrphanPurgeJournal(paths, archive, removal.id)
  assert.equal(state.receipts.size, 1)
  // Staging/recovery, recording removal and return readers fail closed.
  assert.equal(await isOrphanJournal(paths, removal.id), false)
  await assert.rejects(readOrphanJournal(paths, archive, removal.id), /invalid/)
  await assert.rejects(readPurgeJournal(paths, archive, removal.id), /invalid/)
  await assert.rejects(readReturnJournal(paths, archive, removal.id), /./)
  // Every journal name still parses only as its own format.
  for (const name of await readdir(paths.journal)) {
    const op = name.slice(0, 32)
    assert.equal(
      (await isOrphanJournal(paths, op)) !== (await isOrphanPurgeJournal(paths, op)),
      true,
    )
  }
  // A restored database that does not know the removal: recording removal gates
  // on it with the removal message, and its reconciliation proceeds without it.
  const gate = await restore(f, t, backups['pre-removal'], 'gate')
  // Recording removal's own minimum hidden time is simulated by its own hook.
  setRecordingPurgeTestHooks(gate, { clockOffset: 8 * DAY, replyWaitMs: 15000 })
  assert.equal(await recordingPurgeReconcile(f), true)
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
  assert.match(gated.body.error, /orphan reconciliation|removal reconciliation/)
  await reconcileAll(f)
  const open = await purge('purge-previews', { items })
  assert.equal(open.status, 201, open.text)
})
