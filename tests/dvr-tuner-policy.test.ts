/**
 * Reviewed tuner policy persistence and review API (docs/dvr-tuner-policy.md)
 * through the production `handleRequest` and real SQLite. No TV source,
 * provider, recording or media is touched by reading or reviewing the policy.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { handleRequest } from '../src/server/http.ts'
import { Store } from '../src/server/store.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import {
  TUNER_POLICY_RESTORE_SQL,
  disableRestoredTunerPolicy,
  effectiveTunerPolicy,
  tunerPolicyMode,
} from '../src/server/dvr-tuner-policy.ts'
import type {
  TunerPolicyConfirmation,
  TunerPolicyDisable,
  TunerPolicyPreview,
  TunerPolicyStatus,
} from '../src/lib/dvr-tuner-policy.ts'
import { household, join, scratch, secondAdmin } from './helpers/job-retention.ts'
import { selectProfile } from '../src/server/domain.ts'

const BASE = 'manage/tuner-policy'

function caller(store: Store, raw: string) {
  return (
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
    method = body === undefined ? 'GET' : 'POST',
  ) =>
    handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          ...extra,
        },
        ...(body === undefined
          ? {}
          : body instanceof ReadableStream
            ? { body, duplex: 'half' }
            : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      } as RequestInit),
    )
}
/** A JSON body that stalls mid-stream until `release()` is called. */
function slowBody(value: unknown) {
  const text = new TextEncoder().encode(JSON.stringify(value))
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let sent = false
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(text.slice(0, 3))
        return
      }
      await gate
      controller.enqueue(text.slice(3))
      controller.close()
    },
  })
  return { stream, release }
}
const tick = () => new Promise((r) => setTimeout(r, 20))
async function fixture(t: TestContext, path = ':memory:') {
  const h = await household(t, path)
  await selectProfile(h.store, h.device, h.admin.id)
  h.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('policy-child',?,'Child','blue',6)",
    h.accountId,
  )
  return { ...h, call: caller(h.store, h.raw) }
}
const json = async <T>(response: Response, status = 200) => {
  const text = await response.text()
  assert.equal(response.status, status, text)
  return JSON.parse(text) as T
}
/** History, catalogue, recording and request state that a policy must never touch. */
const protectedState = (store: Store) =>
  JSON.stringify(
    [
      'titles',
      'files',
      'progress',
      'viewing_sessions',
      'dvr_recordings',
      'dvr_events',
      'interests',
      'request_events',
      'tv_channels',
    ].map((table) => store.all(`SELECT * FROM ${table} ORDER BY rowid`)),
  )

test('policy review is native-admin only, strict, Keep-first acknowledged and replay-truthful', async (t) => {
  const { store, call, device, admin } = await fixture(t)
  const before = protectedState(store)
  const other = await secondAdmin(store)
  await selectProfile(store, other.device, other.profile.id)
  const competitor = caller(store, other.raw)

  // Default: the original behaviour, honest and side-effect free.
  let status = await json<TunerPolicyStatus>(await call(BASE))
  assert.equal(status.policy.state, 'off')
  assert.equal(status.policy.mode, 'share')
  assert.equal(status.policy.revision, 0)
  assert.equal(status.policy.leadSeconds, 120)
  assert.deepEqual(status.impact, {
    liveChannels: 0,
    liveViewers: 0,
    recordingChannels: 0,
    imminentCaptures: 0,
    stoppableChannels: 0,
    complete: true,
  })
  assert.equal(tunerPolicyMode(store), 'share')

  // Children, non-admin households and demo profiles are refused.
  assert.equal((await call(BASE, undefined, { 'X-Lantern-Profile': 'policy-child' })).status, 409)
  store.run("UPDATE devices SET active_profile_id='policy-child' WHERE token=?", device)
  assert.equal((await call(BASE)).status, 403)
  store.run('UPDATE devices SET active_profile_id=? WHERE token=?', admin.id, device)
  store.run('UPDATE accounts SET is_admin=0 WHERE id=?', other.accountId)
  assert.equal((await competitor(BASE)).status, 403)
  store.run('UPDATE accounts SET is_admin=1 WHERE id=?', other.accountId)

  // Strict bodies: unknown fields, the share mode, bounds, strings and junk.
  for (const body of [
    { mode: 'reserve', leadSeconds: 120, expectedRevision: 0, extra: true },
    { mode: 'share', leadSeconds: 120, expectedRevision: 0 },
    { mode: 'reserve', leadSeconds: 301, expectedRevision: 0 },
    { mode: 'reserve', leadSeconds: -1, expectedRevision: 0 },
    { mode: 'reserve', leadSeconds: 1.5, expectedRevision: 0 },
    { mode: 'reserve', leadSeconds: '120', expectedRevision: 0 },
    { mode: 'preempt', leadSeconds: 0 },
    'not json',
  ])
    assert.equal((await call(`${BASE}/previews`, body)).status, 400, JSON.stringify(body))
  assert.equal((await call(`${BASE}/disable`, {})).status, 400)
  assert.equal((await call(`${BASE}/disable`, { expectedRevision: 0, force: true })).status, 400)
  assert.equal((await call(`${BASE}/unknown`, {})).status, 404)
  assert.equal(
    (await call(`${BASE}/previews`, { mode: 'reserve', leadSeconds: 0, expectedRevision: 9 }))
      .status,
    409,
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_tuner_policy_previews')!.n, 0)

  // Writes are rate limited per device per minute: continue in a new window.
  const real = Date.now
  t.mock.method(Date, 'now', () => real() + 61000)
  // Preview writes only an expiring review; nothing is enabled.
  const preview = await json<TunerPolicyPreview>(
    await call(`${BASE}/previews`, { mode: 'reserve', leadSeconds: 0, expectedRevision: 0 }),
    201,
  )
  assert.equal(preview.proposal.mode, 'reserve')
  assert.equal(preview.proposal.leadSeconds, 0)
  assert.equal(preview.change, false)
  assert.equal(preview.expiresAt - preview.createdAt, 600000)
  assert.equal(tunerPolicyMode(store), 'share')
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_tuner_policy')!.n, 0)
  const confirm = `${BASE}/previews/${preview.id}/confirm`
  // Acknowledgment is explicit and the digest binds the exact review.
  assert.equal((await call(confirm, { digest: preview.digest })).status, 400)
  assert.equal((await call(confirm, { digest: preview.digest, acknowledge: false })).status, 400)
  assert.equal((await call(confirm, { digest: 'a'.repeat(64), acknowledge: true })).status, 409)
  // Another administrator cannot confirm someone else's review.
  assert.equal(
    (await competitor(confirm, { digest: preview.digest, acknowledge: true })).status,
    404,
  )
  const first = await json<TunerPolicyConfirmation>(
    await call(confirm, { digest: preview.digest, acknowledge: true }),
  )
  assert.equal(first.replayed, false)
  assert.equal(first.superseded, false)
  assert.equal(first.status.policy.state, 'on')
  assert.equal(first.status.policy.mode, 'reserve')
  assert.equal(first.status.policy.revision, 1)
  assert.equal(first.status.policy.confirmedByYou, true)
  // Exact replay: current truth, applied at most once.
  const replay = await json<TunerPolicyConfirmation>(
    await call(confirm, { digest: preview.digest, acknowledge: true }),
  )
  assert.equal(replay.replayed, true)
  assert.equal(replay.superseded, false)
  assert.equal(replay.status.policy.revision, 1)

  // A competing administrator changes it; the earlier replay reports that truthfully
  // and never re-applies the stale reserve mode over the newer preempt policy.
  const change = await json<TunerPolicyPreview>(
    await competitor(`${BASE}/previews`, {
      mode: 'preempt',
      leadSeconds: 300,
      expectedRevision: 1,
    }),
    201,
  )
  assert.equal(change.change, true)
  await json(
    await competitor(`${BASE}/previews/${change.id}/confirm`, {
      digest: change.digest,
      acknowledge: true,
    }),
  )
  const superseded = await json<TunerPolicyConfirmation>(
    await call(confirm, { digest: preview.digest, acknowledge: true }),
  )
  assert.equal(superseded.replayed, true)
  assert.equal(superseded.superseded, true)
  assert.equal(superseded.status.policy.mode, 'preempt')
  assert.equal(superseded.status.policy.leadSeconds, 300)
  assert.equal(superseded.status.policy.confirmedByYou, false)
  assert.equal(superseded.status.policy.confirmedBy, 'Other')
  // Already on with identical settings: nothing to review.
  assert.equal(
    (await call(`${BASE}/previews`, { mode: 'preempt', leadSeconds: 300, expectedRevision: 2 }))
      .status,
    400,
  )

  // Disable is bound to the revision seen; a lost reply retried after a newer
  // activation reports replayed+superseded and leaves that activation on.
  const off = await json<TunerPolicyDisable>(await call(`${BASE}/disable`, { expectedRevision: 2 }))
  assert.equal(off.outcome, 'disabled')
  assert.equal(off.status.policy.state, 'off')
  assert.equal(off.status.policy.revision, 3)
  const again = await json<TunerPolicyDisable>(
    await call(`${BASE}/disable`, { expectedRevision: 2 }),
  )
  assert.equal(again.outcome, 'replayed')
  assert.equal(again.superseded, false)
  assert.equal(
    (await json<TunerPolicyDisable>(await call(`${BASE}/disable`, { expectedRevision: 3 })))
      .outcome,
    'already-off',
  )
  const newer = await json<TunerPolicyPreview>(
    await competitor(`${BASE}/previews`, { mode: 'reserve', leadSeconds: 60, expectedRevision: 3 }),
    201,
  )
  await json(
    await competitor(`${BASE}/previews/${newer.id}/confirm`, {
      digest: newer.digest,
      acknowledge: true,
    }),
  )
  const lost = await json<TunerPolicyDisable>(
    await call(`${BASE}/disable`, { expectedRevision: 2 }),
  )
  assert.equal(lost.outcome, 'replayed')
  assert.equal(lost.superseded, true)
  assert.equal(
    lost.status.policy.state,
    'on',
    'a stale disable never overwrites a newer activation',
  )
  assert.equal(lost.status.policy.mode, 'reserve')
  // A stale revision with no matching disable is refused, never applied.
  const stale = await call(`${BASE}/disable`, { expectedRevision: 1 })
  assert.equal(stale.status, 409)
  assert.equal(tunerPolicyMode(store), 'reserve')

  // Reading/reviewing/confirming never touched catalogue, history, recordings or channels.
  assert.equal(protectedState(store), before)
  // Bounded audit records every decision.
  assert.deepEqual(
    store
      .all('SELECT kind,base_revision,revision FROM dvr_tuner_policy_audit ORDER BY rowid')
      .map((r) => [r.kind, r.base_revision, r.revision]),
    [
      ['confirmed', 0, 1],
      ['confirmed', 1, 2],
      ['disabled', 2, 3],
      ['confirmed', 3, 4],
    ],
  )
})

test('reviews expire and authority and profile are rechecked after slow bodies and lock waits', async (t) => {
  const root = await scratch(t, 'tuner-policy-')
  const path = join(root, 'lantern.sqlite')
  const { store, call, accountId, device, admin } = await fixture(t, path)
  // Expiry: a review is confirmable for ten minutes only.
  const realNow = Date.now
  const expired = await json<TunerPolicyPreview>(
    await call(`${BASE}/previews`, { mode: 'reserve', leadSeconds: 30, expectedRevision: 0 }),
    201,
  )
  t.mock.method(Date, 'now', () => realNow() + 600001)
  const late = await call(`${BASE}/previews/${expired.id}/confirm`, {
    digest: expired.digest,
    acknowledge: true,
  })
  assert.equal(late.status, 409)
  assert.match((await late.json()).error, /expired/)
  t.mock.restoreAll()

  // Profile switched while the review body was still arriving.
  let slow = slowBody({ mode: 'reserve', leadSeconds: 30, expectedRevision: 0 })
  let pending = call(`${BASE}/previews`, slow.stream)
  await tick()
  store.run("UPDATE devices SET active_profile_id='policy-child' WHERE token=?", device)
  slow.release()
  assert.equal((await pending).status, 409)
  store.run('UPDATE devices SET active_profile_id=? WHERE token=?', admin.id, device)

  // Demoted while the confirmation body was still arriving.
  const preview = await json<TunerPolicyPreview>(
    await call(`${BASE}/previews`, { mode: 'preempt', leadSeconds: 30, expectedRevision: 0 }),
    201,
  )
  slow = slowBody({ digest: preview.digest, acknowledge: true })
  pending = call(`${BASE}/previews/${preview.id}/confirm`, slow.stream)
  await tick()
  store.run('UPDATE accounts SET is_admin=0 WHERE id=?', accountId)
  slow.release()
  assert.equal((await pending).status, 403)
  assert.equal(tunerPolicyMode(store), 'share')
  store.run('UPDATE accounts SET is_admin=1 WHERE id=?', accountId)

  // A competing writer holds SQLite: confirmation fails atomically, then the
  // demotion it committed is seen by the retried confirmation's fresh check.
  const other = new DatabaseSync(path)
  t.after(() => other.close())
  store.db.exec('PRAGMA busy_timeout=50')
  other.exec('BEGIN IMMEDIATE')
  other.prepare('UPDATE accounts SET is_admin=0 WHERE id=?').run(accountId)
  const blocked = await call(`${BASE}/previews/${preview.id}/confirm`, {
    digest: preview.digest,
    acknowledge: true,
  })
  assert.equal(blocked.status, 500)
  assert.equal(store.one('SELECT COUNT(*) n FROM dvr_tuner_policy')!.n, 0)
  other.exec('COMMIT')
  assert.equal(
    (
      await call(`${BASE}/previews/${preview.id}/confirm`, {
        digest: preview.digest,
        acknowledge: true,
      })
    ).status,
    403,
  )
  other.prepare('UPDATE accounts SET is_admin=1 WHERE id=?').run(accountId)
  const confirmed = await json<TunerPolicyConfirmation>(
    await call(`${BASE}/previews/${preview.id}/confirm`, {
      digest: preview.digest,
      acknowledge: true,
    }),
  )
  assert.equal(confirmed.status.policy.mode, 'preempt')

  // Disabled household during a turn-off body: refused, the policy stays on.
  slow = slowBody({ expectedRevision: 1 })
  pending = call(`${BASE}/disable`, slow.stream)
  await tick()
  store.run('UPDATE accounts SET disabled=1 WHERE id=?', accountId)
  slow.release()
  assert.ok([401, 403].includes((await pending).status))
  assert.equal(store.one('SELECT state FROM dvr_tuner_policy')!.state, 'on')
})

test('a confirming administrator losing authority pauses the policy; restored rights never resume it', async (t) => {
  const { store, call, admin } = await fixture(t)
  const other = await secondAdmin(store)
  await selectProfile(store, other.device, other.profile.id)
  const preview = await json<TunerPolicyPreview>(
    await call(`${BASE}/previews`, { mode: 'preempt', leadSeconds: 120, expectedRevision: 0 }),
    201,
  )
  // A second pending review by the same admin is replaced, not accumulated.
  const second = await json<TunerPolicyPreview>(
    await call(`${BASE}/previews`, { mode: 'reserve', leadSeconds: 120, expectedRevision: 0 }),
    201,
  )
  assert.equal(
    (
      await call(`${BASE}/previews/${preview.id}/confirm`, {
        digest: preview.digest,
        acknowledge: true,
      })
    ).status,
    404,
  )
  await json(
    await call(`${BASE}/previews/${second.id}/confirm`, {
      digest: second.digest,
      acknowledge: true,
    }),
  )
  assert.equal(tunerPolicyMode(store), 'reserve')
  // Visibility reads report the pause without writing it; admission persists it.
  store.run('UPDATE profiles SET is_manager=0 WHERE id=?', admin.id)
  assert.equal(effectiveTunerPolicy(store, false).state, 'paused')
  assert.equal(store.one('SELECT state FROM dvr_tuner_policy')!.state, 'on')
  assert.equal(tunerPolicyMode(store), 'share')
  assert.equal(store.one('SELECT state FROM dvr_tuner_policy')!.state, 'paused')
  store.run('UPDATE profiles SET is_manager=1 WHERE id=?', admin.id)
  assert.equal(tunerPolicyMode(store), 'share', 'restored rights do not silently resume it')
  const status = await json<TunerPolicyStatus>(await caller(store, other.raw)(BASE))
  assert.equal(status.policy.state, 'paused')
  assert.equal(status.policy.mode, 'share')
  assert.equal(status.policy.savedMode, 'reserve')
  assert.match(status.policy.message, /can no longer manage/)
  // Turning a paused policy off is ordinary.
  const off = await json<TunerPolicyDisable>(
    await caller(store, other.raw)(`${BASE}/disable`, { expectedRevision: status.policy.revision }),
  )
  assert.equal(off.outcome, 'disabled')
  assert.equal(off.status.policy.state, 'off')
})

test('restore switches the policy off, clears pending reviews and keeps receipts; the CLI SQL matches', async (t) => {
  const source = await readFile('src/server/operations.ts', 'utf8')
  assert.equal(
    /dvr-tuner-policy/.test(source.replace(/\/\/.*$/gm, '')),
    false,
    'operations.ts stays standalone',
  )
  for (const statement of Object.values(TUNER_POLICY_RESTORE_SQL))
    assert.ok(source.includes(statement), statement)
  const root = await scratch(t, 'tuner-policy-restore-')
  const rows: unknown[] = []
  for (const mode of ['cli', 'helper']) {
    const database = join(root, `${mode}.sqlite`)
    const { store, call } = await fixture(t, database)
    const preview = await json<TunerPolicyPreview>(
      await call(`${BASE}/previews`, { mode: 'preempt', leadSeconds: 90, expectedRevision: 0 }),
      201,
    )
    await json(
      await call(`${BASE}/previews/${preview.id}/confirm`, {
        digest: preview.digest,
        acknowledge: true,
      }),
    )
    // A pending review that must not survive the restore.
    await json(
      await call(`${BASE}/previews`, { mode: 'reserve', leadSeconds: 90, expectedRevision: 1 }),
      201,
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
    if (mode === 'helper') disableRestoredTunerPolicy(db)
    const {
      updated_at: _u,
      confirmed_at: _c,
      ...policy
    } = { ...db.prepare('SELECT * FROM dvr_tuner_policy').get()! }
    rows.push([
      policy,
      db
        .prepare('SELECT COUNT(*) n FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL')
        .get()!.n,
      db
        .prepare('SELECT COUNT(*) n FROM dvr_tuner_policy_previews WHERE confirmed_at IS NOT NULL')
        .get()!.n,
      db
        .prepare('SELECT kind,base_revision,revision FROM dvr_tuner_policy_audit ORDER BY at,rowid')
        .all()
        .map((r) => [r.kind, r.base_revision, r.revision]),
    ])
    db.close()
  }
  assert.deepEqual(rows[0], rows[1])
  const [policy, pending, receipts, audit] = rows[0] as [
    Record<string, unknown>,
    number,
    number,
    unknown[],
  ]
  assert.equal(policy.state, 'off')
  assert.equal(policy.mode, 'share')
  assert.equal(policy.actor_id, null)
  assert.equal(policy.revision, 2)
  assert.match(String(policy.message), /Restored from backup/)
  assert.equal(pending, 0)
  assert.equal(receipts, 1, 'confirmed receipts are kept')
  assert.deepEqual(audit, [
    ['confirmed', 0, 1],
    ['restored', 1, 2],
  ])
  // A backup made before this feature existed restores without the tables.
  const legacy = join(root, 'legacy.sqlite')
  new Store(legacy, { demo: false }).close()
  await createBackup({ database: legacy, destination: join(root, 'legacy-backup') })
  const restored = await restoreBackup({
    source: join(root, 'legacy-backup'),
    destination: join(root, 'legacy-restored'),
  })
  const db = new DatabaseSync(restored.database, { readOnly: true })
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE name='dvr_tuner_policy'").get(),
    undefined,
  )
  db.close()
})
