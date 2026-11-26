/**
 * VOD source-lifetime ownership (docs/playback-ownership.md) through the real
 * startPlayback/handleRequest path, on-disk SQLite with a peer connection and
 * separate writer processes, actual FFprobe/FFmpeg and actual file reads.
 * Lease lapses are simulated by moving the server-side deadline of the live
 * session DTO (the object startPlayback returns), never a client clock.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs, { type FileHandle } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { active } from '../src/server/domain.ts'
import {
  confirmPlaybackOwnership,
  playbackInvolves,
  startPlayback,
} from '../src/server/playback.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { requireVodSourceOwnership, vodOwnershipState } from '../src/server/vod-ownership.ts'
import type { PlaybackSession } from '../src/lib/types.ts'
import { snapshot, sha256 } from './helpers/file-bindings.ts'
import { countingProbe, withPath } from './helpers/source-claims.ts'
import {
  bytes,
  gate,
  sleep,
  turn,
  until,
  vodFixture,
  type VodFixture,
} from './helpers/vod-ownership.ts'

const direct = (f: VodFixture, body: Record<string, unknown> = {}, device: 0 | 1 = 0) =>
  startPlayback(f.store, active(f.store, f.devices[device].token), f.devices[device].token, {
    fileId: 'film-file',
    mode: 'auto',
    ...body,
  } as Parameters<typeof startPlayback>[3])
const segmentUrl = (s: PlaybackSession, index = 0) =>
  `playback/${s.id}/segment/${s.levels[0].id}/${index}.ts?profile=viewer`

/** A separate process holds the write lock, runs `sql`, waits `holdMs`, then commits. */
async function lockingWriter(t: TestContext, f: VodFixture, sql: string, holdMs = 500) {
  const dir = await fs.mkdtemp(join(f.root, 'writer-'))
  const script = join(dir, 'writer.mts')
  await fs.writeFile(
    script,
    `import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
const [database, dir, sql, hold] = process.argv.slice(2)
const db = new DatabaseSync(database)
db.exec('PRAGMA busy_timeout = 5000')
db.exec('BEGIN IMMEDIATE')
db.exec(sql)
writeFileSync(dir + '/locked', '1')
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(hold))
db.exec('COMMIT')
db.close()
`,
  )
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--max-old-space-size=256',
      script,
      f.database,
      dir,
      sql,
      String(holdMs),
    ],
    { stdio: 'ignore' },
  )
  const closed = new Promise<number | null>((done) => child.once('close', done))
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGKILL')
    await closed
  })
  await until(() => existsSync(join(dir, 'locked')), 15000, 'the writer lock')
  return { closed }
}

test('a start owns its file, library parent and physical aliases before the first probe', async (t) => {
  const f = await vodFixture(t)
  const probe = await countingProbe(f.root, 1)
  await withPath(probe.bin, async () => {
    for (const scope of [
      { kind: 'library' as const, id: 'films' },
      { ...f.resource, id: 'alias-file', libraryId: 'elsewhere' },
      f.resource,
    ]) {
      const maintenance = acquireMediaClaim(f.peer, 'lifecycle', [scope])
      try {
        const refused = await f.request('playback', {
          method: 'POST',
          body: { fileId: 'film-file' },
        })
        assert.equal(refused.status, 409, await refused.text())
      } finally {
        maintenance.release()
      }
      assert.equal(await probe.starts(), 0, 'no probe starts against held maintenance')
      assert.equal(f.claims(), 0)
    }
    const starting = direct(f)
    await until(async () => (await probe.starts()) === 1, 15000, 'the delayed probe')
    // Pending: the start's own durable owner and the shared probe's own claim.
    assert.equal(f.claims('playback'), 1)
    assert.equal(f.claims('cache'), 1)
    assert.equal(f.fenced(), true)
    assert.equal(f.fenced({ kind: 'library', id: 'films' }), true)
    assert.equal(
      playbackInvolves(f.store, (target) => target.fileId === 'film-file'),
      true,
    )
    const session = await starting
    assert.deepEqual(session.mediaOwnership, {
      protocol: 1,
      state: 'offered',
      heartbeatSeconds: 15,
    })
    assert.equal(f.claims('cache'), 0, 'the probe claim ended with the probe')
    assert.equal(f.claims('playback'), 1, 'a published session keeps its owner')
    assert.equal(f.fenced(), true)
  })
})

test('a start whose claim waited for another writer rechecks the binding and publishes nothing', async (t) => {
  const f = await vodFixture(t)
  f.store.run("INSERT INTO titles (id,name,kind,age_rating) VALUES ('moved','Moved','movie',12)")
  const before = await sha256(f.path)
  const probe = await countingProbe(f.root)
  await withPath(probe.bin, async () => {
    const { closed: committed } = await lockingWriter(
      t,
      f,
      "UPDATE files SET title_id='moved' WHERE id='film-file'",
    )
    // source() reads the committed binding; the claim's BEGIN IMMEDIATE waits
    // for the separate writer, then the fresh recheck sees the new binding.
    await assert.rejects(
      direct(f, { expect: { titleId: 'film', episodeId: null } }),
      /no longer|not available|changed/i,
    )
    assert.equal(await committed, 0)
    assert.equal(await probe.starts(), 0, 'no probe after a lock wait changed the source')
    assert.equal(f.claims(), 0)
    assert.equal(vodOwnershipState(f.store).owners, 0)
  })
  assert.equal(await sha256(f.path), before)
})

test('an age limit committed during source-claim admission refuses before FFprobe', async (t) => {
  const f = await vodFixture(t)
  const before = await sha256(f.path)
  const probe = await countingProbe(f.root)
  await withPath(probe.bin, async () => {
    const { closed } = await lockingWriter(
      t,
      f,
      "UPDATE profiles SET age_limit=6 WHERE id='viewer'",
    )
    await assert.rejects(direct(f), /not available|no longer/i)
    assert.equal(await closed, 0)
    assert.equal(await probe.starts(), 0, 'fresh access must be checked before any probe')
    assert.equal(f.claims(), 0)
    assert.equal(vodOwnershipState(f.store).owners, 0)
  })
  assert.equal(await sha256(f.path), before)
})

test('a refused confirmation after a profile change under the write lock never becomes tracked', async (t) => {
  const f = await vodFixture(t)
  const offered = await f.start()
  const viewer = active(f.store, f.devices[0].token)
  const { closed } = await lockingWriter(
    t,
    f,
    `UPDATE devices SET active_profile_id='other' WHERE token='${f.devices[0].token}'`,
  )
  assert.throws(
    () => confirmPlaybackOwnership(f.store, viewer, f.devices[0].token, offered.id),
    /profile changed/i,
  )
  assert.equal(await closed, 0)
  assert.equal(vodOwnershipState(f.store).tracked, 0, 'refusal cannot silently change the lifetime')
  assert.equal(f.claims(), 0, 'the refused attempt is retired')
  f.store.run("UPDATE devices SET active_profile_id='viewer' WHERE token=?", f.devices[0].token)
  assert.equal(
    (await f.request(`playback/${offered.id}/ownership`, { method: 'POST', body: {} })).status,
    404,
  )
  assert.equal((await f.heartbeat(offered)).status, 404)
})

test('the offered handshake is strict, exact and repeatable; heartbeats need tracking', async (t) => {
  const f = await vodFixture(t)
  const offered = await f.start()
  assert.deepEqual(offered.mediaOwnership, { protocol: 1, state: 'offered', heartbeatSeconds: 15 })
  const route = `playback/${offered.id}/ownership`
  for (const [init, status] of [
    [{ method: 'POST', body: { state: 'tracked' } }, 400],
    [{ method: 'POST', body: 'null' }, 400],
    [{ method: 'POST', body: '[]' }, 400],
    [{ method: 'GET' }, 405],
    [{ method: 'DELETE', body: {} }, 405],
    [{ method: 'POST', body: {}, profile: 'other' }, 409],
    [{ method: 'POST', body: {}, device: 1 }, 404],
  ] as const) {
    const response = await f.request(route, init as Parameters<VodFixture['request']>[1])
    assert.equal(response.status, status, `${JSON.stringify(init)}: ${await response.text()}`)
  }
  const query = await f.request(`${route}?profile=viewer`, { method: 'POST', body: {} })
  assert.equal(query.status, 400)
  assert.equal((await f.heartbeat(offered)).status, 409, 'an offered session cannot be renewed')
  const before = Date.now()
  const tracked = await f.own(offered)
  const { mediaOwnership, expiresAt, ...identity } = tracked
  const { mediaOwnership: _o, expiresAt: _e, ...offeredIdentity } = offered
  assert.deepEqual(identity, offeredIdentity, 'the same exact session')
  assert.deepEqual(mediaOwnership, { protocol: 1, state: 'tracked', heartbeatSeconds: 15 })
  assert.ok(expiresAt >= before + 59000 && expiresAt <= Date.now() + 60000, 'a 60 s lease')
  const again = await f.own(offered)
  assert.deepEqual(again, tracked, 'a repeated confirmation reports the current state only')
  assert.equal(f.claims('playback'), 1)
  const renewed = await f.json<PlaybackSession>(f.heartbeat(offered))
  assert.equal(renewed.id, tracked.id)
  assert.ok(renewed.expiresAt >= tracked.expiresAt)
  // Bodies are strict for heartbeats too.
  const forged = await f.request(`playback/${offered.id}/heartbeat`, {
    method: 'POST',
    body: { expiresAt: 0 },
  })
  assert.equal(forged.status, 400)
  assert.equal((await f.stop(offered)).status, 200)
  await until(() => f.claims() === 0, 5000, 'release after stop')
  for (const response of [
    await f.heartbeat(offered),
    await f.request(route, { method: 'POST', body: {} }),
  ])
    assert.equal(response.status, 404, 'a stopped session is never resurrected')
})

test('a paused tracked viewer stays owned on heartbeats alone; a lapse stops its admitted read and releases after close', async (t) => {
  const f = await vodFixture(t)
  const live = await direct(f)
  await f.own(live)
  const before = snapshot(f.store)
  // Build one output, then hold a body whose descriptor close we control.
  const first = await f.request(segmentUrl(live))
  assert.equal(first.status, 200)
  await bytes(first)
  const closeFinish = gate(),
    closeStarted = gate()
  let handle: FileHandle | undefined
  const open = fs.open
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const file = await open(...args)
    if (String(args[0]).startsWith(f.cacheRoot)) {
      handle = file
      const close = file.close
      t.mock.method(file, 'close', async () => {
        closeStarted.resolve()
        await closeFinish.promise
        return close.call(file)
      })
    }
    return file
  })
  const held = await f.request(segmentUrl(live))
  assert.equal(held.headers.get('x-lantern-cache'), 'derived')
  const reader = held.body!.getReader()
  try {
    // Paused: no resource requests, only heartbeats, across several lease windows.
    for (let i = 0; i < 3; i++) {
      live.expiresAt = Date.now() + 400
      await sleep(200)
      assert.equal((await f.heartbeat(live)).status, 200)
    }
    assert.equal(f.claims('playback'), 1)
    assert.equal(f.fenced(), true)
    assert.deepEqual(snapshot(f.store), before, 'heartbeats write no progress, history or metrics')
    // The heartbeats stop: the server ends the lease and stops the admitted body.
    live.expiresAt = Date.now() - 1
    await assert.rejects(reader.read())
    await closeStarted.promise
    await sleep(100)
    assert.ok(handle && handle.fd >= 0, 'the descriptor is still open')
    assert.equal(f.claims('playback'), 1, 'ownership waits for the actual close')
    assert.equal((await f.heartbeat(live)).status, 404, 'no resurrection while draining')
    closeFinish.resolve()
    await until(() => f.claims() === 0, 5000, 'release after close')
    assert.equal(f.fenced(), false, 'a tracked lifetime leaves no unknown-viewer fence')
    assert.equal((await f.own(live).catch(() => null)) ?? null, null)
  } finally {
    closeFinish.resolve()
  }
})

test('a heartbeat that waited for a writer which expired its claim is refused and ends the session', async (t) => {
  const f = await vodFixture(t)
  const live = await direct(f)
  await f.own(live)
  const { closed: committed } = await lockingWriter(
    t,
    f,
    "UPDATE media_claims SET lease_until=0 WHERE kind='playback'",
    400,
  )
  const refused = await f.heartbeat(live)
  assert.equal(refused.status, 409, await refused.text())
  assert.equal(await committed, 0)
  await until(() => vodOwnershipState(f.store).owners === 0, 5000, 'retirement')
  assert.equal((await f.heartbeat(live)).status, 404)
  assert.equal(f.claims(), 0, 'nothing was in flight, so the lost owner released')
})

test('untracked delivery: a verified stop releases; expiry and eviction leave a per-source unknown fence', async (t) => {
  await t.test('verified stop after delivery releases after drain', async (t) => {
    const f = await vodFixture(t)
    const legacy = await direct(f)
    assert.equal((await bytes(await f.request(segmentUrl(legacy)))).length > 0, true)
    assert.equal(vodOwnershipState(f.store).fences, 1)
    assert.equal((await f.stop(legacy)).status, 200)
    await until(() => f.claims() === 0, 5000, 'release')
    assert.equal(f.fenced(), false)
  })
  await t.test('expiry after delivery is unknown lifetime', async (t) => {
    const f = await vodFixture(t)
    const legacy = await direct(f)
    await bytes(await f.request(segmentUrl(legacy)))
    legacy.expiresAt = Date.now() - 1
    await until(() => vodOwnershipState(f.store).owners === 0, 5000, 'expiry')
    assert.equal(f.claims('playback'), 1, 'the per-source fence remains')
    assert.equal(f.fenced(), true)
    assert.equal(f.fenced({ ...f.resource, id: 'alias', libraryId: 'elsewhere' }), true)
    await requireVodSourceOwnership(f.store)
    assert.equal(f.claims(), 0)
  })
  await t.test(
    'capacity eviction after delivery is unknown lifetime; HEAD-only and unused sessions release',
    async (t) => {
      const f = await vodFixture(t)
      const first = await direct(f)
      await bytes(await f.request(segmentUrl(first)))
      const headOnly = await direct(f)
      const head = await f.request(segmentUrl(headOnly, 1), { method: 'HEAD' })
      assert.equal(head.status, 200)
      assert.equal(head.body, null)
      for (let i = 0; i < 4; i++) await direct(f)
      await until(() => vodOwnershipState(f.store).owners === 4, 5000, 'eviction')
      assert.equal(vodOwnershipState(f.store).fences, 1, 'only the delivered session left a fence')
      assert.equal(f.claims('playback'), 5)
      await requireVodSourceOwnership(f.store)
      assert.equal(f.claims('playback'), 4, 'the four live offered sessions are untouched')
    },
  )
})

test('raw streams: HEAD and unconsumed cancellation leave nothing; delivery fences; tracked Original does not', async (t) => {
  const f = await vodFixture(t)
  const source = await fs.readFile(f.path)
  const head = await f.request('stream/film-file', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(f.claims(), 0)
  const unconsumed = await f.request('stream/film-file')
  await unconsumed.body!.cancel()
  await turn()
  assert.equal(f.claims(), 0, 'a cancelled read that delivered nothing leaves no fence')
  assert.equal(vodOwnershipState(f.store).raw, 0)
  // A tracked Original through the session's server-owned context.
  const original = await direct(f, { mode: 'direct' })
  await f.own(original)
  const viaSession = await f.request(f.media(original.url))
  assert.deepEqual(await bytes(viaSession), source)
  assert.equal((await f.stop(original)).status, 200)
  await until(() => f.claims() === 0, 5000, 'release')
  // A forged context: query and header flags change nothing on the raw route.
  const raw = await f.request('stream/film-file?owned=1&session=x', {
    headers: { 'X-Lantern-Playback': original.id, Range: 'bytes=0-99' },
  })
  assert.equal(raw.status, 206)
  assert.deepEqual(await bytes(raw), source.subarray(0, 100))
  assert.equal(f.claims('playback'), 1, 'delivered untracked bytes fence the source')
  assert.equal(f.fenced(), true)
})

test('strict cutover refuses new untracked media, drains known local work and only then releases its fences', async (t) => {
  const f = await vodFixture(t)
  const tracked = await direct(f)
  await f.own(tracked)
  const legacy = await direct(f, {}, 1)
  await bytes(await f.request(segmentUrl(legacy), { device: 1 }))
  // An in-flight raw read whose descriptor close is held.
  const closeFinish = gate(),
    closeStarted = gate()
  const open = fs.open
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const file = await open(...args)
    if (args[0] === f.path) {
      const close = file.close
      t.mock.method(file, 'close', async () => {
        closeStarted.resolve()
        await closeFinish.promise
        return close.call(file)
      })
    }
    return file
  })
  const raw = await f.request('stream/film-file')
  const reader = raw.body!.getReader()
  assert.equal((await reader.read()).done, false)
  // A crashed foreign owner on the same source (never released by this process).
  const foreign = acquireMediaClaim(f.peer, 'playback', [f.resource])
  void foreign
  const before = f.claims('playback')
  let finished = false
  const cutover = requireVodSourceOwnership(f.store).then(() => {
    finished = true
  })
  try {
    await closeStarted.promise
    await sleep(100)
    assert.equal(finished, false, 'the cutover waits for the actual close')
    assert.equal(vodOwnershipState(f.store).fences, 1, 'fences remain while work drains')
    assert.equal(vodOwnershipState(f.store).strict, true)
    // Strict now: no untracked variant is admitted.
    for (const [path, init] of [
      ['stream/film-file', {}],
      ['stream/film-file', { method: 'HEAD' }],
      ['stream/film-file?x=1', { headers: { Range: 'bytes=0-9' } }],
      ['stream/film-file/extra', {}],
    ] as const) {
      const refused = await f.request(path, init as Parameters<VodFixture['request']>[1])
      assert.equal(refused.status, 409, `${path}: ${await refused.text()}`)
    }
    const offered = await direct(f, {}, 1)
    assert.equal((await f.request(segmentUrl(offered), { device: 1 })).status, 409)
    closeFinish.resolve()
    await cutover
    assert.equal(vodOwnershipState(f.store).fences, 0)
    // Released: the legacy owner, the raw body claim and the fence. Added: the offered start.
    assert.equal(before, 5)
    assert.equal(f.claims('playback'), 3, 'tracked, offered and the foreign row remain')
    // Tracked sessions continue; a confirmed new session plays.
    assert.equal((await f.request(segmentUrl(tracked))).status, 200)
    await f.own(offered, 1)
    const after = await f.request(segmentUrl(offered), { device: 1 })
    assert.equal(after.status, 200)
    await bytes(after)
    assert.equal((await f.stop(tracked)).status, 200)
    assert.equal((await f.stop(offered, 1)).status, 200)
    await until(() => f.claims('playback') === 1, 5000, 'local releases')
    assert.equal(f.fenced(), true, 'the foreign crashed owner was never cleared')
  } finally {
    closeFinish.resolve()
  }
})

test('closing the store leaves a live owner protective', async (t) => {
  const f = await vodFixture(t)
  const live = await direct(f)
  await f.own(live)
  f.store.close()
  assert.equal(f.claims('playback'), 1)
  assert.equal(f.fenced(), true)
})
