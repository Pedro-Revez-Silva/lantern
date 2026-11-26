/**
 * Process-local operational metrics: registry semantics, actual BackgroundWorker
 * attempts and side-effect-free owner gauges. Real Store, synthetic fixtures,
 * deterministic clocks; assertions compare small facts only.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../src/server/store.ts'
import { BackgroundWorker, configureAutomation, startBackgroundJobs } from '../src/server/jobs.ts'
import {
  observeAttempt,
  operationalMetrics,
  startOperationalMetrics,
} from '../src/server/operational-metrics.ts'
import { OPERATIONAL_METRICS_LIMITS as L } from '../src/lib/operational-metrics.ts'
import { liveManager, peekLiveAggregate } from '../src/server/tv-sessions.ts'
import { LiveCache } from '../src/server/tv-transport.ts'
import { peekPlaybackAggregate, playbackStats } from '../src/server/playback.ts'
import { PlaybackCache } from '../src/server/playback-cache.ts'
import { household, scratch } from './helpers/job-retention.ts'
import { manualClock, stateDigest } from './helpers/operational-metrics.ts'

const ADMIN_SETTINGS = {
  acquisition: true,
  library: true,
  iptv: true,
  searchMinutes: 30,
  libraryMinutes: 60,
  iptvMinutes: 360,
}

test('window, latency, retry share, ring truncation and coverage use the monotonic clock', (t) => {
  const store = new Store(':memory:', { demo: false })
  t.after(() => store.close())
  const clock = manualClock()
  startOperationalMetrics(store, { clock, timer: false })
  let m = operationalMetrics(store)
  assert.equal(m.observation.state, 'observing')
  assert.equal(m.jobs.window.finished, 0)
  assert.equal(m.jobs.window.retryShare, null, 'no invented zero rate')
  assert.equal(m.jobs.window.duration, null, 'no invented zero latency')
  assert.equal(m.timeline.length, 1, 'a baseline sample at start')

  // Durations come from begin/end on the monotonic clock, never from updated_at.
  for (const [ms, outcome] of [
    [100, 'waiting'],
    [300, 'completed'],
    [900, 'retry'],
    [200, 'review'],
  ] as const) {
    const o = observeAttempt(store, 'library', false)
    clock.advance(ms)
    o.end(outcome)
    o.end('lost') // counted at most once
  }
  const inflight = observeAttempt(store, 'iptv', true)
  clock.advance(5000)
  m = operationalMetrics(store)
  const library = m.jobs.kinds.find((k) => k.kind === 'library')!
  assert.equal(library.window.finished, 4)
  assert.equal(library.window.outcomes.lost, 0)
  assert.equal(library.window.retryShare, 0.25)
  assert.deepEqual(library.window.duration, { count: 4, p50Ms: 200, p95Ms: 900, maxMs: 900 })
  const iptv = m.jobs.kinds.find((k) => k.kind === 'iptv')!
  assert.equal(iptv.inFlight, 1)
  assert.equal(iptv.oldestInFlightMs, 5000)
  assert.equal(iptv.sinceStart.recoveredLeases, 1)
  assert.equal(iptv.window.duration, null)
  inflight.end('lost')
  observeAttempt(store, 'mystery-kind', false).end('completed')
  m = operationalMetrics(store)
  assert.equal(m.observation.unclassifiedAttempts, 1)
  assert.equal(m.jobs.window.finished, 5)

  // Older than the window: gone from rates, kept in exact since-start counters.
  clock.advance(L.windowMs + 1)
  m = operationalMetrics(store)
  assert.equal(m.jobs.window.finished, 0)
  assert.equal(m.jobs.window.duration, null)
  assert.equal(m.jobs.kinds.find((k) => k.kind === 'library')!.sinceStart.finished, 4)

  // Ring overflow inside the window is reported as truncated coverage.
  for (let i = 0; i < L.attemptCapacity + 88; i++) {
    const o = observeAttempt(store, 'acquire', false)
    clock.advance(1)
    o.end('waiting')
  }
  m = operationalMetrics(store)
  assert.equal(m.jobs.window.finished, L.attemptCapacity)
  assert.equal(m.observation.window.truncated, true)
  assert.ok(m.observation.window.coveredMs < L.windowMs)
  assert.equal(m.jobs.kinds.find((k) => k.kind === 'acquire')!.sinceStart.finished, 600)
})

test('sampler records gaps without backfilling, stays bounded and reading changes nothing', (t) => {
  const store = new Store(':memory:', { demo: false })
  t.after(() => store.close())
  const clock = manualClock()
  const registry = startOperationalMetrics(store, { clock, timer: false })!
  clock.advance(L.sampleIntervalMs)
  registry.sample()
  clock.advance(L.sampleIntervalMs * 3 + 5000) // two ticks missed
  registry.sample()
  let m = operationalMetrics(store)
  assert.deepEqual(
    m.timeline.map((s) => [s.intervalMs, s.missedBefore]),
    [
      [0, 0],
      [30000, 0],
      [95000, 2],
    ],
  )
  assert.equal(m.observation.missedSamples, 2)
  assert.equal(m.observation.samplesTaken, 3)
  const finished = observeAttempt(store, 'library', false)
  finished.end('retry')
  clock.advance(L.sampleIntervalMs)
  registry.sample()
  m = operationalMetrics(store)
  assert.deepEqual(
    [m.timeline.at(-1)!.attemptsFinished, m.timeline.at(-1)!.attemptsRetry],
    [1, 1],
    'per-sample deltas',
  )
  for (let i = 0; i < 100; i++) {
    clock.advance(L.sampleIntervalMs)
    registry.sample()
  }
  const a = JSON.stringify({ ...operationalMetrics(store), generatedAt: 0 })
  const b = JSON.stringify({ ...operationalMetrics(store), generatedAt: 0 })
  assert.equal(a, b, 'reading does not change history or counters')
  m = JSON.parse(a)
  assert.equal(m.timeline.length, L.timelineSamples)
  assert.equal(m.observation.samplesTaken, 104)
  assert.ok(Buffer.byteLength(a) < L.maxResponseBytes)
})

test('timer is unref’d, started once per Store, disposed on close and reset on restart', async (t) => {
  const root = await scratch(t, 'operational-metrics-')
  const path = join(root, 'lantern.sqlite')
  const first = new Store(path, { demo: false })
  const registry = startOperationalMetrics(first)!
  assert.equal(registry.timerState, 'unref')
  assert.equal(startOperationalMetrics(first), registry, 'once per Store')
  observeAttempt(first, 'library', false).end('completed')
  first.close()
  assert.equal(registry.timerState, 'none', 'disposer cleared the sampler')
  assert.equal(registry.snapshot().observation.state, 'stopped')
  registry.sample()
  assert.equal(registry.snapshot().observation.samplesTaken, 1, 'no samples after close')
  assert.equal(startOperationalMetrics(first), registry, 'a closed Store never restarts metrics')
  // Same database file reopened (restart/restore): memory starts empty.
  const second = new Store(path, { demo: false })
  t.after(() => second.close())
  assert.equal(operationalMetrics(second).observation.state, 'not-started')
  startOperationalMetrics(second, { timer: false })
  const m = operationalMetrics(second)
  assert.equal(m.observation.state, 'observing')
  assert.equal(m.jobs.kinds.find((k) => k.kind === 'library')!.sinceStart.finished, 0)
  // No schema was added: the same objects as a Store that never started metrics.
  const baseline = new Store(':memory:', { demo: false })
  const schema = (s: Store) =>
    s
      .all('SELECT type,name FROM sqlite_master ORDER BY type,name')
      .map((r) => `${r.type}:${r.name}`)
      .join(',')
  assert.equal(schema(second), schema(baseline))
  baseline.close()
})

/** Runs identical worker scenarios; returns job facts plus the worker used. */
async function scenario(t: TestContext, observe: boolean) {
  const h = await household(t)
  const root = await scratch(t, 'operational-metrics-')
  const media = join(root, 'media')
  await mkdir(media)
  const playlist = join(root, 'channels.m3u'),
    guide = join(root, 'guide.xml')
  await writeFile(
    playlist,
    '#EXTM3U\n#EXTINF:-1 tvg-id="one",Fixture\nhttps://stream.example/a.m3u8\n',
  )
  await writeFile(guide, '<tv><programme>broken')
  Object.assign(h.store.options, {
    mediaRoot: media,
    iptvAllowedOrigins: ['https://stream.example'],
  })
  const clock = manualClock()
  clock.step = 7
  if (observe) startOperationalMetrics(h.store, { clock, timer: false })
  configureAutomation(h.store, h.admin, ADMIN_SETTINGS)
  h.store.run(
    "INSERT INTO background_jobs (id,kind,target,signature,updated_at) VALUES ('ghost-job','acquire','ghost','fixture',1)",
  )
  const worker = new BackgroundWorker(h.store)
  t.after(() => worker.stop())
  // Test-only scheduling: make exactly one job due (and claimable) per pass.
  const only = (where: string) => {
    h.store.run(`UPDATE background_jobs SET state='queued' WHERE state='review' AND ${where}`)
    h.store.run(
      `UPDATE background_jobs SET next_at=CASE WHEN ${where} THEN 0 ELSE 9000000000000000 END WHERE state<>'running'`,
    )
  }
  const facts: string[] = []
  const record = (label: string) => {
    for (const r of h.store.all(
      'SELECT kind,state,attempts,message,data,owner IS NOT NULL owned FROM background_jobs ORDER BY kind,target',
    ))
      facts.push(`${label}:${r.kind}:${r.state}:${r.attempts}:${r.owned}:${r.data}:${r.message}`)
    facts.push(
      `${label}:events:${h.store
        .all('SELECT kind FROM background_events ORDER BY rowid')
        .map((e) => e.kind)
        .join(',')}`,
    )
  }
  only("kind='library'")
  await worker.runOnce() // waiting
  record('library')
  only("kind='iptv'")
  await worker.runOnce() // review: no playlist configured (409)
  record('iptv-review')
  h.store.options.iptvPlaylist = playlist
  h.store.options.iptvGuide = guide
  only("kind='iptv'")
  await worker.runOnce() // retry: broken guide
  record('iptv-retry')
  only("id='ghost-job'")
  await worker.runOnce() // review: no approved request remains (409)
  record('acquire-review')
  // Disabled without a new revision: the claimed attempt is interrupted (499 → queued).
  const settings = JSON.parse(
    h.store.one("SELECT value FROM settings WHERE key='automation'")!.value,
  )
  h.store.run(
    "UPDATE settings SET value=? WHERE key='automation'",
    JSON.stringify({ ...settings, acquisition: false }),
  )
  only("id='ghost-job'")
  await worker.runOnce()
  record('acquire-interrupted')
  // A worker stopped mid-attempt writes no outcome: the lease stays for recovery.
  const stopping = new BackgroundWorker(h.store)
  only("kind='library'")
  const pending = stopping.runOnce()
  stopping.stop()
  await pending
  record('library-lost')
  // The expired lease is recovered by the next claim.
  h.store.run("UPDATE background_jobs SET lease_until=0 WHERE kind='library'")
  only("kind='never'")
  await worker.runOnce()
  record('library-recovered')
  return { facts, store: h.store }
}

test('actual BackgroundWorker attempts are observed without altering any job outcome', async (t) => {
  const plain = await scenario(t, false)
  const observed = await scenario(t, true)
  assert.equal(
    observed.facts.join('\n'),
    plain.facts.join('\n'),
    'identical job rows, retry data, messages and events with and without metrics',
  )
  assert.match(plain.facts.join('\n'), /iptv-retry:iptv:retry:2:0/)
  assert.match(plain.facts.join('\n'), /acquire-interrupted:acquire:queued:2:0/)
  assert.match(plain.facts.join('\n'), /library-lost:library:running:2:1/)
  const m = operationalMetrics(observed.store)
  const kind = (k: string) => m.jobs.kinds.find((x) => x.kind === k)!
  assert.deepEqual(
    [kind('library').sinceStart.outcomes, kind('library').sinceStart.recoveredLeases],
    [{ completed: 0, waiting: 2, review: 0, cancelled: 0, interrupted: 0, retry: 0, lost: 1 }, 1],
  )
  assert.deepEqual(kind('iptv').sinceStart.outcomes, {
    completed: 0,
    waiting: 0,
    review: 1,
    cancelled: 0,
    interrupted: 0,
    retry: 1,
    lost: 0,
  })
  assert.deepEqual(
    [kind('acquire').sinceStart.outcomes.review, kind('acquire').sinceStart.outcomes.interrupted],
    [1, 1],
  )
  assert.equal(m.jobs.window.finished, 7)
  assert.equal(m.jobs.window.retryShare, 1 / 7)
  assert.equal(
    m.jobs.kinds.reduce((n, k) => n + k.inFlight, 0),
    0,
    'every attempt ended once',
  )
  assert.equal(m.jobs.window.duration!.count, 7)
  assert.ok(m.jobs.window.duration!.p50Ms > 0)
  // Retention deleting every event does not change runtime rates.
  observed.store.run('DELETE FROM background_events')
  assert.equal(operationalMetrics(observed.store).jobs.window.finished, 7)
})

test('a lease expiring before checkpoint is lost without finalizing; the next claim recovers it', async (t) => {
  const h = await household(t)
  const root = await scratch(t, 'operational-metrics-lease-')
  h.store.options.mediaRoot = join(root, 'media')
  await mkdir(h.store.options.mediaRoot)
  configureAutomation(h.store, h.admin, { ...ADMIN_SETTINGS, acquisition: false, iptv: false })
  const originalNow = Date.now
  let skew = 0,
    armed = false,
    mono = 1000
  const worker = new BackgroundWorker(h.store)
  try {
    Date.now = () => originalNow() + skew
    startOperationalMetrics(h.store, {
      timer: false,
      clock: {
        wall: originalNow,
        monotonic: () => {
          if (armed) {
            armed = false
            skew = 120001
          }
          return mono++
        },
      },
    })
    armed = true
    await worker.runOnce()
    const row = h.store.one(
      "SELECT state,attempts,owner,data FROM background_jobs WHERE kind='library'",
    )!
    assert.equal(row.state, 'running', 'expired owner cannot finalize or requeue')
    assert.equal(row.attempts, 1)
    assert.equal(typeof row.owner, 'string')
    assert.equal(JSON.parse(row.data).failures, undefined, 'expired owner did not write retry data')
    assert.equal(h.store.one("SELECT COUNT(*) n FROM background_events WHERE kind='queued'")!.n, 0)
    let m = operationalMetrics(h.store).jobs.kinds.find((k) => k.kind === 'library')!
    assert.equal(m.sinceStart.outcomes.lost, 1)
    assert.equal(m.sinceStart.outcomes.interrupted, 0)
    assert.equal(m.inFlight, 0)
    // Still past the old lease: the next worker pass must claim it afresh.
    await worker.runOnce()
    m = operationalMetrics(h.store).jobs.kinds.find((k) => k.kind === 'library')!
    assert.equal(m.sinceStart.recoveredLeases, 1)
    assert.equal(m.sinceStart.outcomes.waiting, 1)
    assert.equal(
      h.store.one("SELECT state FROM background_jobs WHERE kind='library'")!.state,
      'waiting',
    )
  } finally {
    Date.now = originalNow
    worker.stop()
  }
})

test('startBackgroundJobs starts the sampler once; metrics reads keep catalogue and personal state', async (t) => {
  const h = await household(t)
  const worker = startBackgroundJobs(h.store)
  assert.equal(startBackgroundJobs(h.store), worker)
  const before = stateDigest(h.store)
  const m = operationalMetrics(h.store)
  assert.equal(m.observation.state, 'observing')
  assert.equal(m.observation.samplesTaken, 1)
  operationalMetrics(h.store)
  assert.equal(stateDigest(h.store), before)
})

test('live gauges peek without creating managers, sweeping leases or touching the cache root', async (t) => {
  const root = await scratch(t, 'operational-metrics-')
  const cacheRoot = join(root, 'iptv-cache')
  const store = new Store(':memory:', { demo: false, iptvTuners: 3, iptvCacheRoot: cacheRoot })
  t.after(() => store.close())
  startOperationalMetrics(store, { clock: manualClock(), timer: false })
  let m = operationalMetrics(store)
  assert.deepEqual(
    [m.live.state, m.live.tunerLimit, m.live.tunersUsed, m.live.cacheLimitBytes],
    ['not-started', 3, 0, null],
  )
  assert.equal(peekLiveAggregate(store), null, 'reading created no live manager')
  assert.equal(existsSync(cacheRoot), false)

  const manager = liveManager(store)
  const identity = { channel: 'c1', source: 's1', profile: 'p1', device: 'd1' }
  const a = manager.claim(identity, () => {})
  manager.claim({ ...identity, profile: 'p2', device: 'd2' }, () => {})
  manager.claim({ ...identity, channel: 'c2' }, () => {})
  m = operationalMetrics(store)
  assert.deepEqual(
    [m.live.state, m.live.tunersUsed, m.live.viewerLeases, m.live.transports.awaiting],
    ['active', 2, 3, 2],
  )
  // An expired lease is reported as held; only the owner's sweep releases it.
  a.last = Date.now() - 60000
  m = operationalMetrics(store)
  assert.equal(m.live.viewerLeases, 3, 'metrics did not sweep')
  assert.equal(manager.sessions.size, 3)
  assert.equal(manager.stats().viewers, 2, 'existing stats contract still sweeps')
  assert.equal(operationalMetrics(store).live.viewerLeases, 2)
  assert.equal(existsSync(cacheRoot), false, 'no live cache was opened by metrics')

  // The live cache reservation budget appears and disappears with allocate/release.
  const cache = new LiveCache(store)
  manager.cache = cache
  const allocation = cache.allocate(16 * 1048576)
  m = operationalMetrics(store)
  assert.deepEqual(
    [m.live.cacheReservedBytes, m.live.cacheLimitBytes],
    [16 * 1048576, cache.maximum],
  )
  cache.release(allocation.key)
  assert.equal(operationalMetrics(store).live.cacheReservedBytes, 0)
  const text = JSON.stringify(operationalMetrics(store))
  for (const leak of ['"c1"', '"c2"', '"s1"', '"p1"', '"d1"', cacheRoot])
    assert.equal(text.includes(leak), false, `leaked ${leak}`)
})

test('VOD gauges peek without creating the cache; queue, reservation, renders and hits are truthful', async (t) => {
  const root = await scratch(t, 'operational-metrics-')
  const cacheRoot = join(root, 'playback-cache')
  const store = new Store(':memory:', {
    demo: false,
    playbackCacheRoot: cacheRoot,
    playbackConcurrency: 1,
    playbackCacheBytes: 4 * 1048576,
  })
  t.after(() => store.close())
  startOperationalMetrics(store, { clock: manualClock(), timer: false })
  let m = operationalMetrics(store)
  assert.deepEqual(
    [m.vod.state, m.vod.slotLimit, m.vod.queueLimit, m.vod.cacheAllocatedBytes],
    ['not-started', 1, 16, null],
  )
  assert.equal(peekPlaybackAggregate(store), null)
  assert.equal(existsSync(cacheRoot), false, 'reading created no cache directory')

  // The existing stats contract is unchanged and is what creates the cache.
  const stats = playbackStats(store)
  assert.deepEqual(
    Object.keys(stats).sort().join(','),
    'active,bytes,files,hits,maximum,queued,renders',
  )
  m = operationalMetrics(store)
  assert.equal(m.vod.state, 'active')
  assert.equal(m.vod.cacheLimitBytes, 4 * 1048576)

  // Lifecycle on a real PlaybackCache (the class whose aggregate() feeds the gauge),
  // in its own Store so two caches never initialize one root concurrently.
  const owner = new Store(':memory:', {
    demo: false,
    playbackCacheRoot: join(root, 'lifecycle-cache'),
    playbackConcurrency: 1,
    playbackCacheBytes: 4 * 1048576,
  })
  t.after(() => owner.close())
  const cache = new PlaybackCache(owner)
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const build = async (path: string) => {
    await gate
    await writeFile(path, Buffer.alloc(4096, 1))
  }
  const hash = (c: string) => c.repeat(64)
  const first = cache.get(hash('a'), 'ts', 65536, build)
  const second = cache.get(hash('b'), 'ts', 65536, build)
  const settle = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5))
  }
  await settle(() => cache.aggregate().queued === 1 && cache.aggregate().reservedBytes > 0)
  let g = cache.aggregate()
  assert.deepEqual([g.active, g.queued, g.reservedBytes, g.renders], [1, 1, 65536, 0])
  release()
  const [one, two] = await Promise.all([first, second])
  cache.releaseEntry(one)
  cache.releaseEntry(two)
  g = cache.aggregate()
  assert.deepEqual([g.active, g.queued, g.reservedBytes, g.renders, g.files], [0, 0, 0, 2, 2])
  assert.ok(g.allocatedBytes >= 8192)
  cache.releaseEntry(await cache.get(hash('a'), 'ts', 65536, build))
  assert.equal(cache.aggregate().hits, 1)
  assert.equal(JSON.stringify(operationalMetrics(store)).includes(cacheRoot), false)
})
