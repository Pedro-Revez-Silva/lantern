/**
 * Ordered playback-progress core (src/lib/playback-progress.ts): deterministic
 * gates over controllable senders, including a genuinely abort-ignoring one
 * guarded by an independent test watchdog. No network, media or framework.
 *
 * Written in a code-only stage: UNRUN until root grants a validation slot.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ProgressManager,
  ProgressQueue,
  settleWithin,
  type ProgressResult,
  type ProgressWrite,
} from '../src/lib/playback-progress.ts'

type Call = {
  write: ProgressWrite
  signal: AbortSignal
  resolve: (value?: unknown) => void
  reject: (error: unknown) => void
}
/** A sender whose every request stays open until the test settles it. Ignores abort. */
function heldSender() {
  const calls: Call[] = []
  const send = (write: ProgressWrite, signal: AbortSignal) =>
    new Promise<unknown>((resolve, reject) => calls.push({ write, signal, resolve, reject }))
  return { calls, send }
}
const write = (owner: string, kind: 'partial' | 'final', position: number, profile = 'p1') => ({
  owner,
  profile,
  path: `progress/title`,
  body: JSON.stringify({ position, completed: kind === 'final' }),
  kind,
})
const tick = () => new Promise((r) => setTimeout(r, 0))
/** Independent of the code under test: fails if `promise` does not settle in `ms`. */
const within = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`watchdog: ${what} after ${ms} ms`)), ms),
    ),
  ])

test('one request at a time, in capture order; a held partial delays completion instead of overtaking it', async () => {
  const s = heldSender()
  const q = new ProgressQueue(s.send)
  const a = q.enqueue(write('attempt-1', 'partial', 6))
  const b = q.enqueue(write('attempt-1', 'final', 16))
  await tick()
  assert.equal(s.calls.length, 1, 'only the partial is in flight')
  assert.equal(JSON.parse(s.calls[0].write.body).position, 6)
  s.calls[0].resolve('ok-a')
  assert.deepEqual((await a).state, 'saved')
  await tick()
  assert.equal(s.calls.length, 2, 'completion follows the partial')
  assert.deepEqual(JSON.parse(s.calls[1].write.body), { position: 16, completed: true })
  s.calls[1].resolve('ok-b')
  assert.equal((await b).state, 'saved')
})

test('only superseded UNSENT partials of the same owner coalesce; a final supersedes and fences', async () => {
  const s = heldSender()
  const q = new ProgressQueue(s.send)
  const inFlight = q.enqueue(write('a', 'partial', 1))
  const p2 = q.enqueue(write('a', 'partial', 2))
  const other = q.enqueue(write('b', 'partial', 9))
  const p3 = q.enqueue(write('a', 'partial', 3))
  assert.equal((await p2).state, 'superseded')
  const final = q.enqueue(write('a', 'final', 4))
  assert.equal((await p3).state, 'superseded', 'a final supersedes unsent partials')
  const after = await q.enqueue(write('a', 'partial', 5))
  assert.equal(after.state, 'refused', 'nothing of a fenced owner is accepted')
  s.calls[0].resolve()
  assert.equal((await inFlight).state, 'saved', 'the in-flight write is never recalled')
  await tick()
  assert.equal(s.calls[1].write.owner, 'b', 'another owner keeps its place')
  s.calls[1].resolve()
  assert.equal((await other).state, 'saved')
  await tick()
  assert.deepEqual(JSON.parse(s.calls[2].write.body).position, 4)
  s.calls[2].resolve()
  assert.equal((await final).state, 'saved')
  assert.equal(s.calls.length, 3)
})

test('captured bodies are immutable and exact; later mutation of the source object changes nothing', async () => {
  const s = heldSender()
  const q = new ProgressQueue(s.send)
  const input = { ...write('a', 'final', 7), body: '{"position":7,"grant":"g-original"}' }
  const result = q.enqueue(input)
  ;(input as { body: string }).body = '{"position":0,"grant":"g-newer"}'
  await tick()
  assert.equal(s.calls[0].write.body, '{"position":7,"grant":"g-original"}')
  assert.throws(() => {
    ;(s.calls[0].write as { body: string }).body = 'x'
  })
  s.calls[0].resolve()
  await result
})

test('an abort-ignoring sender cannot block the queue: the watchdog reports unknown and the next write starts', async () => {
  const s = heldSender()
  const q = new ProgressQueue(s.send, { sendMs: 50 })
  const stuck = q.enqueue(write('a', 'partial', 6))
  const next = q.enqueue(write('b', 'partial', 7))
  const first = await within(stuck, 2000, 'watchdog never fired')
  assert.equal(first.state, 'unknown')
  assert.equal(s.calls[0].signal.aborted, true, 'abort was requested even though it is ignored')
  await tick()
  assert.equal(s.calls.length, 2, 'the queue moved on')
  // The ignored request settles late; its result is not reported again.
  s.calls[0].resolve('late')
  s.calls[1].resolve()
  assert.equal((await next).state, 'saved')
})

test('drain honours a real caller deadline and never waits beyond it; abandon afterwards starts nothing new', async () => {
  const s = heldSender()
  const q = new ProgressQueue(s.send, { sendMs: 60000 })
  const held = q.enqueue(write('a', 'partial', 6))
  const queued = q.enqueue(write('a', 'final', 16))
  const started = Date.now()
  const state = await within(q.drain('a', 80), 2000, 'drain exceeded its deadline')
  assert.equal(state, 'timeout')
  assert.ok(Date.now() - started < 1000)
  q.abandon('a')
  assert.equal((await queued).state, 'dropped')
  s.calls[0].resolve()
  assert.equal((await held).state, 'saved')
  await tick()
  assert.equal(s.calls.length, 1, 'nothing of the abandoned owner started after the deadline')
})

test('drain resolves as soon as the owner’s captured writes settle, including failures', async () => {
  const s = heldSender()
  const q = new ProgressQueue(s.send)
  const failed = q.enqueue(write('a', 'final', 3))
  const drained = q.drain('a', 5000)
  await tick()
  s.calls[0].reject(Object.assign(new Error('Refused'), { status: 409 }))
  const result = await failed
  assert.equal(result.state, 'failed')
  assert.equal(await within(drained, 1000, 'drain after failure'), 'drained')
  assert.equal(await q.drain('nothing', 10), 'drained')
})

test('known loss drops unsent saves and never writes a final; ordinary disposal keeps its captured final', async () => {
  const s = heldSender()
  const q = new ProgressQueue(s.send)
  const inFlight = q.enqueue(write('lost', 'partial', 1))
  const unsent = q.enqueue(write('lost', 'partial', 2))
  const disposal = q.enqueue(write('kept', 'final', 5))
  q.abandon('lost')
  assert.equal((await unsent).state, 'dropped')
  assert.equal((await q.enqueue(write('lost', 'final', 9))).state, 'refused')
  s.calls[0].resolve()
  await inFlight
  await tick()
  assert.equal(s.calls[1].write.owner, 'kept')
  s.calls[1].resolve()
  assert.equal((await disposal).state, 'saved')
  assert.equal(s.calls.length, 2)
})

test('dispose drops unsent writes and nothing starts afterwards', async () => {
  const s = heldSender()
  const q = new ProgressQueue(s.send)
  const a = q.enqueue(write('a', 'partial', 1))
  const b = q.enqueue(write('b', 'partial', 2))
  q.dispose()
  assert.equal((await b).state, 'dropped')
  assert.equal((await q.enqueue(write('c', 'partial', 3))).state, 'dropped')
  s.calls[0].resolve()
  assert.equal((await a).state, 'saved')
  await tick()
  assert.equal(s.calls.length, 1)
})

test('a synchronously throwing sender fails that write only', async () => {
  let calls = 0
  const q = new ProgressQueue(() => {
    calls++
    if (calls === 1) throw new Error('sync')
    return Promise.resolve('ok')
  })
  const results: ProgressResult[] = await Promise.all([
    q.enqueue(write('a', 'partial', 1)),
    q.enqueue(write('b', 'partial', 2)),
  ])
  assert.deepEqual(
    results.map((r) => r.state),
    ['failed', 'saved'],
  )
})

test('the manager isolates profiles and stamps each write with the epoch captured at enqueue', async () => {
  const s = heldSender()
  let epoch = 1
  const m = new ProgressManager(s.send, { stamp: () => epoch })
  const one = m.enqueue(write('a', 'partial', 1, 'p1'))
  epoch = 2
  const two = m.enqueue(write('b', 'partial', 2, 'p2'))
  await tick()
  assert.equal(s.calls.length, 2, 'a held write of one profile never blocks another')
  assert.deepEqual(
    s.calls.map((c) => [c.write.profile, c.write.epoch]),
    [
      ['p1', 1],
      ['p2', 2],
    ],
  )
  s.calls.forEach((c) => c.resolve())
  await Promise.all([one, two])
  // Cross-attempt order within one profile: an old attempt's final precedes the new attempt's first save.
  const old = m.enqueue(write('attempt-1', 'final', 30, 'p1'))
  const fresh = m.enqueue(write('attempt-2', 'partial', 0, 'p1'))
  await tick()
  assert.equal(s.calls[2].write.owner, 'attempt-1')
  s.calls[2].resolve()
  await old
  await tick()
  assert.equal(s.calls[3].write.owner, 'attempt-2')
  s.calls[3].resolve()
  await fresh
})

test('settleWithin is bounded and never rejects', async () => {
  const started = Date.now()
  await within(
    settleWithin([new Promise(() => {}), Promise.reject(new Error('x'))], 50),
    2000,
    'bound',
  )
  assert.ok(Date.now() - started < 1000)
  await settleWithin([Promise.resolve(1)], 10000)
})
