import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Store, id, digest } from '../src/server/store.ts'
import { active, attachAccount, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { keepMedia, previewKeepRelease } from '../src/server/media-keep.ts'
import { snapshot, bindingFixture, sha256 } from './helpers/file-bindings.ts'

const BASE = 'manage/media-keep'
const scope = { kind: 'title', id: 'film' }
const positive = (revision = 0) => ({ scope, expectedRevision: revision, requestId: id() })

async function fixture(t: TestContext, demo = false) {
  const store = new Store(':memory:', {
    demo,
    allowDemoAdministration: demo,
    allowDemoAcquisition: demo,
  })
  t.after(() => store.close())
  const account = demo ? 'demo-household' : 'keep-admin'
  store.run(
    "INSERT INTO accounts(id,username,name,password,is_admin) VALUES (?,'keep-admin','Owner','unused',1)",
    account,
  )
  store.run(
    "INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES ('owner',?,'Owner','blue',1),('other',?,'Other','blue',1),('viewer',?,'Viewer','blue',0)",
    account,
    account,
    account,
  )
  store.run("INSERT INTO titles(id,name,kind,age_rating) VALUES ('film','Keep fixture','movie',12)")
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices(token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  await selectProfile(store, device, 'owner')
  const headers = {
    Cookie: `lantern_device=${raw}`,
    Origin: 'http://lantern.local',
    'Content-Type': 'application/json',
    'X-Lantern-Request': '1',
    'X-Lantern-Profile': 'owner',
  }
  const call = (path = '', method = 'GET', body?: unknown, extra: Record<string, string> = {}) =>
    handleRequest(
      store,
      new Request(`http://lantern.local/api/${BASE}${path}`, {
        method,
        headers: { ...headers, ...extra },
        ...(body === undefined
          ? {}
          : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
    )
  return { store, device, headers, call, fresh: () => active(store, device) }
}
const countChanges = (store: Store) =>
  store.one("SELECT name FROM sqlite_master WHERE name='media_keep_changes'")
    ? Number(store.one('SELECT COUNT(*) n FROM media_keep_changes')!.n)
    : 0

test('keep status is mounted, private and read-only; malformed routes never become a keep', async (t) => {
  const f = await fixture(t)
  const before = f.store.all('SELECT name,sql FROM sqlite_master ORDER BY name')
  const response = await f.call('?kind=title&id=film')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
  const state = await response.json()
  assert.equal(state.kept, false)
  assert.equal(state.revision, 0)
  assert.deepEqual(f.store.all('SELECT name,sql FROM sqlite_master ORDER BY name'), before)
  for (const query of [
    '?kind=title',
    '?kind=title&id=film&id=film',
    '?kind=title&kind=file&id=film',
    '?kind=title&id=film&path=secret',
    '?kind=title&id=film&profile=owner',
  ])
    assert.equal((await f.call(query)).status, 400, query)
  for (const [path, method] of [
    ['/missing', 'GET'],
    ['/keep/extra', 'POST'],
    ['', 'DELETE'],
    ['/previews/no/confirm', 'POST'],
  ] as const)
    assert.equal((await f.call(path, method, method === 'POST' ? {} : undefined)).status, 404)
  assert.equal(countChanges(f.store), 0)
})

test('the actual keep API has explicit idempotent protection and reviewed release with current replay state', async (t) => {
  const f = await fixture(t)
  const protectedState = () =>
    digest(
      JSON.stringify(
        [
          'titles',
          'episodes',
          'progress',
          'viewing_sessions',
          'favorites',
          'watchlist',
          'files',
        ].map((table) => [table, f.store.all(`SELECT * FROM ${table} ORDER BY rowid`)]),
      ),
    )
  const before = protectedState()
  const body = positive()
  const first = await f.call('/keep', 'POST', body)
  assert.equal(first.status, 201)
  assert.equal((await first.json()).status.kept, true)
  const replay = await f.call('/keep', 'POST', body)
  assert.equal(replay.status, 200)
  assert.equal((await replay.json()).replayed, true)
  const reviewed = await f.call('/release-previews', 'POST', { scope, expectedRevision: 1 })
  assert.equal(reviewed.status, 201)
  const review = await reviewed.json()
  assert.equal(countChanges(f.store), 1, 'review does not remove protection')
  const confirmation = { digest: review.digest, acknowledge: true }
  assert.equal(
    (
      await f.call(`/release-previews/${review.id}/confirm`, 'POST', {
        ...confirmation,
        acknowledge: false,
      })
    ).status,
    400,
  )
  assert.equal(
    (await f.call(`/release-previews/${review.id}/confirm`, 'POST', confirmation)).status,
    200,
  )
  assert.equal((await f.call('/keep', 'POST', positive(2))).status, 201)
  const late = await f.call(`/release-previews/${review.id}/confirm`, 'POST', confirmation)
  const outcome = await late.json()
  assert.equal(outcome.status.kept, true)
  assert.equal(outcome.replayed, true)
  assert.equal(outcome.superseded, true)
  assert.equal(outcome.appliedRevision, 2)
  assert.equal(countChanges(f.store), 3)
  assert.equal(protectedState(), before)
})

test('keep routes enforce native administrator, active-profile, CSRF and strict bounded bodies', async (t) => {
  const f = await fixture(t)
  assert.equal((await f.call('?kind=title&id=film', 'GET', undefined, { Cookie: '' })).status, 401)
  assert.equal((await f.call('/keep', 'POST', positive(), { 'X-Lantern-Request': '' })).status, 403)
  assert.equal(
    (await f.call('/keep', 'POST', positive(), { Origin: 'https://foreign.invalid' })).status,
    403,
  )
  assert.equal((await f.call('/keep', 'POST', { ...positive(), path: 'secret' })).status, 400)
  assert.equal(
    (await f.call('/keep', 'POST', { ...positive(), expectedRevision: '0' })).status,
    400,
  )
  assert.equal((await f.call('/keep', 'POST', '{')).status, 400)
  assert.equal(
    (await f.call('/keep', 'POST', JSON.stringify({ ...positive(), note: 'x'.repeat(17000) })))
      .status,
    413,
  )
  assert.equal((await f.call('/keep?extra=true', 'POST', positive())).status, 400)
  await selectProfile(f.store, f.device, 'viewer')
  assert.equal((await f.call('?kind=title&id=film')).status, 409)
  assert.equal(
    (await f.call('?kind=title&id=film', 'GET', undefined, { 'X-Lantern-Profile': 'viewer' }))
      .status,
    403,
  )
  assert.equal(
    (await f.call('/keep', 'POST', positive(), { 'X-Lantern-Profile': 'viewer' })).status,
    403,
  )
  assert.equal(countChanges(f.store), 0)
})

for (const action of ['keep', 'preview', 'confirm'] as const)
  for (const change of ['profile', 'demotion', 'disabled', 'age'] as const)
    test(`keep ${action} rechecks ${change} after a delayed production HTTP body`, async (t) => {
      const f = await fixture(t)
      let path = '/keep',
        payload: unknown = positive()
      if (action !== 'keep') {
        keepMedia(f.store, f.fresh, positive())
        path = '/release-previews'
        payload = { scope, expectedRevision: 1 }
        if (action === 'confirm') {
          const review = previewKeepRelease(f.store, f.fresh, payload)
          path += `/${review.id}/confirm`
          payload = { digest: review.digest, acknowledge: true }
        }
      }
      const before = countChanges(f.store)
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          controller = c
        },
      })
      const request = new Request(`http://lantern.local/api/${BASE}${path}`, {
        method: 'POST',
        headers: f.headers,
        body,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' })
      const pending = handleRequest(f.store, request)
      assert.equal(request.body?.locked, true)
      if (change === 'profile') await selectProfile(f.store, f.device, 'other')
      if (change === 'demotion') f.store.run("UPDATE accounts SET is_admin=0 WHERE id='keep-admin'")
      if (change === 'disabled') f.store.run("UPDATE profiles SET disabled=1 WHERE id='owner'")
      if (change === 'age') f.store.run("UPDATE profiles SET age_limit=6 WHERE id='owner'")
      controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)))
      controller.close()
      const refused = await pending
      assert.equal(refused.status, change === 'profile' ? 409 : change === 'age' ? 404 : 403)
      assert.equal(countChanges(f.store), before)
      if (action !== 'keep')
        assert.equal(
          f.store.one(
            "SELECT kept FROM media_keep_current WHERE scope='title' AND scope_id='film'",
          )!.kept,
          1,
        )
    })

test('keep reads and writes have independent bounded production request budgets', async (t) => {
  const f = await fixture(t)
  for (let i = 0; i < 120; i++) assert.equal((await f.call('?kind=title&id=film')).status, 200)
  assert.equal((await f.call('?kind=title&id=film')).status, 429)
  const body = positive()
  for (let i = 0; i < 20; i++)
    assert.equal((await f.call('/keep', 'POST', body)).status, i ? 200 : 201)
  assert.equal((await f.call('/keep', 'POST', body)).status, 429)
  assert.equal(countChanges(f.store), 1)
})

test('the advertised 16 KiB body limit counts UTF-8 bytes before a keep can be written', async (t) => {
  const f = await fixture(t)
  const json = JSON.stringify({ ...positive(), note: '大'.repeat(600) })
  const payload = json + ' '.repeat(16385 - Buffer.byteLength(json, 'utf8'))
  assert.equal(Buffer.byteLength(payload, 'utf8'), 16385)
  assert.equal(payload.length < 16384, true, 'character count alone misses this oversized body')
  const response = await f.call('/keep', 'POST', payload)
  assert.equal(response.status, 413)
  assert.equal(countChanges(f.store), 0)
})

test('a byte-exact UTF-8 body split inside code points is accepted without trusting a short length header', async (t) => {
  const f = await fixture(t)
  const json = JSON.stringify({ ...positive(), note: '大'.repeat(600) })
  const encoded = new TextEncoder().encode(
    json + ' '.repeat(16384 - Buffer.byteLength(json, 'utf8')),
  )
  assert.equal(encoded.byteLength, 16384)
  let offset = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === encoded.length) return controller.close()
      controller.enqueue(encoded.subarray(offset, Math.min(encoded.length, offset + 7)))
      offset = Math.min(encoded.length, offset + 7)
    },
  })
  const response = await handleRequest(
    f.store,
    new Request(`http://lantern.local/api/${BASE}/keep`, {
      method: 'POST',
      headers: { ...f.headers, 'Content-Length': '1' },
      body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' }),
  )
  assert.equal(response.status, 201)
  assert.equal(countChanges(f.store), 1)
})

test('demo administration overrides never enable media-keep routes', async (t) => {
  const f = await fixture(t, true)
  assert.equal((await f.call('?kind=title&id=film')).status, 403)
  assert.equal((await f.call('/keep', 'POST', positive())).status, 403)
  assert.equal(countChanges(f.store), 0)
})

test('file protection API exposes safe catalogue facts and preserves actual source bytes', async (t) => {
  const f = await bindingFixture(t)
  const bytes = await sha256(f.paths.alpha),
    before = snapshot(f.store)
  const target = { kind: 'file', id: f.files.alpha.id }
  const url = `?${new URLSearchParams(target)}`
  const state = await f.call(`${BASE}${url}`)
  assert.equal(state.status, 200)
  const saved = await f.call(`${BASE}/keep`, 'POST', {
    scope: target,
    expectedRevision: 0,
    requestId: id(),
  })
  assert.equal(saved.status, 201)
  for (const text of [state.text, saved.text]) {
    assert.equal(text.includes(f.paths.alpha), false)
    assert.equal(text.includes(f.root), false)
    for (const key of ['inode', 'device', 'snapshot_digest', 'actor_account_id'])
      assert.equal(text.includes(`"${key}"`), false)
  }
  assert.deepEqual(snapshot(f.store), before)
  assert.equal(await sha256(f.paths.alpha), bytes)
})
