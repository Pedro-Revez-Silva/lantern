import type { Profile } from '../lib/types.ts'
import {
  CREATE_BLOCKED_TEXT,
  type SeerrHouseholdChoice,
  type SeerrNewTarget,
  type SeerrTargetPreview,
  type SeerrUserDecision,
} from '../lib/seerr-migration.ts'
import { id, type Row, type Store } from './store.ts'
import { bindExternalIdentity, lookupExternalIdentity } from './external-identities.ts'
import { identityEvent } from './sessions.ts'
import { consolidatedTitleIds } from './title-consolidation.ts'

const PROFILE_LIMIT = 12
const USERNAME = /^[a-z0-9][a-z0-9._@-]{2,99}$/
const SENTINEL_PREFIX = 'seerr-migration-pending:'
const SOURCE_PREFIX = 'seerr:'

export const normalUsername = (value: string) => value.normalize('NFKC').trim().toLowerCase()

export const isNewTarget = (decision: SeerrUserDecision): decision is SeerrNewTarget =>
  decision.kind === 'new-household' || decision.kind === 'new-profile'

const tablePresent = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)

function earlierLink(store: Store, instance: string, user: Row) {
  return lookupExternalIdentity(store, {
    source: 'seerr',
    serverId: instance,
    kind: 'user',
    externalId: String(user.source_user_id),
  })
}

export function createBlocked(store: Store, instance: string, user: Row): string | null {
  if (earlierLink(store, instance, user)) return CREATE_BLOCKED_TEXT.linked
  if (user.kind === 'jellyfin' || user.jellyfin_user_id) return CREATE_BLOCKED_TEXT.jellyfin
  if (user.kind !== 'local') return CREATE_BLOCKED_TEXT.other
  return null
}

const enabledProfiles = (store: Store, accountId: string) =>
  Number(
    store.one('SELECT COUNT(*) n FROM profiles WHERE account_id=? AND disabled=0', accountId)!.n,
  )

function liveHousehold(store: Store, accountId: string) {
  return store.one(
    "SELECT * FROM accounts WHERE id=? AND id<>'demo-household' AND disabled=0",
    accountId,
  )
}

function accountLibraries(store: Store, accountId: string): string[] | null {
  if (!tablePresent(store, 'library_access_scopes')) return null
  const row = store.one(
    "SELECT libraries FROM library_access_scopes WHERE subject='account' AND subject_id=? AND libraries IS NOT NULL",
    accountId,
  )
  if (!row) return null
  const parsed = JSON.parse(row.libraries)
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
}

export function householdChoices(store: Store): SeerrHouseholdChoice[] {
  return store
    .all("SELECT * FROM accounts WHERE id<>'demo-household' AND disabled=0 ORDER BY name,rowid")
    .map((a) => ({
      accountId: a.id,
      name: a.name,
      ageLimit: a.age_limit ?? null,
      canRequest: !!a.can_request,
      enabledProfiles: enabledProfiles(store, a.id),
      librariesLimited: accountLibraries(store, a.id) !== null,
    }))
}

export function newTargetProblem(
  store: Store,
  instance: string,
  users: Row[],
  user: Row,
  decision: SeerrNewTarget,
): string | null {
  const blocked = createBlocked(store, instance, user)
  if (blocked) return blocked
  const others = users
    .filter((u) => String(u.source_user_id) !== String(user.source_user_id))
    .map((u) => JSON.parse(u.decision) as SeerrUserDecision)
  if (decision.kind === 'new-household') {
    const username = normalUsername(decision.username)
    const name = decision.name.trim()
    if (!USERNAME.test(username))
      return 'Choose a Lantern username of 3–100 letters, digits or . _ @ -'
    if (!name || name.length > 80) return 'Give the new household a name.'
    if (store.one('SELECT 1 FROM accounts WHERE username=?', username))
      return 'That Lantern username already exists. Choose another one.'
    if (others.some((o) => o.kind === 'new-household' && normalUsername(o.username) === username))
      return 'Two people would get the same Lantern username.'
    return null
  }
  const name = decision.name.trim()
  const account = liveHousehold(store, decision.accountId)
  if (!account) return 'That household is not available.'
  if (!name || name.length > 40) return 'Give the new profile a name.'
  if (
    account.age_limit != null &&
    decision.ageLimit != null &&
    decision.ageLimit > account.age_limit
  )
    return 'A profile cannot exceed the household age limit.'
  const planned = others.filter(
    (o) => o.kind === 'new-profile' && o.accountId === decision.accountId,
  ).length
  if (enabledProfiles(store, account.id) + planned + 1 > PROFILE_LIMIT)
    return `That household would have more than ${PROFILE_LIMIT} enabled profiles.`
  return null
}

export function targetBasis(store: Store, decision: SeerrNewTarget) {
  if (decision.kind === 'new-household')
    return JSON.stringify([
      'new-household',
      normalUsername(decision.username),
      !!store.one('SELECT 1 FROM accounts WHERE username=?', normalUsername(decision.username)),
    ])
  const account = store.one('SELECT * FROM accounts WHERE id=?', decision.accountId)
  return JSON.stringify([
    'new-profile',
    decision.accountId,
    account
      ? [
          account.age_limit,
          account.can_request,
          account.can_record,
          account.disabled,
          enabledProfiles(store, account.id),
          accountLibraries(store, account.id),
        ]
      : null,
  ])
}

const ageWithin = (ceiling: number | null, own: number | null) =>
  ceiling == null ? own : own == null ? ceiling : Math.min(ceiling, own)

export function plannedProfile(store: Store, decision: SeerrNewTarget): Profile {
  const account =
    decision.kind === 'new-profile'
      ? store.one('SELECT * FROM accounts WHERE id=?', decision.accountId)
      : null
  return {
    id: '',
    accountId: account?.id ?? '',
    accountName: account?.name ?? decision.name.trim(),
    name: decision.name.trim(),
    avatar: 'sage',
    ageLimit: ageWithin(account?.age_limit ?? null, decision.ageLimit),
    canRequest: false,
    canRecord: false,
    locked: false,
    isManager: decision.kind === 'new-household',
  }
}

export function plannedTitleHidden(store: Store, decision: SeerrNewTarget, titleId: string) {
  if (consolidatedTitleIds(store).has(titleId)) return true
  if (decision.kind === 'new-household') return false
  const allowed = accountLibraries(store, decision.accountId)
  if (allowed === null) return false
  const files = store.all('SELECT library_id FROM files WHERE title_id=?', titleId)
  return files.length > 0 && !files.some((f) => allowed.includes(f.library_id))
}

export function targetPreview(
  store: Store,
  decision: SeerrUserDecision,
  profile: Profile | null,
): SeerrTargetPreview | null {
  if (decision.kind === 'skip') return null
  if (decision.kind === 'profile')
    return profile
      ? {
          kind: 'profile',
          householdName: profile.accountName,
          profileName: profile.name,
          username: null,
          ageLimit: profile.ageLimit,
          access: profile.canRequest ? 'requests' : 'history-only',
        }
      : null
  const planned = plannedProfile(store, decision)
  return {
    kind: decision.kind,
    householdName: planned.accountName,
    profileName: planned.name,
    username: decision.kind === 'new-household' ? normalUsername(decision.username) : null,
    ageLimit: planned.ageLimit,
    access: 'history-only',
  }
}

export function createdProfile(store: Store, migrationId: string, sourceUserId: string) {
  return (
    (store.one(
      'SELECT profile_id FROM seerr_migration_created WHERE migration_id=? AND source_user_id=?',
      migrationId,
      sourceUserId,
    )?.profile_id as string | undefined) ?? null
  )
}

export function createTarget(
  store: Store,
  migration: Row,
  user: Row,
  decision: SeerrNewTarget,
  now: number,
) {
  const instance = migration.instance_id as string
  const sourceUserId = String(user.source_user_id)
  const actor = (migration.confirmed_by as string | null) ?? null
  const profileId = id()
  let accountId: string
  if (decision.kind === 'new-profile') {
    accountId = decision.accountId
    store.run(
      `INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,can_record,is_manager,disabled)
       VALUES (?,?,?,'sage',?,0,0,0,0)`,
      profileId,
      accountId,
      decision.name.trim(),
      decision.ageLimit,
    )
  } else {
    accountId = id()
    const sentinel = `${SENTINEL_PREFIX}${id()}`
    store.run(
      `INSERT INTO accounts (id,username,name,password,is_admin,can_request,can_record,disabled,age_limit,external_id)
       VALUES (?,?,?,?,0,0,0,0,?,?)`,
      accountId,
      normalUsername(decision.username),
      decision.name.trim(),
      sentinel,
      decision.ageLimit,
      `seerr-migration:${instance}:${sourceUserId}`,
    )
    store.run(
      `INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,can_record,is_manager,disabled)
       VALUES (?,?,?,'amber',NULL,0,0,1,0)`,
      profileId,
      accountId,
      decision.name.trim(),
    )
    store.run(
      `INSERT INTO seerr_migration_activations (account_id,profile_id,instance_id,source_user_id,source_name,sentinel,migration_id,created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      accountId,
      profileId,
      instance,
      sourceUserId,
      user.name,
      sentinel,
      migration.id,
      now,
    )
  }
  bindExternalIdentity(store, {
    source: 'seerr',
    serverId: instance,
    kind: 'user',
    externalId: sourceUserId,
    nativeId: profileId,
  })
  store.run(
    'INSERT INTO seerr_migration_created (migration_id,source_user_id,kind,account_id,profile_id,created_at) VALUES (?,?,?,?,?,?)',
    migration.id,
    sourceUserId,
    decision.kind,
    accountId,
    profileId,
    now,
  )
  identityEvent(
    store,
    accountId,
    actor,
    decision.kind === 'new-household' ? 'migration-account-created' : 'migration-profile-created',
    decision.kind === 'new-household' ? accountId : profileId,
    { source: 'seerr', sourceName: user.name },
  )
  return profileId
}

const WAITING = 'a.password=v.sentinel AND a.disabled=0'

export function seerrWaitingHousehold(store: Store, accountId: string): Row | null {
  if (!tablePresent(store, 'seerr_migration_activations')) return null
  const row = store.one(
    `SELECT v.*,a.username,a.password FROM seerr_migration_activations v JOIN accounts a ON a.id=v.account_id
     JOIN profiles p ON p.id=v.profile_id AND p.account_id=a.id AND p.disabled=0
     WHERE a.id=? AND a.id<>'demo-household' AND ${WAITING}`,
    accountId,
  )
  if (!row || !String(row.sentinel).startsWith(SENTINEL_PREFIX)) return null
  const bound = lookupExternalIdentity(store, {
    source: 'seerr',
    serverId: row.instance_id,
    kind: 'user',
    externalId: row.source_user_id,
  })
  if (bound?.nativeId !== row.profile_id) return null
  return {
    account_id: row.account_id,
    profile_id: row.profile_id,
    server_id: `${SOURCE_PREFIX}${row.instance_id}`,
    source_user_id: row.source_user_id,
    sentinel: row.sentinel,
    username: row.username,
    password: row.password,
  }
}

export function seerrHouseholdRows(store: Store) {
  if (!tablePresent(store, 'seerr_migration_activations')) return []
  return store.all(
    `SELECT v.*,a.name account_name,a.username,(${WAITING}) waiting FROM seerr_migration_activations v
     JOIN accounts a ON a.id=v.account_id ORDER BY v.created_at DESC,a.name`,
  )
}
