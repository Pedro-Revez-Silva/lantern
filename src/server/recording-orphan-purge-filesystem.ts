/**
 * Internal archive transaction for reviewed permanent removal of staged orphan
 * media (docs/recording-orphan-purge.md). Not a producer or authority grant:
 * the caller owns the exact asset/physical scopes, proves eligibility and binds
 * its reviewed policy. The only media effect is the existing, unchanged native
 * `purge-v1` of one exact private `lifecycle/items/STAGE/ITEM/main` name through
 * a fresh no-clobber hold, under the archive's exclusive `.owner` lock inherited
 * as fd 3. There is no Node unlink, copy, rename or link of media. Close waits
 * for actual read/helper/output/journal closure before releasing exclusion.
 */
import { createHash, randomBytes } from 'node:crypto'
import { constants, lstatSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { RecordingArchiveLock } from './recording-archive-lock.ts'
import {
  observePurgeItem,
  purgePaths,
  readPurgeStructure,
  runPurgeHelper,
  PurgeHelperError,
  PurgeLayoutError,
  type AssetIdentity,
  type PurgePaths,
} from './recording-purge-fs.ts'
import {
  orphanItemSchema,
  readOrphanJournal,
  type OrphanJournalItem,
} from './recording-orphan-journal.ts'
import {
  OrphanPurgeJournal,
  ORPHAN_PURGE_JOURNAL_LIMITS,
  type OrphanPurgeJournalPayload,
} from './recording-orphan-purge-journal.ts'

const hex32 = z.string().regex(/^[a-f0-9]{32}$/)
const hex64 = z.string().regex(/^[a-f0-9]{64}$/)
const MAX_BYTES = 24n * 1048576n
export const orphanPurgePlanSchema = z
  .object({
    archive: hex32,
    operation: hex32,
    action: z.literal('purge'),
    from: hex32,
    items: z.array(orphanItemSchema).min(1).max(ORPHAN_PURGE_JOURNAL_LIMITS.assets),
  })
  .strict()
export type OrphanPurgePlan = z.infer<typeof orphanPurgePlanSchema>
export type OrphanPurgeOutcome = 'removed' | 'retained' | 'unknown'
export type OrphanPurgeResult = { hash: string; outcome: OrphanPurgeOutcome; attempted: boolean }
/** Exact private slot clock evidence; server-only, never a response field. */
export type SlotClock = {
  device: string
  inode: string
  size: string
  mtime: string
  ctime: string
  birth: string
}
const refused = () =>
  new PurgeLayoutError(
    'The private orphan media changed or its review is unavailable; nothing was removed.',
  )
const slotPath = (paths: PurgePaths, item: { owner: string; item: string }) =>
  join(paths.items, item.owner, item.item, 'main')

/**
 * Streamed content verification of one exact private slot (96 KiB reads with a
 * base64 carry), bounded to 24 MiB, refusing growth or any change of the
 * descriptor or name metadata. Never changes anything.
 */
export async function verifyPrivateSlot(
  paths: PurgePaths,
  item: OrphanJournalItem,
): Promise<
  | { state: 'missing' | 'foreign' | 'oversized' | 'mismatch' | 'changed' }
  | { state: 'ok'; clock: SlotClock; bytes: number }
> {
  const path = slotPath(paths, item)
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' }
    if (code === 'ELOOP') return { state: 'foreign' }
    throw error
  }
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n) return { state: 'foreign' }
    if (before.size > MAX_BYTES) return { state: 'oversized' }
    const identity: AssetIdentity = {
      device: String(before.dev),
      inode: String(before.ino),
      size: String(before.size),
      mtime: String(before.mtimeNs),
      links: 1,
    }
    if (JSON.stringify(identity) !== JSON.stringify(item.identity)) return { state: 'foreign' }
    const digest = createHash('sha256'),
      slab = Buffer.alloc(96 * 1024)
    let used = 0,
      tail = Buffer.alloc(0)
    for (;;) {
      const { bytesRead } = await file.read(slab, 0, slab.length, used)
      if (!bytesRead) break
      used += bytesRead
      if (BigInt(used) > before.size) return { state: 'changed' }
      const data = tail.length
        ? Buffer.concat([tail, slab.subarray(0, bytesRead)])
        : slab.subarray(0, bytesRead)
      const whole = data.length - (data.length % 3)
      digest.update(data.subarray(0, whole).toString('base64'))
      tail = Buffer.from(data.subarray(whole))
    }
    digest.update(tail.toString('base64'))
    const after = await file.stat({ bigint: true })
    let named
    try {
      named = await lstat(path, { bigint: true })
    } catch {
      return { state: 'changed' }
    }
    const same = (s: typeof before) =>
      s.isFile() &&
      !s.isSymbolicLink() &&
      s.nlink === 1n &&
      s.dev === before.dev &&
      s.ino === before.ino &&
      s.size === before.size &&
      s.mtimeNs === before.mtimeNs &&
      s.ctimeNs === before.ctimeNs &&
      s.birthtimeNs === before.birthtimeNs
    if (BigInt(used) !== before.size || !same(after) || !same(named)) return { state: 'changed' }
    if (digest.digest('hex') !== item.hash) return { state: 'mismatch' }
    return {
      state: 'ok',
      clock: {
        device: String(before.dev),
        inode: String(before.ino),
        size: String(before.size),
        mtime: String(before.mtimeNs),
        ctime: String(before.ctimeNs),
        birth: String(before.birthtimeNs),
      },
      bytes: Number(before.blocks * 512n),
    }
  } finally {
    await file.close()
  }
}
/** Metadata-only: `removed` needs a receipt AND absent slot and hold. */
export async function observeOrphanPurgeItem(
  paths: PurgePaths,
  item: OrphanJournalItem,
  receipt: boolean,
): Promise<OrphanPurgeOutcome> {
  try {
    const seen = await observePurgeItem(paths, { ...item, stage: 'staged' }, receipt)
    // `staged` = the exact inode is still in its private slot with no hold.
    return seen === 'removed' ? 'removed' : seen === 'staged' && !receipt ? 'retained' : 'unknown'
  } catch {
    return 'unknown'
  }
}
function checkedPlan(value: OrphanPurgePlan) {
  if (
    !value ||
    !Array.isArray(value.items) ||
    value.items.length < 1 ||
    value.items.length > ORPHAN_PURGE_JOURNAL_LIMITS.assets
  )
    throw refused()
  const plan = orphanPurgePlanSchema.parse(value)
  if (
    plan.from === plan.operation ||
    new Set(plan.items.map((r) => r.hash)).size !== plan.items.length ||
    new Set(plan.items.map((r) => r.item)).size !== plan.items.length ||
    plan.items.some((r) => r.owner !== plan.from)
  )
    throw refused()
  return plan
}
type Options = {
  helper: string
  signal: AbortSignal
  /** Synchronous current actor/policy/source/claim checks, including after waits. */
  check: () => void
}
export type OrphanPurgeHooks = {
  /** Async boundary injection (tests): journal, intent, reported, receipt. */
  point?: (name: string, hash?: string) => Promise<void>
  /** Per-item truthful projection while exclusion is held; a throw stops everything. */
  project: (result: OrphanPurgeResult) => void
}
export class OrphanPurgeInterrupted extends Error {}
/** Refused before the journal existed: nothing was journaled, permitted or touched. */
export class OrphanPurgeNotStarted extends Error {}

export class OrphanPurgeArchive {
  private paths: PurgePaths
  private archive: string
  private lock: RecordingArchiveLock
  private options: Options
  private controller = new AbortController()
  private signal: AbortSignal
  private pending?: Promise<unknown>
  private closing?: Promise<void>
  private constructor(
    paths: PurgePaths,
    archive: string,
    lock: RecordingArchiveLock,
    options: Options,
  ) {
    this.paths = paths
    this.archive = archive
    this.lock = lock
    this.options = options
    this.signal = AbortSignal.any([options.signal, this.controller.signal])
  }
  /** Exclusive archive lock and existing private layout only; opening never removes media. */
  static async open(root: string, archive: string, options: Options) {
    hex32.parse(archive)
    options.signal.throwIfAborted()
    const value: unknown = options.check()
    if (value !== undefined) {
      if (value instanceof Promise) void value.catch(() => {})
      throw refused()
    }
    const paths = purgePaths(resolve(root))
    const lock = new RecordingArchiveLock(paths.root, archive, 'removal')
    const session = new OrphanPurgeArchive(paths, archive, lock, options)
    try {
      if (!(await readPurgeStructure(paths, archive))?.itemsPresent) throw refused()
      session.check()
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }
  private check = () => {
    this.signal.throwIfAborted()
    this.lock.check()
    const value: unknown = this.options.check()
    if (value !== undefined) {
      if (value instanceof Promise) void value.catch(() => {})
      throw refused()
    }
  }
  get privatePaths() {
    return this.paths
  }
  /** Server-only ownership evidence for this held archive, never a response DTO. */
  ownershipBinding() {
    this.check()
    const root = lstatSync(this.paths.root, { bigint: true })
    const marker = this.lock.inheritedDescriptor()
    this.check()
    return {
      root: this.paths.root,
      archive: this.archive,
      directoryDevice: String(root.dev),
      directoryInode: String(root.ino),
      markerDevice: marker.device,
      markerInode: marker.inode,
    }
  }
  private one<T>(run: () => Promise<T>): Promise<T> {
    if (this.closing || this.pending) return Promise.reject(refused())
    const work: Promise<T> = Promise.resolve()
      .then(() => {
        this.check()
        return run()
      })
      .finally(() => {
        if (this.pending === work) this.pending = undefined
      })
    this.pending = work
    return work
  }
  /** Exact staging provenance: the stage journal's own item with a `staged` receipt. */
  private async stageItems(stage: string, hashes: readonly string[]) {
    const source = await readOrphanJournal(this.paths, this.archive, stage)
    this.check()
    if (source.begin.action !== 'stage') throw refused()
    return hashes.map((hash) => {
      const item = source.begin.items.find((i) => i.hash === hash)
      if (!item || !source.intents.has(hash) || source.receipts.get(hash) !== 'staged') return null
      return item
    })
  }
  /**
   * Per-item evidence for a review: stage provenance, exact identity, clocks and
   * content. Reads bytes, never under a database transaction.
   */
  assess(stage: string, hashes: readonly string[]) {
    hex32.parse(stage)
    if (
      !hashes.length ||
      hashes.length > ORPHAN_PURGE_JOURNAL_LIMITS.assets ||
      new Set(hashes).size !== hashes.length ||
      hashes.some((h) => !hex64.safeParse(h).success)
    )
      return Promise.reject(refused())
    return this.one(async () => {
      const items = await this.stageItems(stage, hashes)
      const out: (
        | {
            hash: string
            state: 'not-staged' | 'missing' | 'foreign' | 'oversized' | 'mismatch' | 'changed'
          }
        | { hash: string; state: 'ok'; item: OrphanJournalItem; clock: SlotClock; bytes: number }
      )[] = []
      for (const [n, hash] of hashes.entries()) {
        const item = items[n]
        if (!item) {
          out.push({ hash, state: 'not-staged' })
          continue
        }
        this.check()
        const verified = await verifyPrivateSlot(this.paths, item)
        this.check()
        out.push(
          verified.state === 'ok' ? { hash, ...verified, item } : { hash, state: verified.state },
        )
      }
      return out
    })
  }
  /**
   * Immutable plan/claim provenance is journaled before any permission. Per
   * item: synchronous check, fsynced intent, native purge-v1 (check again at
   * the helper's `ready`), verified closed report, fresh observation, fsynced
   * receipt, then the caller's projection. Any stop ends every later item.
   */
  execute(
    value: OrphanPurgePlan,
    reference: { id: string; owner: string },
    hooks: OrphanPurgeHooks,
  ): Promise<OrphanPurgeResult[]> {
    const plan = checkedPlan(value),
      claim = { id: hex32.parse(reference.id), owner: hex32.parse(reference.owner) }
    if (plan.archive !== this.archive) return Promise.reject(refused())
    return this.one(async () => {
      let journal: OrphanPurgeJournal
      try {
        // Revalidation independent of the review's descriptors.
        const items = await this.stageItems(
          plan.from,
          plan.items.map((i) => i.hash),
        )
        if (plan.items.some((item, n) => JSON.stringify(items[n]) !== JSON.stringify(item)))
          throw refused()
        for (const item of plan.items) {
          this.check()
          if ((await verifyPrivateSlot(this.paths, item)).state !== 'ok') throw refused()
        }
        this.check()
        journal = await OrphanPurgeJournal.create(this.paths, this.archive, plan.operation, {
          kind: 'begin',
          action: 'purge',
          from: plan.from,
          claim,
          items: plan.items,
        })
      } catch (error) {
        // An exclusive create that failed after creating the file is still
        // evidence; only a missing journal proves nothing started.
        try {
          await lstat(join(this.paths.journal, plan.operation + '.jsonl'))
        } catch (missing) {
          if ((missing as NodeJS.ErrnoException).code === 'ENOENT')
            throw new OrphanPurgeNotStarted()
        }
        throw error
      }
      const results: OrphanPurgeResult[] = []
      let stopped = false,
        interrupted = false
      const settle = (result: OrphanPurgeResult) => {
        results.push(result)
        if (interrupted) return
        try {
          hooks.project(result)
        } catch {
          // A failed projection must never downgrade what happened: stop and
          // leave the rest for an explicit, journal-backed reconciliation.
          interrupted = true
          stopped = true
        }
      }
      try {
        await hooks.point?.('journal')
        for (const item of plan.items) {
          if (stopped || this.signal.aborted) {
            // Never attempted and no intent: the exact private file stays.
            results.push({ hash: item.hash, outcome: 'retained', attempted: false })
            continue
          }
          let attempted = false,
            intent = false
          try {
            this.check()
            await journal.append({ kind: 'intent', hash: item.hash })
            intent = true
            await hooks.point?.('intent', item.hash)
            this.check()
            const lifecycle = await lstat(this.paths.lifecycle, { bigint: true })
            this.check()
            let reported
            try {
              reported = await runPurgeHelper(
                'purge',
                [
                  this.paths.lifecycle,
                  String(lifecycle.dev),
                  String(lifecycle.ino),
                  `items/${item.owner}/${item.item}`,
                  'main',
                  `.hold-${plan.operation}`,
                  item.identity.device,
                  item.identity.inode,
                  item.identity.size,
                  item.identity.mtime,
                  '1',
                ],
                {
                  helper: this.options.helper,
                  lock: this.lock,
                  check: this.check,
                  signal: this.signal,
                },
              )
              attempted = reported.attempted
            } catch (error) {
              attempted = !(error instanceof PurgeHelperError) || error.effect === 'unconfirmed'
              throw error
            }
            if (reported.outcome !== 'purged') {
              settle({
                hash: item.hash,
                outcome:
                  reported.outcome === 'refused'
                    ? await observeOrphanPurgeItem(this.paths, item, false)
                    : 'unknown',
                attempted: reported.attempted,
              })
              stopped = true
              continue
            }
            await hooks.point?.('reported', item.hash)
            // A verified report alone is not enough: slot and hold must be gone.
            if ((await observeOrphanPurgeItem(this.paths, item, true)) !== 'removed') {
              settle({ hash: item.hash, outcome: 'unknown', attempted: true })
              stopped = true
              continue
            }
            await journal.append({ kind: 'receipt', hash: item.hash, result: 'removed' })
            await hooks.point?.('receipt', item.hash)
            settle({ hash: item.hash, outcome: 'removed', attempted: true })
          } catch {
            // Before permission (a stop, a lost authority or a refused start),
            // the private file is observed; after it, the result is unknown.
            settle({
              hash: item.hash,
              outcome:
                attempted || (intent && journal.poisonedOrClosed)
                  ? 'unknown'
                  : await observeOrphanPurgeItem(this.paths, item, false),
              attempted,
            })
            stopped = true
          }
        }
        const observations: Extract<OrphanPurgeJournalPayload, { kind: 'outcome' }>['items'] =
          results.map((r) => ({ hash: r.hash, state: r.outcome }))
        // A failed final record is harmless evidence-wise (receipts are durable)
        // but leaves the operation for reconciliation rather than guessing.
        try {
          await journal.append({ kind: 'outcome', items: observations })
        } catch {
          interrupted = true
        }
      } finally {
        await journal.close()
      }
      if (interrupted) throw new OrphanPurgeInterrupted()
      return results
    })
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.controller.abort(new Error('Orphan removal session closed.'))
    this.closing = (async () => {
      try {
        await this.pending?.catch(() => {})
      } finally {
        this.lock.close()
      }
    })()
    return this.closing
  }
}
