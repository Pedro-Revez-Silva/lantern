import { Store, id, fail, HttpError } from './store.ts'
import { LiveCache, TransportOutput, type ProgrammeOption } from './tv-transport.ts'
import type { TvPlayback } from '../lib/types.ts'
import { liveVideoMode, liveModeStatus, ModeChanged, type RemuxTuners } from './tv-remux.ts'
import { tunerGroupPolicy, tunerGroupState, tunerGroupStatus } from './tv-tuner-groups.ts'
import { peekProviderHlsPool } from './provider-hls-pool.ts'
import {
  timeshiftSeconds,
  timeshiftSetting,
  type TimeshiftIndex,
  type TimeshiftOwner,
} from './tv-timeshift.ts'
import type { ProviderTimeshift } from './provider-hls-timeshift.ts'
import {
  captureTunerPlan,
  type OccupiedTuner,
  type TunerPlanningSnapshot,
} from './dvr-tuner-planning.ts'
import { TUNER_PREEMPTED_CODE, TUNER_PREEMPTED_MESSAGE } from '../lib/dvr-tuner-policy.ts'
import { requireNodeTVTuners } from './tv-tuner-owner.ts'
/**
 * `group` is the server-assigned provider tuner group of the channel's original
 * configured address (null: unmatched or unconfigured). It is never taken from
 * a request; its identity is also bound into `source` when configured.
 */
export type LiveIdentity = {
  channel: string
  source: string
  profile: string
  device: string
  /** Omitted by direct test callers; tv.ts always supplies it. */
  group?: string | null
}
type Slot = {
  key: string
  channel: string
  /** Live source binding of the channel; part of `key`. */
  source: string
  createdAt: number
  /** Group charged for this slot, fixed at admission and released with the slot. */
  group: string | null
  viewers: Set<string>
  transport?: TransportOutput
  controller: AbortController
  closing?: Promise<void>
  /** Set once this slot served a provider HLS manifest: no native pipeline exists. */
  provider?: boolean
  /** Set when the served provider root was an HLS playlist. */
  providerHls?: boolean
  /**
   * Provider-HLS pause buffer (docs/provider-hls-timeshift.md): at most one
   * per slot, never alongside a native transport, kept (stopped, refused or
   * interrupted) until the slot closes so it is never silently revived.
   */
  archive?: ProviderTimeshift
  /**
   * Owned provider/local reads still running for this slot (docs/dvr-tuner-policy.md).
   * A released slot stays charged until they settle or a bounded wait ends.
   */
  reads?: Map<object, Promise<void>>
}
/**
 * Server-owned capture purpose, created only by openRecordingSource for the
 * DVR worker. A slot with any such subscriber (or a pending capture hold) is
 * never stopped for another capture. The device string is never consulted.
 */
export type CapturePurpose = { readonly recording: string; readonly endsAt: number }
const purposes = new WeakSet<CapturePurpose>()
export function capturePurpose(recording: string, endsAt: number): CapturePurpose {
  const purpose = Object.freeze({ recording, endsAt })
  purposes.add(purpose)
  return purpose
}
/** Capacity charged for a capture admission while it waits for cleanup. */
type Hold = { id: string; key: string; channel: string; source: string; group: string | null }
type ClaimOptions = {
  /** Server-owned capture purpose of a recording subscriber. */
  capture?: CapturePurpose
  /** This admission's own hold, which never blocks its own claim. */
  hold?: Hold
  /** Extra admission for a NEW independent slot only (tuner policy); throws to refuse. */
  admit?: () => void
}
/**
 * Private reason a lease ended: kept briefly for the same profile and device
 * only, so a guessed token or another viewer learns nothing.
 */
type Tombstone = { profile: string; device: string; at: number }
const TOMBSTONE_MS = 15 * 60000,
  TOMBSTONE_LIMIT = 1024,
  READ_LIMIT = 512,
  READ_SETTLE_MS = 10000,
  CAPTURE_WAIT_MS = 20000,
  CAPTURE_QUEUE_LIMIT = 32
export class TunerPreempted extends HttpError {
  code = TUNER_PREEMPTED_CODE
  constructor() {
    super(410, TUNER_PREEMPTED_MESSAGE)
  }
}
/** A legacy capacity refusal: every tuner (or the channel's provider group) is busy. */
const busy = (error: unknown) =>
  error instanceof HttpError &&
  ((error.status === 409 && /tuners/.test(error.message)) ||
    (error.status === 503 && /stopping/.test(error.message)))
/**
 * One immutable pause/rewind snapshot held by a single explicit lease. It is
 * bound to the exact archive owner and generation (native pipeline index or
 * provider sampler) it was built from and never outlives the lease;
 * `allowed` re-checks the viewer's current entitlement.
 */
export type LiveView = {
  id: string
  owner: TimeshiftOwner
  generation: object
  expires: number
  start: number
  end: number
  position: number
  live: number
  oldest: number
  clamped: boolean
  playlists: string[]
  names: Set<string>
  presentationDelay?: number
  allowed: () => boolean
}
export type LiveSession = {
  id: string
  identity: LiveIdentity
  slot: Slot
  last: number
  check: () => void
  implicit: boolean
  view?: LiveView | null
  /** Set only for a server-owned recording subscriber (never from a request). */
  capture?: CapturePurpose
  /**
   * Highest snapshot clock contract this lease's client advertised (0: the
   * original contract). Reordered provider buffers need contract 1
   * (docs/provider-bframes.md); it only ever rises for a lease.
   */
  clock?: number
}
class LiveManager {
  sessions = new Map<string, LiveSession>()
  slots = new Map<string, Slot>()
  /** Pending capture admissions charged while they wait for cleanup. */
  holds = new Map<string, Hold>()
  /** Leases a recording stopped (private, bounded, expiring). */
  stopped = new Map<string, Tombstone>()
  private captureQueue: Promise<unknown> = Promise.resolve()
  private captureWaiting = 0
  cache: LiveCache | null = null
  timer: ReturnType<typeof setInterval>
  private store: Store
  constructor(store: Store) {
    this.store = store
    this.timer = setInterval(() => this.sweep(), 1000)
    this.timer.unref()
    store.disposers.add(() => {
      clearInterval(this.timer)
      for (const s of [...this.sessions.values()]) this.release(s.id)
      if (!this.slots.size) this.cache?.close()
    })
  }
  get limit() {
    return liveTunerLimit(this.store)
  }
  sweep() {
    for (const s of [...this.sessions.values()]) {
      try {
        if (Date.now() - s.last > 45000 || this.store.closed) throw Error()
        s.check()
      } catch {
        this.release(s.id)
        continue
      }
      // A lost entitlement revokes only this lease's snapshot; live continues.
      if (s.view && (s.view.expires < Date.now() || !this.viewAllowed(s.view))) s.view = null
    }
    for (const [token, stone] of this.stopped)
      if (Date.now() - stone.at > TOMBSTONE_MS) this.stopped.delete(token)
    // A provider buffer stops once no explicit unrestricted viewer remains.
    for (const slot of this.slots.values()) if (!slot.closing) slot.archive?.watch()
  }
  private viewAllowed(view: LiveView) {
    try {
      return view.allowed()
    } catch {
      return false
    }
  }
  /** Slots charged to a group, including starting and closing pipelines. */
  groupUsed(group: string) {
    let used = 0
    for (const slot of this.slots.values()) if (slot.group === group) used++
    return used
  }
  /** Pending capture holds charged against a new slot `key`, excluding `own`. */
  private held(key: string, own: Hold | undefined, group?: string) {
    let used = 0
    for (const hold of this.holds.values())
      if (
        hold !== own &&
        hold.key !== key &&
        !this.slots.has(hold.key) &&
        (group === undefined || hold.group === group)
      )
        used++
    return used
  }
  claim(identity: LiveIdentity, check: () => void, implicit = false, options: ClaimOptions = {}) {
    requireNodeTVTuners(this.store)
    this.sweep()
    check()
    // An invalid group setting refuses every claim before any provider open;
    // there is no fallback to unconstrained provider admission.
    const policy = tunerGroupPolicy(this.store)
    for (const s of implicit ? this.sessions.values() : [])
      if (
        s.implicit &&
        Object.keys(identity).every(
          (k) => s.identity[k as keyof LiveIdentity] === identity[k as keyof LiveIdentity],
        )
      ) {
        s.last = Date.now()
        return s
      }
    if (this.sessions.size >= 256) fail(503, 'Too many live viewers are connected.')
    const key = identity.source + ':' + identity.channel
    let slot = this.slots.get(key)
    if (slot?.closing) fail(503, 'This channel is stopping. Retry shortly.')
    if (!slot) {
      if (this.slots.size + this.held(key, options.hold) >= this.limit)
        fail(409, 'All live TV tuners are busy. Stop another channel and retry.')
      if (identity.group != null) {
        const group =
          policy?.byId.get(identity.group) ??
          fail(409, 'The channel source changed. Reload the channel.')
        if (this.groupUsed(group.id) + this.held(key, options.hold, group.id) >= group.tuners)
          fail(
            409,
            'All live TV tuners for this channel’s provider are busy. Stop another channel from this provider and retry.',
          )
      }
      // The tuner policy's headroom check, for a new independent slot only:
      // attaching to an existing channel never needs another tuner.
      options.admit?.()
      slot = {
        key,
        channel: identity.channel,
        source: identity.source,
        createdAt: Date.now(),
        group: identity.group ?? null,
        viewers: new Set(),
        controller: new AbortController(),
      }
      this.slots.set(key, slot)
    }
    const s: LiveSession = { id: id(), identity, slot, last: Date.now(), check, implicit }
    if (options.capture && purposes.has(options.capture)) s.capture = options.capture
    this.sessions.set(s.id, s)
    slot.viewers.add(s.id)
    return s
  }
  /**
   * The private stop reason of `token`, for its own profile and device only.
   * Anyone else (a guessed token, another profile) sees the ordinary expiry.
   */
  preempted(token: string, profile: string, device: string) {
    const stone = this.stopped.get(token)
    if (
      stone &&
      stone.profile === profile &&
      stone.device === device &&
      Date.now() - stone.at <= TOMBSTONE_MS
    )
      throw new TunerPreempted()
  }
  /** Forget a stop reason once its own viewer acknowledges it (explicit stop or retry). */
  forget(token: string, profile: string, device: string) {
    const stone = this.stopped.get(token)
    if (stone && stone.profile === profile && stone.device === device) this.stopped.delete(token)
  }
  use(token: string, identity: LiveIdentity) {
    const found = this.sessions.get(token)
    if (!found) this.preempted(token, identity.profile, identity.device)
    const s = found ?? fail(410, 'This live session has expired. Reload the channel.')
    if (Date.now() - s.last > 45000) {
      this.release(s.id)
      fail(410, 'This live session has expired. Reload the channel.')
    }
    if (
      Object.keys(identity).some(
        (k) => s.identity[k as keyof LiveIdentity] !== identity[k as keyof LiveIdentity],
      )
    )
      fail(403, 'This live session belongs to another viewer or source.')
    try {
      s.check()
    } catch (e) {
      this.release(s.id)
      throw e
    }
    s.last = Date.now()
    return s
  }
  release(token: string, reason?: 'recording') {
    const s = this.sessions.get(token)
    if (!s) return
    this.sessions.delete(token)
    s.slot.viewers.delete(token)
    if (reason && !s.capture) {
      if (this.stopped.size >= TOMBSTONE_LIMIT)
        this.stopped.delete(this.stopped.keys().next().value!)
      this.stopped.set(token, {
        profile: s.identity.profile,
        device: s.identity.device,
        at: Date.now(),
      })
    }
    const slot = s.slot
    if (slot.viewers.size) slot.archive?.watch()
    if (!slot.viewers.size && !slot.closing) {
      slot.controller.abort()
      if (!slot.transport && !slot.archive && !slot.reads?.size) {
        this.slots.delete(slot.key)
        return
      }
      // Owned async cleanup (encoder, sampler reads, validator, readers, files,
      // provider/local response reads) keeps the slot charged until it settles.
      slot.closing = (async () => {
        try {
          await slot.transport?.close()
        } finally {
          await slot.archive?.close().catch(() => {})
          await settleReads(slot)
          this.slots.delete(slot.key)
          if (this.store.closed) this.cache?.close()
        }
      })()
      slot.closing.catch(() => {})
    }
  }
  /**
   * Run one owned provider/local read of `slot`. A released slot stays charged
   * until it settles; reads cannot start on an aborted slot.
   */
  fenceRead<T>(slot: Slot, work: () => Promise<T>): Promise<T> {
    const done = this.addRead(slot)
    let result: Promise<T>
    try {
      result = work()
    } catch (error) {
      done()
      return Promise.reject(error)
    }
    return result.finally(done)
  }
  /**
   * Keep a streamed provider/local body charged to `slot` until it ends, is
   * cancelled, fails, or the slot aborts (which cancels the upstream reader).
   */
  fenceBody(
    slot: Slot,
    body: ReadableStream<Uint8Array> | null,
  ): ReadableStream<Uint8Array> | null {
    if (!body) return body
    const signal = slot.controller.signal,
      reader = body.getReader()
    const settle = this.addRead(slot)
    const done = () => {
      signal.removeEventListener('abort', abort)
      settle()
    }
    // On abort the upstream reader is cancelled; the slot stays charged until
    // that cancellation (and so the provider response) has settled.
    const abort = () => {
      reader
        .cancel(signal.reason)
        .catch(() => {})
        .finally(done)
    }
    signal.addEventListener('abort', abort, { once: true })
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const part = await reader.read()
            if (part.done) {
              controller.close()
              done()
            } else controller.enqueue(part.value)
          } catch (error) {
            done()
            controller.error(error)
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason)
          } finally {
            done()
          }
        },
      },
      // Demand-driven: never reads ahead of the consumer (a held reader keeps
      // exactly the source's own pacing, e.g. a retained file stays open).
      { highWaterMark: 0 },
    )
  }
  /** Register one owned read; the returned function settles it (idempotent, synchronous). */
  private addRead(slot: Slot) {
    if (slot.controller.signal.aborted || slot.closing || this.slots.get(slot.key) !== slot)
      fail(410, 'This live session has ended. Reload the channel.')
    const reads = (slot.reads ??= new Map())
    if (reads.size >= READ_LIMIT)
      fail(503, 'Too many live requests are in progress. Retry shortly.')
    let resolve!: () => void
    const settled = new Promise<void>((r) => (resolve = r)),
      key = {}
    reads.set(key, settled)
    return () => {
      if (reads.delete(key)) resolve()
    }
  }
  /**
   * Side-effect-free tuner occupancy for the policy core: actual slots
   * (starting, live, closing) plus pending capture holds, excluding `own`.
   * Never sweeps, creates or releases anything.
   */
  tunerSnapshot(own?: Hold): TunerPlanningSnapshot & { protectedChannels: number } {
    const now = Date.now(),
      slots: OccupiedTuner[] = []
    let protectedChannels = 0
    for (const slot of this.slots.values()) {
      let captures = 0,
        viewers = 0,
        endsAt = 0
      for (const token of slot.viewers) {
        const s = this.sessions.get(token)
        if (s?.capture) {
          captures++
          endsAt = Math.max(endsAt, s.capture.endsAt + 8000)
        } else viewers++
      }
      const held = [...this.holds.values()].some((h) => h !== own && h.key === slot.key)
      const isProtected = captures > 0 || held
      if (isProtected) protectedChannels++
      slots.push({
        key: slot.key,
        channelId: slot.channel,
        sourceKey: slot.source,
        group: slot.group,
        viewers,
        createdAt: slot.createdAt,
        protected: isProtected,
        closing: !!slot.closing,
        // A capture-only slot is released by its capture's own end.
        releasesAt: !slot.closing && captures && !viewers && !held && endsAt > now ? endsAt : null,
      })
    }
    for (const hold of this.holds.values())
      if (hold !== own && !this.slots.has(hold.key)) {
        protectedChannels++
        slots.push({
          key: `\u0001hold:${hold.id}`,
          channelId: hold.channel,
          sourceKey: hold.source,
          group: hold.group,
          viewers: 0,
          createdAt: now,
          protected: true,
          closing: false,
          releasesAt: null,
        })
      }
    const policy = tunerGroupState(this.store)
    return {
      now,
      limit: this.limit,
      slots,
      ...(policy.state === 'configured'
        ? { groups: new Map(policy.policy.groups.map((g) => [g.id, g.tuners])) }
        : {}),
      protectedChannels,
    }
  }
  /**
   * Admission of one authorised due capture that may stop live-only channels
   * (tuner policy `preempt`). Admissions are serialized; while one waits for
   * cleanup its intended capacity is held so no new viewer can take it. Every
   * decision, release and wait is bracketed by `lease.verify()` and the current
   * policy. When protected/closing/invalid occupancy makes success impossible,
   * nobody is stopped and the legacy busy refusal is returned.
   */
  admitCapture(
    identity: LiveIdentity,
    check: () => void,
    purpose: CapturePurpose,
    lease: { verify: () => void; preempt: () => boolean; signal: AbortSignal },
  ): Promise<LiveSession> {
    if (this.captureWaiting >= CAPTURE_QUEUE_LIMIT)
      fail(409, 'All live TV tuners are busy with pending recordings. Retry shortly.')
    this.captureWaiting++
    const run = this.captureQueue.then(() => this.admitOne(identity, check, purpose, lease))
    this.captureQueue = run.catch(() => {}).finally(() => this.captureWaiting--)
    return run
  }
  private async admitOne(
    identity: LiveIdentity,
    check: () => void,
    purpose: CapturePurpose,
    lease: { verify: () => void; preempt: () => boolean; signal: AbortSignal },
  ) {
    const key = identity.source + ':' + identity.channel,
      candidate = {
        channelId: identity.channel,
        sourceKey: identity.source,
        group: identity.group ?? null,
      }
    let hold: Hold | undefined,
      refusal: unknown = null
    try {
      for (let round = 0; round < 8; round++) {
        lease.verify()
        this.sweep()
        try {
          return this.claim(identity, check, false, { capture: purpose, hold })
        } catch (error) {
          if (!busy(error) || !lease.preempt()) throw error
          refusal = error
        }
        const decision = captureTunerPlan(this.tunerSnapshot(hold), candidate)
        if (decision.kind !== 'wait' && decision.kind !== 'preempt') {
          if (decision.kind === 'protected' || decision.kind === 'incomplete') throw refusal
          continue
        }
        if (!hold) {
          hold = {
            id: id(),
            key,
            channel: identity.channel,
            source: identity.source,
            group: candidate.group,
          }
          this.holds.set(hold.id, hold)
        }
        if (decision.kind === 'preempt') {
          const victims = decision.keys.map((k) => this.slots.get(k))
          // Recheck right before stopping anyone: rights, policy and victims.
          lease.verify()
          if (!lease.preempt()) throw refusal
          if (
            victims.some(
              (slot) =>
                !slot ||
                slot.closing ||
                [...slot.viewers].some((t) => this.sessions.get(t)?.capture) ||
                [...this.holds.values()].some((h) => h !== hold && h.key === slot.key),
            )
          )
            continue
          for (const slot of victims as Slot[]) {
            lease.verify()
            for (const token of [...slot.viewers]) this.release(token, 'recording')
          }
        }
        await this.settle(decision.keys, lease.signal)
      }
      throw refusal
    } finally {
      if (hold) this.holds.delete(hold.id)
    }
  }
  /** Wait (bounded, cancellable) for the given slots' owned cleanup to finish. */
  private async settle(keys: string[], signal: AbortSignal) {
    const closing = keys.map((k) => this.slots.get(k)?.closing).filter(Boolean)
    if (!closing.length) return
    let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined
    try {
      await Promise.race([
        Promise.allSettled(closing),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CAPTURE_WAIT_MS)
          timer.unref?.()
        }),
        new Promise<never>((_, reject) => {
          abort = () => reject(new HttpError(499, 'Recording stopped.'))
          if (signal.aborted) abort()
          else signal.addEventListener('abort', abort, { once: true })
        }),
      ])
    } finally {
      clearTimeout(timer)
      if (abort) signal.removeEventListener('abort', abort)
    }
  }
  async retry(identity: LiveIdentity, waitForClosing = false) {
    // Expired or revoked leases release first (claim() would sweep them next).
    this.sweep()
    const slot = this.slots.get(identity.source + ':' + identity.channel)
    // An explicit retune can follow a quality refusal immediately after the
    // last lease was released. Keep charging the closing slot until cleanup,
    // then let claim() recheck the caller and source before a new admission.
    // A slot closing only for its owned provider/local reads (cancelled by the
    // abort, so prompt) is awaited by every caller, as its removal used to be
    // immediate; a stopping native pipeline still refuses implicit opens.
    if (slot?.closing && (waitForClosing || (!slot.transport && !slot.archive))) {
      await slot.closing
      return
    }
    if (!slot?.transport || (!slot.transport.error && slot.transport.status !== 'ended')) return
    for (const token of [...slot.viewers]) this.release(token)
    await slot.closing
  }
  /**
   * `programme` is the channel's effective explicit MPEG-TS programme selection
   * (docs/tv-program-selection.md), fixed for the pipeline; absent or null
   * keeps the unselected single-programme behaviour.
   */
  transport(
    s: LiveSession,
    fetchSource: (signal: AbortSignal) => Promise<Response>,
    programme?: ProgrammeOption,
  ) {
    // An invalid configured mode fails here, visibly, before any ingest starts.
    const mode = liveVideoMode(this.store)
    const selected = programme?.programme ?? null
    if (!s.slot.transport) {
      this.cache ??= new LiveCache(this.store)
      // Retention is an output/cache policy fixed when a pipeline starts; it is
      // never part of the source binding. Off and invalid settings are 0.
      const seconds = timeshiftSeconds(this.store)
      s.slot.transport = new TransportOutput(this.cache, s.slot.controller, fetchSource, {
        mode,
        current: () => liveVideoMode(this.store),
        ...(seconds ? { retain: { seconds, window: () => timeshiftSeconds(this.store) } } : {}),
        ...(selected != null ? { programme: programme } : {}),
      })
    } else if (s.slot.transport.mode !== mode) throw new ModeChanged()
    // A stale selection never reuses a pipeline built for another programme.
    else if (s.slot.transport.programme !== selected)
      fail(409, 'The channel source changed. Reload the channel.')
    return s.slot.transport
  }
  /**
   * The slot's provider-HLS archive, created at most once, synchronously (so
   * concurrent viewers cannot start two samplers), and only for a slot with no
   * native pipeline. A stopped, refused or interrupted archive is returned as
   * is until the slot closes: nothing revives it.
   */
  providerArchive(s: LiveSession, create: (cache: LiveCache) => ProviderTimeshift) {
    const slot = s.slot
    if (slot.closing || slot.transport || this.store.closed) return null
    if (slot.archive) return slot.archive
    this.cache ??= new LiveCache(this.store)
    slot.archive = create(this.cache)
    return slot.archive
  }
  stats(): RemuxTuners {
    this.sweep()
    const used = new Map<string | null, number>()
    for (const slot of this.slots.values()) used.set(slot.group, (used.get(slot.group) ?? 0) + 1)
    return {
      ...liveModeStatus(this.store),
      limit: this.limit,
      used: this.slots.size,
      viewers: this.sessions.size,
      cacheBytes: this.cache
        ? [...this.slots.values()].reduce(
            // Provider archives report their last measurement (no scan here).
            (n, s) => n + (s.transport?.bytes ?? 0) + (s.archive?.bytes ?? 0),
            0,
          )
        : 0,
      cacheLimit: this.cache?.maximum ?? this.store.options.iptvCacheBytes ?? 512 * 1048576,
      timeshift: (() => {
        const setting = timeshiftSetting(this.store)
        return { maximumSeconds: setting.minutes * 60, error: setting.error }
      })(),
      channels: [...this.slots.values()].map((s) => ({
        id: s.channel,
        name:
          this.store.one('SELECT name FROM tv_channels WHERE id=?', s.channel)?.name ??
          'Unavailable channel',
        viewers: s.viewers.size,
        mode: s.transport ? 'native' : 'provider',
        videoMode: s.transport?.mode ?? null,
        state: s.closing ? 'stopping' : (s.transport?.status ?? 'connected'),
        tunerGroup: s.group,
        programme: s.transport?.programme ?? null,
        timeshift: s.transport ? bufferFacts(s.transport) : s.archive ? s.archive.facts() : null,
      })),
      tunerGroups: tunerGroupStatus(this.store, used),
      // Peek only: reading status never creates the pool.
      providerHls: peekProviderHlsPool(this.store),
    }
  }
  /**
   * Side-effect-free aggregate for operational metrics: no sweep, lease change,
   * cache creation, filesystem or database access, and no per-channel data.
   */
  aggregate(): LiveAggregate {
    const transports = { awaiting: 0, starting: 0, live: 0, ended: 0, failed: 0, stopping: 0 },
      videoModes = { adaptive: 0, copy: 0 }
    for (const slot of this.slots.values()) {
      if (slot.closing) transports.stopping++
      else if (!slot.transport) transports.awaiting++
      else transports[slot.transport.status]++
      if (slot.transport) videoModes[slot.transport.mode]++
    }
    return {
      limit: this.limit,
      used: this.slots.size,
      viewers: this.sessions.size,
      transports,
      videoModes,
      cacheReservedBytes: this.cache ? this.cache.reservedBytes : null,
      cacheLimitBytes: this.cache ? this.cache.maximum : null,
    }
  }
}
/** Bounded wait for a released slot's owned reads; abort already cancelled them. */
async function settleReads(slot: Slot) {
  if (!slot.reads?.size) return
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.allSettled([...slot.reads.values()]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, READ_SETTLE_MS)
      timer.unref?.()
    }),
  ])
  clearTimeout(timer)
}
/** Safe admin facts about one native pipeline's pause buffer: no names or paths. */
function bufferFacts(transport: TransportOutput) {
  const index = transport.timeshift
  if (!index)
    return {
      state: transport.retention === 'capacity' ? ('capacity' as const) : ('off' as const),
      reservedSeconds: 0,
      retainedSeconds: 0,
      retainedBytes: 0,
    }
  const bounds = index.bounds()
  return {
    state: index.state === 'interrupted' ? ('interrupted' as const) : ('recording' as const),
    reservedSeconds: index.retainSeconds,
    retainedSeconds: bounds ? Math.round(bounds.live - bounds.oldest) : 0,
    retainedBytes: index.bytes,
  }
}
const natives = new WeakMap<TransportOutput, TimeshiftOwner>()
/** Stable owner adapter of a native pipeline; behaviour is the existing native contract. */
export function nativeOwner(transport: TransportOutput): TimeshiftOwner {
  let owner = natives.get(transport)
  if (!owner) {
    owner = {
      kind: 'native',
      get generation() {
        return transport.timeshift
      },
      get retainSeconds() {
        return transport.timeshift?.retainSeconds ?? 0
      },
      block() {
        if (transport.error || transport.status === 'failed' || transport.status === 'ended')
          return { reason: 'stopped' }
        if (!transport.timeshift)
          return { reason: transport.retention === 'capacity' ? 'capacity' : 'restart' }
        if (transport.timeshift.state === 'interrupted') return { reason: 'interrupted' }
        return transport.timeshift.bounds() ? null : { reason: 'starting' }
      },
      bounds: () => transport.timeshift?.bounds() ?? null,
      snapshot: (target) => (transport.timeshift as TimeshiftIndex).snapshot(target),
      master: () => transport.resource('master.m3u8'),
      // HEAD reads the segment too, exactly as before.
      segment: (generation, name) => transport.retainedSegment(generation as TimeshiftIndex, name),
      facts: () => bufferFacts(transport),
    }
    natives.set(transport, owner)
  }
  return owner
}
/** The slot's single archive owner, if any. Never creates one. */
export function timeshiftOwner(slot: LiveSession['slot']): TimeshiftOwner | null {
  return slot.transport ? nativeOwner(slot.transport) : (slot.archive ?? null)
}
export type LiveAggregate = {
  limit: number
  used: number
  viewers: number
  transports: Record<'awaiting' | 'starting' | 'live' | 'ended' | 'failed' | 'stopping', number>
  videoModes: { adaptive: number; copy: number }
  cacheReservedBytes: number | null
  cacheLimitBytes: number | null
}
export function liveTunerLimit(store: Store) {
  return Math.max(1, Math.min(16, Math.floor(store.options.iptvTuners || 2)))
}
/** Aggregate of an existing live manager, or null when none was created. Never creates one. */
export function peekLiveAggregate(store: Store): LiveAggregate | null {
  return managers.get(store)?.aggregate() ?? null
}
const managers = new WeakMap<Store, LiveManager>()
/** The existing manager, or null. Never creates one (status/metrics reads). */
export function peekLiveManager(store: Store) {
  return managers.get(store) ?? null
}
export type { LiveManager }
export function liveManager(store: Store) {
  let m = managers.get(store)
  if (!m) {
    m = new LiveManager(store)
    managers.set(store, m)
  }
  return m
}
export const liveDto = (s: LiveSession): TvPlayback => ({
  id: s.id,
  channelId: s.identity.channel,
  streamUrl: `/api/tv/stream/${encodeURIComponent(s.identity.channel)}?profile=${encodeURIComponent(s.identity.profile)}&session=${s.id}`,
  leaseSeconds: 45,
})
export async function settleLiveStreams(store: Store) {
  const manager = managers.get(store)
  if (manager) await Promise.allSettled([...manager.slots.values()].map((s) => s.closing))
}
