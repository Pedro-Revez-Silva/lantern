import type { Profile } from '../lib/types.ts'
import { forecastCaptures, type DvrPlan, type PlannedCapture } from '../lib/dvr-plan.ts'
import { Store, fail, id, type Row } from './store.ts'
import { recordingClassification } from './tv-guide.ts'
import { recordingDetails } from './dvr.ts'
import { recordingTunerAssignment } from './tv.ts'
import { tunerGroupState } from './tv-tuner-groups.ts'
import { tunerPolicyVisibility } from './dvr-tuner-policy.ts'

function manages(store: Store, p: Profile, r: Row) {
  if (p.accountId === 'demo-household') return false
  if (r.profile_id === p.id) return true
  if (!p.isManager) return false
  const account = store.one('SELECT * FROM accounts WHERE id=? AND disabled=0', p.accountId)
  return !!account && (!!account.is_admin || r.account_id === p.accountId)
}
function restricted(store: Store, p: Profile, r: Row) {
  const age = recordingClassification(store, r)
  return p.ageLimit != null && (age == null || age > p.ageLimit)
}

export function dvrPlan(store: Store, p: Profile, now = Date.now()): DvrPlan {
  // Global mode and lead only: never another household's schedule. Never writes.
  return { ...forecast(store, p, now), tunerPolicy: tunerPolicyVisibility(store) }
}
function forecast(store: Store, p: Profile, now: number): DvrPlan {
  const tuners = Math.max(1, Math.min(16, Math.floor(store.options.iptvTuners || 2))),
    rows = store.all(
      "SELECT r.*,p.account_id,c.name channel_name FROM dvr_recordings r JOIN profiles p ON p.id=r.profile_id JOIN tv_channels c ON c.id=r.channel_id WHERE r.state IN ('scheduled','recording') AND r.ends_at>? ORDER BY r.starts_at,r.id LIMIT 2001",
      now,
    )
  if (p.accountId === 'demo-household')
    return { generatedAt: now, tuners, complete: true, items: [] }
  // A partial global schedule could falsely promise free tuners. Fail visibly.
  if (rows.length > 2000)
    return { generatedAt: now, tuners, complete: false, reason: 'overflow', items: [] }
  // Provider tuner groups: each capture's group comes from the current runtime
  // source only (never a provider fetch). An invalid setting, an unloaded
  // source or a stale binding cannot be placed in a group honestly, so no
  // availability is promised until the current source identity is known.
  const policy = tunerGroupState(store)
  if (policy.state === 'invalid')
    return { generatedAt: now, tuners, complete: false, reason: 'tuner-groups-invalid', items: [] }
  const assigned = new Map<string, string | null>()
  if (policy.state === 'configured')
    for (const r of rows) {
      const current = recordingTunerAssignment(store, r.channel_id, r.source_key)
      if (!current)
        return {
          generatedAt: now,
          tuners,
          complete: false,
          reason: 'source-unresolved',
          tunerGroups: true,
          items: [],
        }
      assigned.set(r.id, current.group)
    }
  const budgets =
    policy.state === 'configured'
      ? new Map(policy.policy.groups.map((g) => [g.id, g.tuners]))
      : undefined
  const input: PlannedCapture[] = rows.map((r) => ({
      id: r.id,
      channelId: r.channel_id,
      sourceKey: r.source_key,
      startsAt: r.starts_at,
      endsAt: r.ends_at,
      createdAt: r.created_at,
      priority: r.priority,
      active: r.state === 'recording' && r.lease_until > now,
      ...(budgets ? { group: assigned.get(r.id) ?? null } : {}),
    })),
    forecasts = new Map(forecastCaptures(input, tuners, now, budgets).map((r) => [r.id, r]))
  return {
    generatedAt: now,
    tuners,
    complete: true,
    ...(budgets ? { tunerGroups: true } : {}),
    items: rows
      .filter((r) => manages(store, p, r))
      .map((r) => {
        const hidden = restricted(store, p, r)
        return {
          ...forecasts.get(r.id)!,
          title: hidden ? 'Restricted recording' : r.title,
          channelName: r.channel_name,
          startsAt: r.starts_at,
          endsAt: r.ends_at,
          priority: r.priority,
          restricted: hidden,
          canEdit: !hidden && r.state === 'scheduled',
        }
      }),
  }
}

export function setRecordingPriority(
  store: Store,
  p: Profile,
  recording: string,
  priority: number,
  expectedPriority: number,
) {
  if (!Number.isInteger(priority) || priority < 0 || priority > 100)
    fail(400, 'Choose a recording priority from 0 to 100.')
  return store.transaction(() => {
    const r = store.one(
      'SELECT r.*,p.account_id FROM dvr_recordings r JOIN profiles p ON p.id=r.profile_id WHERE r.id=?',
      recording,
    )
    if (!r || !manages(store, p, r)) fail(404, 'Recording unavailable.')
    if (restricted(store, p, r!)) fail(403, 'This recording is unavailable for this profile.')
    if (r!.state !== 'scheduled' || r!.ends_at <= Date.now())
      fail(
        409,
        'Priority can only change before capture starts. Active recordings keep their tuner.',
      )
    if (r!.priority !== expectedPriority)
      fail(409, 'Recording priority changed. Reload the schedule before saving.')
    if (r!.priority !== priority) {
      const now = Date.now()
      store.run(
        'UPDATE dvr_recordings SET priority=?,retry_at=0,updated_at=? WHERE id=?',
        priority,
        now,
        recording,
      )
      store.run(
        'INSERT INTO dvr_events VALUES (?,?,?,?,?)',
        id(),
        recording,
        'priority',
        `Priority changed from ${r!.priority} to ${priority}. Active captures are retained.`,
        now,
      )
    }
    return recordingDetails(store, p, recording)
  })
}
