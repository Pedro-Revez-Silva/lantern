import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { Store, id } from '../src/server/store.ts'
import { active } from '../src/server/domain.ts'
import { BackgroundWorker, automationStatus } from '../src/server/jobs.ts'
import {
  JOB_EVENT_RETENTION_RESTORE_SQL,
  confirmJobEventRetention,
  disableJobEventRetention,
  disableRestoredJobEventRetention,
  ensureJobEventRetentionSchema,
  jobEventRetentionStatus,
  previewJobEventRetention,
  runJobEventRetentionPass,
  startJobEventRetention,
} from '../src/server/job-retention.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import {
  DAY,
  NOW,
  count,
  events,
  household,
  job,
  join,
  scratch,
  secondAdmin,
  snapshot,
} from './helpers/job-retention.ts'
import type { Profile } from '../src/lib/types.ts'

const OLD = NOW - 200 * DAY
const old = (n: number, start = OLD) => Array.from({ length: n }, (_, i) => start + i * 1000)

/** Preview + confirm a policy as `profile`, returning the confirmation. */
function enable(
  store: Store,
  profile: Profile | (() => Profile),
  retentionDays = 90,
  keepPerJob = 10,
  now = NOW,
) {
  const fresh = typeof profile === 'function' ? profile : () => profile
  const preview = previewJobEventRetention(
    store,
    fresh(),
    {
      retentionDays,
      keepPerJob,
      expectedRevision: jobEventRetentionStatus(store, fresh()).policy.revision,
    },
    now,
  )
  return {
    preview,
    confirmation: confirmJobEventRetention(
      store,
      fresh,
      preview.id,
      { digest: preview.digest, acknowledge: true },
      now,
    ),
  }
}

test('retention is off by default; status and review never delete or enable anything', async (t) => {
  const { store, admin } = await household(t)
  const finished = job(store, 'completed')
  events(store, finished, old(40))
  ensureJobEventRetentionSchema(store)
  const before = snapshot(store, ['job_event_retention_previews'])
  const status = jobEventRetentionStatus(store, admin)
  assert.equal(status.policy.state, 'off')
  assert.equal(status.policy.retentionDays, 90)
  assert.equal(status.policy.keepPerJob, 10)
  assert.equal(status.lastPass, null)
  assert.deepEqual(status.counts, { events: 40, jobs: 1 })
  assert.deepEqual(runJobEventRetentionPass(store, { now: NOW }), { outcome: 'off', deleted: 0 })
  const preview = previewJobEventRetention(
    store,
    admin,
    { retentionDays: 90, keepPerJob: 10, expectedRevision: 0 },
    NOW,
  )
  assert.equal(preview.counts.eligibleEvents, 30)
  assert.equal(preview.counts.eligibleJobs, 1)
  assert.equal(preview.counts.protectedLatest, 10)
  assert.equal(preview.cutoff, NOW - 90 * DAY)
  assert.equal(preview.estimatedPasses, 1)
  assert.equal(preview.expiresAt, NOW + 10 * 60000)
  assert.equal(preview.change, false)
  assert.equal(runJobEventRetentionPass(store, { now: NOW }).outcome, 'off')
  // Only the expiring review row was written; every other table is byte-identical.
  assert.deepEqual(snapshot(store, ['job_event_retention_previews']), before)
  assert.equal(store.one('SELECT COUNT(*) n FROM job_event_retention')!.n, 0)
  assert.equal(store.one('SELECT COUNT(*) n FROM job_event_retention_previews')!.n, 1)
  assert.equal(count(store), 40)
})

test('direct functions validate strictly and require a fresh native administrator', async (t) => {
  const { store, admin, accountId } = await household(t)
  const bad: unknown[] = [
    { retentionDays: 6, keepPerJob: 10, expectedRevision: 0 },
    { retentionDays: 3651, keepPerJob: 10, expectedRevision: 0 },
    { retentionDays: 90, keepPerJob: 9, expectedRevision: 0 },
    { retentionDays: 90, keepPerJob: 101, expectedRevision: 0 },
    { retentionDays: 90.5, keepPerJob: 10, expectedRevision: 0 },
    { retentionDays: '90', keepPerJob: 10, expectedRevision: 0 },
    { retentionDays: 90, keepPerJob: 10 },
    { retentionDays: 90, keepPerJob: 10, expectedRevision: -1 },
    { retentionDays: 90, keepPerJob: 10, expectedRevision: 0, enabled: true },
    null,
    [],
  ]
  for (const input of bad)
    assert.throws(
      () => previewJobEventRetention(store, admin, input, NOW),
      (e: { status?: number }) => e.status === 400,
    )
  for (const [days, keep] of [
    [7, 10],
    [3650, 100],
  ])
    assert.equal(
      previewJobEventRetention(
        store,
        admin,
        { retentionDays: days, keepPerJob: keep, expectedRevision: 0 },
        NOW,
      ).proposal.retentionDays,
      days,
    )
  const preview = previewJobEventRetention(
    store,
    admin,
    { retentionDays: 30, keepPerJob: 10, expectedRevision: 0 },
    NOW,
  )
  for (const input of [
    { digest: preview.digest },
    { digest: preview.digest, acknowledge: false },
    { digest: 'x', acknowledge: true },
    { digest: preview.digest, acknowledge: true, extra: 1 },
  ])
    assert.throws(
      () => confirmJobEventRetention(store, () => admin, preview.id, input, NOW),
      (e: { status?: number }) => e.status === 400,
    )
  assert.throws(
    () =>
      confirmJobEventRetention(
        store,
        () => admin,
        '../x',
        { digest: preview.digest, acknowledge: true },
        NOW,
      ),
    (e: { status?: number }) => e.status === 404,
  )
  assert.throws(
    () => runJobEventRetentionPass(store, { now: NOW, batch: 501 }),
    (e: { status?: number }) => e.status === 400,
  )
  // A child profile and a non-admin household cannot see or change retention.
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('child',?,'Child','blue',6)",
    accountId,
  )
  const child = { ...admin, id: 'child', isManager: false }
  assert.throws(
    () => jobEventRetentionStatus(store, child),
    (e: { status?: number }) => e.status === 403,
  )
  store.run('UPDATE accounts SET is_admin=0 WHERE id=?', accountId)
  assert.throws(
    () => jobEventRetentionStatus(store, admin),
    (e: { status?: number }) => e.status === 403,
  )
  assert.throws(
    () =>
      confirmJobEventRetention(
        store,
        () => admin,
        preview.id,
        { digest: preview.digest, acknowledge: true },
        NOW,
      ),
    (e: { status?: number }) => e.status === 403,
  )
  const demo = { ...admin, accountId: 'demo-household' }
  assert.throws(
    () => jobEventRetentionStatus(store, demo),
    (e: { status?: number }) => e.status === 403,
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM job_event_retention')!.n, 0)
})

test('cutoff is strict, ties protect every display order and each job keeps its latest events', async (t) => {
  const { store, admin } = await household(t)
  const cutoff = NOW - 90 * DAY
  // Ten newer events, then one exactly at the cutoff (kept) and one 1 ms older (removed).
  const boundary = job(store, 'completed')
  events(store, boundary, [
    cutoff - 1,
    cutoff,
    ...Array.from({ length: 10 }, (_, i) => cutoff + 1 + i),
  ])
  // 22 events sharing one old timestamp, ids inserted in descending order so
  // id order and insertion order disagree: only rows outside both latest-10 sets go.
  const ties = job(store, 'failed')
  const tieIds = Array.from({ length: 22 }, (_, i) => (99 - i).toString().padStart(32, '0'))
  events(store, ties, Array(22).fill(OLD), tieIds)
  // 12 tied events: the two orders together protect all 12.
  const allProtected = job(store, 'cancelled')
  events(
    store,
    allProtected,
    Array(12).fill(OLD),
    tieIds.slice(0, 12).map((s) => 'a' + s.slice(1)),
  )
  const before = automationStatus(store, admin).jobs.map((j) => [j.id, JSON.stringify(j.events)])
  const { preview } = enable(store, admin)
  assert.equal(preview.counts.eligibleEvents, 1 + 2)
  assert.equal(preview.counts.eligibleJobs, 2)
  assert.equal(preview.counts.protectedRecent, 11)
  assert.equal(runJobEventRetentionPass(store, { now: NOW }).deleted, 3)
  assert.equal(count(store, 'job_id=?', boundary), 11)
  assert.equal(count(store, 'job_id=? AND at=?', boundary, cutoff), 1)
  assert.equal(count(store, 'job_id=? AND at=?', boundary, cutoff - 1), 0)
  // Rowids 11 and 12 of the tie job are outside both latest-10 orders.
  const remaining = store
    .all('SELECT id FROM background_events WHERE job_id=? ORDER BY id', ties)
    .map((r) => r.id)
  assert.equal(remaining.length, 20)
  assert.ok(!remaining.includes(tieIds[10]) && !remaining.includes(tieIds[11]))
  assert.equal(count(store, 'job_id=?', allProtected), 12)
  // The history the automation panel shows is unchanged.
  assert.deepEqual(
    automationStatus(store, admin).jobs.map((j) => [j.id, JSON.stringify(j.events)]),
    before,
  )
  assert.equal(runJobEventRetentionPass(store, { now: NOW }).deleted, 0)
})

test('only finished jobs without an unexpired lease lose events; job rows and controls are retained', async (t) => {
  const { store, admin } = await household(t)
  const jobs: Record<string, string> = {}
  for (const state of [
    'queued',
    'running',
    'waiting',
    'retry',
    'review',
    'completed',
    'failed',
    'cancelled',
  ])
    events(
      store,
      (jobs[state] = job(
        store,
        state,
        // A live lease keeps the idle worker below from (correctly) recovering it.
        state === 'running' ? { leaseUntil: Date.now() + 3600000 } : {},
      )),
      old(15),
    )
  const leased = job(store, 'completed', { leaseUntil: NOW + 60000 })
  events(store, leased, old(15))
  const expired = job(store, 'cancelled', { leaseUntil: NOW - 1 })
  events(store, expired, old(15))
  const jobsBefore = store.all('SELECT * FROM background_jobs ORDER BY id')
  const unrelated = snapshot(store, [
    'background_events',
    'job_event_retention',
    'job_event_retention_previews',
  ])
  const { preview } = enable(store, admin)
  assert.equal(preview.counts.protectedActive, 5 * 15 + 15)
  assert.equal(preview.counts.eligibleEvents, 4 * 5)
  assert.equal(runJobEventRetentionPass(store, { now: NOW }).deleted, 20)
  for (const state of ['queued', 'running', 'waiting', 'retry', 'review'])
    assert.equal(count(store, 'job_id=?', jobs[state]), 15, state)
  for (const state of ['completed', 'failed', 'cancelled'])
    assert.equal(count(store, 'job_id=?', jobs[state]), 10, state)
  assert.equal(count(store, 'job_id=?', leased), 15)
  assert.equal(count(store, 'job_id=?', expired), 10)
  // Every job row (state, message, attempts, signature, data, lease) is unchanged,
  // and every table other than the event log and retention bookkeeping too.
  assert.deepEqual(store.all('SELECT * FROM background_jobs ORDER BY id'), jobsBefore)
  assert.deepEqual(
    snapshot(store, ['background_events', 'job_event_retention', 'job_event_retention_previews']),
    unrelated,
  )
  // Deduplication still holds and an idle worker reconciles nothing differently.
  assert.throws(() =>
    store.run(
      'INSERT INTO background_jobs (id,kind,target) SELECT ?,kind,target FROM background_jobs WHERE id=?',
      id(),
      jobs.completed,
    ),
  )
  await new BackgroundWorker(store).runOnce()
  assert.deepEqual(store.all('SELECT * FROM background_jobs ORDER BY id'), jobsBefore)
  const status = jobEventRetentionStatus(store, admin)
  assert.equal(status.lastPass?.deleted, 20)
  assert.equal(status.lastPass?.outcome, 'complete')
  assert.equal(status.totalDeleted, 20)
})

test('passes are bounded, resume after restart and leave the policy revision alone', async (t) => {
  const root = await scratch(t)
  const path = join(root, 'lantern.sqlite')
  const first = await household(t, path)
  const finished = job(first.store, 'completed')
  events(first.store, finished, old(1210))
  const { confirmation } = enable(first.store, first.admin)
  const revision = confirmation.status.policy.revision
  assert.deepEqual(runJobEventRetentionPass(first.store, { now: NOW }), {
    outcome: 'more',
    deleted: 500,
  })
  assert.deepEqual(runJobEventRetentionPass(first.store, { now: NOW, batch: 100 }), {
    outcome: 'more',
    deleted: 100,
  })
  first.store.close()
  // Restart: the confirmed policy persists and the next pass continues.
  const store = new Store(path, { demo: false })
  t.after(() => store.close())
  assert.deepEqual(runJobEventRetentionPass(store, { now: NOW }), { outcome: 'more', deleted: 500 })
  assert.deepEqual(runJobEventRetentionPass(store, { now: NOW }), {
    outcome: 'complete',
    deleted: 100,
  })
  assert.equal(count(store), 10)
  const status = jobEventRetentionStatus(store, first.admin)
  assert.equal(status.policy.revision, revision)
  assert.equal(status.totalDeleted, 1200)
  // The oldest events go first.
  assert.equal(store.one('SELECT MIN(at) at FROM background_events')!.at, OLD + 1200 * 1000)
})

test('another connection reviving, leasing or changing policy before deletion is honoured', async (t) => {
  const root = await scratch(t)
  const path = join(root, 'lantern.sqlite')
  const { store, admin } = await household(t, path)
  const revived = job(store, 'cancelled'),
    leased = job(store, 'failed'),
    plain = job(store, 'completed')
  for (const j of [revived, leased, plain]) events(store, j, old(30))
  enable(store, admin)
  const other = new DatabaseSync(path)
  t.after(() => other.close())
  other.exec('PRAGMA busy_timeout=2000')
  // A competing writer holds the database: the pass fails atomically.
  store.db.exec('PRAGMA busy_timeout=50')
  other.exec('BEGIN IMMEDIATE')
  other.prepare("UPDATE background_jobs SET state='queued' WHERE id=?").run(revived)
  other.prepare('UPDATE background_jobs SET lease_until=? WHERE id=?').run(NOW + 60000, leased)
  assert.throws(() => runJobEventRetentionPass(store, { now: NOW }))
  assert.equal(count(store), 90)
  other.exec('COMMIT')
  // Rechecked inside the deleting transaction: the revived and leased jobs keep everything.
  assert.equal(runJobEventRetentionPass(store, { now: NOW }).deleted, 20)
  assert.equal(count(store, 'job_id=?', revived), 30)
  assert.equal(count(store, 'job_id=?', leased), 30)
  assert.equal(count(store, 'job_id=?', plain), 10)
  // Back to finished, but another connection widened the latest-kept count first.
  other
    .prepare("UPDATE background_jobs SET state='completed',lease_until=0 WHERE id IN (?,?)")
    .run(revived, leased)
  other.prepare('UPDATE job_event_retention SET keep_per_job=25').run()
  assert.equal(runJobEventRetentionPass(store, { now: NOW }).deleted, 10)
  assert.equal(count(store, 'job_id=?', revived), 25)
  // Turned off from another connection: nothing more is deleted.
  other.prepare("UPDATE job_event_retention SET enabled=0,state='off'").run()
  other.prepare('UPDATE job_event_retention SET keep_per_job=10').run()
  assert.equal(runJobEventRetentionPass(store, { now: NOW }).outcome, 'off')
  assert.equal(count(store), 60)
})

test('reviews expire, bind to profile and revision, and confirm at most once', async (t) => {
  const { store, admin } = await household(t)
  const other = await secondAdmin(store)
  events(store, job(store, 'completed'), old(20))
  const input = { retentionDays: 90, keepPerJob: 10, expectedRevision: 0 }
  const expired = previewJobEventRetention(store, admin, input, NOW)
  assert.throws(
    () =>
      confirmJobEventRetention(
        store,
        () => admin,
        expired.id,
        { digest: expired.digest, acknowledge: true },
        expired.expiresAt,
      ),
    (e: { status?: number; message?: string }) => e.status === 409 && /expired/.test(e.message!),
  )
  // A newer review from the same profile supersedes the older pending one.
  const older = previewJobEventRetention(store, admin, input, NOW)
  const mine = previewJobEventRetention(store, admin, input, NOW)
  assert.throws(
    () =>
      confirmJobEventRetention(
        store,
        () => admin,
        older.id,
        { digest: older.digest, acknowledge: true },
        NOW,
      ),
    (e: { status?: number }) => e.status === 404,
  )
  // Another administrator cannot confirm my review, nor with a mismatched digest.
  assert.throws(
    () =>
      confirmJobEventRetention(
        store,
        () => other.profile,
        mine.id,
        { digest: mine.digest, acknowledge: true },
        NOW,
      ),
    (e: { status?: number }) => e.status === 404,
  )
  const theirs = previewJobEventRetention(store, other.profile, { ...input, keepPerJob: 20 }, NOW)
  assert.throws(
    () =>
      confirmJobEventRetention(
        store,
        () => admin,
        mine.id,
        { digest: theirs.digest, acknowledge: true },
        NOW,
      ),
    (e: { status?: number }) => e.status === 409,
  )
  // They confirm first: my review is now stale and cannot be applied.
  confirmJobEventRetention(
    store,
    () => other.profile,
    theirs.id,
    { digest: theirs.digest, acknowledge: true },
    NOW,
  )
  assert.throws(
    () =>
      confirmJobEventRetention(
        store,
        () => admin,
        mine.id,
        { digest: mine.digest, acknowledge: true },
        NOW,
      ),
    (e: { status?: number; message?: string }) => e.status === 409 && /changed/.test(e.message!),
  )
  assert.throws(
    () => previewJobEventRetention(store, admin, input, NOW),
    (e: { status?: number }) => e.status === 409,
  )
  // A repeated confirmation (a lost reply) is answered without applying twice,
  // even after the review would otherwise have expired.
  const replay = confirmJobEventRetention(
    store,
    () => other.profile,
    theirs.id,
    { digest: theirs.digest, acknowledge: true },
    NOW + 3600000,
  )
  assert.equal(replay.replayed, true)
  assert.equal(replay.status.policy.revision, 1)
  assert.equal(replay.status.policy.keepPerJob, 20)
  assert.equal(replay.status.policy.confirmedByYou, true)
  assert.equal(jobEventRetentionStatus(store, admin).policy.confirmedByYou, false)
  // Same settings again are refused; a change is marked as one.
  assert.throws(
    () =>
      previewJobEventRetention(
        store,
        admin,
        { retentionDays: 90, keepPerJob: 20, expectedRevision: 1 },
        NOW,
      ),
    (e: { status?: number }) => e.status === 400,
  )
  const change = previewJobEventRetention(
    store,
    admin,
    { retentionDays: 30, keepPerJob: 20, expectedRevision: 1 },
    NOW,
  )
  assert.equal(change.change, true)
  assert.equal(count(store), 20, 'no review or confirmation deletes by itself')
})

test('confirmation rechecks the live profile inside the write; switches leave nothing behind', async (t) => {
  const { store, admin, device } = await household(t)
  const preview = previewJobEventRetention(
    store,
    admin,
    { retentionDays: 90, keepPerJob: 10, expectedRevision: 0 },
    NOW,
  )
  const switched = () => {
    throw Object.assign(new Error('The active profile changed.'), { status: 409 })
  }
  assert.throws(
    () =>
      confirmJobEventRetention(
        store,
        switched,
        preview.id,
        { digest: preview.digest, acknowledge: true },
        NOW,
      ),
    /active profile changed/,
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM job_event_retention')!.n, 0)
  assert.equal(
    store.one('SELECT confirmed_at FROM job_event_retention_previews')!.confirmed_at,
    null,
  )
  const live = () => active(store, device)
  assert.equal(
    confirmJobEventRetention(
      store,
      live,
      preview.id,
      { digest: preview.digest, acknowledge: true },
      NOW,
    ).status.policy.state,
    'on',
  )
})

test('a demoted or disabled enabling administrator pauses retention without deleting', async (t) => {
  const { store, admin, accountId } = await household(t)
  const other = await secondAdmin(store)
  const finished = job(store, 'completed')
  events(store, finished, old(30))
  enable(store, admin)
  store.run('UPDATE accounts SET is_admin=0 WHERE id=?', accountId)
  assert.deepEqual(runJobEventRetentionPass(store, { now: NOW }), { outcome: 'paused', deleted: 0 })
  assert.equal(count(store), 30)
  let status = jobEventRetentionStatus(store, other.profile)
  assert.equal(status.policy.state, 'paused')
  assert.equal(status.policy.revision, 2)
  assert.match(status.policy.message, /can no longer manage/)
  assert.equal(status.lastPass?.outcome, 'paused')
  // Regaining rights does not silently resume; it needs a fresh review.
  store.run('UPDATE accounts SET is_admin=1 WHERE id=?', accountId)
  assert.equal(runJobEventRetentionPass(store, { now: NOW }).outcome, 'off')
  assert.equal(count(store), 30)
  // Another administrator confirms; then that profile is disabled.
  enable(store, other.profile)
  store.run('UPDATE profiles SET disabled=1 WHERE id=?', other.profile.id)
  assert.equal(runJobEventRetentionPass(store, { now: NOW }).outcome, 'paused')
  assert.equal(count(store), 30)
  // Turning it off is allowed for any administrator, deletes nothing and is idempotent.
  status = disableJobEventRetention(store, () => admin, NOW)
  assert.equal(status.policy.state, 'off')
  assert.equal(status.policy.message, '')
  const revision = status.policy.revision
  assert.equal(disableJobEventRetention(store, () => admin, NOW).policy.revision, revision)
  assert.equal(count(store), 30)
  enable(store, admin)
  assert.equal(disableJobEventRetention(store, () => admin, NOW).policy.state, 'off')
  assert.equal(runJobEventRetentionPass(store, { now: NOW }).outcome, 'off')
  assert.equal(count(store), 30)
})

test('the background worker runs only after confirmation and keeps passing while a backlog remains', async (t) => {
  const { store, admin } = await household(t)
  const finished = job(store, 'completed')
  // Synthetic events far in the past relative to the real clock the worker uses.
  events(store, finished, old(1100, Date.now() - 400 * DAY))
  startJobEventRetention(store, { startDelayMs: 0, passMs: 3600000, backlogMs: 5 })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(count(store), 1100, 'nothing runs while off')
  enable(store, admin, 90, 10, Date.now())
  const end = Date.now() + 5000
  while (count(store) > 10 && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
  assert.equal(count(store), 10)
  const status = jobEventRetentionStatus(store, admin)
  assert.equal(status.totalDeleted, 1090)
  assert.equal(status.lastPass?.outcome, 'complete')
})

test('restore turns retention off, clears reviews and keeps every job and history row', async (t) => {
  const root = await scratch(t)
  const database = join(root, 'source.sqlite')
  const { store, admin } = await household(t, database)
  const finished = job(store, 'completed'),
    queued = job(store, 'queued')
  events(store, finished, old(30))
  events(store, queued, old(30))
  store.run("INSERT INTO titles (id,name) VALUES ('restore-title','Restore Title')")
  store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,updated_at) VALUES (?,'restore-title','restore-title',30,100,0,'2026-01-01 00:00:00')",
    admin.id,
  )
  enable(store, admin)
  previewJobEventRetention(
    store,
    admin,
    { retentionDays: 30, keepPerJob: 10, expectedRevision: 1 },
    NOW,
  )
  const progress = store.all('SELECT * FROM progress ORDER BY rowid')
  const eventRows = store.all('SELECT * FROM background_events ORDER BY rowid')
  await createBackup({ database, destination: join(root, 'backup') })
  const restored = await restoreBackup({
    source: join(root, 'backup'),
    destination: join(root, 'restored'),
  })
  const db = new DatabaseSync(restored.database, { readOnly: true })
  try {
    const row = db.prepare('SELECT * FROM job_event_retention').get()!
    assert.equal(row.enabled, 0)
    assert.equal(row.state, 'off')
    assert.equal(row.actor_id, null)
    assert.equal(row.revision, 2)
    assert.match(String(row.message), /Restored from backup/)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM job_event_retention_previews').get()!.n, 0)
    assert.deepEqual(
      db
        .prepare('SELECT * FROM background_events ORDER BY rowid')
        .all()
        .map((r) => ({ ...r })),
      eventRows.map((r) => ({ ...r })),
    )
    assert.deepEqual(
      db
        .prepare('SELECT * FROM progress ORDER BY rowid')
        .all()
        .map((r) => ({ ...r })),
      progress.map((r) => ({ ...r })),
    )
    assert.equal(db.prepare('SELECT COUNT(*) n FROM background_jobs').get()!.n, 2)
  } finally {
    db.close()
  }
  // The source is untouched, and the restored instance never prunes on its own.
  assert.equal(jobEventRetentionStatus(store, admin).policy.state, 'on')
  const instance = new Store(restored.database, { demo: false })
  t.after(() => instance.close())
  // Restore cancels unfinished jobs, which makes them finished: still nothing is deleted.
  assert.equal(runJobEventRetentionPass(instance, { now: NOW }).outcome, 'off')
  assert.equal(count(instance), 60)
})

test('the standalone restore SQL matches the reference helper and old backups still restore', async (t) => {
  const source = await readFile('src/server/operations.ts', 'utf8')
  assert.equal(/from '\.\/job-retention/.test(source), false, 'operations.ts stays standalone')
  for (const statement of Object.values(JOB_EVENT_RETENTION_RESTORE_SQL))
    assert.ok(source.includes(statement), statement)
  // Behavioural equivalence on two identical databases.
  const root = await scratch(t)
  const rows: unknown[] = []
  for (const mode of ['cli', 'helper']) {
    const database = join(root, `${mode}.sqlite`)
    const { store, admin } = await household(t, database)
    enable(store, admin)
    previewJobEventRetention(
      store,
      admin,
      { retentionDays: 30, keepPerJob: 10, expectedRevision: 1 },
      NOW,
    )
    store.close()
    let path = database
    if (mode === 'cli') {
      await createBackup({ database, destination: join(root, `${mode}-backup`) })
      path = (
        await restoreBackup({
          source: join(root, `${mode}-backup`),
          destination: join(root, `${mode}-restored`),
        })
      ).database
    }
    const db = new DatabaseSync(path)
    if (mode === 'helper') disableRestoredJobEventRetention(db, NOW)
    const {
      updated_at: _u,
      confirmed_at: _c,
      ...policy
    } = { ...db.prepare('SELECT * FROM job_event_retention').get()! }
    rows.push([policy, db.prepare('SELECT COUNT(*) n FROM job_event_retention_previews').get()!.n])
    db.close()
  }
  assert.deepEqual(rows[0], rows[1])
  // A backup made before this feature existed restores without the tables.
  const legacy = join(root, 'legacy.sqlite')
  const plain = new Store(legacy, { demo: false })
  plain.close()
  await createBackup({ database: legacy, destination: join(root, 'legacy-backup') })
  const restored = await restoreBackup({
    source: join(root, 'legacy-backup'),
    destination: join(root, 'legacy-restored'),
  })
  const db = new DatabaseSync(restored.database, { readOnly: true })
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE name='job_event_retention'").get(),
    undefined,
  )
  db.close()
  const helperOnly = new DatabaseSync(':memory:')
  disableRestoredJobEventRetention(helperOnly)
  helperOnly.close()
})
