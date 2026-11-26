import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, writeFileSync } from 'node:fs'
import { Store, HttpError, digest, id, seedDemo } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { recordingDetails } from '../src/server/dvr.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import {
  RECORDING_ARCHIVE_SCOPE,
  recordingViewerResource,
  requireRecordingViewerLeases,
  openRecordingViewer,
} from '../src/server/recording-viewers.ts'
import { acquireMediaClaim, mediaClaimConflict } from '../src/server/media-claims.ts'
import type { RecordingViewer } from '../src/lib/recording-viewers.ts'
import { tvFixture } from './helpers/tv.ts'
import { capturedFixture, frameNumbers } from './helpers/dvr-edits.ts'

const busy = (e: unknown) => e instanceof HttpError && e.status === 409
const turn = () => new Promise<void>((done) => setImmediate(done))
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const protectedState = (store: Store) =>
  digest(
    JSON.stringify(
      [
        'dvr_recordings',
        'dvr_tracks',
        'dvr_fragments',
        'dvr_events',
        'dvr_progress',
        'titles',
        'episodes',
        'files',
        'progress',
        'viewing_sessions',
        'interests',
      ].map((name) => store.all(`SELECT * FROM ${name} ORDER BY rowid`)),
    ),
  )

async function fixture(t: TestContext) {
  const f = await tvFixture(t, true)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const bytes = Buffer.from(Array.from({ length: 200003 }, (_, i) => i % 251))
  const storage = recordingStorage(f.store),
    asset = await storage.put(bytes)
  const recordings = [id(), id()]
  for (const recording of recordings) {
    const track = id(),
      now = Date.now()
    f.store.run(
      `INSERT INTO dvr_recordings
      (id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,master,created_at,updated_at)
      VALUES (?,?,?,'Generated fixture',?,?,6,'fixture','complete',?,?,?)`,
      recording,
      f.owner.id,
      f.channel.id,
      now - 120000,
      now - 60000,
      `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x180\ntrack/${track}\n`,
      now,
      now,
    )
    f.store.run("INSERT INTO dvr_tracks VALUES (?,?,0,'video','{}')", track, recording)
    f.store.run(
      'INSERT INTO dvr_fragments (id,track_id,run_id,source_key,asset,duration,created_at) VALUES (?,?,?,?,?,8,?)',
      id(),
      track,
      id(),
      'first',
      asset,
      now,
    )
    recordingDetails(f.store, f.owner, recording)
  }
  const peer = new Store(f.path, f.store.options)
  t.after(() => peer.close())
  const call = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(f.store, f.request(path, method, body, f.active().id))
  const open = async (recording = recordings[0]) => {
    const response = await call(`recordings/${recording}/viewer`, 'POST', {})
    assert.equal(response.status, 201, await response.clone().text())
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    return (await response.json()) as RecordingViewer
  }
  const close = (viewer: RecordingViewer) =>
    call(`recordings/${viewer.recordingId}/viewer/${viewer.id}`, 'DELETE', {})
  return { ...f, bytes, asset, storage, recordings, peer, call, open, close }
}

test('explicit recording viewers protect paused lifetimes, keep all child URLs bound and save no history', async (t) => {
  const f = await fixture(t)
  const keyAsset = await f.storage.put(Buffer.alloc(16, 7))
  const initAsset = await f.storage.put(Buffer.from('generated-init-metadata'))
  f.store.run(
    "UPDATE dvr_fragments SET key_asset=?,init_asset=?,iv='0x00000000000000000000000000000000' WHERE track_id IN (SELECT id FROM dvr_tracks WHERE recording_id=?)",
    keyAsset,
    initAsset,
    f.recordings[0],
  )
  const before = protectedState(f.store),
    viewer = await f.open()
  assert.equal(recordingDetails(f.store, f.owner, viewer.recordingId).viewerProtocol, 1)
  assert.equal(viewer.protocol, 1)
  assert.equal(viewer.profileId, f.owner.id)
  assert.equal(viewer.heartbeatSeconds, 15)
  assert.throws(
    () => acquireMediaClaim(f.peer, 'lifecycle', [recordingViewerResource(viewer.recordingId)]),
    busy,
  )
  acquireMediaClaim(f.peer, 'lifecycle', [recordingViewerResource(f.recordings[1])]).release()
  const master = await (await f.call(viewer.masterUrl.slice(5) + '&cap=360')).text()
  const track = master.split('\n').find((line) => line.startsWith('/api/'))!
  assert.equal(new URL(track, 'http://fixture').searchParams.get('viewer'), viewer.id)
  assert.equal(new URL(track, 'http://fixture').searchParams.get('cap'), '360')
  const playlist = await (await f.call(track.slice(5))).text()
  for (const [, uri] of playlist.matchAll(/URI="([^"]+)"/g)) {
    assert.equal(new URL(uri, 'http://fixture').searchParams.get('viewer'), viewer.id)
    const resource = await f.call(uri.slice(5))
    assert.equal(resource.status, 200)
    await resource.arrayBuffer()
  }
  const asset = playlist.split('\n').find((line) => line.startsWith('/api/'))!
  assert.equal(new URL(asset, 'http://fixture').searchParams.get('viewer'), viewer.id)
  const response = await f.call(asset.slice(5)),
    reader = response.body!.getReader()
  const first = await reader.read()
  assert.equal(first.value!.byteLength, 65536)
  assert.deepEqual(Buffer.from(first.value!), f.bytes.subarray(0, 65536))
  await reader.cancel()
  // No resource I/O remains, but the explicitly open paused viewer still owns
  // the recording until stop/expiry, regardless of unchanged progress.
  assert.throws(
    () => acquireMediaClaim(f.peer, 'lifecycle', [recordingViewerResource(viewer.recordingId)]),
    busy,
  )
  assert.equal((await f.close(viewer)).status, 200)
  assert.equal((await f.close(viewer)).status, 200)
  assert.equal(
    mediaClaimConflict(f.peer, 'lifecycle', [recordingViewerResource(viewer.recordingId)]),
    false,
  )
  assert.equal((await f.call(asset.slice(5))).status, 410)
  assert.deepEqual(protectedState(f.store), before)
})

test('paused heartbeats extend a recording viewer; expiry refuses rather than recreating it', async (t) => {
  const f = await fixture(t),
    viewer = await f.open(),
    before = protectedState(f.store)
  const clock = Date.now(),
    now = { value: clock + 20000 }
  t.mock.method(Date, 'now', () => now.value)
  const response = await f.call(
    `recordings/${viewer.recordingId}/viewer/${viewer.id}/heartbeat`,
    'POST',
    {},
  )
  assert.equal(response.status, 200)
  const renewed = (await response.json()) as RecordingViewer
  assert.equal(renewed.id, viewer.id)
  assert.equal(renewed.expiresAt, now.value + 60000)
  now.value = renewed.expiresAt
  assert.equal((await f.call(viewer.masterUrl.slice(5))).status, 410)
  assert.equal(
    (await f.call(`recordings/${viewer.recordingId}/viewer/${viewer.id}/heartbeat`, 'POST', {}))
      .status,
    410,
  )
  assert.equal(
    mediaClaimConflict(f.peer, 'lifecycle', [recordingViewerResource(viewer.recordingId)]),
    false,
  )
  assert.deepEqual(protectedState(f.store), before)
})

test('viewer routes reject forged scope, devices, profile changes, stale bodies and malformed input without granting media', async (t) => {
  const f = await fixture(t),
    viewer = await f.open()
  const wrong = viewer.masterUrl.replace(viewer.recordingId, f.recordings[1])
  assert.equal((await f.call(wrong.slice(5))).status, 410)
  assert.equal((await f.call(viewer.masterUrl.slice(5) + '&viewer=' + viewer.id)).status, 400)
  assert.equal((await f.call(viewer.masterUrl.slice(5).replace(viewer.id, 'bad'))).status, 400)
  for (const [path, method, body, status] of [
    [`recordings/${viewer.recordingId}/viewer`, 'GET', undefined, 405],
    [`recordings/${viewer.recordingId}/viewer?q=x`, 'POST', {}, 400],
    [`recordings/${viewer.recordingId}/viewer`, 'POST', { recordingId: f.recordings[1] }, 400],
    [`recordings/${viewer.recordingId}/viewer/${viewer.id}/extra`, 'POST', {}, 404],
  ] as const)
    assert.equal((await f.call(path, method, body)).status, status)
  const raw = id() + id(),
    otherDevice = digest(raw)
  f.store.run(
    'INSERT INTO devices (token,expires_at) VALUES (?,?)',
    otherDevice,
    Date.now() + 86400000,
  )
  attachAccount(f.store, otherDevice, f.owner.accountId)
  await selectProfile(f.store, otherDevice, f.owner.id)
  const other = f.request(viewer.masterUrl.slice(5))
  other.headers.set('Cookie', `lantern_device=${raw}`)
  assert.equal((await handleRequest(f.store, other)).status, 410)
  await selectProfile(f.store, f.device, f.child.id)
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.request(viewer.masterUrl.slice(5), 'GET', undefined, viewer.profileId),
      )
    ).status,
    409,
  )
  await selectProfile(f.store, f.device, f.owner.id)
  assert.equal((await f.close(viewer)).status, 200)

  const waiting = gate()
  let input!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        input = controller
        controller.enqueue(new TextEncoder().encode('{'))
      },
      pull() {
        waiting.resolve()
      },
    },
    { highWaterMark: 0 },
  )
  const request = f.request(`recordings/${viewer.recordingId}/viewer`, 'POST', {})
  const pending = handleRequest(
    f.store,
    new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body,
      duplex: 'half',
    } as RequestInit),
  )
  await waiting.promise
  await selectProfile(f.store, f.device, f.child.id)
  input.enqueue(new TextEncoder().encode('}'))
  input.close()
  assert.equal((await pending).status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  await seedDemo(f.store)
  f.store.options.demo = true
  attachAccount(f.store, f.device, 'demo-household')
  await selectProfile(f.store, f.device, 'pedro')
  for (const [path, method] of [
    [`recordings/${viewer.recordingId}/viewer`, 'POST'],
    [`recordings/${viewer.recordingId}/viewer/${viewer.id}/heartbeat`, 'POST'],
    [`recordings/${viewer.recordingId}/viewer/${viewer.id}`, 'DELETE'],
  ])
    assert.equal((await f.call(path, method, {})).status, 404)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
})

test('stop waits for an admitted archive read and revocation refuses all remaining body pulls', async (t) => {
  const f = await fixture(t),
    viewer = await f.open(),
    began = gate(),
    finish = gate()
  const get = f.storage.get.bind(f.storage)
  t.mock.method(f.storage, 'get', async (hash: string) => {
    const data = await get(hash)
    began.resolve()
    await finish.promise
    return data
  })
  try {
    const asset = `recordings/${viewer.recordingId}/asset/${f.asset}?profile=${viewer.profileId}&viewer=${viewer.id}`
    const reading = f.call(asset)
    await began.promise
    let stopped = false
    const closing = f.close(viewer).then((response) => {
      stopped = true
      return response
    })
    await turn()
    assert.equal(stopped, false)
    assert.throws(
      () => acquireMediaClaim(f.peer, 'lifecycle', [recordingViewerResource(viewer.recordingId)]),
      busy,
    )
    finish.resolve()
    assert.equal((await reading).status, 410)
    assert.equal((await closing).status, 200)
    assert.equal(
      mediaClaimConflict(f.peer, 'lifecycle', [recordingViewerResource(viewer.recordingId)]),
      false,
    )
    const next = await f.open()
    const response = await f.call(
      `recordings/${next.recordingId}/asset/${f.asset}?profile=${next.profileId}&viewer=${next.id}`,
    )
    const reader = response.body!.getReader()
    assert.equal((await reader.read()).value!.length, 65536)
    await selectProfile(f.store, f.device, f.child.id)
    await assert.rejects(reader.read())
    assert.equal(
      mediaClaimConflict(f.peer, 'lifecycle', [recordingViewerResource(viewer.recordingId)]),
      false,
    )
  } finally {
    finish.resolve()
  }
})

test('legacy viewing stays playable but remains unknown until an explicit drained protocol cutover', async (t) => {
  const f = await fixture(t),
    route = `recordings/${f.recordings[0]}/master.m3u8`
  assert.equal((await f.call(route, 'HEAD')).status, 200)
  assert.equal(mediaClaimConflict(f.peer, 'lifecycle', [RECORDING_ARCHIVE_SCOPE]), false)
  const response = await f.call(route)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /#EXTM3U/)
  assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [RECORDING_ARCHIVE_SCOPE]), busy)
  assert.throws(
    () => acquireMediaClaim(f.peer, 'lifecycle', [recordingViewerResource(f.recordings[1])]),
    busy,
  )
  await requireRecordingViewerLeases(f.store)
  assert.equal(mediaClaimConflict(f.peer, 'lifecycle', [RECORDING_ARCHIVE_SCOPE]), false)
  assert.equal((await f.call(route)).status, 409)
  const viewer = await f.open()
  const final = await f.call(viewer.masterUrl.slice(5))
  assert.equal(final.status, 200)
  await final.body!.cancel()
  await f.close(viewer)
})

test('viewer admission observes maintenance and the per-device bound without touching history', async (t) => {
  const f = await fixture(t),
    before = protectedState(f.store)
  const hold = acquireMediaClaim(f.peer, 'lifecycle', [recordingViewerResource(f.recordings[0])])
  try {
    assert.equal((await f.call(`recordings/${f.recordings[0]}/viewer`, 'POST', {})).status, 409)
  } finally {
    hold.release()
  }
  const viewers: RecordingViewer[] = []
  try {
    for (let i = 0; i < 8; i++) viewers.push(await f.open())
    assert.equal((await f.call(`recordings/${f.recordings[0]}/viewer`, 'POST', {})).status, 429)
  } finally {
    for (const viewer of viewers) await f.close(viewer)
  }
  assert.deepEqual(protectedState(f.store), before)
})

test('a new legacy request can recover without reviving or forgetting its lost predecessor', async (t) => {
  const f = await fixture(t),
    route = `recordings/${f.recordings[0]}/master.m3u8`
  const first = await f.call(route)
  assert.equal(first.status, 200)
  await first.text()
  f.store.run('UPDATE media_claims SET lease_until=0')
  assert.equal((await f.call(route)).status, 409)
  const retry = await f.call(route)
  assert.equal(retry.status, 200)
  await retry.text()
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 2)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims WHERE lease_until=0')!.n, 1)
  assert.throws(() => acquireMediaClaim(f.peer, 'lifecycle', [RECORDING_ARCHIVE_SCOPE]), busy)
  await requireRecordingViewerLeases(f.store)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  assert.equal((await f.call(route)).status, 409)
})

test(
  'a competing writer cannot grant a viewer after committing an age restriction during admission',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t),
      before = protectedState(f.store)
    const script = join(f.root, 'age-lock.mts'),
      go = join(f.root, 'age-go'),
      locked = join(f.root, 'age-locked')
    await writeFile(
      script,
      `
import { Store } from ${JSON.stringify(new URL('../src/server/store.ts', import.meta.url).href)}
import { existsSync, writeFileSync } from 'node:fs'
const store = new Store(process.argv[2])
process.send({ready:true})
while (!existsSync(process.argv[4])) await new Promise(r=>setTimeout(r,5))
store.transaction(() => {
  store.run('UPDATE profiles SET age_limit=0 WHERE id=?',process.argv[3])
  writeFileSync(process.argv[5],'locked')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000)
})
store.close()
`,
    )
    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', script, f.path, f.owner.id, go, locked],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    )
    const closed = once(child, 'close')
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    })
    await once(child, 'message')
    let first = true
    const verify = () => {
      const details = recordingDetails(f.store, f.active(), f.recordings[0])
      if (details.restricted) throw new HttpError(404, 'Recording unavailable.')
      if (first) {
        first = false
        writeFileSync(go, 'start')
        const limit = Date.now() + 10000
        while (!existsSync(locked)) {
          assert.ok(Date.now() < limit, 'competing writer acquires the lock')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
        }
      }
    }
    const started = Date.now()
    // Call the real admission function directly so HTTP's earlier touchGrant
    // write cannot consume the lock wait before the first authority check.
    assert.throws(
      () => openRecordingViewer(f.store, f.active, f.device, f.recordings[0], verify),
      (error: unknown) => error instanceof HttpError && error.status === 404,
    )
    assert.ok(Date.now() - started >= 200, 'admission really waited for the writer')
    await closed
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
    assert.deepEqual(protectedState(f.store), before)
  },
)

test('revoking one legacy reader does not stop another device on the same archive fence', async (t) => {
  const f = await fixture(t),
    raw = id() + id(),
    otherDevice = digest(raw)
  f.store.run(
    'INSERT INTO devices (token,expires_at) VALUES (?,?)',
    otherDevice,
    Date.now() + 86400000,
  )
  attachAccount(f.store, otherDevice, f.owner.accountId)
  await selectProfile(f.store, otherDevice, f.owner.id)
  const route = `recordings/${f.recordings[0]}/asset/${f.asset}`
  const first = await f.call(route)
  const secondRequest = f.request(route)
  secondRequest.headers.set('Cookie', `lantern_device=${raw}`)
  const second = await handleRequest(f.store, secondRequest)
  const a = first.body!.getReader(),
    b = second.body!.getReader()
  assert.equal((await a.read()).value!.length, 65536)
  assert.equal((await b.read()).value!.length, 65536)
  await selectProfile(f.store, f.device, f.child.id)
  await assert.rejects(a.read())
  assert.equal((await b.read()).value!.length, 65536)
  await b.cancel()
  assert.equal(mediaClaimConflict(f.peer, 'lifecycle', [RECORDING_ARCHIVE_SCOPE]), true)
  await requireRecordingViewerLeases(f.store)
  assert.equal(mediaClaimConflict(f.peer, 'lifecycle', [RECORDING_ARCHIVE_SCOPE]), false)
})

test(
  'real captured fragments decode identically through viewer-bound playlists and survive closure',
  { timeout: 60000 },
  async (t) => {
    const f = await capturedFixture(t, { seconds: 4, muxed: true })
    const before = protectedState(f.store)
    const start = await handleRequest(
      f.store,
      f.request(`recordings/${f.recording}/viewer`, 'POST', {}),
    )
    assert.equal(start.status, 201)
    const viewer = (await start.json()) as RecordingViewer
    const master = await (await handleRequest(f.store, f.request(viewer.masterUrl.slice(5)))).text()
    const track = master.split('\n').find((line) => line.startsWith('/api/'))!
    const list = await (await handleRequest(f.store, f.request(track.slice(5)))).text()
    const assetUrl = list.split('\n').find((line) => line.startsWith('/api/'))!
    const bytes = Buffer.from(
      await (await handleRequest(f.store, f.request(assetUrl.slice(5)))).arrayBuffer(),
    )
    const asset = new URL(assetUrl, 'http://fixture').pathname.split('/').at(-1)!
    assert.deepEqual(bytes, await readFile(join(f.root, 'archive', 'assets', asset + '.bin')))
    const path = join(f.root, 'viewer-fragment.ts')
    await writeFile(path, bytes)
    assert.deepEqual(
      await frameNumbers(path),
      Array.from({ length: 48 }, (_, i) => i),
    )
    assert.equal(
      (
        await handleRequest(
          f.store,
          f.request(`recordings/${f.recording}/viewer/${viewer.id}`, 'DELETE', {}),
        )
      ).status,
      200,
    )
    assert.deepEqual(protectedState(f.store), before)
  },
)
