/**
 * Reviewed recording purge fixture (docs/recording-purge.md) on top of the
 * recording lifecycle fixture: production handleRequest, on-disk SQLite, a
 * generated content-addressed archive and the real compiled native helper.
 * A shares its payload and init segment with B and its trim copy T; A alone
 * owns `exclusive` and `key`. The dwell is passed with the test-only clock
 * offset for that comparison only; nothing is seeded into purge tables.
 */
import type { TestContext } from 'node:test'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { lifecycleFixture } from './recording-lifecycle.ts'
import { mediaHelper } from './library-quarantine.ts'
import { setRecordingPurgeTestHooks, recordingPurgeIdle } from '../../src/server/recording-purge.ts'

export const PURGE = 'manage/recording-purge'
export const DAY = 24 * 60 * 60 * 1000

export async function purgeFixture(t: TestContext, options: { dwellPassed?: boolean } = {}) {
  const f = await lifecycleFixture(t)
  f.store.options.mediaFilesystemHelper = (await mediaHelper()).helper
  setRecordingPurgeTestHooks(f.store, {
    clockOffset: options.dwellPassed === false ? 0 : 8 * DAY,
    replyWaitMs: 10000,
  })
  t.after(() => recordingPurgeIdle(f.store))
  const purge = (path: string, method = 'GET', body?: unknown, profile?: string) =>
    f.call(`${PURGE}/${path}`, method, body, profile)
  const ok = async (path: string, body: unknown, status = 200) => {
    const r = await purge(path, 'POST', body)
    if (r.status !== status) throw new Error(`${path}: ${r.status} ${r.text}`)
    return r.body
  }
  const enablePurge = async (dwellDays?: number) => {
    const revision = (await purge('status')).body.policy.revision
    const review = await ok(
      'policy-previews',
      {
        action: 'enable',
        expectedRevision: revision,
        ...(dwellDays === undefined ? {} : { dwellDays }),
      },
      201,
    )
    return ok(`policy-previews/${review.id}/confirm`, { digest: review.digest, acknowledge: true })
  }
  const disablePurge = async () => {
    const revision = (await purge('status')).body.policy.revision
    const review = await ok(
      'policy-previews',
      { action: 'disable', expectedRevision: revision },
      201,
    )
    return ok(`policy-previews/${review.id}/confirm`, { digest: review.digest, acknowledge: true })
  }
  const purgeStatus = async (key: keyof typeof f.ids) =>
    (await purge(`recordings/${f.ids[key]}`)).body
  const items = async (...keys: (keyof typeof f.ids)[]) => {
    const out = []
    for (const key of keys) {
      const s = await f.status(key)
      out.push({ id: f.ids[key], revision: s.revision, operationId: s.operationId })
    }
    return out
  }
  const review = async (...keys: (keyof typeof f.ids)[]) =>
    purge('purge-previews', 'POST', { items: await items(...keys) })
  const confirm = (
    kind: 'purge' | 'continue' | 'reconcile',
    r: { id: string; digest: string },
    profile?: string,
  ) =>
    purge(
      `${kind}-previews/${r.id}/confirm`,
      'POST',
      { digest: r.digest, acknowledge: true },
      profile,
    )
  /** Ready to purge: hide/recovery on, removal on, the given recordings hidden. */
  const prepare = async (...keys: (keyof typeof f.ids)[]) => {
    await f.enable()
    await enablePurge()
    if (keys.length) await f.hide(...keys)
  }
  const removeAll = async (...keys: (keyof typeof f.ids)[]) => {
    const r = await review(...keys)
    if (r.status !== 201) throw new Error(r.text)
    const done = await confirm('purge', r.body)
    if (done.status !== 200) throw new Error(done.text)
    await recordingPurgeIdle(f.store)
    return {
      review: r.body,
      receipt: done.body,
      operation: (await purge(`operations/${done.body.operation.id}`)).body,
    }
  }
  const assetPath = (hash: string) => join(f.recordingsRoot, 'assets', hash + '.bin')
  const lifecycleTree = async () => {
    const out: string[] = []
    const walk = async (dir: string, prefix: string) => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        out.push(prefix + e.name + (e.isDirectory() ? '/' : ''))
        if (e.isDirectory()) await walk(join(dir, e.name), prefix + e.name + '/')
      }
    }
    await walk(join(f.recordingsRoot, 'lifecycle'), '')
    return out.sort()
  }
  const purgeEvidence = () =>
    JSON.stringify(
      [
        'recording_purge_operations',
        'recording_purge_operation_items',
        'recording_purge_audit',
        'recording_purge_claims',
        'recording_purge_policy_events',
      ].map((name) =>
        f.store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
          ? f.store.all(`SELECT * FROM ${name} ORDER BY rowid`)
          : null,
      ),
    )
  return {
    ...f,
    purge,
    ok,
    enablePurge,
    disablePurge,
    purgeStatus,
    items,
    review,
    confirm,
    prepare,
    removeAll,
    assetPath,
    lifecycleTree,
    purgeEvidence,
  }
}
export type PurgeFixture = Awaited<ReturnType<typeof purgeFixture>>
