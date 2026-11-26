import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { fork, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { OrphanArchive } from '../src/server/recording-orphan-filesystem.ts'
import { setRecordingOrphanTestHooks } from '../src/server/recording-orphan-workflow.ts'
import { orphanWorkflowFixture } from './helpers/recording-orphan-workflow.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'

after(releaseHelper)
const policy = (f: Awaited<ReturnType<typeof orphanWorkflowFixture>>) =>
  f.store.one("SELECT state,revision,reason FROM recording_orphan_policy WHERE id='recordings'")!
const message = (child: ChildProcess, expected: string) =>
  new Promise<void>((resolve, reject) => {
    child.on('message', (m) => {
      if (m === expected) resolve()
    })
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`child exited before ${expected}: ${code}`)))
  })

test('storage loss observed by a refused confirmation stays paused after storage returns', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const r = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201),
    root = f.store.options.recordingsRoot,
    before = await readFile(f.published(f.orphans.one))
  setRecordingOrphanTestHooks(f.store, {
    point(name) {
      if (name === 'before-owner') f.store.options.recordingsRoot = root + '-changed'
    },
  })
  const response = await f.confirm('stage', r)
  f.store.options.recordingsRoot = root
  assert.equal(response.status, 409)
  assert.equal(policy(f).state, 'paused')
  assert.equal((await f.orphan('status')).body.policy.state, 'paused')
  assert.deepEqual(await readFile(f.published(f.orphans.one)), before)
})

test('a lifecycle loss committed by another process during owner acquisition durably pauses', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const r = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201)
  let child: ChildProcess | undefined, exited: Promise<unknown> | undefined
  t.after(() => {
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  setRecordingOrphanTestHooks(f.store, {
    async point(name) {
      if (name !== 'before-owner') return
      child = fork(
        new URL('./helpers/recording-orphan-workflow-child.mts', import.meta.url),
        [
          f.database,
          f.recordingsRoot,
          f.helper,
          '',
          String(f.clock.offset),
          'hold',
          'lifecycle',
          '',
          '',
        ],
        {
          execArgv: ['--experimental-strip-types', '--no-warnings'],
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        },
      )
      exited = new Promise((resolve) => child!.once('exit', resolve))
      await message(child, 'ready')
      const held = message(child, 'held')
      child.send('go')
      await held
    },
  })
  const response = await f.confirm('stage', r)
  await exited
  assert.equal(response.status, 409)
  assert.equal(policy(f).state, 'paused')
  f.store.run("UPDATE recording_lifecycle_policy SET state='active' WHERE id='recordings'")
  assert.equal((await f.orphan('status')).body.policy.state, 'paused')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_orphan_operations')!.n, 0)
})

test('dependency recovery during archive closure cannot erase the refusal observation', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const r = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201)
  const close = OrphanArchive.prototype.close
  t.mock.method(OrphanArchive.prototype, 'close', async function (this: OrphanArchive) {
    f.store.run("UPDATE recording_lifecycle_policy SET state='active' WHERE id='recordings'")
    return close.call(this)
  })
  setRecordingOrphanTestHooks(f.store, {
    point(name) {
      if (name === 'before-owner')
        f.store.run("UPDATE recording_lifecycle_policy SET state='off' WHERE id='recordings'")
    },
  })
  const response = await f.confirm('stage', r)
  assert.equal(response.status, 409)
  assert.equal(policy(f).state, 'paused')
  assert.equal((await f.orphan('status')).body.policy.state, 'paused')
})

test('a failed pause write retains the observed revision until a later read saves it', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const r = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201)
  f.store.db.exec(
    "CREATE TRIGGER reject_orphan_pause BEFORE UPDATE OF state ON recording_orphan_policy WHEN NEW.state='paused' BEGIN SELECT RAISE(ABORT,'fixture pause unavailable'); END",
  )
  setRecordingOrphanTestHooks(f.store, {
    point(name) {
      if (name === 'before-owner')
        f.store.run("UPDATE recording_lifecycle_policy SET state='off' WHERE id='recordings'")
    },
  })
  const response = await f.confirm('stage', r)
  assert.ok(response.status >= 400)
  f.store.run("UPDATE recording_lifecycle_policy SET state='active' WHERE id='recordings'")
  f.store.db.exec('DROP TRIGGER reject_orphan_pause')
  assert.equal((await f.orphan('status')).body.policy.state, 'paused')
})

test('an explicit newer reviewed activation survives cleanup of the refused old revision', async (t) => {
  const f = await orphanWorkflowFixture(t)
  await f.prepare()
  const r = await f.ok('stage-previews', { hashes: [f.orphans.one] }, 201),
    revision = policy(f).revision,
    close = OrphanArchive.prototype.close
  let replaced = false
  t.mock.method(OrphanArchive.prototype, 'close', async function (this: OrphanArchive) {
    await close.call(this)
    if (replaced) return
    replaced = true
    f.store.run("UPDATE recording_lifecycle_policy SET state='active' WHERE id='recordings'")
    await f.policy('disable')
    await f.policy('enable')
  })
  setRecordingOrphanTestHooks(f.store, {
    point(name) {
      if (name === 'before-owner')
        f.store.run("UPDATE recording_lifecycle_policy SET state='off' WHERE id='recordings'")
    },
  })
  assert.equal((await f.confirm('stage', r)).status, 409)
  assert.ok(policy(f).revision > revision)
  assert.equal(policy(f).state, 'active')
})
