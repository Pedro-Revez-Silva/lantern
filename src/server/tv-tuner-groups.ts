import { fail, type Store } from './store.ts'
import type { TvTunerGroups } from '../lib/types.ts'

// Provider tuner-group budgets (LANTERN_IPTV_TUNER_GROUPS). See docs/tuner-groups.md.
//
// A group is an operator-declared set of exact HTTP(S) origins with its own
// logical-channel budget. Only the origin of a channel's ORIGINAL configured
// playlist address assigns its group; redirects, playlist resources, display
// groups, names and client parameters never do. Unmatched channels use the
// global limit only. Absent configuration keeps every fingerprint unchanged.

export const TUNER_GROUP_LIMITS = {
  bytes: 16384,
  groups: 16,
  origins: 16,
  tuners: 16,
  name: 80,
  originLength: 512,
} as const
export type TunerGroup = { id: string; name: string; origins: string[]; tuners: number }
export type TunerGroupPolicy = {
  groups: TunerGroup[]
  byId: Map<string, TunerGroup>
  byOrigin: Map<string, TunerGroup>
}
/** The result of reading the setting: absent, a valid policy, or a safe error. */
export type TunerGroupState =
  | { state: 'not-configured' }
  | { state: 'configured'; policy: TunerGroupPolicy }
  | { state: 'invalid'; reason: string }

const keys = ['id', 'name', 'origins', 'tuners'] as const
const idPattern = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
// eslint-disable-next-line no-control-regex
const control = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

class Invalid extends Error {}
const invalid = (reason: string): never => {
  throw new Invalid(reason)
}
/** Canonical origin, or a safe error naming only the position of the entry. */
function canonicalOrigin(value: unknown, where: string) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > TUNER_GROUP_LIMITS.originLength ||
    /[\s?#@\\]/.test(value) ||
    control.test(value)
  )
    invalid(`${where} must be an exact HTTP(S) origin`)
  let url: URL
  try {
    url = new URL(value as string)
  } catch {
    return invalid(`${where} must be an exact HTTP(S) origin`)
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !url.hostname ||
    url.origin === 'null' ||
    // A trailing path, even "/", is accepted only as the root of the origin.
    !/^https?:\/\/[^/]+\/?$/i.test(value as string)
  )
    invalid(`${where} must be an exact HTTP(S) origin`)
  return url.origin
}
/**
 * Strict parser. Never echoes input: errors identify the failing position and
 * rule only, because origins may name private provider hosts.
 */
export function parseTunerGroups(raw: string | undefined | null): TunerGroupState {
  if (raw == null || raw.trim() === '') return { state: 'not-configured' }
  try {
    if (Buffer.byteLength(raw, 'utf8') > TUNER_GROUP_LIMITS.bytes)
      invalid(`the setting exceeds ${TUNER_GROUP_LIMITS.bytes} bytes`)
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      return invalid('the setting is not valid JSON')
    }
    if (!Array.isArray(value) || !value.length || value.length > TUNER_GROUP_LIMITS.groups)
      invalid(`the setting must be an array of 1 to ${TUNER_GROUP_LIMITS.groups} groups`)
    const groups: TunerGroup[] = [],
      byId = new Map<string, TunerGroup>(),
      byOrigin = new Map<string, TunerGroup>()
    ;(value as unknown[]).forEach((entry, index) => {
      const where = `group ${index + 1}`
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        invalid(`${where} must be an object`)
      const record = entry as Record<string, unknown>
      if (Object.getPrototypeOf(record) !== Object.prototype) invalid(`${where} must be an object`)
      const names = Object.keys(record)
      if (names.length !== keys.length || !keys.every((k) => Object.hasOwn(record, k)))
        invalid(`${where} must contain exactly id, name, origins and tuners`)
      const { id, name, origins, tuners } = record
      if (typeof id !== 'string' || !idPattern.test(id))
        invalid(`${where} id must be 1-32 lowercase letters, digits or inner hyphens`)
      if (byId.has(id as string)) invalid(`${where} id duplicates another group`)
      if (
        typeof name !== 'string' ||
        !name.trim() ||
        name !== name.trim() ||
        name.length > TUNER_GROUP_LIMITS.name ||
        control.test(name)
      )
        invalid(`${where} name must be 1-${TUNER_GROUP_LIMITS.name} printable characters`)
      if (
        typeof tuners !== 'number' ||
        !Number.isInteger(tuners) ||
        tuners < 1 ||
        tuners > TUNER_GROUP_LIMITS.tuners
      )
        invalid(`${where} tuners must be an integer from 1 to ${TUNER_GROUP_LIMITS.tuners}`)
      if (!Array.isArray(origins) || !origins.length || origins.length > TUNER_GROUP_LIMITS.origins)
        invalid(`${where} origins must list 1 to ${TUNER_GROUP_LIMITS.origins} origins`)
      const group: TunerGroup = {
        id: id as string,
        name: name as string,
        tuners: tuners as number,
        origins: [],
      }
      ;(origins as unknown[]).forEach((origin, n) => {
        const canonical = canonicalOrigin(origin, `${where} origin ${n + 1}`)
        if (byOrigin.has(canonical))
          invalid(`${where} origin ${n + 1} is already assigned to a group`)
        byOrigin.set(canonical, group)
        group.origins.push(canonical)
      })
      byId.set(group.id, group)
      groups.push(group)
    })
    return { state: 'configured', policy: { groups, byId, byOrigin } }
  } catch (error) {
    if (error instanceof Invalid) return { state: 'invalid', reason: error.message }
    throw error
  }
}

const cache = new WeakMap<Store, { raw: string | undefined; result: TunerGroupState }>()
/** Current setting, parsed once per distinct raw value. Never throws. */
export function tunerGroupState(store: Store): TunerGroupState {
  const raw = store.options.iptvTunerGroups,
    cached = cache.get(store)
  if (cached && cached.raw === raw) return cached.result
  const result = parseTunerGroups(raw)
  cache.set(store, { raw, result })
  return result
}
export const invalidTunerGroupsMessage =
  'Live TV tuner groups are misconfigured. An administrator must correct LANTERN_IPTV_TUNER_GROUPS and restart Lantern.'
/** The valid policy, null when unconfigured; an invalid setting fails with 503. */
export function tunerGroupPolicy(store: Store): TunerGroupPolicy | null {
  const current = tunerGroupState(store)
  if (current.state === 'invalid') return fail(503, invalidTunerGroupsMessage)
  return current.state === 'configured' ? current.policy : null
}
/**
 * Group of an original configured channel address. Null means the documented
 * fallback (global limit only) or an unconfigured setting.
 */
export function assignTunerGroup(policy: TunerGroupPolicy | null, address: string | undefined) {
  if (!policy || !address) return null
  let origin: string
  try {
    origin = new URL(address).origin
  } catch {
    return null
  }
  return policy.byOrigin.get(origin)?.id ?? null
}
/**
 * Fingerprint component for live/DVR source bindings. Absent configuration and
 * unmatched (fallback) channels contribute nothing, so existing bindings stay
 * byte-for-byte identical. Only group identity is bound: budgets and display
 * names never change a source. An invalid setting yields one fixed value that
 * matches no admitted binding, so existing leases and tokens are revoked.
 */
export function tunerGroupFingerprint(store: Store, address: string | undefined) {
  const current = tunerGroupState(store)
  if (current.state === 'not-configured') return ''
  if (current.state === 'invalid') return ':tuner-group=invalid'
  const group = assignTunerGroup(current.policy, address)
  return group == null ? '' : `:tuner-group=${group}`
}
/** Safe administrator status. No origins, addresses, source keys or raw values. */
export function tunerGroupStatus(
  store: Store,
  used: ReadonlyMap<string | null, number>,
): TvTunerGroups {
  const current = tunerGroupState(store)
  if (current.state === 'invalid')
    return {
      state: 'invalid',
      error: `${invalidTunerGroupsMessage} Problem: ${current.reason}.`,
      groups: [],
      fallbackUsed: [...used.values()].reduce((n, v) => n + v, 0),
    }
  if (current.state === 'not-configured')
    return {
      state: 'not-configured',
      error: null,
      groups: [],
      fallbackUsed: [...used.values()].reduce((n, v) => n + v, 0),
    }
  const known = new Set(current.policy.byId.keys())
  return {
    state: 'configured',
    error: null,
    groups: current.policy.groups.map((g) => ({
      id: g.id,
      name: g.name,
      limit: g.tuners,
      used: used.get(g.id) ?? 0,
    })),
    // Slots admitted under a group that no longer exists still occupy the global
    // limit until released; they are reported with the unmatched fallback.
    fallbackUsed: [...used].reduce((n, [k, v]) => (k == null || !known.has(k) ? n + v : n), 0),
  }
}
