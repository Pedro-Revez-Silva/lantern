/**
 * Cross-connection fences for media owners. Claims prevent conflicting work;
 * they never authorize reading, moving or deleting a source. Expiry fences the
 * owner out of committing, but does NOT prove that its I/O has finished.
 */
import { Store, fail, id } from './store.ts'
import type { DatabaseSync } from 'node:sqlite'

export type MediaClaimKind =
  'scan' | 'playback' | 'cache' | 'import' | 'conversion' | 'capture' | 'trim' | 'lifecycle'
export type MediaClaimResource = {
  kind: 'file' | 'library' | 'recording' | 'asset'
  id: string
  libraryId?: string
  device?: string
  inode?: string
}
export const RECORDING_ARCHIVE_SCOPE_ID = 'archive:recordings'
const kinds: MediaClaimKind[] = [
  'scan',
  'playback',
  'cache',
  'import',
  'conversion',
  'capture',
  'trim',
  'lifecycle',
]
const scopes = ['file', 'library', 'recording', 'asset']
const ready = new WeakSet<Store>()
const exists = (store: Store) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_claims'")

export const MEDIA_CLAIMS_RESTORE_SQL = 'DELETE FROM media_claims'
/** Restored claims belong to the old workers, not the restored instance. */
export function clearRestoredMediaClaims(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_claims'").get())
    db.exec(MEDIA_CLAIMS_RESTORE_SQL)
}

/** Initialize outside another transaction; a rolled-back setup is never memoized. */
export function ensureMediaClaimSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Media operation protection must be initialized before this transaction.')
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS media_claims (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('scan','playback','cache','import','conversion','capture','trim','lifecycle')),
      lease_until INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media_claim_resources (
      claim_id TEXT NOT NULL REFERENCES media_claims(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('file','library','recording','asset')),
      target_id TEXT NOT NULL, library_id TEXT, device TEXT, inode TEXT,
      CHECK((device IS NULL)=(inode IS NULL)), PRIMARY KEY(claim_id,ordinal)
    );
    CREATE INDEX IF NOT EXISTS media_claim_resources_target ON media_claim_resources(scope,target_id);
    CREATE INDEX IF NOT EXISTS media_claim_resources_library ON media_claim_resources(library_id);
    CREATE INDEX IF NOT EXISTS media_claim_resources_physical ON media_claim_resources(device,inode);
  `)
  ready.add(store)
}

const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,200}$/.test(value)

/**
 * Node's bigint stat can expose the top bit of a filesystem inode as a sign
 * (for example mergerfs hashed inodes). Canonicalize at this registry's input
 * boundary, for BOTH lookup and insertion, so signed/unsigned observations
 * cannot split the same physical fence. Keep full precision; no Number cast.
 * Catalogue/probe observations remain intact and require no data migration.
 */
function physicalNumber(value: unknown): string | null {
  if (typeof value !== 'string' || !/^-?\d{1,20}$/.test(value)) return null
  const n = BigInt(value)
  if (n < -(1n << 63n) || n > (1n << 64n) - 1n) return null
  return BigInt.asUintN(64, n).toString()
}

/** For a read-only consumer querying this registry's physical index directly. */
export function mediaClaimPhysicalKey(device: unknown, inode: unknown) {
  const key = { device: physicalNumber(device), inode: physicalNumber(inode) }
  if (key.device === null || key.inode === null)
    fail(500, 'Invalid media operation protection scope.')
  return { device: key.device!, inode: key.inode! }
}

function resources(input: MediaClaimResource[]) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 64)
    fail(500, 'Invalid media operation protection scope.')
  const seen = new Set<string>()
  return input.map((r) => {
    const device = r?.device === undefined ? undefined : physicalNumber(r.device)
    const inode = r?.inode === undefined ? undefined : physicalNumber(r.inode)
    if (
      !r ||
      !scopes.includes(r.kind) ||
      !validId(r.id) ||
      (r.libraryId !== undefined && !validId(r.libraryId)) ||
      (r.device === undefined) !== (r.inode === undefined) ||
      device === null ||
      inode === null
    )
      fail(500, 'Invalid media operation protection scope.')
    const value = {
      kind: r.kind,
      id: r.id,
      libraryId: r.kind === 'library' ? r.id : r.libraryId,
      device: device ?? undefined,
      inode: inode ?? undefined,
    }
    const key = JSON.stringify(value)
    if (seen.has(key)) fail(500, 'Duplicate media operation protection scope.')
    seen.add(key)
    return value
  })
}

/**
 * Read-only conflict lookup. Library scopes cover their member resources;
 * device/inode covers physical aliases across ids and libraries. Expired rows
 * still conflict until released or reconciled after proving the owner quiescent.
 * Historical recording/asset owners without a parent tag also fence the
 * reserved archive parent; reads never rewrite or erase that old evidence.
 */
export function mediaClaimConflict(
  store: Store,
  kind: MediaClaimKind,
  input: MediaClaimResource[],
): boolean {
  const targets = resources(input)
  if (!kinds.includes(kind)) fail(500, 'Invalid media operation protection kind.')
  if (!exists(store)) return false
  return targets.some(
    (r) =>
      !!store.one(
        `SELECT 1 FROM media_claims c JOIN media_claim_resources r ON r.claim_id=c.id
     WHERE (?='lifecycle' OR c.kind='lifecycle') AND (
       (r.scope=? AND r.target_id=?)
       OR (? IS NOT NULL AND r.device=? AND r.inode=?)
       OR (? IS NOT NULL AND r.scope='library' AND r.target_id=?)
       OR (?='library' AND (r.library_id=? OR (
         ?=? AND r.library_id IS NULL AND r.scope IN ('recording','asset')
       )))
     ) LIMIT 1`,
        kind,
        r.kind,
        r.id,
        r.device ?? null,
        r.device ?? null,
        r.inode ?? null,
        r.libraryId ?? null,
        r.libraryId ?? null,
        r.kind,
        r.id,
        r.id,
        RECORDING_ARCHIVE_SCOPE_ID,
      ),
  )
}

export type MediaClaim = {
  signal: AbortSignal
  /** Recheck inside the owner's commit transaction, after every asynchronous wait. */
  check: () => void
  renew: () => void
  /** Stop renewal and fence this owner out, retaining its protective database row. */
  abandon: () => void
  /** Call only after owned I/O settles. A failed release leaves a protective row. */
  release: () => boolean
}

export type MediaClaimReference = { id: string; owner: string }
export type MediaClaimAcquisition = {
  /** Synchronous fresh actor/evidence checks under the acquired write lock. No filesystem I/O. */
  beforeAcquire?: () => void
  /** Persist the operation/claim association atomically. Never send this reference to a client. */
  acquired?: (reference: MediaClaimReference) => void
}

export function acquireMediaClaim(
  store: Store,
  kind: MediaClaimKind,
  input: MediaClaimResource[],
  leaseMs = 30000,
  hooks: MediaClaimAcquisition = {},
): MediaClaim {
  const targets = resources(input)
  if (!kinds.includes(kind) || !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 120000)
    fail(500, 'Invalid media operation protection lease.')
  if (store.closed) fail(499, 'The server is stopping.')
  if (store.db.isTransaction)
    fail(503, 'Media operation protection must be acquired before this transaction.')
  ensureMediaClaimSchema(store)
  const claim = id(),
    owner = id()
  const hook = (run: (() => unknown) | undefined) => {
    const value = run?.()
    if (value !== undefined) {
      if (value instanceof Promise) void value.catch(() => {})
      fail(500, 'Media operation protection requires synchronous acquisition hooks.')
    }
  }
  store.transaction(() => {
    hook(hooks.beforeAcquire)
    if (mediaClaimConflict(store, kind, targets))
      fail(
        409,
        'This media has a conflicting operation or unresolved protection. Try again after it finishes.',
      )
    const now = Date.now()
    store.run('INSERT INTO media_claims VALUES (?,?,?,?,?)', claim, owner, kind, now + leaseMs, now)
    for (let i = 0; i < targets.length; i++) {
      const r = targets[i]
      store.run(
        'INSERT INTO media_claim_resources VALUES (?,?,?,?,?,?,?)',
        claim,
        i,
        r.kind,
        r.id,
        r.libraryId ?? null,
        r.device ?? null,
        r.inode ?? null,
      )
    }
    hook(hooks.acquired ? () => hooks.acquired!({ id: claim, owner }) : undefined)
  })
  const controller = new AbortController()
  let released = false
  const check = () => {
    if (store.closed) fail(499, 'The server is stopping.')
    if (
      released ||
      controller.signal.aborted ||
      !store.one(
        'SELECT 1 FROM media_claims WHERE id=? AND owner=? AND lease_until>?',
        claim,
        owner,
        Date.now(),
      )
    )
      fail(409, 'Media operation protection was lost. Nothing further may be committed.')
  }
  const renew = () => {
    check()
    const update = () => {
      // BEGIN IMMEDIATE may have waited for another process. Only a fresh
      // deadline under that lock can establish that this owner is still live.
      check()
      const now = Date.now()
      if (
        !store.run(
          'UPDATE media_claims SET lease_until=? WHERE id=? AND owner=? AND lease_until>?',
          now + leaseMs,
          claim,
          owner,
          now,
        ).changes
      )
        fail(409, 'Media operation protection was lost. Nothing further may be committed.')
    }
    if (store.db.isTransaction) update()
    else store.transaction(update)
  }
  const timer = setInterval(
    () => {
      try {
        renew()
      } catch (error) {
        controller.abort(error)
        clearInterval(timer)
      }
    },
    Math.floor(leaseMs / 3),
  )
  timer.unref()
  const stop = () => {
    controller.abort()
    clearInterval(timer)
  }
  store.disposers.add(stop)
  return {
    signal: AbortSignal.any([store.lifecycle.signal, controller.signal]),
    check,
    renew,
    abandon() {
      stop()
      store.disposers.delete(stop)
    },
    release() {
      if (released) return true
      stop()
      store.disposers.delete(stop)
      // Closing the DB is not proof that a child process or pending read ended.
      if (store.closed) return false
      try {
        store.run('DELETE FROM media_claims WHERE id=? AND owner=?', claim, owner)
        released = true
        return true
      } catch {
        // A busy/failed database must never turn an unresolved claim into absence.
        return false
      }
    },
  }
}

export async function withMediaClaim<T>(
  store: Store,
  kind: MediaClaimKind,
  targets: MediaClaimResource[],
  action: (claim: MediaClaim) => Promise<T>,
) {
  const claim = acquireMediaClaim(store, kind, targets)
  try {
    return await action(claim)
  } finally {
    claim.release()
  }
}
