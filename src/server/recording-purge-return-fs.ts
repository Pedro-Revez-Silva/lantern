/**
 * Filesystem layer of the reviewed return of staged recording media
 * (docs/recording-purge-return.md): the return journal, metadata-only
 * observation of a private item and its published name, and bounded content
 * verification. No route, authority, SQLite access, retry, rename, copy, link
 * or unlink lives here; the only effect is the native helper's no-clobber
 * `move-v1`, run by the caller through recording-purge-fs.ts' runPurgeHelper
 * with the archive lock inherited as fd 3.
 *
 * Return journals share `lifecycle/journal/<id>.jsonl` with removal journals
 * but use their own format. An older binary that knows only removal journals
 * refuses such a file as invalid and preserves it; it never reads it as a
 * removal.
 */
import { constants } from 'node:fs'
import { lstat, open, readdir, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import {
  PurgeLayoutError,
  PURGE_JOURNAL_LIMITS,
  identitySchema,
  type AssetIdentity,
  type PurgePaths,
} from './recording-purge-fs.ts'

const FORMAT = 'lantern-recording-purge-return-journal-v1'
/** Multiple verified private copies of one hash need separate item identities. */
const MULTIPLE_FORMAT = 'lantern-recording-purge-return-journal-v2'
type Format = typeof FORMAT | typeof MULTIPLE_FORMAT
const ZERO = '0'.repeat(64)
const MAX_ASSET = 24n * 1048576n
const hex32 = z.string().regex(/^[a-f0-9]{32}$/)
const hex64 = z.string().regex(/^[a-f0-9]{64}$/)
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

const itemSchema = z
  .object({
    hash: hex64,
    /** Removal operation that owns the private item directory. */
    owner: hex32,
    item: hex32,
    identity: identitySchema,
    /** move: no-clobber rename back; matching: equal published bytes, nothing moves. */
    action: z.enum(['move', 'matching']),
  })
  .strict()
export type ReturnJournalItem = z.infer<typeof itemSchema>
const payloadSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('begin'),
      root: hex32,
      chain: z.array(hex32).min(1).max(65),
      recordings: z.array(hex32).min(1).max(8),
    })
    .strict(),
  z
    .object({
      kind: z.literal('intent'),
      batch: z.number().int().nonnegative(),
      items: z.array(itemSchema).min(1).max(PURGE_JOURNAL_LIMITS.batch),
    })
    .strict(),
  /** A verified, closed helper report that this item's exact inode was moved back. */
  z
    .object({ kind: z.literal('receipt'), hash: hex64, item: hex32, result: z.literal('returned') })
    .strict(),
])
export type ReturnJournalPayload = z.infer<typeof payloadSchema>
const recordSchema = z
  .object({
    format: z.enum([FORMAT, MULTIPLE_FORMAT]),
    sequence: z.number().int().min(1),
    previous: hex64,
    archive: hex32,
    operation: hex32,
    at: z.number().int().nonnegative(),
    payload: payloadSchema,
    hash: hex64,
  })
  .strict()
export type ReturnJournalState = {
  id: string
  begin: Extract<ReturnJournalPayload, { kind: 'begin' }>
  items: Map<string, ReturnJournalItem>
  receipts: Set<string>
  firstAt: number
}

async function syncDirectory(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}

async function journalBytes(paths: PurgePaths, id: string) {
  hex32.parse(id)
  const file = await open(
    join(paths.journal, id + '.jsonl'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const s = await file.stat({ bigint: true })
    if (
      !s.isFile() ||
      s.nlink !== 1n ||
      s.mode & 0o077n ||
      s.size > BigInt(PURGE_JOURNAL_LIMITS.bytes)
    )
      throw new PurgeLayoutError()
    const data = await file.readFile()
    if (BigInt(data.length) !== s.size) throw new PurgeLayoutError()
    return data
  } finally {
    await file.close()
  }
}

/** True only when the first record is exactly this return format (bounded read). */
export async function isReturnJournal(paths: PurgePaths, id: string) {
  const data = await journalBytes(paths, id)
  const end = data.indexOf(0x0a)
  if (end < 1 || end > PURGE_JOURNAL_LIMITS.line) return false
  try {
    const first = JSON.parse(data.subarray(0, end).toString('utf8'))
    return !!first && typeof first === 'object' && [FORMAT, MULTIPLE_FORMAT].includes(first.format)
  } catch {
    return false
  }
}

export async function readReturnJournal(
  paths: PurgePaths,
  archive: string,
  id: string,
): Promise<ReturnJournalState> {
  const bytes = await journalBytes(paths, id)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new PurgeLayoutError('A recording return journal is unreadable; it was preserved.')
  }
  if (!text.endsWith('\n'))
    throw new PurgeLayoutError(
      'A recording return journal has an incomplete record; it was preserved.',
    )
  let previous = ZERO
  let state: ReturnJournalState | null = null
  let format: Format | null = null
  const receipts = new Map<string, ReturnJournalItem>()
  const hashes = new Set<string>()
  const lines = text.slice(0, -1).split('\n')
  if (lines.length > PURGE_JOURNAL_LIMITS.records) throw new PurgeLayoutError()
  lines.forEach((line, index) => {
    if (Buffer.byteLength(line) + 1 > PURGE_JOURNAL_LIMITS.line) throw new PurgeLayoutError()
    let record: z.infer<typeof recordSchema>
    try {
      record = recordSchema.parse(JSON.parse(line))
    } catch {
      throw new PurgeLayoutError('A recording return journal is invalid; it was preserved.')
    }
    const { hash, ...body } = record
    if (
      record.archive !== archive ||
      record.operation !== id ||
      record.sequence !== index + 1 ||
      record.previous !== previous ||
      (format !== null && record.format !== format) ||
      sha(JSON.stringify(body)) !== hash ||
      JSON.stringify(record) !== line
    )
      throw new PurgeLayoutError('A recording return journal chain is invalid; it was preserved.')
    previous = hash
    format ??= record.format
    const p = record.payload
    if (index === 0) {
      if (p.kind !== 'begin') throw new PurgeLayoutError()
      state = { id, begin: p, items: new Map(), receipts: new Set(), firstAt: record.at }
    } else if (p.kind === 'begin') throw new PurgeLayoutError()
    else if (p.kind === 'intent') {
      for (const item of p.items) {
        const key = `${item.owner}/${item.item}`,
          receipt = `${item.hash}/${item.item}`
        if (
          state!.items.has(key) ||
          receipts.has(receipt) ||
          (format === FORMAT && hashes.has(item.hash))
        )
          throw new PurgeLayoutError()
        state!.items.set(key, item)
        receipts.set(receipt, item)
        hashes.add(item.hash)
      }
    } else {
      const key = `${p.hash}/${p.item}`,
        known = receipts.get(key)
      if (!known || known.action !== 'move' || state!.receipts.has(key))
        throw new PurgeLayoutError()
      state!.receipts.add(key)
    }
  })
  if (!state) throw new PurgeLayoutError()
  return state
}

/** Append-only, fsynced, hash-chained evidence for exactly one return. */
export class ReturnJournal {
  private file: FileHandle
  private previous = ZERO
  private sequence = 0
  private bytes = 0
  private poisoned = false
  readonly archive: string
  readonly id: string
  readonly format: Format
  private constructor(file: FileHandle, archive: string, id: string, format: Format) {
    this.file = file
    this.archive = archive
    this.id = id
    this.format = format
  }
  /** Exclusive creation: an existing journal for this id is never reused or rewritten. */
  static async create(
    paths: PurgePaths,
    archive: string,
    id: string,
    begin: Extract<ReturnJournalPayload, { kind: 'begin' }>,
    multipleCopies = false,
  ) {
    hex32.parse(archive)
    hex32.parse(id)
    const file = await open(
      join(paths.journal, id + '.jsonl'),
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    )
    const journal = new ReturnJournal(file, archive, id, multipleCopies ? MULTIPLE_FORMAT : FORMAT)
    try {
      await journal.append(begin)
      await syncDirectory(paths.journal)
      return journal
    } catch (error) {
      await file.close()
      throw error
    }
  }
  async append(payload: ReturnJournalPayload) {
    if (this.poisoned)
      throw new PurgeLayoutError('A recording return journal needs reconciliation.')
    const value = payloadSchema.parse(payload)
    const body = {
      format: this.format,
      sequence: this.sequence + 1,
      previous: this.previous,
      archive: this.archive,
      operation: this.id,
      at: Date.now(),
      payload: value,
    }
    const hash = sha(JSON.stringify(body)),
      line = JSON.stringify({ ...body, hash }) + '\n',
      size = Buffer.byteLength(line)
    if (
      size > PURGE_JOURNAL_LIMITS.line ||
      this.bytes + size > PURGE_JOURNAL_LIMITS.bytes ||
      this.sequence + 1 > PURGE_JOURNAL_LIMITS.records
    )
      throw new PurgeLayoutError(
        'A recording return journal reached its bound; no intent was written.',
      )
    try {
      await this.file.appendFile(line)
      await this.file.sync()
    } catch (error) {
      // An unconfirmed append may or may not be durable: stop all further effects.
      this.poisoned = true
      throw error
    }
    this.bytes += size
    this.sequence++
    this.previous = hash
  }
  close() {
    return this.file.close()
  }
}

// ------------------------------------------------------------- observation

async function stat(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
const sameFile = (
  s: { isFile(): boolean; isSymbolicLink(): boolean } & Record<string, any>,
  e: AssetIdentity,
) =>
  s.isFile() &&
  !s.isSymbolicLink() &&
  s.nlink === 1n &&
  String(s.dev) === e.device &&
  String(s.ino) === e.inode &&
  String(s.size) === e.size &&
  String(s.mtimeNs) === e.mtime
const slotPath = (paths: PurgePaths, item: { owner: string; item: string }) =>
  join(paths.items, item.owner, item.item, 'main')
export const publishedPath = (paths: PurgePaths, hash: string) => join(paths.assets, hash + '.bin')

export type ReturnObservation = 'returned' | 'staged' | 'occupied' | 'unknown'
/**
 * Metadata-only. `returned`: the exact inode is published and the slot and any
 * hold are gone (a rename preserves the inode, so this needs no receipt).
 * `staged`: the exact inode is in its slot and the published name is absent.
 * `occupied`: the exact inode is in its slot and something else is published;
 * the caller verifies content to tell an equal publisher from a conflict.
 */
export async function observeReturnItem(
  paths: PurgePaths,
  item: { hash: string; owner: string; item: string; identity: AssetIdentity },
): Promise<ReturnObservation> {
  hex64.parse(item.hash)
  hex32.parse(item.owner)
  hex32.parse(item.item)
  const directory = join(paths.items, item.owner, item.item)
  const dir = await stat(directory)
  if (dir && (!dir.isDirectory() || dir.isSymbolicLink())) return 'unknown'
  const names = dir ? await readdir(directory) : []
  if (names.some((n) => n !== 'main')) return 'unknown'
  const slot = names.includes('main') ? await stat(slotPath(paths, item)) : null
  const published = await stat(publishedPath(paths, item.hash))
  const slotIsOurs = !!slot && sameFile(slot, item.identity)
  const publishedIsOurs = !!published && sameFile(published, item.identity)
  if (slot && !slotIsOurs) return 'unknown'
  if (slotIsOurs && !published) return 'staged'
  if (slotIsOurs && !publishedIsOurs) return 'occupied'
  if (!slot && publishedIsOurs) return 'returned'
  return 'unknown'
}

/** Metadata-only identity of a published asset; `null` when absent, `foreign` for anything else. */
export async function publishedIdentity(
  paths: PurgePaths,
  hash: string,
): Promise<AssetIdentity | null | 'foreign'> {
  hex64.parse(hash)
  const s = await stat(publishedPath(paths, hash))
  if (!s) return null
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1n || s.size < 1n || s.size > MAX_ASSET)
    return 'foreign'
  return {
    device: String(s.dev),
    inode: String(s.ino),
    size: String(s.size),
    mtime: String(s.mtimeNs),
    links: 1,
  }
}

/**
 * Read one file once and verify both its exact identity (before and after the
 * read, by descriptor and by name) and its content id (sha256 of base64).
 * Bounded to the 24 MB fragment limit. Never changes anything.
 */
export async function verifyContent(
  path: string,
  hash: string,
  identity: AssetIdentity | null,
): Promise<{ state: 'missing' } | { state: 'foreign' } | { state: 'ok'; identity: AssetIdentity }> {
  hex64.parse(hash)
  let file: FileHandle
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { state: 'missing' }
    if (code === 'ELOOP') return { state: 'foreign' }
    throw error
  }
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size > MAX_ASSET)
      return { state: 'foreign' }
    const seen: AssetIdentity = {
      device: String(before.dev),
      inode: String(before.ino),
      size: String(before.size),
      mtime: String(before.mtimeNs),
      links: 1,
    }
    if (identity && JSON.stringify(seen) !== JSON.stringify(identity)) return { state: 'foreign' }
    const data = await file.readFile()
    const after = await file.stat({ bigint: true }),
      named = await stat(path)
    if (
      BigInt(data.length) !== before.size ||
      !sameFile(after, seen) ||
      !named ||
      !sameFile(named, seen) ||
      sha(data.toString('base64')) !== hash
    )
      return { state: 'foreign' }
    return { state: 'ok', identity: seen }
  } finally {
    await file.close()
  }
}
export const verifySlot = (
  paths: PurgePaths,
  item: { hash: string; owner: string; item: string; identity: AssetIdentity },
) => verifyContent(slotPath(paths, item), item.hash, item.identity)
export const verifyPublished = (paths: PurgePaths, hash: string, identity: AssetIdentity | null) =>
  verifyContent(publishedPath(paths, hash), hash, identity)
