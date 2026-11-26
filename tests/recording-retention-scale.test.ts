/**
 * Recording retention bounds: keyset paging beyond one page across owners,
 * the per-pass and pending-proposal caps (with undispatched cursor positions
 * preserved), no starvation, and event-loop yields that let other timers run
 * during a pass. Generated recordings and progress are seeded with SQL.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RECORDING_RETENTION_LIMITS as LIMITS } from '../src/lib/recording-retention.ts'
import { setRecordingRetentionTestHooks } from '../src/server/recording-retention.ts'
import { retentionFixture, DAY } from './helpers/recording-retention.ts'

test('passes page beyond the first chunk across owners, stop at caps, keep their place and never starve', async (t) => {
  const f = await retentionFixture(t)
  await f.enable()
  const old = Date.now() - 60 * DAY
  const eligible = new Set<string>()
  f.store.db.exec('BEGIN')
  for (let n = 0; n < 300; n++) {
    const owner = n % 3 === 0 ? f.child.id : f.owner.id
    const r = f.recording(owner, `Bulk ${n}`)
    f.progress(r, owner, { at: old })
    eligible.add(r)
  }
  f.store.db.exec('COMMIT')
  f.progress('A', f.owner.id, { at: old })
  eligible.add(f.ids.A)
  const native = f.native()
  await f.configure({ basis: 'completion', days: 30, owners: [f.owner.id, f.child.id] })
  const outcomes: string[] = []
  const seen: string[] = []
  // Until the pending cap: each pass proposes at most one proposal's worth.
  for (let i = 0; i < 4; i++) {
    const r = await f.pass()
    outcomes.push(r.outcome)
    assert.ok(r.proposed <= LIMITS.proposalItems)
    assert.ok(r.examined <= LIMITS.passRows)
  }
  let status = await f.retentionStatus()
  assert.equal(status.pending.items, LIMITS.pendingItems)
  assert.equal(status.pending.capped, true)
  const capped = await f.pass()
  assert.equal(capped.outcome, 'capped')
  assert.equal(capped.proposed, 0)
  assert.equal((await f.retentionStatus()).lastPass.outcome, 'capped')
  // Deciding (dismissing) frees room; the undispatched recordings follow, none twice.
  const page = await f.proposals()
  assert.equal(page.length, LIMITS.proposalPage === 10 ? 4 : page.length)
  f.ok(await f.ret(`proposals/${page[0].id}/dismiss`, 'POST', { acknowledge: true }))
  for (let i = 0; i < 6; i++) {
    const r = await f.pass()
    outcomes.push(r.outcome)
    if (r.outcome === 'complete' && r.proposed === 0) break
    if (r.outcome === 'capped') {
      const list = await f.proposals()
      const open = list.find((p: any) => p.state === 'pending')
      f.ok(await f.ret(`proposals/${open.id}/dismiss`, 'POST', { acknowledge: true }))
    }
  }
  seen.push(...(await f.proposed()))
  assert.equal(new Set(seen).size, seen.length, 'no recording proposed twice under one revision')
  assert.deepEqual(new Set(seen), eligible, 'every eligible recording of both owners was reached')
  assert.ok(outcomes.includes('more'))
  assert.ok(outcomes.includes('complete'))
  // Proposal detail pages are bounded.
  const list = await f.proposals()
  const detail = await f.proposal(list[0].id)
  assert.ok(detail.items.length <= LIMITS.itemPage)
  if (list[0].items > LIMITS.itemPage) assert.ok(detail.nextCursor)
  status = await f.retentionStatus()
  assert.equal(status.policy.state, 'active')
  assert.equal(f.native(), native)
  assert.equal(f.operations(), 0)
})

test('a pass yields between bounded chunks so other timers keep running', async (t) => {
  const f = await retentionFixture(t)
  await f.enable()
  const old = Date.now() - 60 * DAY
  f.store.db.exec('BEGIN')
  for (let n = 0; n < 600; n++) {
    const r = f.recording(f.owner.id, `Timer ${n}`)
    // Mostly ineligible (no completion) so the pass examines many chunks.
    if (n % 10 === 0) f.progress(r, f.owner.id, { at: old })
  }
  f.store.db.exec('COMMIT')
  await f.configure({ basis: 'completion', days: 30, mode: 'hide' })
  const events: string[] = []
  let ticks = 0,
    last = performance.now(),
    worst = 0
  setRecordingRetentionTestHooks(f.store, {
    afterChunk: ({ examined }) => {
      events.push(`chunk:${examined}`)
    },
  })
  const timer = setInterval(() => {
    const at = performance.now()
    worst = Math.max(worst, at - last)
    last = at
    ticks++
    events.push('tick')
  }, 1)
  t.after(() => clearInterval(timer))
  const started = performance.now()
  last = started
  const result = await f.pass()
  clearInterval(timer)
  const chunks = events.filter((e) => e.startsWith('chunk')).length
  assert.ok(chunks >= 2, `bounded chunks: ${chunks}`)
  assert.equal(result.examined, LIMITS.passRows)
  assert.equal(result.outcome, 'more', 'the pass stopped at its row bound and reports a backlog')
  // A tick ran between every pair of consecutive chunks.
  let between = 0
  for (let i = 1; i < events.length; i++)
    if (events[i].startsWith('chunk') && events.slice(0, i).some((e) => e.startsWith('chunk'))) {
      const prior = events.lastIndexOf(
        events
          .slice(0, i)
          .filter((e) => e.startsWith('chunk'))
          .at(-1)!,
        i - 1,
      )
      if (events.slice(prior + 1, i).includes('tick')) between++
    }
  assert.equal(between, chunks - 1, JSON.stringify(events.slice(0, 80)))
  // Capture heartbeats run every 5 s; no synchronous segment may approach that.
  assert.ok(worst < 5000, `worst timer gap ${worst} ms`)
  console.log(
    JSON.stringify({
      chunks,
      ticks,
      hidden: result.hidden,
      refused: result.refused,
      eligibleSeeded: 60,
      passMs: Math.round(performance.now() - started),
      worstTimerGapMs: Math.round(worst),
    }),
  )
})
