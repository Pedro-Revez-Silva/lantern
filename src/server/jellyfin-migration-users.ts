import type { Profile } from '../lib/types.ts'
import {
  ACKNOWLEDGED_WARNINGS,
  type LibraryScopePlan,
  type MigrationActivation,
  type NativeProfileChoice,
  type RatingTranslation,
  type UserDecision,
  type UserWarning,
} from '../lib/jellyfin-migration.ts'
import { Store, checkPassword, digest, fail, hashPassword, id, type Row } from './store.ts'
import { identityEvent } from './sessions.ts'
import {
  bindExternalIdentity,
  externalIdentitiesForNative,
  lookupExternalIdentity,
} from './external-identities.ts'
import { jellyfinConfiguration } from './jellyfin-source.ts'
import { verifySourceCredential } from './jellyfin-migration-source.ts'
import { jellyfinMigrationSchemaPresent } from './jellyfin-migration-store.ts'
import { identityProviderSignInRoutes } from './identity-provider.ts'
import { WAITING_FOR_FIRST_SIGN_IN, liveSetupInvitations } from './account-setup.ts'
import type { JellyfinMapping } from './jellyfin-source.ts'
import { planLibraryScope, translateRating } from './jellyfin-migration-access.ts'
import { ADMINISTRATOR_SCOPE, scopeOf, writeScope } from './library-access.ts'
import {
  LEGACY_POLICY_PROBLEM,
  consentBasis,
  consentCovers,
  createdOff,
  householdFacts,
  policyWarnings,
  targetFacts,
  type PolicyEvidence,
} from './jellyfin-migration-policy.ts'

export const userRef = (serverId: string, userId: string) =>
  digest(`jellyfin-migration-user:${serverId}:${userId}`).slice(0, 32)

export const normalUsername = (value: string) => value.normalize('NFKC').trim().toLowerCase()
const USERNAME = /^[a-z0-9][a-z0-9._@-]{2,99}$/

export function profileRow(store: Store, profileId: string) {
  return store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.disabled account_disabled,a.id account_id
     FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
    profileId,
  )
}
export const effectiveAge = (row: Row): number | null =>
  row.account_age_limit == null
    ? row.age_limit
    : row.age_limit == null
      ? row.account_age_limit
      : Math.min(row.age_limit, row.account_age_limit)

export function profileChoices(store: Store, serverId: string | null): NativeProfileChoice[] {
  return store
    .all(
      `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.disabled account_disabled
       FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE a.id<>'demo-household' ORDER BY a.name,p.rowid`,
    )
    .map((p) => ({
      profileId: p.id,
      name: p.name,
      accountId: p.account_id,
      accountName: p.account_name,
      ageLimit: effectiveAge(p),
      disabled: !!p.disabled || !!p.account_disabled,
      mapped:
        !!serverId &&
        externalIdentitiesForNative(store, {
          source: 'jellyfin',
          serverId,
          kind: 'user',
          nativeId: p.id,
        }).length > 0,
    }))
}

export function householdChoices(store: Store) {
  return store
    .all(
      "SELECT id,name,age_limit FROM accounts WHERE id<>'demo-household' AND disabled=0 ORDER BY name,rowid",
    )
    .map((a) => ({ accountId: a.id, name: a.name, ageLimit: a.age_limit }))
}

export type DecisionCheck = {
  warnings: UserWarning[]
  problem: string | null
  target: { profileId: string | null; profileName: string; accountName: string } | null
  translation: RatingTranslation
  scope: LibraryScopePlan | null
  consent?: { waived: UserWarning[]; basis: string } | null
}

export type AccessContext = {
  migrationId: string
  mappings: JellyfinMapping[]
  policy?: PolicyEvidence
}

export const scopeSourceRef = (serverId: string, userId: string) => `jellyfin:${serverId}:${userId}`

const UNTRANSLATABLE_NEW =
  'Map this person to an existing Lantern profile that has an age limit, or leave them out.'
const ADMINISTRATOR_TARGET = `${ADMINISTRATOR_SCOPE} Or choose to let this person see every library.`

const administratorHousehold = (store: Store, accountId: string) =>
  !!store.one('SELECT 1 FROM accounts WHERE id=? AND is_admin=1', accountId)

export function defaultDecision(store: Store, serverId: string, userId: string): UserDecision {
  const bound = lookupExternalIdentity(store, {
    source: 'jellyfin',
    serverId,
    kind: 'user',
    externalId: userId,
  })
  return bound ? { kind: 'profile', profileId: bound.nativeId } : { kind: 'skip' }
}

export function checkDecision(
  store: Store,
  serverId: string,
  user: Row,
  decision: UserDecision,
  others: { ref: string; decision: UserDecision }[],
  access: AccessContext,
): DecisionCheck {
  const warnings: UserWarning[] = []
  const translation = translateRating(user)
  const evidence = access.policy ?? 'legacy'
  const read = evidence === 'read'
  if (user.administrator) warnings.push('source-admin')
  if (user.disabled)
    warnings.push(read && decision.kind === 'profile' ? 'source-disabled-kept-on' : 'source-disabled')
  if (decision.kind === 'skip')
    return { warnings: [], problem: null, target: null, translation, scope: null }
  let scope: LibraryScopePlan = planLibraryScope(
    store,
    access.migrationId,
    access.mappings,
    user,
    decision,
  )
  if (scope.outcome === 'broadened') warnings.push('broader-libraries')
  if (scope.outcome === 'narrowed') warnings.push('narrowed-libraries')
  if (translation.kind === 'stricter') warnings.push('stricter-age')
  if (JSON.parse(user.unsupported_policy || '[]').length)
    warnings.push(read ? 'tags-schedule-not-kept' : 'unsupported-policy')
  if (read) warnings.push(...policyWarnings(store, user, decision))
  const bound = lookupExternalIdentity(store, {
    source: 'jellyfin',
    serverId,
    kind: 'user',
    externalId: user.source_user_id,
  })
  const reconfirmed =
    !read && decision.kind === 'profile' && bound?.nativeId === decision.profileId
  const result = (problem: string | null, target: DecisionCheck['target']) => {
    const acknowledged = warnings.filter((w) => ACKNOWLEDGED_WARNINGS.includes(w))
    const basis = read
      ? consentBasis(user, {
          kind: decision.kind,
          target:
            decision.kind === 'profile'
              ? targetFacts(store, decision.profileId)
              : decision.kind === 'new-profile'
                ? householdFacts(store, decision.accountId)
                : null,
          translation,
          scope,
          warnings,
        })
      : null
    const waivable = acknowledged.filter((w) => w !== 'broader-libraries')
    const covered =
      !!basis &&
      decision.kind === 'profile' &&
      waivable.length > 0 &&
      consentCovers(
        store,
        access.migrationId,
        serverId,
        user,
        decision.profileId,
        basis,
        waivable,
      )
    const needs = read
      ? acknowledged.filter((w) => !covered || w === 'broader-libraries')
      : acknowledged.filter((w) => !reconfirmed || w === 'broader-libraries')
    const unacknowledged = !problem && needs.length > 0 && !decision.acknowledge
    return {
      warnings,
      problem:
        evidence === 'legacy-blocked'
          ? LEGACY_POLICY_PROBLEM
          : unacknowledged
            ? 'Confirm that you accept the warnings for this person.'
            : problem,
      target,
      translation,
      scope,
      consent: basis ? { waived: [...acknowledged].sort(), basis } : null,
    }
  }
  const elsewhere = others.filter((o) => o.ref !== user.ref)
  if (decision.kind === 'profile') {
    const row = profileRow(store, decision.profileId)
    if (!row || row.account_id === 'demo-household')
      return result('That Lantern profile is not available.', null)
    const target = { profileId: row.id, profileName: row.name, accountName: row.account_name }
    if (row.disabled || row.account_disabled)
      return result('That Lantern profile is disabled. Enable it in Access first.', target)
    if (bound && bound.nativeId !== row.id)
      return result('This person is already linked to another Lantern profile.', target)
    const holders = externalIdentitiesForNative(store, {
      source: 'jellyfin',
      serverId,
      kind: 'user',
      nativeId: row.id,
    })
    if (holders.some((h) => h.externalId !== user.source_user_id))
      return result('That profile is already linked to another Jellyfin user.', target)
    if (elsewhere.some((o) => o.decision.kind === 'profile' && o.decision.profileId === row.id))
      return result('Another Jellyfin user is mapped to the same profile.', target)
    const age = effectiveAge(row)
    if (translation.kind === 'untranslatable' && age == null)
      return result(`${translation.reason} ${UNTRANSLATABLE_NEW}`, target)
    if (translation.age != null && (age == null || age > translation.age))
      warnings.push('less-restrictive-age')
    const existing = scopeOf(store, 'profile', row.id)
    if (
      existing &&
      (existing.origin === 'native' ||
        existing.sourceRef !== scopeSourceRef(serverId, user.source_user_id))
    ) {
      for (const replaced of ['broader-libraries', 'narrowed-libraries'] as const)
        if (warnings.includes(replaced)) warnings.splice(warnings.indexOf(replaced), 1)
      scope = {
        ...scope,
        mode: existing.libraries === null ? 'unrestricted' : 'scoped',
        outcome: 'kept-native',
        libraries: existing.libraries ?? [],
        narrowed: [],
      }
    } else if (scope.mode === 'scoped' && administratorHousehold(store, row.account_id))
      return result(ADMINISTRATOR_TARGET, target)
    return result(null, target)
  }
  if (bound) return result('This person is already linked to a Lantern profile. Choose it.', null)
  if (decision.kind === 'new-profile') {
    const account = store.one(
      "SELECT * FROM accounts WHERE id=? AND id<>'demo-household'",
      decision.accountId,
    )
    const name = decision.name.trim()
    if (!account) return result('That household is not available.', null)
    const target = { profileId: null, profileName: name, accountName: account.name }
    if (account.disabled) return result('That household is disabled.', target)
    if (translation.kind === 'untranslatable')
      return result(`${translation.reason} ${UNTRANSLATABLE_NEW}`, target)
    if (scope.mode === 'scoped' && administratorHousehold(store, account.id))
      return result(ADMINISTRATOR_TARGET, target)
    if (!name || name.length > 40) return result('Give the new profile a name.', target)
    const enabled = Number(
      store.one('SELECT COUNT(*) n FROM profiles WHERE account_id=? AND disabled=0', account.id)!.n,
    )
    const plannedEnabled = (ref: string) => {
      if (!read) return true
      const other = store.one(
        'SELECT * FROM jellyfin_migration_users WHERE migration_id=? AND ref=?',
        access.migrationId,
        ref,
      )
      return !!other && other.outcome === 'pending' && !createdOff(other)
    }
    const planned = elsewhere.filter(
      (o) =>
        o.decision.kind === 'new-profile' &&
        o.decision.accountId === account.id &&
        plannedEnabled(o.ref),
    ).length
    if (!createdOff(user) && enabled + planned + 1 > 12)
      return result('That household would have more than 12 enabled profiles.', target)
    return result(null, target)
  }
  const username = normalUsername(decision.username)
  const name = decision.name.trim()
  const target = { profileId: null, profileName: name, accountName: name }
  if (translation.kind === 'untranslatable')
    return result(`${translation.reason} ${UNTRANSLATABLE_NEW}`, target)
  if (!USERNAME.test(username))
    return result('Choose a Lantern username of 3–100 letters, digits or . _ @ -', target)
  if (!name || name.length > 80) return result('Give the new household a name.', target)
  if (store.one('SELECT 1 FROM accounts WHERE username=?', username))
    return result('That Lantern username already exists. Choose another one.', target)
  if (
    elsewhere.some(
      (o) =>
        o.decision.kind === 'new-household' && normalUsername(o.decision.username) === username,
    )
  )
    return result('Two people would get the same Lantern username.', target)
  if (!user.has_password) warnings.push('no-source-password')
  return result(null, target)
}

const languagePreference = (value: string | null) => {
  if (!value) return null
  const lower = value.toLowerCase().replaceAll('_', '-')
  if (lower === 'por' || lower === 'pt') return 'pt'
  if (lower === 'eng' || lower === 'en') return 'en'
  return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(lower) ? lower : null
}

export function sourcePreferences(user: Row) {
  const preferences: Record<string, string> = { subtitleLanguage: 'en', audioLanguage: 'original' }
  const subtitles = languagePreference(user.subtitle_language)
  const audio = languagePreference(user.audio_language)
  if (subtitles) preferences.subtitleLanguage = subtitles
  if (audio) preferences.audioLanguage = audio
  return preferences
}

const sentinelFor = () => `jellyfin-migration-pending:${id()}`

export function applyUserDecision(
  store: Store,
  migration: Row,
  actor: Profile,
  user: Row,
  decision: UserDecision,
  check: DecisionCheck,
  now: number,
): {
  profileId: string
  activation: 'none' | 'pending' | 'needs-password'
  libraryOutcome: string | null
} {
  const serverId = migration.server_id as string
  const sourceRef = scopeSourceRef(serverId, user.source_user_id)
  const scope = check.scope
  const applyScope = (subject: 'account' | 'profile', subjectId: string) => {
    if (!scope || scope.outcome === 'kept-native') return scope?.outcome ?? null
    const existing = scopeOf(store, subject, subjectId)
    if (existing && (existing.origin === 'native' || existing.sourceRef !== sourceRef))
      return 'kept-native'
    writeScope(store, {
      subject,
      subjectId,
      libraries: scope.mode === 'scoped' ? scope.libraries : null,
      origin: 'jellyfin-migration',
      sourceRef,
      actorId: actor.id,
      at: now,
    })
    return scope.outcome
  }
  const bind = (profileId: string) =>
    bindExternalIdentity(store, {
      source: 'jellyfin',
      serverId,
      kind: 'user',
      externalId: user.source_user_id,
      nativeId: profileId,
    })
  if (decision.kind === 'profile') {
    bind(decision.profileId)
    const row = profileRow(store, decision.profileId)!
    const libraryOutcome = applyScope('profile', row.id)
    identityEvent(store, row.account_id, actor.id, 'migration-profile-linked', row.id, {
      source: 'jellyfin',
      sourceName: user.name,
      libraries: libraryOutcome,
    })
    return { profileId: row.id, activation: 'none', libraryOutcome }
  }
  const translated = check.translation.age
  const age = (ceiling: number | null) =>
    translated == null ? ceiling : ceiling == null ? translated : Math.min(ceiling, translated)
  const preferences = JSON.stringify(sourcePreferences(user))
  if (decision.kind === 'new-profile') {
    const account = store.one('SELECT * FROM accounts WHERE id=?', decision.accountId)!
    const profileId = id()
    store.run(
      `INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,can_record,is_manager,disabled,preferences)
       VALUES (?,?,?,'sage',?,0,0,0,?,?)`,
      profileId,
      account.id,
      decision.name.trim(),
      age(account.age_limit),
      createdOff(user) ? 1 : 0,
      preferences,
    )
    bind(profileId)
    const libraryOutcome = applyScope('profile', profileId)
    identityEvent(store, account.id, actor.id, 'migration-profile-created', profileId, {
      source: 'jellyfin',
      sourceName: user.name,
      libraries: libraryOutcome,
    })
    return { profileId, activation: 'none', libraryOutcome }
  }
  if (decision.kind !== 'new-household') return fail(409, 'Nothing is chosen for this person.')
  const accountId = id(),
    profileId = id(),
    sentinel = sentinelFor()
  const name = decision.name.trim()
  store.run(
    `INSERT INTO accounts (id,username,name,password,is_admin,can_request,can_record,disabled,age_limit,external_id)
     VALUES (?,?,?,?,0,0,0,?,?,?)`,
    accountId,
    normalUsername(decision.username),
    name,
    sentinel,
    createdOff(user) ? 1 : 0,
    age(null),
    `jellyfin-migration:${serverId}:${user.source_user_id}`,
  )
  store.run(
    `INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,can_record,is_manager,disabled,preferences)
     VALUES (?,?,?,'amber',NULL,0,0,1,0,?)`,
    profileId,
    accountId,
    name,
    preferences,
  )
  bind(profileId)
  const libraryOutcome = applyScope('account', accountId)
  const activation = user.has_password ? 'pending' : 'needs-password'
  store.run(
    `INSERT INTO jellyfin_migration_activations (account_id,profile_id,server_id,source_user_id,source_name,state,sentinel,migration_id,created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    accountId,
    profileId,
    serverId,
    user.source_user_id,
    user.name,
    activation,
    sentinel,
    migration.id,
    now,
  )
  identityEvent(store, accountId, actor.id, 'migration-account-created', accountId, {
    source: 'jellyfin',
    sourceName: user.name,
    activation,
    libraries: libraryOutcome,
  })
  return { profileId, activation, libraryOutcome }
}

export function activations(store: Store): MigrationActivation[] {
  if (!jellyfinMigrationSchemaPresent(store)) return []
  const routes = identityProviderSignInRoutes(store)
  const invitations = liveSetupInvitations(store)
  return store
    .all(
      `SELECT v.*,a.name account_name,a.username,(${WAITING_FOR_FIRST_SIGN_IN}) waiting
       FROM jellyfin_migration_activations v JOIN accounts a ON a.id=v.account_id
       ORDER BY v.created_at DESC,a.name`,
    )
    .map((v) => ({
      accountId: v.account_id,
      accountName: v.account_name,
      username: v.username,
      sourceName: v.source_name,
      state: v.state,
      createdAt: v.created_at,
      claimedAt: v.claimed_at ?? null,
      signInProvider: v.waiting ? (routes.get(v.account_id) ?? null) : null,
      waiting: !!v.waiting,
      setupInvitationExpiresAt: v.waiting ? (invitations.get(v.account_id) ?? null) : null,
    }))
}

export function revokeActivation(store: Store, actor: Profile, accountId: string) {
  return store.transaction(() => {
    const row =
      store.one(
        "SELECT * FROM jellyfin_migration_activations WHERE account_id=? AND state IN ('pending','needs-password')",
        accountId,
      ) ?? fail(404, 'This account is not waiting for a first sign-in.')
    store.run(
      "UPDATE jellyfin_migration_activations SET state='revoked' WHERE account_id=?",
      row.account_id,
    )
    identityEvent(store, row.account_id, actor.id, 'migration-activation-revoked', row.account_id)
  })
}

const CLAIM_UNAVAILABLE =
  'This account moved from Jellyfin, and Lantern cannot check its Jellyfin password right now. Try again later.'
const INCORRECT = 'The username or password is incorrect.'

export async function claimPendingActivation(
  store: Store,
  account: Row,
  password: string,
): Promise<{ accountId: string; credential: string } | null> {
  if (!jellyfinMigrationSchemaPresent(store)) return null
  const activation = store.one(
    "SELECT * FROM jellyfin_migration_activations WHERE account_id=? AND state='pending'",
    account.id,
  )
  if (!activation || account.password !== activation.sentinel) return null
  if (!password || password.length > 256) return fail(401, INCORRECT)
  const configured = jellyfinConfiguration(store)
  if (configured.state !== 'ready') return fail(502, CLAIM_UNAVAILABLE)
  const verified = await verifySourceCredential(
    store,
    configured.config,
    activation.source_name,
    password,
  )
  if (verified.state === 'unavailable') return fail(502, CLAIM_UNAVAILABLE)
  if (
    verified.state !== 'verified' ||
    verified.userId !== activation.source_user_id ||
    verified.serverId !== activation.server_id
  )
    return fail(401, INCORRECT)
  const credential = await hashPassword(password)
  store.transaction(() => {
    const live = store.one(
      `SELECT a.password,a.disabled,v.state,v.sentinel FROM accounts a JOIN jellyfin_migration_activations v ON v.account_id=a.id
       WHERE a.id=?`,
      account.id,
    )
    if (!live || live.disabled || live.state !== 'pending' || live.password !== live.sentinel)
      fail(401, INCORRECT)
    store.run('UPDATE accounts SET password=? WHERE id=?', credential, account.id)
    store.run(
      "UPDATE jellyfin_migration_activations SET state='claimed',claimed_at=? WHERE account_id=?",
      Date.now(),
      account.id,
    )
    identityEvent(store, account.id, null, 'migration-activation-claimed', account.id, {
      source: 'jellyfin',
    })
  })
  if (!(await checkPassword(password, credential))) return fail(401, INCORRECT)
  return { accountId: account.id, credential }
}
