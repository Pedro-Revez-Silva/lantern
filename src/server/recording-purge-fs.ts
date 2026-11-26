/**
 * Filesystem layer of reviewed recording purge (docs/recording-purge.md): the
 * private `lifecycle/` layout inside the recording archive, a per-operation
 * append-only journal, metadata-only observation, and the native helper
 * (`move-v1`, then `purge-v1`) with the archive's exclusive `.owner` flock as
 * its lifetime fd 3. No route, authority grant, SQLite access or retry lives
 * here; there is no Node unlink, copy or overwrite of media.
 *
 * The existing library wrappers (media-filesystem.ts, media-purge-filesystem.ts)
 * insist on a zero-byte journal guard as fd 3. The recording archive's guard is
 * the immutable, non-empty `.owner` marker, so this module speaks the same
 * unchanged helper protocol with an archive-lock lifetime instead of widening
 * those shared contracts.
 */
import { spawn } from 'node:child_process'
import { constants, fstatSync, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, opendir, readdir, realpath, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { RecordingArchiveLock } from './recording-archive-lock.ts'

export const LIFECYCLE_DIRECTORY = 'lifecycle'
export const PURGE_MARKER = '.lantern-recording-purge-v1'
const JOURNAL_FORMAT = 'lantern-recording-purge-journal-v1'
const ZERO = '0'.repeat(64)
export const PURGE_JOURNAL_LIMITS = { bytes: 64 * 1048576, line: 65536, records: 200000, batch: 64 }
const hex32 = z.string().regex(/^[a-f0-9]{32}$/)
const hex64 = z.string().regex(/^[a-f0-9]{64}$/)
const digits = z.string().regex(/^\d{1,20}$/)
export const identitySchema = z
  .object({
    device: digits,
    inode: digits,
    size: digits,
    mtime: z.string().regex(/^-?\d{1,24}$/),
    links: z.literal(1),
  })
  .strict()
export type AssetIdentity = z.infer<typeof identitySchema>
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export const assetIdentity = (s: BigIntStats): AssetIdentity | null =>
  s.nlink === 1n
    ? {
        device: String(s.dev),
        inode: String(s.ino),
        size: String(s.size),
        mtime: String(s.mtimeNs),
        links: 1,
      }
    : null
const sameFile = (s: BigIntStats, e: AssetIdentity) =>
  s.isFile() &&
  !s.isSymbolicLink() &&
  String(s.dev) === e.device &&
  String(s.ino) === e.inode &&
  String(s.size) === e.size &&
  String(s.mtimeNs) === e.mtime

export class PurgeLayoutError extends Error {
  constructor(message = 'Recording removal storage has unknown ownership; it was preserved.') {
    super(message)
  }
}

export type PurgePaths = {
  root: string
  assets: string
  lifecycle: string
  journal: string
  items: string
}
export const purgePaths = (root: string): PurgePaths => ({
  root,
  assets: join(root, 'assets'),
  lifecycle: join(root, LIFECYCLE_DIRECTORY),
  journal: join(root, LIFECYCLE_DIRECTORY, 'journal'),
  items: join(root, LIFECYCLE_DIRECTORY, 'items'),
})
export const purgeMarker = (archive: string) =>
  JSON.stringify({ format: 'lantern-recording-purge-v1', archive }) + '\n'

async function syncDirectory(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}
async function privateDirectory(path: string) {
  const s = await lstat(path, { bigint: true })
  if (!s.isDirectory() || s.isSymbolicLink() || s.mode & 0o077n || (await realpath(path)) !== path)
    throw new PurgeLayoutError()
  return s
}
async function makePrivate(path: string, parent: string) {
  try {
    await mkdir(path, { mode: 0o700 })
    await syncDirectory(parent)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  return privateDirectory(path)
}

/**
 * Read-only check of the private layout. `null` means no removal ever ran in
 * this archive. Anything that is not exactly this module's structure refuses.
 * Caller holds the archive lock (shared or exclusive).
 */
async function structureNames(path: string) {
  const directory = await opendir(path, { bufferSize: 4 })
  const names: string[] = []
  try {
    for (;;) {
      const entry = await directory.read()
      if (!entry) return names
      if (names.length === 3 || ![PURGE_MARKER, 'journal', 'items'].includes(entry.name))
        throw new PurgeLayoutError()
      names.push(entry.name)
    }
  } finally {
    await directory.close()
  }
}

/** Constant-size layout validation, without enumerating historical journals. */
export async function readPurgeStructure(paths: PurgePaths, archive: string) {
  try {
    await lstat(paths.lifecycle)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const root = await privateDirectory(paths.lifecycle)
  const names = await structureNames(paths.lifecycle)
  if (
    names.some((n) => ![PURGE_MARKER, 'journal', 'items'].includes(n)) ||
    !names.includes(PURGE_MARKER)
  )
    throw new PurgeLayoutError()
  const marker = await open(
    join(paths.lifecycle, PURGE_MARKER),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const s = await marker.stat({ bigint: true })
    if (!s.isFile() || s.nlink !== 1n || s.size > 4096n || s.mode & 0o077n)
      throw new PurgeLayoutError()
    const bytes = Buffer.alloc(4097)
    let used = 0
    while (used < bytes.length) {
      const { bytesRead } = await marker.read(bytes, used, bytes.length - used, used)
      if (!bytesRead) break
      used += bytesRead
    }
    const after = await marker.stat({ bigint: true })
    const named = await lstat(join(paths.lifecycle, PURGE_MARKER), { bigint: true })
    if (
      used > 4096 ||
      BigInt(used) !== s.size ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      s.dev !== named.dev ||
      s.ino !== named.ino ||
      s.size !== named.size ||
      s.mtimeNs !== named.mtimeNs ||
      s.ctimeNs !== named.ctimeNs ||
      s.size !== after.size ||
      s.mtimeNs !== after.mtimeNs ||
      s.ctimeNs !== after.ctimeNs ||
      named.nlink !== 1n ||
      after.nlink !== 1n ||
      named.mode & 0o077n ||
      after.mode & 0o077n
    )
      throw new PurgeLayoutError()
    if (bytes.subarray(0, used).toString('utf8') !== purgeMarker(archive))
      throw new PurgeLayoutError(
        'Recording removal storage belongs to another archive or a newer Lantern; it was preserved.',
      )
  } finally {
    await marker.close()
  }
  for (const name of ['journal', 'items'])
    if (names.includes(name)) await privateDirectory(join(paths.lifecycle, name))
  return {
    device: String(root.dev),
    inode: String(root.ino),
    journalPresent: names.includes('journal'),
    itemsPresent: names.includes('items'),
  }
}

/** Existing full journal inventory for callers that need archive reconciliation. */
export async function readPurgeLayout(paths: PurgePaths, archive: string) {
  const structure = await readPurgeStructure(paths, archive)
  if (!structure) return null
  const journals = structure.journalPresent ? await readdir(paths.journal) : []
  if (journals.some((n) => !/^[a-f0-9]{32}\.jsonl$/.test(n))) throw new PurgeLayoutError()
  return {
    device: structure.device,
    inode: structure.inode,
    journals: journals.map((n) => n.slice(0, 32)).sort(),
  }
}

/** Create (or validate) the private layout. Caller holds the exclusive archive lock. */
export async function ensurePurgeStructure(paths: PurgePaths, archive: string) {
  const existing = await readPurgeStructure(paths, archive)
  if (!existing) {
    await makePrivate(paths.lifecycle, paths.root)
    if ((await structureNames(paths.lifecycle)).length) throw new PurgeLayoutError()
    const marker = await open(
      join(paths.lifecycle, PURGE_MARKER),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    try {
      await marker.writeFile(purgeMarker(archive))
      await marker.sync()
    } finally {
      await marker.close()
    }
    await syncDirectory(paths.lifecycle)
  }
  await makePrivate(paths.journal, paths.lifecycle)
  await makePrivate(paths.items, paths.lifecycle)
  const layout = (await readPurgeStructure(paths, archive))!
  const root = await lstat(paths.root, { bigint: true })
  if (String(root.dev) !== layout.device) throw new PurgeLayoutError()
  return layout
}
/** Full inventory remains explicit; exact orphan effects use the bounded structure. */
export async function ensurePurgeLayout(paths: PurgePaths, archive: string) {
  await ensurePurgeStructure(paths, archive)
  return (await readPurgeLayout(paths, archive))!
}
/** Private, empty item directories that must exist before the helper's no-clobber move. */
export async function ensureItemDirectory(paths: PurgePaths, owner: string, item: string) {
  hex32.parse(owner)
  hex32.parse(item)
  const operation = join(paths.items, owner)
  await makePrivate(operation, paths.items)
  await makePrivate(join(operation, item), operation)
}

// ------------------------------------------------------------------ journal

const itemSchema = z
  .object({
    hash: hex64,
    /** Operation that owns the private item directory. */
    owner: hex32,
    item: hex32,
    identity: identitySchema,
    /** asset: move from assets/ then remove; staged: remove an already staged entry. */
    stage: z.enum(['asset', 'staged']),
  })
  .strict()
export type PurgeJournalItem = z.infer<typeof itemSchema>
const payloadSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('begin'),
      action: z.enum(['purge', 'continue']),
      from: hex32.nullable(),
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
  /** A verified, closed helper report that this entry's single name was removed. */
  z
    .object({ kind: z.literal('receipt'), hash: hex64, item: hex32, result: z.literal('removed') })
    .strict(),
])
export type PurgeJournalPayload = z.infer<typeof payloadSchema>
const recordSchema = z
  .object({
    format: z.literal(JOURNAL_FORMAT),
    sequence: z.number().int().min(1),
    previous: hex64,
    archive: hex32,
    operation: hex32,
    at: z.number().int().nonnegative(),
    payload: payloadSchema,
    hash: hex64,
  })
  .strict()
export type PurgeJournalState = {
  operation: string
  begin: Extract<PurgeJournalPayload, { kind: 'begin' }>
  items: Map<string, PurgeJournalItem>
  receipts: Set<string>
  records: number
  firstAt: number
}

function parseJournal(bytes: Buffer, archive: string, operation: string): PurgeJournalState {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new PurgeLayoutError('A recording removal journal is unreadable; it was preserved.')
  }
  if (!text.endsWith('\n'))
    throw new PurgeLayoutError(
      'A recording removal journal has an incomplete record; it was preserved.',
    )
  let previous = ZERO
  let state: PurgeJournalState | null = null
  const lines = text.slice(0, -1).split('\n')
  if (lines.length > PURGE_JOURNAL_LIMITS.records) throw new PurgeLayoutError()
  lines.forEach((line, index) => {
    if (Buffer.byteLength(line) + 1 > PURGE_JOURNAL_LIMITS.line) throw new PurgeLayoutError()
    let record: z.infer<typeof recordSchema>
    try {
      record = recordSchema.parse(JSON.parse(line))
    } catch {
      // Includes a different (newer or older) journal format: never misread it.
      throw new PurgeLayoutError('A recording removal journal is invalid; it was preserved.')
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
      throw new PurgeLayoutError('A recording removal journal chain is invalid; it was preserved.')
    previous = hash
    const p = record.payload
    if (index === 0) {
      if (p.kind !== 'begin') throw new PurgeLayoutError()
      state = {
        operation,
        begin: p,
        items: new Map(),
        receipts: new Set(),
        records: 0,
        firstAt: record.at,
      }
    } else if (p.kind === 'begin') throw new PurgeLayoutError()
    else if (p.kind === 'intent') {
      for (const item of p.items)
        if (state!.items.has(item.hash)) throw new PurgeLayoutError()
        else state!.items.set(item.hash, item)
    } else {
      const known = state!.items.get(p.hash)
      if (!known || known.item !== p.item || state!.receipts.has(p.hash))
        throw new PurgeLayoutError()
      state!.receipts.add(p.hash)
    }
    state!.records = index + 1
  })
  if (!state) throw new PurgeLayoutError()
  return state
}

/** Bounded read of one operation's journal. */
export async function readPurgeJournal(paths: PurgePaths, archive: string, operation: string) {
  hex32.parse(operation)
  const file = await open(
    join(paths.journal, operation + '.jsonl'),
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
    return parseJournal(data, archive, operation)
  } finally {
    await file.close()
  }
}

/** Append-only, fsynced, hash-chained evidence for exactly one operation. */
export class PurgeJournal {
  private file: FileHandle
  private previous: string
  private sequence: number
  private bytes: number
  private poisoned = false
  readonly archive: string
  readonly operation: string
  private constructor(
    file: FileHandle,
    previous: string,
    sequence: number,
    bytes: number,
    archive: string,
    operation: string,
  ) {
    this.archive = archive
    this.operation = operation
    this.file = file
    this.previous = previous
    this.sequence = sequence
    this.bytes = bytes
  }
  /** Exclusive creation: an existing journal for this id is never reused or rewritten. */
  static async create(
    paths: PurgePaths,
    archive: string,
    operation: string,
    begin: Extract<PurgeJournalPayload, { kind: 'begin' }>,
  ) {
    hex32.parse(archive)
    hex32.parse(operation)
    const file = await open(
      join(paths.journal, operation + '.jsonl'),
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    )
    const journal = new PurgeJournal(file, ZERO, 0, 0, archive, operation)
    try {
      await journal.append(begin)
      await syncDirectory(paths.journal)
      return journal
    } catch (error) {
      await file.close()
      throw error
    }
  }
  async append(payload: PurgeJournalPayload) {
    if (this.poisoned)
      throw new PurgeLayoutError('A recording removal journal needs reconciliation.')
    const value = payloadSchema.parse(payload)
    const body = {
      format: JOURNAL_FORMAT,
      sequence: this.sequence + 1,
      previous: this.previous,
      archive: this.archive,
      operation: this.operation,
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
        'A recording removal journal reached its bound; no intent was written.',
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

export type PurgeObservation = 'removed' | 'retained' | 'staged' | 'unknown'
async function stat(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
/**
 * Metadata-only observation of one journaled item; never moves, removes or
 * retries. `removed` needs a verified receipt AND an absent slot and hold.
 * `retained`: the exact reviewed inode is still the published asset.
 * `staged`: the exact inode is in its private slot with no hold. Everything
 * else (a lost report, a hold, a replacement) is `unknown`.
 */
export async function observePurgeItem(
  paths: PurgePaths,
  item: PurgeJournalItem,
  receipt: boolean,
): Promise<PurgeObservation> {
  const directory = join(paths.items, item.owner, item.item)
  const dir = await stat(directory)
  if (dir && (!dir.isDirectory() || dir.isSymbolicLink())) return 'unknown'
  const names = dir ? await readdir(directory) : []
  const hold = names.some((n) => n.startsWith('.hold-'))
  if (names.some((n) => n !== 'main' && !n.startsWith('.hold-'))) return 'unknown'
  const slot = names.includes('main') ? await stat(join(directory, 'main')) : null
  const asset = await stat(join(paths.assets, item.hash + '.bin'))
  const assetIsOurs = !!asset && sameFile(asset, item.identity) && asset.nlink === 1n
  const slotIsOurs = !!slot && sameFile(slot, item.identity) && slot.nlink === 1n
  if (receipt) return !slot && !hold ? 'removed' : 'unknown'
  if (hold || (slot && !slotIsOurs)) return 'unknown'
  if (item.stage === 'asset' && assetIsOurs && !slot) return 'retained'
  if (slotIsOurs && !assetIsOurs) return 'staged'
  return 'unknown'
}

/**
 * Read and content-verify one published asset without changing it. Returns its
 * exact identity only when it is a single-link regular file whose bytes match
 * its content id (sha256 of base64) and which did not change while read.
 */
export async function inspectAsset(
  paths: PurgePaths,
  hash: string,
): Promise<
  | { state: 'missing' }
  | { state: 'foreign' }
  | { state: 'ok'; identity: AssetIdentity; bytes: number }
> {
  hex64.parse(hash)
  const path = join(paths.assets, hash + '.bin')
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
    const identity = assetIdentity(before)
    if (!before.isFile() || !identity || before.size > 24n * 1048576n) return { state: 'foreign' }
    const data = await file.readFile()
    const after = await file.stat({ bigint: true }),
      named = await stat(path)
    if (
      BigInt(data.length) !== before.size ||
      !sameFile(after, identity) ||
      after.nlink !== 1n ||
      !named ||
      !sameFile(named, identity) ||
      named.nlink !== 1n ||
      sha(data.toString('base64')) !== hash
    )
      return { state: 'foreign' }
    return { state: 'ok', identity, bytes: Number(before.blocks * 512n) }
  } finally {
    await file.close()
  }
}

// ------------------------------------------------------------ native helper

export type HelperResult = {
  outcome: 'moved' | 'purged' | 'refused' | 'held' | 'uncertain'
  reason: string
  attempted: boolean
}
export class PurgeHelperError extends Error {
  /** Permission was sent but the result was not verified: reconcile, never retry. */
  readonly effect: 'not-started' | 'unconfirmed'
  constructor(effect: 'not-started' | 'unconfirmed') {
    super(
      effect === 'unconfirmed'
        ? 'The media effect could not be confirmed.'
        : 'The media effect was refused before it started.',
    )
    this.effect = effect
  }
}
const REASONS = [
  'complete',
  'invalid-plan',
  'unsupported',
  'occupied',
  'cross-device-or-mount',
  'io',
  'source-changed',
  'cancelled',
  'sync-failed',
  'unsafe-storage',
  'link-count',
  'hold-retained',
] as const

/**
 * Runs one helper protocol exchange. The archive's exclusive `.owner` lock is
 * inherited as fd 3 for the helper's whole lifetime, so a crashed parent never
 * releases archive exclusion while a helper may still touch media. Abort only
 * prevents permission; once "go" is sent the helper runs to closure (or its
 * timeout), and only actual stdio closure settles the promise.
 */
export async function runPurgeHelper(
  action: 'move' | 'purge',
  args: string[],
  options: {
    helper: string
    lock: RecordingArchiveLock
    check: () => void
    signal: AbortSignal
    timeoutMs?: number
  },
): Promise<HelperResult> {
  const contract = action === 'move' ? 'lantern.media-move' : 'lantern.media-purge'
  let lifetime: { fd: number; device: string; inode: string }
  const fresh = () => {
    options.lock.check()
    const held = fstatSync(lifetime.fd, { bigint: true })
    if (
      !held.isFile() ||
      held.nlink !== 1n ||
      String(held.dev) !== lifetime.device ||
      String(held.ino) !== lifetime.inode
    )
      throw new Error('The inherited archive lock changed.')
    const value: unknown = options.check()
    if (value !== undefined) {
      if (value instanceof Promise) void value.catch(() => {})
      throw new Error('A synchronous authority check is required.')
    }
  }
  try {
    if (!isAbsolute(options.helper) || options.helper.includes('\0') || options.signal.aborted)
      throw new Error()
    lifetime = options.lock.inheritedDescriptor()
    fresh()
    const info = await lstat(options.helper)
    if (
      !info.isFile() ||
      !(info.mode & constants.S_IXUSR) ||
      (await realpath(options.helper)) !== options.helper ||
      options.signal.aborted
    )
      throw new Error()
    fresh()
  } catch {
    throw new PurgeHelperError('not-started')
  }
  const timeout = options.timeoutMs ?? 15000
  const child = spawn(options.helper, [action === 'move' ? 'move-v1' : 'purge-v1', ...args], {
    stdio: ['pipe', 'pipe', 'ignore', lifetime!.fd],
    env: { LANG: 'C', LC_ALL: 'C' },
  })
  const stdin = child.stdin!,
    stdout = child.stdout!
  return new Promise((resolve, reject) => {
    let sent = false,
      ready = false,
      broken = false,
      bytes = 0,
      pending = ''
    let result: HelperResult | undefined
    const stop = () => {
      broken = true
      stdin.destroy()
      child.kill('SIGKILL')
    }
    const abort = () => {
      if (!sent) stop()
    }
    const timer = setTimeout(stop, timeout)
    timer.unref()
    options.signal.addEventListener('abort', abort, { once: true })
    child.on('error', stop)
    stdin.on('error', stop)
    stdout.on('error', stop)
    stdout.on('data', (chunk: Buffer) => {
      if (broken) return
      bytes += chunk.length
      if (bytes > 4096 || chunk.some((b) => b > 127)) return stop()
      pending += chunk.toString('ascii')
      while (pending.includes('\n') && !broken) {
        const end = pending.indexOf('\n'),
          line = pending.slice(0, end)
        pending = pending.slice(end + 1)
        try {
          const value = JSON.parse(line)
          if (!value || value.contract !== contract || value.version !== 1) return stop()
          if (value.stage === 'ready' && Object.keys(value).length === 3) {
            if (ready || result) return stop()
            ready = true
            fresh()
            if (options.signal.aborted) return stop()
            sent = true
            stdin.end('go\n')
          } else if (value.stage === 'done' && Object.keys(value).length === 6) {
            const outcomes =
              action === 'move'
                ? ['moved', 'refused', 'uncertain']
                : ['purged', 'refused', 'held', 'uncertain']
            const success = action === 'move' ? 'moved' : 'purged'
            if (
              result ||
              !outcomes.includes(value.outcome) ||
              !REASONS.includes(value.reason) ||
              typeof value.attempted !== 'boolean' ||
              (value.attempted && !sent) ||
              (sent && !ready) ||
              (value.outcome === success) !== (value.reason === 'complete') ||
              (value.outcome === 'refused') === value.attempted
            )
              return stop()
            result = { outcome: value.outcome, reason: value.reason, attempted: value.attempted }
          } else return stop()
        } catch {
          stop()
        }
      }
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      options.signal.removeEventListener('abort', abort)
      if (broken || code !== 0 || signal || pending || !result)
        reject(new PurgeHelperError(sent ? 'unconfirmed' : 'not-started'))
      else resolve(result)
    })
  })
}
