/** Production `handleRequest` coverage for job event retention routes. */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { handleRequest } from '../src/server/http.ts'
import type { Store } from '../src/server/store.ts'
import type {
  JobEventRetentionConfirmation,
  JobEventRetentionPreview,
  JobEventRetentionStatus,
} from '../src/lib/job-retention.ts'
import { DAY, count, events, household, job, secondAdmin } from './helpers/job-retention.ts'

const BASE = 'manage/job-event-retention'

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

async function fixture(t: TestContext) {
  const h = await household(t)
  const finished = job(h.store, 'completed')
  // Synthetic events old relative to the real clock the routes use.
  events(
    h.store,
    finished,
    Array.from({ length: 30 }, (_, i) => Date.now() - 400 * DAY + i),
  )
  h.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('http-child',?,'Child','blue',6)",
    h.accountId,
  )
  return { ...h, call: caller(h.store, h.raw) }
}

test('production retention routes are native-admin only, strict, idempotent and leak nothing', async (t) => {
  const { store, admin, call } = await fixture(t)
  const other = await secondAdmin(store)
  store.run('UPDATE accounts SET is_admin=0 WHERE id=?', other.accountId)
  const outsider = caller(store, other.raw)
  assert.equal((await outsider(BASE)).status, 403)
  assert.equal((await outsider(`${BASE}/disable`, {})).status, 403)

  let response = await call(BASE)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  const status = (await response.json()) as JobEventRetentionStatus
  assert.equal(status.policy.state, 'off')
  assert.equal(status.counts.events, 30)

  for (const body of [
    { retentionDays: 90, keepPerJob: 10, expectedRevision: 0, extra: true },
    { retentionDays: '90', keepPerJob: 10, expectedRevision: 0 },
    { retentionDays: 6, keepPerJob: 10, expectedRevision: 0 },
    'not json',
  ])
    assert.equal((await call(`${BASE}/previews`, body)).status, 400)
  assert.equal((await call(`${BASE}/previews`, 'x'.repeat(17000))).status, 413)
  assert.equal((await call(`${BASE}/previews`, undefined, {}, 'GET')).status, 404)
  assert.equal((await call(`${BASE}/unknown`, {})).status, 404)
  assert.equal((await call(`${BASE}/disable`, { force: true })).status, 400)
  assert.equal(
    (
      await call(
        `${BASE}/previews`,
        { retentionDays: 90, keepPerJob: 10, expectedRevision: 0 },
        { 'X-Lantern-Profile': 'http-child' },
      )
    ).status,
    409,
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM job_event_retention_previews')!.n, 0)

  response = await call(`${BASE}/previews`, {
    retentionDays: 90,
    keepPerJob: 10,
    expectedRevision: 0,
  })
  assert.equal(response.status, 201)
  const text = await response.text()
  for (const leak of ['Synthetic event message', 'Current job message', '.sqlite', 'lease-owner'])
    assert.equal(text.includes(leak), false, `leaked ${leak}`)
  const preview = JSON.parse(text) as JobEventRetentionPreview
  assert.equal(preview.counts.eligibleEvents, 20)
  assert.equal(count(store), 30)
  assert.equal(store.one('SELECT COUNT(*) n FROM job_event_retention')!.n, 0)

  const confirmPath = `${BASE}/previews/${preview.id}/confirm`
  assert.equal((await call(confirmPath, { digest: preview.digest })).status, 400)
  assert.equal((await call(confirmPath, { digest: 'a'.repeat(64), acknowledge: true })).status, 409)
  assert.equal(
    (
      await call(`${BASE}/previews/${'b'.repeat(32)}/confirm`, {
        digest: preview.digest,
        acknowledge: true,
      })
    ).status,
    404,
  )
  response = await call(confirmPath, { digest: preview.digest, acknowledge: true })
  assert.equal(response.status, 200)
  const first = (await response.json()) as JobEventRetentionConfirmation
  assert.equal(first.replayed, false)
  assert.equal(first.status.policy.state, 'on')
  assert.equal(first.status.policy.confirmedByYou, true)
  // A lost reply is retried with the exact same request: answered, not reapplied.
  const again = (await (
    await call(confirmPath, { digest: preview.digest, acknowledge: true })
  ).json()) as JobEventRetentionConfirmation
  assert.equal(again.replayed, true)
  assert.equal(again.status.policy.revision, first.status.policy.revision)
  assert.equal(count(store), 30, 'confirmation itself deletes nothing')

  response = await call(`${BASE}/disable`, {})
  assert.equal(response.status, 200)
  assert.equal(((await response.json()) as JobEventRetentionStatus).policy.state, 'off')
  assert.equal(count(store), 30)
  assert.equal(admin.isManager, true)
})

test('authority and the active profile are rechecked after slow request bodies', async (t) => {
  const { store, accountId, device, admin, call } = await fixture(t)
  assert.equal((await call(BASE)).status, 200)
  // Profile switched while the review body was still arriving.
  let slow = slowBody({ retentionDays: 90, keepPerJob: 10, expectedRevision: 0 })
  let pending = call(`${BASE}/previews`, slow.stream)
  await tick()
  store.run("UPDATE devices SET active_profile_id='http-child' WHERE token=?", device)
  slow.release()
  assert.equal((await pending).status, 409)
  assert.equal(store.one('SELECT COUNT(*) n FROM job_event_retention_previews')!.n, 0)
  store.run('UPDATE devices SET active_profile_id=? WHERE token=?', admin.id, device)

  const preview = (await (
    await call(`${BASE}/previews`, { retentionDays: 90, keepPerJob: 10, expectedRevision: 0 })
  ).json()) as JobEventRetentionPreview
  // Demoted while the confirmation body was still arriving.
  slow = slowBody({ digest: preview.digest, acknowledge: true })
  pending = call(`${BASE}/previews/${preview.id}/confirm`, slow.stream)
  await tick()
  store.run('UPDATE accounts SET is_admin=0 WHERE id=?', accountId)
  slow.release()
  assert.equal((await pending).status, 403)
  assert.equal(store.one('SELECT COUNT(*) n FROM job_event_retention')!.n, 0)
  store.run('UPDATE accounts SET is_admin=1 WHERE id=?', accountId)
  const confirmed = await call(`${BASE}/previews/${preview.id}/confirm`, {
    digest: preview.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200)

  // Disabled household during a turn-off body: refused, and the policy stays as it was.
  slow = slowBody({})
  pending = call(`${BASE}/disable`, slow.stream)
  await tick()
  store.run('UPDATE accounts SET disabled=1 WHERE id=?', accountId)
  slow.release()
  assert.ok([401, 403].includes((await pending).status))
  assert.equal(store.one('SELECT state FROM job_event_retention')!.state, 'on')
})

test('retention writes are rate limited per device', async (t) => {
  const { call } = await fixture(t)
  for (let i = 0; i < 20; i++) assert.equal((await call(`${BASE}/disable`, {})).status, 200)
  assert.equal((await call(`${BASE}/disable`, {})).status, 429)
  assert.equal((await call(BASE)).status, 200, 'reading status is not limited')
})
