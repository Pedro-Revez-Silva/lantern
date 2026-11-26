/**
 * Samsung text for the reviewed tuner policy (docs/dvr-tuner-policy.md).
 * Pure helpers: the packaged TvApp owns pages, focus and requests.
 */
import {
  TUNER_POLICY_MODE_DETAILS,
  TUNER_POLICY_MODE_LABELS,
  leadText,
  type TunerPolicyImpact,
  type TunerPolicyMode,
  type TunerPolicyStatus,
} from '../../src/lib/dvr-tuner-policy.ts'

export const TUNER_POLICY_MODES: TunerPolicyMode[] = ['share', 'reserve', 'preempt']

/** Unvalidated choices kept while the administrator reviews, per profile. */
export type TunerPolicyDraft = { profile: string; mode: TunerPolicyMode; lead: string }
/** An unconfirmed outcome the administrator may retry exactly. */
export type TunerPolicyUnknown = { kind: 'disable'; revision: number } | null

export function tunerPolicyDescription(status: TunerPolicyStatus) {
  const { policy } = status
  if (policy.state === 'off')
    return `${TUNER_POLICY_MODE_LABELS.share}: the original behaviour. Nothing is reserved and no live channel is stopped for a recording.`
  const by = policy.confirmedByYou ? 'you' : (policy.confirmedBy ?? 'an administrator')
  if (policy.state === 'paused')
    return `Paused: ${TUNER_POLICY_MODE_LABELS[policy.savedMode]} was confirmed by ${by}. Tuners are shared without reservations until it is reviewed again.`
  return `On: ${TUNER_POLICY_MODE_LABELS[policy.mode]}, ${leadText(policy.leadSeconds)} ahead, confirmed by ${by}. It applies to every household’s live TV until it is turned off.`
}

export function tunerPolicyImpactLines(impact: TunerPolicyImpact, mode: TunerPolicyMode) {
  return [
    `Live channels open now: ${impact.liveChannels} · ${impact.liveViewers} viewers`,
    `Channels a recording is using now (always kept): ${impact.recordingChannels}`,
    impact.complete
      ? `Eligible recordings due within the lead time: ${impact.imminentCaptures}`
      : 'The upcoming schedule could not be fully checked; new live channels would be refused until it can be.',
    ...(mode === 'preempt'
      ? [`Live-only channels a due recording could stop now: ${impact.stoppableChannels}`]
      : []),
  ]
}

export function tunerPolicyReviewText(mode: Exclude<TunerPolicyMode, 'share'>, lead: number) {
  return [
    `${TUNER_POLICY_MODE_LABELS[mode]}, ${lead ? `keeping tuners free from ${leadText(lead)} before a recording starts` : 'with no tuners kept free ahead of time'}. ${TUNER_POLICY_MODE_DETAILS[mode]}`,
    `This affects live TV for every household on this server until it is turned off.${mode === 'preempt' ? ' A stopped channel loses its pause and rewind buffer, and its viewers must choose Retry.' : ' Channels already playing are never stopped.'}`,
    'Recordings already running keep their tuner, and a recording is never stopped for another one. This is headroom, not a guarantee: a source failure, a late schedule change or too few tuners can still prevent a capture.',
  ]
}

/** No answer or a server failure: the change may or may not have been applied. */
export const uncertainPolicyOutcome = (error: unknown) => {
  const status = (error as { status?: number }).status
  return status === undefined || status >= 500
}
