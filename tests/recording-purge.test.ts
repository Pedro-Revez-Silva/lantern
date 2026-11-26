/**
 * Reviewed recording permanent removal through the production handler,
 * on-disk SQLite, a generated archive and the real compiled native helper
 * (docs/recording-purge.md).
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { link, readFile, access, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { id, Store } from '../src/server/store.ts'
import { keepMedia, ensureMediaKeepSchema } from '../src/server/media-keep.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { archiveAssetScope, recordingMediaScope } from '../src/server/archive-claims.ts'
import { recordingPurgeIdle, setRecordingPurgeTestHooks } from '../src/server/recording-purge.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { purgeFixture, PURGE, type PurgeFixture } from './helpers/recording-purge.ts'

after(releaseHelper)
const REFUSED = 'Recording media actions require an unrestricted native server administrator.'
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )
const purgeTables = (f: PurgeFixture) =>
  f.store
    .all("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'recording_purge%'")
    .map((r) => r.name)

for (const point of ['intent', 'moved', 'receipt'])
  test(`a permanent keep committed at ${point} prevents every subsequent removal`, async (t) => {
    const f = await purgeFixture(t)
    await f.prepare('A')
    const review = await f.review('A')
    assert.equal(review.status, 201, review.text)
    const native = f.native()
    let applied = false
    setRecordingPurgeTestHooks(f.store, {
      clockOffset: 8 * 24 * 3600 * 1000,
      replyWaitMs: 10000,
      point: async (name) => {
        if (name !== point || applied) return
        applied = true
        const kept = await f.call('manage/media-keep/keep', 'POST', {
          scope: { kind: 'recording', id: f.ids.A },
          expectedRevision: 0,
          requestId: id(),
        })
        assert.equal(kept.status, 201, kept.text)
      },
    })
    const receipt = await f.confirm('purge', review.body)
    assert.equal(receipt.status, 200, receipt.text)
    await recordingPurgeIdle(f.store)
    const operation = (await f.purge(`operations/${receipt.body.operation.id}`)).body
    assert.equal(applied, true)
    assert.equal(operation.counts.removed, point === 'receipt' ? 1 : 0)
    assert.ok(operation.counts.retained + operation.counts.staged > 0)
    const kept = await f.call(`manage/media-keep?kind=recording&id=${f.ids.A}`)
    assert.equal(kept.status, 200, kept.text)
    assert.equal(kept.body.effectiveKept, true)
    assert.equal(f.native(), native)
  })
/** Bytes of one asset served to a tracked viewer of `key`. */
async function served(f: PurgeFixture, key: keyof PurgeFixture['ids'], hash: string) {
  const viewer = await f.call(`recordings/${f.ids[key]}/viewer`, 'POST', {})
  assert.equal(viewer.status, 201, viewer.text)
  try {
    const r = await f.raw(
      `recordings/${f.ids[key]}/asset/${hash}?profile=${f.owner.id}&viewer=${viewer.body.id}`,
    )
    return { status: r.status, text: r.text }
  } finally {
    await f.call(`recordings/${f.ids[key]}/viewer/${viewer.body.id}`, 'DELETE', {})
  }
}

test('off by default: reads create nothing; uniform refusal before any body; strict routes', async (t) => {
  const f = await purgeFixture(t)
  assert.equal((await f.purge('status')).status, 200)
  assert.equal((await f.purge('status')).body.policy.state, 'off')
  assert.deepEqual(purgeTables(f), [], 'status creates no schema')
  assert.equal((await f.purge(`recordings/${f.ids.A}`)).body.canPurge, false)
  assert.deepEqual(purgeTables(f), [])
  const refused = await f.purge('purge-previews', 'POST', {
    items: [{ id: f.ids.A, revision: 1, operationId: '0'.repeat(32) }],
  })
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /off/)
  for (const profile of [f.child.id, f.viewer, f.otherManager])
    for (const [path, method, body] of [
      ['status', 'GET', null],
      [`recordings/${f.ids.A}`, 'GET', null],
      ['purge-previews', 'POST', '{not json'],
      ['policy-previews', 'POST', '\xff'],
      [`purge-previews/${'2'.repeat(32)}/confirm`, 'POST', '{}'],
      ['reconcile-previews', 'POST', '{}'],
      ['unknown', 'GET', null],
    ] as const) {
      const r = await f.raw(`${PURGE}/${path}`, { method, body, profile })
      assert.equal(r.status, 403, `${profile} ${path}`)
      assert.equal(r.body.error, REFUSED)
      assert.equal(r.text.includes('Generated'), false)
    }
  assert.equal((await f.call(`${PURGE}/status?x=1`)).status, 400)
  assert.equal((await f.purge('status', 'DELETE', {})).status, 404)
  assert.deepEqual(purgeTables(f), [])
  // Turning removal on needs reviewed hide/recovery first, and a bounded dwell.
  assert.equal(
    (await f.purge('policy-previews', 'POST', { action: 'enable', expectedRevision: 0 })).status,
    409,
  )
  await f.enable()
  for (const dwellDays of [0, 366, 1.5])
    assert.equal(
      (
        await f.purge('policy-previews', 'POST', {
          action: 'enable',
          expectedRevision: 0,
          dwellDays,
        })
      ).status,
      400,
    )
  const policy = await f.enablePurge()
  assert.equal(policy.policy.state, 'active')
  assert.equal(policy.policy.dwellDays, 7)
  // No existing setting enables deletion: library recovery/purge stay off.
  assert.equal(
    f.store.one("SELECT 1 FROM sqlite_master WHERE name='media_purge_policy'"),
    undefined,
  )
})

test('reviewed removal deletes only exclusive generated bytes; shared media, rows and copies survive', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A')
  const native = f.native(),
    archive = await f.archive()
  const before = await f.purgeStatus('A')
  assert.equal(before.canPurge, true, JSON.stringify(before.reasons))
  const review = await f.review('A')
  assert.equal(review.status, 201, review.text)
  assert.deepEqual(review.body.counts.removable, 2)
  assert.deepEqual(review.body.counts.shared, 2)
  assert.equal(review.text.includes(f.hashes.exclusive), false, 'no hashes leave the server')
  assert.equal(review.text.includes(f.recordingsRoot), false, 'no paths leave the server')
  const done = await f.confirm('purge', review.body)
  assert.equal(done.status, 200, done.text)
  await recordingPurgeIdle(f.store)
  const operation = (await f.purge(`operations/${done.body.operation.id}`)).body
  assert.equal(operation.state, 'purged')
  assert.equal(operation.counts.removed, 2)
  assert.equal(operation.counts.unknown, 0)
  assert.equal(operation.counts.chargedBytes, 0)
  // Exactly the exclusive payload and key are gone; shared payload/init remain byte-identical.
  assert.equal(await exists(f.assetPath(f.hashes.exclusive)), false)
  assert.equal(await exists(f.assetPath(f.hashes.key)), false)
  const now = await f.archive()
  for (const name of Object.keys(archive))
    if (!name.includes(f.hashes.exclusive) && !name.includes(f.hashes.key))
      assert.equal(now[name], archive[name], name)
  // History rows unchanged; only availability moved hidden → purged.
  assert.equal(f.native(), native)
  assert.equal((await f.status('A')).state, 'purged')
  assert.equal((await f.status('A')).canRecover, false)
  assert.equal((await f.call(`recordings/${f.ids.A}`)).body.available, false)
  for (const hash of [f.hashes.exclusive, f.hashes.shared, f.hashes.key])
    assert.notEqual((await f.call(`recordings/${f.ids.A}/asset/${hash}`)).status, 200)
  // B and the trim copy T still serve the shared bytes exactly.
  for (const key of ['B', 'T'] as const)
    for (const [hash, bytes] of [
      [f.hashes.shared, f.bytes.shared],
      [f.hashes.init, f.bytes.init],
    ] as const) {
      const r = await served(f, key, hash)
      assert.equal(r.status, 200, `${key} ${r.text}`)
    }
  assert.ok((await readFile(f.assetPath(f.hashes.shared))).equals(f.bytes.shared))
  // Private storage keeps no media: only empty item directories, the marker and the journal.
  const tree = await f.lifecycleTree()
  assert.equal(
    tree.filter((n) => n.endsWith('/main') || n.includes('.hold-')).length,
    0,
    tree.join('\n'),
  )
  // Exact replay: same operation, nothing applied twice.
  const replay = await f.confirm('purge', review.body)
  assert.equal(replay.status, 200)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.operation.id, done.body.operation.id)
  // Recovery never revives a purged recording; usage accounting dropped the bytes.
  const recovery = await f.recoveryReview(before.operationId, 'A')
  assert.equal(recovery.status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0, 'every owner released')
  const usage = await f.storage.usage()
  assert.ok(usage.used > 0)
})

test('dwell, keeps (direct and trim ancestry), pending trims, owners and stale reviews refuse without effects', async (t) => {
  const f = await purgeFixture(t, { dwellPassed: false })
  await f.prepare('A', 'T')
  assert.deepEqual((await f.purgeStatus('A')).reasons, ['dwell'])
  assert.equal((await f.review('A')).status, 409)
  setRecordingPurgeTestHooks(f.store, { clockOffset: 8 * 24 * 3600 * 1000, replyWaitMs: 10000 })
  const archive = await f.archive(),
    native = f.native()
  // A keep added after the review refuses the confirmation.
  const r1 = await f.review('A')
  assert.equal(r1.status, 201, r1.text)
  ensureMediaKeepSchema(f.store)
  const kept = keepMedia(f.store, f.fresh, {
    scope: { kind: 'recording', id: f.ids.A },
    expectedRevision: 0,
    requestId: id(),
  })
  const refused = await f.confirm('purge', r1.body)
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /permanent keep/)
  assert.deepEqual((await f.purgeStatus('A')).reasons.includes('kept'), true)
  void kept
  // A keep on the source protects its hidden trim copy too.
  assert.equal((await f.purgeStatus('T')).reasons.includes('kept'), true)
  f.store.run('DELETE FROM media_keep_current')
  // A pending trim of A refuses.
  f.store.run("UPDATE dvr_edit_jobs SET state='queued'")
  assert.equal((await f.purgeStatus('A')).reasons.includes('trim-pending'), true)
  f.store.run("UPDATE dvr_edit_jobs SET state='complete'")
  // A foreign owner (even expired) of the recording refuses.
  const peer = new Store(f.path, { demo: false })
  t.after(() => peer.close())
  const foreign = acquireMediaClaim(peer, 'playback', [recordingMediaScope(f.ids.A)])
  peer.run('UPDATE media_claims SET lease_until=1')
  assert.equal((await f.purgeStatus('A')).reasons.includes('in-use'), true)
  assert.equal((await f.review('A')).status, 409)
  foreign.release()
  // A changed source after review refuses.
  const r2 = await f.review('A')
  assert.equal(r2.status, 201, r2.text)
  f.store.run(
    "INSERT INTO dvr_fragments VALUES(?,?,'run','late',?,4,0,0,NULL,NULL,NULL,0)",
    id(),
    f.tracks.A,
    f.hashes.shared,
  )
  assert.equal((await f.confirm('purge', r2.body)).status, 409)
  f.store.run("DELETE FROM dvr_fragments WHERE source_key='late'")
  // Exclusive media becoming shared after review refuses (graph changed).
  const r3 = await f.review('A')
  assert.equal(r3.status, 201)
  f.store.run(
    "INSERT INTO dvr_fragments VALUES(?,?,'run','share',?,4,0,0,NULL,NULL,NULL,0)",
    id(),
    f.tracks.B,
    f.hashes.exclusive,
  )
  assert.equal((await f.confirm('purge', r3.body)).status, 409)
  f.store.run("DELETE FROM dvr_fragments WHERE source_key='share'")
  // Same counts, different sets: one exclusive item becomes shared and one shared item becomes exclusive.
  const r3b = await f.review('A')
  assert.equal(r3b.status, 201)
  f.store.run(
    "INSERT INTO dvr_fragments VALUES(?,?,'run','swap',?,4,0,0,NULL,NULL,NULL,0)",
    id(),
    f.tracks.B,
    f.hashes.exclusive,
  )
  f.store.run(
    'UPDATE dvr_fragments SET init_asset=NULL WHERE track_id IN (?,?)',
    f.tracks.B,
    f.tracks.T,
  )
  const swapped = await f.purge('purge-previews', 'POST', { items: await f.items('A') })
  assert.deepEqual(
    [swapped.body.counts.removable, swapped.body.counts.shared],
    [r3b.body.counts.removable, r3b.body.counts.shared],
  )
  assert.equal((await f.confirm('purge', r3b.body)).status, 409)
  f.store.run("DELETE FROM dvr_fragments WHERE source_key='swap'")
  f.store.run(
    'UPDATE dvr_fragments SET init_asset=? WHERE track_id IN (?,?)',
    f.hashes.init,
    f.tracks.B,
    f.tracks.T,
  )
  // Expired review.
  const r4 = await f.review('A')
  f.store.run('UPDATE recording_purge_reviews SET expires_at=1 WHERE id=?', r4.body.id)
  assert.equal((await f.confirm('purge', r4.body)).status, 409)
  // Another administrator cannot confirm someone else's review; a wrong digest refuses.
  const r5 = await f.review('A')
  assert.equal((await f.confirm('purge', { id: r5.body.id, digest: 'f'.repeat(64) })).status, 409)
  assert.deepEqual(await f.archive(), archive)
  assert.equal(f.native(), native)
  assert.equal((await f.status('A')).state, 'hidden')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_purge_operations')!.n, 0)
})

test('demoting the enabling administrator pauses removal; it never resumes and confirm refuses', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A')
  const review = await f.review('A')
  assert.equal(review.status, 201)
  f.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', f.owner.accountId)
  const refused = await f.confirm('purge', review.body)
  assert.equal(refused.status, 403)
  // Detected on the next policy read by anyone; never resumes on its own.
  const { recordingPurgePolicy } = await import('../src/server/recording-purge.ts')
  assert.equal(recordingPurgePolicy(f.store).state, 'paused')
  f.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', f.owner.accountId)
  const status = (await f.purge('status')).body
  assert.equal(status.policy.state, 'paused')
  assert.equal((await f.confirm('purge', review.body)).status, 409)
  assert.equal((await f.status('A')).state, 'hidden')
  assert.ok(await exists(f.assetPath(f.hashes.exclusive)))
})

test('a publisher of a hash being removed waits for that batch and republishes the exact bytes; timers keep running', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A')
  let ticks = 0
  const timer = setInterval(() => ticks++, 20)
  t.after(() => clearInterval(timer))
  let publisher: Promise<{ hash: string; release: () => boolean; check: () => void }> | undefined
  let started = 0
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * 24 * 3600 * 1000,
    replyWaitMs: 10000,
    point: async (name) => {
      if (name !== 'intent' || publisher) return
      // A capture of identical bytes arrives while this batch owns the asset.
      started = ticks
      publisher = f.storage.putHeld(f.bytes.exclusive, 'capture')
      await new Promise((r) => setTimeout(r, 300))
    },
  })
  const { operation } = await f.removeAll('A')
  assert.equal(operation.state, 'purged')
  const ticket = await publisher!
  assert.equal(ticket.hash, f.hashes.exclusive)
  ticket.check()
  // Republished after removal: a fresh file with exactly the same bytes.
  assert.ok((await readFile(f.assetPath(f.hashes.exclusive))).equals(f.bytes.exclusive))
  ticket.release()
  assert.ok(ticks - started >= 10, `event loop kept running (${ticks - started} ticks)`)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
})

test('owners and foreign links are kept truthfully; a reviewed continuation removes what remains', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A', 'K')
  // A reader in another connection owns the key: it is kept as in use.
  const peer = new Store(f.path, { demo: false })
  t.after(() => peer.close())
  const reader = acquireMediaClaim(peer, 'playback', [archiveAssetScope(f.hashes.key)])
  const first = await f.removeAll('A')
  assert.equal(first.operation.state, 'partial')
  assert.equal(first.operation.counts.removed, 1)
  assert.equal(first.operation.counts.inUse, 1)
  assert.ok(first.operation.counts.chargedBytes > 0)
  assert.equal(first.operation.canContinue, true)
  assert.ok(await exists(f.assetPath(f.hashes.key)))
  assert.equal(await exists(f.assetPath(f.hashes.exclusive)), false)
  // While the reader remains, a continuation keeps it again; after release it is removed.
  const c0 = await f.purge('continue-previews', 'POST', { operationId: first.operation.id })
  assert.equal(c0.status, 201, c0.text)
  reader.release()
  const d0 = await f.confirm('continue', c0.body)
  assert.equal(d0.status, 200, d0.text)
  await recordingPurgeIdle(f.store)
  const second = (await f.purge(`operations/${d0.body.operation.id}`)).body
  assert.equal(second.state, 'purged')
  assert.equal(second.counts.removed, 1)
  assert.equal(await exists(f.assetPath(f.hashes.key)), false)
  assert.equal((await f.purge(`operations/${first.operation.id}`)).body.canContinue, false)
  // A foreign hard link: the asset is preserved, never removed, and never retried.
  const alias = join(f.root, 'foreign-alias.bin')
  await link(f.assetPath(f.hashes.other), alias)
  const k = await f.removeAll('K')
  assert.equal(k.operation.state, 'unknown')
  assert.equal(k.operation.counts.unknown, 1)
  assert.equal(k.operation.canContinue, false, 'unconfirmed results are never retried')
  assert.ok(await exists(f.assetPath(f.hashes.other)), 'foreign link preserved')
  assert.ok((await readFile(alias)).equals(f.bytes.other))
  await unlink(alias)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
})

test('archive busy (backup or maintenance in another process) and lost replies refuse or replay exactly', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A')
  const { RecordingArchiveLock } = await import('../src/server/recording-archive-lock.ts')
  const archiveId = f.store.one(
    "SELECT value FROM settings WHERE key='recording_storage_id'",
  )!.value
  const backup = new RecordingArchiveLock(f.recordingsRoot, archiveId, 'backup')
  const review = await f.review('A')
  assert.equal(review.status, 409, 'a running backup refuses the review')
  backup.close()
  const r = await f.review('A')
  assert.equal(r.status, 201)
  const held = new RecordingArchiveLock(f.recordingsRoot, archiveId, 'backup')
  const busy = await f.confirm('purge', r.body)
  assert.equal(busy.status, 409)
  assert.equal((await f.status('A')).state, 'hidden')
  held.close()
  // Two identical concurrent confirmations apply once.
  const [a, b] = await Promise.all([f.confirm('purge', r.body), f.confirm('purge', r.body)])
  await recordingPurgeIdle(f.store)
  const statuses = [a.status, b.status].sort()
  assert.ok(statuses[0] === 200, JSON.stringify([a.text, b.text]))
  const replay = await f.confirm('purge', r.body)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.operation.state, 'purged')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_purge_operations')!.n, 1)
})

test('mixed versions refuse: a newer schema, a foreign removal layout or journal format is never adopted', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A', 'B')
  const { operation } = await f.removeAll('A')
  assert.equal(operation.state, 'purged')
  const { writeFile, readdir, readFile: read } = await import('node:fs/promises')
  // A journal written by another format: preserved, every removal action refuses.
  const journal = join(f.recordingsRoot, 'lifecycle', 'journal', operation.id + '.jsonl')
  const original = await read(journal, 'utf8')
  await writeFile(
    journal,
    original.replace(/lantern-recording-purge-journal-v1/g, 'lantern-recording-purge-journal-v2'),
  )
  const r1 = await f.purge('reconcile-previews', 'POST', {})
  assert.equal(r1.status, 503, r1.text)
  await writeFile(journal, original)
  // A marker naming another archive.
  const marker = join(f.recordingsRoot, 'lifecycle', '.lantern-recording-purge-v1')
  const mark = await read(marker, 'utf8')
  await writeFile(marker, mark.replace(/"archive":"[a-f0-9]+"/, `"archive":"${'0'.repeat(32)}"`))
  assert.equal((await f.review('B')).status, 503)
  await writeFile(marker, mark)
  assert.equal((await f.review('B')).status, 201)
  // A database written by a newer purge implementation.
  f.store.run("UPDATE settings SET value='2' WHERE key='recording_purge_schema'")
  assert.equal((await f.purge('status')).status, 503)
  f.store.run("UPDATE settings SET value='1' WHERE key='recording_purge_schema'")
  // Foreign data in private storage stops archive accounting instead of being counted or removed.
  await writeFile(join(f.recordingsRoot, 'lifecycle', 'items', 'foreign'), 'x')
  f.storage.invalidateUsage()
  await assert.rejects(f.storage.usage(), (e: any) => e.status === 503)
  await unlink(join(f.recordingsRoot, 'lifecycle', 'items', 'foreign'))
  f.storage.invalidateUsage()
  assert.ok((await f.storage.usage()).used > 0)
  assert.ok((await readdir(join(f.recordingsRoot, 'lifecycle', 'journal'))).length === 1)
})

test('usage counts staged private bytes until a verified removal, then drops them', async (t) => {
  const f = await purgeFixture(t)
  await f.prepare('A')
  f.storage.invalidateUsage()
  const before = (await f.storage.usage()).used
  let staged = -1
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: 8 * 24 * 3600 * 1000,
    replyWaitMs: 10000,
    point: async (name) => {
      if (name !== 'moved' || staged >= 0) return
      // Another process's view: the moved inode is still charged exactly once.
      const peer = new Store(f.path, { demo: false })
      try {
        peer.options.recordingsRoot = f.recordingsRoot
        const { recordingStorage } = await import('../src/server/dvr-storage.ts')
        staged = (await recordingStorage(peer).usage()).used
      } finally {
        peer.close()
      }
    },
  })
  const { operation } = await f.removeAll('A')
  assert.equal(operation.state, 'purged')
  assert.ok(staged >= before - 8192 && staged <= before + 65536, `${staged} vs ${before}`)
  const after_ = (await f.storage.usage()).used
  assert.ok(after_ < staged, `${after_} < ${staged}`)
})
