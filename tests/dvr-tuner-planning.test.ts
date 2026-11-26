import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  captureTunerPlan,
  reserveForCaptures,
  type NewTuner,
  type OccupiedTuner,
  type TunerPlanningSnapshot,
} from '../src/server/dvr-tuner-planning.ts'
import { forecastCaptures, type PlannedCapture } from '../src/lib/dvr-plan.ts'

const now = 1_000_000
const candidate: NewTuner = { channelId: 'new-channel', sourceKey: 'new-source', group: null }
const slot = (key: string, extra: Partial<OccupiedTuner> = {}): OccupiedTuner => ({
  key,
  channelId: key,
  sourceKey: `source-${key}`,
  group: null,
  viewers: 1,
  createdAt: now - 100,
  protected: false,
  closing: false,
  releasesAt: null,
  ...extra,
})
const capture = (id: string, extra: Partial<PlannedCapture> = {}): PlannedCapture => ({
  id,
  channelId: id,
  sourceKey: `source-${id}`,
  startsAt: now + 10000,
  endsAt: now + 20000,
  createdAt: now - 100,
  priority: 50,
  active: false,
  group: null,
  ...extra,
})

test('reservation compares actual capture starts, current occupancy and future non-overlapping windows', () => {
  const snapshot: TunerPlanningSnapshot = { now, limit: 1, slots: [] }
  assert.deepEqual(reserveForCaptures(snapshot, [], candidate), { kind: 'allow' })
  assert.deepEqual(reserveForCaptures(snapshot, [capture('recording')], candidate), {
    kind: 'reserve',
    worsened: 1,
  })
  // Starting the recording's own channel shares its tuner and does not harm it.
  const own = capture('recording')
  assert.deepEqual(
    reserveForCaptures(snapshot, [own], {
      channelId: own.channelId,
      sourceKey: own.sourceKey,
      group: null,
    }),
    { kind: 'allow' },
  )
  // Counting distinct channels (or just the first airing) misses this: a new
  // live subscriber keeps the first channel occupied after that capture ends.
  const later = capture('later', { startsAt: now + 30000, endsAt: now + 40000 })
  assert.deepEqual(
    reserveForCaptures(snapshot, [own, later], {
      channelId: own.channelId,
      sourceKey: own.sourceKey,
      group: null,
    }),
    { kind: 'reserve', worsened: 1 },
  )
  // Existing same-channel attach cannot make an already occupied slot worse.
  assert.deepEqual(
    reserveForCaptures({ ...snapshot, slots: [slot('recording')] }, [own, later], {
      channelId: own.channelId,
      sourceKey: own.sourceKey,
      group: null,
    }),
    { kind: 'allow' },
  )
})

test('reservation keeps active captures and group budgets, but does not block for already impossible recordings', () => {
  const groups = new Map([
    ['alpha', 1],
    ['beta', 1],
  ])
  const occupied = slot('busy', { group: 'alpha', protected: true })
  const snapshot = { now, limit: 3, slots: [occupied], groups }
  assert.deepEqual(
    reserveForCaptures(snapshot, [capture('impossible', { group: 'alpha' })], {
      ...candidate,
      group: 'beta',
    }),
    { kind: 'allow' },
  )
  assert.deepEqual(
    reserveForCaptures(snapshot, [capture('possible', { group: 'beta' })], {
      ...candidate,
      group: 'beta',
    }),
    { kind: 'reserve', worsened: 1 },
  )
  // A capture-only slot may have a known release. It frees headroom later;
  // keeping an unrelated live slot can still delay the next capture.
  const current = capture('busy', {
    group: 'alpha',
    startsAt: now - 1000,
    endsAt: now + 5000,
    active: true,
  })
  assert.deepEqual(
    reserveForCaptures(
      { now, limit: 1, slots: [{ ...occupied, releasesAt: current.endsAt }], groups },
      [current, capture('next', { group: 'beta' })],
      candidate,
    ),
    { kind: 'reserve', worsened: 1 },
  )
  // Source identity matters even when a channel id happens to match.
  assert.deepEqual(
    reserveForCaptures({ now, limit: 1, slots: [] }, [capture('a')], {
      channelId: 'a',
      sourceKey: 'different-source',
      group: null,
    }),
    { kind: 'reserve', worsened: 1 },
  )
})

test('preemption shares existing channels, waits for relevant cleanup and never releases protected captures', () => {
  assert.deepEqual(captureTunerPlan({ now, limit: 1, slots: [] }, candidate), { kind: 'available' })
  const shared = slot('existing', { ...candidate, protected: true })
  assert.deepEqual(captureTunerPlan({ now, limit: 1, slots: [shared, slot('extra')] }, candidate), {
    kind: 'share',
  })
  assert.deepEqual(
    captureTunerPlan({ now, limit: 1, slots: [slot('closing', { closing: true })] }, candidate),
    { kind: 'wait', keys: ['closing'] },
  )
  assert.deepEqual(
    captureTunerPlan({ now, limit: 1, slots: [slot('recording', { protected: true })] }, candidate),
    { kind: 'protected' },
  )
  // Another group's closing slot is irrelevant when only this group is full.
  const groups = new Map([
    ['alpha', 1],
    ['beta', 1],
  ])
  assert.deepEqual(
    captureTunerPlan(
      {
        now,
        limit: 4,
        groups,
        slots: [
          slot('live', { group: 'alpha' }),
          slot('other-cleanup', { group: 'beta', closing: true }),
        ],
      },
      { ...candidate, group: 'alpha' },
    ),
    { kind: 'preempt', keys: ['live'], viewers: 1 },
  )
})

test('preemption plans enough victims before acting, including lowered limits and both constraints', () => {
  const slots = [
    slot('popular', { group: 'alpha', viewers: 10 }),
    slot('small-alpha', { group: 'alpha', viewers: 2 }),
    slot('small-beta', { group: 'beta', viewers: 1 }),
    slot('capture', { group: 'beta', protected: true }),
  ]
  const groups = new Map([
    ['alpha', 1],
    ['beta', 3],
  ])
  assert.deepEqual(
    captureTunerPlan({ now, limit: 3, slots, groups }, { ...candidate, group: 'alpha' }),
    { kind: 'preempt', keys: ['small-alpha', 'popular'], viewers: 12 },
  )
  // The alpha budget alone needs two alpha slots; stopping cheap beta cannot
  // help, even though the global budget also needs two releases.
  assert.deepEqual(
    captureTunerPlan({ now, limit: 1, slots, groups }, { ...candidate, group: 'alpha' }),
    { kind: 'protected' },
  )
  assert.deepEqual(
    captureTunerPlan(
      {
        now,
        limit: 3,
        slots: [
          slot('a', { viewers: 5 }),
          slot('b', { viewers: 1, createdAt: now - 2 }),
          slot('c', { viewers: 1, createdAt: now - 3 }),
        ],
      },
      candidate,
    ),
    { kind: 'preempt', keys: ['c'], viewers: 1 },
  )
})

test('an exhaustive independent subset oracle confirms minimum victim count and displaced viewers', () => {
  let state = 0x12345678
  const random = (n: number) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % n
  }
  for (let round = 0; round < 500; round++) {
    const groups = new Map([
      ['alpha', 1 + random(3)],
      ['beta', 1 + random(3)],
    ])
    const limit = 1 + random(6),
      count = random(8),
      target = [null, 'alpha', 'beta'][random(3)]
    const slots = Array.from({ length: count }, (_, n) =>
      slot(`slot-${n}`, {
        group: [null, 'alpha', 'beta'][random(3)],
        protected: random(3) === 0,
        viewers: 1 + random(12),
        createdAt: now - n,
      }),
    )
    let best: { count: number; viewers: number } | null = null
    for (let mask = 0; mask < 1 << count; mask++) {
      const removed = slots.filter((_, n) => (mask & (1 << n)) !== 0)
      if (removed.some((s) => s.protected)) continue
      const remaining = slots.filter((_, n) => (mask & (1 << n)) === 0)
      if (
        remaining.length + 1 > limit ||
        (target !== null &&
          remaining.filter((s) => s.group === target).length + 1 > groups.get(target)!)
      )
        continue
      const option = { count: removed.length, viewers: removed.reduce((n, s) => n + s.viewers, 0) }
      if (
        !best ||
        option.count < best.count ||
        (option.count === best.count && option.viewers < best.viewers)
      )
        best = option
    }
    const result = captureTunerPlan({ now, limit, slots, groups }, { ...candidate, group: target })
    if (!best) assert.equal(result.kind, 'protected')
    else if (best.count === 0) assert.equal(result.kind, 'available')
    else {
      assert.equal(result.kind, 'preempt')
      if (result.kind !== 'preempt') assert.fail('preemption plan required')
      assert.equal(result.keys.length, best.count)
      assert.equal(result.viewers, best.viewers)
      assert.ok(result.keys.every((key) => !slots.find((s) => s.key === key)!.protected))
    }
  }
})

test('incremental reservation forecasts agree with the established planner over varied timelines', () => {
  let state = 619
  const random = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state % n
  }
  for (let round = 0; round < 400; round++) {
    const groups =
      round % 2
        ? new Map([
            ['alpha', 1 + random(3)],
            ['beta', 1 + random(3)],
          ])
        : undefined
    const limit = 1 + random(5)
    const identity = Array.from({ length: 8 }, (_, n) => ({
      channelId: `c${n}`,
      sourceKey: `s${n}`,
      group: [null, 'alpha', 'beta'][n % 3],
    }))
    const slots = identity
      .slice(0, random(5))
      .map((s, n) =>
        slot(`slot-${n}`, { ...s, protected: true, releasesAt: n % 2 ? now + 5000 : null }),
      )
    const captures = Array.from({ length: 30 }, (_, n) => {
      const from = now - 1000 + random(10000)
      return capture(`r${n}`, {
        ...identity[random(8)],
        startsAt: from,
        endsAt: from + 1000 + random(10000),
        active: n < 2,
        createdAt: now - random(1000),
        priority: random(101),
      })
    })
    const extraIdentity = identity[7]
    const end = Math.max(...captures.map((c) => c.endsAt))
    const occupied = slots.map((s, n): PlannedCapture => ({
      id: `occupied-${n}`,
      ...s,
      startsAt: now,
      endsAt: s.releasesAt ?? end,
      createdAt: s.createdAt,
      priority: 100,
      active: true,
    }))
    const baseline = new Map(
      forecastCaptures([...captures, ...occupied], limit, now, groups).map((c) => [
        c.id,
        c.captureStartsAt,
      ]),
    )
    const proposed = new Map(
      forecastCaptures(
        [
          ...captures,
          ...occupied,
          {
            id: 'extra',
            ...extraIdentity,
            startsAt: now,
            endsAt: end,
            createdAt: now,
            priority: 100,
            active: true,
          },
        ],
        limit,
        now,
        groups,
      ).map((c) => [c.id, c.captureStartsAt]),
    )
    const worsened = captures.filter(
      (c) =>
        !c.active &&
        c.endsAt > now &&
        baseline.get(c.id) != null &&
        (proposed.get(c.id) == null || proposed.get(c.id)! > baseline.get(c.id)!),
    ).length
    assert.deepEqual(
      reserveForCaptures({ now, limit, slots, groups }, captures, extraIdentity),
      worsened ? { kind: 'reserve', worsened } : { kind: 'allow' },
    )
  }
})

test('the 2000-capture bound handles shared-channel start/end boundaries without losing any reservation', (t) => {
  const rows = Array.from({ length: 2000 }, (_, n) =>
    capture(String(n), {
      channelId: 'shared',
      sourceKey: 'shared-source',
      startsAt: now + 1000 + n * 2,
      endsAt: now + 21000 + n * 2,
    }),
  )
  const start = performance.now()
  assert.deepEqual(reserveForCaptures({ now, limit: 1, slots: [] }, rows, candidate), {
    kind: 'reserve',
    worsened: 2000,
  })
  t.diagnostic(`2000 distinct start/end boundaries: ${Math.round(performance.now() - start)} ms`)
})

test('incomplete, inconsistent and oversized snapshots never produce victim lists or headroom promises', () => {
  const good = { now, limit: 2, slots: [] }
  const invalid: TunerPlanningSnapshot[] = [
    { ...good, limit: 0 },
    { ...good, limit: 17 },
    { ...good, now: NaN },
    { ...good, groups: new Map([['alpha', 0]]) },
    { ...good, slots: [slot('unknown', { group: 'missing' })], groups: new Map() },
    { ...good, slots: [slot('same'), slot('same')] },
    { ...good, slots: [slot('a'), slot('b', { channelId: 'a', sourceKey: 'source-a' })] },
    { ...good, slots: [slot('closing', { closing: true, releasesAt: now + 10 })] },
    { ...good, slots: Array.from({ length: 65 }, (_, n) => slot(`s${n}`)) },
  ]
  for (const snapshot of invalid) {
    assert.equal(captureTunerPlan(snapshot, candidate).kind, 'incomplete')
    assert.equal(reserveForCaptures(snapshot, [], candidate).kind, 'incomplete')
  }
  const rows = Array.from({ length: 2001 }, (_, n) => capture(String(n)))
  assert.equal(reserveForCaptures(good, rows, candidate).kind, 'incomplete')
  assert.equal(
    reserveForCaptures(good, [capture('same'), capture('same')], candidate).kind,
    'incomplete',
  )
  assert.equal(
    captureTunerPlan({ ...good, groups: new Map() }, { ...candidate, group: 'missing' }).kind,
    'incomplete',
  )
  assert.equal(
    reserveForCaptures(
      {
        ...good,
        groups: new Map([
          ['alpha', 1],
          ['beta', 1],
        ]),
      },
      [capture('same', { group: 'alpha' })],
      { channelId: 'same', sourceKey: 'source-same', group: 'beta' },
    ).kind,
    'incomplete',
  )
  assert.equal(
    reserveForCaptures(good, [capture('bad-time', { startsAt: -1 })], candidate).kind,
    'incomplete',
  )
  assert.equal(
    reserveForCaptures(
      good,
      [capture('bad-time', { createdAt: Number.MAX_SAFE_INTEGER + 1 })],
      candidate,
    ).kind,
    'incomplete',
  )
})
