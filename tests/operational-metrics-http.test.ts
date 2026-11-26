/** Production `handleRequest` coverage for `GET /api/manage/metrics`. Small facts only. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleRequest } from '../src/server/http.ts'
import { Store, digest, id, seedDemo } from '../src/server/store.ts'
import { active, attachAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { observeAttempt, startOperationalMetrics } from '../src/server/operational-metrics.ts'
import type { OperationalMetrics } from '../src/lib/operational-metrics.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { household, secondAdmin } from './helpers/job-retention.ts'
import { keyPaths, manualClock, stateDigest } from './helpers/operational-metrics.ts'

const PATH = 'manage/metrics'

function caller(store: Store, raw: string) {
  return (path = PATH, init: RequestInit = {}, extra: Record<string, string> = {}) =>
    handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        ...init,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          ...extra,
        },
      }),
    )
}

/** The complete allowlisted response shape: anything else is a leak. */
const ALLOWED = [
  'scope',
  'generatedAt',
  'observation',
  ...[
    'state',
    'startedAt',
    'uptimeMs',
    'sampleIntervalMs',
    'windowMs',
    'timelineCapacity',
    'attemptCapacity',
    'samplesTaken',
    'missedSamples',
    'lastSampleAt',
    'window',
    'window.coveredMs',
    'window.truncated',
    'unclassifiedAttempts',
  ].map((k) => `observation.${k}`),
  'jobs',
  'jobs.kinds',
  ...['kind', 'inFlight', 'oldestInFlightMs', 'sinceStart', 'window'].map(
    (k) => `jobs.kinds[].${k}`,
  ),
  ...['claimed', 'recoveredLeases', 'finished', 'outcomes'].map(
    (k) => `jobs.kinds[].sinceStart.${k}`,
  ),
  'jobs.window',
  'live',
  ...[
    'state',
    'tunersUsed',
    'tunerLimit',
    'viewerLeases',
    'transports',
    'videoModes',
    'videoModes.adaptive',
    'videoModes.copy',
    'cacheReservedBytes',
    'cacheLimitBytes',
    ...['awaiting', 'starting', 'live', 'ended', 'failed', 'stopping'].map(
      (k) => `transports.${k}`,
    ),
  ].map((k) => `live.${k}`),
  'vod',
  ...[
    'state',
    'slotsActive',
    'slotsQueued',
    'slotLimit',
    'queueLimit',
    'cacheAllocatedBytes',
    'cacheReservedBytes',
    'cacheLimitBytes',
    'cachedOutputs',
    'hitsSinceCacheOpened',
    'rendersSinceCacheOpened',
  ].map((k) => `vod.${k}`),
  'timeline',
  ...[
    'at',
    'elapsedMs',
    'intervalMs',
    'missedBefore',
    'liveTunersUsed',
    'liveViewerLeases',
    'liveCacheReservedBytes',
    'vodSlotsActive',
    'vodSlotsQueued',
    'vodCacheReservedBytes',
    'attemptsFinished',
    'attemptsRetry',
    'attemptsLost',
    'vodHits',
    'vodRenders',
  ].map((k) => `timeline[].${k}`),
]
const OUTCOMES = ['completed', 'waiting', 'review', 'cancelled', 'interrupted', 'retry', 'lost']
for (const base of ['jobs.kinds[].sinceStart.outcomes', 'jobs.kinds[].window', 'jobs.window']) {
  const window = base.endsWith('window')
  const outcomes = window ? `${base}.outcomes` : base
  if (window)
    ALLOWED.push(
      ...['finished', 'outcomes', 'retryShare', 'duration'].map((k) => `${base}.${k}`),
      ...['count', 'p50Ms', 'p95Ms', 'maxMs'].map((k) => `${base}.duration.${k}`),
    )
  ALLOWED.push(...OUTCOMES.map((o) => `${outcomes}.${o}`))
}

test('an evicted timestamp cohort never appears as complete window coverage', async (t) => {
  for (const atStart of [true, false]) {
    const h = await household(t)
    const clock = manualClock()
    startOperationalMetrics(h.store, { clock, timer: false })
    if (!atStart) clock.advance(1000)
    observeAttempt(h.store, 'library', false).end('retry')
    for (let i = 0; i < 512; i++) observeAttempt(h.store, 'library', false).end('waiting')
    clock.advance(atStart ? 1000 : 1800000)
    const response = await caller(h.store, h.raw)()
    assert.equal(response.status, 200)
    const m = (await response.json()) as OperationalMetrics
    assert.equal(m.observation.window.truncated, true)
    assert.equal(m.jobs.kinds[1].sinceStart.finished, 513)
    assert.equal(m.jobs.kinds[1].sinceStart.outcomes.retry, 1)
    assert.equal(m.jobs.window.finished, 0, 'exclude the entire partially retained timestamp')
    assert.equal(m.jobs.window.retryShare, null)
    assert.equal(m.jobs.window.duration, null)
    clock.advance(1)
    observeAttempt(h.store, 'library', false).end('waiting')
    const next = (await (await caller(h.store, h.raw)()).json()) as OperationalMetrics
    assert.equal(next.jobs.window.finished, 1, 'a complete later timestamp is summarized')
    if (!atStart) assert.equal(next.observation.window.truncated, false, 'eviction left window')
  }
})

test('native administrators read a strict, private, allowlisted aggregate', async (t) => {
  const h = await household(t, ':memory:', { iptvTuners: 2 })
  h.store.run(
    "INSERT INTO titles (id,name,kind) VALUES ('secret-title','Secret Fixture Title','movie')",
  )
  h.store.run(
    "INSERT INTO tv_channels (id,guide_id,name,number,channel_group) VALUES ('secret-channel','g','Secret Channel',1,'x')",
  )
  const clock = manualClock()
  clock.step = 3
  startOperationalMetrics(h.store, { clock, timer: false })
  observeAttempt(h.store, 'library', false).end('waiting')
  observeAttempt(h.store, 'acquire', false).end('retry')
  const session = liveManager(h.store).claim(
    { channel: 'secret-channel', source: 'source-key-1', profile: h.admin.id, device: h.device },
    () => {},
  )
  const call = caller(h.store, h.raw)
  const before = stateDigest(h.store)
  const response = await call()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
  const text = await response.text()
  assert.ok(Buffer.byteLength(text) < 65536)
  const body = JSON.parse(text) as OperationalMetrics
  assert.equal(body.scope, 'server-process')
  assert.deepEqual(
    [...keyPaths(body)].filter((k) => !ALLOWED.includes(k)),
    [],
    'only allowlisted fields',
  )
  assert.deepEqual([body.live.tunersUsed, body.live.viewerLeases], [1, 1])
  assert.equal(body.jobs.window.finished, 2)
  assert.equal(body.jobs.window.retryShare, 0.5)
  for (const leak of [
    'Secret Fixture Title',
    'secret-title',
    'Secret Channel',
    'secret-channel',
    'source-key-1',
    h.admin.id,
    h.accountId,
    h.device,
    session.id,
    '.data',
    '/',
  ])
    assert.equal(text.includes(leak), false, `leaked ${leak.slice(0, 12)}`)
  assert.equal(stateDigest(h.store), before, 'reading changed no database state or schema')
  liveManager(h.store).release(session.id)

  // Strict path, method and query.
  assert.equal((await call(`${PATH}?window=1`)).status, 400)
  assert.equal((await call(`${PATH}?profile=${h.admin.id}&kind=acquire`)).status, 400)
  assert.equal((await call(`${PATH}?profile=someone-else`)).status, 409)
  assert.equal((await call(`${PATH}/acquire`)).status, 404)
  for (const method of ['POST', 'PATCH', 'DELETE', 'PUT'])
    assert.equal((await call(PATH, { method, body: '{}' })).status, 405, method)
  assert.equal((await call(PATH, {}, { 'X-Lantern-Profile': 'not-this-profile' })).status, 409)
  assert.equal((await call(PATH, {}, { 'X-Lantern-Profile': h.admin.id })).status, 200)
  assert.deepEqual(await (await call(`${PATH}?x=1`)).json(), {
    error: 'Server metrics take no query parameters.',
  })
  assert.equal(stateDigest(h.store), before)
})

test('non-admins, child profiles, other households and demo administrators are refused', async (t) => {
  const h = await household(t)
  startOperationalMetrics(h.store, { clock: manualClock(), timer: false })
  // A child profile in the administrator's own household.
  h.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('metrics-child',?,'Child','blue',6)",
    h.accountId,
  )
  const raw = id() + id(),
    token = digest(raw)
  h.store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', token, Date.now() + 86400000)
  attachAccount(h.store, token, h.accountId)
  await selectProfile(h.store, token, 'metrics-child')
  assert.equal((await caller(h.store, raw)()).status, 403)
  // Another household's manager that is not a server administrator.
  const other = await secondAdmin(h.store)
  h.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', other.accountId)
  assert.equal((await caller(h.store, other.raw)()).status, 403)
  // No device at all.
  const anonymous = await handleRequest(
    h.store,
    new Request(`http://lantern.local/api/${PATH}`, {
      headers: { Origin: 'http://lantern.local', 'X-Lantern-Request': '1' },
    }),
  )
  assert.equal(anonymous.status, 401)
  // A disabled administrator account loses access on the next read.
  const admin = caller(h.store, h.raw)
  assert.equal((await admin()).status, 200)
  h.store.run('UPDATE accounts SET disabled=1 WHERE id=?', h.accountId)
  assert.ok([401, 403].includes((await admin()).status))

  const demo = new Store(':memory:', {
    demo: true,
    allowDemoAdministration: true,
    allowDemoAcquisition: true,
  })
  t.after(() => demo.close())
  await seedDemo(demo)
  startOperationalMetrics(demo, { clock: manualClock(), timer: false })
  const demoRaw = id() + id(),
    demoToken = digest(demoRaw)
  demo.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', demoToken, Date.now() + 86400000)
  attachAccount(demo, demoToken, 'demo-household')
  const manager = profiles(demo, demoToken).find((p) => p.isManager && !p.locked)!
  await selectProfile(demo, demoToken, manager.id)
  assert.equal(active(demo, demoToken).accountId, 'demo-household')
  const refusal = await caller(demo, demoRaw)()
  assert.equal(refusal.status, 403)
  assert.match(((await refusal.json()) as { error: string }).error, /Demo profiles cannot read/)
})

test('rate limit is 30 per minute per device and does not affect another device', async (t) => {
  const h = await household(t)
  const other = await secondAdmin(h.store)
  const call = caller(h.store, h.raw)
  const statuses: number[] = []
  for (let i = 0; i < 31; i++) statuses.push((await call()).status)
  assert.deepEqual([statuses.slice(0, 30).every((s) => s === 200), statuses[30]], [true, 429])
  const fresh = await caller(h.store, other.raw)()
  assert.equal(fresh.status, 200)
  const body = (await fresh.json()) as OperationalMetrics
  assert.equal(body.observation.state, 'not-started', 'no background services in this Store')
  assert.equal(body.timeline.length, 0)
  assert.equal(body.jobs.window.duration, null)
})
