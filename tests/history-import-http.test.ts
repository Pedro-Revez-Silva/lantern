import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store, id, digest } from '../src/server/store.ts'
import { createAccount, attachAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { HISTORY_SNAPSHOT_FORMAT } from '../src/lib/history-import.ts'

test('production history routes preview a bounded upload, atomically commit once and enforce current profile and CSRF', async (t) => {
  const store = new Store(':memory:', { demo: false })
  t.after(() => store.close())
  const account = await createAccount(
      store,
      'history-http',
      'public-history-http-fixture',
      'Owner',
    ),
    raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('child',?,'Child','blue',6)",
    account,
  )
  await selectProfile(store, device, owner.id)
  store.run(
    "INSERT INTO titles (id,name,age_rating,external_ids) VALUES ('film','Fixture film',6,?)",
    JSON.stringify({ tmdb: 1000 }),
  )
  store.run(
    "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('film',1000,'movie','{}')",
  )
  const headers = {
    Cookie: `lantern_device=${raw}`,
    Origin: 'http://lantern.local',
    'X-Lantern-Request': '1',
    'Content-Type': 'application/json',
  }
  const request = (path: string, body?: unknown, extra: Record<string, string> = {}) =>
    new Request(`http://lantern.local/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...headers, ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  const input = {
    sourceUser: 'fixture-viewer',
    snapshot: {
      format: HISTORY_SNAPSHOT_FORMAT,
      source: {
        kind: 'jellyfin',
        server: 'fixture-server',
        user: 'fixture-viewer',
        exportedAt: new Date().toISOString(),
      },
      items: Array.from({ length: 150 }, (_, i) => ({
        key: `item-${i}`,
        type: 'movie',
        name: `Exported item ${i}`,
        providerIds: { tmdb: String(1000 + i) },
        runtimeTicks: 600 * 10000000,
        userData: {
          played: true,
          playCount: 1,
          positionTicks: 0,
          favorite: i === 0,
          lastPlayedAt: null,
        },
      })),
    },
  }
  assert.ok(JSON.stringify(input).length > 16384)
  assert.equal(
    (
      await handleRequest(
        store,
        request('history-import/previews', input, { Origin: 'https://foreign.invalid' }),
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        request('history-import/previews', input, { 'X-Lantern-Request': '' }),
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        request('history-import/previews', input, {
          'Content-Length': String(4 * 1024 * 1024 + 1),
        }),
      )
    ).status,
    413,
  )
  const response = await handleRequest(store, request('history-import/previews', input))
  assert.equal(response.status, 201, await response.clone().text())
  const preview = await response.json()
  assert.equal(preview.summary.ready, 2)
  assert.equal(store.one('SELECT COUNT(*) n FROM progress')!.n, 0)
  const commit = { digest: preview.digest, confirmBinding: true }
  assert.equal(
    (await handleRequest(store, request(`history-import/previews/${preview.id}/commit`, commit)))
      .status,
    200,
  )
  assert.equal(
    (await handleRequest(store, request(`history-import/previews/${preview.id}/commit`, commit)))
      .status,
    200,
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM history_imports')!.n, 1)
  assert.equal(
    store.one('SELECT completed FROM progress WHERE profile_id=? AND item_id=?', owner.id, 'film')!
      .completed,
    1,
  )
  assert.equal(
    store.one(
      'SELECT COUNT(*) n FROM favorites WHERE profile_id=? AND title_id=?',
      owner.id,
      'film',
    )!.n,
    1,
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
  await selectProfile(store, device, 'child')
  assert.equal(
    (await handleRequest(store, request(`history-import/previews/${preview.id}`))).status,
    404,
  )
  assert.deepEqual(
    (await (await handleRequest(store, request('history-import'))).json()).imports,
    [],
  )
  await selectProfile(store, device, owner.id)
  const changed = new Request('http://lantern.local/api/history-import/previews', {
    method: 'POST',
    headers,
    body: new ReadableStream(
      {
        async pull(controller) {
          await selectProfile(store, device, 'child')
          controller.enqueue(new TextEncoder().encode(JSON.stringify(input)))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    ),
    duplex: 'half',
  } as RequestInit)
  assert.equal((await handleRequest(store, changed)).status, 409)
  assert.equal(store.one('SELECT COUNT(*) n FROM history_imports')!.n, 1)
})
