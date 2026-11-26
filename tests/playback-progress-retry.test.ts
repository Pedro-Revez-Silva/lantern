import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ProgressManager,
  ProgressQueue,
  type ProgressResult,
  type ProgressWrite,
} from '../src/lib/playback-progress.ts'

const final = (owner = 'attempt'): ProgressWrite => ({
  owner,
  profile: 'original-profile',
  path: 'media-versions/title/progress',
  body: '{"completed":true,"position":16,"fileId":"file","grant":"exact-fixture-grant"}',
  kind: 'final',
})

test('explicit final retry preserves the exact original request and epoch, and never opens the fence', async () => {
  let epoch = 1
  const calls: ProgressWrite[] = []
  const manager = new ProgressManager(
    async (write) => {
      calls.push(write)
      if (calls.length === 1) throw new Error('definite refusal')
      return { ok: true }
    },
    { stamp: () => epoch },
  )
  const failed = await manager.enqueue(final())
  assert.equal(failed.state, 'failed')
  epoch = 2
  assert.equal((await manager.retry({ ...failed.write })).state, 'refused')
  assert.equal((await manager.enqueue({ ...final(), kind: 'partial' })).state, 'refused')
  assert.equal((await manager.retry(failed.write)).state, 'saved')
  assert.equal(calls.length, 2)
  assert.equal(calls[1], calls[0], 'same immutable captured write, not a rebuilt request')
  assert.equal(calls[1].epoch, 1, 'retry never borrows the newer profile/auth generation')
  assert.equal(calls[1].body, final().body)
  assert.equal(
    (await manager.retry(failed.write)).state,
    'refused',
    'acknowledged final cannot replay',
  )
})

test('one explicit retry runs at a time; a failed retry needs another explicit action', async () => {
  let calls = 0
  let rejectRetry!: (error: Error) => void
  const queue = new ProgressQueue(async () => {
    calls++
    if (calls === 1) throw new Error('first failure')
    return new Promise((_resolve, reject) => {
      rejectRetry = reject
    })
  })
  const first = await queue.enqueue(final())
  const retry = queue.retry(first.write)
  assert.equal((await queue.retry(first.write)).state, 'refused')
  assert.equal(calls, 2)
  rejectRetry(new Error('retry failed'))
  assert.equal((await retry).state, 'failed')
  await Promise.resolve()
  assert.equal(calls, 2, 'failure never retries itself')
  queue.abandon(first.write.owner)
  assert.equal((await queue.retry(first.write)).state, 'refused')
})

for (const close of ['abandon', 'dispose'] as const)
  test(`${close} prevents a late failure from reopening explicit retry`, async () => {
    let reject!: (error: Error) => void
    const queue = new ProgressQueue(
      () =>
        new Promise((_resolve, no) => {
          reject = no
        }),
    )
    const pending = queue.enqueue(final())
    if (close === 'abandon') queue.abandon('attempt')
    else queue.dispose()
    reject(new Error('late failure'))
    const failure = await pending
    assert.equal(failure.state, 'failed')
    assert.equal((await queue.retry(failure.write)).state, 'refused')
  })

test('unknown final permits an exact explicit repeat; its old late result cannot reopen it', async () => {
  let calls = 0
  let oldResolve!: (value: unknown) => void
  const queue = new ProgressQueue(
    async () => {
      calls++
      if (calls === 1)
        return new Promise((resolve) => {
          oldResolve = resolve
        })
      return { ok: true }
    },
    { sendMs: 10 },
  )
  const unknown: ProgressResult = await queue.enqueue(final())
  assert.equal(unknown.state, 'unknown')
  assert.equal((await queue.retry(unknown.write)).state, 'saved')
  oldResolve({ ok: true })
  await Promise.resolve()
  assert.equal((await queue.retry(unknown.write)).state, 'refused')
  assert.equal(calls, 2)
})
