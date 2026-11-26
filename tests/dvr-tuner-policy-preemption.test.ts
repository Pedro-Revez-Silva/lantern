/**
 * Recording-first tuner policy end to end (docs/dvr-tuner-policy.md): the
 * production handler, real SQLite, the real DvrWorker, native FFmpeg pipelines
 * fed by generated MPEG-TS from a loopback provider, and actual held provider
 * responses. Fakes are limited to the loopback providers themselves; nothing
 * here is evidence for a physical TV or a real IPTV provider.
 */
import { after, before, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { digest, id } from '../src/server/store.ts'
import { attachAccount, createAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { classifyChannel, recordingConfigurationKey, refreshTv } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { DvrWorker } from '../src/server/dvr.ts'
import { TUNER_PREEMPTED_CODE, type TunerPolicyPreview } from '../src/lib/dvr-tuner-policy.ts'

const run = promisify(execFile)
let scratch: string, media: Buffer
before(async () => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  scratch = await mkdtemp(join(resolve('.data/test-tmp'), 'tuner-policy-media-'))
  const path = join(scratch, 'source.ts')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=320x180:r=24:d=40',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=40',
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
  media = await readFile(path)
})
after(() => rm(scratch, { recursive: true, force: true }))

type Fixture = Omit<Awaited<ReturnType<typeof tvFixture>>, 'channel'>
const wait = async (check: () => boolean | Promise<boolean>, what: string, timeout = 40000) => {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
async function fixture(t: TestContext, names: string[], tuners: number, extra = '') {
  const f = await tvFixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvGuide = undefined
  f.store.options.iptvTuners = tuners
  f.state.raw = media
  f.state.playlist =
    names
      .map((name) => `#EXTINF:-1 tvg-id="${name}",${name} channel\n${f.origin}/raw.ts?ch=${name}`)
      .reduce((all, line) => `${all}\n${line}`, '#EXTM3U') + extra
  await refreshTv(f.store, true)
  const channel = (name: string) =>
    String(f.store.one('SELECT id FROM tv_channels WHERE name=?', `${name} channel`)!.id)
  for (const c of f.store.all('SELECT id FROM tv_channels WHERE present=1 AND sample=0'))
    classifyChannel(f.store, f.owner, c.id, 6)
  t.after(async () => {
    const manager = liveManager(f.store)
    for (const s of [...manager.sessions.values()]) manager.release(s.id)
    await Promise.allSettled([...manager.slots.values()].map((s) => s.closing))
  })
  return { ...f, channel }
}
async function enable(f: Fixture, mode: 'reserve' | 'preempt', leadSeconds = 120) {
  const status = await (await handleRequest(f.store, f.request('manage/tuner-policy'))).json()
  const preview = (await (
    await handleRequest(
      f.store,
      f.request('manage/tuner-policy/previews', 'POST', {
        mode,
        leadSeconds,
        expectedRevision: status.policy.revision,
      }),
    )
  ).json()) as TunerPolicyPreview
  const response = await handleRequest(
    f.store,
    f.request(`manage/tuner-policy/previews/${preview.id}/confirm`, 'POST', {
      digest: preview.digest,
      acknowledge: true,
    }),
  )
  assert.equal(response.status, 200)
}
/** A due capture row exactly as scheduleRecording stores it. */
function due(f: Fixture, channel: string, seconds: number, priority = 50) {
  const recording = id(),
    now = Date.now()
  f.store.run(
    'INSERT INTO dvr_recordings (id,profile_id,channel_id,title,description,starts_at,ends_at,age_rating,source_key,created_at,updated_at,priority) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    recording,
    f.owner.id,
    channel,
    'Synthetic capture',
    'Synthetic',
    now - 1000,
    now + seconds * 1000,
    6,
    recordingConfigurationKey(f.store, channel),
    now,
    now,
    priority,
  )
  return recording
}
/** Another household on its own device: it must never learn anything about ours. */
async function neighbour(f: Fixture) {
  const account = await createAccount(
    f.store,
    `neighbour-${id().slice(0, 6)}`,
    'fixture-pw',
    'Neighbour',
  )
  const devices = [0, 1].map(() => {
    const raw = id() + id(),
      device = digest(raw)
    f.store.run(
      'INSERT INTO devices (token,expires_at) VALUES (?,?)',
      device,
      Date.now() + 86400000,
    )
    attachAccount(f.store, device, account)
    return { raw, device }
  })
  const profile = profiles(f.store, devices[0].device)[0]
  for (const d of devices) await selectProfile(f.store, d.device, profile.id)
  return devices.map(
    ({ raw }) =>
      (path: string, method = 'GET', body?: unknown) =>
        handleRequest(
          f.store,
          new Request(`http://lantern.local/api/${path}`, {
            method,
            headers: {
              Cookie: `lantern_device=${raw}`,
              'X-Lantern-Request': '1',
              'Content-Type': 'application/json',
              Origin: 'http://lantern.local',
            },
            ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
          }),
        ),
  )
}
/** History, catalogue and request state the policy must never write. */
const protectedState = (f: Fixture) =>
  JSON.stringify(
    ['titles', 'files', 'progress', 'viewing_sessions', 'interests', 'request_events'].map(
      (table) => f.store.all(`SELECT * FROM ${table} ORDER BY rowid`),
    ),
  )
const body = async (response: Response) => ({
  status: response.status,
  ...((await response.json()) as { error?: string; code?: string }),
})
const terminal = (f: Fixture, recording: string) =>
  ['complete', 'partial', 'failed', 'blocked', 'cancelled'].includes(
    f.store.one('SELECT state FROM dvr_recordings WHERE id=?', recording)!.state,
  )

test('a due capture stops exactly the live-only channel it needs, records the current head and tells only that viewer', async (t) => {
  const f = await fixture(t, ['rec', 'live', 'other'], 2)
  await enable(f, 'preempt', 120)
  const [b, c] = await neighbour(f)
  // Our viewer: one lease on `live`, with a running native pipeline.
  const lease = await (
    await handleRequest(f.store, f.request(`tv/playback/${f.channel('live')}`, 'POST', {}))
  ).json()
  const master = await handleRequest(
    f.store,
    f.request(`tv/stream/${f.channel('live')}?session=${lease.id}&native=master.m3u8`),
  )
  assert.equal(master.status, 200, await master.clone().text())
  // The neighbour's two leases share `other`.
  const nb = await (await b(`tv/playback/${f.channel('other')}`, 'POST', {})).json()
  const nc = await (await c(`tv/playback/${f.channel('other')}`, 'POST', {})).json()
  assert.ok(nb.id && nc.id)
  const manager = liveManager(f.store)
  const victim = manager.sessions.get(lease.id)!.slot
  assert.ok(victim?.transport, 'the victim runs a native pipeline')
  let transportClosedAt = 0
  const close = victim.transport!.close.bind(victim.transport)
  victim.transport!.close = async () => {
    await close()
    transportClosedAt = Date.now()
  }
  const before = protectedState(f),
    raws = f.state.rawRequests
  // A due capture on a third channel: both tuners are busy with live TV.
  const recording = due(f, f.channel('rec'), 10)
  const worker = new DvrWorker(f.store)
  t.after(async () => {
    worker.stop()
    await worker.settled()
  })
  await worker.tick()
  await wait(
    () => [...manager.slots.values()].some((s) => s.channel === f.channel('rec')),
    'capture slot',
  )
  const captureSlot = [...manager.slots.values()].find((s) => s.channel === f.channel('rec'))!
  // Exactly one live-only channel stopped: ours (one viewer), not the neighbour's (two).
  assert.equal(manager.sessions.has(lease.id), false)
  assert.equal(manager.sessions.has(nb.id) && manager.sessions.has(nc.id), true)
  assert.ok(transportClosedAt > 0, 'the victim pipeline drained before the capture claimed')
  assert.ok(captureSlot.createdAt >= transportClosedAt)
  assert.equal(manager.slots.size, 2)
  // Only our own device and profile learn why; nothing restarts by itself.
  const heartbeat = await body(
    await handleRequest(f.store, f.request(`tv/session/${lease.id}`, 'POST', {})),
  )
  assert.equal(heartbeat.status, 410)
  assert.equal(heartbeat.code, TUNER_PREEMPTED_CODE)
  assert.match(heartbeat.error!, /recording needed/)
  for (const path of [
    `tv/timeshift/${lease.id}`,
    `tv/stream/${f.channel('live')}?session=${lease.id}&native=master.m3u8`,
  ]) {
    const late = await body(await handleRequest(f.store, f.request(path)))
    assert.equal(late.code, TUNER_PREEMPTED_CODE, path)
  }
  const rewind = await body(
    await handleRequest(f.store, f.request(`tv/timeshift/${lease.id}`, 'POST', { behind: 5 })),
  )
  assert.equal(rewind.code, TUNER_PREEMPTED_CODE, 'a late rewind cannot resurrect the lease')
  // A guessed token from another household or another profile on this device: nothing.
  const guessed = await body(await b(`tv/session/${lease.id}`, 'POST', {}))
  assert.equal(guessed.status, 410)
  assert.equal(guessed.code, undefined)
  assert.doesNotMatch(guessed.error!, /recording/)
  await selectProfile(f.store, f.device, f.child.id)
  const sibling = await body(
    await handleRequest(f.store, f.request(`tv/session/${lease.id}`, 'POST', {}, f.child.id)),
  )
  assert.equal(sibling.code, undefined)
  await selectProfile(f.store, f.device, f.owner.id)
  // The neighbour keeps watching.
  assert.equal((await b(`tv/session/${nb.id}`, 'POST', {})).status, 200)
  // Retry is explicit and is refused while the recording holds the tuner.
  const retry = await handleRequest(
    f.store,
    f.request(`tv/playback/${f.channel('live')}`, 'POST', {}),
  )
  assert.equal(retry.status, 409)
  assert.equal(
    [...manager.sessions.values()].filter((s) => s.identity.device === f.device).length,
    0,
    'no automatic reclaim',
  )

  await wait(() => terminal(f, recording), 'capture end')
  const saved = f.store.one('SELECT * FROM dvr_recordings WHERE id=?', recording)!
  assert.ok(['complete', 'partial'].includes(saved.state), saved.message)
  assert.equal(f.state.rawRequests, raws + 1, 'one fresh ingest for the capture')
  // Current head only: nothing from before the capture window was stored.
  for (const fragment of f.store.all(
    'SELECT f.starts_at FROM dvr_fragments f JOIN dvr_tracks k ON k.id=f.track_id WHERE k.recording_id=?',
    recording,
  ))
    assert.ok(fragment.starts_at == null || fragment.starts_at >= saved.starts_at)
  const masterText = await (
    await handleRequest(f.store, f.request(`recordings/${recording}/master.m3u8`))
  ).text()
  const track = masterText.split('\n').find((l) => l.startsWith('/api/'))!
  const playlist = await (await handleRequest(f.store, f.request(track.slice(5)))).text()
  const fragment = playlist.split('\n').find((l) => l.startsWith('/api/'))!
  const bytes = await handleRequest(f.store, f.request(fragment.slice(5)))
  assert.equal(bytes.status, 200)
  const file = join(f.root, 'captured.ts')
  await writeFile(file, Buffer.from(await bytes.arrayBuffer()))
  // Decodes: at least one video frame from the captured current-head fragment.
  const decoded = await run('ffprobe', [
    '-v',
    'error',
    '-count_frames',
    '-show_entries',
    'stream=codec_type,nb_read_frames',
    '-of',
    'csv=p=0',
    file,
  ])
  const video = decoded.stdout
    .trim()
    .split('\n')
    .map((line) => line.split(','))
    .find(([type]) => type === 'video')
  assert.ok(video && Number(video[1]) > 0, `the captured fragment decodes: ${decoded.stdout}`)
  await run('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'null', '-'])
  // The eviction wrote no viewing history, progress, catalogue or request state.
  assert.equal(protectedState(f), before)
})

test('a running lower-priority capture and a DVR/live shared slot are never stopped; nobody is interrupted', async (t) => {
  const f = await fixture(t, ['low', 'high'], 1)
  await enable(f, 'preempt', 120)
  const worker = new DvrWorker(f.store)
  t.after(async () => {
    worker.stop()
    await worker.settled()
  })
  const low = due(f, f.channel('low'), 30, 10)
  await worker.tick()
  const manager = liveManager(f.store)
  await wait(() => manager.slots.size === 1, 'low capture slot')
  // A live viewer shares the recording's channel.
  const lease = await (
    await handleRequest(f.store, f.request(`tv/playback/${f.channel('low')}`, 'POST', {}))
  ).json()
  assert.ok(lease.id)
  const high = due(f, f.channel('high'), 30, 100)
  await worker.tick()
  await wait(
    () => f.store.one('SELECT retry_at FROM dvr_recordings WHERE id=?', high)!.retry_at > 0,
    'high-priority busy refusal',
  )
  const refused = f.store.one('SELECT state,message FROM dvr_recordings WHERE id=?', high)!
  assert.equal(refused.state, 'scheduled')
  assert.match(refused.message, /tuners are busy/)
  assert.equal(f.store.one('SELECT state FROM dvr_recordings WHERE id=?', low)!.state, 'recording')
  assert.equal(manager.stopped.size, 0, 'nobody was stopped')
  assert.equal(
    (await handleRequest(f.store, f.request(`tv/session/${lease.id}`, 'POST', {}))).status,
    200,
  )
  f.store.run("UPDATE dvr_recordings SET state='cancelled' WHERE id IN (?,?)", low, high)
  worker.interrupt(low)
})

/** A provider origin whose media response is held open after one chunk. */
async function heldProvider(t: TestContext) {
  const state = {
    held: null as ServerResponse | null,
    closedAt: 0,
    captureAt: 0,
    onClose: null as null | (() => void),
  }
  const server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://held')
    if (u.pathname === '/movie.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' })
      res.write(Buffer.alloc(4096, 1))
      state.held = res
      res.once('close', () => {
        state.closedAt = Date.now()
        state.onClose?.()
      })
      return
    }
    if (u.pathname === '/capture.ts') {
      state.captureAt ||= Date.now()
      res.writeHead(200, { 'Content-Type': 'video/mp2t' })
      res.end(media)
      return
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  })
  return { state, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
}

test('a held provider response is torn down before the capture opens its provider', async (t) => {
  const provider = await heldProvider(t)
  const f = await fixture(
    t,
    [],
    1,
    `\n#EXTINF:-1 tvg-id="movie",movie channel\n${provider.origin}/movie.mp4\n#EXTINF:-1 tvg-id="cap",cap channel\n${provider.origin}/capture.ts`,
  )
  f.store.options.iptvAllowedOrigins = [provider.origin]
  await refreshTv(f.store, true)
  for (const name of ['movie', 'cap']) classifyChannel(f.store, f.owner, f.channel(name), 6)
  await enable(f, 'preempt', 120)
  // A legacy implicit viewer streams the provider's own media response.
  const watching = await handleRequest(f.store, f.request(`tv/stream/${f.channel('movie')}`))
  assert.equal(watching.status, 200)
  assert.equal(watching.headers.get('Content-Type'), 'video/mp4')
  await wait(() => !!provider.state.held, 'held provider response')
  const manager = liveManager(f.store)
  const victim = [...manager.slots.values()][0]
  assert.equal(victim.reads?.size, 1, 'the streamed body is an owned read of the slot')
  const recording = due(f, f.channel('cap'), 8)
  const worker = new DvrWorker(f.store)
  t.after(async () => {
    worker.stop()
    await worker.settled()
  })
  await worker.tick()
  await wait(() => terminal(f, recording), 'capture end')
  assert.ok(provider.state.closedAt > 0, 'the held upstream response was closed')
  assert.ok(
    provider.state.captureAt >= provider.state.closedAt,
    'the capture opened its provider only after the victim response settled',
  )
  assert.equal(
    [...manager.sessions.values()].some((s) => s.implicit),
    false,
  )
  await watching.body?.cancel().catch(() => {})
  const row = f.store.one('SELECT state,message FROM dvr_recordings WHERE id=?', recording)!
  assert.ok(['complete', 'partial'].includes(row.state), row.message)
})

for (const change of ['permission', 'guide', 'source'] as const)
  test(`owner, guide and source are rechecked after the victim's cleanup wait (${change})`, async (t) => {
    const provider = await heldProvider(t)
    const f = await fixture(
      t,
      ['live'],
      1,
      `\n#EXTINF:-1 tvg-id="cap",cap channel\n${provider.origin}/capture.ts`,
    )
    f.store.options.iptvAllowedOrigins = [provider.origin]
    await refreshTv(f.store, true)
    classifyChannel(f.store, f.owner, f.channel('cap'), 6)
    await enable(f, 'preempt', 120)
    const lease = await (
      await handleRequest(f.store, f.request(`tv/playback/${f.channel('live')}`, 'POST', {}))
    ).json()
    assert.equal(
      (
        await handleRequest(
          f.store,
          f.request(`tv/stream/${f.channel('live')}?session=${lease.id}&native=master.m3u8`),
        )
      ).status,
      200,
    )
    const manager = liveManager(f.store)
    const transport = manager.sessions.get(lease.id)!.slot.transport!
    // Hold the victim's real pipeline cleanup until the change is made.
    let resume!: () => void
    const gate = new Promise<void>((r) => (resume = r))
    let closing = false
    const close = transport.close.bind(transport)
    transport.close = async () => {
      closing = true
      await gate
      await close()
    }
    const recording = due(f, f.channel('cap'), 8)
    const worker = new DvrWorker(f.store)
    t.after(async () => {
      resume()
      worker.stop()
      await worker.settled()
    })
    await worker.tick()
    await wait(() => closing, 'victim cleanup in progress')
    assert.equal(manager.holds.size, 1, 'the capture holds its capacity while it waits')
    if (change === 'permission')
      f.store.run('UPDATE accounts SET can_record=0 WHERE id=?', f.owner.accountId)
    else if (change === 'guide')
      f.store.run(
        "INSERT INTO dvr_recording_guide_policy (recording_id,rule_id,policy,programme_id,namespace,created_at) VALUES (?,'rule','guide-new-only','changed','ns',0)",
        recording,
      )
    else f.store.options.iptvVideoMode = 'copy'
    resume()
    await wait(() => terminal(f, recording), 'refused capture')
    const row = f.store.one('SELECT state,message FROM dvr_recordings WHERE id=?', recording)!
    assert.equal(row.state, change === 'source' ? 'failed' : 'blocked', row.message)
    assert.equal(provider.state.captureAt, 0, 'no provider open after a failed recheck')
    assert.equal(manager.holds.size, 0)
    assert.equal(manager.slots.size, 0, 'nothing is left charged')
  })
