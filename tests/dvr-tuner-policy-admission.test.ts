/**
 * Tuner policy admission (docs/dvr-tuner-policy.md) through the production
 * handler, real SQLite and the loopback IPTV fixture: headroom reservation for
 * every new-slot path, fresh eligibility, bounded incomplete input and the
 * serialized capture admission/hold/read-fence semantics of the live manager.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { DvrWorker } from '../src/server/dvr.ts'
import { id } from '../src/server/store.ts'
import {
  classifyChannel,
  recordingConfigurationKey,
  recordingSourceKey,
  refreshTv,
} from '../src/server/tv.ts'
import { capturePurpose, liveManager, type LiveIdentity } from '../src/server/tv-sessions.ts'
import {
  incompleteRefusal,
  reservationRefusal,
  TUNER_POLICY_CAPTURE_LIMIT,
} from '../src/server/dvr-tuner-policy.ts'
import type { TunerPolicyPreview } from '../src/lib/dvr-tuner-policy.ts'
import type { DvrPlan } from '../src/lib/dvr-plan.ts'

type Fixture = Awaited<ReturnType<typeof tvFixture>>
async function fixture(t: TestContext, tuners = 1) {
  const f = await tvFixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.store.options.iptvTuners = tuners
  f.state.playlist = ['rec', 'live', 'other', 'spare']
    .map(
      (name) =>
        `#EXTINF:-1 tvg-id="guide-${name}",${name} channel\n${f.origin}/master.m3u8?channel=${name}`,
    )
    .reduce((all, line) => `${all}\n${line}`, '#EXTM3U')
  await refreshTv(f.store, true)
  const channels = Object.fromEntries(
    f.store
      .all('SELECT id,name FROM tv_channels WHERE present=1 AND sample=0')
      .map((c) => [String(c.name).split(' ')[0], String(c.id)]),
  ) as Record<'rec' | 'live' | 'other' | 'spare', string>
  for (const channel of Object.values(channels)) classifyChannel(f.store, f.owner, channel, 6)
  return { ...f, channels }
}
/** A scheduled capture row exactly as scheduleRecording stores it. */
function capture(
  f: Fixture,
  channel: string,
  startsAt: number,
  endsAt: number,
  extra: { priority?: number; profile?: string; source?: string; state?: string } = {},
) {
  const recording = id(),
    now = Date.now()
  f.store.run(
    'INSERT INTO dvr_recordings (id,profile_id,channel_id,title,description,starts_at,ends_at,age_rating,source_key,state,lease_until,created_at,updated_at,priority) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    recording,
    extra.profile ?? f.owner.id,
    channel,
    'Synthetic capture',
    'Synthetic',
    startsAt,
    endsAt,
    6,
    extra.source ?? recordingConfigurationKey(f.store, channel),
    extra.state ?? 'scheduled',
    extra.state === 'recording' ? now + 30000 : 0,
    now,
    now,
    extra.priority ?? 50,
  )
  return recording
}
async function enable(f: Fixture, mode: 'reserve' | 'preempt', leadSeconds = 120) {
  const status = await (await handleRequest(f.store, f.request('manage/tuner-policy'))).json()
  const response = await handleRequest(
    f.store,
    f.request('manage/tuner-policy/previews', 'POST', {
      mode,
      leadSeconds,
      expectedRevision: status.policy.revision,
    }),
  )
  assert.equal(response.status, 201, await response.clone().text())
  const preview = (await response.json()) as TunerPolicyPreview
  const confirmed = await handleRequest(
    f.store,
    f.request(`manage/tuner-policy/previews/${preview.id}/confirm`, 'POST', {
      digest: preview.digest,
      acknowledge: true,
    }),
  )
  assert.equal(confirmed.status, 200)
  return preview
}
const providerOpens = (f: Fixture) => f.state.requests.filter((p) => p.includes('master')).length
async function open(f: Fixture, channel: string) {
  return handleRequest(f.store, f.request(`tv/playback/${channel}`, 'POST', {}))
}
async function release(f: Fixture, response: Response) {
  const lease = await response.json()
  assert.equal(
    (await handleRequest(f.store, f.request(`tv/session/${lease.id}`, 'DELETE', {}))).status,
    200,
  )
}
const refusal = async (response: Response) => {
  assert.equal(response.status, 409)
  return ((await response.json()) as { error: string }).error
}

test('an unconfigured recordings archive never reserves tuners for leftover schedules', async (t) => {
  const f = await fixture(t)
  const recording = capture(f, f.channels.rec, Date.now() - 1000, Date.now() + 600000)
  await enable(f, 'reserve')
  assert.equal(
    (await open(f, f.channels.live)).status,
    409,
    'control: the configured recording reserves headroom',
  )
  delete f.store.options.recordingsRoot
  const before = JSON.stringify(
    [
      'titles',
      'files',
      'progress',
      'viewing_sessions',
      'interests',
      'request_events',
      'dvr_recordings',
    ].map((table) => f.store.all(`SELECT * FROM ${table} ORDER BY rowid`)),
  )
  const worker = new DvrWorker(f.store)
  t.after(async () => {
    worker.stop()
    await worker.settled()
  })
  await worker.tick()
  assert.equal(
    f.store.one('SELECT state FROM dvr_recordings WHERE id=?', recording)!.state,
    'scheduled',
  )
  const recordings = await (await handleRequest(f.store, f.request('recordings'))).json()
  assert.equal(recordings.configured, false)
  const live = await open(f, f.channels.live)
  assert.equal(live.status, 200, 'an impossible leftover schedule does not reserve a tuner')
  await release(f, live)
  const head = await handleRequest(f.store, f.request(`tv/stream/${f.channels.live}`, 'HEAD'))
  assert.equal(head.status, 200, 'implicit HEAD admission follows the same eligibility')
  await head.body?.cancel()
  assert.equal(
    JSON.stringify(
      [
        'titles',
        'files',
        'progress',
        'viewing_sessions',
        'interests',
        'request_events',
        'dvr_recordings',
      ].map((table) => f.store.all(`SELECT * FROM ${table} ORDER BY rowid`)),
    ),
    before,
  )
})

test('the default shares tuners exactly as before; reserve refuses only a worsening new live slot on every path', async (t) => {
  const f = await fixture(t)
  const soon = capture(f, f.channels.rec, Date.now() + 60000, Date.now() + 600000, {
    priority: 100,
  })
  // Default (share): the saved legacy behaviour, unchanged.
  let live = await open(f, f.channels.live)
  assert.equal(live.status, 200)
  await release(f, live)

  await enable(f, 'reserve', 120)
  const opens = providerOpens(f)
  // Explicit, implicit (legacy/query) and HEAD new-slot paths obey the same gate.
  assert.equal(await refusal(await open(f, f.channels.live)), reservationRefusal)
  for (const method of ['GET', 'HEAD']) {
    const implicit = await handleRequest(f.store, f.request(`tv/stream/${f.channels.live}`, method))
    assert.equal(implicit.status, 409, method)
    if (method === 'GET') assert.equal((await implicit.json()).error, reservationRefusal)
  }
  assert.ok(
    [403, 409].includes(
      (await handleRequest(f.store, f.request(`tv/stream/${f.channels.live}?native=master.m3u8`)))
        .status,
    ),
    'a native resource never opens a new slot without its own lease',
  )
  assert.equal(
    (await handleRequest(f.store, f.request(`tv/stream/${f.channels.live}?session=${id()}`)))
      .status,
    410,
    'a guessed lease reveals nothing and opens nothing',
  )
  assert.equal(providerOpens(f), opens, 'refusals precede any provider open')
  assert.equal(liveManager(f.store).slots.size, 0)

  // The capture's own channel can be watched: sharing never delays it.
  const shared = await open(f, f.channels.rec)
  assert.equal(shared.status, 200)
  const lease = await shared.clone().json()
  // A second viewer attaches to the existing channel even though the limit is full.
  f.store.options.iptvTuners = 1
  const second = await handleRequest(f.store, f.request(`tv/stream/${f.channels.rec}`))
  assert.equal(second.status, 200, 'implicit attach to an existing channel')
  await second.body?.cancel()
  // The resource token path for an existing lease is not a new slot.
  const root = await handleRequest(
    f.store,
    f.request(`tv/stream/${f.channels.rec}?session=${lease.id}`),
  )
  assert.equal(root.status, 200)
  const variant = (await root.text()).split('\n').find((l) => l.startsWith('/api/'))!
  assert.equal((await handleRequest(f.store, f.request(variant.slice(5)))).status, 200)
  await release(f, shared)
  // The implicit viewer would otherwise hold the tuner until its 45 s expiry.
  for (const s of [...liveManager(f.store).sessions.values()]) liveManager(f.store).release(s.id)
  await Promise.all([...liveManager(f.store).slots.values()].map((s) => s.closing))

  // Outside the lead window, nothing is reserved.
  f.store.run('UPDATE dvr_recordings SET starts_at=? WHERE id=?', Date.now() + 600000, soon)
  live = await open(f, f.channels.live)
  assert.equal(live.status, 200)
  await release(f, live)
  f.store.run('UPDATE dvr_recordings SET starts_at=? WHERE id=?', Date.now() + 60000, soon)
  assert.equal(await refusal(await open(f, f.channels.live)), reservationRefusal)

  // The forecast shows the policy, still without promising a capture.
  const plan = (await (
    await handleRequest(f.store, f.request('recordings/plan'))
  ).json()) as DvrPlan
  assert.deepEqual(plan.tunerPolicy, { mode: 'reserve', state: 'on', leadSeconds: 120 })
})

test('only currently eligible captures reserve: owner, permission, access, source binding, guide and native identity', async (t) => {
  const f = await fixture(t)
  await enable(f, 'reserve', 120)
  const soon = () => [Date.now() + 30000, Date.now() + 900000] as const
  const cases: [string, (recording: string) => void, () => void][] = [
    [
      'recording permission removed',
      () => f.store.run('UPDATE accounts SET can_record=0 WHERE id=?', f.owner.accountId),
      () => f.store.run('UPDATE accounts SET can_record=1 WHERE id=?', f.owner.accountId),
    ],
    [
      'owner disabled',
      () => f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id),
      () => f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', f.child.id),
    ],
    [
      'stale source binding',
      (r) => f.store.run("UPDATE dvr_recordings SET source_key='stale-binding' WHERE id=?", r),
      () => {},
    ],
    [
      'guide new-only snapshot no longer matches',
      (r) =>
        f.store.run(
          "INSERT INTO dvr_recording_guide_policy (recording_id,rule_id,policy,programme_id,namespace,created_at) VALUES (?,'rule','guide-new-only','gone','ns',0)",
          r,
        ),
      () => {},
    ],
    [
      'owner may not watch the channel',
      () => classifyChannel(f.store, f.owner, f.channels.rec, 18),
      () => classifyChannel(f.store, f.owner, f.channels.rec, 6),
    ],
  ]
  for (const [name, spoil, restore] of cases) {
    const profile =
      name === 'owner disabled' || name.startsWith('owner may') ? f.child.id : f.owner.id
    const recording = capture(f, f.channels.rec, ...soon(), { priority: 100, profile })
    if (profile === f.child.id)
      f.store.run('UPDATE profiles SET can_record=1 WHERE id=?', f.child.id)
    // Eligible first: it reserves.
    assert.equal(await refusal(await open(f, f.channels.live)), reservationRefusal, name)
    spoil(recording)
    const live = await open(f, f.channels.live)
    assert.equal(live.status, 200, `${name} reserves nothing`)
    await release(f, live)
    restore()
    f.store.run("UPDATE dvr_recordings SET state='cancelled' WHERE id=?", recording)
  }
})

test('lead time, due retries, already-impossible captures and incomplete input are honest', async (t) => {
  const f = await fixture(t, 2)
  await enable(f, 'reserve', 0)
  // Lead 0: an upcoming capture is not protected ahead of time…
  const later = capture(f, f.channels.rec, Date.now() + 30000, Date.now() + 600000)
  const a = await open(f, f.channels.live)
  assert.equal(a.status, 200)
  // …but a due one (here retrying after a busy refusal) is.
  f.store.run(
    'UPDATE dvr_recordings SET starts_at=?,retry_at=? WHERE id=?',
    Date.now() - 5000,
    Date.now() - 1,
    later,
  )
  assert.equal(await refusal(await open(f, f.channels.other)), reservationRefusal)
  // Already impossible: every tuner is held by live slots with no promised
  // release, so the capture cannot start in its window; another live slot on
  // the capture's own channel… is a share and never delays it.
  const b = await open(f, f.channels.rec)
  assert.equal(b.status, 200)
  await release(f, b)
  await release(f, a)
  f.store.run("UPDATE dvr_recordings SET state='cancelled' WHERE id=?", later)

  // Bounded workload: the maximum fresh set (every row fully rechecked) is one
  // short synchronous decision; heartbeat timers keep running around it.
  f.store.transaction(() => {
    for (let i = 0; i < TUNER_POLICY_CAPTURE_LIMIT; i++)
      capture(
        f,
        i % 2 ? f.channels.rec : f.channels.other,
        // Due (lead 0 here) and retry-eligible, all fully rechecked.
        Date.now() - 1000 - i,
        Date.now() + 600000 + i,
        { priority: i % 101 },
      )
  })
  let ticks = 0
  const heartbeat = setInterval(() => ticks++, 5)
  heartbeat.unref()
  try {
    const started = performance.now()
    assert.equal(await refusal(await open(f, f.channels.live)), reservationRefusal)
    const elapsed = performance.now() - started
    await new Promise((r) => setTimeout(r, 30))
    t.diagnostic(
      `${TUNER_POLICY_CAPTURE_LIMIT} eligible captures: admission ${elapsed.toFixed(1)} ms`,
    )
    assert.ok(elapsed < 1000, `admission stays bounded (${elapsed} ms)`)
    assert.ok(ticks > 0, 'timers run around the decision')
  } finally {
    clearInterval(heartbeat)
  }
  f.store.run("UPDATE dvr_recordings SET state='cancelled'")

  // Bounded input: more captures than can be evaluated never admits silently.
  f.store.transaction(() => {
    for (let i = 0; i <= TUNER_POLICY_CAPTURE_LIMIT; i++)
      capture(f, f.channels.rec, Date.now() - 1000, Date.now() + 600000)
  })
  assert.equal(await refusal(await open(f, f.channels.live)), incompleteRefusal)
  const status = await (await handleRequest(f.store, f.request('manage/tuner-policy'))).json()
  assert.equal(status.impact.complete, false)
})

test('an already impossible capture never blocks live TV: a full provider group cannot be helped', async (t) => {
  const f = await fixture(t, 2)
  // A second provider origin with its own one-channel budget.
  const server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://grouped')
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    if (u.pathname === '/master.m3u8')
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n/media.m3u8')
    else res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n/segment.ts\n#EXT-X-ENDLIST')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise<void>((r) => server.close(() => r())))
  const grouped = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  f.store.options.iptvAllowedOrigins = [grouped]
  f.store.options.iptvTunerGroups = JSON.stringify([
    { id: 'grouped', name: 'Grouped provider', origins: [grouped], tuners: 1 },
  ])
  f.state.playlist += `\n#EXTINF:-1 tvg-id="g1",g1 channel\n${grouped}/master.m3u8?c=1\n#EXTINF:-1 tvg-id="g2",g2 channel\n${grouped}/master.m3u8?c=2`
  await refreshTv(f.store, true)
  const g = (name: string) =>
    String(f.store.one('SELECT id FROM tv_channels WHERE name=?', `${name} channel`)!.id)
  for (const name of ['g1', 'g2']) classifyChannel(f.store, f.owner, g(name), 6)
  await enable(f, 'reserve', 120)
  // A protected running capture holds the group's only tuner past the window.
  const manager = liveManager(f.store)
  const running = capture(f, g('g1'), Date.now() - 1000, Date.now() + 3600000, {
    state: 'recording',
  })
  const held = manager.claim(
    {
      channel: g('g1'),
      profile: f.owner.id,
      device: 'capture-running',
      source: recordingSourceKey(f.store, g('g1')),
      group: 'grouped',
    },
    () => {},
    false,
    { capture: capturePurpose(running, Date.now() + 3600000) },
  )
  // The imminent grouped capture is impossible; unrelated live TV is admitted.
  capture(f, g('g2'), Date.now() + 10000, Date.now() + 120000, { priority: 100 })
  const live = await open(f, f.channels.live)
  assert.equal(live.status, 200, 'no pointless reservation for an impossible capture')
  await release(f, live)
  // A possible capture on the unmatched origin still reserves the global tuner.
  const possible = capture(f, f.channels.rec, Date.now() + 10000, Date.now() + 120000)
  assert.equal(await refusal(await open(f, f.channels.live)), reservationRefusal)
  f.store.run("UPDATE dvr_recordings SET state='cancelled' WHERE id=?", possible)
  manager.release(held.id)
})

/** Live manager seam: identities and an always-valid check, as tv.ts builds them. */
function identity(f: Fixture, channel: string, device: string): LiveIdentity {
  return {
    channel,
    profile: f.owner.id,
    device,
    source: recordingSourceKey(f.store, channel),
    group: null,
  }
}
const lease = (
  over: Partial<{ verify: () => void; preempt: () => boolean; signal: AbortSignal }> = {},
) => ({
  verify: () => {},
  preempt: () => true,
  signal: new AbortController().signal,
  ...over,
})

test('capture admissions are serialized, hold their capacity through real cleanup and stop exactly the needed live slots', async (t) => {
  const f = await fixture(t, 2)
  const manager = liveManager(f.store)
  // Two live-only channels: one viewer on live, two on other.
  const a = manager.claim(identity(f, f.channels.live, 'viewer-a'), () => {})
  manager.claim(identity(f, f.channels.other, 'viewer-b'), () => {})
  manager.claim(identity(f, f.channels.other, 'viewer-c'), () => {})
  // An owned provider read of the victim that ignores abort for a while.
  let finishRead!: () => void
  const held = manager.fenceRead(a.slot, () => new Promise<void>((r) => (finishRead = r)))
  const first = manager.admitCapture(
    identity(f, f.channels.rec, 'capture-1'),
    () => {},
    capturePurpose('capture-1', Date.now() + 60000),
    lease(),
  )
  // A second capture of the same channel queues behind and then shares.
  const second = manager.admitCapture(
    identity(f, f.channels.rec, 'capture-2'),
    () => {},
    capturePurpose('capture-2', Date.now() + 60000),
    lease(),
  )
  await new Promise((r) => setTimeout(r, 30))
  // Exactly one victim, the one with fewer viewers; still charged while its read runs.
  assert.equal(manager.sessions.has(a.id), false)
  assert.equal(manager.slots.get(a.slot.key)?.closing instanceof Promise, true)
  assert.equal(manager.slots.size, 2)
  assert.equal(manager.holds.size, 1)
  // The private reason belongs to that viewer only.
  assert.throws(() => manager.preempted(a.id, f.owner.id, 'viewer-a'), {
    status: 410,
    code: 'tuner-preempted',
  })
  assert.doesNotThrow(() => manager.preempted(a.id, f.owner.id, 'another-device'))
  assert.doesNotThrow(() => manager.preempted(a.id, f.child.id, 'viewer-a'))
  // A racing new live viewer cannot take the capacity being freed: the
  // closing victim stays charged and the pending capture holds its slot.
  assert.throws(() => manager.claim(identity(f, f.channels.spare, 'viewer-d'), () => {}), {
    status: 409,
  })
  const snapshot = manager.tunerSnapshot()
  assert.equal(snapshot.slots.length, 3)
  assert.deepEqual(
    snapshot.slots.map((s) => [s.protected, s.closing, s.viewers]).sort(),
    [
      [false, false, 2],
      [false, true, 0],
      [true, false, 0],
    ].sort(),
  )
  finishRead()
  await held
  const [one, two] = await Promise.all([first, second])
  assert.equal(one.slot, two.slot, 'the second admission shares the first capture')
  assert.equal(manager.holds.size, 0)
  assert.equal(manager.slots.size, 2)
  assert.equal(manager.stopped.size, 1, 'nobody else was stopped')
  assert.equal(manager.sessions.size, 4)
  for (const s of [one, two]) manager.release(s.id)
  for (const s of [...manager.sessions.values()]) manager.release(s.id)
  await Promise.all([...manager.slots.values()].map((s) => s.closing))
})

test('a pending capture hold is charged against every new independent slot', async (t) => {
  const f = await fixture(t, 1)
  const manager = liveManager(f.store)
  const source = recordingSourceKey(f.store, f.channels.rec)
  manager.holds.set('hold', {
    id: 'hold',
    key: `${source}:${f.channels.rec}`,
    channel: f.channels.rec,
    source,
    group: null,
  })
  assert.throws(() => manager.claim(identity(f, f.channels.live, 'viewer'), () => {}), {
    status: 409,
  })
  // The held channel itself is a share, not another tuner.
  const same = manager.claim(identity(f, f.channels.rec, 'viewer'), () => {})
  manager.release(same.id)
  manager.holds.delete('hold')
  manager.release(manager.claim(identity(f, f.channels.live, 'viewer'), () => {}).id)
})

test('protected and shared captures are never victims; an impossible admission interrupts nobody', async (t) => {
  const f = await fixture(t, 1)
  const manager = liveManager(f.store)
  // A lower-priority capture shares its slot with a live viewer.
  const low = manager.claim(identity(f, f.channels.live, 'capture-low'), () => {}, false, {
    capture: capturePurpose('low', Date.now() + 60000),
  })
  const viewer = manager.claim(identity(f, f.channels.live, 'viewer'), () => {})
  // The shared slot is protected occupancy for the planner (a live viewer too).
  assert.deepEqual(
    manager.tunerSnapshot().slots.map((s) => [s.protected, s.viewers, s.releasesAt]),
    [[true, 1, null]],
  )
  await assert.rejects(
    manager.admitCapture(
      identity(f, f.channels.rec, 'capture-high'),
      () => {},
      capturePurpose('high', Date.now() + 60000),
      lease(),
    ),
    { status: 409, message: /tuners are busy/ },
  )
  assert.equal(manager.sessions.has(low.id), true)
  assert.equal(manager.sessions.has(viewer.id), true)
  assert.equal(manager.stopped.size, 0)
  assert.equal(manager.holds.size, 0)
  manager.release(low.id)
  manager.release(viewer.id)
})

test('changed rights, policy or cancellation during a cleanup wait settle the admission without further stops', async (t) => {
  const f = await fixture(t, 2)
  const manager = liveManager(f.store)
  // Policy off during the wait: the already-freed tuner may be used, but no
  // further viewer is stopped. Lost rights or cancellation refuse the capture.
  const scenarios: [
    string,
    (gate: { allowed: boolean; preempt: boolean; abort: AbortController }) => void,
    RegExp | null,
  ][] = [
    ['permission lost', (g) => (g.allowed = false), /Recording is disabled/],
    ['policy turned off', (g) => (g.preempt = false), null],
    ['capture cancelled', (g) => g.abort.abort(), /Recording stopped/],
  ]
  for (const [name, change, error] of scenarios) {
    const v1 = manager.claim(identity(f, f.channels.live, `${name}-1`), () => {})
    const v2 = manager.claim(identity(f, f.channels.other, `${name}-2`), () => {})
    // Two viewers: the single-viewer channel is the deterministic victim.
    const v3 = manager.claim(identity(f, f.channels.other, `${name}-3`), () => {})
    let finish!: () => void
    void manager.fenceRead(v1.slot, () => new Promise<void>((r) => (finish = r)))
    const gate = { allowed: true, preempt: true, abort: new AbortController() }
    const pending = manager.admitCapture(
      identity(f, f.channels.rec, `${name}-capture`),
      () => {},
      capturePurpose(`${name}-capture`, Date.now() + 60000),
      lease({
        verify: () => {
          if (!gate.allowed)
            throw Object.assign(new Error('Recording is disabled for this profile or household.'), {
              status: 403,
            })
        },
        preempt: () => gate.preempt,
        signal: gate.abort.signal,
      }),
    )
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(manager.sessions.has(v1.id), false, `${name}: the planned victim stopped`)
    // The victim's cleanup is still running; capacity stays held.
    assert.equal(manager.holds.size, 1)
    change(gate)
    // A cancelled capture stops waiting at once; the others wait for cleanup.
    finish()
    if (error) await assert.rejects(pending, error, name)
    else manager.release((await pending).id)
    assert.equal(manager.holds.size, 0, `${name}: the hold is released`)
    assert.equal(manager.sessions.has(v2.id), true, `${name}: no further viewer stopped`)
    manager.release(v2.id)
    manager.release(v3.id)
    await Promise.all([...manager.slots.values()].map((s) => s.closing))
    assert.equal(manager.slots.size, 0)
  }
})
