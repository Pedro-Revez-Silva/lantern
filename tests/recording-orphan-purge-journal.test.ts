/**
 * The distinct orphan-removal journal format (docs/recording-orphan-purge.md):
 * canonical records, sequence, SHA-256 chain, archive/operation binding, full
 * membership (items owned by their staging), transitions and bounds. Records
 * with a valid chain but invalid semantics are crafted to test the reader, not
 * just the hash. Older readers (staging, recording removal, return) refuse it.
 * Generated files only.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  ensurePurgeStructure,
  purgePaths,
  readPurgeJournal,
} from '../src/server/recording-purge-fs.ts'
import { isOrphanJournal, readOrphanJournal } from '../src/server/recording-orphan-journal.ts'
import { readReturnJournal } from '../src/server/recording-purge-return-fs.ts'
import {
  ORPHAN_PURGE_JOURNAL_FORMAT,
  OrphanPurgeJournal,
  isOrphanPurgeJournal,
  readOrphanPurgeJournal,
} from '../src/server/recording-orphan-purge-journal.ts'

const hex = (n: number) => randomBytes(n).toString('hex')
const sha = (v: string) => createHash('sha256').update(v).digest('hex')
const identity = () => ({
  device: '1',
  inode: String(Math.floor(Math.random() * 1e9)),
  size: '10',
  mtime: '5',
  links: 1 as const,
})

async function setup(t: import('node:test').TestContext) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/orphan-purge-journal-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const archive = hex(16)
  const paths = purgePaths(root)
  await ensurePurgeStructure(paths, archive)
  const stage = hex(16)
  const items = [0, 1, 2].map(() => ({
    hash: hex(32),
    owner: stage,
    item: hex(16),
    identity: identity(),
  }))
  /** A canonical, correctly chained journal of arbitrary payloads. */
  const craft = async (
    operation: string,
    payloads: unknown[],
    over: Record<string, unknown> = {},
  ) => {
    let previous = '0'.repeat(64)
    const lines = payloads.map((payload, n) => {
      const body = {
        format: ORPHAN_PURGE_JOURNAL_FORMAT,
        sequence: n + 1,
        previous,
        archive,
        operation,
        at: 1000 + n,
        payload,
        ...over,
      }
      const hash = sha(JSON.stringify(body))
      previous = hash
      return JSON.stringify({ ...body, hash })
    })
    const path = join(paths.journal, operation + '.jsonl')
    await writeFile(path, lines.join('\n') + '\n', { mode: 0o600 })
    return path
  }
  const begin = (list = items) => ({
    kind: 'begin',
    action: 'purge',
    from: stage,
    claim: { id: hex(16), owner: hex(16) },
    items: list,
  })
  return { root, archive, paths, stage, items, craft, begin }
}

test('the writer produces a canonical chain the reader accepts; older readers refuse it', async (t) => {
  const s = await setup(t)
  const op = hex(16)
  const journal = await OrphanPurgeJournal.create(s.paths, s.archive, op, s.begin() as never)
  await journal.append({ kind: 'intent', hash: s.items[0].hash })
  await journal.append({ kind: 'receipt', hash: s.items[0].hash, result: 'removed' })
  await journal.append({ kind: 'intent', hash: s.items[1].hash })
  await assert.rejects(journal.append({ kind: 'intent', hash: s.items[1].hash }), /invalid/)
  await journal.close()
  const state = await readOrphanPurgeJournal(s.paths, s.archive, op)
  assert.deepEqual([...state.intents], [s.items[0].hash, s.items[1].hash])
  assert.deepEqual([...state.receipts], [s.items[0].hash])
  assert.equal(await isOrphanPurgeJournal(s.paths, op), true)
  assert.equal(await isOrphanJournal(s.paths, op), false)
  await assert.rejects(readOrphanJournal(s.paths, s.archive, op), /invalid/)
  await assert.rejects(readPurgeJournal(s.paths, s.archive, op), /invalid/)
  await assert.rejects(readReturnJournal(s.paths, s.archive, op), /./)
  // A different archive or operation binding is refused.
  await assert.rejects(readOrphanPurgeJournal(s.paths, hex(16), op), /invalid/)
  // Exclusive creation: an existing journal is never reused.
  await assert.rejects(OrphanPurgeJournal.create(s.paths, s.archive, op, s.begin() as never))
})

test('semantically invalid but correctly chained journals are refused', async (t) => {
  const s = await setup(t)
  const [a, b] = s.items
  const intent = (h: string) => ({ kind: 'intent', hash: h })
  const receipt = (h: string) => ({ kind: 'receipt', hash: h, result: 'removed' })
  const cases: [string, unknown[], Record<string, unknown>?][] = [
    ['no begin', [intent(a.hash)]],
    ['two begins', [s.begin(), s.begin()]],
    ['item not owned by its staging', [s.begin([{ ...a, owner: hex(16) }])]],
    ['staging equals operation', []],
    ['duplicate hash', [s.begin([a, { ...b, hash: a.hash }])]],
    [
      'nine items',
      [s.begin(Array.from({ length: 9 }, () => ({ ...a, hash: hex(32), item: hex(16) })))],
    ],
    ['unknown hash', [s.begin(), intent(hex(32))]],
    ['intent out of order', [s.begin(), intent(b.hash)]],
    ['duplicate intent', [s.begin(), intent(a.hash), intent(a.hash)]],
    ['receipt without intent', [s.begin(), receipt(a.hash)]],
    ['duplicate receipt', [s.begin(), intent(a.hash), receipt(a.hash), receipt(a.hash)]],
    [
      'outcome contradicts receipt',
      [
        s.begin(),
        intent(a.hash),
        receipt(a.hash),
        { kind: 'outcome', items: s.items.map((i) => ({ hash: i.hash, state: 'retained' })) },
      ],
    ],
    [
      'outcome claims an unreceipted removal',
      [
        s.begin(),
        { kind: 'outcome', items: s.items.map((i) => ({ hash: i.hash, state: 'removed' })) },
      ],
    ],
    [
      'outcome missing an item',
      [s.begin(), { kind: 'outcome', items: [{ hash: a.hash, state: 'retained' }] }],
    ],
    [
      'record after outcome',
      [
        s.begin(),
        { kind: 'outcome', items: s.items.map((i) => ({ hash: i.hash, state: 'retained' })) },
        intent(a.hash),
      ],
    ],
    ['extra payload field', [{ ...s.begin(), path: '/tmp/x' }]],
    ['staging/recovery action', [{ ...s.begin(), action: 'stage' }]],
    ['wrong format', [s.begin()], { format: 'lantern-recording-orphan-journal-v1' }],
  ]
  for (const [name, payloads, over] of cases) {
    const op = hex(16)
    const list =
      name === 'staging equals operation'
        ? [{ ...s.begin([{ ...a, owner: op }]), from: op }]
        : payloads
    await s.craft(op, list, over)
    await assert.rejects(readOrphanPurgeJournal(s.paths, s.archive, op), /invalid/, name)
  }
  // Byte-level: a tampered record, a missing final newline, a truncated chain.
  const op = hex(16)
  const path = await s.craft(op, [s.begin(), intent(a.hash), receipt(a.hash)])
  const { readFile } = await import('node:fs/promises')
  const good = await readFile(path, 'utf8')
  assert.ok(await readOrphanPurgeJournal(s.paths, s.archive, op))
  for (const bad of [
    good.replace(a.hash, b.hash),
    good.slice(0, -1),
    good
      .split('\n')
      .filter((_, n) => n !== 1)
      .join('\n'),
    good.replace('"sequence":2', '"sequence": 2'),
  ]) {
    await writeFile(path, bad, { mode: 0o600 })
    await assert.rejects(readOrphanPurgeJournal(s.paths, s.archive, op), /invalid/)
  }
  // Group/world-readable or a symlink is refused.
  await writeFile(path, good, { mode: 0o600 })
  await chmod(path, 0o644)
  await assert.rejects(readOrphanPurgeJournal(s.paths, s.archive, op), /invalid/)
  const linked = hex(16)
  await symlink(path, join(s.paths.journal, linked + '.jsonl'))
  await assert.rejects(readOrphanPurgeJournal(s.paths, s.archive, linked))
})

test('bounds: records, record size and child counts are refused before traversal', async (t) => {
  const s = await setup(t)
  const op = hex(16)
  const journal = await OrphanPurgeJournal.create(s.paths, s.archive, op, s.begin() as never)
  // An attacker-sized outcome is refused before schema traversal and poisons nothing durable.
  await assert.rejects(
    journal.append({
      kind: 'outcome',
      items: Array.from({ length: 100000 }, () => ({ hash: s.items[0].hash, state: 'retained' })),
    } as never),
    /invalid/,
  )
  await journal.close()
  const many = hex(16)
  await s.craft(many, [
    s.begin(),
    ...Array.from({ length: 70 }, () => ({ kind: 'intent', hash: s.items[0].hash })),
  ])
  await assert.rejects(readOrphanPurgeJournal(s.paths, s.archive, many), /invalid/)
})
