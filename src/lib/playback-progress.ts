/**
 * Ordered playback-progress saves, shared by the web players and the Samsung
 * TV app. Framework-independent and Chrome 85-safe: no AbortSignal.any or
 * AbortSignal.timeout, Promise.withResolvers or structuredClone.
 *
 * The server stores whichever accepted progress write arrives last. This
 * client-side core therefore keeps ONE request in flight per queue (one queue
 * per application and profile) and sends writes in the order they were
 * captured:
 *
 * - Every write is captured when it is enqueued: the exact original profile,
 *   API path and JSON body (including any source, range or parts grant and
 *   the verified position). Nothing is rebuilt or re-read later.
 * - A newer partial of the same owner (one playback attempt) replaces an
 *   older UNSENT partial of that owner. Nothing else is coalesced.
 * - A final write (completion or disposal) fences its owner: unsent partials
 *   of that owner are superseded, and later writes of that owner are refused.
 * - An owner whose ownership was lost is abandoned: unsent writes are dropped
 *   and nothing of it is sent afterwards. Loss never creates a write.
 * - Each send has an independent watchdog. A sender that ignores its abort
 *   signal cannot block the queue: after the deadline the write's outcome is
 *   `unknown` and the queue moves on. That write may still reach the server
 *   later; cross-client order and already-issued writes after a timeout are a
 *   server-contract limit this client cannot fence.
 * - `drain` waits for an owner's captured writes with a real caller deadline
 *   and never waits beyond it.
 */
export type ProgressKind = 'partial' | 'final'
export type ProgressWrite = Readonly<{
  /** One playback attempt; coalescing, fencing and draining are per owner. */
  owner: string
  /** Exact original profile; never borrowed from a newer attempt or page. */
  profile: string
  /** Exact API path (relative to `/api/`). */
  path: string
  /** Exact JSON body as captured; sent byte for byte. */
  body: string
  kind: ProgressKind
  /** The caller's own epoch when the write was captured (for example an auth generation). */
  epoch?: number
}>
export type ProgressResult =
  | { state: 'saved'; write: ProgressWrite; value: unknown }
  | { state: 'failed'; write: ProgressWrite; error: unknown }
  /** The watchdog fired: the write may or may not have been applied. */
  | { state: 'unknown'; write: ProgressWrite }
  /** A newer body of the same owner replaced it before it was sent. */
  | { state: 'superseded'; write: ProgressWrite }
  /** Its owner was abandoned (ownership loss) or the queue was disposed before sending. */
  | { state: 'dropped'; write: ProgressWrite }
  /** Its owner was already fenced by a final write or abandoned. */
  | { state: 'refused'; write: ProgressWrite }
export type ProgressSend = (write: ProgressWrite, signal: AbortSignal) => Promise<unknown>
/** Per-send watchdog. */
export const PROGRESS_SEND_MS = 10000
/** Caller deadline for draining one attempt's captured final saves before its close. */
export const PROGRESS_DRAIN_MS = 10000

type Item = { write: ProgressWrite; resolve: (result: ProgressResult) => void; done: boolean }
type Waiter = { owner: string; resolve: (state: 'drained' | 'timeout') => void }

export class ProgressQueue {
  private readonly send: ProgressSend
  private readonly sendMs: number
  private queue: Item[] = []
  private active: Item | null = null
  private fenced = new Set<string>()
  private abandoned = new Set<string>()
  private retryable = new Map<string, ProgressWrite>()
  private waiters: Waiter[] = []
  private disposed = false
  constructor(send: ProgressSend, options: { sendMs?: number } = {}) {
    this.send = send
    this.sendMs = options.sendMs ?? PROGRESS_SEND_MS
  }
  /** Captures `write` now; the returned promise settles exactly once and never rejects. */
  enqueue(input: ProgressWrite): Promise<ProgressResult> {
    const write: ProgressWrite = Object.freeze({ ...input })
    return new Promise<ProgressResult>((resolve) => {
      if (this.disposed) return resolve({ state: 'dropped', write })
      if (this.fenced.has(write.owner)) return resolve({ state: 'refused', write })
      const kept: Item[] = []
      for (const item of this.queue) {
        const sameOwner = item.write.owner === write.owner
        if (sameOwner && (write.kind === 'final' || item.write.kind === 'partial'))
          this.settle(item, { state: 'superseded', write: item.write }, false)
        else kept.push(item)
      }
      this.queue = kept
      if (write.kind === 'final') this.fenced.add(write.owner)
      this.queue.push({ write, resolve, done: false })
      this.pump()
    })
  }
  /**
   * Explicitly repeats only this queue's exact failed/unknown final. Its body,
   * profile and epoch stay unchanged, and the owner's final fence stays shut.
   */
  retry(write: ProgressWrite): Promise<ProgressResult> {
    if (
      this.disposed ||
      this.abandoned.has(write.owner) ||
      this.retryable.get(write.owner) !== write
    )
      return Promise.resolve({ state: 'refused', write })
    this.retryable.delete(write.owner)
    return new Promise((resolve) => {
      this.queue.push({ write, resolve, done: false })
      this.pump()
    })
  }
  /** Ownership was lost: drop unsent writes and refuse later ones. Never sends anything. */
  abandon(owner: string) {
    this.fenced.add(owner)
    this.abandoned.add(owner)
    this.retryable.delete(owner)
    const kept: Item[] = []
    for (const item of this.queue)
      if (item.write.owner === owner)
        this.settle(item, { state: 'dropped', write: item.write }, false)
      else kept.push(item)
    this.queue = kept
    this.wake()
  }
  /** Fence an owner without dropping what it already captured (ordinary disposal). */
  fence(owner: string) {
    this.fenced.add(owner)
  }
  /** True while the owner has a queued or in-flight write. */
  pending(owner: string) {
    return this.active?.write.owner === owner || this.queue.some((i) => i.write.owner === owner)
  }
  /**
   * Waits for every write the owner captured so far, up to `ms`. Never waits
   * beyond the deadline; a `timeout` leaves the caller to abandon the rest.
   */
  drain(owner: string, ms = PROGRESS_DRAIN_MS): Promise<'drained' | 'timeout'> {
    if (!this.pending(owner)) return Promise.resolve('drained')
    return new Promise((resolve) => {
      const waiter: Waiter = {
        owner,
        resolve: (state) => {
          clearTimeout(timer)
          this.waiters = this.waiters.filter((w) => w !== waiter)
          resolve(state)
        },
      }
      const timer = setTimeout(() => waiter.resolve('timeout'), ms)
      this.waiters.push(waiter)
    })
  }
  /** Drops unsent writes; nothing new starts. An in-flight write keeps its own watchdog. */
  dispose() {
    this.disposed = true
    this.retryable.clear()
    for (const item of this.queue) this.settle(item, { state: 'dropped', write: item.write }, false)
    this.queue = []
    this.wake()
  }
  private settle(item: Item, result: ProgressResult, advance: boolean) {
    if (item.done) return
    item.done = true
    if (this.active === item) this.active = null
    if (
      item.write.kind === 'final' &&
      (result.state === 'failed' || result.state === 'unknown') &&
      !this.disposed &&
      !this.abandoned.has(item.write.owner)
    )
      this.retryable.set(item.write.owner, item.write)
    else if (item.write.kind === 'final') this.retryable.delete(item.write.owner)
    item.resolve(result)
    if (advance) {
      this.wake()
      this.pump()
    }
  }
  private wake() {
    for (const waiter of [...this.waiters])
      if (!this.pending(waiter.owner)) waiter.resolve('drained')
  }
  private pump() {
    if (this.active || this.disposed) return
    const item = this.queue.shift()
    if (!item) return
    this.active = item
    const controller = new AbortController()
    const watchdog = setTimeout(() => {
      // An abort-ignoring sender cannot hold the queue: the outcome is unknown.
      controller.abort()
      this.settle(item, { state: 'unknown', write: item.write }, true)
    }, this.sendMs)
    let sent: Promise<unknown>
    try {
      sent = Promise.resolve(this.send(item.write, controller.signal))
    } catch (error) {
      sent = Promise.reject(error)
    }
    sent.then(
      (value) => {
        clearTimeout(watchdog)
        this.settle(item, { state: 'saved', write: item.write, value }, true)
      },
      (error) => {
        clearTimeout(watchdog)
        this.settle(item, { state: 'failed', write: item.write, error }, true)
      },
    )
  }
}

/** One queue per profile, owned by one application instance (never module-global). */
export class ProgressManager {
  private readonly send: ProgressSend
  private readonly stamp: () => number | undefined
  private readonly sendMs?: number
  private queues = new Map<string, ProgressQueue>()
  constructor(send: ProgressSend, options: { stamp?: () => number; sendMs?: number } = {}) {
    this.send = send
    this.stamp = options.stamp ?? (() => undefined)
    this.sendMs = options.sendMs
  }
  queue(profile: string) {
    let queue = this.queues.get(profile)
    if (!queue) {
      queue = new ProgressQueue(this.send, { sendMs: this.sendMs })
      this.queues.set(profile, queue)
    }
    return queue
  }
  /** Captures the write with the caller's current epoch. */
  enqueue(write: Omit<ProgressWrite, 'epoch'>) {
    const epoch = this.stamp()
    return this.queue(write.profile).enqueue(epoch === undefined ? write : { ...write, epoch })
  }
  /** Explicit retry preserves the failed final's captured epoch as well as its body. */
  retry(write: ProgressWrite) {
    return this.queue(write.profile).retry(write)
  }
  drain(profile: string, owner: string, ms = PROGRESS_DRAIN_MS) {
    return this.queue(profile).drain(owner, ms)
  }
  abandon(profile: string, owner: string) {
    this.queue(profile).abandon(owner)
  }
  fence(profile: string, owner: string) {
    this.queue(profile).fence(owner)
  }
}

/** Settles when every promise settles or after `ms`, whichever is first; never rejects. */
export function settleWithin(promises: Promise<unknown>[], ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    Promise.all(promises.map((p) => Promise.resolve(p).catch(() => {}))).then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

let owners = 0
/** A fresh owner id for one playback attempt (not user state). */
export const progressOwner = (prefix: string) => `${prefix}:${Date.now().toString(36)}:${++owners}`
