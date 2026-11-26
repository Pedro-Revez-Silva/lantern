import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { selectProfile } from '../src/server/domain.ts'
import { classificationAge } from '../src/server/tv-guide.ts'

test('classification saves use the reviewed source and recheck authority after delayed bodies', async (t) => {
  const f = await tvFixture(t)
  const get = async (path: string) =>
    (await handleRequest(f.store, f.request(path))).json() as Promise<any>
  const revision = (await get('tv/manage')).channels[0].programmeSource.revision
  const select = (programmeId: number) => {
    f.store.options.iptvProgramSelections = JSON.stringify([
      { channelId: f.channel.id, sourceRevision: revision, programmeId },
    ])
  }
  const endpoint = `tv/channel/${f.channel.id}`
  const saved = () =>
    f.store.one('SELECT age_rating,source_key FROM tv_channels WHERE id=?', f.channel.id)
  const pending = (body: unknown) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const base = f.request(endpoint, 'PATCH', {})
    const req = new Request(base.url, {
      method: 'PATCH',
      headers: base.headers,
      duplex: 'half',
      body: new ReadableStream({
        start(c) {
          controller = c
        },
      }),
    } as RequestInit & { duplex: 'half' })
    const response = handleRequest(f.store, req)
    assert.equal(req.body!.locked, true)
    return async () => {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)))
      controller.close()
      return response
    }
  }
  select(7)
  const shown = await get(endpoint)
  const original = saved()
  const finish = pending({
    ageRating: 6,
    classificationRevision: shown.classificationRevision ?? 'a'.repeat(32),
  })
  select(3)
  assert.equal((await finish()).status, 409)
  assert.deepEqual(saved(), original)
  assert.equal(
    classificationAge(f.store, f.store.one('SELECT * FROM tv_channels WHERE id=?', f.channel.id)!),
    null,
  )
  // An old page submitted after a restart/configuration change must also fail.
  const stale = await handleRequest(
    f.store,
    f.request(endpoint, 'PATCH', {
      ageRating: 6,
      classificationRevision: shown.classificationRevision,
    }),
  )
  assert.equal(stale.status, 409)
  assert.equal(
    (await handleRequest(f.store, f.request(endpoint, 'PATCH', { ageRating: 6 }))).status,
    409,
  )
  const current = await get(endpoint)
  assert.match(current.classificationRevision, /^[a-f0-9]{32}$/)
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.request(endpoint, 'PATCH', {
          ageRating: 6,
          classificationRevision: current.classificationRevision,
        }),
      )
    ).status,
    200,
  )

  for (const change of ['profile', 'disabled', 'manager', 'admin', 'age'] as const) {
    const before = saved()
    const done = pending({ ageRating: 18, classificationRevision: current.classificationRevision })
    if (change === 'profile') await selectProfile(f.store, f.device, f.child.id)
    if (change === 'disabled') f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.owner.id)
    if (change === 'manager') f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.owner.id)
    if (change === 'admin')
      f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.owner.accountId)
    if (change === 'age') f.store.run('UPDATE profiles SET age_limit=0 WHERE id=?', f.owner.id)
    const response = await done()
    assert.equal(response.status, change === 'profile' ? 409 : change === 'age' ? 404 : 403, change)
    assert.deepEqual(saved(), before, change)
    f.store.run('UPDATE profiles SET disabled=0,is_manager=1,age_limit=NULL WHERE id=?', f.owner.id)
    f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId)
    await selectProfile(f.store, f.device, f.owner.id)
  }
  delete f.store.options.iptvProgramSelections
  // Legacy unselected clients still work, but an in-flight source change fails.
  assert.equal(
    (await handleRequest(f.store, f.request(endpoint, 'PATCH', { ageRating: 6 }))).status,
    200,
  )
  const done = pending({ ageRating: 18 })
  select(7)
  assert.equal((await done()).status, 409)
  delete f.store.options.iptvProgramSelections
  await selectProfile(f.store, f.device, f.child.id)
  const viewer = await handleRequest(f.store, f.request(endpoint, 'GET', undefined, f.child.id))
  assert.equal(viewer.status, 200)
  assert.equal(Object.hasOwn((await viewer.json()) as object, 'classificationRevision'), false)
})
