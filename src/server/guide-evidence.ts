// Server-side access to source-bound guide episode/repeat evidence and the
// per-schedule airing-policy snapshot (see docs/dvr-guide-evidence.md).
//
// Evidence rows are projections of the CURRENT guide, keyed by the unchanged
// broadcast programme id and tagged with guideEvidenceNamespace (configured
// guide source + guide channel). Provider identifiers stay in these rows; only
// guideEpisodeLabel's safe subset reaches DTOs.
import { Store, type Row } from './store.ts'
import { guideState, guideEvidenceNamespace } from './tv-guide.ts'
import {
  guideNewEligibility,
  guideSkipReasons,
  type DvrRuleAiringPolicy,
  type GuideEpisodeEvidence,
} from '../lib/guide-evidence.ts'

/** Stored evidence for a broadcast on a channel, or null when the guide supplied none. */
export function programmeEvidence(store: Store, programmeId: string) {
  const row = store.one(
    'SELECT namespace,newness,evidence FROM tv_programme_episode_evidence WHERE programme_id=?',
    programmeId,
  )
  return row
    ? {
        namespace: row.namespace as string,
        evidence: JSON.parse(row.evidence) as GuideEpisodeEvidence,
      }
    : null
}

export type NewOnlyCheck =
  { eligible: true; namespace: string } | { eligible: false; reason: string }

/**
 * New-only eligibility of one broadcast from the current, matched guide of its
 * channel. Requires a positive, uncontradicted label from the channel's current
 * guide namespace; anything missing or untrusted is ineligible.
 */
export function newOnlyCheck(store: Store, channel: Row, programmeId: string): NewOnlyCheck {
  const state = guideState(store, channel)
  if (state.status !== 'matched' || !state.guideId)
    return { eligible: false, reason: guideSkipReasons.unavailable }
  if (
    !store.one('SELECT id FROM tv_programmes WHERE id=? AND channel_id=?', programmeId, channel.id)
  )
    return { eligible: false, reason: guideSkipReasons.missing }
  const namespace = guideEvidenceNamespace(store, state.guideId, channel.id)
  const stored = store.one(
    'SELECT namespace,newness FROM tv_programme_episode_evidence WHERE programme_id=?',
    programmeId,
  )
  if (stored && stored.namespace !== namespace)
    return { eligible: false, reason: guideSkipReasons.source }
  const result = guideNewEligibility(stored?.newness)
  return result.eligible ? { eligible: true, namespace } : result
}

/** Snapshot taken atomically with a rule schedule (inside scheduleRecording's transaction). */
export function saveGuidePolicySnapshot(
  store: Store,
  recordingId: string,
  input: { policy: DvrRuleAiringPolicy; ruleId: string; programmeId: string; namespace: string },
) {
  store.run(
    'INSERT INTO dvr_recording_guide_policy (recording_id,rule_id,policy,programme_id,namespace,created_at) VALUES (?,?,?,?,?,?)',
    recordingId,
    input.ruleId,
    input.policy,
    input.programmeId,
    input.namespace,
    Date.now(),
  )
}

/**
 * Capture-start recheck for schedules created under guide-new-only. The target
 * is the snapshot's broadcast, which may not be current yet (padding before).
 * Returns a viewer-safe reason when the guide no longer gives trustworthy
 * positive evidence for it from the same namespace; null otherwise, including
 * for manual, legacy and all-airings recordings, which have no new-only snapshot.
 */
export function captureGuidePolicyProblem(store: Store, recording: Row): string | null {
  const snapshot = store.one(
    'SELECT * FROM dvr_recording_guide_policy WHERE recording_id=?',
    recording.id,
  )
  if (!snapshot || snapshot.policy !== 'guide-new-only') return null
  const channel = store.one(
    'SELECT * FROM tv_channels WHERE id=? AND present=1',
    recording.channel_id,
  )
  if (!channel || recording.programme_id !== snapshot.programme_id) return guideSkipReasons.missing
  const check = newOnlyCheck(store, channel, snapshot.programme_id)
  if (!check.eligible) return check.reason
  if (check.namespace !== snapshot.namespace) return guideSkipReasons.source
  return null
}
export const guidePolicyRefusal = (reason: string) =>
  `Not captured: this schedule records only broadcasts the guide labels as new. ${reason} Retry to check the guide again.`

/**
 * Records the latest capture-start outcome: a refusal lets the rule release the
 * airing for a later guide correction; a pass (null) clears an earlier refusal.
 */
export function noteGuidePolicyCheck(store: Store, recordingId: string, reason: string | null) {
  store.run(
    'UPDATE dvr_recording_guide_policy SET refused_at=?,refused_reason=? WHERE recording_id=?',
    reason ? Date.now() : null,
    reason,
    recordingId,
  )
}
