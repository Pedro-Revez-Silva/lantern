// Browser-safe pause/rewind helpers shared by the web player and the Samsung
// app. Positions are seconds on the channel pipeline's playback clock (see
// docs/live-timeshift.md); they are never wall, broadcast or guide times.

import type { TvTimeshift, TvTimeshiftView } from './types'

/** Remote/button step sizes in seconds. */
export const shiftStep = { back: 30, forward: 30 }
/** Closer than this to the newest complete segment counts as live. */
export const liveGuardSeconds = 4
/**
 * Live players typically sit about three 2-second segments behind the newest
 * segment. Used only when a player cannot report its own latency, so a pause
 * from live lands within a few seconds of the picture that was showing.
 */
export const assumedLiveLatency = 6

const clock = (seconds: number) => {
  const s = Math.max(0, Math.round(seconds)),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60),
    r = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}
export function behindLabel(position: number, live: number) {
  const behind = live - position
  return behind < liveGuardSeconds ? 'Live' : `${clock(behind)} behind live`
}
export function availableLabel(window: { oldest: number; live: number } | null) {
  return window ? `${clock(window.live - window.oldest)} available to rewind` : ''
}
/** True when a held position is no longer inside the retained window. */
export function expiredAt(position: number, window: TvTimeshift['window']) {
  return !!window && position < window.oldest - 0.001
}
export type ShiftPlan =
  /** Move within the current snapshot: player time relative to `view.start`. */
  | { kind: 'seek'; offset: number }
  /** Ask the server for a new snapshot at a pipeline-clock point. */
  | { kind: 'view'; at: number }
  /** The request is earlier than anything retained: the oldest point is offered. */
  | { kind: 'oldest' }
  | { kind: 'live' }
/**
 * Plan a relative move against the real retained window and snapshot. Never
 * invents history: earlier than the window clamps to its oldest point, and
 * near the live edge returns to live.
 */
export function planShift(
  position: number,
  delta: number,
  window: { oldest: number; live: number },
  view: Pick<TvTimeshiftView, 'start' | 'end'> | null,
): ShiftPlan {
  const target = position + delta
  if (target >= window.live - liveGuardSeconds) return { kind: 'live' }
  if (target < window.oldest) return { kind: 'oldest' }
  if (view && target >= view.start && target <= view.end - 1)
    return { kind: 'seek', offset: target - view.start }
  return { kind: 'view', at: target }
}

/**
 * Snapshot clock contract this client implements (docs/provider-bframes.md).
 * Advertised as `clock=1` when a live lease is created; servers that predate
 * it ignore the parameter and never serve reordered snapshots.
 */
export const timeshiftClock = 1
/**
 * How a player anchors a snapshot's own time. `decode`: at the first loaded
 * segment's earliest decode timestamp (hls.js 1.7, proven from its source and
 * its transmuxer's output), so reordered pictures appear `presentationDelay`
 * later in player time. `presentation`: no offset is assumed (Samsung AVPlay,
 * whose anchoring for reordered TS is not established without hardware).
 */
export type PlayerAnchor = 'decode' | 'presentation'
type ClockView = Pick<TvTimeshiftView, 'start' | 'end' | 'presentationDelay'>
/** Seconds by which the player's own time runs ahead of the snapshot's playlist time. */
export function playerLead(view: Pick<TvTimeshiftView, 'presentationDelay'>, anchor: PlayerAnchor) {
  const delay = view.presentationDelay
  return anchor === 'decode' && typeof delay === 'number' && Number.isFinite(delay) && delay > 0
    ? delay
    : 0
}
/** Pipeline-clock point a player shows at its own time `seconds`, kept within the snapshot. */
export function snapshotPosition(view: ClockView, seconds: number, anchor: PlayerAnchor) {
  return Math.min(view.end, Math.max(view.start, view.start + seconds - playerLead(view, anchor)))
}
/** Player time at which a pipeline-clock point of the snapshot is shown. */
export function snapshotTime(view: ClockView, position: number, anchor: PlayerAnchor) {
  return position - view.start + playerLead(view, anchor)
}
/**
 * Where an ended snapshot continues: exactly its own end on the pipeline
 * clock, never a player-reported time, so a continuation neither skips nor
 * repeats a segment whatever the player's anchoring.
 */
export function continuation(
  view: Pick<TvTimeshiftView, 'end'>,
  window: { oldest: number; live: number },
) {
  return planShift(view.end, 0, window, null)
}
