/**
 * Reviewed recording-orphan workflow (docs/recording-orphan-workflow.md)
 * through the production handler, on-disk SQLite, generated archive files and
 * the real compiled native helper. Only clocks, a lost helper report (a real
 * wrapper around the real helper) and injected database facts are simulated.
 * Nothing is decoded here; see recording-orphan-workflow-media.test.ts.
 */
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { lstatSync, realpathSync } from 'node:fs'
import { chmod, link, lstat, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { id } from '../src/server/store.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { archiveAssetScope } from '../src/server/archive-claims.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import { ensureMediaKeepSchema } from '../src/server/media-keep.ts'
import {
  recordingOrphanIdle,
  setRecordingOrphanTestHooks,
} from '../src/server/recording-orphan-workflow.ts'
import { setRecordingPurgeTestHooks, recordingPurgeIdle } from '../src/server/recording-purge.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import {
  HOUR,
  orphanWorkflowFixture,
  type OrphanWorkflowFixture,
} from './helpers/recording-orphan-workflow.ts'

after(releaseHelper)
const DAY = 24 * HOUR

const reference = (
  f: OrphanWorkflowFixture,
  hash: string,
  role: 'asset' | 'init_asset' | 'key_asset',
  track = f.tracks.K,
) =>
  f.store.run(
    'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,4,0,0,?,?,?,0)',
    id(),
    track,
    'run',
    'orphan-ref-' + id(),
    role === 'asset' ? hash : f.hashes.other,
    role === 'init_asset' ? hash : null,
    role === 'key_asset' ? hash : null,
    role === 'key_asset' ? '0x' + '0'.repeat(32) : null,
  )
const ino = async (path: string) => (await lstat(path, { bigint: true })).ino

test('off by default: status creates nothing; everyone but an unrestricted administrator is refused before the body', async (t) => {
  const f = await orphanWorkflowFixture(t)
  const schema = () =>
    f.store.all("SELECT name FROM sqlite_master WHERE name LIKE 'recording_orphan%' ORDER BY name")
  const status = await f.orphan('status')
  assert.equal(status.status, 200)
  assert.equal(status.body.policy.state, 'off')
  assert.deepEqual(status.body.reasons.includes('policy-off'), true)
  assert.deepEqual(schema(), [], 'status and reads create no schema')
  assert.deepEqual((await f.orphan('operations')).body, { operations: [], more: false })
  const stage = await f.orphan('stage-previews', 'POST', { hashes: [f.orphans.one] })
  assert.equal(stage.status, 409)
  assert.match(stage.body.error, /Orphan staging is off/)
  assert.deepEqual(schema(), [], 'a refused staging review creates no schema')
  // Uniform refusal: a limited profile, a non-manager viewer and another household's manager.
  for (const profile of [f.child.id, f.viewer, f.otherManager]) {
    for (const [path, method, raw] of [
      ['status', 'GET', undefined],
      ['operations', 'GET', undefined],
      ['stage-previews', 'POST', 'x'.repeat(20000)],
      ['policy-previews', 'POST', '{not json'],
    ] as const) {
      const r = await f.orphan(path, method, undefined, profile, raw)
      assert.equal(r.status, 403, `${profile} ${path}: ${r.text}`)
      assert.match(r.body.error, /unrestricted native server administrator/)
    }
  }
  // An administrator demoted on its account is refused too.
  f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.owner.accountId)
  assert.equal((await f.orphan('status')).status, 403)
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId)
  // Strict API: query, unknown fields, sizes, counts and digests.
  const query = await f.orphan('operations?limit=5')
  assert.equal(query.status, 400)
  assert.equal(
    (await f.orphan('stage-previews', 'POST', undefined, undefined, 'x'.repeat(17000))).status,
    413,
  )
  assert.equal(
    (await f.orphan('stage-previews', 'POST', { hashes: [f.orphans.one], path: '/x' })).status,
    400,
  )
  assert.equal(
    (
      await f.orphan('stage-previews', 'POST', {
        hashes: Array.from({ length: 9 }, () => id() + id()),
      })
    ).status,
    400,
  )
  assert.equal(
    (await f.orphan('stage-previews', 'POST', { hashes: [f.orphans.one, f.orphans.one] })).status,
    400,
  )
  assert.equal((await f.orphan('stage-previews', 'POST', { hashes: ['../assets/x'] })).status, 400)
  assert.equal((await f.orphan('unknown')).status, 404)
  assert.equal((await f.orphan('status', 'DELETE')).status, 404)
  assert.deepEqual(schema(), [])
})

test('policy requires strict recording media actions, pauses persistently on dependency loss and never self-resumes', async (t) => {
  const f = await orphanWorkflowFixture(t)
  const enable = await f.orphan('policy-previews', 'POST', {
    action: 'enable',
    expectedRevision: 0,
  })
  assert.equal(enable.status, 409)
  assert.match(enable.body.error, /Recording media actions/)
  await f.prepare()
  let status = (await f.orphan('status')).body
  assert.equal(status.policy.state, 'active')
  assert.deepEqual(status.reasons, [])
  // Hide/recovery and permanent removal were not enabled by this.
  assert.equal(
    f.store.one("SELECT state FROM recording_lifecycle_policy WHERE id='recordings'")!.state,
    'active',
  )
  assert.equal(
    f.store.one("SELECT 1 FROM sqlite_master WHERE name='recording_purge_policy'"),
    undefined,
  )
  // The enabling administrator is demoted: paused, and promotion again does not resume.
  f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.owner.accountId)
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId)
  // Pausing happened only if observed while demoted: observe through another admin path.
  f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.owner.id)
  const other = id()
  f.store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,?,1)',
    other,
    f.owner.accountId,
    'Second admin',
    'red',
  )
  status = (await f.orphan('status', 'GET', undefined, other)).body
  assert.equal(status.policy.state, 'paused')
  assert.equal(status.policy.reason, 'administrator-changed')
  f.store.run('UPDATE profiles SET is_manager=1 WHERE id=?', f.owner.id)
  status = (await f.orphan('status')).body
  assert.equal(status.policy.state, 'paused', 'never resumes on its own')
  assert.equal((await f.orphan('stage-previews', 'POST', { hashes: [f.orphans.one] })).status, 409)
  // Hide/recovery paused for the same demoted administrator; both need their own review.
  assert.equal(
    f.store.one("SELECT state FROM recording_lifecycle_policy WHERE id='recordings'")!.state,
    'paused',
  )
  await f.prepare()
  // The archive configuration changes: paused again.
  const root = f.store.options.recordingsRoot
  f.store.options.recordingsRoot = undefined
  assert.equal((await f.orphan('status')).body.policy.state, 'paused')
  f.store.options.recordingsRoot = root
  assert.equal((await f.orphan('status')).body.policy.reason, 'storage-changed')
  await f.policy('enable')
  // Hide/recovery turned off: paused with its reason.
  f.store.run("UPDATE recording_lifecycle_policy SET state='off' WHERE id='recordings'")
  assert.equal((await f.orphan('status')).body.policy.reason, 'lifecycle-changed')
  // Review binding: a stale policy review is refused.
  f.store.run("UPDATE recording_lifecycle_policy SET state='active' WHERE id='recordings'")
  const revision = (await f.orphan('status')).body.policy.revision
  const review = await f.ok(
    'policy-previews',
    { action: 'enable', expectedRevision: revision },
    201,
  )
  const stale = await f.ok('policy-previews', { action: 'enable', expectedRevision: revision }, 201)
  assert.equal((await f.confirm('policy', review)).status, 200)
  const replay = await f.confirm('policy', review)
  assert.equal(replay.body.replayed, true)
  assert.equal((await f.confirm('policy', stale)).status, 409)
  assert.equal((await f.confirm('policy', { ...review, digest: '0'.repeat(64) })).status, 409)
  assert.equal((await f.confirm('policy', review, f.otherManager)).status, 403)
  const events = f.store.all(
    'SELECT action,state,reason FROM recording_orphan_policy_events ORDER BY rowid',
  )
  assert.deepEqual(
    events.map((e) => e.action),
    ['enable', 'paused', 'enable', 'paused', 'enable', 'paused', 'enable'],
  )
  assert.throws(() => f.store.run('DELETE FROM recording_orphan_policy_events'), /immutable/)
})

test('eligibility: every reference role, hidden/purged media, recency, owners, publishers, links and content are protective', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const extra = {} as Record<string, string>
  for (const name of [
    'init',
    'key',
    'hidden',
    'purged',
    'owned',
    'capture',
    'linked',
    'mismatch',
    'recent',
  ])
    extra[name] = await f.storage.put(Buffer.from('generated orphan candidate ' + name))
  reference(f, extra.init, 'init_asset')
  reference(f, extra.key, 'key_asset')
  // A hidden recording's media and a permanently removed recording's raw reference.
  reference(f, extra.hidden, 'asset', f.tracks.B)
  await f.hide('B')
  reference(f, extra.purged, 'asset', f.tracks.T)
  f.store.run(
    "INSERT INTO dvr_recording_media(recording_id,state,operation_id,revision,updated_at) VALUES (?,'purged',?,5,0) ON CONFLICT(recording_id) DO UPDATE SET state='purged'",
    f.ids.T,
    id(),
  )
  const owner = acquireMediaClaim(f.store, 'playback', [archiveAssetScope(extra.owned)])
  t.after(() => owner.release())
  const capture = acquireMediaClaim(f.store, 'capture', [{ kind: 'recording', id: id() }])
  t.after(() => capture.release())
  await link(f.published(extra.linked), join(f.root, 'hardlink-alias'))
  const path = f.published(extra.mismatch)
  await chmod(path, 0o600)
  await writeFile(path, Buffer.from('generated orphan candidate mismatcX'))
  f.clock.offset = 0
  const recent = await f.storage.put(Buffer.from('generated orphan candidate fresh'))
  f.clock.offset = 72 * HOUR
  void recent
  const review = await f.orphan('stage-previews', 'POST', {
    hashes: [
      extra.init,
      extra.key,
      extra.hidden,
      extra.purged,
      extra.owned,
      extra.linked,
      extra.mismatch,
      f.hashes.exclusive,
    ],
  })
  assert.equal(review.status, 409, review.text)
  capture.release()
  const reasons = async (hashes: string[]) => {
    const r = await f.orphan('stage-previews', 'POST', { hashes: [...hashes, f.orphans.one] })
    assert.equal(r.status, 201, r.text)
    return Object.fromEntries(r.body.skipped.map((s: any) => [s.hash, `${s.state}:${s.reason}`]))
  }
  const found = await reasons([
    extra.init,
    extra.key,
    extra.hidden,
    extra.purged,
    extra.owned,
    extra.linked,
    extra.mismatch,
  ])
  assert.deepEqual(found, {
    [extra.init]: 'referenced:referenced',
    [extra.key]: 'referenced:referenced',
    [extra.hidden]: 'referenced:referenced',
    [extra.purged]: 'protected:purged-reference',
    [extra.owned]: 'protected:owned',
    [extra.linked]: 'unresolved:foreign-entry',
    [extra.mismatch]: 'unresolved:content-mismatch',
  })
  // A pending capture owner protects publication even before a reference exists.
  const pending = acquireMediaClaim(f.store, 'capture', [{ kind: 'recording', id: id() }])
  t.after(() => pending.release())
  const blocked = await f.orphan('stage-previews', 'POST', { hashes: [f.orphans.two] })
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /may still publish/)
  pending.release()
  // Earlier owners would otherwise be newer than the moved clock (claim-unknown).
  owner.release()
  // Recency uses every clock, not just mtime: birth and mtime older than 24 hours,
  // a metadata change (ctime) newer. The clock is placed between the two.
  const target = f.published(f.orphans.two)
  const born = (await lstat(target, { bigint: true })).birthtimeNs
  await new Promise((r) => setTimeout(r, 1500))
  await utimes(
    target,
    new Date(Number(born / 1000000n) - 5 * DAY),
    new Date(Number(born / 1000000n) - 5 * DAY),
  )
  const changed = (await lstat(target, { bigint: true })).ctimeNs
  const middle = Number((born + changed) / 2n / 1000000n)
  f.clock.offset = middle + DAY - Date.now() + f.clock.offset
  const fresh = await f.orphan('stage-previews', 'POST', { hashes: [f.orphans.two] })
  assert.equal(fresh.status, 409, fresh.text)
  assert.match(fresh.body.error, /last 24 hours/)
  f.clock.offset = 72 * HOUR
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_orphan_operations')!.n, 0)
})

test('stage and recover move exact inodes with the native helper; receipts replay once; nothing else changes', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const native = f.native(),
    before = await f.contents(),
    inode = await ino(f.published(f.orphans.one)),
    inode2 = await ino(f.published(f.orphans.two))
  const usage = (await recordingStorage(f.store).usage()).used
  const review = await f.ok(
    'stage-previews',
    { hashes: [f.orphans.one, f.orphans.two, f.hashes.shared], note: 'generated' },
    201,
  )
  assert.deepEqual(
    review.items.map((i: any) => i.hash),
    [f.orphans.one, f.orphans.two],
  )
  assert.deepEqual(review.skipped, [
    { hash: f.hashes.shared, state: 'referenced', reason: 'referenced' },
  ])
  for (const secret of [f.recordingsRoot, String(inode), 'owner', 'device'])
    assert.equal(JSON.stringify(review).includes(secret), false, secret)
  // A foreign actor cannot confirm or replay this review.
  const other = id()
  f.store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,?,1)',
    other,
    f.owner.accountId,
    'Second admin',
    'red',
  )
  assert.equal((await f.confirm('stage', review, other)).status, 404)
  assert.equal((await f.confirm('stage', { ...review, digest: 'a'.repeat(64) })).status, 409)
  const done = await f.confirm('stage', review)
  assert.equal(done.status, 200, done.text)
  assert.equal(done.body.replayed, false)
  const op = done.body.operation
  assert.equal(op.state, 'complete')
  assert.deepEqual(
    op.items.map((i: any) => [i.outcome, i.location, i.recoverable]),
    [
      ['staged', 'private', true],
      ['staged', 'private', true],
    ],
  )
  assert.equal(await ino(f.slotOf(op, f.orphans.one)), inode)
  assert.equal(await ino(f.slotOf(op, f.orphans.two)), inode2)
  assert.deepEqual(await readFile(f.slotOf(op, f.orphans.one)), f.orphanBytes.one)
  await assert.rejects(lstat(f.published(f.orphans.one)), { code: 'ENOENT' })
  assert.equal(f.native(), native, 'no native or history row changed')
  // Retained private bytes stay charged; the journal adds its own blocks.
  recordingStorage(f.store).invalidateUsage()
  assert.ok((await recordingStorage(f.store).usage()).used >= usage)
  for (const secret of [f.recordingsRoot, 'lifecycle', String(inode)])
    assert.equal(JSON.stringify(done.body).includes(secret), false, secret)
  // Replays return the original operation once, never a second effect.
  const replay = await f.confirm('stage', review)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.operation.id, op.id)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_orphan_operations')!.n, 1)
  // A second staging review of moved media finds it missing.
  const again = await f.orphan('stage-previews', 'POST', { hashes: [f.orphans.one] })
  assert.equal(again.status, 409)
  // Recovery is available while staging is off.
  await f.policy('disable')
  const back = await f.recover(op.id, [f.orphans.one])
  assert.equal(back.operation.state, 'complete')
  assert.equal(back.operation.items[0].outcome, 'returned')
  assert.equal(await ino(f.published(f.orphans.one)), inode)
  const stage = (await f.orphan(`operations/${op.id}`)).body
  assert.deepEqual(
    stage.items.map((i: any) => [i.location, i.recoverable]),
    [
      ['published', false],
      ['private', true],
    ],
  )
  // The original stage confirmation still replays its own operation after later changes.
  const late = await f.confirm('stage', review)
  assert.equal(late.body.replayed, true)
  assert.equal(late.body.operation.items[0].location, 'published')
  await f.recover(op.id)
  assert.equal(await ino(f.published(f.orphans.two)), inode2)
  const published = (c: Record<string, string>) =>
    Object.fromEntries(Object.entries(c).filter(([name]) => !name.startsWith('lifecycle/')))
  assert.deepEqual(
    published(await f.contents()),
    before,
    'every byte is back at its published name',
  )
  assert.equal(f.native(), native)
  assert.equal((await f.orphan(`operations/${op.id}`)).body.canRecover, false)
  assert.throws(() => f.store.run('DELETE FROM recording_orphan_operations'), /immutable/)
  assert.throws(
    () => f.store.run('UPDATE recording_orphan_operation_items SET bytes=0'),
    /immutable/,
  )
})

test('review expiry, stale policy, source replacement and foreign owners refuse before any effect', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const evidence = f.orphanEvidence()
  const tree = await f.tree()
  const expiring = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201)
  f.clock.offset += 11 * 60 * 1000
  const expired = await f.confirm('stage', expiring)
  assert.equal(expired.status, 409)
  assert.match(expired.body.error, /expired/)
  // Stale policy: turned off and on again after the review.
  const stale = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201)
  await f.policy('disable')
  await f.policy('enable')
  assert.match((await f.confirm('stage', stale)).body.error, /settings changed/)
  // Source replacement with identical bytes (a new inode) after the review.
  const replaced = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201)
  const copy = join(f.recordingsRoot, 'staging', id() + '.part')
  await writeFile(copy, f.orphanBytes.one, { mode: 0o600 })
  await rename(copy, f.published(f.orphans.one))
  f.clock.offset += 0
  const changed = await f.confirm('stage', replaced)
  assert.equal(changed.status, 409, changed.text)
  // A foreign lifecycle owner on the exact asset at confirmation.
  const reviewed = await f.orphan('stage-previews', 'POST', { hashes: [f.orphans.two] })
  assert.equal(reviewed.status, 201)
  const foreign = acquireMediaClaim(f.store, 'lifecycle', [archiveAssetScope(f.orphans.two)])
  const owned = await f.confirm('stage', reviewed.body)
  assert.equal(owned.status, 409, owned.text)
  foreign.release()
  // A reference published after the review.
  const referenced = await f.ok('stage-previews', { hashes: [f.orphans.three] }, 201)
  reference(f, f.orphans.three, 'key_asset')
  const refused = await f.confirm('stage', referenced)
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /recording uses this media/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_orphan_operations')!.n, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  const after = await f.tree()
  delete tree[`assets/${f.orphans.one}.bin`]
  delete after[`assets/${f.orphans.one}.bin`]
  assert.deepEqual(after, tree, 'nothing moved')
  assert.notEqual(f.orphanEvidence(), evidence) // only policy events were added
})

test('mid-operation demotion stops later moves, preserves staged files for a later recovery and pauses persistently', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const hashes = [f.orphans.one, f.orphans.two, f.orphans.three]
  const review = await f.ok('stage-previews', { hashes }, 201)
  let fired = false
  setRecordingOrphanTestHooks(f.store, {
    replyWaitMs: 15000,
    checked: (phase) => {
      if (phase !== 'committed' || fired) return
      // After the first verified move, another request demotes the administrator.
      try {
        lstatSync(f.published(f.orphans.one))
      } catch {
        fired = true
        f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.owner.accountId)
      }
    },
  })
  const done = await f.confirm('stage', review)
  // The reply itself rechecks authority: the demoted actor learns nothing more.
  assert.equal(done.status, 403)
  await recordingOrphanIdle(f.store)
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId)
  const op = (await f.orphan('operations')).body.operations[0]
  assert.equal(op.state, 'partial')
  assert.deepEqual(
    op.items.map((i: any) => [i.outcome, i.location]),
    [
      ['staged', 'private'],
      ['not-moved', 'published'],
      ['not-moved', 'published'],
    ],
  )
  assert.equal((await f.orphan('status')).body.policy.state, 'paused')
  // The staged file stays recoverable with staging paused.
  const back = await f.recover(op.id)
  assert.equal(back.operation.items[0].outcome, 'returned')
  assert.deepEqual(await readFile(f.published(f.orphans.one)), f.orphanBytes.one)
})

test('turning staging off mid-operation stops later moves without rewriting staged slots', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const review = await f.ok('stage-previews', { hashes: [f.orphans.one, f.orphans.two] }, 201)
  let fired = false
  setRecordingOrphanTestHooks(f.store, {
    replyWaitMs: 15000,
    checked: (phase) => {
      if (phase !== 'committed' || fired) return
      try {
        lstatSync(f.published(f.orphans.one))
      } catch {
        fired = true
        f.store.run(
          "UPDATE recording_orphan_policy SET state='off',revision=revision+1 WHERE id='recordings'",
        )
      }
    },
  })
  const done = await f.confirm('stage', review)
  assert.equal(done.status, 200, done.text)
  assert.equal(done.body.operation.state, 'partial')
  assert.deepEqual(
    done.body.operation.items.map((i: any) => [i.outcome, i.location, i.recoverable]),
    [
      ['staged', 'private', true],
      ['not-moved', 'published', false],
    ],
  )
})

test('same-hash republish: recovery reports matching, never overwrites, and keeps the charged private copy; keeps do not block recovery', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const { operation } = await f.stage(f.orphans.one, f.orphans.two)
  const privateInode = await ino(f.slotOf(operation, f.orphans.one))
  // A capture republishes identical bytes (a new inode), a recording uses them and is kept.
  await f.storage.put(f.orphanBytes.one)
  const republished = await ino(f.published(f.orphans.one))
  assert.notEqual(republished, privateInode)
  reference(f, f.orphans.one, 'asset')
  ensureMediaKeepSchema(f.store)
  f.store.run("INSERT INTO media_keep_current VALUES ('recording',?,1,1,?,0)", f.ids.K, id())
  // A different file occupies the other name.
  await writeFile(f.published(f.orphans.two), Buffer.from('a different generated file'), {
    mode: 0o600,
  })
  const review = await f.ok('recovery-previews', { operationId: operation.id }, 201)
  assert.deepEqual(
    review.items.map((i: any) => [i.hash, i.destination]),
    [[f.orphans.one, 'matching']],
  )
  assert.deepEqual(review.skipped, [
    { hash: f.orphans.two, state: 'protected', reason: 'occupied' },
  ])
  const done = await f.confirm('recovery', review)
  await recordingOrphanIdle(f.store)
  assert.equal(done.status, 200, done.text)
  const back = (await f.orphan(`operations/${done.body.operation.id}`)).body
  assert.equal(back.items[0].outcome, 'matching')
  assert.equal(back.items[0].location, 'both')
  assert.equal(await ino(f.published(f.orphans.one)), republished, 'published copy untouched')
  assert.equal(await ino(f.slotOf(operation, f.orphans.one)), privateInode, 'private copy retained')
  const stage = (await f.orphan(`operations/${operation.id}`)).body
  assert.ok(stage.counts.privateBytes > 0, 'retained private bytes are reported as charged')
  // The occupied item was not part of the recovery: its last observation stays private.
  assert.deepEqual(
    stage.items.map((i: any) => [i.location, i.recoverable]),
    [
      ['both', false],
      ['private', true],
    ],
  )
  assert.equal(
    (await readFile(f.published(f.orphans.two))).toString(),
    'a different generated file',
  )
  assert.deepEqual(await readFile(f.slotOf(operation, f.orphans.two)), f.orphanBytes.two)
})

test('a lost helper report stays unknown; reconciliation records the observation; recovery returns exact bytes', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  // A real wrapper around the real helper that forwards only its "ready" line.
  const wrapper = join(realpathSync(f.root), 'lost-report-helper')
  await writeFile(
    wrapper,
    `#!/bin/sh\n"${f.helper}" "$@" | { IFS= read -r line; printf '%s\\n' "$line"; cat >/dev/null; }\n`,
    { mode: 0o700 },
  )
  f.store.options.mediaFilesystemHelper = wrapper
  const inode = await ino(f.published(f.orphans.one))
  const review = await f.ok('stage-previews', { hashes: [f.orphans.one, f.orphans.two] }, 201)
  const done = await f.confirm('stage', review)
  assert.equal(done.status, 200, done.text)
  await recordingOrphanIdle(f.store)
  const op = (await f.orphan(`operations/${done.body.operation.id}`)).body
  assert.equal(op.state, 'unknown')
  assert.deepEqual(
    op.items.map((i: any) => [i.outcome, i.location]),
    [
      ['unknown', 'private'],
      ['not-moved', 'published'],
    ],
    'the move happened, its report was lost; nothing later was attempted',
  )
  assert.equal(op.canRecover, true)
  f.store.options.mediaFilesystemHelper = f.helper
  // A second confirmation never re-runs the effect.
  assert.equal((await f.confirm('stage', review)).body.replayed, true)
  const back = await f.recover(op.id)
  assert.equal(back.operation.items[0].outcome, 'returned')
  assert.equal(await ino(f.published(f.orphans.one)), inode)
  assert.deepEqual(await readFile(f.published(f.orphans.one)), f.orphanBytes.one)
  await rm(wrapper)
})

test('known orphan journals coexist with an ordinary reviewed recording removal; its reader never parses them as removals', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  setRecordingPurgeTestHooks(f.store, { clockOffset: 8 * DAY, replyWaitMs: 15000 })
  t.after(() => recordingPurgeIdle(f.store))
  const { operation } = await f.stage(f.orphans.one)
  const purge = (path: string, body?: unknown) =>
    f.call(`manage/recording-purge/${path}`, body === undefined ? 'GET' : 'POST', body)
  const policy = await purge('policy-previews', { action: 'enable', expectedRevision: 0 })
  assert.equal(policy.status, 201, policy.text)
  assert.equal(
    (
      await purge(`policy-previews/${policy.body.id}/confirm`, {
        digest: policy.body.digest,
        acknowledge: true,
      })
    ).status,
    200,
  )
  await f.hide('K')
  const s = await f.status('K')
  const review = await purge('purge-previews', {
    items: [{ id: f.ids.K, revision: s.revision, operationId: s.operationId }],
  })
  assert.equal(review.status, 201, review.text)
  const done = await purge(`purge-previews/${review.body.id}/confirm`, {
    digest: review.body.digest,
    acknowledge: true,
  })
  assert.equal(done.status, 200, done.text)
  await recordingPurgeIdle(f.store)
  assert.equal((await purge('status')).body.reconcile.required, false)
  // The orphan's private copy and journal are untouched by the removal.
  assert.deepEqual(await readFile(f.slotOf(operation, f.orphans.one)), f.orphanBytes.one)
  assert.equal((await f.orphan(`operations/${operation.id}`)).body.items[0].location, 'private')
  // Purged media of K is now removal evidence: it is never offered as an orphan.
  const purgedHash = f.hashes.other
  const after = await f.orphan('stage-previews', 'POST', { hashes: [purgedHash] })
  assert.equal(after.status, 409)
})
