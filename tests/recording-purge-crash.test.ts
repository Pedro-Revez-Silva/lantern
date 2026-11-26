/**
 * Recording purge across real process death, a paused process, an orphaned
 * helper that inherited the archive lock, Store close, and backup/restore
 * reconciliation over current physical evidence (docs/recording-purge.md).
 * Every child is a real second Lantern process on the same on-disk SQLite.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { access, chmod, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store } from '../src/server/store.ts'
import { createBackup, restoreBackup, verifyBackup } from '../src/server/operations.ts'
import {
  confirmRecordingPurgeReconcile,
  previewRecordingPurgeReconcile,
  recordingPurgeIdle,
  recordingPurgeStatus,
  setRecordingPurgeTestHooks,
} from '../src/server/recording-purge.ts'
import {
  previewRecordingRecovery,
  recordingLifecycleRecording,
} from '../src/server/recording-lifecycle.ts'
import { RecordingArchiveLock } from '../src/server/recording-archive-lock.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { purgeFixture, type PurgeFixture } from './helpers/recording-purge.ts'

after(releaseHelper)
const CHILD = resolve(import.meta.dirname, 'helpers/recording-purge-child.mts')
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function child(
  f: PurgeFixture,
  review: { id: string; digest: string },
  crash: string,
  mode: 'kill' | 'stop' = 'kill',
  helper?: string,
) {
  const proc = fork(
    CHILD,
    [
      f.path,
      f.recordingsRoot,
      helper ?? f.store.options.mediaFilesystemHelper!,
      f.device,
      review.id,
      review.digest,
      crash,
      mode,
    ],
    {
      execArgv: ['--experimental-strip-types', '--no-warnings'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { PATH: process.env.PATH, NODE_OPTIONS: '--max-old-space-size=1024' },
    },
  )
  let errors = ''
  proc.stderr!.on('data', (b: Buffer) => (errors += b.toString().slice(0, 4000)))
  const messages: any[] = []
  proc.on('message', (m) => messages.push(m))
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((done) =>
    proc.once('close', (code, signal) => done([code, signal])),
  )
  const reached = async (what: (m: any) => boolean, timeout = 30000) => {
    const end = Date.now() + timeout
    while (!messages.some(what)) {
      if (Date.now() > end) throw new Error(`child did not report: ${errors}`)
      await sleep(20)
    }
  }
  return { proc, closed, reached, errors: () => errors }
}
const fresh = (f: PurgeFixture) => () => f.owner
async function reconcile(f: PurgeFixture, store: Store = f.store) {
  const review = await previewRecordingPurgeReconcile(store, fresh(f), {})
  return {
    review,
    receipt: await confirmRecordingPurgeReconcile(store, fresh(f), review.id, {
      digest: review.digest,
      acknowledge: true,
    }),
  }
}
const operations = (store: Store) =>
  store.all(
    'SELECT o.id,o.action,p.state FROM recording_purge_operations o JOIN recording_purge_progress p ON p.operation_id=o.id ORDER BY o.created_at,o.id',
  )

const POINTS = [
  // [point, recording state after reconcile, exclusive assets still published, operation state]
  ['claimed', 'hidden', 2, 'not-moved'],
  ['journal', 'hidden', 2, 'not-moved'],
  ['intent', 'hidden', 2, 'not-moved'],
  ['moved', 'purged', 1, 'partial'],
  ['reported', 'purged', 1, 'unknown'],
  ['receipt', 'purged', 1, 'partial'],
] as const

for (const [crash, state, present, outcome] of POINTS)
  test(`SIGKILL at ${crash}: reconciliation records only what is observed, never repeats an effect`, async (t) => {
    const f = await purgeFixture(t)
    await f.prepare('A')
    const native = f.native()
    const review = (await f.review('A')).body
    const c = child(f, review, crash)
    const [, signal] = await c.closed
    assert.equal(signal, 'SIGKILL', c.errors())
    // Interrupted: nothing moves until an explicit reconciliation; new removals refuse.
    const status = recordingPurgeStatus(f.store, fresh(f))
    assert.equal(status.reconcile.required, true)
    assert.ok(
      status.reconcile.reasons.includes('interrupted') ||
        status.reconcile.reasons.includes('owners'),
    )
    assert.equal((await f.purgeStatus('A')).canPurge, false)
    const first = await reconcile(f)
    assert.equal(first.receipt.reconciled, 1)
    const [op] = operations(f.store)
    assert.equal(op.state, outcome, crash)
    assert.equal((await f.status('A')).state, state, crash)
    const published = async () =>
      ((await exists(f.assetPath(f.hashes.exclusive))) ? 1 : 0) +
      ((await exists(f.assetPath(f.hashes.key))) ? 1 : 0)
    assert.equal(await published(), present, crash)
    assert.ok(await exists(f.assetPath(f.hashes.shared)), 'shared media is never touched')
    assert.equal(f.native(), native, 'history rows are unchanged')
    // The dead owners stay protective until their lease expires; then they are retired.
    assert.ok(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n > 0)
    f.store.run('UPDATE media_claims SET lease_until=1')
    await reconcile(f)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
    assert.equal(recordingPurgeStatus(f.store, fresh(f)).reconcile.required, false)
    if (outcome === 'unknown') {
      // A lost report is unknown forever; continuation never retries it.
      assert.equal((await f.purge(`operations/${op.id}`)).body.counts.unknown, 1)
    }
    if (outcome === 'partial') {
      const next = await f.purge('continue-previews', 'POST', { operationId: op.id })
      assert.equal(next.status, 201, next.text)
      const done = await f.confirm('continue', next.body)
      assert.equal(done.status, 200, done.text)
      await recordingPurgeIdle(f.store)
      assert.equal((await f.purge(`operations/${done.body.operation.id}`)).body.state, 'purged')
      assert.equal(await published(), 0)
      assert.equal((await f.lifecycleTree()).filter((n) => n.endsWith('/main')).length, 0)
    }
    if (state === 'hidden') {
      // Nothing was removed: the exact prior hide owns the media and recovery works.
      const s = await f.status('A')
      assert.equal(s.canRecover, true, JSON.stringify(s.recoverReasons))
    }
  })

test('a paused (SIGSTOP) removal keeps archive exclusion; backups and reconciliation refuse until it resumes', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A')
  const review = (await f.review('A')).body
  const c = child(f, review, 'intent', 'stop')
  t.after(() => {
    c.proc.kill('SIGKILL')
  })
  await c.reached((m) => m.at === 'intent')
  await sleep(100)
  await assert.rejects(
    previewRecordingPurgeReconcile(f.store, fresh(f), {}),
    (e: any) => e.status === 409,
  )
  await assert.rejects(
    createBackup({
      database: f.path,
      recordingsRoot: f.recordingsRoot,
      destination: join(f.root, 'busy-backup'),
    }),
    /backed up or maintained/,
  )
  // Unrelated recordings keep playing through tracked viewers meanwhile.
  const viewer = await f.call(`recordings/${f.ids.B}/viewer`, 'POST', {})
  assert.equal(viewer.status, 201)
  await f.call(`recordings/${f.ids.B}/viewer/${viewer.body.id}`, 'DELETE', {})
  c.proc.kill('SIGCONT')
  const [code] = await c.closed
  assert.equal(code, 0, c.errors())
  assert.equal(operations(f.store)[0].state, 'purged')
  assert.equal(await exists(f.assetPath(f.hashes.exclusive)), false)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
})

test('an orphaned helper that inherited fd 3 keeps archive exclusion after its parent is killed', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A')
  // A stand-in helper speaking the move protocol: after permission it only
  // waits (holding the inherited fd 3) and touches no media.
  const dir = await realpath(f.root)
  const marker = join(dir, 'orphan-go'),
    gone = join(dir, 'orphan-exit'),
    helper = join(dir, 'orphan-helper.sh')
  await writeFile(
    helper,
    `#!/bin/sh\nprintf '{"contract":"lantern.media-move","version":1,"stage":"ready"}\\n'\nread go\n: > ${marker}\n/usr/bin/sleep 2\n: > ${gone}\nexit 1\n`,
  )
  await chmod(helper, 0o700)
  const review = (await f.review('A')).body
  const c = child(f, review, 'never', 'kill', helper)
  const end = Date.now() + 20000
  while (!(await exists(marker))) {
    if (Date.now() > end) throw new Error(c.errors())
    await sleep(20)
  }
  c.proc.kill('SIGKILL')
  await c.closed
  assert.equal(await exists(gone), false, 'the helper outlives its parent')
  const archiveId = f.store.one(
    "SELECT value FROM settings WHERE key='recording_storage_id'",
  )!.value
  assert.throws(
    () => new RecordingArchiveLock(f.recordingsRoot, archiveId, 'backup'),
    /backed up or maintained/,
  )
  await assert.rejects(
    previewRecordingPurgeReconcile(f.store, fresh(f), {}),
    (e: any) => e.status === 409,
  )
  while (!(await exists(gone))) await sleep(50)
  await sleep(200)
  const { receipt } = await reconcile(f)
  assert.equal(receipt.reconciled, 1)
  assert.equal(operations(f.store)[0].state, 'not-moved')
  assert.equal((await f.status('A')).state, 'hidden')
  assert.ok((await readFile(f.assetPath(f.hashes.exclusive))).equals(f.bytes.exclusive))
})

test('Store close mid-removal leaves protective owners; another process reconciles truthfully', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A')
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * 24 * 3600 * 1000,
    replyWaitMs: 100,
    point: (name) => {
      if (name === 'intent') f.store.close()
    },
  })
  const review = (await f.review('A')).body
  await f.confirm('purge', review)
  await recordingPurgeIdle(f.store)
  const second = new Store(f.path, { demo: false })
  t.after(() => second.close())
  second.options.recordingsRoot = f.recordingsRoot
  second.options.mediaFilesystemHelper = f.store.options.mediaFilesystemHelper
  // Release after close is refused: the rows stay protective.
  assert.ok(second.one('SELECT COUNT(*) n FROM media_claims')!.n > 0)
  assert.equal(recordingPurgeStatus(second, fresh(f)).reconcile.required, true)
  second.run('UPDATE media_claims SET lease_until=1')
  await reconcile(f, second)
  assert.equal(operations(second)[0].state, 'not-moved')
  assert.equal(second.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  assert.ok(await exists(f.assetPath(f.hashes.exclusive)))
})

test('restores before and after a removal: no resurrection, explicit adoption, repeatable and self-consistent', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A')
  const beforeBackup = await createBackup({
    database: f.path,
    recordingsRoot: f.recordingsRoot,
    destination: join(f.root, 'backup-before'),
  })
  const { operation } = await f.removeAll('A')
  assert.equal(operation.state, 'purged')
  const afterBackup = await createBackup({
    database: f.path,
    recordingsRoot: f.recordingsRoot,
    destination: join(f.root, 'backup-after'),
  })
  const manifest = await verifyBackup(afterBackup.destination)
  assert.equal(manifest.format, 'lantern-backup-v2')
  // 1. The pre-removal database restored over the current (live) archive.
  for (const round of [1, 2]) {
    const restored = await restoreBackup({
      source: beforeBackup.destination,
      destination: join(f.root, `restored-before-${round}`),
    })
    const store = new Store(restored.database, { demo: false })
    t.after(() => store.close())
    store.options.recordingsRoot = f.recordingsRoot
    store.options.mediaFilesystemHelper = f.store.options.mediaFilesystemHelper
    const life = recordingLifecycleRecording(store, fresh(f), f.ids.A)
    assert.equal(life.state, 'hidden')
    assert.deepEqual(
      life.recoverReasons,
      ['reconcile-required'],
      'no resurrection before reconciliation',
    )
    assert.throws(
      () =>
        previewRecordingRecovery(store, fresh(f), {
          operationId: life.operationId,
          items: [{ id: f.ids.A, revision: life.revision }],
        }),
      (e: any) => e.status === 409,
    )
    const status = recordingPurgeStatus(store, fresh(f))
    assert.deepEqual(status.reconcile.reasons, ['restored'])
    const { review, receipt } = await reconcile(f, store)
    assert.equal(receipt.reconciled, 1)
    assert.ok(review.findings.some((line: string) => /does not know/.test(line)))
    assert.equal(recordingLifecycleRecording(store, fresh(f), f.ids.A).state, 'purged')
    const adopted = operations(store)
    assert.deepEqual(
      adopted.map((o: any) => [o.id, o.action, o.state]),
      [[operation.id, 'adopted', 'purged']],
    )
    await assert.rejects(
      previewRecordingPurgeReconcile(store, fresh(f), {}),
      /Nothing needs reconciliation/,
    )
    // No bytes came back, and nothing was removed again.
    assert.equal(await exists(f.assetPath(f.hashes.exclusive)), false)
    assert.ok(await exists(f.assetPath(f.hashes.shared)))
    recordingStorage(store)
  }
  // 2. A fresh restore into its own archive is self-consistent: A is hidden and recoverable.
  const separate = await restoreBackup({
    source: beforeBackup.destination,
    destination: join(f.root, 'restored-separate'),
  })
  const own = new Store(separate.database, { demo: false })
  t.after(() => own.close())
  own.options.recordingsRoot = separate.recordingsRoot!
  own.options.mediaFilesystemHelper = f.store.options.mediaFilesystemHelper
  const { receipt } = await reconcile(f, own)
  assert.equal(receipt.reconciled, 0)
  const life = recordingLifecycleRecording(own, fresh(f), f.ids.A)
  assert.equal(life.canRecover, true, JSON.stringify(life.recoverReasons))
  assert.ok(
    (await readFile(join(separate.recordingsRoot!, 'assets', f.hashes.exclusive + '.bin'))).equals(
      f.bytes.exclusive,
    ),
  )
  // 3. The post-removal backup keeps the purged state and history, without removed bytes.
  const after = await restoreBackup({
    source: afterBackup.destination,
    destination: join(f.root, 'restored-after'),
  })
  const later = new Store(after.database, { demo: false })
  t.after(() => later.close())
  later.options.recordingsRoot = after.recordingsRoot!
  assert.equal(recordingLifecycleRecording(later, fresh(f), f.ids.A).state, 'purged')
  assert.equal(
    await exists(join(after.recordingsRoot!, 'assets', f.hashes.exclusive + '.bin')),
    false,
  )
  assert.equal(operations(later)[0].state, 'purged')
  await reconcile(f, later)
  assert.equal(
    recordingPurgeStatus(later, fresh(f)).policy.state,
    'off',
    'restore turns removal off',
  )
  // The inline CLI restore block is exactly the module's restore contract.
  const { RECORDING_PURGE_RESTORE_SQL, RECORDING_PURGE_RESTORED_MARKER_SQL } =
    await import('../src/server/recording-purge.ts')
  const source = await readFile(resolve(import.meta.dirname, '../src/server/operations.ts'), 'utf8')
  for (const sql of [...RECORDING_PURGE_RESTORE_SQL, RECORDING_PURGE_RESTORED_MARKER_SQL])
    assert.equal(source.includes(sql), true, sql)
})
