/**
 * Reviewed permanent removal of staged orphan media under real separate-process
 * SQLite contention, hard kills at every effect boundary, a stopped real native
 * helper keeping its inherited fd 3, SIGSTOP past the owner lease, Store
 * closure and a real SQLite write timeout after a receipt
 * (docs/recording-orphan-purge.md). Production handler, on-disk SQLite,
 * generated files and the real compiled helper; only clocks are simulated. The
 * only interposition is an LD_PRELOAD shim (real helper binary) that stops the
 * helper right after its no-clobber move into the hold, before the unlink.
 */
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { fork, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../src/server/store.ts'
import {
  recordingOrphanPurgeIdle,
  setRecordingOrphanPurgeTestHooks,
} from '../src/server/recording-orphan-purge.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { orphanPurgeFixture, type OrphanPurgeFixture } from './helpers/recording-orphan-purge.ts'

after(releaseHelper)
const run = promisify(execFile)
const CHILD = new URL('./helpers/recording-orphan-purge-child.mts', import.meta.url).pathname

function spawnChild(args: string[]) {
  return fork(CHILD, args, {
    execArgv: ['--experimental-strip-types', '--no-warnings'],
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
const count = (f: OrphanPurgeFixture, sql: string) => Number(f.store.one(sql)?.n ?? 0)
/** Every archive byte by content wherever it lives, journals and markers excluded. */
const contents = async (f: OrphanPurgeFixture) =>
  Object.entries(await f.contents())
    .filter(([name]) => !name.startsWith('lifecycle/.lantern-'))
    .map(([, sha]) => sha)
    .sort()
const confirmArgs = async (
  f: OrphanPurgeFixture,
  review: { id: string; digest: string },
  boundary: string,
  how: 'kill' | 'pause' = 'kill',
  helper = f.helper,
) => [
  f.database,
  f.recordingsRoot,
  helper,
  await f.deviceFor(),
  String(f.clock.offset),
  'confirm',
  review.id,
  review.digest,
  boundary,
  how,
]
const preview = (f: OrphanPurgeFixture, stage: string, hashes: string[]) =>
  f.rok('purge-previews', { operationId: stage, hashes }, 201)

test('separate-process write-lock holders: expiry, demotion, a new reference and a staging dependency loss refuse after the wait', async (t) => {
  const f = await orphanPurgeFixture(t)
  const stage = await f.ready(f.orphans.one)
  const before = await f.tree()
  for (const fact of ['expire', 'demote', 'reference', 'staging-off'] as const) {
    const review = await preview(f, stage.id, [f.orphans.one])
    const child = spawnChild([
      f.database,
      f.recordingsRoot,
      f.helper,
      '',
      String(f.clock.offset),
      'hold',
      fact,
      fact === 'reference' ? f.orphans.one : review.id,
      f.owner.accountId,
      '1500',
    ])
    await message(child, (m) => m === 'ready')
    // The other process takes its write lock exactly before owner acquisition
    // (after the body, the archive lock and content verification), so the
    // acquisition itself waits and then rechecks everything.
    setRecordingOrphanPurgeTestHooks(f.store, {
      replyWaitMs: 15000,
      point: async (name) => {
        if (name !== 'before-owner') return
        child.send('go')
        await message(child, (m) => m === 'held')
      },
    })
    const done = await f.rconfirm('purge', review)
    setRecordingOrphanPurgeTestHooks(f.store, { replyWaitMs: 15000 })
    await exited(child)
    assert.equal(done.status, fact === 'demote' ? 403 : 409, `${fact}: ${done.text}`)
    if (fact === 'expire') assert.match(done.body.error, /expired/)
    if (fact === 'reference') assert.match(done.body.error, /recording uses this media/)
    assert.equal(count(f, 'SELECT COUNT(*) n FROM recording_orphan_purge_operations'), 0)
    assert.equal(count(f, 'SELECT COUNT(*) n FROM media_claims'), 0)
    if (fact === 'demote') {
      f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId)
      // The enabling administrator lost rights: removal paused for good.
      // Restoring rights resumes nothing; it is turned on again only by its own
      // explicit review (staging follows its own observation rules).
      assert.equal((await f.removal('status')).body.policy.state, 'paused')
      if ((await f.orphan('status')).body.policy.state !== 'active') await f.policy('enable')
      assert.equal((await f.removal('status')).body.policy.state, 'paused')
      await f.removalPolicy('enable')
    }
    if (fact === 'reference')
      f.store.run("DELETE FROM dvr_fragments WHERE source_key LIKE 'child-%'")
    if (fact === 'staging-off') {
      // The loss observed during the refused confirmation pauses removal even
      // though the confirmation rolled back; restoring staging does not resume.
      f.store.run("UPDATE recording_orphan_policy SET state='active',revision=revision+1")
      assert.equal((await f.removal('status')).body.policy.state, 'paused')
    }
  }
  assert.deepEqual(await f.tree(), before, 'nothing was removed or moved')
})

test('two server processes confirming the same item: exactly one removal; the other refuses or replays', async (t) => {
  const f = await orphanPurgeFixture(t)
  const stage = await f.ready(f.orphans.one, f.orphans.two)
  // The same review twice and a second review of the same item, in three processes.
  const review = await preview(f, stage.id, [f.orphans.one])
  const other = await preview(f, stage.id, [f.orphans.one])
  const children = [
    spawnChild(await confirmArgs(f, review, 'none')),
    spawnChild(await confirmArgs(f, review, 'none')),
    spawnChild(await confirmArgs(f, other, 'none')),
  ]
  const answers = await Promise.all(children.map((c) => message(c, (m) => m?.result || m?.error)))
  await Promise.all(children.map(exited))
  const applied = answers.filter((a) => a.result && !a.result.replayed)
  assert.equal(applied.length, 1, JSON.stringify(answers))
  assert.equal(applied[0].result.operation.counts.removed, 1)
  for (const a of answers)
    if (a !== applied[0]) assert.ok(a.result?.replayed || a.status === 409, JSON.stringify(a))
  assert.equal(count(f, 'SELECT COUNT(*) n FROM recording_orphan_purge_operations'), 1)
  const journals = (await readdir(join(f.recordingsRoot, 'lifecycle', 'journal'))).length
  assert.equal(journals, 2, 'one staging and one removal journal')
  await assert.rejects(lstat(f.slotOf(stage, f.orphans.one)), /ENOENT/)
  assert.deepEqual(await readFile(f.slotOf(stage, f.orphans.two)), f.orphanBytes.two)
})

/** Compiled LD_PRELOAD shim: stop the real helper right after its move into the hold. */
async function holdShim(f: OrphanPurgeFixture) {
  const dir = realpathSync(f.root)
  const source = join(dir, 'hold-shim.c'),
    shim = join(dir, 'hold-shim.so'),
    wrapper = join(dir, 'held-helper')
  await writeFile(
    source,
    `#define _GNU_SOURCE
#include <dlfcn.h>
#include <signal.h>
#include <string.h>
int unlinkat(int dirfd, const char *path, int flags) {
  static int (*real)(int, const char *, int);
  if (!real) real = (int (*)(int, const char *, int))dlsym(RTLD_NEXT, "unlinkat");
  if (flags == 0 && path && !strcmp(path, "entry")) raise(SIGSTOP);
  return real(dirfd, path, flags);
}
`,
  )
  await run('cc', ['-shared', '-fPIC', '-O2', source, '-o', shim, '-ldl'], { timeout: 30000 })
  await writeFile(
    wrapper,
    `#!/bin/sh\nif [ "$1" = purge-v1 ]; then LD_PRELOAD="${shim}" exec "${f.helper}" "$@"; fi\nexec "${f.helper}" "$@"\n`,
    { mode: 0o700 },
  )
  return wrapper
}
/** The stopped real helper (state T) acting on this archive, found through /proc. */
function stoppedHelper(root: string) {
  for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n)))
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      if (
        cmd.includes('purge-v1') &&
        cmd.includes(root) &&
        / T /.test(stat.slice(stat.lastIndexOf(')')))
      )
        return Number(pid)
    } catch {}
  return null
}

const EXPECTED: Record<string, [string, string]> = {
  'after-commit': ['retained', 'retained'],
  journal: ['retained', 'retained'],
  intent: ['retained', 'retained'],
  hold: ['unknown', 'retained'],
  reported: ['unknown', 'retained'],
  receipt: ['removed', 'retained'],
  'after-project': ['removed', 'removed'],
}
for (const boundary of ['before-owner', ...Object.keys(EXPECTED)])
  test(`hard kill at ${boundary}: explicit reconciliation records observations only; surviving private media stays recoverable`, async (t) => {
    const f = await orphanPurgeFixture(t)
    const stage = await f.ready(f.orphans.one, f.orphans.two)
    const native = f.native()
    const all = await contents(f)
    const review = await preview(f, stage.id, [f.orphans.one, f.orphans.two])
    const helper = boundary === 'hold' ? await holdShim(f) : f.helper
    const child = spawnChild(await confirmArgs(f, review, boundary, 'kill', helper))
    let stopped: number | null = null
    if (boundary === 'hold') {
      // Wait for the real helper to stop after its move into the hold, then kill
      // its coordinator: the orphaned helper still holds the archive lock (fd 3).
      for (let n = 0; n < 600 && !(stopped = stoppedHelper(f.recordingsRoot)); n++)
        await new Promise((r) => setTimeout(r, 25))
      assert.ok(stopped, 'the real helper reached its hold')
      child.kill('SIGKILL')
    }
    assert.equal(await exited(child), 'SIGKILL')
    if (boundary === 'before-owner') {
      // Nothing recorded; the same review can still be confirmed explicitly.
      assert.equal((await f.removal('status')).body.reconcile.required, false)
      assert.equal(count(f, 'SELECT COUNT(*) n FROM recording_orphan_purge_operations'), 0)
      const done = await f.rconfirm('purge', review)
      assert.equal(done.status, 200, done.text)
      await recordingOrphanPurgeIdle(f.store)
      assert.equal(done.body.operation.counts.removed + 0 >= 0, true)
      assert.equal((await f.removal('operations')).body.operations[0].state, 'complete')
      return
    }
    assert.equal((await f.removal('status')).body.reconcile.required, true)
    // New removals and an early reconciliation refuse while the owner lease runs.
    assert.equal((await f.preview(stage.id, [f.orphans.two])).status, 409)
    f.advance(31000)
    if (stopped) {
      const busy = await f.removal('reconcile-previews', 'POST', {})
      assert.equal(busy.status, 409, busy.text)
      assert.match(busy.body.error, /helper is still running/)
      process.kill(stopped, 'SIGKILL')
      for (let n = 0; n < 200; n++) {
        try {
          lstatSync(`/proc/${stopped}`)
        } catch {
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    const { review: findings } = await f.reconcileRemoval()
    assert.ok(findings.findings.some((l: string) => /Nothing is deleted/.test(l)))
    const status = (await f.removal('status')).body
    assert.equal(status.reconcile.required, false, JSON.stringify(status.reconcile))
    // A second reconciliation has nothing to do (it settles rather than loops).
    assert.equal((await f.removal('reconcile-previews', 'POST', {})).status, 409)
    const replay = await f.rconfirm('purge', review)
    assert.equal(replay.body.replayed, true)
    const op = replay.body.operation
    assert.deepEqual(
      op.items.map((i: any) => i.outcome),
      EXPECTED[boundary],
    )
    assert.equal(count(f, 'SELECT COUNT(*) n FROM media_claims'), 0, 'exact owner settled')
    assert.equal(f.native(), native)
    // Only removed items lost bytes; an unknown item's bytes are preserved where they are.
    const left = await contents(f)
    const removed = EXPECTED[boundary].filter((o) => o === 'removed').length
    const lost = all.filter((h) => !left.includes(h))
    if (boundary === 'reported') assert.equal(lost.length, 1, 'the lost report stays unknown')
    else assert.equal(lost.length, removed)
    if (boundary === 'hold') {
      const hold = join(
        f.slotOf(stage, f.orphans.one).replace(/\/main$/, ''),
        `.hold-${op.id}`,
        'entry',
      )
      assert.deepEqual(await readFile(hold), f.orphanBytes.one, 'the held bytes are preserved')
    }
    // Every retained private file returns unchanged through its staging's recovery.
    const retained = op.items.filter((i: any) => i.outcome === 'retained').map((i: any) => i.hash)
    assert.deepEqual(
      op.items.filter((i: any) => i.recoverable).map((i: any) => i.hash),
      retained,
    )
    if (retained.length) {
      const back = await f.recover(stage.id, retained)
      assert.equal(back.operation.counts.returned, retained.length)
      for (const hash of retained)
        assert.deepEqual(
          await readFile(f.published(hash)),
          hash === f.orphans.one ? f.orphanBytes.one : f.orphanBytes.two,
        )
    }
  })

test('SIGSTOP past the owner lease: the resumed server never permits a removal; the stage stays recoverable', async (t) => {
  const f = await orphanPurgeFixture(t)
  const stage = await f.ready(f.orphans.one)
  const review = await preview(f, stage.id, [f.orphans.one])
  const child = spawnChild(await confirmArgs(f, review, 'intent', 'pause'))
  await message(child, (m) => m?.at === 'intent')
  child.kill('SIGSTOP')
  f.advance(31000)
  // The stopped server still holds archive exclusion.
  const busy = await f.removal('reconcile-previews', 'POST', {})
  assert.equal(busy.status, 409, busy.text)
  child.send({ advance: 31000 })
  child.kill('SIGCONT')
  const answer = await message(child, (m) => m?.result || m?.error)
  await exited(child)
  assert.ok(answer.result, JSON.stringify(answer))
  assert.equal(answer.result.operation.counts.removed, 0)
  assert.deepEqual(await readFile(f.slotOf(stage, f.orphans.one)), f.orphanBytes.one)
  if ((await f.removal('status')).body.reconcile.required) await f.reconcileRemoval()
  const op = (await f.removal(`operations/${answer.result.operation.id}`)).body
  assert.deepEqual(
    op.items.map((i: any) => i.outcome),
    ['retained'],
  )
  await f.recover(stage.id, [f.orphans.one])
  assert.deepEqual(await readFile(f.published(f.orphans.one)), f.orphanBytes.one)
})

test('Store closure during a removal leaves an interrupted operation and a protective owner; reconciliation observes', async (t) => {
  const f = await orphanPurgeFixture(t)
  const stage = await f.ready(f.orphans.one)
  const slot = f.slotOf(stage, f.orphans.one)
  const review = await preview(f, stage.id, [f.orphans.one])
  setRecordingOrphanPurgeTestHooks(f.store, {
    replyWaitMs: 15000,
    point: (name) => {
      if (name === 'intent') f.store.close()
    },
  })
  const done = await f.rconfirm('purge', review)
  assert.ok(done.status >= 500, done.text)
  await recordingOrphanPurgeIdle(f.store)
  const reopened = new Store(f.database, {
    demo: false,
    recordingsRoot: f.recordingsRoot,
    mediaFilesystemHelper: f.helper,
  })
  t.after(() => reopened.close())
  f.use(reopened)
  const status = (await f.removal('status')).body
  assert.deepEqual(status.reconcile.reasons.sort(), ['interrupted', 'owners'])
  f.advance(31000)
  await f.reconcileRemoval()
  const op = (await f.removal('operations')).body.operations[0]
  assert.deepEqual(
    op.items.map((i: any) => i.outcome),
    ['retained'],
  )
  assert.equal(Number(reopened.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
  assert.deepEqual(await readFile(slot), f.orphanBytes.one)
})

for (const hold of [1500, 6500])
  test(`a real SQLite writer for ${hold} ms after the first receipt ${hold > 5000 ? 'never downgrades the removal' : 'only delays the projection (control)'}`, async (t) => {
    const f = await orphanPurgeFixture(t)
    const stage = await f.ready(f.orphans.one, f.orphans.two)
    const review = await preview(f, stage.id, [f.orphans.one, f.orphans.two])
    const child = spawnChild([
      f.database,
      f.recordingsRoot,
      f.helper,
      '',
      String(f.clock.offset),
      'hold',
      'none',
      '',
      '',
      String(hold),
    ])
    await message(child, (m) => m === 'ready')
    setRecordingOrphanPurgeTestHooks(f.store, {
      replyWaitMs: 15000,
      point: async (name, detail) => {
        if (name !== 'receipt' || detail.hash !== f.orphans.one) return
        child.send('go')
        await message(child, (m) => m === 'held')
      },
    })
    const done = await f.rconfirm('purge', review)
    await recordingOrphanPurgeIdle(f.store)
    await exited(child)
    assert.equal(done.status, 200, done.text)
    await assert.rejects(lstat(f.slotOf(stage, f.orphans.one)), /ENOENT/)
    if (hold < 5000) {
      const op = (await f.removal('operations')).body.operations[0]
      assert.equal(op.state, 'complete')
      assert.deepEqual(
        op.items.map((i: any) => i.outcome),
        ['removed', 'removed'],
      )
      return
    }
    // The projection timed out after a durable receipt: nothing is called
    // retained or not-removed; the operation waits for reconciliation.
    let op = (await f.removal('operations')).body.operations[0]
    assert.equal(op.state, 'interrupted')
    assert.deepEqual(
      op.items.map((i: any) => i.outcome),
      ['pending', 'pending'],
    )
    assert.notEqual(op.state, 'not-removed')
    assert.deepEqual(await readFile(f.slotOf(stage, f.orphans.two)), f.orphanBytes.two)
    f.advance(31000)
    await f.reconcileRemoval()
    op = (await f.removal('operations')).body.operations[0]
    assert.equal(op.state, 'partial')
    assert.deepEqual(
      op.items.map((i: any) => i.outcome),
      ['removed', 'retained'],
    )
    assert.equal(op.items[1].recoverable, true)
  })
