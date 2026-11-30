/**
 * Reviewed return of staged recording media across real process death, a
 * paused process, Store close, a database write fault, a real orphaned native
 * `move-v1` helper holding the inherited archive lock, a racing second
 * process, and backup/restore over the live and separate archives
 * (docs/recording-purge-return.md). Every child is a real second Lantern
 * process on the same on-disk SQLite; the helper is the real compiled one.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store } from '../src/server/store.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import {
  confirmRecordingPurgeReconcile,
  previewRecordingPurgeReconcile,
  recordingPurgeIdle,
  recordingPurgeRecording,
  recordingPurgeStatus,
  setRecordingPurgeTestHooks,
} from '../src/server/recording-purge.ts'
import {
  confirmRecordingPurgeReturn,
  previewRecordingPurgeReturn,
  recordingPurgeReturn,
} from '../src/server/recording-purge-return.ts'
import {
  confirmRecordingReview,
  previewRecordingRecovery,
  recordingLifecycleRecording,
  recordingLifecycleStatus,
} from '../src/server/recording-lifecycle.ts'
import { RecordingArchiveLock } from '../src/server/recording-archive-lock.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { returnFixture, type ReturnFixture } from './helpers/recording-purge-return.ts'
import { DAY } from './helpers/recording-purge.ts'

after(releaseHelper)
const CHILD = resolve(import.meta.dirname, 'helpers/recording-purge-return-child.mts')
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const fresh = (f: ReturnFixture) => () => f.owner

function child(
  f: ReturnFixture,
  review: { id: string; digest: string },
  crash: string,
  mode: 'kill' | 'stop' | 'linger' = 'kill',
) {
  const proc = fork(
    CHILD,
    [
      f.path,
      f.recordingsRoot,
      f.store.options.mediaFilesystemHelper!,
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
      await sleep(5)
    }
  }
  return { proc, closed, reached, messages, errors: () => errors }
}
async function reconcile(f: ReturnFixture, store: Store = f.store) {
  const review = await previewRecordingPurgeReconcile(store, fresh(f), {})
  const receipt = await confirmRecordingPurgeReconcile(store, fresh(f), review.id, {
    digest: review.digest,
    acknowledge: true,
  })
  return { review, receipt }
}
async function giveBack(f: ReturnFixture, store: Store, operationId: string) {
  const review = await previewRecordingPurgeReturn(store, fresh(f), { operationId })
  const receipt = await confirmRecordingPurgeReturn(store, fresh(f), review.id, {
    digest: review.digest,
    acknowledge: true,
  })
  await recordingPurgeIdle(store)
  return recordingPurgeReturn(store, fresh(f), receipt.return.id)
}
async function recover(f: ReturnFixture, store: Store) {
  const life = recordingLifecycleRecording(store, fresh(f), f.ids.A)
  const review = previewRecordingRecovery(store, fresh(f), {
    operationId: life.operationId,
    items: [{ id: f.ids.A, revision: life.revision }],
  })
  await confirmRecordingReview(store, fresh(f), 'recover', review.id, {
    digest: review.digest,
    acknowledge: true,
  })
  return recordingLifecycleRecording(store, fresh(f), f.ids.A).state
}
const returnState = (store: Store) =>
  store
    .all('SELECT p.state FROM recording_purge_return_progress p ORDER BY p.updated_at')
    .map((r) => r.state)

const POINTS = [
  // [boundary, recording state after reconcile, return state]
  ['return-claimed', 'purged', 'not-returned'],
  ['return-journal', 'purged', 'not-returned'],
  ['return-intent', 'purged', 'not-returned'],
  ['return-moved', 'hidden', 'returned'],
  ['return-receipt', 'hidden', 'returned'],
] as const

for (const [crash, state, outcome] of POINTS)
  test(`SIGKILL at ${crash}: reconciliation records only what is observed and repeats nothing`, async (t) => {
    const f = await returnFixture(t)
    await f.prepare('A')
    const before = await f.published()
    const op = await f.stage('keep', 'A')
    const staged = await f.privateFiles()
    const review = (await f.returnReview(op.id)).body
    const c = child(f, review, crash)
    const [, signal] = await c.closed
    assert.equal(signal, 'SIGKILL', c.errors())
    const status = recordingPurgeStatus(f.store, fresh(f))
    assert.equal(status.reconcile.required, true)
    // No new action until reconciliation; the advisory offer says why.
    const offer = recordingPurgeRecording(f.store, fresh(f), f.ids.A).return
    assert.equal(offer?.canReview, false)
    await assert.rejects(
      previewRecordingPurgeReturn(f.store, fresh(f), { operationId: op.id }),
      (e: any) => e.status === 409,
    )
    // A backup now carries the running return; its restore marks it interrupted.
    const backup = await createBackup({
      database: f.path,
      recordingsRoot: f.recordingsRoot,
      destination: join(f.root, 'backup-crash'),
    })
    // The metadata-only expired-claim path never settles these filesystem owners.
    const live = () =>
      f.store.one(
        'SELECT COUNT(*) n FROM media_claims c JOIN recording_purge_claims p ON p.claim_id=c.id AND p.owner=c.owner',
      )!.n
    const claims = live()
    assert.ok(claims > 0, 'the dead return still owns its recording')
    f.store.run('UPDATE media_claims SET lease_until=1')
    recordingLifecycleStatus(f.store, fresh(f))
    assert.equal(live(), claims)
    const { review: rv } = await reconcile(f)
    assert.ok(rv.findings.some((line: string) => /interrupted return/.test(line)))
    assert.equal((await f.status('A')).state, state)
    assert.deepEqual(returnState(f.store), [outcome])
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
    if (state === 'hidden') {
      assert.deepEqual(await f.published(), before, 'exactly the original inode, once')
      assert.deepEqual(await f.privateFiles(), {})
    } else {
      assert.deepEqual(await f.privateFiles(), staged, 'never moved, never removed')
      assert.equal((await f.giveBack(op.id)).result.state, 'returned')
      assert.deepEqual(await f.published(), before)
    }
    await f.recover('A')
    assert.equal((await f.status('A')).state, 'available')
    // The restored copy of that moment: the running return is interrupted, never trusted.
    const restored = await restoreBackup({
      source: backup.destination,
      destination: join(f.root, 'restored-crash'),
    })
    const store = new Store(restored.database, { demo: false })
    t.after(() => store.close())
    assert.deepEqual(
      store.all('SELECT state FROM recording_purge_return_progress').map((r) => r.state),
      ['interrupted'],
    )
  })

test('SIGSTOP pauses a return holding the archive; nothing proceeds until it is gone and reconciled', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  const op = await f.stage('keep', 'A')
  const staged = await f.privateFiles()
  const review = (await f.returnReview(op.id)).body
  const c = child(f, review, 'return-intent', 'stop')
  await c.reached((m) => m.at === 'return-intent')
  await sleep(200)
  const archive = f.store.one("SELECT value FROM settings WHERE key='recording_storage_id'")!.value
  assert.throws(
    () => new RecordingArchiveLock(f.recordingsRoot, archive, 'backup'),
    /busy|backed up/,
  )
  await assert.rejects(
    previewRecordingPurgeReconcile(f.store, fresh(f), {}),
    (e: any) => e.status === 409,
  )
  await assert.rejects(
    previewRecordingPurgeReturn(f.store, fresh(f), { operationId: op.id }),
    (e: any) => e.status === 409,
  )
  c.proc.kill('SIGKILL')
  await c.closed
  f.store.run('UPDATE media_claims SET lease_until=1')
  await reconcile(f)
  assert.deepEqual(returnState(f.store), ['not-returned'])
  assert.deepEqual(await f.privateFiles(), staged)
  assert.equal((await f.giveBack(op.id)).result.state, 'returned')
})

test('Store close mid-return leaves protective owners; another connection reconciles and completes', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  const op = await f.stage('keep', 'A')
  const review = (await f.returnReview(op.id)).body
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * DAY,
    replyWaitMs: 100,
    point: (name) => {
      if (name === 'return-intent') f.store.close()
    },
  })
  await f.returnConfirm(review)
  await recordingPurgeIdle(f.store)
  const second = new Store(f.path, { demo: false })
  t.after(() => second.close())
  second.options.recordingsRoot = f.recordingsRoot
  second.options.mediaFilesystemHelper = f.store.options.mediaFilesystemHelper
  assert.ok(second.one('SELECT COUNT(*) n FROM media_claims')!.n > 0)
  assert.equal(recordingPurgeStatus(second, fresh(f)).reconcile.required, true)
  second.run('UPDATE media_claims SET lease_until=1')
  await reconcile(f, second)
  assert.deepEqual(returnState(second), ['not-returned'])
  assert.equal(second.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  assert.equal((await giveBack(f, second, op.id)).state, 'returned')
  assert.equal(await recover(f, second), 'available')
})

test('a database write fault after a real move leaves the return interrupted; reconciliation adopts the observed move', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  const before = await f.published()
  const op = await f.stage('keep', 'A')
  const review = (await f.returnReview(op.id)).body
  let holderClosed: Promise<unknown[]> | undefined
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * DAY,
    replyWaitMs: 100,
    point: async (name) => {
      if (name !== 'return-receipt' || holderClosed) return
      const holder = spawn(
        process.execPath,
        [
          '-e',
          "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);db.exec('BEGIN IMMEDIATE');process.stdout.write('locked\\n');setTimeout(()=>{db.exec('COMMIT');db.close()},6500)",
          f.path,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      )
      holderClosed = once(holder, 'close')
      await new Promise<void>((r) =>
        holder.stdout.on('data', (b: Buffer) => b.toString().includes('locked') && r()),
      )
    },
  })
  await f.returnConfirm(review)
  await recordingPurgeIdle(f.store)
  assert.ok(holderClosed)
  await holderClosed
  assert.deepEqual(returnState(f.store), ['interrupted'])
  assert.equal((await f.status('A')).state, 'purged', 'no false availability')
  assert.equal(recordingPurgeStatus(f.store, fresh(f)).reconcile.required, true)
  f.store.run('UPDATE media_claims SET lease_until=1')
  await reconcile(f)
  assert.deepEqual(returnState(f.store), ['returned'])
  assert.equal((await f.status('A')).state, 'hidden')
  assert.deepEqual(await f.published(), before, 'one move, never repeated')
  assert.deepEqual(await f.privateFiles(), {})
})

function childrenOf(pid: number) {
  const out: number[] = []
  try {
    for (const task of readdirSync(`/proc/${pid}/task`))
      for (const c of readFileSync(`/proc/${pid}/task/${task}/children`, 'utf8')
        .trim()
        .split(/\s+/))
        if (c) out.push(Number(c))
  } catch {}
  return out
}
const cmdline = (pid: number) => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
  } catch {
    return []
  }
}

test(
  'a real orphaned move-v1 helper keeps archive exclusion; reconciliation records only what it observes',
  { timeout: 120000 },
  async (t) => {
    const f = await returnFixture(t)
    await f.prepare('A')
    const before = await f.published()
    const op = await f.stage('keep', 'A')
    const staged = await f.privateFiles()
    const review = (await f.returnReview(op.id)).body
    const c = child(f, review, 'return-intent', 'linger')
    await c.reached((m) => m.at === 'return-intent')
    let helper = 0
    const until = Date.now() + 8000
    while (!helper && Date.now() < until)
      for (const pid of childrenOf(c.proc.pid!))
        if (cmdline(pid).includes('move-v1')) {
          process.kill(pid, 'SIGSTOP')
          helper = pid
          break
        }
    assert.ok(helper, 'caught the real helper')
    c.proc.kill('SIGKILL')
    await c.closed
    assert.equal(readlinkSync(`/proc/${helper}/fd/3`), join(f.recordingsRoot, '.owner'))
    const archive = f.store.one(
      "SELECT value FROM settings WHERE key='recording_storage_id'",
    )!.value
    for (const mode of ['backup', 'removal'] as const)
      assert.throws(
        () => new RecordingArchiveLock(f.recordingsRoot, archive, mode),
        (e: any) => e.code === 'busy',
      )
    await assert.rejects(
      previewRecordingPurgeReconcile(f.store, fresh(f), {}),
      (e: any) => e.status === 409,
    )
    // An unrelated recording still plays.
    const viewer = await f.call(`recordings/${f.ids.K}/viewer`, 'POST', {})
    assert.equal(viewer.status, 201, viewer.text)
    await f.call(`recordings/${f.ids.K}/viewer/${viewer.body.id}`, 'DELETE', {})
    // Lapsed leases and the metadata-only path never release the dead owner's claims.
    const claims = f.store.one('SELECT COUNT(*) n FROM media_claims')!.n
    f.store.run('UPDATE media_claims SET lease_until=1')
    recordingLifecycleStatus(f.store, fresh(f))
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, claims)
    process.kill(helper, 'SIGCONT')
    const gone = Date.now() + 20000
    while (existsSync(`/proc/${helper}`) && Date.now() < gone) {
      try {
        if (readFileSync(`/proc/${helper}/stat`, 'utf8').split(') ')[1]?.startsWith('Z')) break
      } catch {}
      await sleep(20)
    }
    await sleep(200)
    await reconcile(f)
    const state = (await f.status('A')).state
    const [returned] = returnState(f.store)
    console.log(JSON.stringify({ orphan: helper > 0, returned, state }))
    // Either the permitted move completed (observed exact inode) or it never started.
    if (returned === 'returned') {
      assert.equal(state, 'hidden')
      assert.deepEqual(await f.published(), before)
    } else {
      assert.equal(returned, 'not-returned')
      assert.equal(state, 'purged')
      assert.deepEqual(await f.privateFiles(), staged)
      assert.equal((await f.giveBack(op.id)).result.state, 'returned')
      assert.deepEqual(await f.published(), before)
    }
    assert.ok(await exists(f.assetPath(f.hashes.exclusive)))
  },
)

test('two processes racing one confirmation apply it once', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  const op = await f.stage('keep', 'A')
  const review = (await f.returnReview(op.id)).body
  const c = child(f, review, 'none')
  const [mine] = await Promise.allSettled([f.returnConfirm(review)])
  await c.closed
  await recordingPurgeIdle(f.store)
  const theirs = c.messages.find((m) => 'done' in m || 'error' in m)
  const applied =
    (mine.status === 'fulfilled' && mine.value.status === 200 && !mine.value.body.replayed
      ? 1
      : 0) + (theirs && 'done' in theirs && !theirs.replayed ? 1 : 0)
  assert.equal(applied, 1, JSON.stringify([mine, theirs]))
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_purge_returns')!.n, 1)
  const again = await f.returnConfirm(review)
  assert.deepEqual(
    [again.status, again.body.replayed, again.body.return.state],
    [200, true, 'returned'],
  )
  assert.equal((await f.status('A')).state, 'hidden')
})

test(
  'backups before hide, after hide, after staging and after return; restored over the live and separate archives',
  { timeout: 180000 },
  async (t) => {
    const f = await returnFixture(t)
    const backup = (name: string) =>
      createBackup({
        database: f.path,
        recordingsRoot: f.recordingsRoot,
        destination: join(f.root, `backup-${name}`),
      })
    const preHide = await backup('pre-hide')
    await f.prepare('A')
    const hidden = await backup('hidden')
    const op = await f.stage('keep', 'A')
    // An unconfirmed return review is never carried through a restore.
    assert.equal((await f.returnReview(op.id)).status, 201)
    const staged = await backup('staged')
    await f.giveBack(op.id)
    const returned = await backup('returned')
    const live = await f.published()
    const open = async (source: string, name: string, archive?: 'own') => {
      const r = await restoreBackup({ source, destination: join(f.root, `restored-${name}`) })
      const store = new Store(r.database, { demo: false })
      t.after(() => store.close())
      store.options.recordingsRoot = archive === 'own' ? r.recordingsRoot! : f.recordingsRoot
      store.options.mediaFilesystemHelper = f.store.options.mediaFilesystemHelper
      return { store, root: r.recordingsRoot!, database: r.database }
    }
    const state = (store: Store) => recordingLifecycleRecording(store, fresh(f), f.ids.A).state
    // Over the live archive (repeatable, no loop).
    const expected = {
      returned: 'hidden',
      staged: 'hidden',
      hidden: 'hidden',
      'pre-hide': 'available',
    }
    for (const [name, source] of [
      ['returned', returned],
      ['staged', staged],
      ['hidden', hidden],
      ['pre-hide', preHide],
    ] as const) {
      const { store, database } = await open(source.destination, name)
      assert.equal(
        store.one(
          'SELECT COUNT(*) n FROM sqlite_master WHERE name=?',
          'recording_purge_return_reviews',
        )!.n &&
          store.one(
            'SELECT COUNT(*) n FROM recording_purge_return_reviews WHERE confirmed_at IS NULL',
          )!.n,
        0,
      )
      const { review } = await reconcile(f, store)
      if (name !== 'returned')
        assert.ok(
          review.findings.some((l: string) => /return/.test(l)),
          JSON.stringify(review.findings),
        )
      assert.equal(state(store), expected[name], name)
      await assert.rejects(
        previewRecordingPurgeReconcile(store, fresh(f), {}),
        /Nothing needs reconciliation/,
      )
      assert.ok(
        store
          .all('SELECT state FROM recording_purge_return_progress')
          .every((r) => r.state === 'returned'),
        name,
      )
      if (expected[name] === 'hidden') assert.equal(await recover(f, store), 'available')
      // Every byte the restored database now needs is present: a backup succeeds.
      await createBackup({
        database,
        recordingsRoot: f.recordingsRoot,
        destination: join(f.root, `backup-after-${name}`),
      }).catch((e) => assert.fail(`${name}: ${e.message}`))
      assert.deepEqual(await f.published(), live, `${name}: no byte added, moved or removed`)
    }
    // A separate archive restored from the staged backup has no private media: nothing returns.
    {
      const { store, root } = await open(staged.destination, 'staged-own', 'own')
      await reconcile(f, store)
      assert.equal(state(store), 'purged')
      await assert.rejects(
        previewRecordingPurgeReturn(store, fresh(f), { operationId: op.id }),
        (e: any) => e.status === 409 && /could not be confirmed or was missing/.test(e.message),
      )
      assert.equal(await exists(join(root, 'assets', f.hashes.exclusive + '.bin')), false)
    }
    // A separate archive restored after the return is self-consistent and recoverable.
    {
      const { store, root } = await open(returned.destination, 'returned-own', 'own')
      await reconcile(f, store)
      assert.equal(state(store), 'hidden')
      assert.equal(await recover(f, store), 'available')
      assert.ok(
        (await readFile(join(root, 'assets', f.hashes.exclusive + '.bin'))).equals(
          f.bytes.exclusive,
        ),
      )
    }
    // The inline CLI restore block is exactly the module's restore contract.
    const { RECORDING_PURGE_RETURN_RESTORE_SQL } =
      await import('../src/server/recording-purge-return.ts')
    const source = await readFile(
      resolve(import.meta.dirname, '../src/server/operations.ts'),
      'utf8',
    )
    for (const sql of RECORDING_PURGE_RETURN_RESTORE_SQL)
      assert.equal(source.includes(sql), true, sql)
  },
)
