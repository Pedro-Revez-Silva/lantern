/** A bounded, all-or-nothing provider ladder. No provider addresses leave this owner. */
import { fail } from './store.ts'
import type {
  ProviderArchiveOptions,
  ProviderArchiveState,
  ProviderMaster,
  ProviderRendition,
} from './provider-hls-timeshift.ts'
import type { TimeshiftFacts, TimeshiftOwner, TimeshiftSnapshot } from './tv-timeshift.ts'
import { timeshiftLimits } from './tv-timeshift.ts'

export const providerLadderLimits = Object.freeze({ variants: 3, barrierMs: 20000, readers: 32 })
export const PROVIDER_ALIGNMENT = 'its versions do not share one aligned video and audio timeline'
export class ProviderAlignmentError extends Error {
  constructor() {
    super(PROVIDER_ALIGNMENT)
  }
}
export type ProviderAlignment = {
  seq: number
  epoch: number
  format: 'ts' | 'fmp4'
  video: bigint
  audio: bigint
  outputVideo: bigint
  outputDts: bigint
  outputAudio: bigint
  frames: number
  audioFrames: number
  step: number
  delay: number
  rate: number
  channels: number
  language: string
  audioType: number
  start: number
  duration: number
}
type Waiting<T> = {
  values: Map<number, T>
  promise: Promise<T[]>
  resolve: (values: T[]) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}
const abs = (value: bigint) => (value < 0n ? -value : value)
const tickDistance = (a: bigint, b: bigint, format: 'ts' | 'fmp4') => {
  const delta = abs(a - b)
  return format === 'ts' ? (delta > 1n << 32n ? (1n << 33n) - delta : delta) : delta
}
/**
 * Every rendition starts at the latest of their first observed live heads;
 * lagging renditions poll forward to that sequence. A segment is not admitted
 * until every rendition has validated its exact source clock, frame grid,
 * audio and epoch. At most one unresolved segment witness is held per member.
 */
export class ProviderCohort {
  private controller = new AbortController()
  private count: number
  private prepared: Waiting<number> | null = null
  private segment: Waiting<ProviderAlignment> | null = null
  private next: number | null = null
  private audioGroup: boolean
  constructor(count: number, audioGroup = false) {
    if (count < 2 || count > providerLadderLimits.variants) throw new ProviderAlignmentError()
    this.count = count
    this.audioGroup = audioGroup
  }
  get signal() {
    return this.controller.signal
  }
  check() {
    if (this.signal.aborted) throw new ProviderAlignmentError()
  }
  cancel() {
    if (this.signal.aborted) return
    this.controller.abort()
    for (const waiting of [this.prepared, this.segment]) {
      if (!waiting) continue
      clearTimeout(waiting.timer)
      waiting.reject(new ProviderAlignmentError())
    }
    this.prepared = null
    this.segment = null
  }
  private waiting<T>(): Waiting<T> {
    let resolve!: (values: T[]) => void, reject!: (error: Error) => void
    const promise = new Promise<T[]>((yes, no) => {
      resolve = yes
      reject = no
    })
    const timer = setTimeout(() => this.cancel(), providerLadderLimits.barrierMs)
    timer.unref()
    return { values: new Map(), promise, resolve, reject, timer }
  }
  private add<T>(waiting: Waiting<T>, member: number, value: T) {
    this.check()
    if (
      !Number.isInteger(member) ||
      member < 0 ||
      member >= this.count ||
      waiting.values.has(member)
    ) {
      this.cancel()
      throw new ProviderAlignmentError()
    }
    waiting.values.set(member, value)
    if (waiting.values.size === this.count) {
      clearTimeout(waiting.timer)
      return Array.from({ length: this.count }, (_, i) => waiting.values.get(i)!)
    }
    return null
  }
  async prepare(member: number, latest: number) {
    this.check()
    const waiting = (this.prepared ??= this.waiting<number>())
    const values = this.add(waiting, member, latest)
    if (values) {
      this.next = Math.max(...values)
      waiting.resolve(values)
    }
    await waiting.promise
    this.check()
    return this.next!
  }
  async admit(member: number, value: ProviderAlignment) {
    this.check()
    if (value.seq !== this.next) {
      this.cancel()
      throw new ProviderAlignmentError()
    }
    const waiting = (this.segment ??= this.waiting<ProviderAlignment>())
    const values = this.add(waiting, member, value)
    if (values) {
      const first = values[0]
      const aligned = values.every(
        (v) =>
          v.epoch === first.epoch &&
          v.format === first.format &&
          tickDistance(v.video, first.video, v.format) <= 2n &&
          tickDistance(v.audio, first.audio, v.format) <= 2n &&
          tickDistance(v.outputVideo, first.outputVideo, 'ts') <= 2n &&
          tickDistance(v.outputDts, first.outputDts, 'ts') <= 2n &&
          tickDistance(v.outputAudio, first.outputAudio, 'ts') <= 2n &&
          v.frames === first.frames &&
          v.audioFrames === first.audioFrames &&
          Math.abs(v.step - first.step) < 1e-6 &&
          Math.abs(v.delay - first.delay) < 1e-6 &&
          v.rate === first.rate &&
          v.channels === first.channels &&
          (this.audioGroup || (v.language === first.language && v.audioType === first.audioType)) &&
          Math.abs(v.start - first.start) < 1e-6 &&
          Math.abs(v.duration - first.duration) < 1e-6,
      )
      if (!aligned) this.cancel()
      else {
        this.next!++
        this.segment = null
        waiting.resolve(values)
      }
    }
    await waiting.promise
    this.check()
  }
}

const reason = `Pause and rewind are not available for this channel’s stream type: ${PROVIDER_ALIGNMENT}. Live TV still works.`
const renamed = (name: string, member: number) => name.replace(/^seg0-/, `seg${member}-`)
export type ProviderInterval = { oldest: number; live: number }

/** One slot/lease and one shared interval, with a full reservation per retained rendition. */
export class ProviderLadder implements TimeshiftOwner {
  readonly kind = 'provider' as const
  readonly generation = Object.freeze({})
  readonly retainSeconds: number
  readonly reservation: number
  private members: ProviderRendition[] = []
  private masters: ProviderMaster[]
  private cohort: ProviderCohort
  private terminal: ProviderArchiveState | null = null
  private explanation: string | null = null
  private shutdown: Promise<void> | null = null
  private offered = false
  constructor(
    options: ProviderArchiveOptions,
    masters: ProviderMaster[],
    reservation: number,
    create: (master: ProviderMaster, index: number, cohort: ProviderCohort) => ProviderRendition,
    audioGroup = false,
  ) {
    this.masters = masters
    this.retainSeconds = options.retainSeconds
    this.reservation = reservation * masters.length
    this.cohort = new ProviderCohort(masters.length, audioGroup)
    // Synchronous aggregate admission precedes every child allocation/read.
    if (this.reservation + options.cache.reservedBytes > options.cache.maximum) {
      this.terminal = 'capacity'
      return
    }
    this.cohort.signal.addEventListener('abort', () => this.end(), { once: true })
    for (let i = 0; i < masters.length; i++) {
      try {
        this.members.push(create(masters[i], i, this.cohort))
      } catch {
        this.end()
        break
      }
    }
    if (this.members.some((m) => !m.active)) this.end()
  }
  private end() {
    if (this.terminal) return
    const failed = this.members.find((m) => !m.active)
    this.terminal =
      failed && ['capacity', 'stopped', 'interrupted'].includes(failed.state)
        ? failed.state
        : this.offered || this.bounds() !== null
          ? 'interrupted'
          : 'refused'
    this.explanation = failed?.message ?? reason
    this.cohort.cancel()
    void this.close().catch(() => {})
  }
  get state(): ProviderArchiveState {
    return (
      this.terminal ??
      (this.members.every((m) => m.state === 'recording') ? 'recording' : 'starting')
    )
  }
  get message() {
    return this.explanation
  }
  get active() {
    return this.terminal === null
  }
  get bytes() {
    return this.members.reduce((total, m) => total + m.bytes, 0)
  }
  get presentationDelay() {
    return this.members[0]?.presentationDelay ?? 0
  }
  get lookahead() {
    return Math.max(0, ...this.members.map((m) => m.lookahead))
  }
  watch() {
    for (const m of this.members) m.watch()
    if (this.members.some((m) => !m.active)) this.end()
  }
  bounds(): ProviderInterval | null {
    if (!this.active || !this.members.length) return null
    const bounds = this.members.map((m) => m.bounds())
    if (bounds.some((b) => !b)) return null
    const oldest = Math.max(...bounds.map((b) => b!.oldest)),
      live = Math.min(...bounds.map((b) => b!.live))
    if (
      live - oldest <=
      Math.max(timeshiftLimits.liveGuardSeconds, this.members[0].boundaryDuration(live))
    )
      return null
    this.offered = true
    return { oldest, live }
  }
  block() {
    switch (this.state) {
      case 'capacity':
        return { reason: 'capacity' as const }
      case 'stopped':
        return { reason: 'restart' as const }
      case 'refused':
        return { reason: 'provider' as const, message: this.message ?? undefined }
      case 'interrupted':
        return { reason: 'interrupted' as const, message: this.message ?? undefined }
      default:
        return this.bounds() ? null : { reason: 'starting' as const }
    }
  }
  facts(): TimeshiftFacts {
    const bounds = this.bounds()
    return {
      state:
        this.state === 'capacity'
          ? 'capacity'
          : this.state === 'interrupted'
            ? 'interrupted'
            : this.active
              ? 'recording'
              : 'off',
      reservedSeconds: this.members.some((m) => m.facts().reservedSeconds) ? this.retainSeconds : 0,
      retainedSeconds: bounds ? Math.round(bounds.live - bounds.oldest) : 0,
      retainedBytes: this.active
        ? this.members.reduce((total, m) => total + m.facts().retainedBytes, 0)
        : 0,
    }
  }
  snapshot(target: number | 'oldest'): TimeshiftSnapshot {
    const bounds =
      this.bounds() ?? fail(409, 'The pause buffer is not ready yet. Try again in a few seconds.')
    const snapshots = this.members.map((m) => m.snapshot(target, bounds))
    if (
      snapshots.some(
        (s) =>
          s.start !== snapshots[0].start ||
          s.end !== snapshots[0].end ||
          s.position !== snapshots[0].position ||
          s.presentationDelay !== snapshots[0].presentationDelay,
      )
    ) {
      this.cohort.cancel()
      return fail(409, reason)
    }
    return {
      ...snapshots[0],
      playlists: snapshots.map((s, i) =>
        s.playlists[0]
          .split('\n')
          .map((line) => renamed(line, i))
          .join('\n'),
      ),
      names: new Set(snapshots.flatMap((s, i) => [...s.names].map((name) => renamed(name, i)))),
    }
  }
  async master(view: Pick<TimeshiftSnapshot, 'playlists'>) {
    if (view.playlists.length !== this.masters.length) return fail(404, 'Unknown paused rendition.')
    const first = this.masters[0]
    return Buffer.from(
      [
        '#EXTM3U',
        ...(first.version === null ? [] : [`#EXT-X-VERSION:${first.version}`]),
        ...(first.independent ? ['#EXT-X-INDEPENDENT-SEGMENTS'] : []),
        ...this.masters.flatMap((m, i) => [`#EXT-X-STREAM-INF:${m.attributes}`, `stream${i}.m3u8`]),
        '',
      ].join('\n'),
    )
  }
  async segment(generation: object, name: string, verify: () => void, head: boolean) {
    const match = /^seg(\d+)-(\d{9})\.ts$/.exec(name)
    const index = match ? Number(match[1]) : -1
    if (generation !== this.generation || !this.active || !this.members[index])
      return fail(
        410,
        'This part of the pause buffer has expired. Return to live or choose a later point.',
      )
    if (
      !head &&
      this.members.reduce((n, m) => n + m.diagnostics.readers, 0) >= providerLadderLimits.readers
    )
      return fail(503, 'Too many paused-range reads are in progress. Try again shortly.')
    const member = this.members[index]
    return member.segment(member.generation, `seg0-${match![2]}.ts`, verify, head)
  }
  close(): Promise<void> {
    if (!this.shutdown) {
      if (!this.terminal) this.terminal = 'stopped'
      this.cohort.cancel()
      this.shutdown = Promise.allSettled(this.members.map((m) => m.close())).then((results) => {
        const error = results.find((r) => r.status === 'rejected')
        if (error?.status === 'rejected') throw error.reason
      })
    }
    return this.shutdown
  }
  get diagnostics() {
    const rows = this.members.map((m) => m.diagnostics)
    const sum = (key: Exclude<keyof ProviderRendition['diagnostics'], 'state'>) =>
      rows.reduce((n, r) => n + r[key], 0)
    return {
      state: this.state,
      entries: rows.length ? Math.min(...rows.map((r) => r.entries)) : 0,
      readers: sum('readers'),
      timers: sum('timers'),
      reserved: sum('reserved'),
      scratch: sum('scratch'),
      deferred: sum('deferred'),
    }
  }
}
