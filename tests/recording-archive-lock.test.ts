import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { readFile, writeFile, rename, unlink, link, symlink, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import {
  RecordingArchiveLock,
  RecordingArchiveLockError,
} from '../src/server/recording-archive-lock.ts'
import {
  createBackup,
  verifyBackup,
  inspectArchive,
  recoverArchive,
} from '../src/server/operations.ts'
import { lifecycleFixture } from './helpers/recording-lifecycle.ts'

const busy = (error: unknown) => error instanceof RecordingArchiveLockError && error.code === 'busy'
const invalid = (error: unknown) =>
  error instanceof RecordingArchiveLockError && error.code === 'invalid'

async function fixture(t: TestContext) {
  const f = await lifecycleFixture(t)
  const identity = f.store.one("SELECT value FROM settings WHERE key='recording_storage_id'")!
    .value as string
  const root = f.store.options.recordingsRoot!
  const lock = (mode: 'backup' | 'removal') => new RecordingArchiveLock(root, identity, mode)
  const backup = (name: string) =>
    createBackup({ database: f.path, recordingsRoot: root, destination: join(f.root, name) })
  const child = async (mode: 'backup' | 'removal' | 'inherited', fd?: number) => {
    const process = spawn(
      globalThis.process.execPath,
      [
        '--experimental-strip-types',
        'tests/helpers/recording-archive-lock-child.mts',
        root,
        identity,
        mode,
      ],
      { stdio: ['ignore', 'ignore', 'pipe', fd ?? 'ignore', 'ipc'] },
    )
    let stderr = ''
    process.stderr!.on('data', (data) => (stderr += String(data)))
    t.after(async () => {
      if (process.exitCode !== null || process.signalCode !== null) return
      const closed = once(process, 'exit')
      process.kill('SIGKILL')
      await closed
    })
    await Promise.race([
      once(process, 'message'),
      once(process, 'exit').then(() => {
        throw new Error('Archive lock fixture exited before ready: ' + stderr)
      }),
    ])
    return process
  }
  return { ...f, archiveRoot: root, identity, lock, backup, child }
}

async function kill(child: ChildProcess) {
  const closed = once(child, 'exit')
  child.kill('SIGKILL')
  await closed
}

test('independent backups share the immutable marker; byte removal needs exclusive ownership', async (t) => {
  const f = await fixture(t),
    before = await f.archive(),
    native = f.native(),
    a = f.lock('backup'),
    b = f.lock('backup')
  try {
    a.check()
    a.check()
    assert.throws(() => f.lock('removal'), busy)
    a.close()
    assert.throws(() => f.lock('removal'), busy)
    b.close()
    const exclusive = f.lock('removal')
    try {
      assert.throws(() => f.lock('backup'), busy)
      assert.throws(() => f.lock('removal'), busy)
      exclusive.check()
    } finally {
      exclusive.close()
    }
    assert.equal(f.native(), native)
    assert.deepEqual(await f.archive(), before, 'no lock files or marker rewrites')
  } finally {
    a.close()
    b.close()
  }
})

test('the production online backup holds the archive from before its SQLite snapshot through the manifest', async (t) => {
  const f = await fixture(t),
    before = await f.archive(),
    native = f.native()
  const backup = f.backup('complete')
  void backup.catch(() => {})
  let pending = true,
    copiedSnapshot = false,
    duringAssetCopy = false
  void backup.finally(() => (pending = false)).catch(() => {})
  // Even a deliberately broken guard must finish its backup before fixture
  // teardown removes the live SQLite database and archive.
  try {
    assert.throws(() => f.lock('removal'), busy, 'held before the first asynchronous snapshot step')
    while (pending) {
      assert.throws(() => f.lock('removal'), busy)
      copiedSnapshot ||= existsSync(join(f.root, 'complete', 'lantern.sqlite'))
      duringAssetCopy ||=
        existsSync(join(f.root, 'complete', 'assets')) &&
        !existsSync(join(f.root, 'complete', 'manifest.json'))
      await setImmediate()
    }
    await backup
  } finally {
    await backup.catch(() => {})
  }
  assert.equal(copiedSnapshot, true)
  assert.equal(duringAssetCopy, true)
  const after = f.lock('removal')
  after.close()
  const manifest = await verifyBackup(join(f.root, 'complete'))
  assert.equal(manifest.assets.length, 5)
  assert.equal(f.native(), native)
  assert.deepEqual(await f.archive(), before)
})

test('a competing process prevents backup before any destination is created; failed copying releases its hold', async (t) => {
  const f = await fixture(t),
    owner = await f.child('removal'),
    before = await f.archive()
  await assert.rejects(f.backup('busy'), busy)
  assert.equal(existsSync(join(f.root, 'busy')), false)
  assert.deepEqual(await f.archive(), before)
  await kill(owner)
  const missing = join(f.root, 'absent.bin'),
    asset = join(f.root, 'recording-archive', 'assets', f.hashes.exclusive + '.bin')
  await rename(asset, missing)
  try {
    await assert.rejects(f.backup('failed'))
    assert.equal(existsSync(join(f.root, 'failed')), false)
    const exclusive = f.lock('removal')
    exclusive.close()
  } finally {
    await rename(missing, asset)
  }
  await f.backup('retried')
  await verifyBackup(join(f.root, 'retried'))
})

test('inventory and both repair paths use the same archive exclusion as a backup', async (t) => {
  const f = await fixture(t)
  await f.backup('recovery-source')
  const options = {
    database: f.path,
    recordingsRoot: f.archiveRoot,
    source: join(f.root, 'recovery-source'),
    quarantine: join(f.root, 'recovery-evidence'),
  }
  const before = await f.archive(),
    exclusive = f.lock('removal')
  try {
    await assert.rejects(inspectArchive(options), busy)
    await assert.rejects(inspectArchive({ ...options, repairFrom: options.source }), busy)
    await assert.rejects(recoverArchive(options), busy)
    assert.equal(existsSync(options.quarantine), false)
    assert.deepEqual(await f.archive(), before)
  } finally {
    exclusive.close()
  }
  const backup = f.lock('backup')
  try {
    assert.equal((await inspectArchive(options)).referenced, 5, 'read-only inventory can share')
    await assert.rejects(inspectArchive({ ...options, repairFrom: options.source }), busy)
    await assert.rejects(recoverArchive(options), busy)
  } finally {
    backup.close()
  }
  assert.deepEqual((await recoverArchive(options)).recovered, [])
})

test('crash releases a process lock, while an inherited effect descriptor remains protective until the child exits', async (t) => {
  const f = await fixture(t),
    process = await f.child('backup')
  assert.throws(() => f.lock('removal'), busy)
  const concurrent = f.lock('backup')
  concurrent.close()
  await kill(process)
  const owner = f.lock('removal'),
    effect = await f.child('inherited', owner.inheritedDescriptor().fd)
  owner.close()
  assert.throws(() => f.lock('backup'), busy, 'orphaned effect still owns the open description')
  assert.throws(() => f.lock('removal'), busy)
  await kill(effect)
  const next = f.lock('removal')
  next.close()
})

test('replacement, linked, symlinked, malformed or foreign ownership never acquires a usable guard', async (t) => {
  const f = await fixture(t),
    marker = join(f.root, 'recording-archive', '.owner'),
    saved = join(f.root, 'saved-owner'),
    data = await readFile(marker),
    owner = f.lock('backup')
  await rename(marker, saved)
  await writeFile(marker, data)
  assert.throws(owner.check, invalid, 'same bytes cannot replace the held inode')
  owner.close()
  await unlink(marker)
  await link(saved, marker)
  assert.throws(() => f.lock('backup'), invalid, 'linked marker cannot split ownership')
  await unlink(marker)
  await symlink(saved, marker)
  assert.throws(() => f.lock('backup'), invalid)
  await unlink(marker)
  for (const value of [
    '{}',
    'x'.repeat(4097),
    JSON.stringify({ format: 'lantern-recordings-v1', id: '0'.repeat(32) }),
    JSON.stringify({ format: 'lantern-recordings-v1', id: f.identity, unknown: 1 }),
  ]) {
    await writeFile(marker, value)
    assert.throws(() => f.lock('backup'), invalid)
    assert.equal(await readFile(marker, 'utf8'), value, 'unknown data is not repaired')
    await unlink(marker)
  }
  await rename(saved, marker)
  const good = f.lock('backup')
  const priorRoot = join(f.root, 'prior-archive')
  await rename(join(f.root, 'recording-archive'), priorRoot)
  await mkdir(join(f.root, 'recording-archive'))
  await writeFile(marker, data)
  assert.throws(good.check, invalid, 'a replaced root also invalidates the guard')
  good.close()
})
