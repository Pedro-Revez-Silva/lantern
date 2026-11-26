/**
 * Append-only evidence for reviewed permanent removal of staged orphan media
 * (docs/recording-orphan-purge.md). A distinct, strict, versioned format in the
 * shared private archive layout: it is never a staging/recovery journal, a
 * recording purge or a recording return. Older readers refuse it (their schema
 * and format checks fail) instead of guessing its meaning. No media effect,
 * policy, route or authority grant lives here.
 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { PurgeLayoutError, type PurgePaths } from './recording-purge-fs.ts'
import { orphanItemSchema, type OrphanJournalItem } from './recording-orphan-journal.ts'

export const ORPHAN_PURGE_JOURNAL_FORMAT = 'lantern-recording-orphan-purge-journal-v1'
export const ORPHAN_PURGE_JOURNAL_LIMITS = { assets: 8, bytes: 1048576, line: 65536, records: 64 }
const hex32 = z.string().regex(/^[a-f0-9]{32}$/)
const hex64 = z.string().regex(/^[a-f0-9]{64}$/)
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const ZERO = '0'.repeat(64)
const sha = (value: string) => createHash('sha256').update(value).digest('hex')

const items = z
  .array(orphanItemSchema)
  .min(1)
  .max(ORPHAN_PURGE_JOURNAL_LIMITS.assets)
  .refine(
    (rows) =>
      new Set(rows.map((r) => r.hash)).size === rows.length &&
      new Set(rows.map((r) => `${r.owner}/${r.item}`)).size === rows.length,
  )
const observationSchema = z
  .object({ hash: hex64, state: z.enum(['removed', 'retained', 'unknown']) })
  .strict()
const payloadSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('begin'),
      action: z.literal('purge'),
      /** The staging operation whose exact private items are removed. */
      from: hex32,
      /** Exact durable owner; never a client-supplied trusted purpose. */
      claim: z.object({ id: hex32, owner: hex32 }).strict(),
      items,
    })
    .strict(),
  z.object({ kind: z.literal('intent'), hash: hex64 }).strict(),
  /** A verified, closed helper report AND an observed absent slot and hold. */
  z.object({ kind: z.literal('receipt'), hash: hex64, result: z.literal('removed') }).strict(),
  z
    .object({
      kind: z.literal('outcome'),
      items: z.array(observationSchema).min(1).max(ORPHAN_PURGE_JOURNAL_LIMITS.assets),
    })
    .strict(),
])
export type OrphanPurgeJournalPayload = z.infer<typeof payloadSchema>
export type OrphanPurgeJournalBegin = Extract<OrphanPurgeJournalPayload, { kind: 'begin' }>
function boundedPayload(input: unknown): OrphanPurgeJournalPayload {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
  const value = input as { kind?: unknown; items?: unknown }
  // Decoded child counts are refused before schema traversal.
  if (
    (value.kind === 'begin' || value.kind === 'outcome') &&
    (!Array.isArray(value.items) ||
      value.items.length < 1 ||
      value.items.length > ORPHAN_PURGE_JOURNAL_LIMITS.assets)
  )
    throw invalid()
  return payloadSchema.parse(input)
}
const recordSchema = z
  .object({
    format: z.literal(ORPHAN_PURGE_JOURNAL_FORMAT),
    sequence: integer.min(1),
    previous: hex64,
    archive: hex32,
    operation: hex32,
    at: integer,
    payload: payloadSchema,
    hash: hex64,
  })
  .strict()

export type OrphanPurgeJournalState = {
  operation: string
  begin: OrphanPurgeJournalBegin
  intents: Set<string>
  receipts: Set<string>
  outcome: Extract<OrphanPurgeJournalPayload, { kind: 'outcome' }> | null
  firstAt: number
  records: number
}
const invalid = () =>
  new PurgeLayoutError('An orphan media removal journal is invalid; it was preserved.')
function advance(
  state: OrphanPurgeJournalState | null,
  operation: string,
  payload: OrphanPurgeJournalPayload,
  at: number,
): OrphanPurgeJournalState {
  if (!state) {
    if (
      payload.kind !== 'begin' ||
      payload.from === operation ||
      payload.items.some((r) => r.owner !== payload.from)
    )
      throw invalid()
    return {
      operation,
      begin: payload,
      intents: new Set(),
      receipts: new Set(),
      outcome: null,
      firstAt: at,
      records: 1,
    }
  }
  if (state.outcome || payload.kind === 'begin') throw invalid()
  const next = {
    ...state,
    intents: new Set(state.intents),
    receipts: new Set(state.receipts),
    records: state.records + 1,
  }
  if (payload.kind === 'outcome') {
    if (
      payload.items.length !== state.begin.items.length ||
      new Set(payload.items.map((r) => r.hash)).size !== payload.items.length ||
      payload.items.some((r) => !state.begin.items.some((i) => i.hash === r.hash)) ||
      // A receipt is final; an outcome can never contradict it.
      payload.items.some((r) => state.receipts.has(r.hash) !== (r.state === 'removed'))
    )
      throw invalid()
    next.outcome = payload
  } else {
    if (!state.begin.items.some((i) => i.hash === payload.hash)) throw invalid()
    if (payload.kind === 'intent') {
      // Items are attempted in reviewed order, one intent each.
      const order = state.begin.items.findIndex((i) => i.hash === payload.hash)
      if (
        next.intents.has(payload.hash) ||
        state.begin.items.slice(0, order).some((i) => !next.intents.has(i.hash))
      )
        throw invalid()
      next.intents.add(payload.hash)
    } else {
      if (!next.intents.has(payload.hash) || next.receipts.has(payload.hash)) throw invalid()
      next.receipts.add(payload.hash)
    }
  }
  return next
}
function parse(bytes: Buffer, archive: string, operation: string): OrphanPurgeJournalState {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw invalid()
  }
  if (!text.endsWith('\n')) throw invalid()
  const lines = text.slice(0, -1).split('\n')
  if (!lines.length || lines.length > ORPHAN_PURGE_JOURNAL_LIMITS.records) throw invalid()
  let previous = ZERO,
    state: OrphanPurgeJournalState | null = null
  for (const [index, line] of lines.entries()) {
    if (Buffer.byteLength(line) + 1 > ORPHAN_PURGE_JOURNAL_LIMITS.line) throw invalid()
    let record: z.infer<typeof recordSchema>
    try {
      const raw = JSON.parse(line)
      boundedPayload(raw?.payload)
      record = recordSchema.parse(raw)
    } catch {
      throw invalid()
    }
    const { hash, ...body } = record
    if (
      record.archive !== archive ||
      record.operation !== operation ||
      record.sequence !== index + 1 ||
      record.previous !== previous ||
      sha(JSON.stringify(body)) !== hash ||
      JSON.stringify(record) !== line
    )
      throw invalid()
    state = advance(state, operation, record.payload, record.at)
    previous = hash
  }
  if (!state) throw invalid()
  return state
}
async function stableBytes(paths: PurgePaths, operation: string) {
  hex32.parse(operation)
  const path = join(paths.journal, operation + '.jsonl')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.mode & 0o077n ||
      before.size > BigInt(ORPHAN_PURGE_JOURNAL_LIMITS.bytes)
    )
      throw invalid()
    const bytes = Buffer.alloc(Number(before.size))
    let used = 0
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, used)
      if (!bytesRead) throw invalid()
      used += bytesRead
    }
    if ((await file.read(Buffer.alloc(1), 0, 1, used)).bytesRead) throw invalid()
    const after = await file.stat({ bigint: true }),
      named = await lstat(path, { bigint: true })
    if (
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      after.nlink !== 1n ||
      named.isSymbolicLink() ||
      !named.isFile() ||
      named.nlink !== 1n ||
      named.dev !== before.dev ||
      named.ino !== before.ino ||
      named.size !== before.size ||
      named.mtimeNs !== before.mtimeNs ||
      named.ctimeNs !== before.ctimeNs ||
      named.mode & 0o077n
    )
      throw invalid()
    return bytes
  } finally {
    await file.close()
  }
}
/** Full canonical, membership, sequence, chain, claim and transition validation. */
export async function readOrphanPurgeJournal(
  paths: PurgePaths,
  archive: string,
  operation: string,
) {
  hex32.parse(archive)
  return parse(await stableBytes(paths, operation), archive, operation)
}
/** Bounded first-line classifier; it does not validate or authorize the journal. */
export async function isOrphanPurgeJournal(paths: PurgePaths, operation: string) {
  hex32.parse(operation)
  const file = await open(
    join(paths.journal, operation + '.jsonl'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const stat = await file.stat({ bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || stat.mode & 0o077n) throw invalid()
    const bytes = Buffer.alloc(ORPHAN_PURGE_JOURNAL_LIMITS.line)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    const end = bytes.subarray(0, bytesRead).indexOf(0x0a)
    if (end < 1) return false
    try {
      return (
        JSON.parse(bytes.subarray(0, end).toString('utf8'))?.format === ORPHAN_PURGE_JOURNAL_FORMAT
      )
    } catch {
      return false
    }
  } finally {
    await file.close()
  }
}
async function syncDirectory(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}

/** Exclusive creation and serial, fsynced transitions; an old journal is never reused. */
export class OrphanPurgeJournal {
  private file: FileHandle
  private previous = ZERO
  private bytes = 0
  private state: OrphanPurgeJournalState | null = null
  private poisoned = false
  private closed = false
  private pending?: Promise<void>
  private closing?: Promise<void>
  readonly archive: string
  readonly operation: string
  private constructor(file: FileHandle, archive: string, operation: string) {
    this.file = file
    this.archive = archive
    this.operation = operation
  }
  static async create(
    paths: PurgePaths,
    archive: string,
    operation: string,
    begin: OrphanPurgeJournalBegin,
  ) {
    hex32.parse(archive)
    hex32.parse(operation)
    const value = boundedPayload(begin)
    advance(null, operation, value, integer.parse(Date.now()))
    const file = await open(
      join(paths.journal, operation + '.jsonl'),
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    )
    const writer = new OrphanPurgeJournal(file, archive, operation)
    try {
      await writer.append(value)
      await syncDirectory(paths.journal)
      return writer
    } catch (error) {
      await writer.close()
      throw error
    }
  }
  get poisonedOrClosed() {
    return this.poisoned || this.closed
  }
  append(input: OrphanPurgeJournalPayload): Promise<void> {
    if (this.closed || this.poisoned || this.pending) return Promise.reject(invalid())
    const task: Promise<void> = this.write(input).finally(() => {
      if (this.pending === task) this.pending = undefined
    })
    this.pending = task
    return task
  }
  private async write(input: OrphanPurgeJournalPayload) {
    const payload = boundedPayload(input),
      at = integer.parse(Date.now())
    const next = advance(this.state, this.operation, payload, at)
    const body = {
      format: ORPHAN_PURGE_JOURNAL_FORMAT,
      sequence: next.records,
      previous: this.previous,
      archive: this.archive,
      operation: this.operation,
      at,
      payload,
    }
    const hash = sha(JSON.stringify(body)),
      line = JSON.stringify({ ...body, hash }) + '\n',
      size = Buffer.byteLength(line)
    if (
      size > ORPHAN_PURGE_JOURNAL_LIMITS.line ||
      this.bytes + size > ORPHAN_PURGE_JOURNAL_LIMITS.bytes ||
      next.records > ORPHAN_PURGE_JOURNAL_LIMITS.records
    )
      throw invalid()
    try {
      await this.file.appendFile(line)
      await this.file.sync()
    } catch (error) {
      // An unconfirmed append may or may not be durable: no further effect.
      this.poisoned = true
      throw error
    }
    this.previous = hash
    this.bytes += size
    this.state = next
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.closing = (async () => {
      try {
        await this.pending?.catch(() => {})
      } finally {
        await this.file.close()
      }
    })()
    return this.closing
  }
}
export type { OrphanJournalItem }
