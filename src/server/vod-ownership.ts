/**
 * Durable source-lifetime owners for VOD playback (docs/playback-ownership.md).
 *
 * A playback session owns one `playback` media claim on its native file, the
 * recorded parent library and the observed device/inode from before its first
 * probe until every admitted read, process and output has actually closed.
 * The claim is a lifecycle fence, never reading authority: every caller keeps
 * its existing access, source and binding checks.
 *
 * Two lifetimes exist. A *tracked* session (a current client confirmed the
 * offered ownership) is alive while its 60 s lease is renewed by heartbeats,
 * playing or paused; when it lapses the server stops its admitted reads and
 * releases after they drain. An *untracked* session (older client) keeps the
 * previous resource-activity TTL, but once it delivered media its viewer
 * lifetime is unknown: expiry, eviction or revocation then leaves a per-source
 * unknown-viewer fence. Only an explicit verified stop proves that it closed.
 * Bare raw streams are untracked too and always leave that fence.
 *
 * Expiry, a closed database or a lost claim never prove that I/O ended; an
 * uncertain row stays protective. Nothing here prunes abandoned claims.
 */
import { acquireMediaClaim, type MediaClaim, type MediaClaimResource } from './media-claims.ts'
import { fail, type Store } from './store.ts'

export const VOD_OWNERSHIP_PROTOCOL = 1 as const
export const VOD_TRACKED_LEASE_MS = 60000
export const VOD_HEARTBEAT_SECONDS = 15 as const
export const VOD_UNTRACKED_REFUSED =
  'Update Lantern on this device before playing this media during maintenance.'
const GONE = 'This playback session is no longer available. Reopen the player.'

export type VodOwner = {
  /** The source file first, then any session-listed sidecars (at most 64). */
  readonly scope: MediaClaimResource[]
  readonly key: string
  readonly claim: MediaClaim
  /** Aborts admitted work when the owner ends or loses its claim. */
  readonly signal: AbortSignal
  readonly controller: AbortController
  reads: number
  tracked: boolean
  /** Untracked media bytes were delivered: lifetime unknown unless explicitly stopped. */
  delivered: boolean
  closed: boolean
  explicit: boolean
  finished: boolean
  readonly settled: Promise<void>
  finish: () => void
  /** Set by the session registry; called once when ownership ends it from here. */
  ended?: () => void
  detach: () => void
}
/** One admitted unit of work. `done` only after its actual I/O has closed. */
export type VodRead = {
  signal: AbortSignal
  check: () => void
  /** Call immediately before handing any body bytes to a consumer. */
  delivered: () => void
  done: () => void
}
type Fence = { claim: MediaClaim; holders: Set<VodOwner>; permanent: boolean }
type RawRead = { controller: AbortController; settled: Promise<void>; finish: () => void }
type Registry = {
  owners: Set<VodOwner>
  raw: Set<RawRead>
  fences: Map<string, Fence>
  strict: boolean
}
const registries = new WeakMap<Store, Registry>()

function registry(store: Store) {
  let r = registries.get(store)
  if (!r) {
    r = { owners: new Set(), raw: new Set(), fences: new Map(), strict: false }
    registries.set(store, r)
  }
  return r
}
const scopeKey = (scope: MediaClaimResource[]) =>
  JSON.stringify(scope.map((r) => [r.kind, r.id, r.libraryId ?? null, r.device, r.inode]))

/** A per-source unknown-viewer fence; refused once strict ownership is required. */
function fence(store: Store, r: Registry, scope: MediaClaimResource[]) {
  if (r.strict) fail(409, VOD_UNTRACKED_REFUSED)
  const key = scopeKey(scope)
  let value = r.fences.get(key)
  if (!value) {
    // The caller's own claim on this exact scope is held, so no lifecycle
    // owner can coexist; a failure here refuses delivery instead.
    value = {
      claim: acquireMediaClaim(store, 'playback', scope),
      holders: new Set(),
      permanent: false,
    }
    r.fences.set(key, value)
  }
  return value
}

function settle(store: Store, r: Registry, owner: VodOwner) {
  if (!owner.closed || owner.reads || owner.finished) return
  owner.finished = true
  owner.detach()
  const f = r.fences.get(owner.key)
  if (f?.holders.delete(owner)) {
    // Only a verified stop proves an untracked viewer closed.
    if (!owner.explicit) f.permanent = true
    if (!f.permanent && !f.holders.size && f.claim.release()) r.fences.delete(owner.key)
  }
  // A failed release leaves its row protective (media-claims.ts).
  owner.claim.release()
  r.owners.delete(owner)
  owner.finish()
}

/** Ends an owner: aborts admitted work; releases only after it all closed. */
export function endVodOwner(store: Store, owner: VodOwner, explicit = false) {
  const r = registry(store)
  if (!owner.closed) {
    owner.closed = true
    owner.explicit = explicit
    owner.controller.abort()
    const ended = owner.ended
    owner.ended = undefined
    ended?.()
  }
  settle(store, r, owner)
}

/**
 * Acquires the durable owner for one source scope. Throws 409 on a conflicting
 * lifecycle claim. Acquire outside any write transaction, then recheck the
 * actor and source: the acquisition may have waited for another process.
 */
export function openVodOwner(store: Store, scope: MediaClaimResource[]): VodOwner {
  const r = registry(store)
  const claim = acquireMediaClaim(store, 'playback', scope)
  const controller = new AbortController()
  let finish!: () => void
  const settled = new Promise<void>((done) => {
    finish = done
  })
  const owner: VodOwner = {
    scope,
    key: scopeKey(scope),
    claim,
    controller,
    signal: AbortSignal.any([controller.signal, claim.signal]),
    reads: 0,
    tracked: false,
    delivered: false,
    closed: false,
    explicit: false,
    finished: false,
    settled,
    finish,
    detach() {},
  }
  const lost = () => endVodOwner(store, owner)
  claim.signal.addEventListener('abort', lost, { once: true })
  owner.detach = () => claim.signal.removeEventListener('abort', lost)
  r.owners.add(owner)
  return owner
}

/** Confirms the offered lifetime. Untracked media already delivered cannot be adopted. */
export function trackVodOwner(owner: VodOwner) {
  if (owner.closed) fail(404, GONE)
  if (owner.tracked) return
  if (owner.delivered)
    fail(409, 'This playback already opened media without ownership. Reopen playback.')
  owner.tracked = true
}

/**
 * Admits one unit of session work (cache wait/build, body, child process).
 * Strict ownership refuses untracked work. HEAD never marks delivery.
 */
export function admitVodRead(store: Store, owner: VodOwner, head = false): VodRead {
  const r = registry(store)
  if (owner.closed) fail(404, GONE)
  if (r.strict && !owner.tracked) fail(409, VOD_UNTRACKED_REFUSED)
  owner.claim.check()
  owner.reads++
  let done = false
  return {
    signal: owner.signal,
    check() {
      if (owner.closed) fail(404, GONE)
      owner.claim.check()
    },
    delivered() {
      if (head || owner.tracked) return
      if (owner.closed) fail(404, GONE)
      if (!owner.delivered) {
        fence(store, r, owner.scope).holders.add(owner)
        owner.delivered = true
      }
    },
    done() {
      if (done) return
      done = true
      owner.reads--
      settle(store, r, owner)
    },
  }
}

/**
 * A bare raw read with no server-owned session context. Its delivered bytes
 * leave a permanent per-source unknown-viewer fence; HEAD and a read that
 * delivered nothing leave none of their own.
 */
export function rawVodRead(store: Store, scope: MediaClaimResource, head = false): VodRead {
  const r = registry(store)
  if (r.strict) fail(409, VOD_UNTRACKED_REFUSED)
  const controller = new AbortController()
  let finish!: () => void
  const entry: RawRead = {
    controller,
    settled: new Promise<void>((done) => {
      finish = done
    }),
    finish: () => finish(),
  }
  r.raw.add(entry)
  let done = false,
    fenced = false
  return {
    signal: controller.signal,
    check() {
      if (controller.signal.aborted) fail(409, VOD_UNTRACKED_REFUSED)
    },
    delivered() {
      if (head || fenced) return
      fence(store, r, [scope]).permanent = true
      fenced = true
    },
    done() {
      if (done) return
      done = true
      r.raw.delete(entry)
      entry.finish()
    },
  }
}

/**
 * INTERNAL reviewed-cutover primitive, never an HTTP or environment switch and
 * never cleanup permission. Refuses further untracked media first, then stops
 * known local untracked work and waits for it to close, and only then releases
 * this process's unknown-viewer fences. Crashed or foreign owner rows are never
 * touched; a read whose close failed keeps the cutover waiting.
 */
export async function requireVodSourceOwnership(store: Store) {
  const r = registry(store)
  r.strict = true
  const owners = [...r.owners].filter((o) => !o.tracked && (o.delivered || o.reads))
  const raw = [...r.raw]
  for (const owner of owners) endVodOwner(store, owner)
  for (const entry of raw) entry.controller.abort()
  await Promise.all([...owners.map((o) => o.settled), ...raw.map((e) => e.settled)])
  for (const [key, f] of r.fences) if (f.claim.release()) r.fences.delete(key)
}

/** Diagnostic counts for focused tests; carries no tokens or physical keys. */
export function vodOwnershipState(store: Store) {
  const r = registries.get(store)
  if (!r) return { owners: 0, tracked: 0, reads: 0, raw: 0, fences: 0, strict: false }
  return {
    owners: r.owners.size,
    tracked: [...r.owners].filter((o) => o.tracked).length,
    reads: [...r.owners].reduce((n, o) => n + o.reads, 0),
    raw: r.raw.size,
    fences: r.fences.size,
    strict: r.strict,
  }
}
