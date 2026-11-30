import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, id, type StoreOptions } from '../src/server/store.ts'
import { createAccount, profileDto } from '../src/server/domain.ts'
import { commentIssue, inbox, readNotifications, reportIssue } from '../src/server/activity.ts'
import {
  disableRestoredNotificationDelivery,
  ensureNotificationDeliverySchema,
  notificationDeliveryStatus,
  notificationWebhookOptionsFromEnv,
  optInNotificationDelivery,
  optOutNotificationDelivery,
  queueTestNotificationDelivery,
  resolveNotificationWebhook,
  reviewHeldNotificationDeliveries,
  routeNotificationDelivery,
  runNotificationDeliveryPass,
  settleNotificationDelivery,
  startNotificationDelivery,
  verifyNotificationWebhook,
  wakeNotificationDelivery,
  type NotificationWebhookOptions,
} from '../src/server/notification-delivery.ts'
import {
  NOTIFICATION_WEBHOOK_TEST_TEXT,
  NOTIFICATION_WEBHOOK_TEXT,
} from '../src/lib/notification-delivery.ts'
import type { Profile } from '../src/lib/types.ts'

const SECRET = 'fixture-shared-secret-0123456789abcdef'
const OTHER_SECRET = 'fixture-rotated-secret-fedcba9876543210'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Received = { path: string; headers: IncomingHttpHeaders; body: string }
type Plan = { status?: number; delayMs?: number; headers?: Record<string, string> }
async function receiver(t: TestContext, plan: (n: number) => Plan = () => ({ status: 204 })) {
  const state = { plan, received: [] as Received[] }
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    state.received.push({
      path: req.url ?? '',
      headers: req.headers,
      body: Buffer.concat(chunks).toString(),
    })
    const p = state.plan(state.received.length)
    if (p.delayMs)
      await new Promise<void>((done) => {
        const timer = setTimeout(done, p.delayMs)
        res.on('close', () => {
          clearTimeout(timer)
          done()
        })
      })
    if (res.destroyed || res.writableEnded) return
    res.writeHead(p.status ?? 204, p.headers)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  const port = (server.address() as AddressInfo).port
  return Object.assign(state, { url: `http://127.0.0.1:${port}/hook` })
}

const hook = (url: string, extra: NotificationWebhookOptions = {}): NotificationWebhookOptions => ({
  enabled: true,
  url,
  secret: SECRET,
  label: 'Fixture hook',
  publicBaseUrl: 'https://lantern.example/',
  allowLoopbackHttp: true,
  timeoutMs: 300,
  retryBaseMs: 20,
  retryMaxMs: 100,
  leaseMs: 400,
  intervalMs: 3600000,
  ...extra,
})
const options = (notificationWebhook?: NotificationWebhookOptions, extra: StoreOptions = {}) =>
  ({ demo: false, notificationWebhook, ...extra }) as StoreOptions

function profileOf(store: Store, profileId: string): Profile {
  return profileDto(
    store.one(
      'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
      profileId,
    )!,
  )
}
async function household(store: Store, name = 'owner') {
  const account = await createAccount(
    store,
    `${name}-${id().slice(0, 6)}`,
    'public-fixture-pw',
    'Fixture household',
  )
  const owner = profileOf(
    store,
    store.one('SELECT id FROM profiles WHERE account_id=? ORDER BY rowid', account)!.id,
  )
  const childId = `child-${id().slice(0, 8)}`
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES (?,?,'Child','blue',6)",
    childId,
    account,
  )
  if (!store.one("SELECT id FROM titles WHERE id='secret-film'"))
    store.run(
      "INSERT INTO titles (id,name,age_rating) VALUES ('secret-film','Private Fixture Film',12),('kids-film','Kids Fixture Film',6),('adult-film','Adult Fixture Film',16)",
    )
  return { account, owner, child: profileOf(store, childId) }
}
let seq = 0
function approve(store: Store, profileId: string, titleId = 'secret-film') {
  const eventId = `event-${++seq}-${id().slice(0, 6)}`
  store.run(
    "INSERT INTO request_events (id,title_id,profile_id,kind) VALUES (?,?,?,'approved')",
    eventId,
    titleId,
    profileId,
  )
  return eventId
}
function native(store: Store, profileId: string, titleId = 'secret-film', kind = 'issue') {
  const key = `native-${++seq}`
  store.run(
    "INSERT INTO notifications (id,profile_id,title_id,event_key,kind,message) VALUES (?,?,?,?,?,'Private issue text from a fixture')",
    id(),
    profileId,
    titleId,
    key,
    kind,
  )
}
const deliveries = (store: Store, profileId?: string) =>
  store.all(
    `SELECT * FROM notification_deliveries ${profileId ? 'WHERE profile_id=?' : ''} ORDER BY rowid`,
    ...(profileId ? [profileId] : []),
  )
async function drain(store: Store, until: () => boolean, passes = 30) {
  for (let i = 0; i < passes && !until(); i++) {
    await runNotificationDeliveryPass(store)
    if (!until()) await sleep(30)
  }
}
function assertPrivate(text: string, forbidden: string[]) {
  for (const value of forbidden)
    assert.equal(text.includes(value), false, `leaked ${JSON.stringify(value)} in ${text}`)
}

test('delivery stays off by default and validates operator configuration without echoing it', async (t) => {
  const plain = new Store(':memory:', options())
  t.after(() => plain.close())
  assert.equal(resolveNotificationWebhook(plain).state, 'off')
  const { owner } = await household(plain)
  assert.equal(notificationDeliveryStatus(plain, owner).server, 'off')
  assert.throws(() => optInNotificationDelivery(plain, owner), /not available/)
  assert.equal(startNotificationDelivery(plain), null)

  const env = notificationWebhookOptionsFromEnv({
    LANTERN_NOTIFICATION_WEBHOOK_URL: 'http://127.0.0.1:9/hook',
    LANTERN_NOTIFICATION_WEBHOOK_SECRET: SECRET,
  })
  assert.equal(env?.enabled, false, 'a URL alone never enables delivery')
  assert.equal('allowLoopbackHttp' in (env ?? {}), false)
  assert.equal(notificationWebhookOptionsFromEnv({}), undefined)
  const fromEnv = new Store(
    ':memory:',
    options(
      notificationWebhookOptionsFromEnv({
        LANTERN_NOTIFICATION_WEBHOOK_ENABLED: 'true',
        LANTERN_NOTIFICATION_WEBHOOK_URL: 'http://127.0.0.1:9/hook',
        LANTERN_NOTIFICATION_WEBHOOK_SECRET: SECRET,
      }),
    ),
  )
  t.after(() => fromEnv.close())
  assert.equal(resolveNotificationWebhook(fromEnv).state, 'unavailable', 'env cannot allow HTTP')

  const cases: [NotificationWebhookOptions, RegExp][] = [
    [{ enabled: true }, /Set a webhook URL/],
    [{ enabled: true, url: 'not a url', secret: SECRET }, /valid absolute URL/],
    [{ enabled: true, url: 'http://hooks.example/x', secret: SECRET }, /HTTPS/],
    [{ enabled: true, url: 'http://127.0.0.1/x', secret: SECRET }, /HTTPS/],
    [
      { enabled: true, url: 'http://hooks.example/x', secret: SECRET, allowLoopbackHttp: true },
      /HTTPS/,
    ],
    [{ enabled: true, url: 'https://user:pw@hooks.example/x', secret: SECRET }, /username/],
    [{ enabled: true, url: 'https://hooks.example/x#frag', secret: SECRET }, /fragment/],
    [{ enabled: true, url: 'https://hooks.example/x', secret: 'short' }, /32 and 1024/],
    [
      { enabled: true, url: 'https://hooks.example/x', secret: SECRET, label: 'https://evil/' },
      /label/,
    ],
    [
      {
        enabled: true,
        url: 'https://hooks.example/x',
        secret: SECRET,
        publicBaseUrl: 'https://lantern.example/?profile=x',
      },
      /public Lantern address/,
    ],
  ]
  for (const [config, problem] of cases) {
    const store = new Store(':memory:', options(config))
    const resolved = resolveNotificationWebhook(store)
    store.close()
    assert.equal(resolved.state, 'unavailable', JSON.stringify(config))
    assert.match((resolved as { problem: string }).problem, problem)
    assertPrivate((resolved as { problem: string }).problem, [SECRET, 'hooks.example', 'user:pw'])
  }
  const disabled = new Store(
    ':memory:',
    options({ enabled: false, url: 'https://hooks.example/x', secret: SECRET }),
  )
  t.after(() => disabled.close())
  assert.equal(resolveNotificationWebhook(disabled).state, 'off')

  const ready = new Store(
    ':memory:',
    options({ enabled: true, url: 'https://hooks.example/x', secret: SECRET }),
  )
  t.after(() => ready.close())
  const resolved = resolveNotificationWebhook(ready)
  assert.equal(resolved.state, 'ready')
  if (resolved.state === 'ready') {
    assert.equal(resolved.label, 'Household alerts')
    assert.equal(resolved.link, null)
    assertPrivate(resolved.fingerprint, [SECRET, 'hooks.example'])
  }
  // Administrators see the generic problem; others do not.
  const broken = new Store(
    ':memory:',
    options({ enabled: true, url: 'http://x.example', secret: SECRET }),
  )
  t.after(() => broken.close())
  const { owner: brokenOwner, child } = await household(broken)
  broken.run('UPDATE accounts SET is_admin=1 WHERE id=?', brokenOwner.accountId)
  assert.match(
    notificationDeliveryStatus(broken, profileOf(broken, brokenOwner.id)).problem!,
    /HTTPS/,
  )
  assert.equal(notificationDeliveryStatus(broken, child).problem, null)
})

test('a native event after opt-in is delivered once with a signed generic payload and no ambient credentials', async (t) => {
  const hookServer = await receiver(t)
  const store = new Store(':memory:', options(hook(hookServer.url)))
  t.after(() => store.close())
  const { account, owner, child } = await household(store)
  optInNotificationDelivery(store, owner)
  optInNotificationDelivery(store, owner) // idempotent
  await drain(store, () => false, 2)
  assert.equal(hookServer.received.length, 0, 'opting in sends nothing by itself')

  approve(store, owner.id)
  await drain(store, () => hookServer.received.length > 0)
  await drain(store, () => false, 3)
  assert.equal(hookServer.received.length, 1)
  const [got] = hookServer.received
  const [row] = deliveries(store, owner.id)
  assert.equal(row.state, 'delivered')
  assert.equal(got.headers['x-lantern-delivery'], row.id)
  assert.match(row.id, /^[a-f0-9]{32}$/)
  assert.equal(got.headers['content-type'], 'application/json')
  assert.equal(got.headers['user-agent'], 'Lantern-Webhook/1')
  assert.equal(got.headers.cookie, undefined)
  assert.equal(got.headers.authorization, undefined)
  assert.ok(
    verifyNotificationWebhook({
      secret: SECRET,
      body: got.body,
      deliveryId: got.headers['x-lantern-delivery'] as string,
      timestamp: got.headers['x-lantern-timestamp'] as string,
      signature: got.headers['x-lantern-signature'] as string,
    }),
  )
  assert.equal(
    verifyNotificationWebhook({
      secret: OTHER_SECRET,
      body: got.body,
      deliveryId: row.id,
      timestamp: got.headers['x-lantern-timestamp'] as string,
      signature: got.headers['x-lantern-signature'] as string,
    }),
    false,
  )
  assert.equal(
    verifyNotificationWebhook({
      secret: SECRET,
      body: got.body,
      deliveryId: row.id,
      timestamp: got.headers['x-lantern-timestamp'] as string,
      signature: got.headers['x-lantern-signature'] as string,
      now: Date.now() + 3600000,
    }),
    false,
    'stale timestamps are rejected',
  )
  const body = JSON.parse(got.body)
  assert.deepEqual(Object.keys(body).sort(), [
    'id',
    'kind',
    'link',
    'occurredAt',
    'text',
    'version',
  ])
  assert.deepEqual(
    { ...body, occurredAt: undefined },
    {
      version: 1,
      id: row.id,
      kind: 'notification',
      text: NOTIFICATION_WEBHOOK_TEXT,
      link: 'https://lantern.example/activity',
      occurredAt: undefined,
    },
  )
  const forbidden = [
    owner.id,
    account,
    child.id,
    'Private Fixture Film',
    'secret-film',
    'Fixture household',
    'Owner',
    SECRET,
  ]
  assertPrivate(got.body + JSON.stringify(got.headers), forbidden)

  // Native inbox is untouched: unread, and requests/history unchanged.
  assert.equal(inbox(store, owner).unread, 1)
  // A test alert uses the same signed format.
  queueTestNotificationDelivery(store, owner)
  assert.throws(() => queueTestNotificationDelivery(store, owner), /already waiting/)
  await drain(store, () => hookServer.received.length > 1)
  assert.equal(JSON.parse(hookServer.received[1].body).kind, 'test')
  assert.equal(JSON.parse(hookServer.received[1].body).text, NOTIFICATION_WEBHOOK_TEST_TEXT)

  // DTO and persisted state never contain the destination, secret or fingerprint.
  const status = notificationDeliveryStatus(store, owner)
  assert.equal(status.optedIn, true)
  assert.equal(status.label, 'Fixture hook')
  assert.equal(status.includesAppLink, true)
  assert.equal(status.counts.delivered, 2)
  assertPrivate(JSON.stringify(status), [
    hookServer.url,
    '127.0.0.1',
    SECRET,
    row.fingerprint,
    owner.id,
    account,
  ])
  const persisted = JSON.stringify([
    store.all('SELECT * FROM notification_deliveries'),
    store.all('SELECT * FROM notification_delivery_profiles'),
    store.all('SELECT * FROM settings'),
  ])
  assertPrivate(persisted, [hookServer.url, '127.0.0.1', SECRET, 'lantern.example'])
  // The child never opted in and sees nothing of the owner's history.
  assert.equal(notificationDeliveryStatus(store, child).optedIn, false)
  assert.equal(notificationDeliveryStatus(store, child).history.length, 0)
})

test('opting in never sends history, even with more than 200 unmaterialized old events; later changes notify once per cycle', async (t) => {
  const hookServer = await receiver(t)
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'notification-delivery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new Store(':memory:', options(hook(hookServer.url), { mediaRoot: dir }))
  t.after(() => store.close())
  const { owner } = await household(store)
  // 250 approvals the inbox has never materialized (it caps at 200 per read).
  for (let i = 0; i < 250; i++) approve(store, owner.id)
  native(store, owner.id)
  // A request whose scope is already playable.
  const interest = id()
  store.run(
    'INSERT INTO interests (id,profile_id,title_id) VALUES (?,?,?)',
    interest,
    owner.id,
    'secret-film',
  )
  store.run(
    "INSERT INTO request_events (id,title_id,profile_id,kind) VALUES (?,?,?,'requested')",
    `req-${interest}`,
    'secret-film',
    owner.id,
  )
  const first = join(dir, 'first.mp4')
  await writeFile(first, 'fixture-media')
  store.run(
    "INSERT INTO files (id,title_id,path,mime) VALUES ('f1','secret-film',?,'video/mp4')",
    first,
  )

  optInNotificationDelivery(store, owner)
  for (let i = 0; i < 6; i++) await runNotificationDeliveryPass(store)
  assert.ok(
    store.one('SELECT COUNT(*) n FROM notifications WHERE profile_id=?', owner.id)!.n >= 252,
    'the worker materialized the remaining old events',
  )
  assert.equal(hookServer.received.length, 0, 'no historical burst')
  assert.equal(deliveries(store).length, 0)

  approve(store, owner.id)
  await drain(store, () => hookServer.received.length >= 1)
  for (let i = 0; i < 3; i++) await runNotificationDeliveryPass(store)
  assert.equal(hookServer.received.length, 1, 'a new approval is delivered exactly once')

  // A new payload for the same request scope is a new native availability cycle.
  store.run("UPDATE files SET present=0 WHERE id='f1'")
  const second = join(dir, 'second.mp4')
  await writeFile(second, 'fixture-media-2')
  store.run(
    "INSERT INTO files (id,title_id,path,mime) VALUES ('f2','secret-film',?,'video/mp4')",
    second,
  )
  await drain(store, () => hookServer.received.length >= 2)
  for (let i = 0; i < 3; i++) await runNotificationDeliveryPass(store)
  assert.equal(hookServer.received.length, 2)
  assert.equal(
    store.one(
      "SELECT COUNT(*) n FROM notifications WHERE profile_id=? AND kind='available'",
      owner.id,
    )!.n,
    2,
  )
  assert.equal(inbox(store, owner).unread > 0, true, 'nothing was marked read')
})

test('timeouts and retryable responses resend with the same delivery ID; permanent failures dead-letter', async (t) => {
  const plans: Plan[] = [
    { delayMs: 1500 },
    { status: 503, headers: { 'Retry-After': '0' } },
    { status: 204 },
  ]
  const hookServer = await receiver(t, (n) => plans[n - 1] ?? { status: 204 })
  const store = new Store(':memory:', options(hook(hookServer.url)))
  t.after(() => store.close())
  const { owner } = await household(store)
  optInNotificationDelivery(store, owner)
  native(store, owner.id)
  await drain(store, () => deliveries(store)[0]?.state === 'delivered')
  const [row] = deliveries(store)
  assert.equal(row.state, 'delivered')
  assert.equal(row.attempts, 3)
  assert.equal(hookServer.received.length, 3)
  assert.deepEqual(
    new Set(hookServer.received.map((r) => r.headers['x-lantern-delivery'])),
    new Set([row.id]),
    'one stable ID across timeout and retry',
  )
  assert.equal(new Set(hookServer.received.map((r) => r.body)).size, 1, 'identical body on retry')
  for (const r of hookServer.received)
    assert.ok(
      verifyNotificationWebhook({
        secret: SECRET,
        body: r.body,
        deliveryId: r.headers['x-lantern-delivery'] as string,
        timestamp: r.headers['x-lantern-timestamp'] as string,
        signature: r.headers['x-lantern-signature'] as string,
      }),
    )

  // Redirects are refused, never followed.
  const target = await receiver(t)
  const redirect = await receiver(t, () => ({ status: 307, headers: { Location: target.url } }))
  const redirected = new Store(':memory:', options(hook(redirect.url)))
  t.after(() => redirected.close())
  const r = await household(redirected)
  optInNotificationDelivery(redirected, r.owner)
  native(redirected, r.owner.id)
  await drain(redirected, () => deliveries(redirected)[0]?.state === 'dead')
  assert.equal(deliveries(redirected)[0].state, 'dead')
  assert.match(deliveries(redirected)[0].outcome, /Redirect refused/)
  assert.equal(target.received.length, 0)

  // A 4xx rejection is permanent; repeated 5xx gives up after maxAttempts.
  const reject = await receiver(t, () => ({ status: 400 }))
  const rejected = new Store(':memory:', options(hook(reject.url)))
  t.after(() => rejected.close())
  const j = await household(rejected)
  optInNotificationDelivery(rejected, j.owner)
  native(rejected, j.owner.id)
  await drain(rejected, () => deliveries(rejected)[0]?.state === 'dead')
  assert.equal(reject.received.length, 1)
  assert.match(deliveries(rejected)[0].outcome, /HTTP 400/)

  const down = await receiver(t, () => ({ status: 500 }))
  const flaky = new Store(':memory:', options(hook(down.url, { maxAttempts: 3 })))
  t.after(() => flaky.close())
  const f = await household(flaky)
  optInNotificationDelivery(flaky, f.owner)
  native(flaky, f.owner.id)
  await drain(flaky, () => deliveries(flaky)[0]?.state === 'dead', 60)
  assert.equal(down.received.length, 3)
  assert.match(deliveries(flaky)[0].outcome, /Gave up after 3 attempts/)
  assertPrivate(JSON.stringify(notificationDeliveryStatus(flaky, f.owner)), [down.url, SECRET])
})

test('only one notification delivery worker can own a database', async (t) => {
  const target = await receiver(t)
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'notification-owner-'))
  const path = join(dir, 'lantern.sqlite')
  const config = options(hook(target.url))
  const first = new Store(path, config)
  const second = new Store(path, config)
  t.after(async () => {
    first.close()
    second.close()
    await Promise.all([settleNotificationDelivery(first), settleNotificationDelivery(second)])
    await rm(dir, { recursive: true, force: true })
  })
  assert.ok(startNotificationDelivery(first))
  assert.throws(() => startNotificationDelivery(second), /notification delivery ownership/i)
  first.close()
  await settleNotificationDelivery(first)
  assert.ok(startNotificationDelivery(second))
})

test('a restart mid-send resends the leased delivery with the same ID only after the lease expires', async (t) => {
  const hookServer = await receiver(t, (n) => (n === 1 ? { delayMs: 10000 } : { status: 204 }))
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'notification-restart-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'lantern.sqlite')
  const config = hook(hookServer.url, { timeoutMs: 2000, leaseMs: 900, maxAttempts: 1 })
  const first = new Store(path, options(config))
  const { owner } = await household(first)
  startNotificationDelivery(first)
  optInNotificationDelivery(first, owner)
  native(first, owner.id)
  wakeNotificationDelivery(first)
  const started = Date.now()
  const end = started + 5000
  while (!hookServer.received.length && Date.now() < end) {
    wakeNotificationDelivery(first)
    await sleep(20)
  }
  assert.equal(hookServer.received.length, 1)
  first.close() // the in-flight attempt is abandoned with its lease intact
  await settleNotificationDelivery(first)

  const second = new Store(path, options(config))
  t.after(() => second.close())
  const [leased] = deliveries(second)
  assert.equal(leased.state, 'sending')
  assert.ok(leased.lease_until > Date.now())
  startNotificationDelivery(second)
  await settleNotificationDelivery(second)
  await runNotificationDeliveryPass(second)
  assert.equal(hookServer.received.length, 1, 'a live lease is respected')
  await sleep(Math.max(0, leased.lease_until - Date.now()) + 50)
  await drain(second, () => deliveries(second)[0].state === 'delivered')
  assert.equal(hookServer.received.length, 2)
  assert.equal(hookServer.received[1].headers['x-lantern-delivery'], leased.id)
  assert.equal(hookServer.received[1].body, hookServer.received[0].body)
  assert.equal(deliveries(second).length, 1, 'no duplicate outbox rows')
  assert.equal(deliveries(second)[0].attempts, 1, 'the expired claim reuses its attempt slot')
})

test('destination or key changes hold pending deliveries for review; turning delivery off cancels and re-baselines', async (t) => {
  const old = await receiver(t, () => ({ status: 503 }))
  const next = await receiver(t)
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'notification-target-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'lantern.sqlite')
  let store = new Store(path, options(hook(old.url, { retryBaseMs: 60000 })))
  const { owner } = await household(store)
  startNotificationDelivery(store)
  await settleNotificationDelivery(store)
  optInNotificationDelivery(store, owner)
  native(store, owner.id)
  native(store, owner.id)
  await drain(
    store,
    () => deliveries(store).every((d) => d.state === 'retry') && deliveries(store).length === 2,
  )
  store.close()

  // Same URL, rotated key: held, nothing sent anywhere.
  store = new Store(path, options(hook(old.url, { secret: OTHER_SECRET })))
  startNotificationDelivery(store)
  await settleNotificationDelivery(store)
  assert.deepEqual(
    deliveries(store).map((d) => d.state),
    ['held', 'held'],
  )
  const before = old.received.length
  await runNotificationDeliveryPass(store)
  assert.equal(old.received.length, before)
  store.close()

  // New URL: still held until the profile chooses.
  store = new Store(path, options(hook(next.url, { secret: OTHER_SECRET })))
  t.after(() => store.close())
  startNotificationDelivery(store)
  await settleNotificationDelivery(store)
  const status = notificationDeliveryStatus(store, owner)
  assert.equal(status.counts.held, 2)
  assert.match(status.history[0].outcome, /destination changed/)
  await runNotificationDeliveryPass(store)
  assert.equal(next.received.length, 0)
  reviewHeldNotificationDeliveries(store, owner, 'send')
  await drain(store, () => next.received.length === 2)
  assert.equal(next.received.length, 2)
  for (const r of next.received)
    assert.ok(
      verifyNotificationWebhook({
        secret: OTHER_SECRET,
        body: r.body,
        deliveryId: r.headers['x-lantern-delivery'] as string,
        timestamp: r.headers['x-lantern-timestamp'] as string,
        signature: r.headers['x-lantern-signature'] as string,
      }),
    )
  store.close()

  // Delivery turned off by the operator: unsent work is cancelled and kept.
  store = new Store(path, options(hook(old.url)))
  startNotificationDelivery(store)
  await settleNotificationDelivery(store)
  native(store, owner.id)
  await drain(store, () => deliveries(store).length === 3 && deliveries(store)[2].state === 'retry')
  store.close()
  store = new Store(path, options({ ...hook(old.url), enabled: false }))
  assert.equal(startNotificationDelivery(store), null)
  assert.equal(deliveries(store)[2].state, 'cancelled')
  native(store, owner.id) // happens while off
  store.close()
  store = new Store(path, options(hook(next.url, { secret: OTHER_SECRET })))
  startNotificationDelivery(store)
  await settleNotificationDelivery(store)
  for (let i = 0; i < 3; i++) await runNotificationDeliveryPass(store)
  assert.equal(next.received.length, 2, 'events from while it was off are history')
  assert.equal(deliveries(store).length, 3)
  native(store, owner.id)
  await drain(store, () => next.received.length === 3)
  assert.equal(next.received.length, 3)

  // Discarding held deliveries cancels them.
  store.run(
    "UPDATE notification_deliveries SET state='held' WHERE rowid=(SELECT MAX(rowid) FROM notification_deliveries)",
  )
  reviewHeldNotificationDeliveries(store, owner, 'discard')
  assert.equal(notificationDeliveryStatus(store, owner).counts.held, 0)
})

test('opt-out, disabled profiles or households, content limits and reads cancel unsent deliveries per profile', async (t) => {
  const hookServer = await receiver(t, () => ({ status: 204 }))
  const store = new Store(':memory:', options(hook(hookServer.url)))
  t.after(() => store.close())
  const { owner, child } = await household(store)
  const other = await household(store, 'neighbour')
  for (const p of [owner, child, other.owner]) optInNotificationDelivery(store, p)

  // Opt-out while queued.
  native(store, owner.id)
  await runNotificationDeliveryPass(store) // enqueues and sends
  assert.equal(hookServer.received.length, 1)
  hookServer.plan = () => ({ status: 503 })
  native(store, owner.id)
  await runNotificationDeliveryPass(store)
  assert.equal(deliveries(store, owner.id)[1].state, 'retry')
  optOutNotificationDelivery(store, owner)
  hookServer.plan = () => ({ status: 204 })
  await sleep(50)
  for (let i = 0; i < 3; i++) await runNotificationDeliveryPass(store)
  assert.equal(deliveries(store, owner.id)[1].state, 'cancelled')
  assert.equal(hookServer.received.length, 2)
  native(store, owner.id)
  for (let i = 0; i < 2; i++) await runNotificationDeliveryPass(store)
  assert.equal(deliveries(store, owner.id).length, 2, 'opted-out profiles enqueue nothing')

  // Opt-out while an attempt is in flight: it finishes; a failure is not retried.
  optInNotificationDelivery(store, owner)
  hookServer.plan = () => ({ status: 503, delayMs: 150 })
  native(store, owner.id)
  const inflight = runNotificationDeliveryPass(store)
  while (hookServer.received.length < 3) await sleep(5)
  optOutNotificationDelivery(store, owner)
  await inflight
  hookServer.plan = () => ({ status: 204 })
  await sleep(50)
  for (let i = 0; i < 2; i++) await runNotificationDeliveryPass(store)
  assert.equal(deliveries(store, owner.id).at(-1)!.state, 'cancelled')
  assert.equal(hookServer.received.length, 3)

  // Content limit lowered before sending: cancelled.
  hookServer.plan = () => ({ status: 204 })
  native(store, child.id, 'kids-film')
  store.run('UPDATE profiles SET age_limit=4 WHERE id=?', child.id)
  await runNotificationDeliveryPass(store)
  assert.equal(deliveries(store, child.id).length, 0, 'hidden titles are not enqueued')
  store.run('UPDATE profiles SET age_limit=6 WHERE id=?', child.id)
  native(store, child.id, 'kids-film')
  const childProfile = profileOf(store, child.id)
  // Enqueue, then lower the limit before the send attempt.
  hookServer.plan = () => ({ status: 503 })
  await runNotificationDeliveryPass(store)
  store.run('UPDATE profiles SET age_limit=4 WHERE id=?', child.id)
  hookServer.plan = () => ({ status: 204 })
  await sleep(50)
  await runNotificationDeliveryPass(store)
  assert.match(deliveries(store, child.id).at(-1)!.outcome, /no longer available/)
  assert.equal(deliveries(store, child.id).at(-1)!.state, 'cancelled')
  assert.equal(notificationDeliveryStatus(store, childProfile).history.length, 1)

  // Read in Lantern before the send: cancelled, and the read itself is native.
  const sent = hookServer.received.length
  hookServer.plan = () => ({ status: 503 })
  native(store, other.owner.id)
  await runNotificationDeliveryPass(store)
  readNotifications(store, other.owner, null)
  hookServer.plan = () => ({ status: 204 })
  await sleep(50)
  await runNotificationDeliveryPass(store)
  assert.match(deliveries(store, other.owner.id).at(-1)!.outcome, /Already read/)
  assert.equal(hookServer.received.length, sent + 1)

  // Disabled household: opted out automatically and must opt in again.
  native(store, other.owner.id)
  store.run('UPDATE accounts SET disabled=1 WHERE id=?', other.account)
  await runNotificationDeliveryPass(store)
  assert.equal(
    store.one(
      'SELECT enabled FROM notification_delivery_profiles WHERE profile_id=?',
      other.owner.id,
    )!.enabled,
    0,
  )
  store.run('UPDATE accounts SET disabled=0 WHERE id=?', other.account)
  native(store, other.owner.id)
  await runNotificationDeliveryPass(store)
  assert.equal(hookServer.received.length, sent + 1)
  assert.match(notificationDeliveryStatus(store, other.owner).message, /disabled/)
  // Disabled profile likewise.
  store.run('UPDATE profiles SET disabled=1 WHERE id=?', child.id)
  await runNotificationDeliveryPass(store)
  assert.equal(notificationDeliveryStatus(store, childProfile).optedIn, false)
  // Histories stay per profile.
  for (const d of notificationDeliveryStatus(store, other.owner).history)
    assert.equal(
      deliveries(store, other.owner.id).some((r) => r.id === d.id),
      true,
    )
})

test('issue notifications use native emission, outbox growth is bounded and restored databases never resume deliveries', async (t) => {
  const hookServer = await receiver(t, () => ({ status: 503 }))
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'notification-bounds-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'lantern.sqlite')
  const store = new Store(path, options(hook(hookServer.url, { retryBaseMs: 60000 })))
  const { owner, child } = await household(store)
  store.run('UPDATE accounts SET is_admin=1 WHERE id=?', owner.accountId)
  store.run('UPDATE profiles SET is_manager=1 WHERE id=?', owner.id)
  const admin = profileOf(store, owner.id)
  optInNotificationDelivery(store, admin)
  const report = reportIssue(
    store,
    child,
    'kids-film',
    'subtitles',
    'Very private issue description',
  )
  commentIssue(store, child, report.id, 'Another private reply text')
  for (let i = 0; i < 40; i++) native(store, owner.id)
  await runNotificationDeliveryPass(store)
  assert.equal(deliveries(store).length, 25, 'per-profile backlog cap')
  assert.equal(hookServer.received.length, 10, 'per-pass send cap')
  for (const r of hookServer.received)
    assertPrivate(r.body, [
      'Very private',
      'Another private',
      report.id,
      child.id,
      'Kids Fixture Film',
    ])
  await runNotificationDeliveryPass(store)
  assert.equal(deliveries(store).length, 25, 'the cursor waits instead of dropping')
  store.close()

  const db = new DatabaseSync(path)
  db.exec('BEGIN IMMEDIATE')
  disableRestoredNotificationDelivery(db)
  db.exec('COMMIT')
  db.close()
  hookServer.plan = () => ({ status: 204 })
  const restored = new Store(path, options(hook(hookServer.url)))
  t.after(() => restored.close())
  const sent = hookServer.received.length
  startNotificationDelivery(restored)
  await settleNotificationDelivery(restored)
  for (let i = 0; i < 3; i++) await runNotificationDeliveryPass(restored)
  assert.equal(hookServer.received.length, sent, 'restored instances do not resume old jobs')
  assert.ok(deliveries(restored).every((d) => d.state === 'cancelled'))
  const status = notificationDeliveryStatus(restored, admin)
  assert.equal(status.optedIn, false)
  assert.match(status.message, /Restored from backup/)
  // Opting in again re-baselines: nothing old is sent.
  optInNotificationDelivery(restored, admin)
  for (let i = 0; i < 3; i++) await runNotificationDeliveryPass(restored)
  assert.equal(hookServer.received.length, sent)
  // A no-op on databases without delivery tables.
  const empty = new DatabaseSync(':memory:')
  empty.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  disableRestoredNotificationDelivery(empty)
  empty.close()
})

test('the background worker delivers new events without any inbox read and stops with the store', async (t) => {
  const hookServer = await receiver(t)
  const store = new Store(':memory:', options(hook(hookServer.url, { intervalMs: 40 })))
  const { owner } = await household(store)
  const worker = startNotificationDelivery(store)
  assert.ok(worker)
  assert.equal(startNotificationDelivery(store), worker, 'idempotent per store')
  optInNotificationDelivery(store, owner)
  approve(store, owner.id)
  const end = Date.now() + 5000
  while (!hookServer.received.length && Date.now() < end) await sleep(20)
  assert.equal(hookServer.received.length, 1)
  assert.equal(
    store.one(
      "SELECT COUNT(*) n FROM notifications WHERE profile_id=? AND kind='request'",
      owner.id,
    )!.n,
    1,
    'materialized by the worker, not a browser read',
  )
  await settleNotificationDelivery(store)
  store.close()
  await sleep(100)
  assert.equal(hookServer.received.length, 1, 'no further passes after close')
})

test('the route adapter is strict, uses the fresh profile and rejects unknown endpoints', async (t) => {
  const hookServer = await receiver(t)
  const store = new Store(':memory:', options(hook(hookServer.url)))
  t.after(() => store.close())
  const { owner, child } = await household(store)
  const route = (path: string, method = 'POST', input: unknown = {}, fresh = () => owner) =>
    routeNotificationDelivery({
      store,
      current: owner,
      fresh,
      method,
      path,
      parse: async (schema) => schema.parse(input),
    })
  assert.equal(await route('other'), null)
  assert.equal((await route('notification-delivery', 'GET'))!.body.optedIn, false)
  await assert.rejects(route('notification-delivery/opt-in', 'POST', { url: 'https://evil' }))
  await assert.rejects(
    route('notification-delivery/opt-in', 'POST', {}, () => {
      throw new Error('The active profile changed.')
    }),
    /active profile changed/,
  )
  assert.equal(notificationDeliveryStatus(store, owner).optedIn, false)
  await assert.rejects(route('notification-delivery/test'), /Turn on alerts/)
  const on = await route('notification-delivery/opt-in')
  assert.equal(on!.body.optedIn, true)
  assert.equal(notificationDeliveryStatus(store, child).optedIn, false)
  await route('notification-delivery/test')
  await assert.rejects(route('notification-delivery/test'), /already waiting/)
  await assert.rejects(route('notification-delivery/unknown'), /Unknown notification delivery/)
  await assert.rejects(route('notification-delivery', 'DELETE'), /Unknown notification delivery/)
  const off = await route('notification-delivery/opt-out')
  assert.equal(off!.body.optedIn, false)
  assert.equal(off!.body.counts.cancelled, 1)
})

test('LANTERN_NOTIFICATION_DELIVERY_OWNER=lanternd leaves the outbox untouched and starts no worker', async (t) => {
  const previous = process.env.LANTERN_NOTIFICATION_DELIVERY_OWNER
  process.env.LANTERN_NOTIFICATION_DELIVERY_OWNER = 'lanternd'
  t.after(() => {
    if (previous === undefined) delete process.env.LANTERN_NOTIFICATION_DELIVERY_OWNER
    else process.env.LANTERN_NOTIFICATION_DELIVERY_OWNER = previous
  })
  const store = new Store(':memory:', options(hook('https://hooks.example/lantern')))
  t.after(() => store.close())
  const { owner } = await household(store)
  ensureNotificationDeliverySchema(store)
  store.run(
    "INSERT INTO notification_deliveries (id,profile_id,kind,source_key,state,fingerprint,next_at,occurred_at,created_at,updated_at) VALUES ('d',?,'test','test:d','queued','another destination',0,1,1,1)",
    owner.id,
  )
  assert.equal(startNotificationDelivery(store), null)
  assert.equal(store.one("SELECT state FROM notification_deliveries WHERE id='d'")!.state, 'queued')
  assert.equal(
    store.one("SELECT value FROM settings WHERE key='notification_delivery_runtime'"),
    undefined,
  )
})
