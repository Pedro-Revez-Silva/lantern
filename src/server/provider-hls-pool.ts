/**
 * Bounded, per-Store, in-flight coalescing of raw provider-HLS reads.
 *
 * Only OVERLAPPING reads share: an entry is joinable from the moment its
 * upstream request starts until its body completes or fails, and is then
 * removed. There is no positive TTL, post-completion cache, disk or SQL state.
 * A later request always fetches fresh upstream bytes.
 *
 * The pool shares raw upstream bytes and a small header allowlist only. Every
 * subscriber is authorized by its own `check` before attachment, at every
 * redirect hop, after awaited headers and before publication; caps, resource
 * tokens and manifest rewriting stay per viewer in the callers. Shared work
 * has its own AbortController: no subscriber's signal or validator governs it.
 * The last subscriber leaving cancels upstream. Ineligible responses are
 * handed, unchanged, to one still-valid subscriber, and the others fall back to
 * their ordinary direct fetch, so no leader work is repeated. See
 * docs/provider-hls-pooling.md.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { type Store, digest, HttpError } from './store.ts'
import type { TvProviderHlsPool } from '../lib/types.ts'

export type ProviderHlsPoolLimits = {
  /** Upstream reads held by the pool, including ones still cancelling or draining. */
  entries: number
  /** Subscribers attached across all entries (waiting or reading). */
  subscribers: number
  /** Subscribers attached to one entry. */
  perEntry: number
  /** Body bytes reserved across all entries. */
  bytes: number
  /** Largest declared Content-Length of a shared non-playlist resource. */
  resourceBytes: number
  /** Largest shared playlist; also the reservation for a playlist of unknown length. */
  manifestBytes: number
  /** Whole-read bound (all redirect hops, headers and body) of shared upstream work. */
  deadlineMs: number
  /** Longest a subscriber may keep replaying a shared body after the read starts. */
  retentionMs: number
}
export const providerHlsPoolDefaults: Readonly<ProviderHlsPoolLimits> = Object.freeze({
  entries: 64,
  subscribers: 256,
  perEntry: 32,
  bytes: 64 * 1048576,
  resourceBytes: 16 * 1048576,
  // Equal to the existing live playlist read bound in tv.ts.
  manifestBytes: 4_000_000,
  deadlineMs: 30_000,
  retentionMs: 60_000,
})

export type ProviderRead = {
  /** Exact server-owned channel id. */
  channel: string
  /** Current source binding of that channel. */
  source: string
  /** Exact raw upstream URL, including userinfo (Basic authentication) and query tokens. */
  url: string
  /** Forwarded Range header, already validated, or null. */
  range: string | null
  /** A channel's original address (`root`) or a playlist-derived resource. */
  kind: 'root' | 'resource'
  /**
   * Source-only validation, derived from (channel, source) alone. The creator's
   * copy runs before every redirect hop of the shared work.
   */
  validate: () => void
  /** This subscriber's own viewer/owner/lease/permission check. */
  check: () => void
  /** The signal that would govern this subscriber's direct fetch. */
  signal: AbortSignal
  /** Detach-only signal (e.g. a client request) that never governs a handed-off response. */
  cancel?: AbortSignal
  /** Shared upstream open, derived from (url, range) alone. */
  open: (
    signal: AbortSignal,
    assertCurrent: () => void,
  ) => Promise<{ response: Response; url: string }>
}
export type ProviderResult = { response: Response; url: string }

/** An unknown-length playlist grew beyond `manifestBytes` while shared. */
export class ProviderPoolOverflow extends HttpError {
  constructor() {
    super(400, 'The IPTV source exceeds its size limit.')
  }
}

type Outcome =
  | { kind: 'shared' | 'handoff'; result: ProviderResult }
  | { kind: 'direct' }
  | { kind: 'error'; error: unknown }
type Sub = {
  read: ProviderRead
  joined: boolean
  state: 'waiting' | 'reading' | 'handoff' | 'gone'
  resolve: (outcome: Outcome) => void
  /** Ends this subscriber's replay stream with an error. */
  abortStream?: (error: unknown) => void
  unlisten: () => void
}
type Entry = {
  key: string
  creator: ProviderRead
  controller: AbortController
  subs: Set<Sub>
  /** Upstream task (headers or body) still running. */
  running: boolean
  joinable: boolean
  chunks: Uint8Array[]
  size: number
  declared: number | null
  complete: boolean
  error: unknown
  reserved: number
  readers: number
  head: { status: number; headers: Headers; url: string } | null
  waiting: Set<() => void>
  timers: ReturnType<typeof setTimeout>[]
  settled: boolean
}

// Shared work must not run in a request's or job's async execution context:
// a creator's job cancellation must not reach other subscribers' work.
const detached = AsyncLocalStorage.snapshot()
const sharedHeaders = ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']
// Request headers Lantern sends upstream: identical for every read of a key.
const accountedVary = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'authorization',
  'range',
  'user-agent',
])
const mediaTypes = /^(video\/|audio\/|text\/vtt|application\/(octet-stream|mp4|ttml\+xml))/i

/** Keep direct response cancellation linked only for that response's lifetime. */
function handedResponse(response: Response, signal: AbortSignal, upstream: AbortController) {
  if (!response.body) return response
  const reader = response.body.getReader()
  const abort = () => upstream.abort(signal.reason)
  const cleanup = () => signal.removeEventListener('abort', abort)
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const part = await reader.read()
          if (part.done) {
            cleanup()
            controller.close()
          } else controller.enqueue(part.value)
        } catch (error) {
          cleanup()
          controller.error(error)
        }
      },
      cancel(reason) {
        cleanup()
        return reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

class ProviderHlsPool {
  joinable = new Map<string, Entry>()
  /** Every entry not yet settled, including cancelling and draining ones. */
  live = new Set<Entry>()
  subscribers = 0
  reserved = 0
  totals = { started: 0, shared: 0, declined: 0, bypassed: 0 }
  limits: ProviderHlsPoolLimits
  closed = false
  private store: Store
  constructor(store: Store, limits: ProviderHlsPoolLimits) {
    this.store = store
    this.limits = limits
    store.disposers.add(() => this.dispose())
  }

  async read(read: ProviderRead, direct: () => Promise<ProviderResult>): Promise<ProviderResult> {
    // Independent authorization before attachment.
    read.validate()
    read.check()
    if (read.signal.aborted || read.cancel?.aborted) return direct()
    const key = digest(
      JSON.stringify(['provider-hls', read.kind, read.channel, read.source, read.url, read.range]),
    )
    let entry = this.joinable.get(key)
    const joined = !!entry
    if (entry) {
      if (entry.subs.size >= this.limits.perEntry || this.subscribers >= this.limits.subscribers) {
        this.totals.bypassed++
        return direct()
      }
    } else {
      if (this.live.size >= this.limits.entries || this.subscribers >= this.limits.subscribers) {
        this.totals.bypassed++
        return direct()
      }
      entry = this.create(key, read)
    }
    const outcome = await this.attach(entry, read, joined)
    if (outcome.kind === 'direct') return direct()
    if (outcome.kind === 'error') throw outcome.error
    return outcome.result
  }

  private create(key: string, read: ProviderRead): Entry {
    const entry: Entry = {
      key,
      creator: read,
      controller: new AbortController(),
      subs: new Set(),
      running: true,
      joinable: true,
      chunks: [],
      size: 0,
      declared: null,
      complete: false,
      error: null,
      reserved: 0,
      readers: 0,
      head: null,
      waiting: new Set(),
      timers: [],
      settled: false,
    }
    this.joinable.set(key, entry)
    this.live.add(entry)
    this.totals.started++
    const deadline = setTimeout(() => {
      if (entry.complete || entry.error) return
      this.failEntry(entry, new HttpError(504, 'The IPTV source did not respond in time.'))
    }, this.limits.deadlineMs)
    const retention = setTimeout(() => {
      for (const sub of [...entry.subs])
        sub.abortStream?.(new HttpError(504, 'The IPTV source read took too long.'))
    }, this.limits.retentionMs)
    deadline.unref()
    retention.unref()
    entry.timers.push(deadline, retention)
    // Attach the creator before starting, so the first hop sees a subscriber.
    queueMicrotask(() => detached(() => void this.run(entry)))
    return entry
  }

  private attach(entry: Entry, read: ProviderRead, joined: boolean) {
    return new Promise<Outcome>((resolve) => {
      const sub: Sub = { read, joined, state: 'waiting', resolve, unlisten: () => {} }
      const onAbort = (signal: AbortSignal) => () =>
        this.leave(entry, sub, signal.reason ?? new DOMException('Aborted', 'AbortError'))
      const signals = [read.signal, read.cancel].filter(Boolean) as AbortSignal[]
      const listeners = signals.map((s) => [s, onAbort(s)] as const)
      for (const [s, listener] of listeners) s.addEventListener('abort', listener, { once: true })
      sub.unlisten = () => {
        for (const [s, listener] of listeners) s.removeEventListener('abort', listener)
      }
      entry.subs.add(sub)
      this.subscribers++
      // Joining a body already streaming publishes immediately (after its own check).
      if (entry.head) this.publish(entry, sub)
    })
  }

  /** Removes a subscriber; the last one leaving cancels the upstream work. */
  private leave(entry: Entry, sub: Sub, error?: unknown) {
    if (sub.state === 'gone') return
    const wasReading = sub.state === 'reading'
    if (sub.state === 'waiting') sub.resolve({ kind: 'error', error })
    if (wasReading) {
      sub.abortStream?.(error)
      return // abortStream calls leave again via finish
    }
    this.drop(entry, sub)
  }
  private drop(entry: Entry, sub: Sub) {
    if (sub.state === 'gone') return
    if (sub.state !== 'handoff') sub.unlisten()
    sub.state = 'gone'
    if (entry.subs.delete(sub)) this.subscribers--
    if (!entry.subs.size && entry.running) entry.controller.abort()
    this.maybeSettle(entry)
  }

  /** Runs every subscriber's own check; failed subscribers are refused alone. */
  private checkSubscribers(entry: Entry) {
    for (const sub of [...entry.subs]) {
      if (sub.state !== 'waiting') continue
      try {
        sub.read.check()
      } catch (error) {
        sub.resolve({ kind: 'error', error })
        this.drop(entry, sub)
      }
    }
    if (!entry.subs.size) throw new HttpError(499, 'No subscriber remains for this source read.')
  }

  private async run(entry: Entry) {
    let opened: ProviderResult
    try {
      if (this.closed) throw new HttpError(499, 'The server is stopping.')
      opened = await entry.creator.open(entry.controller.signal, () => {
        // Source/group validation stops all work before following any hop.
        entry.creator.validate()
        this.checkSubscribers(entry)
      })
    } catch (error) {
      entry.running = false
      this.failEntry(entry, entry.error ?? error)
      return
    }
    const { response, url } = opened
    if (entry.error || !entry.subs.size) {
      await response.body?.cancel().catch(() => {})
      entry.running = false
      this.failEntry(entry, entry.error ?? new HttpError(499, 'No subscriber remains.'))
      return
    }
    const reserve = this.eligible(entry.creator, response)
    if (reserve == null || this.reserved + reserve > this.limits.bytes) {
      await this.handoff(entry, opened)
      return
    }
    entry.reserved = reserve
    this.reserved += reserve
    const length = response.headers.get('Content-Length')
    entry.declared = length == null ? null : Number(length)
    const headers = new Headers()
    for (const name of sharedHeaders) {
      const value = response.headers.get(name)
      if (value != null) headers.set(name, value)
    }
    entry.head = { status: response.status, headers, url }
    for (const sub of [...entry.subs]) if (sub.state === 'waiting') this.publish(entry, sub)
    if (!entry.subs.size) entry.controller.abort()
    const reader = response.body?.getReader()
    try {
      while (reader) {
        const part = await reader.read()
        if (part.done) break
        entry.size += part.value.length
        if (entry.declared != null && entry.size > entry.declared)
          throw new HttpError(502, 'The IPTV source sent more data than it declared.')
        if (entry.size > entry.reserved) throw new ProviderPoolOverflow()
        entry.chunks.push(part.value)
        this.notify(entry)
      }
      if (entry.declared != null && entry.size !== entry.declared)
        throw new HttpError(502, 'The IPTV source ended before its declared length.')
      entry.complete = true
      this.closeJoin(entry)
      entry.running = false
      this.notify(entry)
      this.maybeSettle(entry)
    } catch (error) {
      await reader?.cancel().catch(() => {})
      entry.running = false
      this.failEntry(entry, entry.error ?? error)
    }
  }

  /**
   * Reserved bytes when the response may be shared, otherwise null. Eligibility
   * comes from status and declared headers, never from the URL extension.
   */
  private eligible(read: ProviderRead, response: Response): number | null {
    const h = response.headers
    if (
      response.status !== 200 &&
      !(response.status === 206 && read.range && h.has('Content-Range'))
    )
      return null
    if (h.has('Set-Cookie')) return null
    if (/(?:^|[\s,])(?:no-store|private)(?:$|[\s,=])/i.test(h.get('Cache-Control') ?? ''))
      return null
    const vary = h.get('Vary')
    if (vary != null) {
      for (const token of vary.split(',').map((v) => v.trim().toLowerCase()))
        if (token && !accountedVary.has(token)) return null
    }
    const encoding = (h.get('Content-Encoding') ?? '').trim().toLowerCase()
    if (encoding && encoding !== 'identity') return null
    const type = (h.get('Content-Type') ?? '').split(';')[0].trim()
    const playlist = /mpegurl/i.test(type)
    const raw = h.get('Content-Length')
    if (raw != null && !/^\d{1,15}$/.test(raw.trim())) return null
    const length = raw == null ? null : Number(raw)
    if (playlist)
      return length == null
        ? this.limits.manifestBytes
        : length <= this.limits.manifestBytes
          ? length
          : null
    // A channel's own address is only shared as a playlist: raw TS and other
    // root media keep their existing direct and native-transport behavior.
    if (read.kind === 'root' || !mediaTypes.test(type)) return null
    return length != null && length <= this.limits.resourceBytes ? length : null
  }

  /** Gives the open response to one still-valid subscriber; the rest go direct. */
  private async handoff(entry: Entry, opened: ProviderResult) {
    this.totals.declined++
    this.closeJoin(entry)
    for (const timer of entry.timers) clearTimeout(timer)
    let recipient: Sub | null = null
    for (const sub of [...entry.subs]) {
      if (sub.state !== 'waiting') continue
      if (!recipient) {
        try {
          sub.read.check()
        } catch (error) {
          sub.resolve({ kind: 'error', error })
          this.drop(entry, sub)
          continue
        }
        recipient = sub
        // Keep only the governing-signal link; the detach-only one is removed.
        sub.unlisten()
        sub.state = 'handoff'
        sub.resolve({
          kind: 'handoff',
          result: {
            response: handedResponse(opened.response, sub.read.signal, entry.controller),
            url: opened.url,
          },
        })
      } else {
        sub.resolve({ kind: 'direct' })
        this.drop(entry, sub)
      }
    }
    entry.running = false
    if (recipient) {
      if (entry.subs.delete(recipient)) this.subscribers--
    } else await opened.response.body?.cancel().catch(() => {})
    this.maybeSettle(entry)
  }

  private publish(entry: Entry, sub: Sub) {
    try {
      // Rechecked after the wait and before any byte is published.
      sub.read.check()
    } catch (error) {
      sub.resolve({ kind: 'error', error })
      this.drop(entry, sub)
      return
    }
    sub.state = 'reading'
    entry.readers++
    let index = 0,
      finished = false,
      wake: (() => void) | null = null,
      controller!: ReadableStreamDefaultController<Uint8Array>
    const finish = (complete = false) => {
      if (finished) return
      finished = true
      wake?.()
      if (complete && sub.joined) this.totals.shared++
      entry.readers--
      this.drop(entry, sub)
    }
    sub.abortStream = (error) => {
      if (finished) return
      try {
        controller.error(error)
      } catch {}
      finish()
    }
    const body = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          controller = c
        },
        pull: async (c) => {
          while (!finished) {
            try {
              // Recheck on every pull, including after waiting for more bytes.
              sub.read.check()
            } catch (error) {
              sub.abortStream?.(error)
              return
            }
            if (entry.error) {
              c.error(entry.error)
              finish()
              return
            }
            if (index < entry.chunks.length) {
              c.enqueue(entry.chunks[index++])
              return
            }
            if (entry.complete) {
              c.close()
              finish(true)
              return
            }
            await new Promise<void>((resolve) => {
              const resume = () => {
                entry.waiting.delete(resume)
                if (wake === resume) wake = null
                resolve()
              }
              wake = resume
              entry.waiting.add(resume)
            })
          }
        },
        cancel: () => finish(),
      },
      { highWaterMark: 0 },
    )
    const head = entry.head!
    sub.resolve({
      kind: 'shared',
      result: {
        response: new Response(body, { status: head.status, headers: new Headers(head.headers) }),
        url: head.url,
      },
    })
  }

  private notify(entry: Entry) {
    const waiting = entry.waiting
    entry.waiting = new Set()
    for (const resolve of waiting) resolve()
  }
  private closeJoin(entry: Entry) {
    entry.joinable = false
    if (this.joinable.get(entry.key) === entry) this.joinable.delete(entry.key)
  }
  private failEntry(entry: Entry, error: unknown) {
    if (!entry.error) entry.error = error
    this.closeJoin(entry)
    entry.controller.abort(error)
    for (const sub of [...entry.subs]) {
      if (sub.state === 'waiting') {
        // A subscriber whose own check now fails receives its own refusal.
        let own: unknown = entry.error
        try {
          sub.read.check()
        } catch (refusal) {
          own = refusal
        }
        sub.resolve({ kind: 'error', error: own })
        this.drop(entry, sub)
      }
    }
    // Readers observe entry.error on their next pull. A still-running upstream
    // task stays accounted until it observes the abort and settles.
    this.notify(entry)
    this.maybeSettle(entry)
  }
  private maybeSettle(entry: Entry) {
    if (entry.settled || entry.running || entry.readers) return
    entry.settled = true
    this.closeJoin(entry)
    for (const timer of entry.timers) clearTimeout(timer)
    this.reserved -= entry.reserved
    entry.chunks = []
    this.live.delete(entry)
  }
  dispose() {
    this.closed = true
    for (const entry of [...this.live]) {
      for (const sub of [...entry.subs])
        sub.abortStream?.(new HttpError(499, 'The server is stopping.'))
      this.failEntry(entry, new HttpError(499, 'The server is stopping.'))
    }
    pools.delete(this.store)
  }
  aggregate(): TvProviderHlsPool {
    let readers = 0,
      waiting = 0,
      pendingPulls = 0
    for (const entry of this.live) {
      readers += entry.readers
      pendingPulls += entry.waiting.size
      for (const sub of entry.subs) if (sub.state === 'waiting') waiting++
    }
    return {
      entries: this.live.size,
      inFlight: this.joinable.size,
      waiting,
      readers,
      pendingPulls,
      reservedBytes: this.reserved,
      limits: {
        entries: this.limits.entries,
        subscribers: this.limits.subscribers,
        perEntry: this.limits.perEntry,
        bytes: this.limits.bytes,
        resourceBytes: this.limits.resourceBytes,
        manifestBytes: this.limits.manifestBytes,
      },
      ...this.totals,
    }
  }
}

const pools = new WeakMap<Store, ProviderHlsPool>()
const overrides = new WeakMap<Store, Partial<ProviderHlsPoolLimits>>()

/**
 * Coalesces an eligible provider read with overlapping identical reads, or
 * runs `direct` (the caller's unchanged direct fetch) when it cannot share.
 */
export function pooledProviderRead(
  store: Store,
  read: ProviderRead,
  direct: () => Promise<ProviderResult>,
): Promise<ProviderResult> {
  if (store.closed) return direct()
  let pool = pools.get(store)
  if (!pool) {
    pool = new ProviderHlsPool(store, { ...providerHlsPoolDefaults, ...overrides.get(store) })
    pools.set(store, pool)
  }
  return pool.read(read, direct)
}
/** Aggregate of an existing pool, or null when none was created. Never creates one. */
export function peekProviderHlsPool(store: Store): TvProviderHlsPool | null {
  return pools.get(store)?.aggregate() ?? null
}
/** Test seam: limits used when this Store's pool is next created. Not configuration. */
export function setProviderHlsPoolLimitsForTest(
  store: Store,
  limits: Partial<ProviderHlsPoolLimits>,
) {
  if (pools.has(store)) throw new Error('The provider HLS pool already exists for this Store.')
  overrides.set(store, limits)
}
