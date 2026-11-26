/**
 * Independent-review repairs, P1 policy revocation and P1 exact owner identity,
 * against the production handler, real SQLite and the loopback fake owner.
 * Synthetic bytes only; no real owner, provider, model or paid call.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readOwnerResult, subtitleOwnerRunSettled } from '../src/server/subtitle-owner.ts'
import { fixture, runs, type Fake } from './helpers/subtitle-owner-fixture.ts'

const WRITER = resolve('tests/helpers/subtitle-owner-review-writer.mts')
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
type Fx = Awaited<ReturnType<typeof fixture>>

const target = (fx: Fx) => join(fx.root, 'Film (2026)', 'Film.subtitler.pt-PT.pt.srt')
const confirm = (fx: Fx, review: { id: string; digest: string }, paid = false) =>
  fx.call(`/requests/${review.id}/confirm`, 'POST', {
    digest: review.digest,
    acknowledge: true,
    paidAcknowledge: paid,
  })
async function heldRun(fx: Fx, step: 'publish' | 'paid') {
  await fx.enable()
  await fx.fake({ mode: step === 'publish' ? 'wait-before-publish' : 'wait-before-paid' })
  const body =
    step === 'paid'
      ? fx.reviewBody({
          methods: ['providers', 'paid_transcription'],
          paid: { allowed: true, ceilingMicrousd: '250000' },
        })
      : fx.reviewBody()
  const review = await fx.json(await fx.call('/reviews', 'POST', body), 201)
  await fx.json(await confirm(fx, review, step === 'paid'), 202)
  // The owner has passed both read permits and now waits just before `step`.
  const deadline = Date.now() + 10000
  while (fx.logged().filter((l) => l.op === 'run' && l.request).length < 1) {
    assert.ok(Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 20))
  }
  await new Promise((r) => setTimeout(r, 200))
  return review
}
const policyNow = async (fx: Fx) => (await fx.json(await fx.call(''), 200)).policy

for (const step of ['publish', 'paid'] as const)
  for (const change of ['off', 'off-then-on', 'unchanged'] as const)
    test(`policy ${change} while the owner waits before ${step}`, async (t) => {
      const fx = await fixture(t, `policy-${step}-${change}`)
      const review = await heldRun(fx, step)
      if (change !== 'unchanged') {
        let policy = await policyNow(fx)
        await fx.json(
          await fx.call('/policy', 'POST', { state: 'off', expectedRevision: policy.revision }),
          200,
        )
        if (change === 'off-then-on') {
          policy = await policyNow(fx)
          await fx.json(
            await fx.call('/policy', 'POST', { state: 'on', expectedRevision: policy.revision }),
            200,
          )
        }
      }
      await writeFile(join(fx.scratch, 'gate'), '')
      await subtitleOwnerRunSettled(fx.store, review.id)
      const done = await fx.json(await fx.call(`/requests/${review.id}`), 200)
      if (change === 'unchanged') {
        assert.deepEqual([done.state, done.outcome], ['completed', 'published'])
        assert.ok(existsSync(target(fx)))
      } else {
        // No further publication or paid step: the owner saw EOF at that permit.
        assert.deepEqual([done.state, done.outcome], ['cancelled', 'cancelled_before_publication'])
        assert.equal(done.paidMicrousd, '0')
        assert.ok(!existsSync(target(fx)))
        const steps = fx.logged().filter((l) => l.op === 'run').length
        assert.equal(steps >= 1, true)
      }
      assert.equal(done.held, false)
      assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
      // The recorded receipt stays readable, and a repeated confirmation never replays work.
      const again = await fx.json(await confirm(fx, review, step === 'paid'), 200)
      assert.equal(again.state, done.state)
      assert.equal(runs(fx), 1)
    })

for (const step of ['publish', 'paid'] as const)
  test(`server shutdown while the owner waits before ${step} is reconciled, never replayed`, async (t) => {
    const fx = await fixture(t, `shutdown-${step}`, { db: 'lantern.sqlite' })
    const review = await heldRun(fx, step)
    const settled = subtitleOwnerRunSettled(fx.store, review.id)
    fx.store.close()
    await writeFile(join(fx.scratch, 'gate'), '')
    await settled
    fx.reopen()
    const done = await fx.json(
      await fx.call(`/requests/${review.id}/reconcile`, 'POST', { digest: review.digest }),
      200,
    )
    assert.deepEqual([done.state, done.paidMicrousd], ['cancelled', '0'])
    assert.ok(!existsSync(target(fx)))
    assert.equal(runs(fx), 1)
  })

const competing = [
  {
    name: 'policy turned off',
    sql: ["UPDATE subtitle_owner_policy SET state='off',revision=revision+1"],
    status: 409,
  },
  {
    name: 'policy reactivated at a new revision',
    sql: ['UPDATE subtitle_owner_policy SET revision=revision+1'],
    status: 409,
  },
  { name: 'unchanged control', sql: [] as string[], status: 202 },
]
for (const scenario of competing)
  test(`confirmation rechecks policy after a competing writer: ${scenario.name}`, async (t) => {
    const fx = await fixture(t, 'confirm-writer', { db: 'lantern.sqlite' })
    await fx.enable()
    const review = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
    const ready = join(fx.scratch, 'writer-ready'),
      outcome = join(fx.scratch, 'writer-outcome')
    const transaction = fx.store.transaction.bind(fx.store)
    let child: ChildProcess | undefined,
      done: Promise<void> | undefined,
      waitedFrom = 0,
      enteredAt = 0
    fx.store.transaction = <T>(fn: () => T): T => {
      // Only the confirmation's claim/write transaction is aligned with the writer.
      if (!child && String(fn).includes('INSERT INTO media_claims VALUES')) {
        child = spawn(
          process.execPath,
          [
            '--experimental-strip-types',
            WRITER,
            fx.database,
            ready,
            outcome,
            JSON.stringify(scenario.sql),
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        )
        done = new Promise<void>((accept, reject) =>
          child!.once('close', (code) =>
            code === 0 ? accept() : reject(new Error(`writer ${code}`)),
          ),
        )
        void done.catch(() => {})
        const deadline = Date.now() + 5000
        while (!existsSync(ready) && Date.now() < deadline) sleep(10)
        assert.ok(existsSync(ready), 'a separate process holds the real write lock')
        waitedFrom = Date.now()
        return transaction(() => {
          enteredAt = Date.now()
          return fn()
        })
      }
      return transaction(fn)
    }
    const response = await confirm(fx, review)
    const text = await response.text()
    await done
    const timing = JSON.parse(readFileSync(outcome, 'utf8'))
    assert.ok(enteredAt - waitedFrom >= 250, 'the confirmation really waited on the writer')
    assert.ok(enteredAt >= timing.committingAt)
    assert.equal(response.status, scenario.status, text)
    if (scenario.status === 202) await subtitleOwnerRunSettled(fx.store, review.id)
    else {
      assert.equal(
        fx.store.one('SELECT state FROM subtitle_owner_requests WHERE id=?', review.id)!.state,
        'reviewed',
      )
      assert.equal(runs(fx), 0)
      assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
    }
  })

const identities: { name: string; identity: Fake['identity'] }[] = [
  { name: 'another request id', identity: { op: 'run', requestId: 'f'.repeat(32) } },
  { name: 'another owner digest', identity: { op: 'run', digest: 'f'.repeat(64) } },
  { name: 'no request id', identity: { op: 'run', drop: ['requestId'] } },
  { name: 'no digest', identity: { op: 'run', drop: ['digest'] } },
  { name: 'malformed id', identity: { op: 'run', requestId: 42 } },
]
for (const scenario of identities)
  test(`a run answer with ${scenario.name} settles nothing`, async (t) => {
    const fx = await fixture(t, 'identity-run')
    await fx.enable()
    await fx.fake({ identity: scenario.identity })
    const review = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
    await fx.json(await confirm(fx, review), 202)
    await subtitleOwnerRunSettled(fx.store, review.id)
    const done = await fx.json(await fx.call(`/requests/${review.id}`), 200)
    assert.deepEqual(
      [done.state, done.outcome, done.published],
      ['unknown', 'owner_identity_mismatch', null],
    )
    // The owner process closed: the claim follows the actual-closure rule, not the answer.
    assert.equal(done.held, false)
    // Reconciliation with an exact status answer adopts the true recorded outcome.
    await fx.fake({})
    const exact = await fx.json(
      await fx.call(`/requests/${review.id}/reconcile`, 'POST', { digest: review.digest }),
      200,
    )
    assert.deepEqual([exact.state, exact.outcome], ['completed', 'published'])
    assert.equal(runs(fx), 1)
  })

for (const scenario of [
  { name: 'another request id', identity: { op: 'status', requestId: 'f'.repeat(32) } },
  { name: 'another owner digest', identity: { op: 'status', digest: 'f'.repeat(64) } },
  { name: 'no digest', identity: { op: 'status', drop: ['digest'] } },
  { name: 'exact control', identity: undefined },
])
  test(`a late status answer with ${scenario.name}`, async (t) => {
    const fx = await fixture(t, 'identity-status', { db: 'lantern.sqlite' })
    await fx.enable()
    await fx.fake({ mode: 'wait-before-publish' })
    const review = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
    await fx.json(await confirm(fx, review), 202)
    const settled = subtitleOwnerRunSettled(fx.store, review.id)
    fx.store.close() // The run's own answer is lost with the server.
    await writeFile(join(fx.scratch, 'gate'), '')
    await settled
    fx.reopen()
    await fx.fake({ ...(scenario.identity ? { identity: scenario.identity } : {}) })
    const done = await fx.json(
      await fx.call(`/requests/${review.id}/reconcile`, 'POST', { digest: review.digest }),
      200,
    )
    if (scenario.identity)
      assert.deepEqual([done.state, done.outcome], ['unknown', 'owner_identity_mismatch'])
    else assert.deepEqual([done.state, done.outcome], ['cancelled', 'cancelled_before_publication'])
    assert.equal(runs(fx), 1)
  })

test('a fresh status refusal never settles an earlier run; only the exact private identity does', async (t) => {
  const X = { requestId: 'a'.repeat(32), digest: 'b'.repeat(64) }
  // A run's own anonymous pre-parse refusal: that invocation did not start.
  assert.equal(
    readOwnerResult(
      { protocol: 1, op: 'run', ok: false, refusal: 'requests_disabled' },
      true,
      'en',
      X,
    ).state,
    'refused',
  )
  // A status invocation's refusal (anonymous or naming the request) cannot attest history.
  for (const reply of [
    { protocol: 1, op: 'status', ok: false, refusal: 'requests_disabled' },
    { protocol: 1, op: 'status', ok: false, refusal: 'request_unknown', ...X },
    { protocol: 1, op: 'status', ok: false, refusal: 'owner_catalogue_unavailable', ...X },
  ])
    assert.deepEqual(readOwnerResult(reply, true, 'en', X, 'status'), {
      state: 'unknown',
      outcome: 'owner_status_unavailable',
      receipt: null,
    })

  const fx = await fixture(t, 'anonymous-status', { db: 'lantern.sqlite' })
  await fx.enable()
  await fx.fake({ mode: 'wait-before-publish' })
  const review = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
  await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: false,
    }),
    202,
  )
  const settled = subtitleOwnerRunSettled(fx.store, review.id)
  fx.store.close() // The run's own answer is lost with the server.
  await writeFile(join(fx.scratch, 'gate'), '')
  await settled
  fx.reopen()
  const options = fx.store.options.subtitleOwner!
  // A fresh CLI that refuses before reading its request (for example: disabled).
  const refusing = join(fx.scratch, 'refusing-owner.mjs')
  await writeFile(
    refusing,
    `#!/usr/bin/env node\nconst op = process.argv[5]\nprocess.stdout.write(JSON.stringify({ protocol: 1, op, ok: false, refusal: 'requests_disabled' }) + '\\n')\nprocess.exit(3)\n`,
    { mode: 0o700 },
  )
  fx.store.options.subtitleOwner = { ...options, command: refusing }
  const still = await fx.json(
    await fx.call(`/requests/${review.id}/reconcile`, 'POST', { digest: review.digest }),
    200,
  )
  assert.deepEqual([still.state, still.outcome], ['unknown', 'owner_status_unavailable'])
  // Quiescence was proven by the lifetime lock: the claim is released, the outcome is not invented.
  assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
  // The exact status answer settles it, and nothing was ever run again.
  fx.store.options.subtitleOwner = options
  const exact = await fx.json(
    await fx.call(`/requests/${review.id}/reconcile`, 'POST', { digest: review.digest }),
    200,
  )
  assert.deepEqual([exact.state, exact.outcome], ['cancelled', 'cancelled_before_publication'])
  assert.equal(runs(fx), 1)
})
