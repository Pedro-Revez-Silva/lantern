/** Private journal evidence only; no media is moved by these parser tests. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { open, readFile, writeFile, lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { id } from '../src/server/store.ts'
import { RecordingArchiveLock } from '../src/server/recording-archive-lock.ts'
import {
  ensurePurgeLayout,
  purgePaths,
  readPurgeJournal,
} from '../src/server/recording-purge-fs.ts'
import {
  OrphanJournal,
  readOrphanJournal,
  isOrphanJournal,
  type OrphanJournalBegin,
} from '../src/server/recording-orphan-journal.ts'
import { orphanFixture } from './helpers/recording-orphans.ts'

async function setup(t: Parameters<typeof orphanFixture>[0]) {
  const f = await orphanFixture(t),
    paths = purgePaths(f.recordingsRoot),
    archive = f.identity(),
    operation = id()
  const lock = new RecordingArchiveLock(f.recordingsRoot, archive, 'removal')
  await ensurePurgeLayout(paths, archive)
  const stat = await f.stat(f.hash)
  const begin: OrphanJournalBegin = {
    kind: 'begin',
    action: 'stage',
    from: null,
    claim: { id: id(), owner: id() },
    items: [
      {
        hash: f.hash,
        owner: operation,
        item: id(),
        identity: {
          device: String(stat.dev),
          inode: String(stat.ino),
          size: String(stat.size),
          mtime: String(stat.mtimeNs),
          links: 1,
        },
      },
    ],
  }
  const path = join(paths.journal, operation + '.jsonl')
  return { ...f, archiveContents: f.archive, paths, archive, operation, lock, begin, path }
}
function chained(records: any[]) {
  let previous = '0'.repeat(64)
  return records
    .map((record, index) => {
      const { hash: _, ...body } = record
      body.sequence = index + 1
      body.previous = previous
      const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex')
      previous = hash
      return JSON.stringify({ ...body, hash }) + '\n'
    })
    .join('')
}

test('canonical orphan intents/receipts/outcome remain distinct from old recording purge journals', async (t) => {
  const f = await setup(t)
  const writer = await OrphanJournal.create(f.paths, f.archive, f.operation, f.begin)
  try {
    await writer.append({ kind: 'intent', hash: f.hash })
    await writer.append({ kind: 'receipt', hash: f.hash, result: 'staged' })
    await writer.append({ kind: 'outcome', items: [{ hash: f.hash, state: 'staged' }] })
    await assert.rejects(writer.append({ kind: 'intent', hash: f.hash }))
    await writer.close()
    const state = await readOrphanJournal(f.paths, f.archive, f.operation)
    assert.equal(state.records, 4)
    assert.equal(state.receipts.get(f.hash), 'staged')
    assert.deepEqual(state.begin.claim, f.begin.claim)
    assert.equal(state.outcome!.items[0].state, 'staged')
    assert.equal(await isOrphanJournal(f.paths, f.operation), true)
    await assert.rejects(readPurgeJournal(f.paths, f.archive, f.operation), /invalid/)
    assert.deepEqual(await f.archiveContents(), { [f.hash + '.bin']: f.hash })
  } finally {
    await writer.close()
    f.lock.close()
  }
})

test('invalid membership, oversize children, duplicate transitions and receipts before intents never write authority', async (t) => {
  const f = await setup(t)
  try {
    for (const bad of [
      { ...f.begin, from: id() },
      { ...f.begin, items: [{ ...f.begin.items[0], owner: id() }] },
      { ...f.begin, items: [f.begin.items[0], f.begin.items[0]] },
    ])
      await assert.rejects(OrphanJournal.create(f.paths, f.archive, f.operation, bad))
    let visits = 0
    const huge = Array(10000)
    Object.defineProperty(huge, 0, {
      get() {
        visits++
        throw Error('child should not be visited')
      },
    })
    await assert.rejects(
      OrphanJournal.create(f.paths, f.archive, f.operation, { ...f.begin, items: huge }),
    )
    assert.equal(visits, 0, 'counts refuse before decoded child traversal')
    assert.deepEqual(await readdir(f.paths.journal), [])
    const writer = await OrphanJournal.create(f.paths, f.archive, f.operation, f.begin)
    try {
      const before = await readFile(f.path)
      await assert.rejects(writer.append({ kind: 'receipt', hash: f.hash, result: 'staged' }))
      await assert.rejects(writer.append({ kind: 'intent', hash: 'f'.repeat(64) }))
      assert.ok((await readFile(f.path)).equals(before))
      await writer.append({ kind: 'intent', hash: f.hash })
      await assert.rejects(writer.append({ kind: 'intent', hash: f.hash }))
      await assert.rejects(writer.append({ kind: 'receipt', hash: f.hash, result: 'returned' }))
      await writer.append({ kind: 'receipt', hash: f.hash, result: 'staged' })
      await assert.rejects(
        writer.append({ kind: 'outcome', items: [{ hash: 'f'.repeat(64), state: 'published' }] }),
      )
    } finally {
      await writer.close()
    }
  } finally {
    f.lock.close()
  }
})

test('truncation, rehashed semantic tampering, cross-archive and noncanonical records are refused without changing evidence', async (t) => {
  const f = await setup(t),
    writer = await OrphanJournal.create(f.paths, f.archive, f.operation, f.begin)
  await writer.append({ kind: 'intent', hash: f.hash })
  await writer.append({ kind: 'receipt', hash: f.hash, result: 'staged' })
  await writer.close()
  const original = await readFile(f.path),
    records = original
      .toString()
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
  try {
    const changed = structuredClone(records)
    changed[2].payload.hash = 'f'.repeat(64)
    const wrongOwner = structuredClone(records)
    wrongOwner[0].payload.items[0].owner = id()
    const wrongClaim = structuredClone(records)
    wrongClaim[0].payload.claim.id = 'not-a-claim'
    for (const bytes of [
      original.subarray(0, -1),
      Buffer.from(chained(changed)),
      Buffer.from(chained(wrongOwner)),
      Buffer.from(chained(wrongClaim)),
      Buffer.from(' ' + original.toString()),
      Buffer.alloc(1048577, 32),
    ]) {
      await writeFile(f.path, bytes)
      await assert.rejects(readOrphanJournal(f.paths, f.archive, f.operation))
      assert.ok((await readFile(f.path)).equals(bytes), 'reader preserves even damaged evidence')
    }
    await writeFile(f.path, original)
    await assert.rejects(readOrphanJournal(f.paths, id(), f.operation))
    await assert.rejects(OrphanJournal.create(f.paths, f.archive, f.operation, f.begin), {
      code: 'EEXIST',
    })
    assert.ok((await readFile(f.path)).equals(original))
  } finally {
    f.lock.close()
  }
})

test('concurrent append and both close callers wait for the actual pending sync boundary', async (t) => {
  const f = await setup(t),
    writer = await OrphanJournal.create(f.paths, f.archive, f.operation, f.begin)
  const descriptor = await open(f.path, 'r'),
    proto = Object.getPrototypeOf(descriptor),
    original = proto.sync
  await descriptor.close()
  let release!: () => void, ready!: () => void
  const gate = new Promise<void>((r) => (release = r)),
    held = new Promise<void>((r) => (ready = r))
  const target = await lstat(f.path, { bigint: true })
  const mock = t.mock.method(proto, 'sync', async function (this: any, ...args: any[]) {
    const value = await original.apply(this, args)
    if ((await this.stat({ bigint: true })).ino === target.ino) {
      ready()
      await gate
    }
    return value
  })
  const pending = writer.append({ kind: 'intent', hash: f.hash })
  let closed = false
  try {
    await held
    await assert.rejects(writer.append({ kind: 'receipt', hash: f.hash, result: 'staged' }))
    const first = writer.close(),
      second = writer.close().then(() => {
        closed = true
      })
    await setImmediate()
    assert.equal(closed, false)
    release()
    await pending
    await first
    await second
    assert.equal(
      (await readOrphanJournal(f.paths, f.archive, f.operation)).intents.has(f.hash),
      true,
    )
  } finally {
    release()
    mock.mock.restore()
    await pending.catch(() => {})
    await writer.close()
    f.lock.close()
  }
})

test('an uncertain sync poisons the writer and permits no later append', async (t) => {
  const f = await setup(t),
    writer = await OrphanJournal.create(f.paths, f.archive, f.operation, f.begin)
  const descriptor = await open(f.path, 'r'),
    proto = Object.getPrototypeOf(descriptor),
    original = proto.sync
  await descriptor.close()
  const target = await lstat(f.path, { bigint: true })
  const mock = t.mock.method(proto, 'sync', async function (this: any, ...args: any[]) {
    if ((await this.stat({ bigint: true })).ino === target.ino)
      throw Object.assign(Error('fixture sync failure'), { code: 'EIO' })
    return original.apply(this, args)
  })
  try {
    await assert.rejects(writer.append({ kind: 'intent', hash: f.hash }), /fixture sync failure/)
    const bytes = await readFile(f.path)
    await assert.rejects(writer.append({ kind: 'intent', hash: f.hash }))
    assert.ok((await readFile(f.path)).equals(bytes))
  } finally {
    mock.mock.restore()
    await writer.close()
    f.lock.close()
  }
})
