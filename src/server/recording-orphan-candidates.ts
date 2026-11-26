/**
 * Bounded, read-only browsing of published recording-archive asset names for
 * the reviewed staging workflow (docs/recording-orphan-candidates.md). A
 * listed name is only something to review: its CONTENT IS NOT READ and the
 * staging review independently re-verifies content and every protection.
 *
 * Unrestricted native server administrators only, checked before the query is
 * parsed, after every wait and before returning. A browse is an expiring,
 * in-memory directory cursor bound to the exact profile, account, Store,
 * configured root, archive identity, ownership marker and assets directory:
 *
 * - each page holds the archive's SHARED lock only while it reads (positively
 *   excluding reviewed byte effects for that observation), re-binds every
 *   identity, examines at most `pageNames` names and lists at most
 *   `pageItems`; no flock, claim or transaction outlives a request;
 * - it never sorts, recurses, follows a link, hashes bytes or rescans a
 *   prefix; invalid names consume the examination budget;
 * - every listed classification is rechecked with one fresh synchronous
 *   SQLite read snapshot after all I/O, together with the actor;
 * - the immediately preceding continuation replays its cached page instead of
 *   advancing; anything older, foreign, expired, restarted or changed is
 *   refused explicitly and never reinterpreted;
 * - handles close at EOF, error, expiry, eviction, archive change and Store
 *   closure; at most `perProfile` browses per profile and `perStore` per Store.
 *
 * Nothing here creates a schema or index, enables a policy, retires an owner,
 * writes history/progress or touches archive bytes.
 */
import { randomBytes } from 'node:crypto'
import { constants, fstatSync, lstatSync, type BigIntStats, type Dir } from 'node:fs'
import { open, opendir, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  RECORDING_ORPHAN_CANDIDATE_LIMITS as LIMITS,
  RECORDING_ORPHAN_CURSOR,
  type RecordingOrphanCandidate,
  type RecordingOrphanCandidateCounts,
  type RecordingOrphanCandidatePage,
} from '../lib/recording-orphan-candidates.ts'
import type { RecordingOrphanAssetReason } from '../lib/recording-orphans.ts'
import { Store, HttpError, fail } from './store.ts'
import { recordingLifecycleAdministrator, type Fresh } from './recording-lifecycle.ts'
import { RecordingArchiveLock, RecordingArchiveLockError } from './recording-archive-lock.ts'
import { recordingOrphanCandidateFence } from './recording-orphan-workflow.ts'

const HEX32 = /^[a-f0-9]{32}$/
const NAME = /^([a-f0-9]{64})\.bin$/
const MAX_BYTES = BigInt(LIMITS.assetBytes)
const GONE = 'This archive browse is no longer available. Start again from the first page.'
const CHANGED = 'The recording archive changed during browsing. Start again from the first page.'

type Identity = { dev: bigint; ino: bigint }
type Cursor = {
  profile: string
  account: string
  root: string
  archive: string
  rootId: Identity
  markerId: Identity
  assetsId: Identity | null
  handle: FileHandle | null
  dir: Dir | null
  /** Pages served so far. */
  page: number
  /** The only continuation that advances. */
  next: string | null
  /** The last served page and the continuation it answered (null: page 1). */
  last: { token: string | null; page: RecordingOrphanCandidatePage } | null
  createdAt: number
  touchedAt: number
  timer: ReturnType<typeof setTimeout> | null
  work: Promise<unknown> | null
  closed: boolean
}
type Registry = { cursors: Set<Cursor>; closing: Set<Promise<void>> }
type Hooks = {
  /** Async race injection after the lock is taken and after each directory read. */
  point?: (name: 'locked' | 'read' | 'examined') => void | Promise<void>
}

const registries = new WeakMap<Store, Registry>()
const hooks = new WeakMap<Store, Hooks>()
/** Test hook only; production never sets it. */
export const setRecordingOrphanCandidateTestHooks = (store: Store, value: Hooks) =>
  hooks.set(store, value)
const point = async (store: Store, name: 'locked' | 'read' | 'examined') => {
  await hooks.get(store)?.point?.(name)
}

function registry(store: Store): Registry {
  let reg = registries.get(store)
  if (!reg) {
    const created: Registry = { cursors: new Set(), closing: new Set() }
    registries.set(store, created)
    store.disposers.add(() => {
      for (const c of [...created.cursors]) release(created, c)
    })
    reg = created
  }
  return reg
}

/** Resolves after every handle this Store's browses opened has closed (tests, shutdown). */
export async function recordingOrphanCandidatesSettled(store: Store) {
  const reg = registries.get(store)
  while (reg?.closing.size) await Promise.allSettled([...reg.closing])
}
/** Test/diagnostic view: browses and how many still hold directory handles. */
export function recordingOrphanCandidateHandles(store: Store) {
  const reg = registries.get(store)
  const cursors = reg ? [...reg.cursors] : []
  return {
    browses: cursors.length,
    open: cursors.filter((c) => c.handle || c.dir).length,
    closing: reg?.closing.size ?? 0,
  }
}

// ------------------------------------------------------------- lifetimes

const expiresAt = (c: Cursor) =>
  Math.min(c.touchedAt + LIMITS.idleMs, c.createdAt + LIMITS.lifetimeMs)
const expired = (c: Cursor, at: number) => at >= expiresAt(c)

async function closeNow(reg: Registry, c: Cursor) {
  const dir = c.dir,
    handle = c.handle
  c.dir = c.handle = null
  if (!dir && !handle) return
  const closing = (async () => {
    try {
      await dir?.close()
    } catch {
      // Already closed or failed; the handle below still closes.
    } finally {
      await handle?.close().catch(() => {})
    }
  })()
  reg.closing.add(closing)
  try {
    await closing
  } finally {
    reg.closing.delete(closing)
  }
}
/** Close handles (after any in-flight read: Dir forbids concurrent operations). */
function shut(reg: Registry, c: Cursor) {
  c.closed = true
  c.next = null
  if (c.timer) clearTimeout(c.timer)
  c.timer = null
  const go = () => closeNow(reg, c)
  if (c.work) void c.work.then(go, go)
  else void go()
}
/** Forget a browse entirely. */
function release(reg: Registry, c: Cursor) {
  reg.cursors.delete(c)
  shut(reg, c)
}
function touch(reg: Registry, c: Cursor, at: number) {
  c.touchedAt = at
  if (c.timer) clearTimeout(c.timer)
  // Real-time expiry closes a browse whose tab disappeared; use also checks the clock.
  c.timer = setTimeout(() => release(reg, c), Math.max(1, expiresAt(c) - at))
  c.timer.unref?.()
}
function prune(reg: Registry, at: number) {
  for (const c of [...reg.cursors]) if (c.closed || expired(c, at)) release(reg, c)
}

// ------------------------------------------------------- archive binding

const identity = (s: BigIntStats): Identity => ({ dev: s.dev, ino: s.ino })
const same = (s: BigIntStats, i: Identity | null) => !!i && s.dev === i.dev && s.ino === i.ino

function configured(store: Store) {
  const root = store.options.recordingsRoot
  if (!root) fail(409, 'No recording archive is configured.')
  const archive = store.one("SELECT value FROM settings WHERE key='recording_storage_id'")?.value
  if (typeof archive !== 'string' || !HEX32.test(archive))
    fail(503, 'Recording archive identity is unavailable.')
  return { root: resolve(root!), archive: archive as string }
}
function sharedLock(root: string, archive: string) {
  try {
    return new RecordingArchiveLock(root, archive, 'backup')
  } catch (error) {
    if (error instanceof RecordingArchiveLockError)
      fail(
        error.code === 'busy' ? 409 : 503,
        error.code === 'busy'
          ? 'The recording archive is being maintained. Try again after it finishes.'
          : error.message,
      )
    throw error
  }
}
/** Every identity the browse was opened against, under a held lock. Synchronous. */
function bound(store: Store, c: Cursor, lock: RecordingArchiveLock, allowFinished = false) {
  const now = configured(store)
  if (now.root !== c.root || now.archive !== c.archive) return false
  try {
    lock.check()
    const root = lstatSync(c.root, { bigint: true }),
      marker = lstatSync(join(c.root, '.owner'), { bigint: true }),
      named = lstatSync(join(c.root, 'assets'), { bigint: true })
    const held = c.handle ? fstatSync(c.handle.fd, { bigint: true }) : null
    const finished = c.next === null && c.last?.page.next === null
    return (
      root.isDirectory() &&
      !root.isSymbolicLink() &&
      same(root, c.rootId) &&
      marker.isFile() &&
      same(marker, c.markerId) &&
      named.isDirectory() &&
      !named.isSymbolicLink() &&
      same(named, c.assetsId) &&
      (held ? held.isDirectory() && same(held, c.assetsId) : allowFinished && finished)
    )
  } catch {
    return false
  }
}

// --------------------------------------------------------- classification

type Tally = Exclude<keyof RecordingOrphanCandidateCounts, 'examined' | 'ignored'>
/** The staging review's own reason → state mapping (recording-orphan-workflow.ts). */
const UNRESOLVED: RecordingOrphanAssetReason[] = [
  'missing',
  'foreign-entry',
  'changed',
  'oversized',
  'content-mismatch',
  'clock-unknown',
  'reference-unknown',
  'indexes-unavailable',
  'claim-unknown',
  'claim-budget',
]
const tallyOf = (reason: RecordingOrphanAssetReason): Tally =>
  reason === 'referenced' ? 'referenced' : UNRESOLVED.includes(reason) ? 'unresolved' : 'protected'

function statAt(c: Cursor, name: string) {
  return lstatSync(`/proc/self/fd/${c.handle!.fd}/${name}`, {
    bigint: true,
    throwIfNoEntry: false,
  })
}
/**
 * The staging fence looks pending orphan work up by hash. Its index is created
 * with the table; should it ever be missing, refuse instead of letting a page
 * scan the whole operation history once per name. Browsing never creates it.
 */
function pendingLookupIndexed(store: Store) {
  if (
    !store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='recording_orphan_operation_items'",
    )
  )
    return true
  const columns = store
    .all('PRAGMA index_info(recording_orphan_items_hash)')
    .map((r) => r.name as string)
  return columns.length === 1 && columns[0] === 'hash'
}
/** Synchronous metadata classification of one name (stat only, never bytes). */
function classify(
  store: Store,
  hash: string,
  stat: BigIntStats | undefined,
  at: number,
): RecordingOrphanAssetReason | null {
  if (!stat) return 'changed'
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size < 1n)
    return 'foreign-entry'
  if (stat.size > MAX_BYTES) return 'oversized'
  try {
    if (!pendingLookupIndexed(store)) return 'indexes-unavailable'
    return recordingOrphanCandidateFence(store, hash, stat, at)
  } catch (error) {
    if (error instanceof HttpError) throw error
    // Incomplete evidence never establishes absence of a reference or owner.
    return 'reference-unknown'
  }
}
const sameFile = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.nlink === b.nlink &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs &&
  a.birthtimeNs === b.birthtimeNs

// ----------------------------------------------------------------- pages

const token = () => randomBytes(32).toString('base64url')

function parseQuery(query: URLSearchParams): string | null {
  const keys = [...query.keys()]
  if (!keys.length) return null
  const value = query.get('cursor')
  if (keys.length !== 1 || keys[0] !== 'cursor' || !value || !RECORDING_ORPHAN_CURSOR.test(value))
    fail(400, 'Archive browsing takes only a cursor from the previous page.')
  return value
}

/** One bounded page under the held shared lock. Caller owns the lock and `work`. */
async function readPage(
  store: Store,
  fresh: Fresh,
  reg: Registry,
  c: Cursor,
  lock: RecordingArchiveLock,
  answered: string | null,
): Promise<RecordingOrphanCandidatePage> {
  const live = () => {
    if (store.closed) fail(503, 'This server is shutting down.')
    if (c.closed || !c.dir || !c.handle) fail(410, GONE)
    recordingLifecycleAdministrator(store, fresh)
  }
  const counts: RecordingOrphanCandidateCounts = {
    examined: 0,
    ignored: 0,
    referenced: 0,
    protected: 0,
    unresolved: 0,
  }
  const seen: { hash: string; name: string; stat: BigIntStats }[] = []
  let end = false
  while (counts.examined < LIMITS.pageNames && seen.length < LIMITS.pageItems) {
    const entry = await c.dir!.read()
    await point(store, 'read')
    live()
    if (!entry) {
      end = true
      break
    }
    counts.examined++
    const match = NAME.exec(entry.name)
    if (!match) {
      counts.ignored++
      continue
    }
    const stat = statAt(c, entry.name)
    const reason = classify(store, match[1], stat, Date.now())
    if (reason) counts[tallyOf(reason)]++
    else seen.push({ hash: match[1], name: entry.name, stat: stat! })
  }
  await point(store, 'examined')
  live()
  if (!bound(store, c, lock)) {
    shut(reg, c)
    fail(410, CHANGED)
  }
  // One fresh synchronous read snapshot after all I/O: no await, no byte read,
  // and the actor is rechecked in it. A reference or owner that appeared while
  // a later name was examined protects an earlier one too.
  if (store.db.isTransaction) fail(503, 'Archive browsing must not run inside a transaction.')
  const items: RecordingOrphanCandidate[] = []
  const at = Date.now()
  store.db.exec('BEGIN')
  try {
    recordingLifecycleAdministrator(store, fresh)
    for (const s of seen) {
      const now = statAt(c, s.name)
      const reason = !now || !sameFile(now, s.stat) ? 'changed' : classify(store, s.hash, now, at)
      if (reason) counts[tallyOf(reason)]++
      else items.push({ hash: s.hash, bytes: Number(now!.size) })
    }
  } finally {
    store.db.exec('ROLLBACK')
  }
  if (!bound(store, c, lock)) {
    shut(reg, c)
    fail(410, CHANGED)
  }
  recordingLifecycleAdministrator(store, fresh)
  // Commit this page to the cursor only now; nothing above advanced its tokens.
  c.page++
  c.next = end ? null : token()
  touch(reg, c, at)
  const page: RecordingOrphanCandidatePage = {
    browseOnly: true,
    cursor: answered,
    page: c.page,
    replayed: false,
    next: c.next,
    checkedAt: at,
    expiresAt: expiresAt(c),
    items,
    counts,
  }
  c.last = { token: answered, page }
  // The end closes handles now; the record stays only to replay a lost last page.
  if (end) void closeNow(reg, c)
  return page
}

async function begin(
  store: Store,
  fresh: Fresh,
  reg: Registry,
): Promise<RecordingOrphanCandidatePage> {
  const actor = recordingLifecycleAdministrator(store, fresh)
  const at = Date.now()
  prune(reg, at)
  // Starting again explicitly closes this profile's oldest browses first.
  const own = [...reg.cursors]
    .filter((c) => c.profile === actor.id)
    .sort((a, b) => a.createdAt - b.createdAt)
  while (own.length >= LIMITS.perProfile) release(reg, own.shift()!)
  if (reg.cursors.size >= LIMITS.perStore) {
    // Finished browses hold no handle; drop the oldest of those, never a live one.
    const idle = [...reg.cursors]
      .filter((c) => !c.handle && !c.dir && !c.work)
      .sort((a, b) => a.touchedAt - b.touchedAt)[0]
    if (!idle)
      fail(429, 'Too many archive browses are open on this server. Try again in a few minutes.')
    release(reg, idle!)
  }
  const { root, archive } = configured(store)
  const lock = sharedLock(root, archive)
  let c: Cursor | null = null
  try {
    lock.check()
    const rootId = identity(lstatSync(root, { bigint: true })),
      markerId = identity(lstatSync(join(root, '.owner'), { bigint: true }))
    c = {
      profile: actor.id,
      account: actor.accountId,
      root,
      archive,
      rootId,
      markerId,
      assetsId: null,
      handle: null,
      dir: null,
      page: 0,
      next: null,
      last: null,
      createdAt: at,
      touchedAt: at,
      timer: null,
      work: null,
      closed: false,
    }
    // Registered before any handle exists, so Store closure always reaches it.
    reg.cursors.add(c)
    const cursor = c
    const run = (async () => {
      cursor.handle = await open(
        join(root, 'assets'),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      )
      if (cursor.closed) fail(410, GONE)
      cursor.assetsId = identity(await cursor.handle.stat({ bigint: true }))
      // The listing reads exactly the held directory inode, never a re-resolved path.
      cursor.dir = await opendir(`/proc/self/fd/${cursor.handle.fd}`, { bufferSize: 32 })
      await point(store, 'locked')
      if (store.closed) fail(503, 'This server is shutting down.')
      if (cursor.closed) fail(410, GONE)
      recordingLifecycleAdministrator(store, fresh)
      if (!bound(store, cursor, lock)) fail(410, CHANGED)
      return readPage(store, fresh, reg, cursor, lock, null)
    })()
    cursor.work = run
    try {
      return await run
    } finally {
      cursor.work = null
    }
  } catch (error) {
    if (c) release(reg, c)
    throw error
  } finally {
    lock.close()
  }
}

async function advance(
  store: Store,
  fresh: Fresh,
  reg: Registry,
  c: Cursor,
  answered: string,
): Promise<RecordingOrphanCandidatePage> {
  // Reserve the complete operation synchronously, before lock acquisition or
  // any other work can yield. A duplicate then waits and rechecks its token.
  const run = Promise.resolve().then(async () => {
    const lock = sharedLock(c.root, c.archive)
    try {
      await point(store, 'locked')
      if (store.closed) fail(503, 'This server is shutting down.')
      recordingLifecycleAdministrator(store, fresh)
      if (c.closed || c.next !== answered) fail(410, GONE)
      if (!bound(store, c, lock)) {
        release(reg, c)
        fail(410, CHANGED)
      }
      try {
        return await readPage(store, fresh, reg, c, lock, answered)
      } catch (error) {
        // Names were consumed without a delivered page: never let a later
        // continuation skip them silently. The browse must start again.
        release(reg, c)
        throw error
      }
    } finally {
      lock.close()
    }
  })
  c.work = run
  try {
    return await run
  } finally {
    if (c.work === run) c.work = null
  }
}

/** GET manage/recording-orphans/candidates[?cursor=…]. Read-only; see the module comment. */
export async function recordingOrphanCandidates(
  store: Store,
  fresh: Fresh,
  query: URLSearchParams,
): Promise<RecordingOrphanCandidatePage> {
  // Authority before any input is parsed (the router also checked before routing).
  recordingLifecycleAdministrator(store, fresh)
  const answered = parseQuery(query)
  const reg = registry(store)
  if (answered === null) return begin(store, fresh, reg)
  for (;;) {
    const actor = recordingLifecycleAdministrator(store, fresh)
    const at = Date.now()
    prune(reg, at)
    const c = [...reg.cursors].find(
      (x) => x.next === answered || (x.last !== null && x.last.token === answered),
    )
    // Another profile's continuation is indistinguishable from an unknown one.
    if (!c || c.profile !== actor.id || c.account !== actor.accountId) fail(410, GONE)
    if (c!.work) {
      // One page at a time per browse; then decide again (replay or advance).
      await c!.work.catch(() => {})
      continue
    }
    const now = configured(store)
    if (now.root !== c!.root || now.archive !== c!.archive) {
      release(reg, c!)
      fail(410, CHANGED)
    }
    if (c!.last && c!.last.token === answered) {
      // Cached classifications may replay, but the archive identities must
      // still match, including after a finished page closed its handles.
      const lock = sharedLock(c!.root, c!.archive)
      try {
        if (!bound(store, c!, lock, true)) {
          release(reg, c!)
          fail(410, CHANGED)
        }
        touch(reg, c!, at)
        const page = { ...c!.last.page, replayed: true, expiresAt: expiresAt(c!) }
        recordingLifecycleAdministrator(store, fresh)
        return page
      } finally {
        lock.close()
      }
    }
    return advance(store, fresh, reg, c!, answered)
  }
}
