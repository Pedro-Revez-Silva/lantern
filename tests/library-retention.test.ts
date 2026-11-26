/**
 * Reviewed library retention (docs/library-retention.md): off by default,
 * uniform refusals, reviewed policy, the positive all-visible-profile
 * completion basis and every exclusion, durable pauses, the bounded worker,
 * dismissal and the restore contract. Production handler, on-disk SQLite,
 * synthetic library bytes (no decoder runs and no file is moved here).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { link } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BASIS, DAY, libraryRetentionFixture } from './helpers/library-retention.ts'
import {
  LIBRARY_RETENTION_RESTORE_SQL,
  disableRestoredLibraryRetention,
  libraryRetentionSchemaExists,
  runLibraryRetentionPass,
  startLibraryRetention,
} from '../src/server/library-retention.ts'
import { catalogueIdentity, recordCatalogueIdentity } from '../src/server/catalogue-identities.ts'

const tables = (f: { store: { all: (sql: string) => any[] } }) =>
  f.store
    .all("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'library_retention_%'")
    .map((r) => r.name)

test('off by default: reads, startup and passes create no schema; non-administrators get one uniform refusal', async (t) => {
  const f = await libraryRetentionFixture(t)
  await f.addFile('alpha')
  f.everyone('alpha')
  const status = await f.status()
  assert.equal(status.policy.state, 'off')
  assert.equal(status.scope.profiles, 4)
  assert.deepEqual(f.ok(await f.ret('proposals')), { proposals: [], nextCursor: null })
  startLibraryRetention(f.store, { startDelayMs: 0 })
  assert.equal((await runLibraryRetentionPass(f.store)).outcome, 'off')
  await new Promise((done) => setTimeout(done, 50))
  assert.deepEqual(tables(f), [])
  assert.equal(libraryRetentionSchemaExists(f.store), false)
  // Viewer, limited child, non-admin household manager: identical refusals, no facts.
  const refusals = new Set<string>()
  for (const profile of ['viewer', 'kid', f.guest])
    for (const [path, method, body] of [
      ['status', 'GET'],
      ['libraries', 'GET'],
      ['proposals', 'GET'],
      ['policy-previews', 'POST', { action: 'disable', expectedRevision: 0 }],
    ] as const) {
      const r = await f.ret(path, method, body, profile)
      assert.equal(r.status, 403, r.text)
      refusals.add(r.text)
    }
  assert.equal(refusals.size, 1)
  // An age-limited server administrator is refused as well.
  f.store.run('UPDATE accounts SET age_limit=16 WHERE id=?', f.ownerAccount)
  assert.equal((await f.ret('status')).status, 403)
  f.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', f.ownerAccount)
  // Strict queries and bodies; private answers.
  assert.equal((await f.ret('status?x=1')).status, 400)
  assert.equal((await f.ret('proposals?cursor=a&cursor=b')).status, 400)
  const bad = await f.ret('policy-previews', 'POST', { action: 'configure', path: '/media' })
  assert.equal(bad.status, 400)
  const read = await f.ret('status')
  assert.equal(read.headers.get('cache-control'), 'private, no-store')
  assert.doesNotMatch(read.text, new RegExp(f.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.deepEqual(tables(f), [])
})

test('reviewed policy: prerequisites, fixed basis and mode, replay, stale disable and superseded receipts', async (t) => {
  const f = await libraryRetentionFixture(t)
  const configure = (body: Record<string, unknown> = {}) =>
    f.ret('policy-previews', 'POST', {
      action: 'configure',
      expectedRevision: 0,
      libraries: ['films'],
      basis: BASIS,
      days: 30,
      mode: 'propose',
      ...body,
    })
  // Library recovery actions are off: refused, nothing enabled.
  const off = await configure()
  assert.equal(off.status, 409, off.text)
  assert.match(off.text, /library recovery actions are not on/)
  await f.enableLifecycle()
  for (const body of [
    { mode: 'move' },
    { basis: 'age' },
    { days: 6 },
    { days: 3651 },
    { libraries: [] },
  ])
    assert.equal((await configure(body)).status, 400, JSON.stringify(body))
  assert.equal((await configure({ libraries: ['films', 'films'] })).status, 400)
  assert.equal((await configure({ libraries: ['nowhere'] })).status, 409)
  const review = f.ok(await configure(), 201)
  assert.equal(review.mode, 'propose')
  assert.equal(review.basis, BASIS)
  assert.deepEqual(review.scope, { profiles: 4, households: 2, overflow: false })
  assert.match(review.lines.join(' '), /NOT eligible/)
  assert.match(review.lines.join(' '), /never deletes/)
  // Acknowledgement is required.
  assert.equal(
    (await f.ret(`policy-previews/${review.id}/confirm`, 'POST', { digest: review.digest })).status,
    400,
  )
  const receipt = f.ok(
    await f.ret(`policy-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    }),
  )
  assert.equal(receipt.policy.state, 'active')
  assert.equal(receipt.replayed, false)
  const again = f.ok(
    await f.ret(`policy-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    }),
  )
  assert.equal(again.replayed, true)
  // A stale disable (prepared against an older revision) never overwrites the newer policy.
  const disable = f.ok(
    await f.ret('policy-previews', 'POST', { action: 'disable', expectedRevision: 1 }),
    201,
  )
  await f.configure(['films'], 45)
  const stale = await f.ret(`policy-previews/${disable.id}/confirm`, 'POST', {
    digest: disable.digest,
    acknowledge: true,
  })
  assert.equal(stale.status, 409)
  assert.equal((await f.status()).policy.days, 45)
  // The first receipt now truthfully reports it was superseded.
  const replay = f.ok(
    await f.ret(`policy-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    }),
  )
  assert.equal(replay.superseded, true)
  // The policy never enabled purge, and library recovery stays as the admin set it.
  assert.equal(f.store.one("SELECT state FROM media_purge_policy WHERE id='library'")!.state, 'off')
  // Expired reviews never apply.
  const late = f.ok(
    await f.ret('policy-previews', 'POST', {
      action: 'disable',
      expectedRevision: (await f.status()).policy.revision,
    }),
    201,
  )
  f.store.run('UPDATE library_retention_policy_previews SET expires_at=1 WHERE id=?', late.id)
  assert.equal(
    (
      await f.ret(`policy-previews/${late.id}/confirm`, 'POST', {
        digest: late.digest,
        acknowledge: true,
      })
    ).status,
    409,
  )
})

test('positive completion by every relevant profile; missing, reset, partial, future, imported or other-version history never counts', async (t) => {
  const f = await libraryRetentionFixture(t)
  const old = Date.now() - 60 * DAY
  // Eligible: all three profiles that can see age-12 media completed it (the kid cannot see it).
  await f.addFile('complete')
  f.everyone('complete')
  // One relevant profile has no history at all.
  await f.addFile('missing')
  f.watch(f.owner, 'missing', old)
  f.watch(f.guest, 'missing', old)
  // Reset: a newer version-unaware unwatched write supersedes the completion.
  await f.addFile('reset')
  f.everyone('reset')
  f.watch('viewer', 'reset', old + DAY, { completed: false, position: 0, legacy: true })
  // Partial: completed flag but not finished.
  await f.addFile('partial')
  f.everyone('partial')
  f.watch(f.guest, 'partial', old, { completed: true, position: 10 })
  // Future timestamp.
  await f.addFile('future')
  f.everyone('future')
  f.watch(f.guest, 'future', Date.now() + 5 * DAY)
  // Imported history (no exact file attribution).
  await f.addFile('imported')
  f.watch(f.owner, 'imported', old)
  f.watch('viewer', 'imported', old)
  f.watch(f.guest, 'imported', old, { imported: true })
  // Too recent for the period.
  await f.addFile('recent')
  for (const p of [f.owner, 'viewer', f.guest]) f.watch(p, 'recent', Date.now() - 10 * DAY)
  // Legacy (version-unaware) completion of the item's sole file is attributed to it.
  await f.addFile('legacy')
  for (const p of [f.owner, 'viewer', f.guest]) f.watch(p, 'legacy', old, { legacy: true })
  // Two versions: completing one version never finishes the other; legacy is ambiguous.
  await f.addFile('cut-a')
  await f.addFile('cut-b', { path: undefined })
  f.store.run("UPDATE files SET title_id='title-cut-a' WHERE id='file-cut-b'")
  f.files['cut-b'].titleId = 'title-cut-a'
  f.files['cut-b'].itemId = 'title-cut-a'
  f.store.run("DELETE FROM titles WHERE id='title-cut-b'")
  for (const p of [f.owner, 'viewer', f.guest]) f.watch(p, 'cut-a', old)
  // Unrated media: unlimited profiles can see it, and none of them completed it.
  await f.addFile('unrated', { age: null })
  // Adult media: only profiles without a limit are relevant; the kid's absence is irrelevant.
  await f.addFile('adult', { age: 18 })
  f.everyone('adult')

  await f.enableLifecycle()
  await f.configure(['films'], 30)
  const result = await f.pass()
  assert.equal(result.outcome, 'complete')
  const proposed = await f.proposed()
  assert.deepEqual(proposed, ['file-adult', 'file-complete', 'file-cut-a', 'file-legacy'])
  const all = await f.items()
  for (const item of all) {
    assert.equal(item.eligible, true, JSON.stringify(item))
    assert.equal(item.profiles, 3)
  }
  // No profile names, positions or paths in the proposal answers.
  const text = JSON.stringify(all)
  for (const leak of ['Viewer', 'Guest', '"position"', f.root])
    assert.ok(!text.includes(leak), leak)
  // The second version is now proposed once its own viewers complete it exactly.
  for (const p of [f.owner, 'viewer', f.guest]) f.watch(p, 'cut-b', old + DAY)
  f.store.run("UPDATE library_retention_worker SET next_pass_at=0,cursor_library=0,cursor_after=''")
  await f.pass()
  assert.ok((await f.proposed()).includes('file-cut-b'))
})

test('protections: keeps, downloader ownership, watchlist, recent activity, samples, pending work and unknown links', async (t) => {
  const f = await libraryRetentionFixture(t)
  const names = [
    'kept',
    'download',
    'wanted',
    'active',
    'sample',
    'pending',
    'linked',
    'alias-a',
    'plain',
  ]
  for (const name of names) {
    await f.addFile(name)
    f.everyone(name)
  }
  // An uncatalogued hard link: unknown physical links.
  await link(f.files.linked.path, join(f.root, 'outside-link.mp4'))
  // A catalogued alias: one closed group of two catalogue files.
  const aliasPath = join(f.films, 'alias-b.mp4')
  await link(f.files['alias-a'].path, aliasPath)
  await f.addFile('alias-b', { path: aliasPath })
  f.everyone('alias-b')
  // Keep (through the existing keep registry tables).
  f.ok(
    await f.call('manage/media-keep/keep', 'POST', {
      scope: { kind: 'title', id: f.files.kept.titleId },
      expectedRevision: 0,
      requestId: '0'.repeat(32),
      note: '',
    }),
    201,
  )
  f.store.run(
    "INSERT INTO download_jobs(id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by) VALUES('job-1',?,'h','r',1,'i','{}','imported',?)",
    f.files.download.titleId,
    f.owner,
  )
  f.store.run("INSERT INTO download_files VALUES('job-1',0,'file-download','{}',?)", f.owner)
  f.store.run('INSERT INTO watchlist VALUES (?,?)', 'viewer', f.files.wanted.titleId)
  f.store.run(
    "INSERT INTO viewing_sessions(id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES('vs',?,?,?,'k','playback',1,60,0)",
    f.guest,
    f.files.active.titleId,
    f.files.active.itemId,
  )
  f.store.run('UPDATE titles SET sample=1 WHERE id=?', f.files.sample.titleId)
  f.store.run(
    "INSERT INTO download_jobs(id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by) VALUES('job-2',?,'h2','r',1,'i','{}','downloading',?)",
    f.files.pending.titleId,
    f.owner,
  )
  await f.enableLifecycle()
  await f.configure(['films'], 30)
  await f.pass()
  assert.deepEqual(await f.proposed(), ['file-alias-a', 'file-plain'])
  const alias = (await f.items()).find((i) => i.groupId === 'file-alias-a')
  assert.deepEqual(alias.fileIds, ['file-alias-a', 'file-alias-b'])
  // Interest/request evidence is bound: a new request stales the item's evidence.
  const before = alias.evidence
  f.store.run(
    'INSERT INTO interests(id,profile_id,title_id) VALUES (?,?,?)',
    'i1',
    'viewer',
    f.files.plain.titleId,
  )
  f.store.run(
    'INSERT INTO interests(id,profile_id,title_id) VALUES (?,?,?)',
    'i2',
    'viewer',
    f.files['alias-a'].titleId,
  )
  const after = (await f.items()).find((i) => i.groupId === 'file-alias-a')
  assert.notEqual(after.evidence, before)
  // Catalogue, history and bytes are untouched by proposing.
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files WHERE present=1')!.n, 10)
  assert.match(String(await readFile(f.files.plain.path)), /synthetic-plain/)
})

test('durable pause: demotion, new profile, age-limit change and lifecycle change pause the exact revision and never resume', async (t) => {
  const f = await libraryRetentionFixture(t)
  await f.addFile('alpha')
  f.everyone('alpha')
  await f.enableLifecycle()
  const pauses: string[] = []
  const expectPause = async (change: () => void, undo: () => void, reason: string) => {
    await f.configure(['films'], 30)
    change()
    const read = async () => f.ok(await f.ret('status', 'GET', undefined, f.guest))
    const status = await read()
    assert.equal(status.policy.state, 'paused')
    assert.equal(status.policy.reason, reason)
    undo()
    // Restoring the dependency never resumes the old revision.
    assert.equal((await read()).policy.state, 'paused')
    assert.equal((await f.pass()).outcome, 'paused')
    pauses.push(reason)
  }
  // A second administrator keeps the API reachable while the confirming one is demoted.
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.guestAccount)
  await expectPause(
    () =>
      f.store.run(
        "INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES('newcomer',?,'New','blue',0)",
        f.guestAccount,
      ),
    () => f.store.run("UPDATE profiles SET disabled=1 WHERE id='newcomer'"),
    'participants-changed',
  )
  await expectPause(
    () => f.store.run("UPDATE profiles SET age_limit=16 WHERE id='viewer'"),
    () => f.store.run("UPDATE profiles SET age_limit=NULL WHERE id='viewer'"),
    'participants-changed',
  )
  await expectPause(
    () => f.store.run("UPDATE media_lifecycle_policy SET revision=revision+1 WHERE id='library'"),
    () => {},
    'lifecycle-changed',
  )
  // Last: demoting the confirming administrator also pauses library recovery
  // actions they enabled, so nothing can be re-confirmed afterwards here.
  await expectPause(
    () => f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.owner),
    () => f.store.run('UPDATE profiles SET is_manager=1 WHERE id=?', f.owner),
    'administrator-changed',
  )
  assert.deepEqual(pauses.length, 4)
  // Every pause is an immutable event with its own revision.
  const events = f.store.all(
    "SELECT action,reason FROM library_retention_policy_events WHERE action='paused'",
  )
  assert.equal(events.length, 4)
  assert.throws(() => f.store.run('DELETE FROM library_retention_policy_events'), /immutable/)
})

test('an observed dependency loss survives a refused transaction, but never pauses a newer policy', async (t) => {
  const f = await libraryRetentionFixture(t)
  await f.addFile('alpha')
  f.everyone('alpha')
  await f.enableLifecycle()
  await f.configure(['films'], 30)
  await f.pass()
  const [item] = await f.items()
  // The dependency changes and its observation happens inside a refused write.
  f.store.run(
    "INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES('late',?,'Late','blue',0)",
    f.guestAccount,
  )
  const refused = await f.ret('review-previews', 'POST', {
    proposalId: item.proposalId,
    items: [{ groupId: item.groupId, evidence: item.evidence }],
  })
  assert.equal(refused.status, 409, refused.text)
  const row = f.store.one("SELECT state,reason FROM library_retention_policy WHERE id='library'")!
  assert.deepEqual({ ...row }, { state: 'paused', reason: 'participants-changed' })
  // A newer reviewed policy (with the new scope) is not paused by the old observation.
  const fresh = await f.configure(['films'], 30)
  assert.equal(fresh.policy.state, 'active')
  assert.equal((await f.status()).policy.state, 'active')
})

test('bounded worker: chunked keyset cursor, per-pass and pending caps, no starvation, lease exclusion and dismissal', async (t) => {
  const f = await libraryRetentionFixture(t)
  for (let i = 0; i < 300; i++) {
    const name = `bulk-${String(i).padStart(3, '0')}`
    await f.addFile(name)
    f.everyone(name)
  }
  await f.enableLifecycle()
  await f.configure(['films'], 30)
  const first = await f.pass()
  assert.equal(first.outcome, 'more')
  assert.equal(first.proposed, 64)
  for (let i = 0; i < 3; i++) await f.pass()
  const status = await f.status()
  assert.equal(status.pending.items, 256)
  assert.equal(status.pending.capped, true)
  const capped = await f.pass()
  assert.equal(capped.outcome, 'capped')
  assert.equal(capped.proposed, 0)
  // Dismiss one full proposal: room frees, and the cursor continues with the
  // undispatched later files instead of starving them.
  const [newest] = await f.proposals()
  const dismissal = f.ok(
    await f.ret(`proposals/${newest.id}/dismiss`, 'POST', { acknowledge: true }),
  )
  assert.equal(dismissal.dismissed, 64)
  const again = f.ok(await f.ret(`proposals/${newest.id}/dismiss`, 'POST', { acknowledge: true }))
  assert.equal(again.replayed, true)
  const next = await f.pass()
  assert.equal(next.proposed, 44)
  const proposed = await f.proposed()
  assert.ok(proposed.includes('file-bulk-299'))
  // Dismissed files are not proposed again under the same revision.
  const dismissed = f.store.all(
    "SELECT group_id FROM library_retention_proposal_items WHERE state='dismissed'",
  )
  f.store.run("UPDATE library_retention_worker SET cursor_library=0,cursor_after=''")
  await f.pass()
  for (const d of dismissed)
    assert.equal(
      f.store.one(
        "SELECT COUNT(*) n FROM library_retention_proposal_items WHERE group_id=? AND state='pending'",
        d.group_id,
      )!.n,
      0,
    )
  // A live lease held by another process excludes this one; an expired one does not.
  const db = new DatabaseSync(f.database)
  db.exec('PRAGMA busy_timeout=5000')
  db.prepare("UPDATE library_retention_worker SET lease_owner='other',lease_until=?").run(
    Date.now() + 60000,
  )
  assert.equal((await f.pass()).outcome, 'busy')
  db.prepare('UPDATE library_retention_worker SET lease_until=?').run(Date.now() - 1)
  db.close()
  assert.notEqual((await f.pass()).outcome, 'busy')
  // Proposal items are immutable evidence.
  assert.throws(
    () => f.store.run("UPDATE library_retention_proposal_items SET evidence='x'"),
    /immutable/,
  )
})

test('restore contract: operations.ts repeats the exact statements and turns retention off', async (t) => {
  const source = await readFile('src/server/operations.ts', 'utf8')
  const island = source.slice(
    source.indexOf('// BEGIN library-retention restore island'),
    source.indexOf('// END library-retention restore island'),
  )
  const inline = [...island.matchAll(/^\s+(["'])(.*)\1,$/gm)].map((m) => m[2].replace(/\\'/g, "'"))
  assert.deepEqual(inline, LIBRARY_RETENTION_RESTORE_SQL)
  const f = await libraryRetentionFixture(t)
  await f.addFile('alpha')
  f.everyone('alpha')
  await f.enableLifecycle()
  await f.configure(['films'], 30)
  await f.pass()
  f.store.close()
  const db = new DatabaseSync(f.database)
  disableRestoredLibraryRetention(db)
  const policy = db
    .prepare('SELECT state,reason,revision FROM library_retention_policy')
    .get() as any
  assert.equal(policy.state, 'off')
  assert.equal(policy.reason, 'restored')
  assert.equal(
    (
      db
        .prepare("SELECT COUNT(*) n FROM library_retention_proposal_items WHERE state='restored'")
        .get() as any
    ).n,
    1,
  )
  db.close()
})

test('catalogue identity helpers stay unchanged by proposing (control)', async (t) => {
  const f = await libraryRetentionFixture(t)
  const file = await f.addFile('alpha')
  const before = catalogueIdentity(file.path)
  recordCatalogueIdentity(f.store, file.fileId, before)
  assert.deepEqual(catalogueIdentity(file.path), before)
})
