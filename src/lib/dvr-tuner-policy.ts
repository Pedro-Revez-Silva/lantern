/**
 * Shared, browser-safe contract for the reviewed tuner reservation policy
 * (docs/dvr-tuner-policy.md). It carries only the global mode, its lead time,
 * the confirming administrator's display name and safe aggregate counts:
 * never another household's schedules, titles, channels, ids or sources.
 */
export const TUNER_POLICY_LIMITS = Object.freeze({
  leadSeconds: { min: 0, max: 300, default: 120 },
  /** How long a review stays confirmable. */
  previewMinutes: 10,
})

/**
 * - `share`: the original behaviour (default). Recordings and live TV share
 *   tuners first come, first served; nothing is reserved or stopped.
 * - `reserve`: a new independent live channel is refused when it would make an
 *   eligible recording starting within the lead time start later or not at all.
 * - `preempt`: the same headroom, and a due eligible recording may stop live-only
 *   channels to fit. Another recording is never stopped.
 */
export type TunerPolicyMode = 'share' | 'reserve' | 'preempt'
export type TunerPolicyState = 'off' | 'on' | 'paused'

export const TUNER_POLICY_MODE_LABELS: Record<TunerPolicyMode, string> = {
  share: 'Share tuners without reservations',
  reserve: 'Keep tuners for upcoming recordings',
  preempt: 'Recordings may stop live TV',
}
export const TUNER_POLICY_MODE_DETAILS: Record<TunerPolicyMode, string> = {
  share:
    'Live TV and recordings use free tuners first come, first served. A recording that finds every tuner busy retries later. This is the original behaviour.',
  reserve:
    'A new live channel is refused when it would make a scheduled recording starting soon begin later or miss its window. Channels already playing are never stopped.',
  preempt:
    'The same headroom, and a recording that is due may stop live-only channels to get a tuner. Viewers of a stopped channel see that a recording needed it; another recording is never stopped.',
}

export type TunerPolicyImpact = {
  /** Live channels (tuners) open now on this server, across all households. */
  liveChannels: number
  /** Live viewer leases across all households. */
  liveViewers: number
  /** Channels with a recording subscriber (always protected). */
  recordingChannels: number
  /** Eligible scheduled captures starting within the proposal's lead time. */
  imminentCaptures: number
  /** Live channels a due capture could stop now under this proposal (preempt only). */
  stoppableChannels: number
  /** False when a bounded or unresolved schedule could not be evaluated. */
  complete: boolean
}

export type TunerPolicyStatus = {
  policy: {
    /** Effective mode: `share` whenever the policy is off or paused. */
    mode: TunerPolicyMode
    state: TunerPolicyState
    /** Saved mode of an on/paused policy (`share` when off). */
    savedMode: TunerPolicyMode
    leadSeconds: number
    /** Changes whenever the policy is confirmed, turned off, paused or restored. */
    revision: number
    confirmedAt: number | null
    confirmedBy: string | null
    confirmedByYou: boolean
    /** Operator-facing explanation for paused/restored states. */
    message: string
  }
  tuners: { limit: number; tunerGroups: boolean }
  impact: TunerPolicyImpact
  limits: typeof TUNER_POLICY_LIMITS
}

export type TunerPolicyPreview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  baseRevision: number
  /** True when this changes an already-active policy. */
  change: boolean
  proposal: { mode: Exclude<TunerPolicyMode, 'share'>; leadSeconds: number }
  impact: TunerPolicyImpact
}

export type TunerPolicyConfirmation = {
  status: TunerPolicyStatus
  /** True when this exact review had already been confirmed (a repeated request). */
  replayed: boolean
  /** True when a later decision replaced what this review confirmed. */
  superseded: boolean
}

export type TunerPolicyDisable = {
  status: TunerPolicyStatus
  /**
   * `disabled`: this request turned the policy off. `already-off`: nothing
   * was on. `replayed`: an identical earlier request already turned it off;
   * `superseded` then says whether a newer decision has since replaced that.
   */
  outcome: 'disabled' | 'already-off' | 'replayed'
  superseded: boolean
}

/** Safe current policy visibility for the optimistic recording forecast. */
export type TunerPolicyVisibility = {
  mode: TunerPolicyMode
  state: TunerPolicyState
  leadSeconds: number
}

/** Error code of a live lease a recording stopped (own device/profile only). */
export const TUNER_PREEMPTED_CODE = 'tuner-preempted'
export const TUNER_PREEMPTED_MESSAGE =
  'A scheduled recording needed this channel’s tuner, so live TV stopped. Choose Retry when you want to try again; it may still be busy.'

export function tunerPolicyLine(policy: TunerPolicyVisibility | undefined) {
  if (!policy || policy.state === 'off' || policy.mode === 'share')
    return policy?.state === 'paused'
      ? 'Tuner policy is paused: recordings and live TV share tuners first come, first served until an administrator reviews it again.'
      : 'Recordings and live TV share tuners first come, first served; no tuner is reserved.'
  const lead =
    policy.leadSeconds === 0
      ? 'from their start time'
      : `from ${leadText(policy.leadSeconds)} before they start`
  return policy.mode === 'preempt'
    ? `Tuner policy: recordings keep tuners ${lead} and may stop live-only channels when due. Another recording is never stopped, and a capture can still fail.`
    : `Tuner policy: new live channels are refused when they would delay recordings ${lead}. Nothing already playing is stopped, and a capture can still fail.`
}
export function leadText(seconds: number) {
  if (seconds < 60 || seconds % 60) return `${seconds} second${seconds === 1 ? '' : 's'}`
  const minutes = seconds / 60
  return `${minutes} minute${minutes === 1 ? '' : 's'}`
}

/** True for an API error or hls.js network detail carrying the private tuner-preempted code. */
export function isTunerPreempted(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ((error as { code?: unknown }).code === TUNER_PREEMPTED_CODE) return true
  try {
    const d = error as { status?: unknown; responseText?: unknown; response?: unknown }
    if (d.status !== 410) return false
    const raw = typeof d.responseText === 'string' ? d.responseText : d.response
    const text =
      raw instanceof ArrayBuffer && raw.byteLength <= 4096
        ? new TextDecoder().decode(raw)
        : typeof raw === 'string' && raw.length <= 4096
          ? raw
          : null
    if (!text) return false
    const parsed: unknown = JSON.parse(text)
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      (parsed as { code?: unknown }).code === TUNER_PREEMPTED_CODE
    )
  } catch {
    return false
  }
}
