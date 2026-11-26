/**
 * Reviewed permanent removal of staged orphan media (docs/recording-orphan-purge.md)
 * through the production handler, on-disk SQLite, generated archive files and
 * the real compiled native helper (`purge-v1`). Only clocks and injected
 * database facts are simulated. Nothing is decoded here; see
 * recording-orphan-purge-media.test.ts. Crash/separate-process cases are in
 * recording-orphan-purge-crash.test.ts, restores in -restore.test.ts.
 */
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { realpathSync } from 'node:fs'
import { link, lstat, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { id } from '../src/server/store.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { archiveAssetScope } from '../src/server/archive-claims.ts'
import {
  recordingOrphanPurgeIdle,
  setRecordingOrphanPurgeTestHooks,
} from '../src/server/recording-orphan-purge.ts'
import {
  recordingOrphanIdle,
  setRecordingOrphanTestHooks,
} from '../src/server/recording-orphan-workflow.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import {
  DAY,
  orphanPurgeFixture,
  type OrphanPurgeFixture,
} from './helpers/recording-orphan-purge.ts'

after(releaseHelper)
const run = promisify(execFile)

const reference = (
  f: OrphanPurgeFixture,
  hash: string,
  role: 'asset' | 'init_asset' | 'key_asset',
  track = f.tracks.K,
) =>
  f.store.run(
    'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,4,0,0,?,?,?,0)',
    id(),
    track,
    'run',
    'removal-ref-' + id(),
    role === 'asset' ? hash : f.hashes.other,
    role === 'init_asset' ? hash : null,
    role === 'key_asset' ? hash : null,
    role === 'key_asset' ? '0x' + '0'.repeat(32) : null,
  )
const schema = (f: OrphanPurgeFixture) =>
  f.store
    .all("SELECT name FROM sqlite_master WHERE name LIKE 'recording_orphan_purge%' ORDER BY name")
    .map((r) => r.name)
/** Every archive entry except journals: path → [inode, sha256]. */
const files = async (f: OrphanPurgeFixture) =>
  Object.fromEntries(
    Object.entries(await f.tree()).filter(([name]) => !name.startsWith('lifecycle/journal/')),
  )

test('off by default: reads create nothing; only an unrestricted administrator reaches the API; strict bodies and queries', async (t) => {
  const f = await orphanPurgeFixture(t)
  const status = await f.removal('status')
  assert.equal(status.status, 200, status.text)
  assert.equal(status.body.policy.state, 'off')
  assert.equal(status.body.policy.windowDays, 7)
  assert.ok(status.body.reasons.includes('policy-off'))
  assert.ok(status.body.reasons.includes('staging-off'))
  assert.deepEqual((await f.removal('operations')).body, { operations: [], more: false })
  assert.deepEqual((await f.removal('candidates')).body, { stagings: [], more: false })
  assert.deepEqual(schema(f), [], 'status, operations and candidates create no schema')
  const early = await f.preview(id(), [f.orphans.one])
  assert.equal(early.status, 409, early.text)
  assert.match(early.body.error, /removal of staged orphan media is off/)
  assert.deepEqual(schema(f), [], 'a refused review creates no schema')
  // Turning removal on needs staging and hide/recovery; it never enables either.
  const enable = await f.removal('policy-previews', 'POST', {
    action: 'enable',
    expectedRevision: 0,
  })
  assert.equal(enable.status, 409, enable.text)
  assert.match(enable.body.error, /Orphan staging must be on first/)
  assert.equal((await f.orphan('status')).body.policy.state, 'off')
  assert.equal((await f.life('status')).body.policy.state, 'off')
  // Uniform refusal before any body: a limited profile, a viewer, another
  // household's manager and an age-limited administrator.
  const limited = id()
  f.store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,is_manager,age_limit) VALUES (?,?,?,?,1,12)',
    limited,
    f.owner.accountId,
    'Limited admin',
    'A',
  )
  for (const profile of [f.child.id, f.viewer, f.otherManager, limited])
    for (const [path, method, raw] of [
      ['status', 'GET', undefined],
      ['operations', 'GET', undefined],
      ['candidates', 'GET', undefined],
      ['purge-previews', 'POST', 'x'.repeat(20000)],
      ['policy-previews', 'POST', '{not json'],
      ['reconcile-previews', 'POST', '{}'],
    ] as const) {
      const r = await f.removal(path, method, undefined, profile, raw)
      assert.equal(r.status, 403, `${profile} ${path}: ${r.text}`)
      assert.match(r.body.error, /unrestricted native server administrator/)
    }
  // Strict API for the administrator: no query, bounded bodies, exact fields.
  assert.equal((await f.removal('status?x=1')).status, 400)
  assert.equal((await f.removal('nope')).status, 404)
  assert.equal((await f.removal('status', 'DELETE')).status, 404)
  assert.equal(
    (await f.removal('purge-previews', 'POST', undefined, undefined, 'x'.repeat(20000))).status,
    413,
  )
  assert.equal(
    (await f.removal('purge-previews', 'POST', undefined, undefined, '{not json')).status,
    400,
  )
  for (const body of [
    { operationId: id(), hashes: ['../assets/' + f.orphans.one + '.bin'] },
    { operationId: id(), hashes: [f.orphans.one, f.orphans.one] },
    { operationId: id(), hashes: Array.from({ length: 9 }, () => f.orphans.one) },
    { operationId: id(), hashes: Array.from({ length: 200 }, () => f.orphans.one) },
    { operationId: id(), hashes: [f.orphans.one], path: '/tmp/x' },
    { operationId: id(), hashes: [f.orphans.one], purpose: 'trusted' },
    { operationId: 'x', hashes: [f.orphans.one] },
    { hashes: [f.orphans.one] },
  ]) {
    const r = await f.removal('purge-previews', 'POST', body)
    assert.equal(r.status, 400, `${JSON.stringify(body).slice(0, 80)}: ${r.text}`)
  }
  for (const body of [
    { action: 'enable', expectedRevision: 0, windowDays: 0 },
    { action: 'enable', expectedRevision: 0, windowDays: 366 },
    { action: 'enable', expectedRevision: 0, windowDays: 1.5 },
    { action: 'disable', expectedRevision: 0, windowDays: 7 },
    { action: 'enable', expectedRevision: 0, helper: '/bin/rm' },
  ]) {
    const r = await f.removal('policy-previews', 'POST', body)
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`)
  }
  assert.equal(
    (
      await f.removal(`purge-previews/${id()}/confirm`, 'POST', {
        digest: 'a'.repeat(64),
        acknowledge: false,
      })
    ).status,
    400,
  )
})

test('removal deletes only the exact selected private name; sources, history and every other file stay; receipts replay once', async (t) => {
  const f = await orphanPurgeFixture(t)
  await f.prepare()
  const { operation: stage } = await f.stage(f.orphans.one, f.orphans.two)
  const native = f.native()
  await f.removalPolicy('enable')
  const status = (await f.removal('status')).body
  assert.equal(status.policy.state, 'active')
  assert.deepEqual(status.reasons, [])
  // The recovery window (7 days by default) is measured from staging.
  const early = await f.preview(stage.id, [f.orphans.one])
  assert.equal(early.status, 409, early.text)
  assert.match(early.body.error, /recovery window has not passed/)
  f.advance(8 * DAY)
  const candidates = (await f.removal('candidates')).body
  assert.equal(candidates.stagings.length, 1)
  assert.equal(candidates.stagings[0].operationId, stage.id)
  assert.deepEqual(
    candidates.stagings[0].items.map((i: any) => i.hash).sort(),
    [f.orphans.one, f.orphans.two].sort(),
  )
  // A hash that is not part of this staging is refused; so is an unknown staging.
  assert.equal((await f.preview(stage.id, [f.orphans.three])).status, 400)
  assert.equal((await f.preview(id(), [f.orphans.one])).status, 404)
  const review = await f.rok(
    'purge-previews',
    { operationId: stage.id, hashes: [f.orphans.one] },
    201,
  )
  assert.equal(review.action, 'purge')
  assert.equal(review.operationId, stage.id)
  assert.deepEqual(
    review.items.map((i: any) => [i.hash, i.publishedCopy]),
    [[f.orphans.one, false]],
  )
  assert.ok(review.totalBytes > 0)
  assert.equal(review.windowDays, 7)
  assert.match(review.explanation, /cannot be undone/)
  const slotOne = f.slotOf(stage, f.orphans.one),
    slotTwo = f.slotOf(stage, f.orphans.two)
  const before = await files(f)
  assert.ok(before[slotOne.slice(f.recordingsRoot.length + 1)])
  // A different administrator of the same household cannot replay this review.
  const second = id()
  f.store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,?,1)',
    second,
    f.owner.accountId,
    'Second admin',
    'S',
  )
  assert.equal((await f.rconfirm('purge', review, second)).status, 404)
  const done = await f.rconfirm('purge', review)
  assert.equal(done.status, 200, done.text)
  await recordingOrphanPurgeIdle(f.store)
  const op = (await f.removal(`operations/${done.body.operation.id}`)).body
  assert.equal(op.state, 'complete')
  assert.deepEqual(
    op.items.map((i: any) => [i.hash, i.outcome]),
    [[f.orphans.one, 'removed']],
  )
  assert.equal(op.counts.removed, 1)
  assert.equal(op.stageOperationId, stage.id)
  // Exactly one name vanished: the selected private slot. Nothing else changed.
  const after = await files(f)
  const gone = Object.keys(before).filter((k) => !(k in after))
  assert.deepEqual(gone, [slotOne.slice(f.recordingsRoot.length + 1)])
  for (const [name, value] of Object.entries(after)) assert.deepEqual(value, before[name], name)
  assert.deepEqual(await readFile(slotTwo), f.orphanBytes.two)
  assert.equal(f.native(), native, 'recordings, fragments, history and progress unchanged')
  for (const key of ['shared', 'exclusive', 'init', 'key', 'other'] as const)
    assert.deepEqual(await readFile(f.published(f.hashes[key])), f.bytes[key])
  await assert.rejects(lstat(slotOne), /ENOENT/)
  // The staging shows the removal; the other file stays recoverable.
  const staged = (await f.orphan(`operations/${stage.id}`)).body
  const one = staged.items.find((i: any) => i.hash === f.orphans.one)
  const two = staged.items.find((i: any) => i.hash === f.orphans.two)
  assert.deepEqual([one.removed, one.recoverable, one.location], [true, false, 'missing'])
  assert.deepEqual([two.removed, two.recoverable, two.location], [false, true, 'private'])
  assert.equal(staged.counts.removed, 1)
  assert.equal(staged.counts.missing, 0)
  // Exact replay answers the original operation and applies nothing again.
  const replay = await f.rconfirm('purge', review)
  assert.equal(replay.status, 200)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.operation.id, op.id)
  // A new review cannot repeat a removed item.
  const again = await f.preview(stage.id, [f.orphans.one])
  assert.equal(again.status, 409, again.text)
  assert.match(again.body.error, /already done/)
  assert.deepEqual(
    (await f.removal('candidates')).body.stagings[0].items.map((i: any) => i.hash),
    [f.orphans.two],
  )
  // The survivor returns unchanged through its staging's own reviewed recovery.
  await f.recover(stage.id, [f.orphans.two])
  assert.deepEqual(await readFile(f.published(f.orphans.two)), f.orphanBytes.two)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM media_claims')!.n,
    0,
    'every owner was released after closure',
  )
})

test('a republished identical file is never touched; only the leftover private copy is removed', async (t) => {
  const f = await orphanPurgeFixture(t)
  const stage = await f.ready(f.orphans.one)
  // A publisher wrote identical bytes again (a new inode at the published name).
  await f.storage.put(f.orphanBytes.one)
  const published = await lstat(f.published(f.orphans.one), { bigint: true })
  const review = await f.rok(
    'purge-previews',
    { operationId: stage.id, hashes: [f.orphans.one] },
    201,
  )
  assert.deepEqual(
    review.items.map((i: any) => i.publishedCopy),
    [true],
  )
  const { operation } = await f.purge(stage.id, [f.orphans.one])
  assert.equal(operation.state, 'complete')
  const now = await lstat(f.published(f.orphans.one), { bigint: true })
  assert.equal(now.ino, published.ino)
  assert.equal(now.mtimeNs, published.mtimeNs)
  assert.deepEqual(await readFile(f.published(f.orphans.one)), f.orphanBytes.one)
  await assert.rejects(lstat(f.slotOf(stage, f.orphans.one)), /ENOENT/)
  // A reference to the same content protects a later review of another copy.
  void review
})

test('every reference role, hidden/purged media, removal evidence, owners and publishers protect private items', async (t) => {
  const f = await orphanPurgeFixture(t)
  await f.prepare()
  const { operation: stage } = await f.stage(f.orphans.one, f.orphans.two, f.orphans.three)
  // Hide B now (its reference is added below); fixture sessions predate the clock jump.
  await f.hide('B')
  await f.removalPolicy('enable')
  f.advance(8 * DAY)
  const all = [f.orphans.one, f.orphans.two, f.orphans.three]
  const reasons = async () => {
    const r = await f.preview(stage.id, all)
    if (r.status === 409) return r.body.error as string
    assert.equal(r.status, 201, r.text)
    return Object.fromEntries(r.body.skipped.map((s: any) => [s.hash, s.reason]))
  }
  reference(f, f.orphans.one, 'asset')
  reference(f, f.orphans.two, 'init_asset')
  reference(f, f.orphans.three, 'key_asset')
  assert.match(String(await reasons()), /A recording uses this media/)
  f.store.run("DELETE FROM dvr_fragments WHERE source_key LIKE 'removal-ref-%'")
  // A hidden recording's reference and a permanently removed recording's raw reference.
  reference(f, f.orphans.one, 'asset', f.tracks.B)
  reference(f, f.orphans.two, 'asset', f.tracks.T)
  f.store.run(
    "INSERT INTO dvr_recording_media(recording_id,state,operation_id,revision,updated_at) VALUES (?,'purged',?,5,0) ON CONFLICT(recording_id) DO UPDATE SET state='purged'",
    f.ids.T,
    id(),
  )
  // A reader/publisher owner of the third.
  const owner = acquireMediaClaim(f.store, 'playback', [archiveAssetScope(f.orphans.three)])
  t.after(() => owner.release())
  const refused = await reasons()
  assert.equal(typeof refused, 'string')
  for (const text of [
    /A recording uses this media/,
    /permanently removed recording still refers/,
    /A worker, reader or publisher protects/,
  ])
    assert.match(refused as string, text)
  // With one eligible file in the selection, each refusal is reported per file.
  owner.release()
  const per = await f.preview(stage.id, all)
  assert.equal(per.status, 201, per.text)
  assert.deepEqual(Object.fromEntries(per.body.skipped.map((s: any) => [s.hash, s.reason])), {
    [f.orphans.one]: 'referenced',
    [f.orphans.two]: 'purged-reference',
  })
  // A pending capture protects publication before any reference exists.
  const capture = acquireMediaClaim(f.store, 'capture', [{ kind: 'recording', id: id() }])
  t.after(() => capture.release())
  const r = await f.preview(stage.id, [f.orphans.three])
  assert.equal(r.status, 409)
  assert.match(r.body.error, /may still publish/)
  capture.release()
  const review = await f.preview(stage.id, [f.orphans.three])
  assert.equal(review.status, 201, review.text)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_orphan_purge_operations')!.n, 0)
  for (const hash of all) assert.ok((await lstat(f.slotOf(stage, hash))).isFile())
})

test('identity, link, content and replacement changes refuse; nothing is removed', async (t) => {
  const f = await orphanPurgeFixture(t)
  const stage = await f.ready(f.orphans.one, f.orphans.two, f.orphans.three)
  const slot = (hash: string) => f.slotOf(stage, hash)
  // A foreign hard link (two names for the private inode).
  const alias = join(f.root, 'private-alias')
  await link(slot(f.orphans.one), alias)
  // Same identity (inode, size, mtime) but different bytes.
  const target = slot(f.orphans.two)
  const s2 = await lstat(target, { bigint: true })
  const changed = Buffer.from(f.orphanBytes.two)
  changed[10] ^= 0xff
  const handle = await open(target, 'r+')
  await handle.write(changed, 0, changed.length, 0)
  await handle.close()
  // Restore the exact nanosecond modification time (identity matches, bytes do not).
  const ns = String(s2.mtimeNs % 1000000000n).padStart(9, '0')
  await run('touch', ['-m', '-d', `@${s2.mtimeNs / 1000000000n}.${ns}`, target])
  const r = await f.preview(stage.id, [f.orphans.one, f.orphans.two, f.orphans.three])
  assert.equal(r.status, 201, r.text)
  assert.deepEqual(Object.fromEntries(r.body.skipped.map((s: any) => [s.hash, s.reason])), {
    [f.orphans.one]: 'not-private',
    [f.orphans.two]: 'content-mismatch',
  })
  await unlink(alias)
  // Replacement between review and confirm: a different inode with equal bytes.
  const review = r.body
  const three = slot(f.orphans.three)
  await rename(three, three + '.moved')
  await writeFile(three, f.orphanBytes.three, { mode: 0o600 })
  const done = await f.rconfirm('purge', review)
  assert.equal(done.status, 409, done.text)
  assert.match(done.body.error, /changed/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_orphan_purge_operations')!.n, 0)
  assert.deepEqual(await readFile(three), f.orphanBytes.three)
  assert.deepEqual(await readFile(three + '.moved'), f.orphanBytes.three)
  // Test cleanup of the generated replacement only.
  await rm(three)
  await rename(three + '.moved', three)
})

for (const fact of ['reference', 'demote', 'policy-off', 'staging-off'] as const)
  test(`a ${fact} change before the next permission stops it and every later item; survivors stay recoverable`, async (t) => {
    const f = await orphanPurgeFixture(t)
    const stage = await f.ready(f.orphans.one, f.orphans.two, f.orphans.three)
    const review = await f.rok(
      'purge-previews',
      { operationId: stage.id, hashes: [f.orphans.one, f.orphans.two, f.orphans.three] },
      201,
    )
    setRecordingOrphanPurgeTestHooks(f.store, {
      replyWaitMs: 15000,
      point: (name, detail) => {
        if (name !== 'receipt' || detail.hash !== f.orphans.one) return
        if (fact === 'reference') reference(f, f.orphans.two, 'asset')
        else if (fact === 'demote')
          f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.owner.accountId)
        else if (fact === 'policy-off')
          f.store.run("UPDATE recording_orphan_purge_policy SET state='off',revision=revision+1")
        else f.store.run("UPDATE recording_orphan_policy SET state='off',revision=revision+1")
      },
    })
    const done = await f.rconfirm('purge', review)
    await recordingOrphanPurgeIdle(f.store)
    if (fact === 'demote') {
      // The in-flight confirmation reports truthfully only to current authority.
      assert.equal(done.status, 403, done.text)
      f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId)
    } else assert.equal(done.status, 200, done.text)
    const op = (await f.rconfirm('purge', review)).body.operation
    assert.equal(op.state, 'partial')
    assert.deepEqual(
      op.items.map((i: any) => i.outcome),
      ['removed', 'retained', 'retained'],
    )
    await assert.rejects(lstat(f.slotOf(stage, f.orphans.one)), /ENOENT/)
    for (const hash of [f.orphans.two, f.orphans.three])
      assert.ok((await lstat(f.slotOf(stage, hash))).isFile())
    if (fact === 'reference')
      f.store.run("DELETE FROM dvr_fragments WHERE source_key LIKE 'removal-ref-%'")
    if (fact === 'demote' || fact === 'staging-off') {
      // A dependency loss pauses removal persistently; restoring it never resumes.
      const policy = (await f.removal('status')).body.policy
      assert.equal(policy.state, 'paused', JSON.stringify(policy))
    }
    if (fact === 'staging-off') {
      f.store.run("UPDATE recording_orphan_policy SET state='active',revision=revision+1")
      assert.equal((await f.removal('status')).body.policy.state, 'paused')
      // Staging was not reviewed back on; recovery does not need it.
    }
    // Every kept file returns unchanged through its staging's reviewed recovery,
    // with removal off or paused.
    assert.equal(op.canRecover, true)
    const back = await f.recover(stage.id, [f.orphans.two, f.orphans.three])
    assert.equal(back.operation.counts.returned, 2)
    assert.deepEqual(await readFile(f.published(f.orphans.two)), f.orphanBytes.two)
    assert.deepEqual(await readFile(f.published(f.orphans.three)), f.orphanBytes.three)
  })

test('one review at a time: concurrent confirms apply once; a concurrent second review of the same item is refused', async (t) => {
  const f = await orphanPurgeFixture(t)
  const stage = await f.ready(f.orphans.one)
  const first = await f.rok(
    'purge-previews',
    { operationId: stage.id, hashes: [f.orphans.one] },
    201,
  )
  const second = await f.rok(
    'purge-previews',
    { operationId: stage.id, hashes: [f.orphans.one] },
    201,
  )
  const results = await Promise.all([
    f.rconfirm('purge', first),
    f.rconfirm('purge', first),
    f.rconfirm('purge', second),
  ])
  await recordingOrphanPurgeIdle(f.store)
  const ok = results.filter((r) => r.status === 200 && !r.body.replayed)
  assert.equal(ok.length, 1, results.map((r) => r.text).join('\n'))
  for (const r of results) if (r !== ok[0]) assert.ok([200, 409].includes(r.status), r.text)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM recording_orphan_purge_operations')!.n,
    1,
    'one operation',
  )
  // Whichever was refused can be reviewed again only to learn it is done.
  const late = await f.rconfirm('purge', second)
  assert.ok([200, 409].includes(late.status), late.text)
  const after = await f.preview(stage.id, [f.orphans.one])
  assert.equal(after.status, 409)
})

test('recovery and removal of the same private item exclude each other while either is unsettled', async (t) => {
  const f = await orphanPurgeFixture(t)
  const stage = await f.ready(f.orphans.one, f.orphans.two)
  // A recovery review in hand, then a removal starts and holds its permission point.
  const recovery = await f.ok(
    'recovery-previews',
    { operationId: stage.id, hashes: [f.orphans.one] },
    201,
  )
  const review = await f.rok(
    'purge-previews',
    { operationId: stage.id, hashes: [f.orphans.one] },
    201,
  )
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let reached!: () => void
  const atIntent = new Promise<void>((r) => (reached = r))
  setRecordingOrphanPurgeTestHooks(f.store, {
    replyWaitMs: 100,
    point: async (name) => {
      if (name !== 'intent') return
      reached()
      await held
    },
  })
  const confirming = f.rconfirm('purge', review)
  await atIntent
  try {
    // While the removal runs: recovery refuses (archive busy) and is not offered.
    const blocked = await f.confirm('recovery', recovery)
    assert.equal(blocked.status, 409, blocked.text)
    const staged = (await f.orphan(`operations/${stage.id}`)).body
    assert.equal(staged.items.find((i: any) => i.hash === f.orphans.one).recoverable, false)
  } finally {
    release()
  }
  assert.equal((await confirming).status, 200)
  await recordingOrphanPurgeIdle(f.store)
  // After the removal, recovery of that item is impossible (already removed).
  const again = await f.orphan('recovery-previews', 'POST', {
    operationId: stage.id,
    hashes: [f.orphans.one],
  })
  assert.equal(again.status, 409, again.text)
  // A running recovery holds the archive: a removal review of its item waits for it,
  // and once the item is returned it is no longer a private staged item.
  setRecordingOrphanPurgeTestHooks(f.store, { replyWaitMs: 15000 })
  const rec = await f.ok(
    'recovery-previews',
    { operationId: stage.id, hashes: [f.orphans.two] },
    201,
  )
  let resume!: () => void
  const paused = new Promise<void>((r) => (resume = r))
  let entered!: () => void
  const inRecovery = new Promise<void>((r) => (entered = r))
  setRecordingOrphanTestHooks(f.store, {
    replyWaitMs: 100,
    point: async (name) => {
      if (name !== 'before-execute') return
      entered()
      await paused
    },
  })
  const recovering = f.confirm('recovery', rec)
  await inRecovery
  const during = await f.preview(stage.id, [f.orphans.two])
  assert.equal(during.status, 409, during.text)
  resume()
  assert.equal((await recovering).status, 200)
  await recordingOrphanIdle(f.store)
  const returned = await f.preview(stage.id, [f.orphans.two])
  assert.equal(returned.status, 409, returned.text)
  assert.deepEqual(await readFile(f.published(f.orphans.two)), f.orphanBytes.two)
})

test('a verified helper report is not enough: a slot that reappears before the receipt stays unknown and is preserved', async (t) => {
  const f = await orphanPurgeFixture(t)
  const stage = await f.ready(f.orphans.one, f.orphans.two)
  // The real helper runs and reports; then (same user, outside Lantern) a file
  // appears at the removed private name before Lantern's own observation.
  const wrapper = join(realpathSync(f.root), 'reappearing-helper')
  await writeFile(
    wrapper,
    `#!/bin/sh\n"${f.helper}" "$@"\nstatus=$?\nif [ "$1" = purge-v1 ]; then printf planted > "$2/$5/$6"; fi\nexit $status\n`,
    { mode: 0o700 },
  )
  f.store.options.mediaFilesystemHelper = wrapper
  const { operation } = await f.purge(stage.id, [f.orphans.one, f.orphans.two])
  f.store.options.mediaFilesystemHelper = f.helper
  assert.equal(operation.state, 'unknown')
  assert.deepEqual(
    operation.items.map((i: any) => i.outcome),
    ['unknown', 'retained'],
  )
  // The unexpected file is preserved; nothing later was attempted.
  assert.equal(await readFile(f.slotOf(stage, f.orphans.one), 'utf8'), 'planted')
  assert.deepEqual(await readFile(f.slotOf(stage, f.orphans.two)), f.orphanBytes.two)
  const again = await f.preview(stage.id, [f.orphans.one])
  assert.equal(again.status, 409, again.text)
})
