/**
 * Reviewed persistent enablement of library lifecycle actions and the
 * write-lock authority rechecks of every confirmation (docs/library-quarantine.md).
 * Real handler, on-disk SQLite, separate writer processes and generated media.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  quarantineFixture,
  releaseHelper,
  sha256,
  type QuarantineFixture,
} from './helpers/library-quarantine.ts'
import { Store } from '../src/server/store.ts'
import { vodOwnershipState } from '../src/server/vod-ownership.ts'
import {
  applyLifecyclePolicyAtStartup,
  lifecyclePolicy,
} from '../src/server/media-lifecycle-policy.ts'
import { setQuarantineFaultHook } from '../src/server/media-quarantine.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import {
  LIFECYCLE_POLICY_RESTORE_SQL,
  QUARANTINE_RESTORE_SQL,
} from '../src/server/media-quarantine-state.ts'

after(releaseHelper)

/**
 * Synchronous variant for the test-only 'before-claim' hook: the separate
 * writer holds the lock exactly between the pre-claim checks and the claim
 * transaction, so only the claim-time recheck can see its commit.
 */
function lockedWriteNow(f: QuarantineFixture, sql: string, ms = 700) {
  const ready = join(f.root, `lock-${Date.now()}-${Math.random()}`)
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs');
const db=new DatabaseSync(${JSON.stringify(f.database)});db.exec('PRAGMA busy_timeout=5000');
db.exec('BEGIN IMMEDIATE');fs.writeFileSync(${JSON.stringify(ready)},'1');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${ms});
db.exec(${JSON.stringify(sql)});db.exec('COMMIT');db.close()`,
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  )
  const closed = new Promise<number | null>((done) => child.once('close', done))
  const end = Date.now() + 10000
  while (!existsSync(ready)) {
    if (Date.now() > end) throw new Error('writer did not start')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  }
  return closed
}

/** A separate process takes the SQLite write lock, commits `sql` after `ms`, then exits. */
async function lockedWrite(f: QuarantineFixture, sql: string, ms = 700) {
  const ready = join(f.root, `lock-${Date.now()}-${Math.random()}`)
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs');
const db=new DatabaseSync(${JSON.stringify(f.database)});db.exec('PRAGMA busy_timeout=5000');
db.exec('BEGIN IMMEDIATE');fs.writeFileSync(${JSON.stringify(ready)},'1');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${ms});
db.exec(${JSON.stringify(sql)});db.exec('COMMIT');db.close()`,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let errors = ''
  child.stderr.on('data', (b: Buffer) => (errors += b.toString().slice(0, 2000)))
  const closed = new Promise<number | null>((done) => child.once('close', done))
  const end = Date.now() + 10000
  while (!(await lstat(ready).catch(() => null))) {
    if (Date.now() > end || child.exitCode !== null) assert.fail(`writer did not start: ${errors}`)
    await new Promise((r) => setTimeout(r, 10))
  }
  return async () => assert.equal(await closed, 0, errors)
}

test('off by default; enable and disable are reviewed, once-only and truthful after newer decisions', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  const status = await f.api('status')
  assert.equal(status.body.policy.state, 'off')
  assert.equal(status.body.policy.strictAdmission, false)
  assert.match(status.body.enableExplanation, /Older or untracked players/)
  assert.match(status.body.enableExplanation, /unavailable to everyone until/)
  assert.equal(vodOwnershipState(f.store).strict, false)
  const stale = await f.api('policy-previews', { action: 'enable', expectedRevision: 5 })
  assert.equal(stale.status, 409)
  const off = await f.api('policy-previews', { action: 'disable', expectedRevision: 0 })
  assert.equal(off.status, 409)
  const review = await f.ok('policy-previews', { action: 'enable', expectedRevision: 0 }, 201)
  assert.equal(review.action, 'enable')
  assert.ok(review.expiresAt - Date.now() <= 10 * 60 * 1000)
  const confirm = { digest: review.digest, acknowledge: true }
  assert.equal(
    (await f.api(`policy-previews/${review.id}/confirm`, { digest: review.digest })).status,
    400,
  )
  const applied = await f.ok(`policy-previews/${review.id}/confirm`, confirm, 200)
  assert.equal(applied.replayed, false)
  assert.equal(applied.policy.state, 'active')
  assert.equal(applied.policy.localCutover, 'complete')
  assert.equal(vodOwnershipState(f.store).strict, true, 'strict admission before any action')
  const replay = await f.ok(`policy-previews/${review.id}/confirm`, confirm, 200)
  assert.equal(replay.replayed, true)
  assert.equal(replay.superseded, false)
  const disable = await f.ok(
    'policy-previews',
    { action: 'disable', expectedRevision: applied.policy.revision },
    201,
  )
  const disabled = await f.ok(
    `policy-previews/${disable.id}/confirm`,
    { digest: disable.digest, acknowledge: true },
    200,
  )
  assert.equal(disabled.policy.state, 'off')
  assert.equal(disabled.policy.strictAdmission, true, 'strict admission stays until restart')
  // A replay of the older enable reports the newer decision and changes nothing.
  const late = await f.ok(`policy-previews/${review.id}/confirm`, confirm, 200)
  assert.equal(late.replayed, true)
  assert.equal(late.superseded, true)
  assert.equal(late.policy.state, 'off')
  const events = f.store.all(
    'SELECT action,state FROM media_lifecycle_policy_events ORDER BY revision',
  )
  assert.deepEqual(
    events.map((e) => `${e.action}:${e.state}`),
    ['enable:draining', 'disable:off'],
  )
  // An expired review refuses.
  const again = await f.ok(
    'policy-previews',
    { action: 'enable', expectedRevision: disabled.policy.revision },
    201,
  )
  f.store.run(
    'UPDATE media_lifecycle_policy_previews SET expires_at=? WHERE id=?',
    Date.now() - 1,
    again.id,
  )
  assert.equal(
    (
      await f.api(`policy-previews/${again.id}/confirm`, {
        digest: again.digest,
        acknowledge: true,
      })
    ).status,
    409,
  )
})

test('demotion, disabling or a new age limit pauses the policy without automatic reactivation', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  for (const [change, undo] of [
    ['UPDATE accounts SET is_admin=0 WHERE id=?', 'UPDATE accounts SET is_admin=1 WHERE id=?'],
    [
      'UPDATE accounts SET age_limit=16 WHERE id=?',
      'UPDATE accounts SET age_limit=NULL WHERE id=?',
    ],
    ['UPDATE profiles SET is_manager=0 WHERE id=?', 'UPDATE profiles SET is_manager=1 WHERE id=?'],
    ['UPDATE profiles SET disabled=1 WHERE id=?', 'UPDATE profiles SET disabled=0 WHERE id=?'],
  ]) {
    await f.enable()
    const target = change.startsWith('UPDATE accounts') ? f.account : f.ownerId
    f.store.run(change, target)
    // Observed by any reader (here the internal status), persisted as a pause.
    const paused = lifecyclePolicy(f.store)
    assert.equal(paused.state, 'paused', change)
    assert.equal(paused.reason, 'administrator-changed')
    f.store.run(undo, target)
    const still = await f.api('status')
    assert.equal(still.body.policy.state, 'paused', 'never reactivated automatically')
    const refused = await f.api('quarantine-previews', { fileIds: [f.files.alpha.id] })
    assert.equal(refused.status, 409)
  }
  await f.enable()
  assert.equal((await f.api('status')).body.policy.state, 'active')
  const events = f.store.all(
    "SELECT COUNT(*) n FROM media_lifecycle_policy_events WHERE action='paused'",
  )
  assert.equal(events[0].n, 4)
})

test('startup applies strict admission before media opens; restore turns the policy off and keeps its audit', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  const pending = await f.ok('policy-previews', { action: 'enable', expectedRevision: 0 }, 201)
  await f.enable()
  const unconfirmed = await f.ok('policy-previews', { action: 'disable', expectedRevision: 1 }, 201)
  const restarted = new Store(f.database, f.store.options)
  t.after(() => restarted.close())
  assert.equal(vodOwnershipState(restarted).strict, false)
  applyLifecyclePolicyAtStartup(restarted)
  assert.equal(vodOwnershipState(restarted).strict, true, 'strict synchronously at startup')
  const destination = join(f.root, 'backup'),
    restored = join(f.root, 'restored')
  await createBackup({ database: f.database, destination })
  await restoreBackup({ source: destination, destination: restored })
  const db = new DatabaseSync(join(restored, 'lantern.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT state FROM media_lifecycle_policy').get()!.state, 'off')
    assert.equal(
      db
        .prepare(
          'SELECT COUNT(*) n FROM media_lifecycle_policy_previews WHERE confirmed_at IS NULL',
        )
        .get()!.n,
      0,
    )
    assert.ok(
      db.prepare('SELECT 1 FROM media_lifecycle_policy_previews WHERE id=?').get(pending.id) ===
        undefined,
    )
    assert.ok(
      db.prepare('SELECT 1 FROM media_lifecycle_policy_previews WHERE id=?').get(unconfirmed.id) ===
        undefined,
    )
    const events = db
      .prepare('SELECT action FROM media_lifecycle_policy_events ORDER BY revision')
      .all()
    assert.deepEqual(
      events.map((e) => e.action),
      ['enable', 'restored'],
    )
  } finally {
    db.close()
  }
  const reopened = new Store(join(restored, 'lantern.sqlite'), f.store.options)
  t.after(() => reopened.close())
  applyLifecyclePolicyAtStartup(reopened)
  assert.equal(vodOwnershipState(reopened).strict, false, 'a restored database never re-enables')
  const source = await readFile(resolve('src/server/operations.ts'), 'utf8')
  for (const sql of [...QUARANTINE_RESTORE_SQL, ...LIFECYCLE_POLICY_RESTORE_SQL])
    assert.ok(source.includes(sql), `inline restore SQL must match: ${sql}`)
})

test('separate-process commits during the write-lock wait are seen by every confirmation', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  const hash = await sha256(f.paths.alpha)
  // Policy enablement re-reads rights after its lock wait.
  const review = await f.ok('policy-previews', { action: 'enable', expectedRevision: 0 }, 201)
  let done = await lockedWrite(f, `UPDATE accounts SET is_admin=0 WHERE id='${f.account}'`)
  const demoted = await f.api(`policy-previews/${review.id}/confirm`, {
    digest: review.digest,
    acknowledge: true,
  })
  await done()
  assert.equal(demoted.status, 403, demoted.text)
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.account)
  await f.enable()
  const changes: [string, string, string][] = [
    [
      'rights',
      `UPDATE accounts SET is_admin=0 WHERE id='${f.account}'`,
      `UPDATE accounts SET is_admin=1 WHERE id='${f.account}'`,
    ],
    [
      'age',
      `UPDATE profiles SET age_limit=12 WHERE id='${f.ownerId}'`,
      `UPDATE profiles SET age_limit=NULL WHERE id='${f.ownerId}'`,
    ],
    [
      'history',
      `INSERT INTO progress(profile_id,item_id,title_id,position,duration) VALUES ('${f.guestId}','${f.files.alpha.title_id}','${f.files.alpha.title_id}',1,3)`,
      `DELETE FROM progress WHERE profile_id='${f.guestId}'`,
    ],
    [
      'keep',
      `INSERT INTO media_keep_current(scope,scope_id,kept,revision,change_id,updated_at) VALUES ('title','${f.files.alpha.title_id}',1,1,'fixture-change',0)`,
      `DELETE FROM media_keep_current`,
    ],
    ['config', "UPDATE media_lifecycle_policy SET state='off',revision=revision+1", ''],
  ]
  for (const [name, sql, undo] of changes) {
    const quarantine = await f.ok('quarantine-previews', { fileIds: [f.files.alpha.id] }, 201)
    let writer: Promise<number | null> | undefined
    setQuarantineFaultHook(f.store, (phase) => {
      if (phase === 'before-claim') writer = lockedWriteNow(f, sql)
    })
    const refused = await f.api(`quarantine-previews/${quarantine.id}/confirm`, {
      digest: quarantine.digest,
      acknowledge: true,
    })
    setQuarantineFaultHook(f.store)
    assert.ok(writer, `${name}: the writer ran between the pre-claim checks and the claim`)
    assert.equal(await writer, 0, name)
    assert.ok([403, 409].includes(refused.status), `${name}: ${refused.status} ${refused.text}`)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 0, name)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0, name)
    assert.equal(await sha256(f.paths.alpha), hash, name)
    if (undo) f.store.run(undo)
  }
})

test('enabling stops a running untracked read and refuses new ones before any action can proceed', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  // An older-client raw read, started and partly consumed.
  const response = await f.request(`stream/${f.files.alpha.id}`, { headers: { Range: 'bytes=0-' } })
  assert.ok([200, 206].includes(response.status))
  const reader = response.body!.getReader()
  const first = await reader.read()
  assert.equal(first.done, false)
  const applied = await f.enable()
  assert.equal(applied.policy.strictAdmission, true)
  // The known local untracked read was ended by the cutover, not left running.
  const rest = await (async () => {
    try {
      while (!(await reader.read()).done);
      return 'ended'
    } catch {
      return 'aborted'
    }
  })()
  assert.ok(['ended', 'aborted'].includes(rest))
  const refused = await f.request(`stream/${f.files.alpha.id}`)
  await refused.arrayBuffer().catch(() => {})
  assert.equal(refused.status, 409)
  assert.equal((await f.api('status')).body.policy.state, 'active')
  assert.equal(vodOwnershipState(f.store).raw, 0)
})
