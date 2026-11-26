/** Native filesystem composition only: the reviewed HTTP producer is separate. */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { buildMediaFilesystem } from '../scripts/build-media-fs.mts'
import { acquireMediaClaim, type MediaClaimReference } from '../src/server/media-claims.ts'
import { archiveAssetScope } from '../src/server/archive-claims.ts'
import { RecordingArchiveLock } from '../src/server/recording-archive-lock.ts'
import { OrphanArchive, type OrphanMovePlan } from '../src/server/recording-orphan-filesystem.ts'
import { purgePaths } from '../src/server/recording-purge-fs.ts'
import { readOrphanJournal } from '../src/server/recording-orphan-journal.ts'
import { orphanFixture } from './helpers/recording-orphans.ts'

let tools: string | undefined, helper: string
before(async () => {
  if (process.env.LANTERN_TEST_MEDIA_FS_HELPER) {
    helper = process.env.LANTERN_TEST_MEDIA_FS_HELPER
    return
  }
  const base = process.env.TMPDIR ?? resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  tools = await mkdtemp(join(base, 'orphan-native-tools-'))
  helper = await buildMediaFilesystem(tools)
})
after(async () => {
  if (tools) await rm(tools, { recursive: true, force: true })
})
async function owner(
  f: Awaited<ReturnType<typeof orphanFixture>>,
  hashes: string[],
  check: () => void = () => {},
  binary = helper,
) {
  let reference!: MediaClaimReference
  const claim = acquireMediaClaim(f.store, 'lifecycle', hashes.map(archiveAssetScope), 120000, {
    acquired: (r) => {
      reference = r
    },
  })
  try {
    const archive = await OrphanArchive.open(f.recordingsRoot, f.identity(), {
      helper: binary,
      signal: claim.signal,
      check: () => {
        claim.check()
        check()
      },
    })
    return {
      archive,
      reference,
      claim,
      close: async () => {
        await archive.close()
        claim.release()
      },
    }
  } catch (error) {
    claim.release()
    throw error
  }
}
const slot = (f: Awaited<ReturnType<typeof orphanFixture>>, p: OrphanMovePlan, hash: string) => {
  const item = p.items.find((i) => i.hash === hash)!
  return join(f.recordingsRoot, 'lifecycle', 'items', item.owner, item.item, 'main')
}

test('real no-clobber staging and recovery retain exact bytes/inodes and write durable distinct evidence', async (t) => {
  const f = await orphanFixture(t),
    other = await f.storage.put(Buffer.from('generated second payload'))
  const hashes = [f.hash, other],
    native = f.native(),
    before = await Promise.all(hashes.map((h) => f.stat(h)))
  const first = await owner(f, hashes)
  let plan!: OrphanMovePlan
  try {
    plan = await first.archive.prepareStage(hashes)
    assert.equal(
      await lstat(join(f.recordingsRoot, 'lifecycle')).then(
        () => true,
        () => false,
      ),
      false,
      'preview does not create lifecycle storage',
    )
    const result = await first.archive.execute(plan, first.reference)
    assert.deepEqual(
      result.items.map((i) => i.state),
      ['staged', 'staged'],
    )
    for (const [i, hash] of hashes.entries()) {
      await assert.rejects(readFile(f.file(hash)), { code: 'ENOENT' })
      assert.equal((await lstat(slot(f, plan, hash), { bigint: true })).ino, before[i].ino)
      assert.equal((await readFile(slot(f, plan, hash))).length, Number(before[i].size))
    }
    const journal = await readOrphanJournal(
      purgePaths(f.recordingsRoot),
      f.identity(),
      plan.operation,
    )
    assert.equal(journal.receipts.size, 2)
    assert.deepEqual(journal.begin.claim, first.reference)
    await assert.rejects(first.archive.execute(plan, first.reference))
    assert.equal(
      (await readOrphanJournal(purgePaths(f.recordingsRoot), f.identity(), plan.operation)).records,
      journal.records,
      'a repeated effect never rewrites its original evidence',
    )
  } finally {
    await first.close()
  }
  const second = await owner(f, hashes)
  try {
    const back = await second.archive.prepareRecovery(plan.operation)
    assert.deepEqual(
      (await second.archive.execute(back, second.reference)).items.map((i) => i.state),
      ['returned', 'returned'],
    )
    for (const [i, hash] of hashes.entries()) {
      assert.equal((await f.stat(hash)).ino, before[i].ino)
      await assert.rejects(readFile(slot(f, plan, hash)), { code: 'ENOENT' })
    }
    assert.equal(f.native(), native, 'no catalogue, recording, progress or history mutation')
  } finally {
    await second.close()
  }
})

test('matching republished bytes preserve the private original; conflicting bytes are never overwritten', async (t) => {
  const f = await orphanFixture(t),
    first = await owner(f, [f.hash])
  let plan!: OrphanMovePlan
  try {
    plan = await first.archive.prepareStage([f.hash])
    await first.archive.execute(plan, first.reference)
  } finally {
    await first.close()
  }
  const original = await lstat(slot(f, plan, f.hash), { bigint: true })
  await f.storage.put(f.data)
  const published = await f.stat(f.hash),
    second = await owner(f, [f.hash])
  try {
    const back = await second.archive.prepareRecovery(plan.operation)
    const result = await second.archive.execute(back, second.reference)
    assert.equal(result.items[0].state, 'matching')
    assert.equal(result.items[0].privateRetained, true)
    assert.equal((await f.stat(f.hash)).ino, published.ino)
    assert.equal((await lstat(slot(f, plan, f.hash), { bigint: true })).ino, original.ino)
    assert.equal(
      (await readOrphanJournal(purgePaths(f.recordingsRoot), f.identity(), back.operation)).outcome!
        .items[0].state,
      'matching',
    )
  } finally {
    await second.close()
  }
  await writeFile(f.file(f.hash), 'foreign occupied bytes')
  const third = await owner(f, [f.hash])
  try {
    const back = await third.archive.prepareRecovery(plan.operation)
    const result = await third.archive.execute(back, third.reference)
    assert.equal(result.items[0].state, 'conflict')
    assert.equal(await readFile(f.file(f.hash), 'utf8'), 'foreign occupied bytes')
    assert.ok((await readFile(slot(f, plan, f.hash))).equals(f.data))
    f.storage.invalidateUsage()
    assert.ok(
      (await f.storage.usage()).used >= 8192,
      'both private and published names remain charged',
    )
  } finally {
    await third.close()
  }
})

test('a changed preview, malformed recovery parent and cross-archive plan refuse before any move', async (t) => {
  const f = await orphanFixture(t),
    lease = await owner(f, [f.hash])
  try {
    const plan = await lease.archive.prepareStage([f.hash])
    const replacement = join(f.root, 'replacement')
    await writeFile(replacement, f.data)
    await rename(replacement, f.file(f.hash))
    await assert.rejects(lease.archive.execute(plan, lease.reference))
    assert.ok(
      (await readFile(f.file(f.hash))).equals(f.data),
      'same content does not preserve reviewed identity',
    )
    await assert.rejects(lease.archive.prepareRecovery('1'.repeat(32)))
    await assert.rejects(
      lease.archive.execute({ ...plan, archive: '0'.repeat(32) }, lease.reference),
    )
    assert.equal(
      await lstat(join(f.recordingsRoot, 'lifecycle')).then(
        () => true,
        () => false,
      ),
      false,
    )
  } finally {
    await lease.close()
  }
})

test('authority lost after the first durable receipt stops later moves while preserving confirmed facts', async (t) => {
  const f = await orphanFixture(t),
    other = await f.storage.put(Buffer.from('untouched second payload'))
  let allowed = true
  const lease = await owner(f, [f.hash, other], () => {
    if (!allowed) throw Error('fixture authority revoked')
  })
  const plan = await lease.archive.prepareStage([f.hash, other])
  const descriptor = await open(f.file(f.hash), 'r'),
    proto = Object.getPrototypeOf(descriptor),
    original = proto.sync
  await descriptor.close()
  const journal = join(f.recordingsRoot, 'lifecycle', 'journal', plan.operation + '.jsonl')
  let revoked = false
  const mock = t.mock.method(proto, 'sync', async function (this: any, ...args: any[]) {
    const result = await original.apply(this, args)
    if (!revoked) {
      const bytes = await readFile(journal, 'utf8').catch(() => '')
      if (
        bytes
          .trim()
          .split('\n')
          .some((line) => {
            try {
              return JSON.parse(line).payload?.kind === 'receipt'
            } catch {
              return false
            }
          })
      ) {
        allowed = false
        revoked = true
      }
    }
    return result
  })
  try {
    const result = await lease.archive.execute(plan, lease.reference)
    assert.equal(revoked, true)
    assert.deepEqual(
      result.items.map((i) => [i.state, i.attempted]),
      [
        ['staged', true],
        ['not-moved', false],
      ],
    )
    assert.ok((await readFile(slot(f, plan, f.hash))).equals(f.data))
    assert.equal(await readFile(f.file(other), 'utf8'), 'untouched second payload')
    assert.equal(
      (await readOrphanJournal(purgePaths(f.recordingsRoot), f.identity(), plan.operation)).receipts
        .size,
      1,
    )
  } finally {
    mock.mock.restore()
    await lease.close()
  }
})

test('close waits for owned filesystem I/O, keeps the archive excluded and starts no move afterward', async (t) => {
  const f = await orphanFixture(t),
    lease = await owner(f, [f.hash])
  const descriptor = await open(f.file(f.hash), 'r'),
    proto = Object.getPrototypeOf(descriptor),
    original = proto.read
  await descriptor.close()
  let release!: () => void,
    ready!: () => void,
    held = false
  const gate = new Promise<void>((r) => (release = r)),
    entered = new Promise<void>((r) => (ready = r))
  const target = await f.stat(f.hash)
  const mock = t.mock.method(proto, 'read', async function (this: any, ...args: any[]) {
    const result = await original.apply(this, args)
    if (!held && (await this.stat({ bigint: true })).ino === target.ino) {
      held = true
      ready()
      await gate
    }
    return result
  })
  const pending = lease.archive.prepareStage([f.hash])
  void pending.catch(() => {})
  let closed = false
  try {
    await entered
    const closing = lease.archive.close().then(() => {
      closed = true
    })
    await setImmediate()
    assert.equal(closed, false)
    assert.throws(
      () => new RecordingArchiveLock(f.recordingsRoot, f.identity(), 'removal'),
      /being backed up or maintained/,
    )
    release()
    await assert.rejects(pending)
    await closing
    assert.ok((await readFile(f.file(f.hash))).equals(f.data))
    const free = new RecordingArchiveLock(f.recordingsRoot, f.identity(), 'removal')
    free.close()
  } finally {
    release()
    mock.mock.restore()
    await pending.catch(() => {})
    await lease.close()
  }
})

test('content checks use bounded streaming with short-read base64 carry and refuse concurrent growth', async (t) => {
  const f = await orphanFixture(t),
    bytes = Buffer.alloc(300001, 0x42),
    hash = await f.storage.put(bytes),
    lease = await owner(f, [hash])
  const target = await f.stat(hash),
    descriptor = await open(f.file(hash), 'r'),
    proto = Object.getPrototypeOf(descriptor),
    originalRead = proto.read,
    originalWhole = proto.readFile
  await descriptor.close()
  let reads = 0,
    grow = false
  const whole = t.mock.method(proto, 'readFile', async function (this: any, ...args: any[]) {
    assert.notEqual(
      (await this.stat({ bigint: true })).ino,
      target.ino,
      'asset content must never allocate readFile output',
    )
    return originalWhole.apply(this, args)
  })
  const stream = t.mock.method(proto, 'read', async function (this: any, ...args: any[]) {
    if ((await this.stat({ bigint: true })).ino === target.ino) {
      assert.ok(args[2] <= 96 * 1024)
      args[2] = Math.min(args[2], 97)
      reads++
      const result = await originalRead.apply(this, args)
      if (grow) {
        grow = false
        await writeFile(f.file(hash), 'concurrent append', { flag: 'a' })
      }
      return result
    }
    return originalRead.apply(this, args)
  })
  try {
    const plan = await lease.archive.prepareStage([hash])
    assert.equal(plan.items[0].hash, hash)
    assert.ok(reads > 3000, '97-byte boundaries exercise base64 carry')
    grow = true
    await assert.rejects(lease.archive.execute(plan, lease.reference))
    assert.ok(
      (await readFile(f.file(hash))).equals(
        Buffer.concat([bytes, Buffer.from('concurrent append')]),
      ),
    )
    await assert.rejects(lstat(join(f.recordingsRoot, 'lifecycle')), { code: 'ENOENT' })
  } finally {
    whole.mock.restore()
    stream.mock.restore()
    await lease.close()
  }
})

test('a lost report after the real native move stays unknown and is recoverable only from its exact journal intent', async (t) => {
  const f = await orphanFixture(t),
    proxy = join(f.root, 'withheld-report.mjs')
  await writeFile(
    proxy,
    `#!${process.execPath}\nimport {spawn} from 'node:child_process'\nconst child=spawn(${JSON.stringify(helper)},process.argv.slice(2),{stdio:['pipe','pipe','ignore',3],env:{LANG:'C',LC_ALL:'C'}})\nprocess.stdin.pipe(child.stdin);let pending=''\nchild.stdout.on('data',b=>{pending+=b;while(pending.includes('\\n')){const i=pending.indexOf('\\n'),line=pending.slice(0,i);pending=pending.slice(i+1);const value=JSON.parse(line);process.stdout.write(value.stage==='done'?'unreadable\\n':line+'\\n')}})\nchild.on('close',()=>{process.stdout.end()})\n`,
  )
  await chmod(proxy, 0o700)
  const lease = await owner(f, [f.hash], () => {}, proxy)
  let plan!: OrphanMovePlan
  try {
    plan = await lease.archive.prepareStage([f.hash])
    const result = await lease.archive.execute(plan, lease.reference)
    assert.deepEqual(
      result.items.map((i) => [i.state, i.attempted, i.privateRetained]),
      [['unknown', true, true]],
    )
    assert.ok((await readFile(slot(f, plan, f.hash))).equals(f.data))
    const state = await readOrphanJournal(
      purgePaths(f.recordingsRoot),
      f.identity(),
      plan.operation,
    )
    assert.equal(state.intents.has(f.hash), true)
    assert.equal(state.receipts.size, 0)
    assert.equal(
      state.outcome!.items[0].state,
      'staged',
      'observed location is distinct from a confirmed helper report',
    )
  } finally {
    await lease.close()
  }
  const recovery = await owner(f, [f.hash])
  try {
    const planBack = await recovery.archive.prepareRecovery(plan.operation)
    assert.equal(
      (await recovery.archive.execute(planBack, recovery.reference)).items[0].state,
      'returned',
    )
    assert.ok((await readFile(f.file(f.hash))).equals(f.data))
  } finally {
    await recovery.close()
  }
})
