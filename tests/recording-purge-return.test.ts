/**
 * Reviewed return of staged recording media (docs/recording-purge-return.md),
 * recording-purge review F5. Production handler, on-disk SQLite, a generated
 * archive and the real compiled native helper; stops are real (a permanent
 * keep, a read-only private item directory that the real purge-v1 refuses).
 * Every check asserts exact inodes and bytes: nothing deleted, nothing
 * overwritten, nothing beyond the intended media.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { lstat, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../src/server/store.ts'
import { active } from '../src/server/domain.ts'
import { recordingPurgeIdle, setRecordingPurgeTestHooks } from '../src/server/recording-purge.ts'
import {
  confirmRecordingPurgeReturn,
  previewRecordingPurgeReturn,
} from '../src/server/recording-purge-return.ts'
import { readPurgeJournal, purgePaths, PurgeLayoutError } from '../src/server/recording-purge-fs.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { returnFixture, type ReturnFixture } from './helpers/recording-purge-return.ts'
import { DAY } from './helpers/recording-purge.ts'

after(releaseHelper)
const sha = async (path: string) =>
  (await import('node:crypto'))
    .createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
const returns = (f: ReturnFixture) =>
  f.store.all(
    'SELECT r.id,r.action,p.state FROM recording_purge_returns r JOIN recording_purge_return_progress p ON p.return_id=r.id ORDER BY r.created_at,r.id',
  )

test('F5: a keep after the first move; a reviewed return then the existing recovery restore the exact bytes', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  const native = f.native()
  const before = await f.published()
  const op = await f.stage('keep', 'A')
  assert.equal(op.state, 'partial')
  assert.deepEqual([op.counts.removed, op.counts.staged, op.counts.retained], [0, 1, 1])
  assert.equal(op.canContinue, false, 'a keep makes continuation impossible; never offered')
  const continued = await f.purge('continue-previews', 'POST', { operationId: op.id })
  assert.equal(continued.status, 409)
  const purged = await f.status('A')
  assert.equal(purged.state, 'purged')
  assert.equal(purged.canRecover, false)
  const offer = (await f.purgeStatus('A')).return
  assert.deepEqual([offer.canReview, offer.reasons, offer.latest], [true, [], null])
  // Removal turned off first: a return never needs or enables it.
  await f.disablePurge()
  const policy = (await f.purge('status')).body.policy
  const lifecyclePolicy = (await f.life('status')).body.policy
  // Non-administrators get the uniform refusal before any body is read.
  for (const profile of [f.child.id, f.viewer, f.otherManager]) {
    const r = await f.purge('return-previews', 'POST', { operationId: op.id }, profile)
    assert.equal(r.status, 403, r.text)
    assert.equal(r.body.error, (await f.purge('status', 'GET', undefined, profile)).body.error)
  }
  assert.equal((await f.purge('return-previews?x=1', 'POST', { operationId: op.id })).status, 400)
  assert.equal(
    (await f.purge('return-previews', 'POST', { operationId: op.id, extra: 1 })).status,
    400,
  )
  const { review, receipt, result } = await f.giveBack(op.id)
  assert.deepEqual(review.counts, { move: 1, matching: 0, inPlace: 1, required: 4 })
  assert.match(review.explanation, /recover them separately/)
  for (const secret of [f.hashes.exclusive, f.hashes.key, f.recordingsRoot])
    assert.equal(JSON.stringify([review, receipt, result]).includes(secret), false)
  assert.equal(result.state, 'returned')
  assert.deepEqual(
    [result.counts.returned, result.counts.inPlace, result.counts.stillPrivate],
    [1, 1, 0],
  )
  // Exactly the original inodes and bytes are published again; no private bytes remain.
  assert.deepEqual(await f.published(), before)
  assert.deepEqual(await f.privateFiles(), {})
  // Hidden by the original hide, not available: recovery is separate.
  const hidden = await f.status('A')
  assert.equal(hidden.state, 'hidden')
  assert.equal(hidden.canRecover, true, JSON.stringify(hidden.recoverReasons))
  assert.equal((await f.call(`recordings/${f.ids.A}/viewer`, 'POST', {})).status, 409)
  assert.equal(f.native(), native, 'recording rows, history and progress are unchanged')
  assert.deepEqual((await f.purge('status')).body.policy, policy)
  assert.deepEqual((await f.life('status')).body.policy, lifecyclePolicy)
  const after = (await f.purge(`operations/${op.id}`)).body
  assert.equal(after.canContinue, false)
  assert.equal((await f.purge('continue-previews', 'POST', { operationId: op.id })).status, 409)
  // An exact repeat (lost reply) replays the same return with no second effect.
  const again = await f.returnConfirm(review)
  assert.equal(again.status, 200, again.text)
  assert.deepEqual([again.body.replayed, again.body.return.id], [true, receipt.return.id])
  assert.equal(returns(f).length, 1)
  assert.equal((await f.returnReview(op.id)).status, 409, 'not purged any more')
  // The existing explicit recovery makes it playable; the bytes are exact.
  await f.recover('A')
  assert.equal((await f.status('A')).state, 'available')
  const viewer = await f.call(`recordings/${f.ids.A}/viewer`, 'POST', {})
  assert.equal(viewer.status, 201, viewer.text)
  for (const key of ['exclusive', 'key', 'shared', 'init'] as const)
    assert.ok((await recordingStorage(f.store).get(f.hashes[key])).equals(f.bytes[key]))
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 1, 'only the viewer')
})

test('removed, missing or incomplete media never returns; another recording keeping bytes never revives one (F1)', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A', 'B', 'T')
  // B's removal is shared-only: it removed nothing.
  const b = await f.removeAll('B')
  assert.equal(b.operation.counts.candidates, 0)
  assert.equal((await f.purgeStatus('B')).return.canReview, true)
  await f.removeAll('T')
  const a = await f.removeAll('A')
  assert.equal(a.operation.counts.removed, 4, 'A removed the shared bytes B also needs')
  const before = await f.published()
  const refusedB = await f.returnReview(b.operation.id)
  assert.equal(refusedB.status, 409)
  assert.match(refusedB.body.error, /Not every media item/)
  const refusedA = await f.returnReview(a.operation.id)
  assert.equal(refusedA.status, 409)
  assert.match(refusedA.body.error, /already permanently removed/)
  assert.deepEqual((await f.purgeStatus('A')).return.reasons, ['removed'])
  assert.deepEqual(await f.published(), before)
  assert.equal(returns(f).length, 0)
  for (const key of ['A', 'B', 'T'] as const) assert.equal((await f.status(key)).state, 'purged')
})

test('shared, cross-role assets and a trim copy staged with zero removals return together', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A', 'B', 'T')
  const native = f.native()
  const before = await f.published()
  const op = await f.stage('readonly', 'A', 'B', 'T')
  assert.equal(op.counts.removed, 0)
  assert.equal(op.counts.staged, 4, 'payload, shared payload, init and key all staged')
  assert.equal(op.canContinue, true, 'without a keep, continuation stays possible')
  const { review, result } = await f.giveBack(op.id)
  assert.deepEqual(review.counts, { move: 4, matching: 0, inPlace: 0, required: 4 })
  assert.equal(result.state, 'returned')
  assert.deepEqual(await f.published(), before)
  assert.deepEqual(await f.privateFiles(), {})
  assert.equal((await f.purge(`operations/${op.id}`)).body.canContinue, false)
  for (const key of ['A', 'B', 'T'] as const) assert.equal((await f.status(key)).state, 'hidden')
  // Removal can be reviewed again: the return journal is known, not journal-ahead.
  const again = await f.review('A', 'B', 'T')
  assert.equal(again.status, 201, again.text)
  await f.recover('A', 'B', 'T')
  for (const key of ['A', 'B', 'T'] as const) {
    const viewer = await f.call(`recordings/${f.ids[key]}/viewer`, 'POST', {})
    assert.equal(viewer.status, 201, viewer.text)
    await f.call(`recordings/${f.ids[key]}/viewer/${viewer.body.id}`, 'DELETE', {})
  }
  assert.equal(f.native(), native)
})

test('a same-hash publisher recreated the bytes: verified matching, never overwritten; the private copy stays', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  await f.stage('keep', 'A')
  const op = (await f.purgeStatus('A')).purge
  const ticket = await f.storage.putHeld(f.bytes.exclusive, 'capture')
  ticket.release()
  const published = await f.published()
  const privately = await f.privateFiles()
  assert.equal(Object.keys(privately).length, 1)
  const { review, result } = await f.giveBack(op.id)
  assert.deepEqual([review.counts.move, review.counts.matching], [0, 1])
  assert.equal(result.state, 'returned')
  assert.deepEqual([result.counts.matching, result.counts.stillPrivate], [1, 1])
  assert.ok(result.counts.privateBytes > 0)
  assert.deepEqual(await f.published(), published, 'the publisher’s file is untouched')
  assert.deepEqual(await f.privateFiles(), privately, 'the extra private copy is preserved')
  assert.equal((await f.status('A')).state, 'hidden')
  await f.recover('A')
  assert.ok((await f.storage.get(f.hashes.exclusive)).equals(f.bytes.exclusive))
})

test('a different file at the destination is a conflict; arriving during the effect, no-clobber preserves it', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  await f.stage('keep', 'A')
  const op = (await f.purgeStatus('A')).purge
  const destination = f.assetPath(f.hashes.exclusive)
  const foreign = Buffer.from('a different file')
  await writeFile(destination, foreign, { mode: 0o600 })
  const privately = await f.privateFiles()
  const refused = await f.returnReview(op.id)
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /A different file already uses the place/)
  assert.ok((await readFile(destination)).equals(foreign))
  assert.deepEqual(await f.privateFiles(), privately)
  await unlink(destination)
  // Now it appears after the intent, just before the native move.
  const review = await f.returnReview(op.id)
  assert.equal(review.status, 201, review.text)
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * DAY,
    replyWaitMs: 10000,
    point: async (name) => {
      if (name === 'return-intent') await writeFile(destination, foreign, { mode: 0o600 })
    },
  })
  const done = await f.returnConfirm(review.body)
  assert.equal(done.status, 200, done.text)
  await recordingPurgeIdle(f.store)
  const result = (await f.purge(`returns/${done.body.return.id}`)).body
  assert.equal(result.state, 'not-returned')
  assert.equal(result.counts.conflict, 1)
  assert.ok((await readFile(destination)).equals(foreign), 'never overwritten')
  assert.deepEqual(await f.privateFiles(), privately, 'never moved or removed')
  assert.equal((await f.status('A')).state, 'purged')
  // Once the planted file is gone, a new review completes.
  await unlink(destination)
  setRecordingPurgeTestHooks(f.store, { clockOffset: 8 * DAY, replyWaitMs: 10000 })
  assert.equal((await f.giveBack(op.id)).result.state, 'returned')
  assert.equal((await f.status('A')).state, 'hidden')
})

test('a partly returned chain is never continued; a later review returns only what is still private', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  const before = await f.published()
  const op = await f.stage('readonly', 'A')
  assert.equal(op.counts.staged, 2)
  let planted = ''
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * DAY,
    replyWaitMs: 10000,
    point: async (name, detail) => {
      if (name !== 'return-moved' || planted) return
      // After the first real move, a different file takes the other item's place.
      const other = [f.hashes.exclusive, f.hashes.key].find((h) => h !== detail.hash)!
      planted = f.assetPath(other)
      await writeFile(planted, Buffer.from('a different file'), { mode: 0o600 })
    },
  })
  const first = await f.giveBack(op.id)
  assert.equal(first.result.state, 'not-returned')
  assert.deepEqual([first.result.counts.returned, first.result.counts.conflict], [1, 1])
  assert.equal((await f.status('A')).state, 'purged', 'incomplete: still unavailable')
  const chain = (await f.purge(`operations/${op.id}`)).body
  assert.equal(chain.canContinue, false, 'continuation would act on returned bytes')
  const continued = await f.purge('continue-previews', 'POST', { operationId: op.id })
  assert.equal(continued.status, 409, continued.text)
  await unlink(planted)
  setRecordingPurgeTestHooks(f.store, { clockOffset: 8 * DAY, replyWaitMs: 10000 })
  const second = await f.giveBack(op.id)
  assert.deepEqual(second.review.counts, { move: 1, matching: 0, inPlace: 1, required: 4 })
  assert.equal(second.result.state, 'returned')
  assert.deepEqual(await f.published(), before)
  assert.deepEqual(await f.privateFiles(), {})
  assert.equal((await f.status('A')).state, 'hidden')
})

test('a keep added during the return and removal off: the return completes and enables nothing', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  const op = await f.stage('readonly', 'A')
  assert.equal(op.counts.staged, 2)
  await f.disablePurge()
  const policy = (await f.purge('status')).body.policy
  let kept = false
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * DAY,
    replyWaitMs: 10000,
    point: async (name) => {
      if (name === 'return-intent' && !kept) {
        kept = true
        await f.keep('A')
      }
    },
  })
  const { result } = await f.giveBack(op.id)
  assert.equal(kept, true)
  assert.equal(result.state, 'returned')
  assert.equal(result.counts.returned, 2)
  const status = await f.purgeStatus('A')
  assert.equal(status.kept, true)
  assert.equal(status.state, 'hidden')
  assert.deepEqual((await f.purge('status')).body.policy, policy)
  await f.recover('A')
  assert.equal((await f.status('A')).state, 'available')
})

function holdWriteLock(path: string, sql: string, ms: number) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);db.exec('BEGIN IMMEDIATE');db.exec(process.argv[2]);process.stdout.write('locked\\n');setTimeout(()=>{db.exec('COMMIT');db.close();process.stdout.write('done\\n')},Number(process.argv[3]))`,
      path,
      sql,
      String(ms),
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const locked = new Promise<void>((resolve) =>
    child.stdout!.on('data', (b: Buffer) => b.toString().includes('locked') && resolve()),
  )
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  return { locked, closed }
}

for (const change of ['authority', 'source', 'revision'] as const)
  test(`a ${change} change committed by another process holding the SQL lock refuses after the wait`, async (t) => {
    const f = await returnFixture(t)
    await f.prepare('A')
    const op = await f.stage('keep', 'A')
    const review = (await f.returnReview(op.id)).body
    const before = [await f.published(), await f.privateFiles()]
    const sql =
      change === 'authority'
        ? `UPDATE accounts SET is_admin=0 WHERE id='${f.owner.accountId}'`
        : change === 'source'
          ? `UPDATE dvr_recordings SET master=master||'#' WHERE id='${f.ids.A}'`
          : `UPDATE dvr_recording_media SET revision=revision+1 WHERE recording_id='${f.ids.A}'`
    const holder = holdWriteLock(f.path, sql, 1500)
    await holder.locked
    const fresh = () => active(f.store, f.device)
    const started = Date.now()
    const error = await confirmRecordingPurgeReturn(f.store, fresh, review.id, {
      digest: review.digest,
      acknowledge: true,
    }).then(
      () => null,
      (e: any) => e,
    )
    const waited = Date.now() - started
    await holder.closed
    assert.ok(error, 'refused')
    // Refused by the recheck after waiting for the other process's write lock.
    assert.ok(waited >= 1000, `refused after ${waited} ms`)
    assert.equal(error.status, change === 'authority' ? 403 : 409, error.message)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_purge_returns')!.n, 0)
    assert.deepEqual([await f.published(), await f.privateFiles()], before)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  })

test('two connections racing one confirmation apply it once; later repeats replay exactly', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  const op = await f.stage('keep', 'A')
  const review = (await f.returnReview(op.id)).body
  const peer = new Store(f.path, { demo: false })
  t.after(() => peer.close())
  peer.options.recordingsRoot = f.recordingsRoot
  peer.options.mediaFilesystemHelper = f.store.options.mediaFilesystemHelper
  const fresh = () => f.owner
  const input = { digest: review.digest, acknowledge: true }
  const results = await Promise.allSettled([
    confirmRecordingPurgeReturn(f.store, fresh, review.id, input),
    confirmRecordingPurgeReturn(peer, fresh, review.id, input),
  ])
  await recordingPurgeIdle(f.store)
  await recordingPurgeIdle(peer)
  const applied = results.filter((r) => r.status === 'fulfilled' && !r.value.replayed)
  assert.equal(applied.length, 1, JSON.stringify(results))
  for (const r of results) if (r.status === 'rejected') assert.equal((r.reason as any).status, 409)
  const id = (applied[0] as PromiseFulfilledResult<any>).value.return.id
  for (const store of [f.store, peer]) {
    const again = await confirmRecordingPurgeReturn(store, fresh, review.id, input)
    assert.deepEqual([again.replayed, again.return.id, again.return.state], [true, id, 'returned'])
  }
  assert.equal(returns(f).length, 1)
  assert.equal((await f.status('A')).state, 'hidden')
  // The return journal is never read as a removal by the removal journal reader.
  await assert.rejects(
    readPurgeJournal(
      purgePaths(f.recordingsRoot),
      f.store.one("SELECT value FROM settings WHERE key='recording_storage_id'")!.value,
      id,
    ),
    (e) => e instanceof PurgeLayoutError,
  )
})

test('a stale review after the media moved refuses; nothing changes', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  const op = await f.stage('keep', 'A')
  const review = (await f.returnReview(op.id)).body
  // A same-hash publisher between review and confirm: the plan is no longer a move.
  const ticket = await f.storage.putHeld(f.bytes.exclusive, 'capture')
  ticket.release()
  const before = [await f.published(), await f.privateFiles()]
  const done = await f.returnConfirm(review)
  assert.equal(done.status, 409, done.text)
  assert.deepEqual([await f.published(), await f.privateFiles()], before)
  assert.equal(returns(f).length, 0)
  const fresh = () => f.owner
  const again = await previewRecordingPurgeReturn(f.store, fresh, { operationId: op.id })
  assert.equal(again.counts.matching, 1)
})

test('the returned name is the exact staged inode and usage counts no extra byte', async (t) => {
  const f = await returnFixture(t)
  await f.prepare('A')
  await f.stage('keep', 'A')
  const usage = (await recordingStorage(f.store).usage()).used
  const op = (await f.purgeStatus('A')).purge
  const slot = Object.keys(await f.privateFiles())[0]
  const inode = (await f.privateFiles())[slot][0]
  const { receipt } = await f.giveBack(op.id)
  const published = await f.published()
  assert.equal(published[f.hashes.exclusive + '.bin'][0], inode, 'the exact staged inode')
  assert.equal(
    published[f.hashes.exclusive + '.bin'][1],
    await sha(f.assetPath(f.hashes.exclusive)),
  )
  recordingStorage(f.store).invalidateUsage()
  // Only the return's own small journal is new; no media byte was added or copied.
  const journal = await lstat(
    join(f.recordingsRoot, 'lifecycle', 'journal', receipt.return.id + '.jsonl'),
  )
  assert.equal((await recordingStorage(f.store).usage()).used, usage + journal.blocks * 512)
})
