/**
 * Internal archive transaction for reviewed orphan staging/recovery. This is
 * not a producer or authority grant: the caller must own exact asset scopes,
 * prove orphan/reference/protection eligibility and bind its reviewed policy.
 * Every media effect is the existing native no-clobber move, under an exclusive
 * archive lock inherited as fd3. Close waits for actual I/O/helper closure.
 */
import { createHash, randomBytes } from 'node:crypto'
import { constants, lstatSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { RecordingArchiveLock } from './recording-archive-lock.ts'
import {
  ensureItemDirectory,
  ensurePurgeStructure,
  purgePaths,
  readPurgeStructure,
  runPurgeHelper,
  PurgeHelperError,
  PurgeLayoutError,
  type AssetIdentity,
  type PurgePaths,
} from './recording-purge-fs.ts'
import { observeReturnItem, publishedIdentity } from './recording-purge-return-fs.ts'
import {
  OrphanJournal,
  ORPHAN_JOURNAL_LIMITS,
  orphanItemSchema,
  readOrphanJournal,
  type OrphanJournalItem,
  type OrphanJournalPayload,
} from './recording-orphan-journal.ts'

const id = () => randomBytes(16).toString('hex')
const hex32 = z.string().regex(/^[a-f0-9]{32}$/)
const hex64 = z.string().regex(/^[a-f0-9]{64}$/)
const planSchema = z
  .object({
    archive: hex32,
    operation: hex32,
    action: z.enum(['stage', 'recover']),
    from: hex32.nullable(),
    items: z.array(orphanItemSchema).min(1).max(ORPHAN_JOURNAL_LIMITS.assets),
  })
  .strict()
export type OrphanMovePlan = z.infer<typeof planSchema>
type ClaimReference = { id: string; owner: string }
export type OrphanMoveResult = {
  hash: string
  state: 'staged' | 'returned' | 'matching' | 'not-moved' | 'conflict' | 'unknown'
  attempted: boolean
  /** Matching published bytes do not remove the original private copy. */
  privateRetained: boolean | null
}
const refused = () =>
  new PurgeLayoutError(
    'The orphan media changed or its review is unavailable; all unconfirmed bytes were preserved.',
  )
/** Fixed-size reads: a concurrently growing file cannot grow a readFile allocation. */
async function verifyContent(path: string, hash: string, expected: AssetIdentity | null) {
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' as const }
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return { state: 'foreign' as const }
    throw error
  }
  try {
    const before = await file.stat({ bigint: true })
    const identity: AssetIdentity = {
      device: String(before.dev),
      inode: String(before.ino),
      size: String(before.size),
      mtime: String(before.mtimeNs),
      links: 1,
    }
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size < 1n ||
      before.size > 24n * 1048576n ||
      (expected && JSON.stringify(expected) !== JSON.stringify(identity))
    )
      throw refused()
    const digest = createHash('sha256'),
      slab = Buffer.alloc(96 * 1024)
    let used = 0,
      tail = Buffer.alloc(0)
    for (;;) {
      const { bytesRead } = await file.read(slab, 0, slab.length, used)
      if (!bytesRead) break
      used += bytesRead
      if (BigInt(used) > before.size) throw refused()
      const data = tail.length
        ? Buffer.concat([tail, slab.subarray(0, bytesRead)])
        : slab.subarray(0, bytesRead)
      const whole = data.length - (data.length % 3)
      digest.update(data.subarray(0, whole).toString('base64'))
      tail = Buffer.from(data.subarray(whole))
    }
    digest.update(tail.toString('base64'))
    const after = await file.stat({ bigint: true }),
      named = await lstat(path, { bigint: true })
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
    if (
      BigInt(used) !== before.size ||
      !same(after) ||
      !same(named) ||
      digest.digest('hex') !== hash
    )
      throw refused()
    return { state: 'ok' as const, identity }
  } catch (error) {
    if (error instanceof PurgeLayoutError) return { state: 'foreign' as const }
    throw error
  } finally {
    await file.close()
  }
}
const verifyPublished = (paths: PurgePaths, hash: string, expected: AssetIdentity | null) =>
  verifyContent(join(paths.assets, hash + '.bin'), hash, expected)
const verifySlot = (paths: PurgePaths, item: OrphanJournalItem) =>
  verifyContent(join(paths.items, item.owner, item.item, 'main'), item.hash, item.identity)
function selection(input: readonly string[]) {
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > ORPHAN_JOURNAL_LIMITS.assets ||
    new Set(input).size !== input.length ||
    input.some((h) => !hex64.safeParse(h).success)
  )
    throw refused()
  return [...input]
}
function checkedPlan(value: OrphanMovePlan) {
  if (
    !value ||
    !Array.isArray(value.items) ||
    value.items.length < 1 ||
    value.items.length > ORPHAN_JOURNAL_LIMITS.assets
  )
    throw refused()
  const plan = planSchema.parse(value)
  selection(plan.items.map((r) => r.hash))
  if (
    new Set(plan.items.map((r) => `${r.owner}/${r.item}`)).size !== plan.items.length ||
    (plan.action === 'stage'
      ? plan.from !== null || plan.items.some((r) => r.owner !== plan.operation)
      : !plan.from || plan.from === plan.operation || plan.items.some((r) => r.owner !== plan.from))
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

export class OrphanArchive {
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
  /** Read existing ownership/layout only; creating this guard never moves media. */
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
    const session = new OrphanArchive(paths, archive, lock, options)
    try {
      await readPurgeStructure(paths, archive)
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
  prepareStage(hashes: readonly string[]): Promise<OrphanMovePlan> {
    const chosen = selection(hashes)
    return this.one(async () => {
      const operation = id(),
        items: OrphanJournalItem[] = []
      for (const hash of chosen) {
        this.check()
        const value = await verifyPublished(this.paths, hash, null)
        this.check()
        if (value.state !== 'ok') throw refused()
        items.push({ hash, owner: operation, item: id(), identity: value.identity })
      }
      return { archive: this.archive, operation, action: 'stage', from: null, items }
    })
  }
  prepareRecovery(operation: string, hashes?: readonly string[]): Promise<OrphanMovePlan> {
    hex32.parse(operation)
    const chosen = hashes === undefined ? null : selection(hashes)
    return this.one(async () => {
      const source = await readOrphanJournal(this.paths, this.archive, operation)
      this.check()
      if (source.begin.action !== 'stage') throw refused()
      const requested = chosen ?? source.begin.items.map((i) => i.hash)
      const items: OrphanJournalItem[] = []
      for (const hash of requested) {
        const item = source.begin.items.find((i) => i.hash === hash)
        if (!item || !source.intents.has(hash)) throw refused()
        await this.requirePrivate(item)
        this.check()
        items.push(item)
      }
      return { archive: this.archive, operation: id(), action: 'recover', from: operation, items }
    })
  }
  private async requirePrivate(item: OrphanJournalItem) {
    const observation = await observeReturnItem(this.paths, item)
    this.check()
    if (
      !['staged', 'occupied'].includes(observation) ||
      (await verifySlot(this.paths, item)).state !== 'ok'
    )
      throw refused()
    this.check()
  }
  /** Immutable plan/claim provenance is written before any permission to move. */
  execute(
    value: OrphanMovePlan,
    reference: ClaimReference,
  ): Promise<{ operation: string; items: OrphanMoveResult[] }> {
    const plan = checkedPlan(value),
      claim = { id: hex32.parse(reference.id), owner: hex32.parse(reference.owner) }
    if (plan.archive !== this.archive) return Promise.reject(refused())
    return this.one(async () => {
      // Revalidation is independent of the preview's descriptor lifetime.
      if (plan.action === 'recover') {
        const source = await readOrphanJournal(this.paths, this.archive, plan.from!)
        this.check()
        if (
          source.begin.action !== 'stage' ||
          plan.items.some(
            (item) =>
              !source.intents.has(item.hash) ||
              JSON.stringify(source.begin.items.find((i) => i.hash === item.hash)) !==
                JSON.stringify(item),
          )
        )
          throw refused()
      }
      for (const item of plan.items) {
        this.check()
        if (plan.action === 'stage') {
          if ((await verifyPublished(this.paths, item.hash, item.identity)).state !== 'ok')
            throw refused()
        } else await this.requirePrivate(item)
        this.check()
      }
      await ensurePurgeStructure(this.paths, this.archive)
      this.check()
      const journal = await OrphanJournal.create(this.paths, this.archive, plan.operation, {
        kind: 'begin',
        action: plan.action,
        from: plan.from,
        claim,
        items: plan.items,
      })
      const results: OrphanMoveResult[] = []
      let stopped = false
      try {
        for (const item of plan.items) {
          if (stopped || this.signal.aborted) {
            results.push({
              hash: item.hash,
              state: 'not-moved',
              attempted: false,
              privateRetained: plan.action === 'recover',
            })
            continue
          }
          let attempted = false
          try {
            this.check()
            if (plan.action === 'stage') {
              await ensureItemDirectory(this.paths, item.owner, item.item)
              this.check()
            }
            await journal.append({ kind: 'intent', hash: item.hash })
            this.check()
            if (plan.action === 'recover') {
              const published = await publishedIdentity(this.paths, item.hash)
              this.check()
              if (published) {
                const matching =
                  published !== 'foreign' &&
                  (await verifyPublished(this.paths, item.hash, published)).state === 'ok'
                await this.requirePrivate(item)
                if (!matching) {
                  results.push({
                    hash: item.hash,
                    state: 'conflict',
                    attempted: false,
                    privateRetained: true,
                  })
                  stopped = true
                  continue
                }
                await journal.append({ kind: 'receipt', hash: item.hash, result: 'matching' })
                results.push({
                  hash: item.hash,
                  state: 'matching',
                  attempted: false,
                  privateRetained: true,
                })
                continue
              }
            }
            const root = await lstat(this.paths.root, { bigint: true })
            this.check()
            const published = `assets/${item.hash}.bin`,
              slot = `lifecycle/items/${item.owner}/${item.item}/main`
            const from = plan.action === 'stage' ? published : slot,
              to = plan.action === 'stage' ? slot : published
            let result: Awaited<ReturnType<typeof runPurgeHelper>>
            try {
              result = await runPurgeHelper(
                'move',
                [
                  this.paths.root,
                  this.paths.root,
                  from,
                  to,
                  String(root.dev),
                  String(root.ino),
                  String(root.dev),
                  String(root.ino),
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
              attempted = result.attempted
            } catch (error) {
              attempted = !(error instanceof PurgeHelperError) || error.effect === 'unconfirmed'
              throw error
            }
            // Record observed facts even if authority was lost after "go".
            if (result.outcome !== 'moved') {
              results.push({
                hash: item.hash,
                state: result.outcome === 'refused' ? 'not-moved' : 'unknown',
                attempted: result.attempted,
                privateRetained: result.outcome === 'refused' ? plan.action === 'recover' : null,
              })
              stopped = true
              continue
            }
            const observation = await observeReturnItem(this.paths, item)
            const verified =
              plan.action === 'stage'
                ? await verifySlot(this.paths, item)
                : await verifyPublished(this.paths, item.hash, item.identity)
            const expected = plan.action === 'stage' ? 'staged' : 'returned'
            if (observation !== expected || verified.state !== 'ok') {
              results.push({
                hash: item.hash,
                state: 'unknown',
                attempted: true,
                privateRetained: null,
              })
              stopped = true
              continue
            }
            await journal.append({ kind: 'receipt', hash: item.hash, result: expected })
            results.push({
              hash: item.hash,
              state: expected,
              attempted: true,
              privateRetained: plan.action === 'stage',
            })
          } catch (error) {
            results.push({
              hash: item.hash,
              state: attempted ? 'unknown' : 'not-moved',
              attempted,
              privateRetained: attempted ? null : plan.action === 'recover',
            })
            stopped = true
          }
        }
        const observations: Extract<OrphanJournalPayload, { kind: 'outcome' }>['items'] = []
        for (const item of plan.items) {
          const seen = await observeReturnItem(this.paths, item)
          const result = results.find((r) => r.hash === item.hash)
          if (result)
            result.privateRetained =
              seen === 'staged' || seen === 'occupied' ? true : seen === 'returned' ? false : null
          observations.push({
            hash: item.hash,
            state:
              seen === 'returned'
                ? 'published'
                : seen === 'occupied'
                  ? results.find((r) => r.hash === item.hash)?.state === 'matching'
                    ? 'matching'
                    : 'conflict'
                  : seen === 'staged'
                    ? 'staged'
                    : 'unknown',
          })
        }
        // A failed append never permits a later helper. The caller reports
        // unknown and reconciles the existing journal; it never replays moves.
        await journal.append({ kind: 'outcome', items: observations })
        return { operation: plan.operation, items: results }
      } finally {
        await journal.close()
      }
    })
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.controller.abort(new Error('Orphan archive session closed.'))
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
