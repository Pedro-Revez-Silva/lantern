import type { TunerPolicyVisibility } from './dvr-tuner-policy.ts'

export const DEFAULT_RECORDING_PRIORITY = 50

export type PlannedCapture = {
  id: string
  channelId: string
  sourceKey: string
  startsAt: number
  endsAt: number
  createdAt: number
  priority: number
  active: boolean
  /** Server-assigned provider tuner group; null/omitted for unmatched channels. */
  group?: string | null
}

export type CaptureForecast = {
  id: string
  captureStartsAt: number | null
  state: 'ready' | 'delayed' | 'conflict' | 'capturing'
}

/**
 * Why a forecast is incomplete (no availability is promised). Older servers
 * omit it; clients treat a missing reason as `overflow`.
 */
export type DvrPlanIncompleteReason = 'overflow' | 'tuner-groups-invalid' | 'source-unresolved'
export type DvrPlan = {
  generatedAt: number
  tuners: number
  complete: boolean
  reason?: DvrPlanIncompleteReason
  /** True when provider tuner-group budgets were applied as well as the global limit. */
  tunerGroups?: boolean
  /**
   * The server's current tuner policy (docs/dvr-tuner-policy.md). The forecast
   * itself stays optimistic and never promises a capture. Older servers omit it.
   */
  tunerPolicy?: TunerPolicyVisibility
  items: (CaptureForecast & {
    title: string
    channelName: string
    startsAt: number
    endsAt: number
    priority: number
    restricted: boolean
    canEdit: boolean
  })[]
}

/** Safe explanation of an incomplete forecast; a missing reason is the historical overflow. */
export function incompletePlanMessage(plan: Pick<DvrPlan, 'reason'>) {
  return plan.reason === 'tuner-groups-invalid'
    ? 'Provider tuner groups are misconfigured, so no tuner availability is promised. An administrator must correct the server setting.'
    : plan.reason === 'source-unresolved'
      ? 'Provider tuner groups apply, but the current channel source is not loaded or some recordings use a changed source. No tuner availability is promised until the source is refreshed and affected recordings are reviewed.'
      : 'The global schedule exceeds the forecast limit. No tuner availability is promised. Review upcoming recordings with an administrator.'
}

/** The worker uses this same ordering among due, retry-eligible schedules. */
export function compareCapturePriority(a: PlannedCapture, b: PlannedCapture) {
  return (
    b.priority - a.priority ||
    a.startsAt - b.startsAt ||
    a.createdAt - b.createdAt ||
    a.id.localeCompare(b.id)
  )
}

/**
 * Optimistic, non-preemptive simulation. A capture keeps its tuner until its
 * end; a later high priority schedule cannot evict it. The same source and
 * channel share one tuner. Live viewers and provider failures are unknown.
 *
 * With `groups` (group id → budget), a new slot also needs room in its
 * capture's provider group; unmatched captures use the global limit only and a
 * group missing from `groups` admits nothing. Without it, groups are ignored.
 */
export function forecastCaptures(
  rows: PlannedCapture[],
  limit: number,
  now: number,
  groups?: ReadonlyMap<string, number>,
) {
  const pending = rows.filter((r) => r.endsAt > now).sort(compareCapturePriority),
    started = new Map<string, number>(),
    running = new Map<string, PlannedCapture>(),
    slot = (r: PlannedCapture) => JSON.stringify([r.sourceKey, r.channelId]),
    group = (r: PlannedCapture) => (groups ? (r.group ?? null) : null)
  for (const r of pending.filter((r) => r.active)) {
    running.set(r.id, r)
    started.set(r.id, now)
  }
  const boundaries = [
    ...new Set([now, ...pending.flatMap((r) => [Math.max(now, r.startsAt), r.endsAt])]),
  ].sort((a, b) => a - b)
  for (const at of boundaries) {
    for (const [key, r] of running) if (r.endsAt <= at) running.delete(key)
    // Slot → charged group. Running captures keep theirs even over a reduced budget.
    const occupied = new Map([...running.values()].map((r) => [slot(r), group(r)]))
    const full = (r: PlannedCapture) => {
      if (occupied.size >= limit) return true
      const g = group(r)
      if (g == null) return false
      const budget = groups!.get(g)
      if (budget == null) return true
      let used = 0
      for (const value of occupied.values()) if (value === g) used++
      return used >= budget
    }
    // Attach to existing channels before allocating a new slot: sharing can
    // never displace another recording, even when the tuner limit was reduced.
    let progress = true
    while (progress) {
      progress = false
      for (const r of pending) {
        if (started.has(r.id) || r.startsAt > at || r.endsAt <= at) continue
        const key = slot(r)
        if (!occupied.has(key) && full(r)) continue
        if (!occupied.has(key)) occupied.set(key, group(r))
        running.set(r.id, r)
        started.set(r.id, at)
        progress = true
      }
    }
  }
  return pending.map((r): CaptureForecast => {
    const captureStartsAt = started.get(r.id) ?? null
    return {
      id: r.id,
      captureStartsAt,
      state: r.active
        ? 'capturing'
        : captureStartsAt == null
          ? 'conflict'
          : captureStartsAt > Math.max(now, r.startsAt)
            ? 'delayed'
            : 'ready',
    }
  })
}
