/**
 * Reviewed return of staged recording media (docs/recording-purge-return.md) on
 * top of the purge fixture: production handleRequest, on-disk SQLite, the
 * generated archive and the real compiled native helper. Staging with zero
 * removals uses real stops only: a permanent keep committed at the first
 * `moved` boundary, or a private item directory made read-only at each `moved`
 * boundary so the real `purge-v1` refuses to create its hold (nothing removed).
 */
import type { TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import { chmod, lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { id } from '../../src/server/store.ts'
import { recordingPurgeIdle, setRecordingPurgeTestHooks } from '../../src/server/recording-purge.ts'
import { purgeFixture, DAY } from './recording-purge.ts'

export async function returnFixture(t: TestContext) {
  const f = await purgeFixture(t)
  const keep = async (key: keyof typeof f.ids) => {
    const r = await f.call('manage/media-keep/keep', 'POST', {
      scope: { kind: 'recording', id: f.ids[key] },
      expectedRevision: 0,
      requestId: id(),
    })
    if (r.status !== 201) throw new Error(r.text)
  }
  /** A real zero-removal purge of these recordings: every candidate ends staged or retained. */
  const stage = async (mode: 'keep' | 'readonly', ...keys: (keyof typeof f.ids)[]) => {
    const locked: string[] = []
    let kept = false
    setRecordingPurgeTestHooks(f.store, {
      clockOffset: 8 * DAY,
      replyWaitMs: 10000,
      point: async (name, detail) => {
        if (name !== 'moved') return
        if (mode === 'keep' && !kept) {
          kept = true
          await keep(keys[0])
        } else if (mode === 'readonly') {
          const items = join(f.recordingsRoot, 'lifecycle', 'items', detail.operation)
          for (const item of await readdir(items)) {
            const path = join(items, item)
            if ((await readdir(path)).includes('main') && !locked.includes(path)) {
              await chmod(path, 0o500)
              locked.push(path)
            }
          }
        }
      },
    })
    const r = await f.review(...keys)
    if (r.status !== 201) throw new Error(r.text)
    const done = await f.confirm('purge', r.body)
    if (done.status !== 200) throw new Error(done.text)
    await recordingPurgeIdle(f.store)
    for (const path of locked) await chmod(path, 0o700)
    setRecordingPurgeTestHooks(f.store, { clockOffset: 8 * DAY, replyWaitMs: 10000 })
    return (await f.purge(`operations/${done.body.operation.id}`)).body
  }
  const returnReview = (operationId: string, profile?: string) =>
    f.purge('return-previews', 'POST', { operationId }, profile)
  const returnConfirm = (review: { id: string; digest: string }, profile?: string) =>
    f.purge(
      `return-previews/${review.id}/confirm`,
      'POST',
      { digest: review.digest, acknowledge: true },
      profile,
    )
  /** Review + confirm + wait; throws on refusal. */
  const giveBack = async (operationId: string) => {
    const review = await returnReview(operationId)
    if (review.status !== 201) throw new Error(review.text)
    const done = await returnConfirm(review.body)
    if (done.status !== 200) throw new Error(done.text)
    await recordingPurgeIdle(f.store)
    return {
      review: review.body,
      receipt: done.body,
      result: (await f.purge(`returns/${done.body.return.id}`)).body,
    }
  }
  /** The existing explicit metadata recovery of the given hide. */
  const recover = async (...keys: (keyof typeof f.ids)[]) => {
    const operationId = (await f.status(keys[0])).operationId
    const review = await f.recoveryReview(operationId, ...keys)
    if (review.status !== 201) throw new Error(review.text)
    const done = await f.life(`recovery-previews/${review.body.id}/confirm`, 'POST', {
      digest: review.body.digest,
      acknowledge: true,
    })
    if (done.status !== 200) throw new Error(done.text)
    return done.body
  }
  /** Every published asset: name → [inode, sha256 of bytes]. */
  const published = async () => {
    const out: Record<string, [string, string]> = {}
    for (const name of (await readdir(join(f.recordingsRoot, 'assets'))).sort()) {
      const path = join(f.recordingsRoot, 'assets', name)
      out[name] = [
        String((await lstat(path, { bigint: true })).ino),
        createHash('sha256')
          .update(await readFile(path))
          .digest('hex'),
      ]
    }
    return out
  }
  /** Every private slot file: relative path → [inode, sha256]. */
  const privateFiles = async () => {
    const out: Record<string, [string, string]> = {}
    const walk = async (dir: string, prefix: string) => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        const path = join(dir, e.name)
        if (e.isDirectory()) await walk(path, prefix + e.name + '/')
        else
          out[prefix + e.name] = [
            String((await lstat(path, { bigint: true })).ino),
            createHash('sha256')
              .update(await readFile(path))
              .digest('hex'),
          ]
      }
    }
    await walk(join(f.recordingsRoot, 'lifecycle', 'items'), '')
    return out
  }
  return {
    ...f,
    keep,
    stage,
    returnReview,
    returnConfirm,
    giveBack,
    recover,
    published,
    privateFiles,
  }
}
export type ReturnFixture = Awaited<ReturnType<typeof returnFixture>>
