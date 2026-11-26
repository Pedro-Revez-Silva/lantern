/**
 * Reviewed recording-orphan workflow fixture (docs/recording-orphan-workflow.md)
 * on top of the recording lifecycle fixture: production handleRequest, on-disk
 * SQLite, a generated content-addressed archive and the real compiled native
 * helper. Three generated unreferenced assets are planted through the normal
 * archive writer. The clock runs 72 hours ahead (it still advances), so files
 * written now are old enough; nothing is seeded into orphan tables.
 */
import type { TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { digest, id } from '../../src/server/store.ts'
import { attachAccount, selectProfile } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import {
  recordingOrphanIdle,
  setRecordingOrphanTestHooks,
} from '../../src/server/recording-orphan-workflow.ts'
import { lifecycleFixture } from './recording-lifecycle.ts'
import { mediaHelper } from './library-quarantine.ts'

export const ORPHANS = 'manage/recording-orphans'
export const HOUR = 3600 * 1000

export async function orphanWorkflowFixture(t: TestContext) {
  const clock = { offset: 72 * HOUR }
  // Restored by hand: Bun's node:test shim (web tests) has no t.mock.
  const original = Date.now,
    real = original.bind(Date)
  Date.now = () => real() + clock.offset
  t.after(() => {
    Date.now = original
  })
  const f = await lifecycleFixture(t)
  const helper = (await mediaHelper()).helper
  f.store.options.mediaFilesystemHelper = helper
  setRecordingOrphanTestHooks(f.store, { replyWaitMs: 15000 })
  t.after(() => recordingOrphanIdle(f.store))
  const orphanBytes = {
    one: Buffer.from('generated unreferenced orphan one'),
    two: Buffer.from(Array.from({ length: 50001 }, (_, n) => (n * 13) % 251)),
    three: Buffer.from('generated unreferenced orphan three'),
  }
  const orphans = {} as Record<keyof typeof orphanBytes, string>
  for (const key of Object.keys(orphanBytes) as (keyof typeof orphanBytes)[])
    orphans[key] = await f.storage.put(orphanBytes[key])

  const writers = new Map<string, { raw: string; writes: number }>()
  // Requests go to `serving`; a test can switch it to a reopened Store on the same files.
  let serving = f.store
  const use = (store: typeof f.store) => {
    serving = store
    writers.clear()
  }
  // Rotating devices keep the 20/minute write limit from shaping a test.
  const device = async (profile: string) => {
    let current = writers.get(profile)
    if (!current || current.writes >= 15) {
      const account = serving.one('SELECT account_id FROM profiles WHERE id=?', profile)!.account_id
      const raw = id() + id()
      serving.run(
        'INSERT INTO devices (token,expires_at) VALUES (?,?)',
        digest(raw),
        Date.now() + 86400000,
      )
      attachAccount(serving, digest(raw), account)
      await selectProfile(serving, digest(raw), profile)
      current = { raw, writes: 0 }
      writers.set(profile, current)
    }
    current.writes++
    return current.raw
  }
  type Call = { status: number; body: any; text: string }
  /** Any API path through the production handler, as `profile` on `serving`. */
  const request = async (
    path: string,
    method = 'GET',
    body?: unknown,
    profile = f.owner.id,
    raw?: string,
  ): Promise<Call> => {
    const response = await handleRequest(
      serving,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${await device(profile)}`,
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          Origin: 'http://lantern.local',
          'X-Lantern-Profile': profile,
        },
        ...(method === 'GET'
          ? {}
          : { body: raw ?? (body === undefined ? '{}' : JSON.stringify(body)) }),
      }),
    )
    const text = await response.text()
    let parsed: any = null
    try {
      parsed = JSON.parse(text)
    } catch {}
    return { status: response.status, body: parsed, text }
  }
  const orphan = (
    path: string,
    method = 'GET',
    body?: unknown,
    profile = f.owner.id,
    raw?: string,
  ) => request(`${ORPHANS}/${path}`, method, body, profile, raw)
  const ok = async (path: string, body: unknown, status = 200, profile?: string) => {
    const r = await orphan(path, 'POST', body, profile)
    if (r.status !== status) throw new Error(`${path}: ${r.status} ${r.text}`)
    return r.body
  }
  const confirm = (kind: string, review: { id: string; digest: string }, profile?: string) =>
    orphan(
      `${kind}-previews/${review.id}/confirm`,
      'POST',
      { digest: review.digest, acknowledge: true },
      profile,
    )
  const policy = async (action: 'enable' | 'disable') => {
    const revision = (await orphan('status')).body.policy.revision
    const review = await ok('policy-previews', { action, expectedRevision: revision }, 201)
    return ok(`policy-previews/${review.id}/confirm`, { digest: review.digest, acknowledge: true })
  }
  /** Hide/recovery on (strict viewers), then orphan staging on. */
  const prepare = async () => {
    await f.enable()
    for (let n = 0; n < 50 && !(await orphan('status')).body.lifecycleActive; n++)
      await new Promise((r) => setTimeout(r, 20))
    await policy('enable')
  }
  const stage = async (...hashes: string[]) => {
    const review = await ok('stage-previews', { hashes }, 201)
    const done = await confirm('stage', review)
    if (done.status !== 200) throw new Error(done.text)
    await recordingOrphanIdle(f.store)
    return {
      review,
      receipt: done.body,
      operation: (await orphan(`operations/${done.body.operation.id}`)).body,
    }
  }
  const recover = async (operationId: string, hashes?: string[]) => {
    const review = await ok(
      'recovery-previews',
      { operationId, ...(hashes ? { hashes } : {}) },
      201,
    )
    const done = await confirm('recovery', review)
    if (done.status !== 200) throw new Error(done.text)
    await recordingOrphanIdle(f.store)
    return {
      review,
      receipt: done.body,
      operation: (await orphan(`operations/${done.body.operation.id}`)).body,
    }
  }
  const reconcile = async () => {
    const review = await ok('reconcile-previews', {}, 201)
    const done = await confirm('reconcile', review)
    if (done.status !== 200) throw new Error(done.text)
    return { review, receipt: done.body }
  }
  const published = (hash: string) => join(f.recordingsRoot, 'assets', hash + '.bin')
  /** Path → [inode, sha256] of every archive file. */
  const tree = async () => {
    const out: Record<string, [string, string]> = {}
    const walk = async (dir: string, prefix: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) await walk(path, prefix + entry.name + '/')
        else
          out[prefix + entry.name] = [
            String((await lstat(path, { bigint: true })).ino),
            createHash('sha256')
              .update(await readFile(path))
              .digest('hex'),
          ]
      }
    }
    await walk(f.recordingsRoot, '')
    return out
  }
  /** Every non-journal archive file's bytes by name, ignoring where it lives. */
  const contents = async () =>
    Object.fromEntries(
      Object.entries(await tree())
        .filter(([name]) => !name.startsWith('lifecycle/journal/'))
        .map(([name, [, sha]]) => [name, sha]),
    )
  const slotOf = (operation: { id: string }, hash: string) => {
    const row = f.store.one(
      'SELECT owner,item FROM recording_orphan_operation_items WHERE operation_id=? AND hash=?',
      operation.id,
      hash,
    )!
    return join(f.recordingsRoot, 'lifecycle', 'items', row.owner, row.item, 'main')
  }
  const orphanEvidence = () =>
    JSON.stringify(
      [
        'recording_orphan_operations',
        'recording_orphan_operation_items',
        'recording_orphan_claims',
        'recording_orphan_policy_events',
        'recording_orphan_audit',
      ].map((name) =>
        f.store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
          ? f.store.all(`SELECT * FROM ${name} ORDER BY rowid`)
          : null,
      ),
    )
  /** A signed-in device digest for a separate process acting as `profile`. */
  const deviceFor = async (profile = f.owner.id) => {
    writers.delete(profile)
    return digest(await device(profile))
  }
  return {
    ...f,
    database: join(f.root, 'lantern.db'),
    use,
    deviceFor,
    request,
    clock,
    helper,
    orphanBytes,
    orphans,
    orphan,
    ok,
    confirm,
    policy,
    prepare,
    stage,
    recover,
    reconcile,
    published,
    tree,
    contents,
    slotOf,
    orphanEvidence,
  }
}
export type OrphanWorkflowFixture = Awaited<ReturnType<typeof orphanWorkflowFixture>>
