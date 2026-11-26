import type {
  JellyfinLimit,
  LibraryScopePlan,
  MigrationUserPolicy,
  RatingTranslation,
  UserDecision,
  UserWarning,
} from '../lib/jellyfin-migration.ts'
import { digest, type Row, type Store } from './store.ts'

export type ConsentFacts = {
  kind: UserDecision['kind']
  target: unknown
  translation: RatingTranslation
  scope: LibraryScopePlan | null
  warnings: UserWarning[]
}

export const POLICY_SOURCE_FIELDS = {
  contentDownloading: 'EnableContentDownloading',
  hidden: 'IsHidden',
  liveTvAccess: 'EnableLiveTvAccess',
  liveTvManagement: 'EnableLiveTvManagement',
  mediaPlayback: 'EnableMediaPlayback',
  remoteAccess: 'EnableRemoteAccess',
} as const
export type PolicyKey = keyof typeof POLICY_SOURCE_FIELDS
export type PolicyFlag = 'on' | 'off' | 'unknown'
export type PolicyFlags = Record<PolicyKey, PolicyFlag>
const POLICY_KEYS = Object.keys(POLICY_SOURCE_FIELDS).sort() as PolicyKey[]

export type PolicyEvidence = 'read' | 'legacy' | 'legacy-blocked'

export const LEGACY_POLICY_PROBLEM =
  'Lantern did not read this person’s Jellyfin playback, live TV, recording and remote limits. Cancel this move and start a new one so Lantern reads Jellyfin again.'

export const POLICY_GAP_LIMIT =
  'Some Jellyfin limits were not kept or could not be read; this move does not finish retiring Jellyfin until each listed person is resolved.'

const READY_STATES = ['inventory', 'review']

export function readPolicyFlags(policy: Record<string, unknown>): PolicyFlags {
  const flags = {} as PolicyFlags
  for (const key of POLICY_KEYS) {
    const value = policy[POLICY_SOURCE_FIELDS[key]]
    flags[key] = value === true ? 'on' : value === false ? 'off' : 'unknown'
  }
  return flags
}

export const serializeFlags = (flags: PolicyFlags) =>
  JSON.stringify(Object.fromEntries(POLICY_KEYS.map((key) => [key, flags[key]])))

export function flagsOf(user: Row): PolicyFlags | null {
  if (typeof user.policy_flags !== 'string') return null
  const stored = JSON.parse(user.policy_flags) as Partial<PolicyFlags>
  const flags = {} as PolicyFlags
  for (const key of POLICY_KEYS)
    flags[key] = stored[key] === 'on' || stored[key] === 'off' ? stored[key] : 'unknown'
  return flags
}

export function policyEvidence(migration: Row): PolicyEvidence {
  if (migration.policy_read === 1) return 'read'
  return READY_STATES.includes(migration.state) ? 'legacy-blocked' : 'legacy'
}

export const storedUnsupported = (unsupported: string[], evidence: 'read' | 'legacy') =>
  evidence === 'read' ? unsupported.filter((entry) => entry !== 'playback') : unsupported

export function createdOff(user: Row) {
  const flags = flagsOf(user)
  return !!user.disabled || (!!flags && flags.mediaPlayback !== 'on')
}

function effectiveRecording(store: Store, profileId: string) {
  const row = store.one(
    'SELECT p.can_record profile_can_record,a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
    profileId,
  )
  return !!row && !!row.profile_can_record && !!row.account_can_record
}

const notKept = (flag: PolicyFlag, off: UserWarning, unread: UserWarning) =>
  flag === 'off' ? [off] : flag === 'unknown' ? [unread] : []

export function policyWarnings(store: Store, user: Row, decision: UserDecision): UserWarning[] {
  const flags = flagsOf(user)
  if (!flags || decision.kind === 'skip') return []
  const warnings: UserWarning[] = []
  if (decision.kind === 'profile') {
    warnings.push(...notKept(flags.mediaPlayback, 'playback-not-kept', 'playback-unread'))
    if (effectiveRecording(store, decision.profileId))
      warnings.push(...notKept(flags.liveTvManagement, 'recording-not-kept', 'recording-unread'))
  } else if (!user.disabled && flags.mediaPlayback !== 'on')
    warnings.push(
      flags.mediaPlayback === 'off' ? 'created-off-playback' : 'created-off-playback-unread',
    )
  warnings.push(...notKept(flags.liveTvAccess, 'live-tv-not-kept', 'live-tv-unread'))
  warnings.push(...notKept(flags.remoteAccess, 'remote-not-kept', 'remote-unread'))
  return warnings
}

export function consentBasis(user: Row, basis: ConsentFacts) {
  return digest(
    JSON.stringify({
      source: [
        user.source_user_id,
        !!user.administrator,
        !!user.disabled,
        user.max_rating ?? null,
        user.max_sub_rating ?? null,
        !!user.rating_invalid,
        user.block_unrated ?? '[]',
        !!user.policy_known,
        !!user.all_libraries,
        user.libraries ?? '[]',
        user.unsupported_policy ?? '[]',
        user.policy_flags ?? null,
      ],
      decision: basis.kind,
      target: basis.target,
      translation: basis.translation,
      scope: basis.scope
        ? [basis.scope.mode, basis.scope.outcome, basis.scope.libraries, basis.scope.narrowed]
        : null,
      warnings: [...basis.warnings].sort(),
    }),
  )
}

export function householdFacts(store: Store, accountId: string) {
  const row = store.one('SELECT id,age_limit,disabled FROM accounts WHERE id=?', accountId)
  return row ? [row.id, row.age_limit ?? null, !!row.disabled] : null
}

export function targetFacts(store: Store, profileId: string) {
  const row = store.one(
    `SELECT p.id,p.age_limit,p.can_record,p.disabled,a.age_limit account_age_limit,a.can_record account_can_record,a.disabled account_disabled
     FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
    profileId,
  )
  return row
    ? [
        row.id,
        row.age_limit ?? null,
        row.account_age_limit ?? null,
        !!row.can_record && !!row.account_can_record,
        !!row.disabled || !!row.account_disabled,
      ]
    : null
}

export function consentCovers(
  store: Store,
  migrationId: string,
  serverId: string,
  user: Row,
  profileId: string,
  basis: string,
  needs: UserWarning[],
) {
  return store
    .all(
      `SELECT u.consent FROM jellyfin_migration_users u JOIN jellyfin_migrations m ON m.id=u.migration_id
       WHERE m.server_id=? AND u.source_user_id=? AND u.native_profile_id=? AND u.outcome='applied'
         AND u.consent IS NOT NULL AND u.migration_id<>?`,
      serverId,
      user.source_user_id,
      profileId,
      migrationId,
    )
    .some((row) => {
      const consent = JSON.parse(row.consent) as { waived?: unknown; basis?: unknown }
      const waived = Array.isArray(consent.waived) ? consent.waived : []
      return consent.basis === basis && needs.every((need) => waived.includes(need))
    })
}

const limitFlag: [JellyfinLimit, PolicyKey][] = [
  ['playback', 'mediaPlayback'],
  ['live-tv', 'liveTvAccess'],
  ['remote', 'remoteAccess'],
]

export function personPolicy(store: Store, user: Row, decision: UserDecision): MigrationUserPolicy {
  if (user.outcome === 'applied' && typeof user.policy_disposition === 'string')
    return JSON.parse(user.policy_disposition) as MigrationUserPolicy
  return userPolicy(store, user, decision)
}

export function userPolicy(store: Store, user: Row, decision: UserDecision): MigrationUserPolicy {
  const flags = flagsOf(user)
  const unsupported = JSON.parse(user.unsupported_policy || '[]') as string[]
  if (!flags)
    return { evidence: 'legacy', kept: [], notKept: [], unread: [], createdOff: false }
  const kept: JellyfinLimit[] = ['downloads', 'listing']
  const lost: JellyfinLimit[] = []
  const unread: JellyfinLimit[] = []
  const existing = decision.kind === 'profile'
  const off = !existing && decision.kind !== 'skip' && createdOff(user)
  if (user.disabled) (existing ? lost : kept).push('disabled')
  for (const [limit, key] of limitFlag) {
    const flag = flags[key]
    if (flag === 'on') continue
    if (limit === 'playback' && off) kept.push(limit)
    else (flag === 'off' ? lost : unread).push(limit)
  }
  const management = flags.liveTvManagement
  if (management !== 'on') {
    if (existing && effectiveRecording(store, decision.profileId))
      (management === 'off' ? lost : unread).push('recording')
    else kept.push('recording')
  }
  if (unsupported.some((entry) => entry === 'tags' || entry === 'schedule'))
    lost.push('tags-schedule')
  return { evidence: 'read', kept: kept.sort(), notKept: lost, unread, createdOff: off }
}
