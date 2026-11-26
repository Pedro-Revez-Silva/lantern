// Samsung live pause/rewind. AVPlay's live seekable-window support is not
// relied on: every rewound point plays an immutable server snapshot as an
// ordinary VOD HLS stream (open + seekTo before prepare, the same path as
// recordings), and returning to live reopens the ordinary live lease URL.
// The lease itself is never released here; Back/Stop own that.
import type { TvTimeshift, TvTimeshiftView } from '../../src/lib/types.ts'
import {
  assumedLiveLatency,
  availableLabel,
  behindLabel,
  continuation,
  expiredAt,
  planShift,
  snapshotPosition,
  snapshotTime,
  timeshiftClock,
} from '../../src/lib/live-timeshift.ts'

/** Advertised when the live lease is created (docs/provider-bframes.md). */
export { timeshiftClock }
/**
 * AVPlay's anchoring of a reordered snapshot's time is not established
 * without hardware, so no offset is assumed. Continuations use the
 * snapshot's own end, so this cannot skip or repeat a segment.
 */
const anchor = 'presentation'

export type ShiftDeps = {
  /** Lease-bound request for this playback's profile. */
  request: <T>(path: string, method?: string, data?: unknown) => Promise<T>
  session: string
  /** Reopen AVPlay on a snapshot at a player offset (seconds); resolves once playing. */
  openView: (view: TvTimeshiftView, offset: number) => Promise<void>
  /** Reopen AVPlay on ordinary live for the same lease. */
  openLive: () => Promise<void>
  /** Stop showing pictures without releasing the lease. */
  clear: () => void
  player: { pause(): void; play(): void; seek(seconds: number): void; readonly position: number }
  /** False once Back, Stop, another page or another profile replaced this playback. */
  current: () => boolean
  message: (text: string) => void
  /** Offer explicit choices after expiry, revocation or failure. */
  choices: (text: string, oldest: boolean) => void
}

export class LiveShift {
  capability: TvTimeshift | null
  /** Snapshot created for a pause from live but not opened yet. */
  private held: TvTimeshiftView | null = null
  /** Snapshot AVPlay is playing. */
  private view: TvTimeshiftView | null = null
  private paused = false
  private busy = false
  private operation = 0
  private deps: ShiftDeps
  constructor(deps: ShiftDeps, capability: TvTimeshift | null) {
    this.deps = deps
    this.capability = capability
  }
  /** Owns pause and seek keys: the feature is available or a buffered point is held. */
  get active() {
    return !!this.capability?.available || !!this.view || !!this.held
  }
  get viewing() {
    return !!this.view
  }
  get isPaused() {
    return this.paused
  }
  /** Current position on the pipeline clock, if a snapshot is held or playing. */
  get position() {
    if (this.view) return snapshotPosition(this.view, this.deps.player.position, anchor)
    return this.held?.position ?? null
  }
  label(): string {
    const window = this.capability?.window ?? null
    if (!this.capability?.available) return 'Live'
    const position = this.position
    if (position == null) return this.paused ? 'Paused' : 'Live'
    return `${this.paused ? 'Paused · ' : ''}${behindLabel(position, window?.live ?? position)}${window ? ` · ${availableLabel(window)}` : ''}`
  }
  /** Heartbeat/status capability. Revocation clears buffered playback at once. */
  update(next: TvTimeshift | undefined) {
    if (!this.deps.current()) return
    this.capability = next ?? null
    if (!this.capability?.available) {
      // Pause freezes before its POST returns. A restriction must invalidate
      // that pending action too, without blanking ordinary idle live playback.
      if (!this.view && !this.held && !this.paused && !this.busy) return
      this.operation++
      this.busy = false
      this.view = null
      this.held = null
      this.paused = false
      this.deps.clear()
      this.deps.choices(
        this.capability?.message ?? 'This paused range ended. Return to live to keep watching.',
        false,
      )
      return
    }
    if (!this.view && !this.held) return
    const position = this.position
    if (this.paused && position != null && expiredAt(position, this.capability.window))
      this.expire()
  }
  private expire() {
    this.operation++
    this.busy = false
    this.view = null
    this.held = null
    this.paused = false
    this.deps.clear()
    this.deps.choices(
      'Your paused point is no longer in the pause buffer. Continue from the oldest point still available, or return to live.',
      true,
    )
  }
  private async exclusive(work: (mine: () => boolean) => Promise<void>) {
    if (!this.deps.current()) return
    if (this.busy) {
      this.deps.message('Please wait…')
      return
    }
    this.busy = true
    const mine = ++this.operation,
      valid = () => this.deps.current() && this.operation === mine
    try {
      await work(valid)
    } catch (error) {
      if (valid()) this.deps.message((error as Error).message)
    } finally {
      // An invalidated request may finish while an explicit recovery is busy.
      if (this.operation === mine) this.busy = false
    }
  }
  private unavailable() {
    if (this.capability?.available) return false
    this.deps.message(this.capability?.message ?? 'Pause and rewind are unavailable.')
    return true
  }
  private async status(mine: () => boolean) {
    const next = await this.deps.request<TvTimeshift>(`tv/timeshift/${this.deps.session}`)
    if (mine()) this.update(next)
    return next
  }
  private async open(
    mine: () => boolean,
    body: { at: number } | { behind: number } | { oldest: true },
  ) {
    const view = await this.deps.request<TvTimeshiftView>(
      `tv/timeshift/${this.deps.session}`,
      'POST',
      body,
    )
    if (!mine()) return
    this.held = null
    this.view = view
    this.paused = false
    this.deps.message(
      view.clamped ? 'That point is too close to live; showing the nearest earlier point.' : '',
    )
    try {
      await this.deps.openView(view, snapshotTime(view, view.position, anchor))
    } catch (error) {
      if (!mine()) return
      // Never leave a half-open snapshot: clear it and offer live explicitly.
      this.view = null
      this.deps.clear()
      this.deps.choices(`${(error as Error).message} Return to live to keep watching.`, false)
    }
  }
  toggle() {
    return this.paused ? this.resume() : this.pause()
  }
  pause() {
    return this.exclusive(async (mine) => {
      if (this.unavailable()) return
      this.deps.player.pause()
      this.paused = true
      if (this.view) return
      // Pause from live: the picture freezes now; the matching retained point
      // is reserved by the server and opened on Resume.
      const held = await this.deps.request<TvTimeshiftView>(
        `tv/timeshift/${this.deps.session}`,
        'POST',
        { behind: assumedLiveLatency },
      )
      if (mine()) this.held = held
    })
  }
  resume() {
    return this.exclusive(async (mine) => {
      if (!this.paused) return
      if (!this.view && !this.held) {
        this.paused = false
        this.deps.player.play()
        return
      }
      const status = await this.status(mine)
      if (!mine() || !status.available) return
      const position = this.position!
      if (expiredAt(position, status.window)) {
        this.expire()
        return
      }
      if (this.held) await this.open(mine, { at: this.held.position })
      else {
        this.paused = false
        this.deps.player.play()
      }
    })
  }
  move(delta: number) {
    return this.exclusive(async (mine) => {
      if (this.unavailable()) return
      const status = await this.status(mine)
      if (!mine() || !status.available || !status.window) return
      const from = this.position ?? status.window.live - assumedLiveLatency
      const plan = planShift(from, delta, status.window, this.view)
      if (plan.kind === 'live') await this.toLive(mine, delta > 0 ? 'Back to live.' : '')
      else if (plan.kind === 'seek') {
        this.deps.player.seek(plan.offset)
        if (this.paused) {
          this.paused = false
          this.deps.player.play()
        }
      } else if (plan.kind === 'oldest') {
        await this.open(mine, { oldest: true })
        if (mine()) this.deps.message('Showing the oldest point still in the pause buffer.')
      } else await this.open(mine, { at: plan.at })
    })
  }
  /** The end of a snapshot continues from exactly its own end, or reaches live. */
  ended() {
    return this.exclusive(async (mine) => {
      const ended = this.view
      if (!ended) return
      const status = await this.status(mine)
      if (!mine() || !status.available || !status.window || this.view !== ended) return
      const plan = continuation(ended, status.window)
      if (plan.kind === 'live') await this.toLive(mine)
      else if (plan.kind === 'oldest') {
        await this.open(mine, { oldest: true })
        if (mine()) this.deps.message('Showing the oldest point still in the pause buffer.')
      } else if (plan.kind === 'view') await this.open(mine, { at: plan.at })
    })
  }
  /** A snapshot playback error: never resume elsewhere silently. */
  failed() {
    return this.exclusive(async (mine) => {
      const position = this.position
      this.view = null
      this.held = null
      this.paused = false
      this.deps.clear()
      const status = await this.deps
        .request<TvTimeshift>(`tv/timeshift/${this.deps.session}`)
        .catch(() => null)
      if (!mine()) return
      this.capability = status ?? this.capability
      if (status?.available && position != null && expiredAt(position, status.window))
        this.deps.choices(
          'That point is no longer in the pause buffer. Continue from the oldest point still available, or return to live.',
          true,
        )
      else
        this.deps.choices(
          status?.available === false
            ? status.message!
            : 'This paused range could not continue. Return to live to keep watching.',
          false,
        )
    })
  }
  live() {
    return this.exclusive((mine) => this.toLive(mine))
  }
  oldest() {
    return this.exclusive((mine) => this.open(mine, { oldest: true }))
  }
  /** Rematch the same snapshot point after a quality change; the lease is kept. */
  rematch() {
    return this.exclusive(async (mine) => {
      const position = this.position
      if (position == null) return
      await this.open(mine, { at: position })
    })
  }
  private async toLive(mine: () => boolean, note = '') {
    await this.deps.request(`tv/timeshift/${this.deps.session}`, 'DELETE').catch(() => {})
    if (!mine()) return
    this.view = null
    this.held = null
    this.paused = false
    this.deps.message(note)
    await this.deps.openLive()
  }
}
