/**
 * Private append-only evidence for reviewed library quarantine, recovery and
 * purge. This module never moves, unlinks or changes a source file, projects
 * SQLite, grants authority, or treats a journal receipt as deletion permission.
 *
 * Record format: quarantine/recovery records are `…-v1` lines. Purge intents,
 * per-entry removal receipts and purge outcomes are `…-v2` lines in the same
 * hash chain (docs/library-purge.md). A journal without purge evidence stays
 * byte-compatible with v1-only readers; a v1-only reader refuses (503, held)
 * any journal containing a v2 line rather than misreading it.
 */
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { CacheLease } from './cache-lease.ts'
import { fail, HttpError } from './store.ts'

const FORMAT = 'lantern-quarantine-journal-v1'
const FORMAT_V2 = 'lantern-quarantine-journal-v2'
const MARKER = '.lantern-quarantine-v1'
const LOG = 'journal-v1.jsonl'
const ZERO = '0'.repeat(64)
export const LIFECYCLE_JOURNAL_LIMITS = {
  bytes: 16 * 1048576,
  line: 65536,
  records: 10000,
  entries: 32,
}
const token = z.string().regex(/^[a-f0-9]{32}$/)
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const digits = z.string().regex(/^\d{1,20}$/)
const identity = z
  .object({
    device: digits,
    inode: digits,
    size: digits,
    mtime: z.string().regex(/^-?\d{1,24}$/),
    links: z.number().int().min(1).max(65535),
  })
  .strict()
const relativePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !isAbsolute(path) &&
      !path.includes('\\') &&
      !path.includes('\0') &&
      path.split('/').every((p) => p !== '' && p !== '.' && p !== '..'),
  )
const entrySchema = z
  .object({
    slot: z
      .string()
      .regex(/^(?:main|side-(?:[0-9]|[12][0-9]|3[01])|alias-(?:[0-9]|[12][0-9]|3[01]))$/),
    fileId: z.string().regex(/^[a-zA-Z0-9._:-]{1,200}$/),
    sourceRelative: relativePath,
    identity,
  })
  .strict()
const baseIntent = { operationId: token, itemId: token, epoch: integer }
const stageSchema = z
  .object({
    ...baseIntent,
    action: z.literal('quarantine'),
    entries: z.array(entrySchema).min(1).max(LIFECYCLE_JOURNAL_LIMITS.entries),
  })
  .strict()
  .refine(
    (v) =>
      v.entries.filter((e) => e.slot === 'main').length === 1 &&
      new Set(v.entries.map((e) => e.slot)).size === v.entries.length &&
      new Set(v.entries.map((e) => e.sourceRelative)).size === v.entries.length,
  )
const recoverSchema = z
  .object({
    ...baseIntent,
    action: z.literal('recover'),
    fromOperationId: token,
    fromItemId: token,
  })
  .strict()
/** Purge of exactly these retained slots of one quarantine item, each via its own hold. */
const purgeSchema = z
  .object({
    ...baseIntent,
    action: z.literal('purge'),
    fromOperationId: token,
    fromItemId: token,
    entries: z
      .array(
        z
          .object({
            slot: entrySchema.shape.slot,
            hold: z.string().regex(/^\.hold-[a-f0-9]{32}-[a-z0-9-]{1,12}$/),
            identity,
          })
          .strict(),
      )
      .min(1)
      .max(LIFECYCLE_JOURNAL_LIMITS.entries),
  })
  .strict()
  .refine(
    (v) =>
      new Set(v.entries.map((e) => e.slot)).size === v.entries.length &&
      new Set(v.entries.map((e) => e.hold)).size === v.entries.length,
  )
const intentSchema = z.union([stageSchema, recoverSchema, purgeSchema])
const outcomeSchema = z
  .object({
    ...baseIntent,
    state: z.enum(['not-moved', 'staged', 'restored', 'purged', 'partial', 'conflict', 'unknown']),
  })
  .strict()
/** A verified, closed helper report that one purge entry's name was removed. */
const receiptSchema = z
  .object({ ...baseIntent, slot: entrySchema.shape.slot, result: z.literal('removed') })
  .strict()
const payloadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('intent'), value: intentSchema }).strict(),
  z.object({ kind: z.literal('outcome'), value: outcomeSchema }).strict(),
  z.object({ kind: z.literal('receipt'), value: receiptSchema }).strict(),
])
const headSchema = z
  .object({ sequence: integer, hash: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict()
const recordSchema = z
  .object({
    format: z.enum([FORMAT, FORMAT_V2]),
    sequence: integer.min(1),
    previous: z.string().regex(/^[a-f0-9]{64}$/),
    instance: token,
    library: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/),
    at: integer,
    payload: payloadSchema,
    hash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
export type LifecycleIdentity = z.infer<typeof identity>
export type LifecycleEntry = z.infer<typeof entrySchema>
export type QuarantineIntent = z.infer<typeof stageSchema>
export type LifecycleIntent = z.infer<typeof intentSchema>
export type PurgeIntent = z.infer<typeof purgeSchema>
export type LifecycleOutcome = z.infer<typeof outcomeSchema>
export type LifecycleReceipt = z.infer<typeof receiptSchema>
export type LifecycleLocation = 'matches' | 'missing' | 'changed' | 'unsafe'
export type PurgeObservation = {
  slot: string
  /**
   * The retained entry at its private item slot: `matches` is the same regular
   * file (device, inode, size, mtime); its link count is reported separately
   * because removing one linked name lowers its siblings' count.
   */
  staged: LifecycleLocation
  links: number | null
  /** The purge's private hold directory: absent, or present with anything in it. */
  hold: 'missing' | 'present' | 'unsafe'
}
export type LifecycleJournalHead = z.infer<typeof headSchema>
export const EMPTY_LIFECYCLE_JOURNAL: LifecycleJournalHead = { sequence: 0, hash: ZERO }
type Payload = z.infer<typeof payloadSchema>
type Record = z.infer<typeof recordSchema>
type Item = { intent: Record; outcome?: Record; receipts?: { [slot: string]: Record } }
type Guard = () => void
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const key = (v: { operationId: string; itemId: string }) => `${v.operationId}:${v.itemId}`
/** Purge evidence is written only in v2 lines; everything else stays v1. */
const purgeEvidence = (payload: Payload, items: Map<string, Item>) =>
  payload.kind === 'receipt' ||
  (payload.kind === 'intent' && payload.value.action === 'purge') ||
  (payload.kind === 'outcome' &&
    (items.get(key(payload.value))?.intent.payload.value as LifecycleIntent | undefined)?.action ===
      'purge')
const contains = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}
export const lifecycleIdentity = (s: BigIntStats): LifecycleIdentity => ({
  device: String(s.dev),
  inode: String(s.ino),
  size: String(s.size),
  mtime: String(s.mtimeNs),
  links: Number(s.nlink),
})
const same = (a: LifecycleIdentity, b: LifecycleIdentity) => JSON.stringify(a) === JSON.stringify(b)

async function boundedRead(file: FileHandle, maximum: number) {
  const chunks: Buffer[] = []
  let bytes = 0
  while (true) {
    const block = Buffer.alloc(Math.min(65536, maximum + 1 - bytes))
    const read = await file.read(block, 0, block.length, null)
    if (!read.bytesRead) return Buffer.concat(chunks, bytes)
    bytes += read.bytesRead
    if (bytes > maximum) return fail(503, 'Quarantine evidence exceeds its bound.')
    chunks.push(block.subarray(0, read.bytesRead))
  }
}

export type LifecycleJournalOptions = {
  /** Existing private directory, configured by the operator, never an HTTP path. */
  root: string
  sourceRoot: string
  instance: string
  library: string
  /** All configured library/download/cache/archive/demo roots, including offline ones. */
  protectedRoots: string[]
  /** A previously committed DB witness; a longer valid log still needs reconciliation. */
  witness: LifecycleJournalHead
}

export class MediaLifecycleJournal {
  private file!: FileHandle
  private lease!: CacheLease
  private rootIdentity!: { device: bigint; inode: bigint }
  private fileIdentity!: { device: bigint; inode: bigint }
  private marker = ''
  private items = new Map<string, Item>()
  private hashes = [ZERO]
  private operations = new Map<string, { epoch: number; action: LifecycleIntent['action'] }>()
  private epoch = 0
  private reconciled = false
  private bytes = 0
  private poisoned = false
  private closing = false
  private closed = false
  private queue: Promise<unknown> = Promise.resolve()
  private closeTask?: Promise<void>
  private options: LifecycleJournalOptions
  private constructor(options: LifecycleJournalOptions) {
    this.options = structuredClone(options)
  }

  static async open(options: LifecycleJournalOptions, check: Guard) {
    const journal = new MediaLifecycleJournal(options)
    try {
      await journal.initialize(check)
      return journal
    } catch (error) {
      // A failed descriptor close does not prove I/O ended: retain the lock.
      if (journal.file) await journal.file.close()
      journal.lease?.close()
      throw error instanceof HttpError
        ? error
        : new HttpError(
            503,
            'Quarantine journal could not be opened; existing evidence was preserved.',
          )
    }
  }
  private async initialize(check: Guard) {
    const o = this.options
    if (
      !token.safeParse(o.instance).success ||
      !/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(o.library) ||
      !isAbsolute(o.root) ||
      !isAbsolute(o.sourceRoot) ||
      o.root.includes('\0') ||
      o.sourceRoot.includes('\0')
    )
      fail(503, 'Quarantine journal configuration is invalid.')
    check()
    o.root = resolve(o.root)
    o.sourceRoot = resolve(o.sourceRoot)
    const info = await lstat(o.root, { bigint: true })
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.mode & 0o077n ||
      (await realpath(o.root)) !== o.root
    )
      fail(503, 'Quarantine requires a private directory without symlinks.')
    const source = await lstat(o.sourceRoot, { bigint: true })
    if (
      !source.isDirectory() ||
      source.isSymbolicLink() ||
      (await realpath(o.sourceRoot)) !== o.sourceRoot ||
      source.dev !== info.dev
    )
      fail(503, 'Quarantine must be separate and on the same filesystem as its library.')
    for (const path of [o.sourceRoot, ...o.protectedRoots]) {
      if (!isAbsolute(path) || path.includes('\0'))
        fail(503, 'Quarantine journal configuration is invalid.')
      const physical = await realpath(path).catch(() => resolve(path))
      if (contains(physical, o.root) || contains(o.root, physical))
        fail(503, 'Quarantine must be separate from all media and cache roots.')
    }
    this.rootIdentity = { device: info.dev, inode: info.ino }
    const names = await readdir(o.root)
    if (
      names.some((n) => ![MARKER, LOG, '.lock', 'items'].includes(n)) ||
      (!names.includes(MARKER) && names.some((n) => n !== '.lock'))
    )
      fail(503, 'Quarantine ownership is unknown; existing files were preserved.')
    check()
    this.lease = new CacheLease(join(o.root, '.lock'))
    this.marker =
      JSON.stringify({
        format: FORMAT,
        instance: o.instance,
        library: o.library,
        device: String(info.dev),
      }) + '\n'
    const owner = join(o.root, MARKER)
    if (!names.includes(MARKER)) {
      const descriptor = await open(
        owner,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      )
      try {
        await descriptor.writeFile(this.marker)
        await descriptor.sync()
      } finally {
        await descriptor.close()
      }
      await this.syncDirectory(o.root)
    }
    await this.checkRoot()
    await mkdir(join(o.root, 'items'), { mode: 0o700 }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    })
    const items = await lstat(join(o.root, 'items'))
    if (!items.isDirectory() || items.isSymbolicLink() || items.mode & 0o077)
      fail(503, 'Quarantine item storage is invalid.')
    this.file = await open(
      join(o.root, LOG),
      constants.O_RDWR |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    )
    const held = await this.file.stat({ bigint: true })
    if (
      !held.isFile() ||
      held.nlink !== 1n ||
      held.mode & 0o077n ||
      held.size > BigInt(LIFECYCLE_JOURNAL_LIMITS.bytes)
    )
      fail(503, 'Quarantine journal is invalid or exceeds its bound.')
    this.fileIdentity = { device: held.dev, inode: held.ino }
    const data = await boundedRead(this.file, LIFECYCLE_JOURNAL_LIMITS.bytes)
    if (data.length !== Number(held.size)) fail(503, 'Quarantine journal changed while opening.')
    this.bytes = data.length
    this.parse(data)
    const witness = headSchema.safeParse(o.witness)
    if (!witness.success || this.hashes[witness.data.sequence] !== witness.data.hash)
      fail(
        503,
        'Quarantine journal disagrees with the saved database witness. Review recovery first.',
      )
    this.reconciled = witness.success && witness.data.sequence === this.hashes.length - 1
    await this.file.sync()
    await this.syncDirectory(o.root)
    await this.assertCurrent()
    check()
  }
  private parse(bytes: Buffer) {
    if (!bytes.length) return
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      fail(503, 'Quarantine journal is unreadable; it was preserved.')
    }
    if (!text!.endsWith('\n'))
      fail(503, 'Quarantine journal has an incomplete record; it was preserved.')
    for (const line of text!.slice(0, -1).split('\n')) {
      if (
        Buffer.byteLength(line) + 1 > LIFECYCLE_JOURNAL_LIMITS.line ||
        this.hashes.length > LIFECYCLE_JOURNAL_LIMITS.records
      )
        fail(503, 'Quarantine journal exceeds its bounds.')
      let record: Record
      try {
        record = recordSchema.parse(JSON.parse(line))
      } catch {
        fail(503, 'Quarantine journal is invalid; it was preserved.')
      }
      const { hash: checksum, ...body } = record!
      if (
        record!.instance !== this.options.instance ||
        record!.library !== this.options.library ||
        record!.sequence !== this.hashes.length ||
        record!.previous !== this.hashes.at(-1) ||
        hash(JSON.stringify(body)) !== checksum ||
        JSON.stringify(record!) !== line ||
        record!.format !== (purgeEvidence(record!.payload, this.items) ? FORMAT_V2 : FORMAT)
      )
        fail(503, 'Quarantine journal chain is invalid; it was preserved.')
      try {
        this.apply(record!)
      } catch {
        return fail(503, 'Quarantine journal history is inconsistent; it was preserved.')
      }
      this.hashes.push(checksum)
    }
  }
  private validate(payload: Payload) {
    const prior = this.items.get(key(payload.value))
    if (payload.kind === 'receipt') {
      const value = payload.value
      const intent = prior?.intent.payload
      if (
        !prior ||
        !intent ||
        intent.kind !== 'intent' ||
        intent.value.action !== 'purge' ||
        intent.value.epoch !== value.epoch ||
        !intent.value.entries.some((e) => e.slot === value.slot)
      )
        return fail(409, 'This removal receipt has no matching purge intent.')
      const earlier = prior.receipts?.[value.slot]
      if (earlier) {
        if (JSON.stringify(earlier.payload) !== JSON.stringify(payload))
          fail(409, 'This removal already has a different receipt.')
        return earlier
      }
      // A settled purge accepts no later receipt.
      if (prior.outcome) return fail(409, 'This purge already has an outcome.')
      return null
    }
    if (payload.kind === 'intent') {
      const value = payload.value
      if (prior) {
        if (JSON.stringify(prior.intent.payload) !== JSON.stringify(payload))
          fail(409, 'This lifecycle operation already names different evidence.')
        return prior.intent
      }
      const operation = this.operations.get(value.operationId)
      if (
        (operation && (operation.epoch !== value.epoch || operation.action !== value.action)) ||
        (!operation && value.epoch < this.epoch)
      )
        return fail(409, 'Lifecycle operation epochs or actions disagree.')
      if (value.action === 'recover' || value.action === 'purge') {
        const from = this.items.get(
          key({ operationId: value.fromOperationId, itemId: value.fromItemId }),
        )?.intent.payload
        if (!from || from.kind !== 'intent' || from.value.action !== 'quarantine')
          fail(409, 'Recovery and purge must reference a known quarantine intent.')
        if (value.action === 'purge') {
          const slots = new Set((from!.value as QuarantineIntent).entries.map((e) => e.slot))
          if (value.entries.some((e) => !slots.has(e.slot)))
            fail(409, 'A purge may name only slots of its quarantine intent.')
        }
      }
    } else {
      const value = payload.value
      if (!prior || prior.intent.payload.value.epoch !== value.epoch)
        return fail(409, 'This lifecycle outcome has no matching intent.')
      const intent = prior.intent.payload
      if (
        intent.kind !== 'intent' ||
        (value.state === 'staged' && intent.value.action !== 'quarantine') ||
        (value.state === 'restored' && intent.value.action !== 'recover') ||
        (value.state === 'purged' && intent.value.action !== 'purge')
      )
        return fail(409, 'This lifecycle outcome does not match its action.')
      if (prior.outcome) {
        if (JSON.stringify(prior.outcome.payload) !== JSON.stringify(payload))
          fail(409, 'This lifecycle operation already has a different outcome.')
        return prior.outcome
      }
    }
    return null
  }
  private apply(record: Record) {
    if (this.validate(record.payload)) fail(503, 'Quarantine journal contains a repeated record.')
    const k = key(record.payload.value)
    if (record.payload.kind === 'intent') {
      const intent = record.payload.value
      this.items.set(k, { intent: record })
      this.operations.set(intent.operationId, { epoch: intent.epoch, action: intent.action })
      this.epoch = Math.max(this.epoch, intent.epoch)
    } else if (record.payload.kind === 'receipt') {
      const item = this.items.get(k)!
      item.receipts = { ...item.receipts, [record.payload.value.slot]: record }
    } else this.items.get(k)!.outcome = record
  }
  private async syncDirectory(path: string) {
    const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      await file.sync()
    } finally {
      await file.close()
    }
  }
  private async checkRoot() {
    this.lease.assertHeld()
    const root = await lstat(this.options.root, { bigint: true })
    if (
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      root.dev !== this.rootIdentity.device ||
      root.ino !== this.rootIdentity.inode ||
      root.mode & 0o077n ||
      (await realpath(this.options.root)) !== this.options.root
    )
      fail(503, 'Quarantine directory ownership changed.')
    const marker = await open(
      join(this.options.root, MARKER),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const info = await marker.stat()
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > 4096 ||
        info.mode & 0o077 ||
        (await boundedRead(marker, 4096)).toString() !== this.marker
      )
        fail(503, 'Quarantine ownership does not match this database and library.')
    } finally {
      await marker.close()
    }
  }
  private async assertCurrent() {
    if (this.closed || this.poisoned)
      fail(503, 'Quarantine journal needs recovery before further work.')
    await this.checkRoot()
    const held = await this.file.stat({ bigint: true }),
      named = await lstat(join(this.options.root, LOG), { bigint: true })
    if (
      !held.isFile() ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      held.nlink !== 1n ||
      held.dev !== this.fileIdentity.device ||
      held.ino !== this.fileIdentity.inode ||
      named.dev !== held.dev ||
      named.ino !== held.ino ||
      held.size !== BigInt(this.bytes) ||
      held.mode & 0o077n
    )
      fail(503, 'Quarantine journal changed outside its owner; it was preserved.')
  }
  head(): LifecycleJournalHead {
    if (this.closed || this.poisoned)
      fail(503, 'Quarantine journal needs recovery before further work.')
    return { sequence: this.hashes.length - 1, hash: this.hashes.at(-1)! }
  }
  /** The move process must keep this flock alive even after its parent crashes. */
  async effectLease(check: Guard) {
    if (this.closing) fail(503, 'Quarantine journal is closing.')
    check()
    await this.assertCurrent()
    check()
    return this.lease.inheritedDescriptor()
  }
  /** Bounded private evidence for an explicit reconciliation review; never a DTO. */
  knownItems(): {
    intent: LifecycleIntent
    outcome: LifecycleOutcome | null
    /** Purge only: slots whose removal a verified helper report confirmed. */
    removed: string[]
  }[] {
    this.head()
    return Array.from(this.items.values(), (entry) =>
      structuredClone({
        intent: entry.intent.payload.value as LifecycleIntent,
        outcome: entry.outcome ? (entry.outcome.payload.value as LifecycleOutcome) : null,
        removed: Object.keys(entry.receipts ?? {}).sort(),
      }),
    )
  }
  item(operationId: string, itemId: string) {
    const v = this.items.get(key({ operationId, itemId }))
    return v ? structuredClone(v) : null
  }
  /** Caller must commit its reviewed reconciliation/DB witness before resuming actions. */
  async acceptReconciledHead(expected: LifecycleJournalHead, check: Guard) {
    const operation = this.queue.then(async () => {
      check()
      await this.assertCurrent()
      const head = headSchema.safeParse(expected)
      if (
        !head.success ||
        head.data.sequence !== this.head().sequence ||
        head.data.hash !== this.head().hash
      )
        return fail(409, 'The journal changed during recovery review.')
      check()
      this.reconciled = true
    })
    this.queue = operation.catch(() => {})
    return operation
  }
  async intent(value: LifecycleIntent, expected: LifecycleJournalHead, check: Guard) {
    return this.append({ kind: 'intent', value }, expected, check)
  }
  async outcome(value: LifecycleOutcome, expected: LifecycleJournalHead, check: Guard) {
    return this.append({ kind: 'outcome', value }, expected, check)
  }
  async receipt(value: LifecycleReceipt, expected: LifecycleJournalHead, check: Guard) {
    return this.append({ kind: 'receipt', value }, expected, check)
  }
  private append(input: Payload, expected: LifecycleJournalHead, check: Guard) {
    if (this.closing || this.closed) fail(503, 'Quarantine journal is closing.')
    const operation = this.queue.then(async () => {
      check()
      await this.assertCurrent()
      const parsed = payloadSchema.safeParse(input),
        head = headSchema.safeParse(expected)
      if (!parsed.success || !head.success) return fail(400, 'Invalid lifecycle journal evidence.')
      const payload = parsed.data,
        replay = this.validate(payload)
      if (replay) return { record: structuredClone(replay), replayed: true }
      if (!this.reconciled)
        return fail(409, 'The journal is ahead of its database witness. Review recovery first.')
      if (head.data.sequence !== this.head().sequence || head.data.hash !== this.head().hash)
        fail(409, 'The quarantine journal changed. Review its current state again.')
      if (this.hashes.length > LIFECYCLE_JOURNAL_LIMITS.records)
        fail(503, 'Quarantine journal record limit reached; review maintenance first.')
      const body = {
        format: (purgeEvidence(payload, this.items) ? FORMAT_V2 : FORMAT) as Record['format'],
        sequence: this.hashes.length,
        previous: this.hashes.at(-1)!,
        instance: this.options.instance,
        library: this.options.library,
        at: Date.now(),
        payload,
      }
      const record = { ...body, hash: hash(JSON.stringify(body)) },
        line = JSON.stringify(record) + '\n'
      const size = Buffer.byteLength(line)
      if (
        size > LIFECYCLE_JOURNAL_LIMITS.line ||
        this.bytes + size > LIFECYCLE_JOURNAL_LIMITS.bytes
      )
        fail(503, 'Quarantine journal size limit reached; no intent was written.')
      check()
      try {
        await this.file.appendFile(line)
        await this.file.sync()
        this.bytes += size
        await this.assertCurrent()
        this.apply(record)
        this.hashes.push(record.hash)
      } catch (error) {
        this.poisoned = true
        throw error
      }
      check()
      return { record: structuredClone(record), replayed: false }
    })
    this.queue = operation.catch(() => {})
    return operation
  }
  /** Metadata-only observation. It never retries an interrupted filesystem effect. */
  async observe(operationId: string, itemId: string, check: Guard) {
    check()
    await this.assertCurrent()
    const event = this.items.get(key({ operationId, itemId }))?.intent.payload
    if (!event || event.kind !== 'intent' || event.value.action !== 'quarantine')
      return fail(404, 'Quarantine intent unavailable.')
    const intent = event.value
    const location = (root: string, rel: string, expected: LifecycleIdentity) =>
      this.location(root, rel, expected)
    const observations = []
    for (const entry of intent.entries) {
      check()
      const source = await location(this.options.sourceRoot, entry.sourceRelative, entry.identity)
      const staged = await location(
        this.options.root,
        `items/${intent.operationId}/${intent.itemId}/${entry.slot}`,
        entry.identity,
      )
      observations.push({ slot: entry.slot, source, staged })
    }
    await this.assertCurrent()
    check()
    return observations
  }
  private async location(
    root: string,
    rel: string,
    expected: LifecycleIdentity,
  ): Promise<LifecycleLocation> {
    let path = root
    for (const component of rel.split('/').slice(0, -1)) {
      path = join(path, component)
      try {
        const s = await lstat(path)
        if (!s.isDirectory() || s.isSymbolicLink()) return 'unsafe'
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
        throw e
      }
    }
    try {
      if ((await realpath(path)) !== path) return 'unsafe'
      const s = await lstat(join(root, rel), { bigint: true })
      return s.isFile() && !s.isSymbolicLink() && same(lifecycleIdentity(s), expected)
        ? 'matches'
        : 'changed'
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
      throw e
    }
  }
  /**
   * Metadata-only observation of a purge's retained slots and their private holds.
   * It never removes, moves or retries anything.
   */
  async observePurge(operationId: string, itemId: string, check: Guard) {
    check()
    await this.assertCurrent()
    const event = this.items.get(key({ operationId, itemId }))?.intent.payload
    if (!event || event.kind !== 'intent' || event.value.action !== 'purge')
      return fail(404, 'Purge intent unavailable.')
    const intent = event.value
    const base = `items/${intent.fromOperationId}/${intent.fromItemId}`
    const observations: PurgeObservation[] = []
    for (const entry of intent.entries) {
      check()
      let staged: LifecycleLocation = 'matches'
      let links: number | null = null
      let path = this.options.root
      for (const component of base.split('/')) {
        path = join(path, component)
        try {
          const s = await lstat(path)
          if (!s.isDirectory() || s.isSymbolicLink()) staged = 'unsafe'
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
          staged = 'missing'
        }
        if (staged !== 'matches') break
      }
      if (staged === 'matches' && (await realpath(path)) !== path) staged = 'unsafe'
      if (staged === 'matches')
        try {
          const s = await lstat(join(path, entry.slot), { bigint: true })
          const { links: now, ...a } = lifecycleIdentity(s),
            { links: _expected, ...b } = entry.identity
          staged =
            s.isFile() && !s.isSymbolicLink() && JSON.stringify(a) === JSON.stringify(b)
              ? 'matches'
              : 'changed'
          links = now
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
          staged = 'missing'
        }
      let hold: PurgeObservation['hold']
      try {
        const s = await lstat(join(this.options.root, base, entry.hold))
        hold = s.isDirectory() && !s.isSymbolicLink() ? 'present' : 'unsafe'
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
        hold = 'missing'
      }
      observations.push({ slot: entry.slot, staged, links, hold })
    }
    await this.assertCurrent()
    check()
    return observations
  }
  close() {
    if (this.closeTask) return this.closeTask
    this.closing = true
    this.closeTask = this.queue.then(async () => {
      await this.file.close()
      this.lease.close()
      this.closed = true
    })
    return this.closeTask
  }
}
