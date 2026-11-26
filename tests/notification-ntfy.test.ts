import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import { attachAccount, createAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  disableRestoredNotificationDelivery,
  notificationDeliveryStatus,
  notificationWebhookOptionsFromEnv,
  optInNotificationDelivery,
  optOutNotificationDelivery,
  queueTestNotificationDelivery,
  resolveNotificationWebhook,
  reviewHeldNotificationDeliveries,
  runNotificationDeliveryPass,
  type NotificationWebhookOptions,
} from '../src/server/notification-delivery.ts'
import { ntfyAcknowledged, ntfyTopic } from '../src/server/notification-ntfy.ts'
import {
  NOTIFICATION_WEBHOOK_TEXT,
  NOTIFICATION_WEBHOOK_TEST_TEXT,
} from '../src/lib/notification-delivery.ts'

// Synthetic fixture value, never an actual service credential.
const TOKEN = 'tk_fixture_only_0123456789abcdef0123456789'
type Received = { path: string; headers: IncomingHttpHeaders; text: string }
type Reply = {
  status?: number
  headers?: Record<string, string>
  body?: unknown
  text?: string
  hang?: boolean
}
async function receiver(t: TestContext) {
  const state = { received: [] as Received[], reply: (_n: number, _r: Received): Reply => ({}) }
  const server = createServer(async (req, res) => {
    const bytes: Buffer[] = []
    for await (const chunk of req) bytes.push(chunk as Buffer)
    const row = { path: req.url!, headers: req.headers, text: Buffer.concat(bytes).toString() }
    state.received.push(row)
    const reply: Reply =
      row.headers.authorization === `Bearer ${TOKEN}`
        ? state.reply(state.received.length, row)
        : { status: 401, text: 'Fixture authentication refused.' }
    if (reply.hang) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('{')
      return
    }
    res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', ...reply.headers })
    res.end(
      reply.text ??
        JSON.stringify(
          reply.body ?? {
            id: 'fixtureId1',
            time: Math.floor(Date.now() / 1000),
            event: 'message',
            topic: 'alerts',
            message: row.text,
            ...(row.headers['x-click'] ? { click: row.headers['x-click'] } : {}),
          },
        ),
    )
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  return Object.assign(state, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/alerts`,
  })
}
const options = (url: string): NotificationWebhookOptions => ({
  transport: 'ntfy',
  enabled: true,
  url,
  token: TOKEN,
  label: 'Fixture alerts',
  publicBaseUrl: 'https://lantern.example/',
  allowLoopbackHttp: true,
  timeoutMs: 200,
  retryBaseMs: 1,
  retryMaxMs: 100,
  intervalMs: 3600000,
})
async function fixture(t: TestContext, url: string, disk = false) {
  let path = ':memory:'
  if (disk) {
    await mkdir(resolve('.data/test-tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.data/test-tmp'), 'ntfy-'))
    path = join(root, 'state.sqlite')
    t.after(() => rm(root, { recursive: true, force: true }))
  }
  const store = new Store(path, { demo: false, notificationWebhook: options(url) })
  t.after(() => store.close())
  const account = await createAccount(
    store,
    'ntfy-' + id().slice(0, 8),
    'fixture-password',
    'Private fixture owner',
  )
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices(token,expires_at) VALUES(?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device).find((p) => p.isManager)!
  await selectProfile(store, device, owner.id)
  store.run(
    "INSERT INTO profiles(id,account_id,name,avatar,age_limit) VALUES('ntfy-child',?,'Private child','blue',6)",
    account,
  )
  store.run(
    "INSERT INTO titles(id,name,kind,age_rating) VALUES('ntfy-title','Private title','movie',6),('ntfy-adult','Private adult title','movie',18)",
  )
  const native = (profileId = owner.id, title = 'ntfy-title') => {
    const key = id()
    store.run(
      "INSERT INTO notifications(id,profile_id,title_id,event_key,kind,message) VALUES(?,?,?,?,'issue','Private report details')",
      key,
      profileId,
      title,
      key,
    )
    return key
  }
  const call = (path: string, method = 'GET') =>
    handleRequest(
      store,
      new Request(`http://fixture.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://fixture.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': owner.id,
        },
        ...(method === 'GET' ? {} : { body: '{}' }),
      }),
    )
  const rows = () => store.all('SELECT * FROM notification_deliveries ORDER BY rowid')
  const protectedState = () =>
    createHash('sha256')
      .update(
        JSON.stringify([
          store.all('SELECT * FROM titles ORDER BY id'),
          store.all('SELECT * FROM files ORDER BY id'),
          store.all('SELECT * FROM progress ORDER BY profile_id,title_id'),
          store.all('SELECT * FROM viewing_sessions ORDER BY id'),
          store.all('SELECT * FROM interests ORDER BY id'),
          store.all('SELECT * FROM request_decisions ORDER BY interest_id'),
        ]),
      )
      .digest('hex')
  return { store, owner, native, call, rows, protectedState, path }
}
const due = (store: Store) =>
  store.run("UPDATE notification_deliveries SET next_at=0 WHERE state='retry'")

test('ntfy requires explicit selection, switch, HTTPS topic and bounded token; webhook identity stays unchanged', () => {
  assert.equal(
    notificationWebhookOptionsFromEnv({
      LANTERN_NOTIFICATION_NTFY_URL: 'https://ntfy.example/alerts',
    }),
    undefined,
  )
  const env = notificationWebhookOptionsFromEnv({
    LANTERN_NOTIFICATION_TRANSPORT: 'ntfy',
    LANTERN_NOTIFICATION_NTFY_URL: 'https://ntfy.example/alerts',
    LANTERN_NOTIFICATION_NTFY_TOKEN: TOKEN,
  })!
  assert.equal(env.enabled, false)
  assert.equal('allowLoopbackHttp' in env, false)
  for (const change of [
    { url: 'http://127.0.0.1:9/alerts', allowLoopbackHttp: false },
    { token: '' },
    { token: TOKEN + '\r\nX-Other: header' },
    { url: 'https://ntfy.example/' },
    { url: 'https://ntfy.example/alerts?auth=private' },
    { url: 'https://user:private@ntfy.example/alerts' },
    { url: 'https://ntfy.example/' + 'a'.repeat(65) },
    { url: 'https://ntfy.example/alerts/publish' },
    { url: 'https://ntfy.example/household/alerts' },
    { ntfyBaseUrl: 'https://ntfy.example/prefix', ntfyTopic: 'alerts' }, // ambiguous URL plus base
    { transport: 'unknown' },
  ]) {
    const store = new Store(':memory:', {
      demo: false,
      notificationWebhook: { ...env, enabled: true, ...change },
    })
    try {
      assert.equal(resolveNotificationWebhook(store).state, 'unavailable')
    } finally {
      store.close()
    }
  }
  const store = new Store(':memory:', {
    demo: false,
    notificationWebhook: {
      enabled: true,
      url: 'https://hook.example/publish?key=opaque',
      secret: TOKEN,
    },
  })
  try {
    const resolved = resolveNotificationWebhook(store)
    assert.equal(resolved.state, 'ready')
    if (resolved.state === 'ready')
      assert.equal(
        resolved.fingerprint,
        createHmac('sha256', TOKEN)
          .update(
            'lantern-notification-webhook-fingerprint-v1\nhttps://hook.example/publish?key=opaque',
          )
          .digest('hex'),
      )
  } finally {
    store.close()
  }
  assert.equal(ntfyTopic(new URL('https://ntfy.example/reverse-proxy/alerts')), null)
})

test('real handler opt-in sends only new generic alerts and a test, with no media/history mutation or secret persistence', async (t) => {
  const server = await receiver(t),
    f = await fixture(t, server.url)
  const before = f.protectedState()
  f.native()
  await runNotificationDeliveryPass(f.store)
  assert.equal(server.received.length, 0)
  assert.equal((await f.call('notification-delivery/opt-in', 'POST')).status, 200)
  await runNotificationDeliveryPass(f.store)
  assert.equal(server.received.length, 0, 'no historical burst')
  const notification = f.native()
  await runNotificationDeliveryPass(f.store)
  assert.equal(server.received.length, 1)
  const row = server.received[0]
  assert.equal(row.path, '/alerts')
  assert.match(row.headers['content-type']!, /^text\/plain; charset=utf-8$/)
  assert.equal(row.text, NOTIFICATION_WEBHOOK_TEXT)
  assert.equal(row.headers.authorization === `Bearer ${TOKEN}`, true, 'runtime bearer')
  assert.equal(row.headers.cookie, undefined)
  assert.equal(row.headers['x-lantern-signature'], undefined)
  assert.equal(row.headers['x-click'], 'https://lantern.example/activity')
  assert.equal(row.headers['x-sequence-id'], `lantern-${f.rows()[0].id}`)
  assert.equal(f.rows()[0].state, 'delivered')
  assert.equal(
    f.store.one('SELECT read_at FROM notifications WHERE id=?', notification)!.read_at,
    null,
  )
  assert.equal((await f.call('notification-delivery/test', 'POST')).status, 200)
  await runNotificationDeliveryPass(f.store)
  assert.equal(server.received[1].text, NOTIFICATION_WEBHOOK_TEST_TEXT)
  const status = JSON.stringify(await (await f.call('notification-delivery')).json())
  const persisted = JSON.stringify([f.rows(), f.store.all('SELECT * FROM settings')])
  for (const privateValue of [TOKEN, server.url, 'Private report details', 'Private title']) {
    assert.equal(status.includes(privateValue), false)
    assert.equal(persisted.includes(privateValue), false)
  }
  assert.equal(status.includes(f.owner.id), false)
  assert.equal(f.protectedState(), before)
})

test('malformed, HTML and oversized success stay unknown and retry the same delivery', async (t) => {
  const server = await receiver(t),
    f = await fixture(t, server.url)
  optInNotificationDelivery(f.store, f.owner)
  queueTestNotificationDelivery(f.store, f.owner)
  for (const reply of [
    { headers: { 'Content-Type': 'text/html' }, text: 'login' },
    { text: '{bad' },
    { text: 'x'.repeat(17000) },
  ]) {
    server.reply = () => reply
    due(f.store)
    await runNotificationDeliveryPass(f.store)
    assert.equal(f.rows()[0].state, 'retry')
    assert.match(f.rows()[0].outcome, /may have received/)
  }
  server.reply = () => ({})
  due(f.store)
  await runNotificationDeliveryPass(f.store)
  assert.equal(f.rows()[0].state, 'delivered')
  assert.equal(new Set(server.received.map((r) => r.headers['x-lantern-delivery'])).size, 1)
  assert.equal(new Set(server.received.map((r) => r.headers['x-sequence-id'])).size, 1)
})

test('redirects never forward the bearer; permanent and rate-limit errors retain only generic outcomes', async (t) => {
  const server = await receiver(t),
    target = await receiver(t),
    f = await fixture(t, server.url)
  optInNotificationDelivery(f.store, f.owner)
  server.reply = () => ({ status: 307, headers: { Location: target.url } })
  queueTestNotificationDelivery(f.store, f.owner)
  await runNotificationDeliveryPass(f.store)
  assert.equal(f.rows()[0].state, 'dead')
  assert.equal(target.received.length, 0)
  server.reply = () => ({ status: 401, text: TOKEN })
  queueTestNotificationDelivery(f.store, f.owner)
  await runNotificationDeliveryPass(f.store)
  assert.equal(f.rows()[1].state, 'dead')
  assert.equal(JSON.stringify(f.rows()).includes(TOKEN), false)
  server.reply = () => ({ status: 429, headers: { 'Retry-After': '60' }, text: TOKEN })
  queueTestNotificationDelivery(f.store, f.owner)
  await runNotificationDeliveryPass(f.store)
  assert.equal(f.rows()[2].state, 'retry')
  assert.ok(f.rows()[2].next_at <= Date.now() + 100, 'existing retry cap')
})

test('a stalled acknowledgement is bounded by the request timeout and never claims delivery', async (t) => {
  const server = await receiver(t),
    f = await fixture(t, server.url)
  server.reply = () => ({ hang: true })
  optInNotificationDelivery(f.store, f.owner)
  queueTestNotificationDelivery(f.store, f.owner)
  const started = Date.now()
  await runNotificationDeliveryPass(f.store)
  assert.equal(f.rows()[0].state, 'retry')
  assert.ok(Date.now() - started < 2000)
})

test('switching transport or token holds queued work for consent; opt-out cancels and restore remains off', async (t) => {
  const server = await receiver(t),
    f = await fixture(t, server.url)
  f.store.options.notificationWebhook = {
    ...options(server.url),
    transport: 'webhook',
    secret: TOKEN,
  }
  optInNotificationDelivery(f.store, f.owner)
  queueTestNotificationDelivery(f.store, f.owner)
  f.store.options.notificationWebhook = options(server.url)
  await runNotificationDeliveryPass(f.store)
  assert.equal(f.rows()[0].state, 'held')
  assert.equal(server.received.length, 0)
  reviewHeldNotificationDeliveries(f.store, f.owner, 'send')
  await runNotificationDeliveryPass(f.store)
  assert.equal(f.rows()[0].state, 'delivered')
  queueTestNotificationDelivery(f.store, f.owner)
  f.store.options.notificationWebhook.token = TOKEN + 'rotated'
  await runNotificationDeliveryPass(f.store)
  assert.equal(f.rows()[1].state, 'held')
  optOutNotificationDelivery(f.store, f.owner)
  assert.equal(f.rows()[1].state, 'cancelled')
  optInNotificationDelivery(f.store, f.owner)
  queueTestNotificationDelivery(f.store, f.owner)
  disableRestoredNotificationDelivery(f.store.db)
  await runNotificationDeliveryPass(f.store)
  assert.equal(server.received.length, 1)
  assert.equal(notificationDeliveryStatus(f.store, f.owner).optedIn, false)
})

test('a retry survives restart with the original delivery ID and grants no other-profile access', async (t) => {
  const server = await receiver(t),
    f = await fixture(t, server.url, true)
  optInNotificationDelivery(f.store, f.owner)
  queueTestNotificationDelivery(f.store, f.owner)
  server.reply = () => ({ status: 503 })
  await runNotificationDeliveryPass(f.store)
  const delivery = f.rows()[0].id
  f.store.close()
  const store = new Store(f.path, { demo: false, notificationWebhook: options(server.url) })
  t.after(() => store.close())
  due(store)
  server.reply = () => ({})
  await runNotificationDeliveryPass(store)
  assert.equal(
    store.one('SELECT id,state FROM notification_deliveries WHERE id=?', delivery)!.state,
    'delivered',
  )
  assert.equal(new Set(server.received.map((r) => r.headers['x-lantern-delivery'])).size, 1)
  assert.equal(
    store.one('SELECT COUNT(*) n FROM notification_deliveries WHERE profile_id=?', 'ntfy-child')!.n,
    0,
  )
})

test('acknowledgement limits cancel streams and reject mismatched or non-UTF8 provider responses', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      c.enqueue(new Uint8Array(17000))
    },
    cancel() {
      cancelled = true
    },
  })
  assert.equal(
    await ntfyAcknowledged(
      new Response(body, { headers: { 'Content-Type': 'application/json' } }),
      { topic: 'alerts', text: 'test', link: null },
    ),
    false,
  )
  assert.equal(cancelled, true)
  const oversizedValid = JSON.stringify({
    id: 'fixtureId',
    time: 1,
    event: 'message',
    topic: 'alerts',
    message: 'test',
    padding: 'x'.repeat(17000),
  })
  assert.equal(
    await ntfyAcknowledged(
      new Response(oversizedValid, { headers: { 'Content-Type': 'application/json' } }),
      { topic: 'alerts', text: 'test', link: null },
    ),
    false,
    'even a matching valid JSON acknowledgement must stay within 16 KiB',
  )
  assert.equal(
    await ntfyAcknowledged(
      new Response(new Uint8Array([255]), { headers: { 'Content-Type': 'application/json' } }),
      { topic: 'alerts', text: 'test', link: null },
    ),
    false,
  )
})

test('ntfy preserves current profile consent, age visibility and already-read suppression', async (t) => {
  const server = await receiver(t)
  const f = await fixture(t, server.url)
  const child = profiles(f.store, f.store.one('SELECT token FROM devices')!.token).find(
    (p) => p.id === 'ntfy-child',
  )!
  optInNotificationDelivery(f.store, child)
  f.native(f.owner.id)
  f.native(child.id, 'ntfy-adult')
  const read = f.native(child.id)
  f.store.run('UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE id=?', read)
  const visible = f.native(child.id)
  await runNotificationDeliveryPass(f.store)
  assert.equal(server.received.length, 1)
  assert.equal(f.rows().length, 1)
  assert.equal(f.rows()[0].profile_id, child.id)
  assert.equal(f.rows()[0].notification_id, visible)
  assert.equal(f.store.one('SELECT read_at FROM notifications WHERE id=?', visible)!.read_at, null)
  f.native(child.id)
  f.store.run("UPDATE titles SET age_rating=18 WHERE id='ntfy-title'")
  await runNotificationDeliveryPass(f.store)
  assert.equal(server.received.length, 1)
  assert.equal(f.rows().length, 1, 'a newly hidden alert is not queued')
})

test('proxy publishing requires an explicit base and topic, and implicit sequence paths never send', async (t) => {
  const server = await receiver(t)
  const f = await fixture(t, server.url)
  const origin = new URL(server.url).origin
  for (const path of ['/alerts/publish', '/household/alerts']) {
    f.store.options.notificationWebhook = { ...options(origin + path) }
    assert.equal(resolveNotificationWebhook(f.store).state, 'unavailable')
    assert.throws(() => optInNotificationDelivery(f.store, f.owner), /not available/)
    await runNotificationDeliveryPass(f.store)
    assert.equal(server.received.length, 0, 'no publication to an ambiguous topic/sequence route')
  }
  const env = notificationWebhookOptionsFromEnv({
    LANTERN_NOTIFICATION_TRANSPORT: 'ntfy',
    LANTERN_NOTIFICATION_NTFY_ENABLED: 'true',
    LANTERN_NOTIFICATION_NTFY_BASE_URL: origin + '/reverse-proxy',
    LANTERN_NOTIFICATION_NTFY_TOPIC: 'alerts',
    LANTERN_NOTIFICATION_NTFY_TOKEN: TOKEN,
  })!
  f.store.options.notificationWebhook = {
    ...options(server.url),
    ...env,
    url: undefined,
    allowLoopbackHttp: true,
  }
  assert.equal(resolveNotificationWebhook(f.store).state, 'ready')
  optInNotificationDelivery(f.store, f.owner)
  for (let i = 0; i < 2; i++) {
    queueTestNotificationDelivery(f.store, f.owner)
    await runNotificationDeliveryPass(f.store)
  }
  assert.deepEqual(
    server.received.map((r) => r.path),
    ['/reverse-proxy/alerts', '/reverse-proxy/alerts'],
  )
  assert.equal(new Set(server.received.map((r) => r.headers['x-sequence-id'])).size, 2)
  assert.equal(
    f.rows().every((r) => r.state === 'delivered'),
    true,
  )
  for (const change of [
    { ntfyBaseUrl: 'http://elsewhere.example/proxy' },
    { ntfyBaseUrl: 'https://user:private@ntfy.example/proxy' },
    { ntfyBaseUrl: 'https://ntfy.example/proxy?auth=private' },
    { ntfyTopic: 'alerts/sequence' },
    { ntfyTopic: '' },
    { url: server.url },
  ]) {
    const configuration: NotificationWebhookOptions = f.store.options.notificationWebhook!
    f.store.options.notificationWebhook = { ...configuration, ...change }
    assert.equal(resolveNotificationWebhook(f.store).state, 'unavailable')
    f.store.options.notificationWebhook = configuration
  }
})

test('a different acknowledged topic is a permanent configuration error, not an eight-attempt burst', async (t) => {
  const server = await receiver(t)
  const f = await fixture(t, server.url)
  server.reply = () => ({
    body: {
      id: 'fixtureId',
      time: 1,
      event: 'message',
      topic: 'wrong-topic',
      message: NOTIFICATION_WEBHOOK_TEST_TEXT,
    },
  })
  optInNotificationDelivery(f.store, f.owner)
  for (let i = 0; i < 2; i++) {
    queueTestNotificationDelivery(f.store, f.owner)
    for (let pass = 0; pass < 10; pass++) {
      due(f.store)
      await runNotificationDeliveryPass(f.store)
    }
  }
  assert.equal(server.received.length, 2)
  assert.equal(
    f.rows().every((r) => r.state === 'dead' && r.attempts === 1),
    true,
  )
  assert.match(f.rows()[0].outcome, /another ntfy topic/)
  assert.equal(JSON.stringify(f.rows()).includes('wrong-topic'), false)
})
