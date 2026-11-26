/**
 * Reviewed library-retention batches through the existing library quarantine
 * (docs/library-retention.md): the real compiled move helper, generated media,
 * on-disk SQLite, separate writer processes holding the write lock during the
 * quarantine's own claim, crash points around the effect, exact replays,
 * partial outcomes, recovery and restore. No second filesystem path exists.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { link } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  DAY,
  libraryRetentionFixture,
  type LibraryRetentionFixture,
} from './helpers/library-retention.ts'
import { decodedFrames, releaseHelper, sha256 } from './helpers/library-quarantine.ts'
import { Store, digest } from '../src/server/store.ts'
import { setQuarantineFaultHook } from '../src/server/media-quarantine.ts'
import { restoreQuarantineState } from '../src/server/media-quarantine-state.ts'
import {
  disableRestoredLibraryRetention,
  setLibraryRetentionTestHooks,
} from '../src/server/library-retention.ts'

after(releaseHelper)

const HISTORY = ['progress', 'media_version_progress', 'viewing_sessions', 'files', 'titles']
const history = (f: LibraryRetentionFixture) =>
  Object.fromEntries(
    HISTORY.map((table) => [
      table,
      digest(
        JSON.stringify(
          f.store
            .all(`SELECT * FROM ${table} ORDER BY rowid`)
            .map(({ present: _present, ...row }) => row),
        ),
      ),
    ]),
  )
async function ready(f: LibraryRetentionFixture, names: string[]) {
  for (const name of names) {
    await f.addFile(name)
    f.everyone(name)
  }
  await f.enableLifecycle()
  await f.configure(['films'], 30)
  const pass = await f.pass()
  assert.equal(pass.outcome, 'complete', JSON.stringify(pass))
  assert.deepEqual(await f.proposed(), names.map((n) => `file-${n}`).sort())
}
/** A separate process takes the write lock now, waits, runs `sql`, commits. */
function lockedWriteNow(f: LibraryRetentionFixture, sql: string, ms = 700) {
  const signal = join(f.root, `lock-${Date.now()}-${Math.random()}`)
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs');
const db=new DatabaseSync(${JSON.stringify(f.database)});db.exec('PRAGMA busy_timeout=5000');
db.exec('BEGIN IMMEDIATE');fs.writeFileSync(${JSON.stringify(signal)},'1');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${ms});
db.exec(${JSON.stringify(sql)});db.exec('COMMIT');db.close()`,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  )
  const closed = new Promise<number | null>((done) => child.once('close', done))
  const end = Date.now() + 10000
  while (!existsSync(signal)) {
    if (Date.now() > end) throw new Error('writer did not start')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  }
  return closed
}

test('end to end: proposal, full move review, one exact move, replay, history kept, exact recovery decodes, no reproposal', async (t) => {
  const f = await libraryRetentionFixture(t, { helper: true, video: true })
  await ready(f, ['alpha', 'beta'])
  const before = history(f)
  const bytes = await sha256(f.files.alpha.path)
  const review = f.ok(await f.review(['file-alpha']), 201)
  assert.deepEqual(
    review.quarantine.files.map((x: any) => x.id),
    ['file-alpha'],
  )
  assert.ok(review.quarantine.bytes > 0)
  assert.match(review.basis.join(' '), /more than 30 days ago/)
  assert.ok(!JSON.stringify(review).includes(f.root), 'no paths')
  // Nothing moved by reviewing.
  assert.ok(existsSync(f.files.alpha.path))
  const receipt = f.ok(await f.confirm(review))
  assert.equal(receipt.replayed, false)
  assert.equal(receipt.quarantine.currentState, 'quarantined')
  assert.equal(existsSync(f.files.alpha.path), false)
  assert.equal(
    f.store.one("SELECT state FROM media_file_availability WHERE file_id='file-alpha'")!.state,
    'quarantined',
  )
  // Exact replay: the stored receipt, no second operation.
  const replay = f.ok(await f.confirm(review))
  assert.equal(replay.replayed, true)
  assert.equal(replay.quarantine.operation.id, receipt.quarantine.operation.id)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 1)
  assert.deepEqual(history(f), before, 'catalogue and history are unchanged')
  const item = (await f.items()).find((i) => i.groupId === 'file-alpha')
  assert.equal(item.state, 'quarantined')
  assert.equal(item.operationId, receipt.quarantine.operation.id)
  // Exact recovery stays the separate existing review.
  const recovery = f.ok(
    await f.call('manage/media-lifecycle/recovery-previews', 'POST', {
      operationId: receipt.quarantine.operation.id,
    }),
    201,
  )
  f.ok(
    await f.call(`manage/media-lifecycle/recovery-previews/${recovery.id}/confirm`, 'POST', {
      digest: recovery.digest,
      acknowledge: true,
    }),
  )
  assert.equal(await sha256(f.files.alpha.path), bytes)
  assert.ok((await decodedFrames(f.files.alpha.path)) > 0, 'recovered media decodes')
  // Recovered files are never proposed again under the same revision.
  f.store.run("UPDATE library_retention_worker SET cursor_library=0,cursor_after=''")
  await f.pass()
  const again = (await f.items()).filter((i) => i.groupId === 'file-alpha')
  assert.deepEqual(
    again.map((i) => i.state),
    ['quarantined'],
  )
})

test('progress reset between review and confirm refuses; nothing moves and the group stays proposed', async (t) => {
  const f = await libraryRetentionFixture(t, { helper: true })
  await ready(f, ['alpha'])
  const review = f.ok(await f.review(['file-alpha']), 201)
  f.watch('viewer', 'alpha', Date.now() - 50 * DAY, { completed: false, position: 0, legacy: true })
  const refused = await f.confirm(review)
  assert.equal(refused.status, 409, refused.text)
  assert.ok(existsSync(f.files.alpha.path))
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 0)
  const state = f.ok(await f.ret(`reviews/${review.id}`))
  assert.equal(state.state, 'refused')
  assert.equal(
    f.store.one("SELECT kind FROM library_retention_decisions WHERE file_id='file-alpha'")!.kind,
    'proposed',
  )
})

test('a change committed during the quarantine claim’s own lock wait refuses; a demotion there pauses durably', async (t) => {
  const f = await libraryRetentionFixture(t, { helper: true })
  await ready(f, ['alpha', 'beta'])
  // Progress reset by another process exactly while the claim waits for the lock.
  let writer: Promise<number | null> | null = null
  setQuarantineFaultHook(f.store, (phase) => {
    if (phase === 'before-claim' && !writer)
      writer = lockedWriteNow(
        f,
        `UPDATE media_version_progress SET completed=0,position=1,progress_order=progress_order+1000 WHERE profile_id='viewer' AND file_id='file-alpha'`,
      )
  })
  const first = f.ok(await f.review(['file-alpha']), 201)
  const refused = await f.confirm(first)
  assert.equal(await writer, 0)
  assert.equal(refused.status, 409, refused.text)
  assert.ok(existsSync(f.files.alpha.path))
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 0)
  // Demotion of the confirming administrator inside the same window: the
  // refusal rolls back, the observed loss still pauses this revision.
  writer = null
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.guestAccount)
  setQuarantineFaultHook(f.store, (phase) => {
    if (phase === 'before-claim' && !writer)
      writer = lockedWriteNow(f, `UPDATE accounts SET age_limit=16 WHERE id='${f.ownerAccount}'`)
  })
  const second = f.ok(await f.review(['file-beta']), 201)
  const denied = await f.confirm(second)
  assert.equal(await writer, 0)
  assert.ok([403, 409].includes(denied.status), denied.text)
  assert.ok(existsSync(f.files.beta.path))
  const status = f.ok(await f.ret('status', 'GET', undefined, f.guest))
  assert.equal(status.policy.state, 'paused')
  assert.equal(status.policy.reason, 'administrator-changed')
  setQuarantineFaultHook(f.store)
})

test('eligibility lost after the first move stops further moves: the partial outcome stays truthful', async (t) => {
  const f = await libraryRetentionFixture(t, { helper: true })
  await f.addFile('alpha')
  const second = join(f.films, 'alpha-link.mp4')
  await link(f.files.alpha.path, second)
  await f.addFile('alpha-link', { path: second })
  f.store.run("UPDATE files SET title_id='title-alpha' WHERE id='file-alpha-link'")
  f.files['alpha-link'].titleId = 'title-alpha'
  f.files['alpha-link'].itemId = 'title-alpha'
  for (const p of [f.owner, 'viewer', f.guest]) {
    f.watch(p, 'alpha', Date.now() - 60 * DAY)
    f.watch(p, 'alpha-link', Date.now() - 60 * DAY)
  }
  await f.enableLifecycle()
  await f.configure(['films'], 30)
  await f.pass()
  const review = f.ok(await f.review(['file-alpha']), 201)
  assert.equal(review.quarantine.files.length, 2)
  let moved = 0
  setQuarantineFaultHook(f.store, (phase) => {
    if (phase === 'after-move' && ++moved === 1)
      // A keep added after the first entry moved: no further move is authorized.
      f.store.run("INSERT INTO watchlist VALUES ('viewer','title-alpha')")
  })
  const receipt = f.ok(await f.confirm(review))
  setQuarantineFaultHook(f.store)
  assert.equal(receipt.quarantine.currentState, 'partial')
  assert.equal(receipt.quarantine.operation.entries.moved, 1)
  // Never "nothing moved", and the group is decided (protectively), not reproposed.
  const item = (await f.items()).find((i) => i.groupId === 'file-alpha')
  assert.equal(item.state, 'quarantined')
})

test('concurrent exact confirms run one effect; crashes before and after the effect never repeat it', async (t) => {
  const f = await libraryRetentionFixture(t, { helper: true })
  await ready(f, ['alpha', 'beta', 'gamma'])
  // Concurrent exact confirmations.
  const review = f.ok(await f.review(['file-alpha']), 201)
  const [a, b] = await Promise.all([f.confirm(review), f.confirm(review)])
  assert.equal(a.status, 200, a.text)
  assert.equal(b.status, 200, b.text)
  assert.equal(a.body.quarantine.operation.id, b.body.quarantine.operation.id)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 1)
  // Crash after the attempt is durable but before any quarantine call.
  setLibraryRetentionTestHooks(f.store, {
    point: (name) => {
      if (name === 'attempt-recorded') throw new Error('simulated crash')
    },
  })
  const beta = f.ok(await f.review(['file-beta']), 201)
  const crashed = await f.confirm(beta)
  assert.equal(crashed.status, 500, crashed.text)
  assert.equal(f.ok(await f.ret(`reviews/${beta.id}`)).state, 'attempting')
  assert.ok(existsSync(f.files.beta.path))
  // Dismissal cannot take a group held by a live attempt.
  setLibraryRetentionTestHooks(f.store, {})
  const retried = f.ok(await f.confirm(beta))
  assert.equal(retried.quarantine.currentState, 'quarantined')
  // Crash after the effect returned but before settling: the read settles it
  // from the exact receipt; nothing runs twice.
  setLibraryRetentionTestHooks(f.store, {
    point: (name) => {
      if (name === 'effect-returned') throw new Error('simulated crash')
    },
  })
  const gamma = f.ok(await f.review(['file-gamma']), 201)
  assert.equal((await f.confirm(gamma)).status, 500)
  setLibraryRetentionTestHooks(f.store, {})
  const settled = f.ok(await f.ret(`reviews/${gamma.id}`))
  assert.equal(settled.confirmed, true)
  assert.equal(settled.receipt.quarantine.currentState, 'quarantined')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 3)
  // Receipts stay readable after retention is turned off.
  const off = f.ok(
    await f.ret('policy-previews', 'POST', {
      action: 'disable',
      expectedRevision: (await f.status()).policy.revision,
    }),
    201,
  )
  f.ok(
    await f.ret(`policy-previews/${off.id}/confirm`, 'POST', {
      digest: off.digest,
      acknowledge: true,
    }),
  )
  assert.equal(f.ok(await f.confirm(gamma)).replayed, true)
})

test('restore: before confirm abandons the review; after a confirmed move keeps the exact receipt; nothing is revived', async (t) => {
  const f = await libraryRetentionFixture(t, { helper: true })
  await ready(f, ['alpha', 'beta'])
  const moved = f.ok(await f.review(['file-alpha']), 201)
  f.ok(await f.confirm(moved))
  const unconfirmed = f.ok(await f.review(['file-beta']), 201)
  f.state.store.close()
  const db = new DatabaseSync(f.database)
  disableRestoredLibraryRetention(db)
  restoreQuarantineState(db)
  db.close()
  f.state.store = new Store(f.database, f.storeOptions as never)
  const status = await f.status()
  assert.equal(status.policy.state, 'off')
  assert.equal(status.policy.reason, 'restored')
  const receipt = f.ok(await f.confirm(moved))
  assert.equal(receipt.replayed, true)
  const refused = await f.confirm(unconfirmed)
  assert.equal(refused.status, 409, refused.text)
  assert.ok(existsSync(f.files.beta.path), 'no filesystem replay after restore')
  assert.equal(await f.pass().then((r) => r.outcome), 'off')
})
