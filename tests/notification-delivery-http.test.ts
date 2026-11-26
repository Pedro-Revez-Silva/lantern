/**
 * Production route coverage. Requires the parent wiring documented in
 * docs/notification-delivery.md (StoreOptions.notificationWebhook and the
 * routeNotificationDelivery adapter in http.ts); it fails loudly until then.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Store, id, digest, type StoreOptions } from '../src/server/store.ts'
import { attachAccount, createAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  runNotificationDeliveryPass,
  verifyNotificationWebhook,
} from '../src/server/notification-delivery.ts'
import type { NotificationDeliveryStatus } from '../src/lib/notification-delivery.ts'

const SECRET = 'fixture-http-shared-secret-0123456789'

async function receiver(t: TestContext) {
  const received: { headers: IncomingHttpHeaders; body: string }[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    received.push({ headers: req.headers, body: Buffer.concat(chunks).toString() })
    res.writeHead(204).end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  return { received, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook` }
}

async function signedIn(t: TestContext, options: StoreOptions) {
  const store = new Store(':memory:', options)
  t.after(() => store.close())
  const account = await createAccount(
    store,
    `http-${id().slice(0, 6)}`,
    'public-fixture-pw',
    'Owner',
  )
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('http-child',?,'Child','blue',6)",
    account,
  )
  store.run("INSERT INTO titles (id,name,age_rating) VALUES ('http-film','Private HTTP Film',12)")
  await selectProfile(store, device, owner.id)
  const call = (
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
          : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
    )
  return { store, account, owner, device, raw, call }
}

test('production notification-delivery routes are current-profile only, strict and leak nothing', async (t) => {
  const hook = await receiver(t)
  const { store, account, owner, device, raw, call } = await signedIn(t, {
    demo: false,
    notificationWebhook: {
      enabled: true,
      url: hook.url,
      secret: SECRET,
      label: 'Family alerts',
      allowLoopbackHttp: true,
      retryBaseMs: 10,
      timeoutMs: 500,
      intervalMs: 3600000,
    },
  } as StoreOptions)

  const initial = await call('notification-delivery')
  assert.equal(initial.status, 200, 'the production route must be mounted in http.ts')
  const status = (await initial.json()) as NotificationDeliveryStatus
  assert.equal(status.server, 'ready')
  assert.equal(status.label, 'Family alerts')
  assert.equal(status.optedIn, false)
  assert.equal(initial.headers.get('Cache-Control'), 'no-store')

  assert.equal(
    (await call('notification-delivery/opt-in', {}, { 'X-Lantern-Request': '' })).status,
    403,
  )
  assert.equal(
    (await call('notification-delivery/opt-in', {}, { Origin: 'https://foreign.invalid' })).status,
    403,
  )
  assert.equal(
    (await call('notification-delivery/opt-in', { url: 'https://evil.example' })).status,
    400,
  )
  assert.equal((await call('notification-delivery/opt-in', '{not json')).status, 400)
  assert.equal(
    (await call('notification-delivery/opt-in', {}, { 'X-Lantern-Profile': 'http-child' })).status,
    409,
  )
  assert.equal((await call('notification-delivery/missing', {})).status, 404)
  assert.equal(
    (await handleRequest(store, new Request('http://lantern.local/api/notification-delivery')))
      .status,
    401,
  )

  const on = await call('notification-delivery/opt-in', {})
  assert.equal(on.status, 200)
  assert.equal(((await on.json()) as NotificationDeliveryStatus).optedIn, true)

  store.run(
    "INSERT INTO request_events (id,title_id,profile_id,kind) VALUES ('http-approved','http-film',?,'approved')",
    owner.id,
  )
  assert.equal((await call('notification-delivery/test', {})).status, 200)
  for (let i = 0; i < 10 && hook.received.length < 2; i++) await runNotificationDeliveryPass(store)
  assert.equal(hook.received.length, 2)
  for (const r of hook.received) {
    assert.equal(r.headers.cookie, undefined, 'the browser session is never forwarded')
    assert.equal(r.headers.authorization, undefined)
    assert.ok(
      verifyNotificationWebhook({
        secret: SECRET,
        body: r.body,
        deliveryId: r.headers['x-lantern-delivery'] as string,
        timestamp: r.headers['x-lantern-timestamp'] as string,
        signature: r.headers['x-lantern-signature'] as string,
      }),
    )
    for (const value of [raw, device, owner.id, account, 'Private HTTP Film', 'http-film'])
      assert.equal(r.body.includes(value), false)
  }

  const after = await call('notification-delivery')
  const text = await after.text()
  for (const value of [hook.url, '127.0.0.1', SECRET, owner.id, account])
    assert.equal(text.includes(value), false, `DTO leaked ${value}`)
  const dto = JSON.parse(text) as NotificationDeliveryStatus
  assert.equal(dto.counts.delivered, 2)
  assert.deepEqual(dto.history.map((h) => h.kind).sort(), ['notification', 'test'])
  // The native inbox is still unread.
  const inbox = await (await call('notifications')).json()
  assert.equal(inbox.unread, 1)

  // Another profile sees only its own state.
  await selectProfile(store, device, 'http-child')
  const child = (await (
    await call('notification-delivery', undefined, { 'X-Lantern-Profile': 'http-child' })
  ).json()) as NotificationDeliveryStatus
  assert.equal(child.optedIn, false)
  assert.equal(child.history.length, 0)
  assert.equal((await call('notification-delivery/test', {})).status, 409)
})

test('production routes report an unconfigured server truthfully and refuse opt-in', async (t) => {
  const { call } = await signedIn(t, { demo: false })
  const response = await call('notification-delivery')
  assert.equal(response.status, 200)
  const status = (await response.json()) as NotificationDeliveryStatus
  assert.equal(status.server, 'off')
  assert.equal(status.label, null)
  const refused = await call('notification-delivery/opt-in', {})
  assert.equal(refused.status, 409)
  assert.match((await refused.json()).error, /not available/)
})
