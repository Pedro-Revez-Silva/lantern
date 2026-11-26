import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { id } from '../src/server/store.ts'
import {
  ensurePurgeLayout,
  purgePaths,
  PurgeLayoutError,
} from '../src/server/recording-purge-fs.ts'
import {
  ReturnJournal,
  readReturnJournal,
  isReturnJournal,
} from '../src/server/recording-purge-return-fs.ts'

for (const version of [1, 2])
  test(`return journal v${version} preserves its format and enforces physical item identity`, async (t) => {
    const base = resolve(process.env.LANTERN_TEST_TMPDIR || '.data/test-tmp')
    await mkdir(base, { recursive: true })
    const root = await mkdtemp(join(base, 'return-journal-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, 'assets'), { mode: 0o700 })
    const paths = purgePaths(root),
      archive = id(),
      operation = id(),
      chain = id(),
      hash = 'a'.repeat(64)
    await ensurePurgeLayout(paths, archive)
    const item = {
      hash,
      owner: id(),
      item: id(),
      identity: { device: '1', inode: '2', size: '4', mtime: '0', links: 1 as const },
      action: 'move' as const,
    }
    const duplicate = { ...item, owner: id(), item: id(), action: 'matching' as const }
    const writer = await ReturnJournal.create(
      paths,
      archive,
      operation,
      { kind: 'begin', root: chain, chain: [chain], recordings: [id()] },
      version === 2,
    )
    await writer.append({
      kind: 'intent',
      batch: 0,
      items: [item, ...(version === 2 ? [duplicate] : [])],
    })
    await writer.append({ kind: 'receipt', hash, item: item.item, result: 'returned' })
    await writer.close()
    assert.equal(await isReturnJournal(paths, operation), true)
    const read = await readReturnJournal(paths, archive, operation)
    assert.equal(read.items.size, version)
    assert.equal(read.receipts.size, 1)
    const line = JSON.parse(
      (await readFile(join(paths.journal, operation + '.jsonl'), 'utf8')).split('\n')[0],
    )
    assert.equal(line.format, `lantern-recording-purge-return-journal-v${version}`)
    const invalid = id(),
      bad = await ReturnJournal.create(
        paths,
        archive,
        invalid,
        { kind: 'begin', root: chain, chain: [chain], recordings: [id()] },
        version === 2,
      )
    await bad.append({ kind: 'intent', batch: 0, items: [item, version === 1 ? duplicate : item] })
    await bad.close()
    await assert.rejects(readReturnJournal(paths, archive, invalid), PurgeLayoutError)
  })
