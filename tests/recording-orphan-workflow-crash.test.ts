/**
 * Reviewed recording-orphan workflow under real separate-process contention,
 * hard kills, a surviving native helper and Store closure
 * (docs/recording-orphan-workflow.md). Production handler, on-disk SQLite,
 * generated files and the real compiled helper. Only clocks are simulated.
 */
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { fork, type ChildProcess } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { lstat, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../src/server/store.ts'
import {
  recordingOrphanIdle,
  setRecordingOrphanTestHooks,
} from '../src/server/recording-orphan-workflow.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import {
  orphanWorkflowFixture,
  type OrphanWorkflowFixture,
} from './helpers/recording-orphan-workflow.ts'

after(releaseHelper)
const CHILD = new URL('./helpers/recording-orphan-workflow-child.mts', import.meta.url).pathname
const PUBLISHER = new URL('./helpers/recording-orphan-publisher.mts', import.meta.url).pathname

function spawnChild(f: OrphanWorkflowFixture, args: string[], env: Record<string, string> = {}) {
  return fork(CHILD, args, {
    execArgv: ['--experimental-strip-types', '--no-warnings'],
    env: { ...process.env, ...env },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
}
const message = (child: ChildProcess, match: (m: any) => boolean) =>
  new Promise<any>((resolve, reject) => {
    child.on('message', (m) => match(m) && resolve(m))
    child.once('exit', (code, signal) => reject(new Error(`child exited ${code} ${signal}`)))
  })
const exited = (child: ChildProcess) =>
  new Promise<string | null>((resolve) =>
    child.exitCode !== null || child.signalCode !== null
      ? resolve(child.signalCode)
      : child.once('exit', (_, signal) => resolve(signal)),
  )
/** Every archive byte by content, wherever it lives (published or private), journals excluded. */
const bytes = async (f: OrphanWorkflowFixture) =>
  Object.entries(await f.contents())
    .filter(([name]) => !name.startsWith('lifecycle/.lantern-'))
    .map(([, sha]) => sha)
    .sort()
const tableCount = (f: OrphanWorkflowFixture, sql: string, ...args: string[]) =>
  Number(f.store.one(sql, ...args)?.n ?? 0)

test('separate-process write-lock holders: review expiry, demotion and a new reference during the wait refuse without effects', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const before = await f.tree()
  for (const fact of ['expire', 'demote', 'reference'] as const) {
    const review = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201)
    const child = spawnChild(f, [
      f.database,
      f.recordingsRoot,
      f.helper,
      '',
      String(f.clock.offset),
      'hold',
      fact,
      fact === 'reference' ? f.orphans.one : review.id,
      f.owner.accountId,
    ])
    await message(child, (m) => m === 'ready')
    // The other process takes its write lock exactly at owner acquisition (after
    // the body, archive lock and content checks), so the acquisition itself waits
    // and rechecks; no incidental request-prelude write is relied upon.
    setRecordingOrphanTestHooks(f.store, {
      replyWaitMs: 15000,
      point: async (name) => {
        if (name !== 'before-owner') return
        child.send('go')
        await message(child, (m) => m === 'held')
      },
    })
    const done = await f.confirm('stage', review)
    setRecordingOrphanTestHooks(f.store, { replyWaitMs: 15000 })
    await exited(child)
    assert.equal(done.status, fact === 'demote' ? 403 : 409, `${fact}: ${done.text}`)
    if (fact === 'expire') assert.match(done.body.error, /expired/)
    if (fact === 'reference') assert.match(done.body.error, /recording uses this media/)
    if (fact === 'demote') {
      f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId)
      // The loss observed during acquisition persisted a pause; restoring rights
      // never resumes it. Only an explicit reviewed activation turns staging on.
      assert.equal((await f.orphan('status')).body.policy.state, 'paused')
      if (!(await f.orphan('status')).body.lifecycleActive) {
        await f.enable()
        for (let n = 0; n < 50 && !(await f.orphan('status')).body.lifecycleActive; n++)
          await new Promise((r) => setTimeout(r, 20))
      }
      await f.policy('enable')
      assert.equal((await f.orphan('status')).body.policy.state, 'active')
    }
    if (fact === 'reference')
      f.store.run("DELETE FROM dvr_fragments WHERE source_key LIKE 'child-%'")
    assert.equal(tableCount(f, 'SELECT COUNT(*) n FROM recording_orphan_operations'), 0)
    assert.equal(tableCount(f, 'SELECT COUNT(*) n FROM media_claims'), 0)
  }
  assert.deepEqual(await f.tree(), before, 'nothing moved')
})

test('a separate-process publisher holding the exact asset keeps it in place', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const review = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201)
  const publisher = fork(PUBLISHER, [f.database, f.recordingsRoot, f.orphans.one, 'hold'], {
    execArgv: ['--experimental-strip-types', '--no-warnings'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  t.after(() => {
    if (publisher.connected) publisher.send('stop')
  })
  await message(publisher, (m) => m?.ready)
  publisher.send('publish')
  await message(publisher, (m) => m?.published)
  const done = await f.confirm('stage', review)
  assert.equal(done.status, 409, done.text)
  publisher.send('stop')
  await exited(publisher)
  assert.deepEqual(await readFile(f.published(f.orphans.one)), f.orphanBytes.one)
  assert.equal(tableCount(f, 'SELECT COUNT(*) n FROM recording_orphan_operations'), 0)
})

for (const point of ['before-owner', 'after-commit', 'go', 'mid', 'after-execute', 'after-project'])
  test(`hard kill at ${point}: reconciliation records what happened, nothing is replayed, every byte survives`, async (t) => {
    const f = await orphanWorkflowFixture(t)
    await f.prepare()
    const native = f.native(),
      all = await bytes(f)
    const inodes = await Promise.all(
      [f.orphans.one, f.orphans.two].map(
        async (h) => (await lstat(f.published(h), { bigint: true })).ino,
      ),
    )
    const review = await f.ok('stage-previews', { hashes: [f.orphans.one, f.orphans.two] }, 201)
    const child = spawnChild(
      f,
      [
        f.database,
        f.recordingsRoot,
        f.helper,
        await f.deviceFor(),
        String(f.clock.offset),
        'confirm',
        'stage',
        review.id,
        review.digest,
        point,
      ],
      { ORPHAN_FIRST: f.orphans.one },
    )
    assert.equal(await exited(child), 'SIGKILL')
    assert.deepEqual(await bytes(f), all, 'no byte lost or duplicated')
    const status = (await f.orphan('status')).body
    if (point === 'before-owner') {
      assert.equal(status.reconcile.required, false)
      assert.equal(tableCount(f, 'SELECT COUNT(*) n FROM recording_orphan_operations'), 0)
      // Nothing was recorded; the same review can still be confirmed explicitly.
      const done = await f.confirm('stage', review)
      assert.equal(done.status, 200, done.text)
      await recordingOrphanIdle(f.store)
      assert.equal((await f.orphan('operations')).body.operations[0].state, 'complete')
      return
    }
    assert.equal(status.reconcile.required, true)
    // A stale owner never authorizes or blocks forever: wait for its lease, then reconcile.
    assert.equal(
      (await f.orphan('stage-previews', 'POST', { hashes: [f.orphans.three] })).status,
      409,
    )
    const early = await f.orphan('reconcile-previews', 'POST', {})
    if (point === 'after-project') assert.equal(early.status, 409, early.text)
    f.clock.offset += 31000
    const { review: findings, receipt } = await f.reconcile()
    assert.ok(findings.findings.length > 0)
    assert.equal(receipt.replayed, false)
    // A second reconciliation is not needed and the original confirmation replays only.
    assert.equal(
      (await f.orphan('status')).body.reconcile.required,
      false,
      JSON.stringify(findings),
    )
    const replay = await f.confirm('stage', review)
    assert.equal(replay.body.replayed, true)
    const op = replay.body.operation
    const expected: Record<string, [string, string][]> = {
      'after-commit': [
        ['not-moved', 'published'],
        ['not-moved', 'published'],
      ],
      go: [
        ['not-moved', 'published'],
        ['not-moved', 'published'],
      ],
      mid: [
        ['staged', 'private'],
        ['not-moved', 'published'],
      ],
      'after-execute': [
        ['staged', 'private'],
        ['staged', 'private'],
      ],
      'after-project': [
        ['staged', 'private'],
        ['staged', 'private'],
      ],
    }
    assert.deepEqual(
      op.items.map((i: any) => [i.outcome, i.location]),
      expected[point],
    )
    assert.equal(tableCount(f, 'SELECT COUNT(*) n FROM media_claims'), 0, 'exact owner settled')
    // Staged files return as the same inodes.
    if (op.canRecover) await f.recover(op.id)
    for (const [n, hash] of [f.orphans.one, f.orphans.two].entries())
      assert.equal((await lstat(f.published(hash), { bigint: true })).ino, inodes[n])
    assert.deepEqual(await bytes(f), all)
    assert.equal(f.native(), native)
  })

test('a surviving native helper keeps archive exclusion after its coordinator dies; reconciliation waits for it', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const marker = join(realpathSync(f.root), 'helper-finished')
  const wrapper = join(realpathSync(f.root), 'slow-helper')
  // The real helper runs, then the wrapper keeps the inherited fd 3 open.
  await writeFile(
    wrapper,
    `#!/bin/sh\n"${f.helper}" "$@"\nstatus=$?\n: > "${marker}"\nsleep 4\nexit $status\n`,
    { mode: 0o700 },
  )
  const review = await f.ok('stage-previews', { hashes: [f.orphans.one, f.orphans.two] }, 201)
  const child = spawnChild(f, [
    f.database,
    f.recordingsRoot,
    wrapper,
    await f.deviceFor(),
    String(f.clock.offset),
    'confirm',
    'stage',
    review.id,
    review.digest,
    'none',
  ])
  for (let n = 0; n < 400; n++) {
    try {
      lstatSync(marker)
      break
    } catch {
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  child.kill('SIGKILL')
  await exited(child)
  f.clock.offset += 31000
  const busy = await f.orphan('reconcile-previews', 'POST', {})
  assert.equal(busy.status, 409, busy.text)
  assert.match(busy.body.error, /helper is still running/)
  await new Promise((r) => setTimeout(r, 4500))
  const { receipt } = await f.reconcile()
  assert.equal(receipt.replayed, false)
  const op = (await f.orphan('operations')).body.operations[0]
  // The first move happened under the surviving helper; its report never arrived.
  assert.deepEqual(
    op.items.map((i: any) => [i.outcome, i.location]),
    [
      ['unknown', 'private'],
      ['not-moved', 'published'],
    ],
  )
  await f.recover(op.id)
  assert.deepEqual(await readFile(f.published(f.orphans.one)), f.orphanBytes.one)
  await rm(wrapper)
})

test('Store closure during a confirmation leaves a protective owner and an interrupted operation for reconciliation', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const all = await bytes(f)
  const review = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201)
  setRecordingOrphanTestHooks(f.store, {
    replyWaitMs: 15000,
    point: (name) => {
      if (name === 'before-execute') f.store.close()
    },
  })
  const done = await f.confirm('stage', review)
  assert.ok(done.status >= 500, done.text)
  await recordingOrphanIdle(f.store)
  const reopened = new Store(f.database, {
    demo: false,
    recordingsRoot: f.recordingsRoot,
    mediaFilesystemHelper: f.helper,
  })
  t.after(() => reopened.close())
  f.use(reopened)
  const status = (await f.orphan('status')).body
  assert.deepEqual(status.reconcile.reasons.sort(), ['interrupted', 'owners'])
  f.clock.offset += 31000
  await f.reconcile()
  const op = (await f.orphan('operations')).body.operations[0]
  assert.deepEqual(
    op.items.map((i: any) => [i.outcome, i.location]),
    [['not-moved', 'published']],
  )
  assert.equal(Number(reopened.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
  assert.deepEqual(await bytes(f), all)
})
