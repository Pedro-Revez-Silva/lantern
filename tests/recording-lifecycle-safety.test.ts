/**
 * Recording lifecycle ownership, cutover, cross-process and backup boundaries
 * (docs/recording-lifecycle.md). Production handler, on-disk SQLite, generated
 * archive bytes, a second Store connection and a real child process.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Store, id } from '../src/server/store.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { recordingMediaScope, ARCHIVE_MEDIA_SCOPE } from '../src/server/archive-claims.ts'
import { borrowRecordingViewer } from '../src/server/recording-viewers.ts'
import {
  applyRecordingLifecycleAtStartup,
  recordingLifecyclePolicy,
  RECORDING_LIFECYCLE_RESTORE_SQL,
} from '../src/server/recording-lifecycle.ts'
import { createBackup, verifyBackup, restoreBackup } from '../src/server/operations.ts'
import { lifecycleFixture, BASE } from './helpers/recording-lifecycle.ts'

const SRC = '/data/Repos/Personal/lantern/src/server/'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('active and paused tracked viewers, held per-pull responses and actual closure gate maintenance', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const viewer = await f.call(`recordings/${f.ids.A}/viewer`, 'POST', {})
  assert.equal(viewer.status, 201)
  const q = `?profile=${f.owner.id}&viewer=${viewer.body.id}`
  // Active: a per-pull response is held open (body not consumed).
  const { handleRequest } = await import('../src/server/http.ts')
  const held = await handleRequest(
    f.store,
    f.request(`recordings/${f.ids.A}/asset/${f.hashes.shared}${q}`, 'GET', undefined, f.owner.id),
  )
  assert.equal(held.status, 200)
  const s = await f.status('A')
  assert.deepEqual(s.hideReasons, ['in-use'])
  const review = await f.hideReview('A')
  assert.equal(review.status, 409)
  // Paused: no reads, only heartbeats; the viewer still owns the recording.
  await held.body!.cancel()
  const beat = await f.call(`recordings/${f.ids.A}/viewer/${viewer.body.id}/heartbeat`, 'POST', {})
  assert.equal(beat.status, 200)
  assert.deepEqual((await f.status('A')).hideReasons, ['in-use'])
  // A second held read, then an actual close: DELETE returns only after closure.
  const second = await handleRequest(
    f.store,
    f.request(`recordings/${f.ids.A}/asset/${f.hashes.init}${q}`, 'GET', undefined, f.owner.id),
  )
  const reader = second.body!.getReader()
  const closed = await f.call(`recordings/${f.ids.A}/viewer/${viewer.body.id}`, 'DELETE', {})
  assert.equal(closed.status, 200)
  await assert.rejects(reader.read())
  assert.equal((await f.status('A')).canHide, true)
  // The hide holds its own claim while committing: a viewer open racing it is refused,
  // and after the commit new opens are refused because the media is hidden.
  await f.hide('A')
  assert.equal((await f.call(`recordings/${f.ids.A}/viewer`, 'POST', {})).status, 409)
})

test('enable drains known local legacy readers; a bounded reply never claims closure', async (t) => {
  const f = await lifecycleFixture(t)
  // An untracked (legacy) read in flight before enablement: unknown lifetime.
  const legacy = borrowRecordingViewer(f.store, f.owner, f.device, f.ids.B, null, () => {})
  const policy = (await f.life('status')).body.policy
  const review = await f.life('policy-previews', 'POST', {
    action: 'enable',
    expectedRevision: policy.revision,
  })
  const started = Date.now()
  const confirmed = await f.life(`policy-previews/${review.body.id}/confirm`, 'POST', {
    digest: review.body.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200)
  assert.equal(Date.now() - started >= 1900, true, 'reply waited only for its bound')
  assert.equal(confirmed.body.policy.state, 'draining')
  assert.equal(confirmed.body.policy.localCutover, 'draining')
  assert.equal(confirmed.body.policy.strictAdmission, true)
  // Strict admission already applies: new untracked reads are refused.
  const untracked = await f.call(`recordings/${f.ids.A}/master.m3u8`)
  assert.equal(untracked.status, 409)
  assert.match(untracked.body.error, /Update Lantern/)
  const refused = await f.hideReview('A')
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /stopping older players/)
  assert.equal(legacy.signal.aborted, true, 'the legacy owner was told to stop')
  legacy.done()
  await sleep(50)
  assert.equal((await f.life('status')).body.policy.state, 'active')
  assert.equal((await f.hideReview('A')).status, 201)
})

test('foreign, expired and untagged legacy owners keep blocking; claims are never silently retired', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const peer = new Store(f.path, { demo: false })
  t.after(() => peer.close())
  for (const resource of [
    recordingMediaScope(f.ids.A),
    { kind: 'recording' as const, id: f.ids.A },
    ARCHIVE_MEDIA_SCOPE,
  ]) {
    const foreign = acquireMediaClaim(peer, 'playback', [resource])
    // Expired lease: still protective until released or reconciled.
    peer.run('UPDATE media_claims SET lease_until=1')
    assert.deepEqual((await f.status('A')).hideReasons, ['in-use'], JSON.stringify(resource))
    const review = await f.hideReview('A')
    assert.equal(review.status, 409)
    foreign.release()
  }
  // A claim taken after the review is caught by the confirm's own claim.
  const review = await f.hideReview('A')
  assert.equal(review.status, 201)
  const capture = acquireMediaClaim(peer, 'capture', [recordingMediaScope(f.ids.A)])
  const evidence = f.evidence()
  const refused = await f.confirm('hide', review.body)
  assert.equal(refused.status, 409)
  assert.equal(f.evidence(), evidence)
  capture.release()
  assert.equal((await f.confirm('hide', review.body)).status, 200)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM media_claims')!.n,
    0,
    'the lifecycle claim was released after commit',
  )
})

test(
  'another process holding the write lock: confirm waits, then rechecks demotion and source changes',
  { timeout: 60000 },
  async (t) => {
    const f = await lifecycleFixture(t)
    await f.enable()
    const script = join(f.root, 'locker.mts')
    await writeFile(
      script,
      `
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(process.argv[2])
db.exec('PRAGMA busy_timeout=5000')
process.on('message', (m) => {
  db.exec('BEGIN IMMEDIATE')
  db.prepare(m.sql).run(...m.args)
  process.send({ locked: true })
  setTimeout(() => { db.exec('COMMIT'); process.send({ committed: true }) }, 1200)
})
process.send({ ready: true })
`,
    )
    const child = spawn(process.execPath, ['--max-old-space-size=2048', script, f.path], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const ended = once(child, 'close')
        child.kill('SIGKILL')
        await ended
      }
    })
    assert.deepEqual((await once(child, 'message'))[0], { ready: true })
    const locked = async (sql: string, ...args: unknown[]) => {
      const reply = once(child, 'message')
      child.send({ sql, args })
      assert.deepEqual((await reply)[0], { locked: true })
      // Wrapped: awaiting a returned promise would also wait for the commit.
      return { committed: once(child, 'message') }
    }
    // Source change committed by the other process while confirm waits for the lock.
    let review = await f.hideReview('B')
    let { committed } = await locked(
      "UPDATE dvr_recordings SET title='Elsewhere' WHERE id=?",
      f.ids.B,
    )
    let started = Date.now()
    let r = await f.confirm('hide', review.body)
    assert.equal(
      Date.now() - started >= 900,
      true,
      `waited behind the other writer ${Date.now() - started} ${r.status} ${r.text}`,
    )
    assert.equal(r.status, 409, r.text)
    await committed
    assert.equal((await f.status('B')).state, 'available')
    // Demotion committed while waiting: refused with the uniform authority answer.
    review = await f.hideReview('B')
    ;({ committed } = await locked('UPDATE accounts SET is_admin=0 WHERE id=?', f.owner.accountId))
    started = Date.now()
    r = await f.confirm('hide', review.body)
    assert.equal(Date.now() - started >= 900, true, 'the demotion was observed after the lock wait')
    assert.equal(r.status, 403, r.text)
    await committed
    f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId)
    assert.equal((await f.status('B')).state, 'available')
    assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_lifecycle_operations')!.n, 0)
  },
)

test('duplicate concurrent confirmations apply once and both report the same receipt', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const review = await f.hideReview('A', 'B')
  const [one, two] = await Promise.all([
    f.confirm('hide', review.body),
    f.confirm('hide', review.body),
  ])
  assert.deepEqual([one.status, two.status], [200, 200], one.text + two.text)
  assert.equal(one.body.operation.id, two.body.operation.id)
  assert.deepEqual([one.body.replayed, two.body.replayed].sort(), [false, true])
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_lifecycle_operations')!.n, 1)
  // Invalid UTF-8 bytes refuse without touching anything.
  const bytes = await f.raw(`${BASE}/hide-previews/${review.body.id}/confirm`, {
    method: 'POST',
    body: new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]),
  })
  assert.equal(bytes.status, 400)
})

test('backup v2 keeps every hidden byte; restore turns actions off, forgets reviews and keeps receipts', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const op = (await f.hide('A')).operation
  const pending = await f.hideReview('B')
  assert.equal(pending.status, 201)
  const before = f.native()
  const destination = join(f.root, 'backup-hidden')
  await createBackup({ database: f.path, recordingsRoot: f.recordingsRoot, destination })
  const manifest = await verifyBackup(destination)
  assert.equal(manifest.format, 'lantern-backup-v2')
  assert.deepEqual(
    new Set(manifest.assets.map((a) => a.hash)),
    new Set(Object.values(f.hashes)),
    'hidden recordings keep every reference, including exclusive payload and key',
  )
  assert.deepEqual((manifest as any).recordingMedia.unavailableRecordings, [
    { id: f.ids.A, state: 'hidden' },
  ])
  const restored = await restoreBackup({ source: destination, destination: join(f.root, 'r') })
  for (const [name, hash] of Object.entries(f.hashes))
    assert.equal(
      (await readFile(join(restored.recordingsRoot!, 'assets', hash + '.bin'))).equals(
        f.bytes[name as keyof typeof f.bytes],
      ),
      true,
      name,
    )
  const db = new DatabaseSync(restored.database, { readOnly: true })
  try {
    assert.equal(
      db.prepare('SELECT state FROM dvr_recording_media WHERE recording_id=?').get(f.ids.A)!.state,
      'hidden',
    )
    assert.equal(db.prepare('SELECT state FROM recording_lifecycle_policy').get()!.state, 'off')
    assert.equal(
      db
        .prepare('SELECT COUNT(*) n FROM recording_lifecycle_reviews WHERE confirmed_at IS NULL')
        .get()!.n,
      0,
    )
    assert.equal(
      db.prepare('SELECT id FROM recording_lifecycle_operations').get()!.id,
      op.id,
      'receipts kept',
    )
    assert.equal(
      db.prepare('SELECT action FROM recording_lifecycle_policy_events ORDER BY rowid DESC').get()!
        .action,
      'restored',
    )
    assert.equal(db.prepare('SELECT COUNT(*) n FROM media_claims').get()!.n, 0)
    assert.equal(
      db.prepare('SELECT position FROM dvr_progress WHERE recording_id=?').get(f.ids.A)!.position,
      3.5,
    )
  } finally {
    db.close()
  }
  assert.equal(f.native(), before)
  // The inline restore block is exactly the module's restore contract.
  const operations = await readFile(SRC + 'operations.ts', 'utf8')
  for (const sql of RECORDING_LIFECYCLE_RESTORE_SQL)
    assert.equal(operations.includes(sql), true, sql)
  // A restored instance starts with actions off and strict admission not reapplied,
  // while its hidden recording stays refused and recoverable through a review.
  const back = new Store(restored.database, { demo: false })
  t.after(() => back.close())
  back.options.recordingsRoot = restored.recordingsRoot!
  applyRecordingLifecycleAtStartup(back)
  assert.equal(recordingLifecyclePolicy(back).state, 'off')
  assert.equal(recordingLifecyclePolicy(back).localCutover, 'none')
})

test('startup reapplies persisted strict admission before media; untouched installs stay a no-op', async (t) => {
  const f = await lifecycleFixture(t)
  await f.enable()
  const second = new Store(f.path, { demo: false })
  t.after(() => second.close())
  second.options.recordingsRoot = f.recordingsRoot
  applyRecordingLifecycleAtStartup(second)
  // Synchronous: before any request, the registry already refuses untracked reads.
  assert.throws(
    () => borrowRecordingViewer(second, f.owner, f.device, f.ids.A, null, () => {}),
    (e: any) => e.status === 409,
  )
  await sleep(20)
  assert.equal(recordingLifecyclePolicy(second).localCutover, 'complete')
  // An untouched database: nothing is created and legacy reads keep working.
  const plain = new Store(join(f.root, 'plain.db'), { demo: false })
  t.after(() => plain.close())
  applyRecordingLifecycleAtStartup(plain)
  assert.equal(
    plain.one("SELECT name FROM sqlite_master WHERE name LIKE 'recording_lifecycle%'"),
    undefined,
  )
  const read = borrowRecordingViewer(plain, f.owner, 'device', id(), null, () => {}, true)
  read.done()
})

test('an incompatible pre-existing availability table is never adopted', async (t) => {
  const f = await lifecycleFixture(t)
  f.store.db.exec(
    'CREATE TABLE dvr_recording_media(recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id),state TEXT NOT NULL)',
  )
  const policy = await f.life('policy-previews', 'POST', { action: 'enable', expectedRevision: 0 })
  assert.equal(policy.status, 503)
  assert.equal(
    f.store.one("SELECT name FROM sqlite_master WHERE name='recording_lifecycle_policy'"),
    undefined,
  )
})
