/**
 * Recording retention across real OS processes sharing one on-disk SQLite
 * database and archive: two workers, crashes at every attempt boundary, an
 * expired worker resuming after another took over, and administrator/progress/
 * policy changes committed while a confirmation waits for the write lock. The
 * reviewed hide's own commit transaction is also exercised deterministically.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { resolve } from 'node:path'
import { setRecordingRetentionTestHooks } from '../src/server/recording-retention.ts'
import { retentionFixture, DAY } from './helpers/recording-retention.ts'

const CHILD = resolve(import.meta.dirname, 'helpers/recording-retention-child.mts')
type Fixture = Awaited<ReturnType<typeof retentionFixture>>

function child(args: string[]) {
  const proc = fork(CHILD, args, {
    execArgv: ['--experimental-strip-types', '--max-old-space-size=512'],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  const messages: any[] = []
  const waiters: [(m: any) => boolean, (m: any) => void][] = []
  proc.on('message', (m) => {
    messages.push(m)
    for (const w of [...waiters])
      if (w[0](m)) {
        waiters.splice(waiters.indexOf(w), 1)
        w[1](m)
      }
  })
  const exited = new Promise<{ code: number | null; signal: string | null }>((done) =>
    proc.on('exit', (code, signal) => done({ code, signal })),
  )
  const message = (match: (m: any) => boolean, ms = 30000) =>
    new Promise<any>((done, failed) => {
      const found = messages.find(match)
      if (found) return done(found)
      const timer = setTimeout(
        () => failed(new Error(`child timeout: ${JSON.stringify(messages)}`)),
        ms,
      )
      waiters.push([match, (m) => (clearTimeout(timer), done(m))])
    })
  return { proc, message, exited }
}
const kill = (proc: ChildProcess) => {
  if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
}
async function setupHide(t: any, mode: 'hide' | 'propose' = 'hide') {
  const f = await retentionFixture(t)
  await f.enable()
  const old = Date.now() - 60 * DAY
  f.progress('A', f.owner.id, { at: old })
  f.progress('K', f.owner.id, { at: old })
  await f.configure({ basis: 'completion', days: 30, mode })
  return f
}
const pass = (f: Fixture, lease: number, point = 'none', how = 'none') =>
  child(['pass', f.path, f.recordingsRoot, String(lease), point, how])
const hiddenOnce = (f: Fixture) => {
  assert.equal(f.operations(), 1, 'exactly one reviewed hide operation')
  assert.equal(f.hideState(f.ids.A).state, 'hidden')
  assert.equal(f.hideState(f.ids.K).state, 'hidden')
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM recording_lifecycle_audit WHERE kind='hidden'")!.n,
    2,
  )
}
const leaseGone = async (f: Fixture) => {
  const until = Number(
    f.store.one('SELECT lease_until FROM recording_retention_worker')!.lease_until,
  )
  await new Promise((r) => setTimeout(r, Math.max(0, until - Date.now() + 50)))
}

test('two worker processes at once apply each hide exactly once', async (t) => {
  const f = await setupHide(t)
  const native = f.native(),
    archive = await f.archive()
  const one = pass(f, 60000),
    two = pass(f, 60000)
  t.after(() => (kill(one.proc), kill(two.proc)))
  const results = await Promise.all([one.message((m) => m.result), two.message((m) => m.result)])
  await Promise.all([one.exited, two.exited])
  hiddenOnce(f)
  const outcomes = results.map((r) => r.result.outcome).sort()
  assert.equal(
    results.reduce((n, r) => n + r.result.hidden, 0),
    2,
    JSON.stringify(results),
  )
  assert.ok(outcomes.includes('complete'), JSON.stringify(outcomes))
  assert.equal(f.native(), native)
  assert.deepEqual(await f.archive(), archive)
  console.log(JSON.stringify({ outcomes }))
})

for (const crash of ['intent', 'prepared', 'applied'] as const)
  test(`a worker killed at '${crash}' is recovered truthfully by another process, never twice`, async (t) => {
    const f = await setupHide(t)
    const native = f.native(),
      archive = await f.archive()
    const dead = pass(f, 1500, crash, 'kill')
    t.after(() => kill(dead.proc))
    await dead.message((m) => m.at === crash)
    const exit = await dead.exited
    assert.equal(exit.signal, 'SIGKILL')
    const review = f.store.one("SELECT * FROM recording_retention_reviews WHERE kind='automatic'")!
    assert.equal(review.state, crash === 'intent' ? 'preparing' : 'ready')
    assert.equal(f.operations(), crash === 'applied' ? 1 : 0)
    // A live lease is never stolen; after expiry another process recovers.
    assert.equal((await f.pass()).outcome, 'busy')
    await leaseGone(f)
    const next = await f.pass()
    hiddenOnce(f)
    const reviews = f.store.all(
      "SELECT state,operation_id FROM recording_retention_reviews WHERE kind='automatic' ORDER BY created_at",
    )
    if (crash === 'intent') {
      assert.deepEqual(
        reviews.map((r) => r.state),
        ['abandoned', 'applied'],
      )
      assert.equal(next.hidden, 2)
    } else {
      assert.deepEqual(
        reviews.map((r) => r.state),
        ['applied'],
      )
      assert.equal(next.hidden, 2, 'the recovered attempt is reported by the pass that settled it')
      assert.equal(
        reviews[0].operation_id,
        f.store.one('SELECT id FROM recording_lifecycle_operations')!.id,
      )
    }
    assert.equal((await f.pass()).hidden, 0)
    hiddenOnce(f)
    assert.equal(f.native(), native)
    assert.deepEqual(await f.archive(), archive)
    console.log(JSON.stringify({ crash, reviews: reviews.map((r) => r.state), recovered: next }))
  })

test('an expired, stopped worker that resumes after another took over cannot apply or publish', async (t) => {
  const f = await setupHide(t)
  const stopped = pass(f, 1500, 'prepared', 'stop')
  t.after(() => kill(stopped.proc))
  await stopped.message((m) => m.at === 'prepared')
  await leaseGone(f)
  const takeover = await f.pass()
  assert.equal(takeover.outcome, 'complete')
  hiddenOnce(f)
  const before = f.store.all('SELECT * FROM recording_retention_audit ORDER BY rowid')
  stopped.proc.kill('SIGCONT')
  const resumed = await stopped.message((m) => m.result)
  await stopped.exited
  assert.equal(resumed.result.outcome, 'superseded')
  assert.equal(resumed.result.hidden, 0)
  hiddenOnce(f)
  assert.deepEqual(
    f.store.all('SELECT * FROM recording_retention_audit ORDER BY rowid'),
    before,
    'nothing published',
  )
})

for (const [name, sql, status] of [
  [
    'owner progress saved during the lock wait',
    "UPDATE dvr_progress SET updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE profile_id=(SELECT profile_id FROM dvr_recordings LIMIT 1) AND completed=1",
    409,
  ],
  ['another profile saved progress during the lock wait', null, 409],
  [
    'the confirming administrator demoted during the lock wait',
    'UPDATE accounts SET is_admin=0',
    403,
  ],
  [
    'the policy changed during the lock wait',
    "UPDATE recording_retention_policy SET revision=revision+1,state='paused',reason='owners-changed'",
    409,
  ],
  ['a permanent keep committed during the lock wait', null, 409],
] as const)
  test(`manual confirm refuses when ${name}`, async (t) => {
    const f = await setupHide(t, 'propose')
    await f.pass()
    const [p] = await f.proposals()
    const review = f.ok(await f.review(p.id, [f.ids.A, f.ids.K]), 201)
    const evidence = f.evidence(),
      native = f.native()
    let statement = sql as string | null
    if (name.startsWith('another profile'))
      statement = `INSERT INTO dvr_progress VALUES ('${f.ids.K}','${f.child.id}',1,8,0,CAST(strftime('%s','now') AS INTEGER)*1000)`
    if (name.startsWith('a permanent keep')) {
      const { ensureMediaKeepSchema } = await import('../src/server/media-keep.ts')
      ensureMediaKeepSchema(f.store)
      statement = `INSERT INTO media_keep_current VALUES ('recording','${f.ids.A}',1,1,'x',0)`
    }
    const lock = child(['lock', f.path, '700', statement!])
    t.after(() => kill(lock.proc))
    await lock.message((m) => m.locked)
    const started = Date.now()
    const refused = await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    })
    const waited = Date.now() - started
    await lock.message((m) => m.committed)
    await lock.exited
    assert.equal(refused.status, status, refused.text)
    assert.ok(waited >= 500, `the confirm waited for the other process's lock (${waited} ms)`)
    assert.equal(f.operations(), 0)
    assert.equal(f.hideState(f.ids.A).state, 'available')
    assert.equal(f.evidence(), evidence)
    if (!name.includes('progress')) assert.equal(f.native(), native)
    console.log(JSON.stringify({ case: name, status: refused.status, waitedMs: waited }))
  })

test('changes inside the reviewed hide’s own commit transaction refuse it (manual and automatic)', async (t) => {
  const f = await setupHide(t, 'propose')
  await f.pass()
  const [p] = await f.proposals()
  const review = f.ok(await f.review(p.id, [f.ids.A]), 201)
  let calls = 0
  const phases: string[] = []
  setRecordingRetentionTestHooks(f.store, {
    fresh: ({ kind, inTransaction }) => {
      phases.push(`${kind}:${inTransaction}`)
      if (!inTransaction) return
      calls++
      // Second in-transaction call is the hide's commit transaction (after its claim).
      if (calls === 2)
        f.store.run(
          'UPDATE dvr_progress SET updated_at=updated_at+1 WHERE recording_id=? AND profile_id=?',
          f.ids.A,
          f.owner.id,
        )
    },
  })
  const refused = await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(refused.status, 409, refused.text)
  assert.ok(calls >= 2, JSON.stringify(phases))
  assert.equal(f.operations(), 0)
  assert.equal(f.hideState(f.ids.A).state, 'available')
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM media_claims WHERE kind='lifecycle'")!.n,
    0,
    'the rolled-back claim is released',
  )
  // Without interference the same review applies once.
  setRecordingRetentionTestHooks(f.store, {})
  const done = f.ok(
    await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    }),
  )
  assert.equal(done.replayed, false)
  assert.equal(f.operations(), 1)
  // Automatic: the worker's lease expires exactly at the hide's commit.
  await f.disable()
  await f.configure({ basis: 'completion', days: 30, mode: 'hide' })
  let clock = Date.now(),
    automatic = 0
  setRecordingRetentionTestHooks(f.store, {
    now: () => clock,
    fresh: ({ kind, inTransaction }) => {
      if (kind !== 'automatic' || !inTransaction) return
      automatic++
      // In-transaction calls: preview, claim, then commit.
      if (automatic === 3) clock += 120000
    },
  })
  const expired = await f.pass()
  assert.equal(expired.outcome, 'superseded')
  assert.equal(expired.hidden, 0)
  assert.equal(automatic, 3)
  assert.equal(f.hideState(f.ids.K).state, 'available')
  assert.equal(f.operations(), 1)
  // The durable attempt is completed once by the next owner.
  clock = Date.now() + 130000
  setRecordingRetentionTestHooks(f.store, { now: () => clock })
  const resumed = await f.pass()
  assert.equal(resumed.hidden, 1, JSON.stringify(resumed))
  assert.equal(f.hideState(f.ids.K).state, 'hidden')
  assert.equal(f.operations(), 2)
})
