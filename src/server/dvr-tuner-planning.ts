/**
 * Pure, bounded tuner-policy decisions. Inputs are trusted server snapshots,
 * never viewer-supplied priorities, source identities or recording purposes.
 * The admission owner must recheck authority/state after cleanup waits before
 * applying a decision. These functions do not claim or release any resource.
 */
import { compareCapturePriority, type PlannedCapture } from '../lib/dvr-plan.ts'

export const TUNER_POLICY_PLAN_LIMITS = Object.freeze({ captures: 2000, slots: 64, groups: 16 })
export type OccupiedTuner = {
  key: string
  channelId: string
  /** Same live-source identity used for the eligible capture's forecast. */
  sourceKey: string
  group: string | null
  viewers: number
  createdAt: number
  /** Any verified recording subscriber or pending capture protects the slot. */
  protected: boolean
  closing: boolean
  /** Null: live/closing/pending occupancy has no promised release time. */
  releasesAt: number | null
}
export type TunerPlanningSnapshot = {
  now: number
  limit: number
  slots: readonly OccupiedTuner[]
  /** Undefined means no provider-group policy; an empty map does not. */
  groups?: ReadonlyMap<string, number>
}
export type NewTuner = Pick<OccupiedTuner, 'channelId' | 'sourceKey' | 'group'>
export type ReservationDecision =
  { kind: 'allow' } | { kind: 'incomplete' } | { kind: 'reserve'; worsened: number }
export type CaptureTunerDecision =
  | { kind: 'share' | 'available' }
  | { kind: 'incomplete' | 'protected' }
  | { kind: 'wait'; keys: string[] }
  | { kind: 'preempt'; keys: string[]; viewers: number }

const same = (a: NewTuner, b: NewTuner) =>
  a.channelId === b.channelId && a.sourceKey === b.sourceKey
const boundedText = (value: string) =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.includes('\0')
const groupValid = (group: string | null, groups?: ReadonlyMap<string, number>) =>
  group === null || (boundedText(group) && (groups === undefined || groups.has(group)))
const instant = (value: number) => Number.isSafeInteger(value) && value >= 0

function valid(snapshot: TunerPlanningSnapshot, candidate: NewTuner) {
  const { now, limit, slots, groups } = snapshot
  if (!instant(now) || !Number.isInteger(limit) || limit < 1 || limit > 16) return false
  if (
    slots.length > TUNER_POLICY_PLAN_LIMITS.slots ||
    !boundedText(candidate.channelId) ||
    !boundedText(candidate.sourceKey) ||
    !groupValid(candidate.group, groups)
  )
    return false
  if (
    groups &&
    (groups.size > TUNER_POLICY_PLAN_LIMITS.groups ||
      [...groups].some(
        ([key, count]) => !boundedText(key) || !Number.isInteger(count) || count < 1 || count > 16,
      ))
  )
    return false
  const keys = new Set<string>(),
    sources = new Set<string>()
  for (const slot of slots) {
    const source = JSON.stringify([slot.channelId, slot.sourceKey])
    if (
      !boundedText(slot.key) ||
      !boundedText(slot.channelId) ||
      !boundedText(slot.sourceKey) ||
      keys.has(slot.key) ||
      sources.has(source) ||
      !groupValid(slot.group, groups) ||
      !Number.isInteger(slot.viewers) ||
      slot.viewers < 0 ||
      slot.viewers > 256 ||
      !instant(slot.createdAt) ||
      typeof slot.protected !== 'boolean' ||
      typeof slot.closing !== 'boolean' ||
      (slot.releasesAt !== null && (!instant(slot.releasesAt) || slot.releasesAt <= now))
    )
      return false
    // A closing pipeline cannot promise the capture's planned end as cleanup time.
    if (slot.closing && slot.releasesAt !== null) return false
    if (same(slot, candidate) && slot.group !== candidate.group) return false
    keys.add(slot.key)
    sources.add(source)
  }
  return true
}

/**
 * The existing forecast ordering/sharing semantics with incremental occupancy
 * counts. Rebuilding all running slots at every boundary is needlessly costly
 * when thousands of episodes share a channel. Inputs have consistent source →
 * group assignments and bounded ids/times, checked by reserveForCaptures.
 */
function captureStarts(
  rows: PlannedCapture[],
  limit: number,
  now: number,
  groups?: ReadonlyMap<string, number>,
) {
  const pending = rows
    .filter((r) => r.endsAt > now)
    .sort(compareCapturePriority)
    .map((row) => ({
      row,
      key: JSON.stringify([row.sourceKey, row.channelId]),
      group: groups ? (row.group ?? null) : null,
    }))
  const started = new Map<string, number>(),
    active = new Set<string>()
  const occupied = new Map<string, { group: string | null; count: number }>()
  const groupUsed = new Map<string, number>()
  const ends = new Map<number, typeof pending>(),
    boundaries = new Set<number>([now])
  const start = (item: (typeof pending)[number], at: number) => {
    const slot = occupied.get(item.key)
    if (slot) slot.count++
    else {
      occupied.set(item.key, { group: item.group, count: 1 })
      if (item.group !== null) groupUsed.set(item.group, (groupUsed.get(item.group) ?? 0) + 1)
    }
    active.add(item.row.id)
    started.set(item.row.id, at)
  }
  for (const item of pending) {
    const list = ends.get(item.row.endsAt) ?? []
    list.push(item)
    ends.set(item.row.endsAt, list)
    boundaries.add(Math.max(now, item.row.startsAt))
    boundaries.add(item.row.endsAt)
    if (item.row.active) start(item, now)
  }
  for (const at of [...boundaries].sort((a, b) => a - b)) {
    for (const item of ends.get(at) ?? [])
      if (active.delete(item.row.id)) {
        const slot = occupied.get(item.key)!
        if (--slot.count === 0) {
          occupied.delete(item.key)
          if (slot.group !== null) groupUsed.set(slot.group, groupUsed.get(slot.group)! - 1)
        }
      }
    for (const item of pending) {
      const row = item.row
      if (started.has(row.id) || row.startsAt > at || row.endsAt <= at) continue
      if (!occupied.has(item.key)) {
        if (occupied.size >= limit) continue
        if (item.group !== null && (groupUsed.get(item.group) ?? 0) >= groups!.get(item.group)!)
          continue
      }
      // No second pass is needed: a later admission cannot free a tuner or
      // create a sharing opportunity for an earlier capacity-blocked source.
      start(item, at)
    }
  }
  return started
}

/**
 * Keep headroom only when this independent live slot worsens an eligible
 * imminent capture's start. Existing occupancy and active captures are kept;
 * an already impossible capture is not a reason to block useful live TV.
 * The caller selects the lead window and applies all owner/guide/source gates.
 */
export function reserveForCaptures(
  snapshot: TunerPlanningSnapshot,
  captures: readonly PlannedCapture[],
  candidate: NewTuner,
): ReservationDecision {
  if (!valid(snapshot, candidate) || captures.length > TUNER_POLICY_PLAN_LIMITS.captures)
    return { kind: 'incomplete' }
  const ids = new Set<string>()
  const assignments = new Map(
    snapshot.slots.map((s) => [JSON.stringify([s.channelId, s.sourceKey]), s.group]),
  )
  for (const capture of captures) {
    const key = JSON.stringify([capture.channelId, capture.sourceKey]),
      group = capture.group ?? null
    if (
      !boundedText(capture.id) ||
      ids.has(capture.id) ||
      !boundedText(capture.channelId) ||
      !boundedText(capture.sourceKey) ||
      !groupValid(group, snapshot.groups) ||
      !instant(capture.startsAt) ||
      !instant(capture.endsAt) ||
      capture.endsAt <= capture.startsAt ||
      !instant(capture.createdAt) ||
      !Number.isInteger(capture.priority) ||
      capture.priority < 0 ||
      capture.priority > 100 ||
      typeof capture.active !== 'boolean' ||
      (assignments.has(key) && assignments.get(key) !== group)
    )
      return { kind: 'incomplete' }
    ids.add(capture.id)
    assignments.set(key, group)
  }
  const candidateKey = JSON.stringify([candidate.channelId, candidate.sourceKey])
  if (assignments.has(candidateKey) && assignments.get(candidateKey) !== candidate.group)
    return { kind: 'incomplete' }
  if (snapshot.slots.some((slot) => same(slot, candidate))) return { kind: 'allow' }
  if (!captures.length) return { kind: 'allow' }
  const end = Math.max(snapshot.now + 1, ...captures.map((c) => c.endsAt))
  const occupied: PlannedCapture[] = snapshot.slots.map((slot, n) => ({
    // Input ids reject NUL, so internal occupancy cannot collide with a capture.
    id: `\0occupied:${n}`,
    channelId: slot.channelId,
    sourceKey: slot.sourceKey,
    startsAt: snapshot.now,
    endsAt: slot.releasesAt ?? end,
    createdAt: slot.createdAt,
    priority: 100,
    active: true,
    group: slot.group,
  }))
  const extra: PlannedCapture = {
    id: '\0candidate',
    ...candidate,
    startsAt: snapshot.now,
    endsAt: end,
    createdAt: snapshot.now,
    priority: 100,
    active: true,
  }
  const original = captureStarts(
    [...captures, ...occupied],
    snapshot.limit,
    snapshot.now,
    snapshot.groups,
  )
  const proposed = captureStarts(
    [...captures, ...occupied, extra],
    snapshot.limit,
    snapshot.now,
    snapshot.groups,
  )
  let worsened = 0
  for (const capture of captures) {
    if (capture.active || capture.endsAt <= snapshot.now) continue
    const before = original.get(capture.id) ?? null,
      after = proposed.get(capture.id) ?? null
    if (before !== null && (after === null || after > before)) worsened++
  }
  return worsened ? { kind: 'reserve', worsened } : { kind: 'allow' }
}

/**
 * Minimal sufficient live-only victims for one authorised due capture.
 * First await relevant closing slots; they may avoid any interruption.
 * Protected captures/pending admissions are never victims. If even every
 * eligible victim cannot provide enough room, return no victims at all.
 */
export function captureTunerPlan(
  snapshot: TunerPlanningSnapshot,
  candidate: NewTuner,
): CaptureTunerDecision {
  if (!valid(snapshot, candidate)) return { kind: 'incomplete' }
  const existing = snapshot.slots.find((s) => same(s, candidate))
  if (existing) return existing.closing ? { kind: 'wait', keys: [existing.key] } : { kind: 'share' }
  const globalNeed = Math.max(0, snapshot.slots.length - snapshot.limit + 1)
  const groupNeed =
    snapshot.groups !== undefined && candidate.group !== null
      ? Math.max(
          0,
          snapshot.slots.filter((s) => s.group === candidate.group).length -
            snapshot.groups.get(candidate.group)! +
            1,
        )
      : 0
  if (!globalNeed && !groupNeed) return { kind: 'available' }
  const closing = snapshot.slots.filter(
    (s) => s.closing && (globalNeed > 0 || (groupNeed > 0 && s.group === candidate.group)),
  )
  if (closing.length) return { kind: 'wait', keys: closing.map((s) => s.key).sort() }
  const preference = (a: OccupiedTuner, b: OccupiedTuner) =>
    a.viewers - b.viewers ||
    a.createdAt - b.createdAt ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  const eligible = snapshot.slots.filter((s) => !s.protected && !s.closing).sort(preference)
  const grouped = groupNeed
    ? eligible.filter((s) => s.group === candidate.group).slice(0, groupNeed)
    : []
  if (grouped.length < groupNeed) return { kind: 'protected' }
  const chosen = new Set(grouped.map((s) => s.key))
  for (const slot of eligible) {
    if (chosen.size >= Math.max(globalNeed, groupNeed)) break
    chosen.add(slot.key)
  }
  if (chosen.size < Math.max(globalNeed, groupNeed)) return { kind: 'protected' }
  const victims = eligible.filter((s) => chosen.has(s.key))
  return {
    kind: 'preempt',
    keys: victims.map((s) => s.key),
    viewers: victims.reduce((total, s) => total + s.viewers, 0),
  }
}
