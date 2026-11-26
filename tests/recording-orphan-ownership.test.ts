import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fork, spawn, type ChildProcess } from 'node:child_process'
import { readlinkSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { buildMediaFilesystem } from '../scripts/build-media-fs.mts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { archiveAssetScope } from '../src/server/archive-claims.ts'
import { RecordingArchiveLock } from '../src/server/recording-archive-lock.ts'
import { OrphanArchive } from '../src/server/recording-orphan-filesystem.ts'
import { recordingOrphanMetadata } from '../src/server/recording-orphan-inventory.ts'
import {
  acquireRecordingOrphanOwner,
  ensureRecordingOrphanClaimSchema,
  settleRecordingOrphanOwners,
  type RecordingOrphanOwner,
} from '../src/server/recording-orphan-ownership.ts'
import { orphanFixture } from './helpers/recording-orphans.ts'

let directory: string | undefined, helper: string
before(async () => {
  if (process.env.LANTERN_TEST_MEDIA_FS_HELPER) {
    helper = process.env.LANTERN_TEST_MEDIA_FS_HELPER
    return
  }
  const base = process.env.TMPDIR ?? resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  directory = await mkdtemp(join(base, 'orphan-owner-tools-'))
  helper = await buildMediaFilesystem(directory)
})
after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
})
async function owned(f: Awaited<ReturnType<typeof orphanFixture>>) {
  let owner: RecordingOrphanOwner | undefined
  const archive = await OrphanArchive.open(f.recordingsRoot, f.identity(), {
    helper,
    signal: f.store.lifecycle.signal,
    check: () => owner?.check(),
  })
  try {
    const plan = await archive.prepareStage([f.hash])
    owner = acquireRecordingOrphanOwner(f.store, archive, plan, () => {})
    return { owner, archive, plan }
  } catch (e) {
    await archive.close()
    throw e
  }
}
const blockRelease = (f: Awaited<ReturnType<typeof orphanFixture>>, claim: string) =>
  f.store.db.exec(
    `CREATE TRIGGER fixture_release_failure BEFORE DELETE ON media_claims WHEN OLD.id='${claim}' BEGIN SELECT RAISE(ABORT,'fixture release failure'); END`,
  )

test('exact owner is attested atomically and only its full scope can be excluded from metadata evidence', async (t) => {
  const f = await orphanFixture(t)
  f.age()
  const native = f.native(),
    bytes = await f.archive(),
    o = await owned(f)
  try {
    const stat = await f.stat(f.hash)
    assert.equal(recordingOrphanMetadata(f.store.db, f.hash, stat, Date.now())?.reason, 'owned')
    assert.equal(
      recordingOrphanMetadata(f.store.db, f.hash, stat, Date.now(), o.owner.metadataOwner),
      null,
    )
    f.addReference(f.hash, 'key_asset')
    assert.equal(
      recordingOrphanMetadata(f.store.db, f.hash, stat, Date.now(), o.owner.metadataOwner)?.state,
      'referenced',
    )
    f.store.run('DELETE FROM dvr_fragments')
    assert.throws(() => f.store.run('UPDATE recording_orphan_claims SET at=0'), /Immutable/)
    assert.throws(() => f.store.run('DELETE FROM recording_orphan_claims'), /Immutable/)
    await assert.rejects(f.storage.putHeld(f.data, 'capture'), (e: any) => e.status === 409)
    const unrelated = await f.storage.putHeld(Buffer.from('disjoint publication'), 'capture')
    unrelated.release()
    const deadline = Number(
      f.store.one('SELECT lease_until FROM media_claims WHERE id=?', o.owner.reference.id)!
        .lease_until,
    )
    f.age(deadline + 1)
    assert.equal(o.owner.metadataOwner.valid(f.store.db), false)
    assert.equal(
      recordingOrphanMetadata(f.store.db, f.hash, stat, Date.now(), o.owner.metadataOwner)?.reason,
      'claim-unknown',
    )
  } finally {
    assert.equal(await o.owner.close(), true)
  }
  assert.equal(f.native(), native)
  assert.deepEqual((await f.archive())[f.hash + '.bin'], bytes[f.hash + '.bin'])
  assert.equal((await f.storage.putHeld(f.data, 'capture')).release(), true)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
})

test('abandoning after failed release fences the old owner; only exact expired evidence is retired', async (t) => {
  const f = await orphanFixture(t),
    o = await owned(f)
  blockRelease(f, o.owner.reference.id)
  assert.equal(await o.owner.close(), false)
  assert.throws(o.owner.check, (e: any) => e.status === 409)
  assert.deepEqual(await settleRecordingOrphanOwners(f.store), { retired: 0, protected: 0 })
  f.store.db.exec('DROP TRIGGER fixture_release_failure')
  const foreign = acquireMediaClaim(f.store, 'lifecycle', [archiveAssetScope('f'.repeat(64))])
  foreign.abandon()
  assert.throws(foreign.check, (e: any) => e.status === 409)
  f.age(Date.now() + 31000)
  assert.deepEqual(await settleRecordingOrphanOwners(f.store, [o.plan.operation]), {
    retired: 1,
    protected: 0,
  })
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM media_claims')!.n,
    1,
    'evidence-free foreign owner survives',
  )
  assert.throws(o.owner.check, (e: any) => e.status === 409)
  foreign.release()
})

test('close retains the claim until the archive guard has actually finished closing', async (t) => {
  const f = await orphanFixture(t),
    o = await owned(f)
  const close = o.archive.close.bind(o.archive)
  let finish!: () => void
  const gate = new Promise<void>((resolve) => {
    finish = resolve
  })
  t.mock.method(o.archive, 'close', async () => {
    await gate
    await close()
  })
  const closing = o.owner.close()
  try {
    await delay(10)
    assert.ok(f.store.one('SELECT 1 FROM media_claims WHERE id=?', o.owner.reference.id))
    await assert.rejects(f.storage.putHeld(f.data, 'capture'), (e: any) => e.status === 409)
  } finally {
    finish()
    assert.equal(await closing, true)
  }
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
})

test('changed owner, kind, time, physical scope, parent, ordinal or added/missing scope stays protective', async (t) => {
  for (const change of [
    'owner',
    'kind',
    'created',
    'physical',
    'parent',
    'ordinal',
    'extra',
    'missing',
  ]) {
    const f = await orphanFixture(t),
      o = await owned(f),
      id = o.owner.reference.id
    if (change === 'owner')
      f.store.run('UPDATE media_claims SET owner=? WHERE id=?', 'e'.repeat(32), id)
    if (change === 'kind') f.store.run("UPDATE media_claims SET kind='playback' WHERE id=?", id)
    if (change === 'created')
      f.store.run('UPDATE media_claims SET created_at=created_at-1 WHERE id=?', id)
    if (change === 'physical')
      f.store.run("UPDATE media_claim_resources SET inode='999' WHERE claim_id=?", id)
    if (change === 'parent')
      f.store.run('UPDATE media_claim_resources SET library_id=NULL WHERE claim_id=?', id)
    if (change === 'ordinal')
      f.store.run('UPDATE media_claim_resources SET ordinal=1 WHERE claim_id=?', id)
    if (change === 'extra')
      f.store.run(
        "INSERT INTO media_claim_resources VALUES(?,1,'asset',?,NULL,NULL,NULL)",
        id,
        'f'.repeat(64),
      )
    if (change === 'missing') f.store.run('DELETE FROM media_claim_resources WHERE claim_id=?', id)
    if (change === 'missing')
      assert.equal(
        recordingOrphanMetadata(f.store.db, f.hash, await f.stat(f.hash), Date.now())?.reason,
        'claim-unknown',
      )
    assert.throws(o.owner.check, (e: any) => e.status === 409, change)
    assert.equal(await o.owner.close(), false, change)
    f.age(Date.now() + 31000)
    assert.deepEqual(
      await settleRecordingOrphanOwners(f.store, [o.plan.operation]),
      { retired: 0, protected: 1 },
      change,
    )
    assert.ok(f.store.one('SELECT 1 FROM media_claims WHERE id=?', id), change)
  }
})

test('authority is rechecked after a real SQLite claim wait, and asynchronous checks never acquire an owner', async (t) => {
  const f = await orphanFixture(t)
  ensureRecordingOrphanClaimSchema(f.store)
  f.store.run("UPDATE accounts SET is_admin=1 WHERE id='account'")
  const archive = await OrphanArchive.open(f.recordingsRoot, f.identity(), {
    helper,
    signal: f.store.lifecycle.signal,
    check: () => {},
  })
  const plan = await archive.prepareStage([f.hash])
  const script = `import {DatabaseSync} from 'node:sqlite';import {writeSync} from 'node:fs';
    const d=new DatabaseSync(process.argv[1]);d.exec('BEGIN IMMEDIATE');
    d.exec("UPDATE accounts SET is_admin=0 WHERE id='account'");writeSync(1,'LOCKED\\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,800);d.exec('COMMIT');d.close()`
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, f.database], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stderr.on('data', (b) => {
    output += b.toString()
  })
  const done = new Promise<number | null>((resolve) => child.once('close', resolve))
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('writer never locked')), 10000)
      child.once('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      child.once('close', () => {
        clearTimeout(timer)
        if (!output.includes('LOCKED')) reject(Error(output))
      })
      child.stdout.on('data', (b) => {
        output += b.toString()
        if (output.includes('LOCKED')) {
          clearTimeout(timer)
          resolve()
        }
      })
    })
    assert.equal(
      f.store.one("SELECT is_admin FROM accounts WHERE id='account'")!.is_admin,
      1,
      'pre-wait snapshot still sees the former authority',
    )
    assert.throws(
      () =>
        acquireRecordingOrphanOwner(f.store, archive, plan, () => {
          assert.equal(f.store.db.isTransaction, true)
          if (!f.store.one("SELECT is_admin FROM accounts WHERE id='account'")!.is_admin)
            throw Object.assign(Error('administrator revoked'), { status: 403 })
        }),
      (e: any) => e.status === 403,
    )
    assert.equal(await done, 0, output)
    assert.throws(
      () => acquireRecordingOrphanOwner(f.store, archive, plan, async () => {}),
      (e: any) => e.status === 500,
    )
    assert.equal(f.store.one('SELECT COUNT(*) n FROM recording_orphan_claims')!.n, 0)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
    assert.ok((await readFile(f.file(f.hash))).equals(f.data))
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    await done
    await archive.close()
  }
})

test('a replacement archive marker never proves exclusion of the original helper inode', async (t) => {
  const f = await orphanFixture(t),
    o = await owned(f)
  blockRelease(f, o.owner.reference.id)
  assert.equal(await o.owner.close(), false)
  f.store.db.exec('DROP TRIGGER fixture_release_failure')
  const marker = join(f.recordingsRoot, '.owner'),
    text = await readFile(marker)
  await rename(marker, marker + '.old')
  await writeFile(marker, text, { mode: 0o600 })
  f.age(Date.now() + 31000)
  assert.deepEqual(await settleRecordingOrphanOwners(f.store), { retired: 0, protected: 1 })
})

test('a completed native stage with a failed release can settle without replay, then return exact bytes', async (t) => {
  const f = await orphanFixture(t),
    native = f.native(),
    o = await owned(f),
    stat = await f.stat(f.hash)
  const result = await o.archive.execute(o.plan, o.owner.reference)
  assert.equal(result.items[0].state, 'staged')
  blockRelease(f, o.owner.reference.id)
  assert.equal(await o.owner.close(), false)
  f.store.db.exec('DROP TRIGGER fixture_release_failure')
  const journalPath = join(f.recordingsRoot, 'lifecycle', 'journal', o.plan.operation + '.jsonl')
  const journal = await readFile(journalPath)
  f.age(Date.now() + 31000)
  // A selected journal is readable through an execute-only directory, while
  // a global journal enumeration is refused by the actual filesystem.
  const journalDirectory = join(f.recordingsRoot, 'lifecycle', 'journal')
  await chmod(journalDirectory, 0o300)
  try {
    await assert.rejects(readdir(journalDirectory), { code: 'EACCES' })
    await assert.doesNotReject(async () => {
      assert.deepEqual(await settleRecordingOrphanOwners(f.store), { retired: 1, protected: 0 })
    })
  } finally {
    await chmod(journalDirectory, 0o700)
  }
  assert.ok(
    (await readFile(journalPath)).equals(journal),
    'settlement never writes or retries a journal',
  )
  let owner: RecordingOrphanOwner | undefined
  const archive = await OrphanArchive.open(f.recordingsRoot, f.identity(), {
    helper,
    signal: f.store.lifecycle.signal,
    check: () => owner?.check(),
  })
  try {
    const plan = await archive.prepareRecovery(o.plan.operation)
    owner = acquireRecordingOrphanOwner(f.store, archive, plan, () => {})
    assert.equal((await archive.execute(plan, owner.reference)).items[0].state, 'returned')
  } finally {
    if (owner) await owner.close()
    else await archive.close()
  }
  assert.ok((await readFile(f.file(f.hash))).equals(f.data))
  assert.equal((await f.stat(f.hash)).ino, stat.ino)
  assert.equal(f.native(), native)
})

const childPath = resolve(import.meta.dirname, 'helpers/recording-orphan-owner-child.mts')
function child(f: Awaited<ReturnType<typeof orphanFixture>>, point: string, binary = helper) {
  const process = fork(childPath, [f.database, f.recordingsRoot, binary, f.hash, point], {
    execArgv: ['--experimental-strip-types', '--no-warnings'],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let message: any,
    errors = ''
  process.on('message', (m) => {
    message = m
  })
  process.stderr!.on('data', (b) => {
    errors += b.toString().slice(0, 4096)
  })
  const closed = new Promise<void>((r) => process.once('close', () => r()))
  return { process, closed, message: () => message, errors: () => errors }
}
async function stop(child: ChildProcess) {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}
async function until<T>(read: () => Promise<T | null | false>, message: string): Promise<T> {
  // Monotonic timeout: the fixture also advances the wall clock for real leases.
  const start = performance.now()
  while (performance.now() - start < 20000) {
    const value = await read()
    if (value) return value
    await delay(5)
  }
  throw Error(message)
}

test('hard kills before a journal and at every fsynced boundary leave exact owners that settle only after expiry', async (t) => {
  for (const point of ['acquired', 'begin', 'intent', 'receipt', 'outcome']) {
    const f = await orphanFixture(t),
      c = child(f, point)
    try {
      await c.closed
      assert.equal(c.process.signalCode, 'SIGKILL', c.errors())
      assert.ok(c.message(), c.errors())
      const created = Number(f.store.one('SELECT created_at FROM media_claims')!.created_at)
      f.age(created + 1000)
      assert.deepEqual(await settleRecordingOrphanOwners(f.store), { retired: 0, protected: 0 })
      f.age(created + 31000)
      assert.deepEqual(await settleRecordingOrphanOwners(f.store), { retired: 1, protected: 0 })
      const { plan } = c.message()
      const path =
        point === 'receipt' || point === 'outcome'
          ? join(f.recordingsRoot, 'lifecycle', 'items', plan.operation, plan.items[0].item, 'main')
          : f.file(f.hash)
      assert.ok((await readFile(path)).equals(f.data), point)
    } finally {
      await stop(c.process)
      await c.closed
    }
  }
})

test('a real orphaned native helper keeps expired owner settlement out through inherited fd3', async (t) => {
  const f = await orphanFixture(t),
    proxy = join(f.root, 'pause-native.mjs'),
    marker = join(f.root, 'pids.json')
  await writeFile(
    proxy,
    `#!${process.execPath}\nimport {spawn} from 'node:child_process'\nimport {writeFileSync} from 'node:fs'\nconst c=spawn(${JSON.stringify(helper)},process.argv.slice(2),{stdio:['pipe','pipe','ignore',3],env:{LANG:'C',LC_ALL:'C'}})\nlet text='';c.stdout.on('data',b=>{text+=b;while(text.includes('\\n')){const at=text.indexOf('\\n'),line=text.slice(0,at);text=text.slice(at+1);if(JSON.parse(line).stage==='ready')process.kill(c.pid,'SIGSTOP');process.stdout.write(line+'\\n')}})\nprocess.stdin.once('data',b=>{c.stdin.end(b);writeFileSync(${JSON.stringify(marker)},JSON.stringify({proxy:process.pid,native:c.pid}))})\nc.on('close',()=>process.stdout.end())\n`,
  )
  await chmod(proxy, 0o700)
  const c = child(f, 'none', proxy)
  let pids: { proxy: number; native: number } | undefined
  try {
    pids = await until<{ proxy: number; native: number }>(
      async () => JSON.parse(await readFile(marker, 'utf8').catch(() => 'null')),
      'helper did not pause',
    )
    c.process.kill('SIGKILL')
    process.kill(pids.proxy, 'SIGKILL')
    await c.closed
    const reservation = f.store.one(
      'SELECT lease_until FROM media_claims WHERE id=?',
      c.message().reference.id,
    )
    assert.ok(reservation, c.errors())
    f.age(Number(reservation.lease_until) + 1)
    assert.equal(readlinkSync(`/proc/${pids.native}/fd/3`), join(f.recordingsRoot, '.owner'))
    await assert.rejects(settleRecordingOrphanOwners(f.store), (e: any) => e.code === 'busy')
    process.kill(pids.native, 'SIGCONT')
    await until(async () => {
      const stat = await readFile(`/proc/${pids!.native}/stat`, 'utf8').catch(() => null)
      return stat === null || stat.split(') ')[1]?.startsWith('Z')
    }, 'native did not exit')
    assert.deepEqual(await settleRecordingOrphanOwners(f.store), { retired: 1, protected: 0 })
    const lock = new RecordingArchiveLock(f.recordingsRoot, f.identity(), 'removal')
    lock.close()
  } finally {
    for (const pid of pids ? [pids.proxy, pids.native] : []) {
      try {
        process.kill(pid, 'SIGCONT')
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
    await stop(c.process)
    await c.closed
  }
})
