/**
 * Reviewed permanent removal of staged orphan media (docs/recording-orphan-purge.md)
 * on top of the orphan workflow fixture: production handleRequest, on-disk
 * SQLite, generated archive files and the real compiled native helper. Only
 * the clock is simulated (it still advances); nothing is seeded into removal
 * tables. `ready` stages exact generated orphans through the real reviewed
 * staging and turns removal on through its own reviewed policy.
 */
import type { TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  recordingOrphanPurgeIdle,
  setRecordingOrphanPurgeTestHooks,
} from '../../src/server/recording-orphan-purge.ts'
import { recordingOrphanIdle } from '../../src/server/recording-orphan-workflow.ts'
import { HOUR, orphanWorkflowFixture } from './recording-orphan-workflow.ts'

export const REMOVAL = 'manage/recording-orphan-purge'
export const DAY = 24 * HOUR
export const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export async function orphanPurgeFixture(t: TestContext) {
  const f = await orphanWorkflowFixture(t)
  setRecordingOrphanPurgeTestHooks(f.store, { replyWaitMs: 15000 })
  t.after(() => recordingOrphanPurgeIdle(f.store))
  let serving = f.store
  const use = (store: typeof f.store) => {
    serving = store
    f.use(store)
  }
  const removal = (path: string, method = 'GET', body?: unknown, profile?: string, raw?: string) =>
    f.request(`${REMOVAL}/${path}`, method, body, profile, raw)
  const rok = async (path: string, body: unknown, status = 200, profile?: string) => {
    const r = await removal(path, 'POST', body, profile)
    if (r.status !== status) throw new Error(`${path}: ${r.status} ${r.text}`)
    return r.body
  }
  const rconfirm = (kind: string, review: { id: string; digest: string }, profile?: string) =>
    removal(
      `${kind}-previews/${review.id}/confirm`,
      'POST',
      { digest: review.digest, acknowledge: true },
      profile,
    )
  const removalPolicy = async (action: 'enable' | 'disable', windowDays?: number) => {
    const revision = (await removal('status')).body.policy.revision
    const review = await rok(
      'policy-previews',
      { action, expectedRevision: revision, ...(windowDays ? { windowDays } : {}) },
      201,
    )
    return rok(`policy-previews/${review.id}/confirm`, { digest: review.digest, acknowledge: true })
  }
  /** Simulated time passes; device sessions are re-created for the new time. */
  const advance = (ms: number) => {
    f.clock.offset += ms
    use(serving)
  }
  /** Staging on, the given orphans staged, removal on, and its recovery window passed. */
  const ready = async (...hashes: string[]) => {
    await f.prepare()
    const staged = await f.stage(...hashes)
    await removalPolicy('enable')
    advance(8 * DAY)
    return staged.operation
  }
  const preview = (operationId: string, hashes: string[], profile?: string) =>
    removal('purge-previews', 'POST', { operationId, hashes }, profile)
  const purge = async (operationId: string, hashes: string[]) => {
    const review = await rok('purge-previews', { operationId, hashes }, 201)
    const done = await rconfirm('purge', review)
    if (done.status !== 200) throw new Error(done.text)
    await recordingOrphanPurgeIdle(serving)
    return {
      review,
      receipt: done.body,
      operation: (await removal(`operations/${done.body.operation.id}`)).body,
    }
  }
  const reconcileRemoval = async () => {
    const review = await rok('reconcile-previews', {}, 201)
    const done = await rconfirm('reconcile', review)
    if (done.status !== 200) throw new Error(done.text)
    return { review, receipt: done.body }
  }
  const idle = async () => {
    await recordingOrphanPurgeIdle(serving)
    await recordingOrphanIdle(serving)
  }
  const bytesOf = async (path: string) => sha(await readFile(path))
  return {
    ...f,
    use,
    removal,
    rok,
    rconfirm,
    removalPolicy,
    advance,
    ready,
    preview,
    purge,
    reconcileRemoval,
    idle,
    bytesOf,
  }
}
export type OrphanPurgeFixture = Awaited<ReturnType<typeof orphanPurgeFixture>>
