/**
 * Provider catch-up ownership (docs/provider-catchup.md): one finite lease per
 * attempt on the shared tuner manager, renewal while paused, expiry, device
 * and profile isolation, global and provider-group budgets, exact-identity
 * sharing, real DVR preemption that keeps reading the current head, restore,
 * and the administrator recheck after a slow request body.
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { handleRequest } from '../src/server/http.ts'
import { digest, id } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { classifyChannel, recordingConfigurationKey, refreshTv } from '../src/server/tv.ts'
import { DvrWorker } from '../src/server/dvr.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { TUNER_PREEMPTED_CODE, type TunerPolicyPreview } from '../src/lib/dvr-tuner-policy.ts'
import { catchupFixture, videoIds, range } from './helpers/provider-catchup.ts'

const run = promisify(execFile)
let scratch: string, raw: Buffer
before(async () => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  scratch = await mkdtemp(join(resolve('.data/test-tmp'), 'catchup-raw-'))
  const path = join(scratch, 'source.ts')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=320x180:r=24:d=30',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=30',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-g',
    '48',
    '-c:a',
    'aac',
    '-f',
    'mpegts',
    path,
  ])
  raw = await readFile(path)
})
after(() => rm(scratch, { recursive: true, force: true }))
const wait = async (check: () => boolean | Promise<boolean>, what: string, timeout = 30000) => {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
type F = Awaited<ReturnType<typeof catchupFixture>>
/** A second signed-in device of the same household. */
async function device(f: F, profile: string) {
  const token = id() + id(),
    hashed = digest(token)
  f.store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', hashed, Date.now() + 86400000)
  attachAccount(f.store, hashed, f.owner.accountId)
  await selectProfile(f.store, hashed, profile)
  return async (path: string, method = 'GET', body?: unknown) => {
    const r = await handleRequest(
      f.store,
      new Request(`http://lantern.local/api/${path.replace(/^\/api\//, '')}`, {
        method,
        headers: {
          Cookie: `lantern_device=${token}`,
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          Origin: 'http://lantern.local',
        },
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
      }),
    )
    return {
      status: r.status,
      response: r,
      body: r.headers.get('Content-Type')?.includes('json') ? ((await r.json()) as any) : null,
    }
  }
}

test('one finite lease per attempt: paused renewal, expiry, device/profile isolation, budgets and exact sharing', async (t) => {
  const f = await catchupFixture(t, { tuners: 1 })
  f.archive('Family past', [2, 3, 4, 5])
  f.archive('Adult past', [6, 7])
  await f.enable(1)
  const manager = liveManager(f.store)
  const start = (title: string) =>
    f.json('tv/catchup/playback', 'POST', {
      channelId: f.channel,
      programmeId: f.programme(title).id,
    })
  // Live holds the only tuner: catch-up is refused, and vice versa.
  const live = await f.json(`tv/playback/${f.channel}`, 'POST', {})
  assert.equal(live.status, 200)
  const busy = await start('Family past')
  assert.equal(busy.status, 409)
  assert.match(busy.body.error, /tuners are busy/)
  assert.equal(f.archiveRequests(), 0, 'refused before any provider request')
  await f.api(`tv/session/${live.body.id}`, 'DELETE', {})
  await Promise.allSettled([...manager.slots.values()].map((s) => s.closing))
  const lease = (await start('Family past')).body
  assert.match(lease.id, /^[a-f0-9]{32}$/)
  assert.equal(
    (await f.json(`tv/playback/${f.channel}`, 'POST', {})).status,
    409,
    'catch-up is charged like a channel',
  )
  // Renewed while paused (no reads at all), well past one lease lifetime.
  const session = manager.sessions.get(lease.id)!
  for (let i = 0; i < 3; i++) {
    session.last = Date.now() - 40000
    assert.equal((await f.json(`tv/catchup/session/${lease.id}`, 'POST', {})).status, 200)
  }
  assert.ok(Date.now() - session.last < 2000)
  // Another device of the same profile, or another profile on this device, cannot use it.
  const tablet = await device(f, f.owner.id)
  assert.equal((await tablet(lease.streamUrl)).status, 403)
  assert.equal((await tablet(`tv/catchup/session/${lease.id}`, 'POST', {})).status, 403)
  // The same exact airing on that device shares the one tuner.
  const shared = await tablet('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: f.programme('Family past').id,
  })
  assert.equal(shared.status, 200, JSON.stringify(shared.body))
  assert.equal(manager.slots.size, 1)
  assert.equal(manager.sessions.get(shared.body.id)!.slot, session.slot)
  assert.deepEqual(
    videoIds(
      Buffer.concat(
        await Promise.all(
          f
            .lines(await (await tablet(shared.body.streamUrl)).response.text())
            .map(async (u) => Buffer.from(await (await tablet(u)).response.arrayBuffer())),
        ),
      ),
    ),
    range(50, 100),
  )
  // A different airing needs another tuner.
  assert.equal(
    (
      await tablet('tv/catchup/playback', 'POST', {
        channelId: f.channel,
        programmeId: f.programme('Adult past').id,
      })
    ).status,
    409,
  )
  await tablet(`tv/catchup/session/${shared.body.id}`, 'DELETE')
  // Expiry: no renewal for 45 s ends it; the stream and heartbeat say so.
  session.last = Date.now() - 46000
  manager.sweep()
  await wait(() => !manager.sessions.has(lease.id), 'expiry')
  assert.equal((await f.api(lease.streamUrl)).status, 410)
  assert.equal((await f.json(`tv/catchup/session/${lease.id}`, 'POST', {})).status, 410)
  // Closing twice is harmless.
  assert.equal((await f.json(`tv/catchup/session/${lease.id}`, 'DELETE')).status, 200)
  assert.equal((await f.json(`tv/catchup/session/${lease.id}`, 'DELETE')).status, 200)
  // A profile switch on the device revokes the earlier profile's lease.
  const again = (await start('Family past')).body
  await selectProfile(f.store, f.device, f.child.id)
  await wait(() => !manager.sessions.has(again.id), 'profile switch revoked')
  assert.notEqual((await f.api(again.streamUrl, 'GET', undefined, f.child.id)).status, 200)
  await selectProfile(f.store, f.device, f.owner.id)
  await Promise.allSettled([...manager.slots.values()].map((s) => s.closing))
  assert.equal(manager.slots.size, 0)
})

test('provider tuner-group budgets apply to catch-up and live alike', async (t) => {
  const f = await catchupFixture(t, { tuners: 3 })
  f.store.options.iptvTunerGroups = JSON.stringify([
    { id: 'catchup-provider', name: 'Fixture provider', origins: [f.providerOrigin], tuners: 1 },
  ])
  await refreshTv(f.store, true)
  f.archive('Family past', [2, 3, 4, 5])
  await f.enable(1)
  const live = await f.json(`tv/playback/${f.channel}`, 'POST', {})
  assert.equal(live.status, 200)
  const busy = await f.json('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: f.programme('Family past').id,
  })
  assert.equal(busy.status, 409)
  assert.match(busy.body.error, /this channel’s provider are busy/)
  assert.equal(liveManager(f.store).sessions.get(live.body.id)!.slot.group, 'catchup-provider')
})

test('a due recording preempts catch-up viewer work and records the current head, never the archive', async (t) => {
  const f = await catchupFixture(t, {
    tuners: 1,
    extraChannels: (origin) => `\n#EXTINF:-1 tvg-id="rec",Rec channel\n${origin}/raw.ts?ch=rec`,
  })
  f.state.raw = raw
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  await refreshTv(f.store, true)
  const rec = String(f.store.one("SELECT id FROM tv_channels WHERE name='Rec channel'")!.id)
  classifyChannel(f.store, f.owner, rec, 6)
  // Recording-first tuner policy, confirmed exactly as an administrator would.
  const policy = await (await handleRequest(f.store, f.request('manage/tuner-policy'))).json()
  const preview = (await (
    await handleRequest(
      f.store,
      f.request('manage/tuner-policy/previews', 'POST', {
        mode: 'preempt',
        leadSeconds: 120,
        expectedRevision: policy.policy.revision,
      }),
    )
  ).json()) as TunerPolicyPreview
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.request(`manage/tuner-policy/previews/${preview.id}/confirm`, 'POST', {
          digest: preview.digest,
          acknowledge: true,
        }),
      )
    ).status,
    200,
  )
  f.archive('Family past', [2, 3, 4, 5])
  await f.enable(1)
  const before = f.protectedRows()
  const lease = (
    await f.json('tv/catchup/playback', 'POST', {
      channelId: f.channel,
      programmeId: f.programme('Family past').id,
    })
  ).body
  assert.match(lease.id, /^[a-f0-9]{32}$/)
  const archiveBefore = f.archiveRequests(),
    rawBefore = f.state.rawRequests
  const recording = id(),
    now = Date.now()
  f.store.run(
    'INSERT INTO dvr_recordings (id,profile_id,channel_id,title,description,starts_at,ends_at,age_rating,source_key,created_at,updated_at,priority) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    recording,
    f.owner.id,
    rec,
    'Synthetic capture',
    'Synthetic',
    now - 1000,
    now + 8000,
    6,
    recordingConfigurationKey(f.store, rec),
    now,
    now,
    50,
  )
  const worker = new DvrWorker(f.store)
  t.after(async () => {
    worker.stop()
    await worker.settled()
  })
  const manager = liveManager(f.store)
  await worker.tick()
  await wait(() => [...manager.slots.values()].some((s) => s.channel === rec), 'capture slot')
  assert.equal(
    manager.sessions.has(lease.id),
    false,
    'the catch-up viewer was stopped for the recording',
  )
  const beat = await f.json(`tv/catchup/session/${lease.id}`, 'POST', {})
  assert.equal(beat.status, 410)
  assert.equal(beat.body.code, TUNER_PREEMPTED_CODE)
  // The capture reads the provider's current head; the archive is never read by DVR.
  await wait(() => f.state.rawRequests > rawBefore, 'DVR reads the current head')
  assert.equal(f.archiveRequests(), archiveBefore)
  const busy = await f.json('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: f.programme('Family past').id,
  })
  assert.equal(busy.status, 409, 'a recording-protected tuner is not taken back')
  await wait(
    () =>
      ['complete', 'partial', 'failed', 'cancelled'].includes(
        f.store.one('SELECT state FROM dvr_recordings WHERE id=?', recording)!.state,
      ),
    'capture end',
    40000,
  )
  assert.equal(f.archiveRequests(), archiveBefore)
  // The recording wrote its own rows; nothing else changed (catalogue/history/requests).
  const unchanged = (rows: string) =>
    JSON.parse(rows).filter(([table]: [string]) => table !== 'dvr_recordings')
  assert.deepEqual(unchanged(f.protectedRows()), unchanged(before))
})

test('restore disables catch-up and drops unconfirmed reviews; receipts and audit stay', async (t) => {
  const f = await catchupFixture(t)
  await f.enable(1)
  const status = (await f.json('manage/tv-catchup')).body
  const pending = await f.json('manage/tv-catchup/reviews', 'POST', {
    channelId: f.channel,
    revision: status.channels[0].revision,
    windowHours: 2,
  })
  assert.equal(pending.status, 201)
  const destination = join(f.root, 'backup')
  await createBackup({ database: f.path, destination })
  const restored = await restoreBackup({
    source: destination,
    destination: join(f.root, 'restored'),
  })
  const db = new DatabaseSync(restored.database, { readOnly: true })
  try {
    assert.deepEqual(
      db
        .prepare('SELECT state,reason FROM tv_catchup_decisions')
        .all()
        .map((r) => ({ ...r })),
      [{ state: 'disabled', reason: 'restored' }],
    )
    const reviews = db.prepare('SELECT id,confirmed_at FROM tv_catchup_reviews').all()
    assert.equal(reviews.length, 1, 'only the confirmed receipt is kept')
    assert.ok(reviews[0].confirmed_at)
    const kinds = db
      .prepare('SELECT kind FROM tv_catchup_events ORDER BY rowid')
      .all()
      .map((r) => r.kind)
    assert.equal(kinds.filter((k) => k === 'restored').length, 1)
    assert.equal(kinds.at(-1), 'restored', 'appended after the existing audit')
    assert.ok(kinds.includes('confirmed') && kinds.includes('review'))
  } finally {
    db.close()
  }
})

test('confirmation rechecks the administrator after a slow request body', async (t) => {
  const f = await catchupFixture(t)
  const status = (await f.json('manage/tv-catchup')).body
  const review = (
    await f.json('manage/tv-catchup/reviews', 'POST', {
      channelId: f.channel,
      revision: status.channels[0].revision,
      windowHours: 1,
    })
  ).body
  let send!: () => void
  const gate = new Promise<void>((r) => (send = r))
  const base = f.request(`manage/tv-catchup/reviews/${review.id}/confirm`, 'POST', {})
  const slow = new Request(base.url, {
    method: 'POST',
    headers: base.headers,
    body: new ReadableStream({
      async start(controller) {
        await gate
        controller.enqueue(new TextEncoder().encode('{}'))
        controller.close()
      },
    }),
    duplex: 'half',
  } as RequestInit)
  const pending = handleRequest(f.store, slow)
  await new Promise((r) => setTimeout(r, 50))
  // Demoted while the body was still arriving.
  f.store.run('UPDATE profiles SET age_limit=16 WHERE id=?', f.owner.id)
  send()
  const response = await pending
  assert.equal(response.status, 403)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM tv_catchup_decisions')!.n, 0)
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner.id)
  const confirmed = await f.json(`manage/tv-catchup/reviews/${review.id}/confirm`, 'POST', {})
  assert.equal(confirmed.status, 200, 'the same review confirms once the actor is eligible again')
})
