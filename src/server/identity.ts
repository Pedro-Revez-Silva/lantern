import type { HouseholdAccess, ManagedAccount, Profile } from '../lib/types.ts'
import { profileDto, requireManager } from './domain.ts'
import {
  attachedAccount,
  detachGrant,
  identityEvent,
  revokeHousehold,
  rotateDevice,
} from './sessions.ts'
import { Store, type Row, checkPassword, hashPassword, id, fail } from './store.ts'
import { SCOPED_ADMINISTRATOR, accountLibraryScoped } from './library-access.ts'

function accountDto(a: Row) {
  return {
    id: a.id,
    name: a.name,
    username: a.username,
    isAdmin: !!a.is_admin,
    canRequest: !!a.can_request,
    canRecord: !!a.can_record,
    ageLimit: a.age_limit,
  }
}
function realAdmin(store: Store, profile: Profile) {
  const account = requireManager(store, profile, true)
  if (account.id === 'demo-household')
    fail(403, 'Use a native administrator account to manage households.')
  return account
}
async function ownerProof(store: Store, device: string, accountId: string, password: string) {
  const account = attachedAccount(store, device, accountId)
  if (account.id === 'demo-household')
    fail(403, 'Access management is unavailable for the public demo household.')
  if (!(await checkPassword(password, account.password)))
    fail(403, 'The household password is incorrect.')
  // Password hashing is asynchronous. Recheck this snapshot, live attachment and
  // permissions inside each mutation's transaction, after the last await.
  return () => {
    const live = attachedAccount(store, device, accountId)
    if (live.password !== account.password) fail(409, 'Household access changed. Sign in again.')
    return live
  }
}
async function adminProof(store: Store, device: string, profile: Profile, password: string) {
  realAdmin(store, profile)
  const owner = await ownerProof(store, device, profile.accountId, password)
  return () => {
    owner()
    requireSelectedProfile(store, device, profile)
    return realAdmin(store, profile)
  }
}
function requireSelectedProfile(store: Store, device: string, profile: Profile) {
  const selection = store.one('SELECT active_profile_id FROM devices WHERE token=?', device)
  if (selection?.active_profile_id !== profile.id) fail(409, 'The active profile changed.')
}
function sameProfile(store: Store, accountId: string, profileId: string) {
  return (
    store.one('SELECT * FROM profiles WHERE id=? AND account_id=?', profileId, accountId) ??
    fail(404, 'Profile unavailable.')
  )
}
function clearProfile(store: Store, profileId: string) {
  store.run('UPDATE devices SET active_profile_id=NULL WHERE active_profile_id=?', profileId)
}
function clearHousehold(store: Store, accountId: string) {
  store.run(
    'UPDATE devices SET active_profile_id=NULL WHERE active_profile_id IN (SELECT id FROM profiles WHERE account_id=?)',
    accountId,
  )
}
function profileCeiling(account: Row, ageLimit: number | null, canRequest: boolean) {
  if (account.age_limit != null && ageLimit != null && ageLimit > account.age_limit)
    fail(403, 'A profile cannot exceed the household age limit.')
  if (canRequest && !account.can_request) fail(403, 'Requests are disabled for this household.')
}
export function householdAccess(store: Store, device: string, profile: Profile): HouseholdAccess {
  const account = requireManager(store, profile)
  attachedAccount(store, device, account.id)
  if (account.id === 'demo-household')
    fail(403, 'Access management is unavailable for the public demo household.')
  return {
    account: accountDto(account),
    profiles: store
      .all(
        'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE a.id=? ORDER BY p.rowid',
        account.id,
      )
      .map((p) => ({
        ...profileDto(p),
        configuredAgeLimit: p.age_limit,
        configuredCanRequest: !!p.can_request,
        configuredCanRecord: !!p.can_record,
        disabled: !!p.disabled,
      })),
    devices: store
      .all(
        'SELECT s.id,s.label,s.device_token,s.created_at,s.last_seen_at,MIN(s.expires_at,d.expires_at) expires_at FROM account_sessions s JOIN devices d ON d.token=s.device_token WHERE s.account_id=? ORDER BY s.last_seen_at DESC,s.rowid DESC',
        account.id,
      )
      .map((s) => ({
        id: s.id,
        label: s.label,
        current: s.device_token === device,
        createdAt: s.created_at,
        lastSeenAt: s.last_seen_at,
        expiresAt: s.expires_at,
      })),
    events: store
      .all(
        'SELECT id,kind,subject_id,detail,at FROM identity_events WHERE account_id=? ORDER BY at DESC,rowid DESC LIMIT 100',
        account.id,
      )
      .map((e) => ({
        id: e.id,
        kind: e.kind,
        subjectId: e.subject_id,
        at: e.at,
        detail: JSON.parse(e.detail),
      })),
  }
}
export async function editProfile(
  store: Store,
  device: string,
  input: {
    accountId: string
    profileId: string
    password: string
    name: string
    avatar: string
    ageLimit: number | null
    canRequest: boolean
    canRecord?: boolean
    disabled: boolean
    pin?: string | null
  },
) {
  const proof = await ownerProof(store, device, input.accountId, input.password)
  const pin =
    input.pin === undefined ? undefined : input.pin === null ? null : await hashPassword(input.pin)
  store.transaction(() => {
    const account = proof(),
      target = sameProfile(store, account.id, input.profileId),
      actorId =
        store.one('SELECT active_profile_id FROM devices WHERE token=?', device)
          ?.active_profile_id ?? null
    if (target.is_manager && input.disabled)
      fail(409, 'The household owner profile must remain enabled.')
    profileCeiling(account, input.ageLimit, input.canRequest)
    if (input.canRecord === true && !account.can_record)
      fail(403, 'Recording is disabled for this household.')
    if (
      target.disabled &&
      !input.disabled &&
      store.one(
        'SELECT COUNT(*) count FROM profiles WHERE account_id=? AND disabled=0',
        account.id,
      )!.count >= 12
    )
      fail(409, 'This household already has 12 enabled profiles.')
    store.run(
      'UPDATE profiles SET name=?,avatar=?,age_limit=?,can_request=?,can_record=?,disabled=?,pin=? WHERE id=?',
      input.name,
      input.avatar,
      input.ageLimit,
      input.canRequest ? 1 : 0,
      input.canRecord === undefined ? target.can_record : input.canRecord ? 1 : 0,
      input.disabled ? 1 : 0,
      pin === undefined ? target.pin : pin,
      target.id,
    )
    if (
      input.disabled ||
      pin !== undefined ||
      target.age_limit !== input.ageLimit ||
      !!target.can_request !== input.canRequest ||
      (input.canRecord !== undefined && !!target.can_record !== input.canRecord)
    )
      clearProfile(store, target.id)
    identityEvent(store, account.id, actorId, 'profile-updated', target.id, {
      name: input.name,
      disabled: input.disabled,
      ageLimit: input.ageLimit,
      canRequest: input.canRequest,
      canRecord: input.canRecord ?? !!target.can_record,
      pinChanged: pin !== undefined,
    })
  })
}
export async function changePassword(
  store: Store,
  device: string,
  profile: Profile,
  password: string,
  newPassword: string,
  nextDevice: string,
) {
  requireManager(store, profile)
  const proof = await ownerProof(store, device, profile.accountId, password),
    encoded = await hashPassword(newPassword)
  store.transaction(() => {
    proof()
    requireSelectedProfile(store, device, profile)
    requireManager(store, profile)
    store.run('UPDATE accounts SET password=? WHERE id=?', encoded, profile.accountId)
    revokeHousehold(store, profile.accountId, device)
    rotateDevice(store, device, nextDevice)
    store.run(
      'UPDATE account_sessions SET last_seen_at=?,expires_at=(SELECT expires_at FROM devices WHERE token=?) WHERE account_id=? AND device_token=?',
      Date.now(),
      nextDevice,
      profile.accountId,
      nextDevice,
    )
    store.run('UPDATE devices SET active_profile_id=? WHERE token=?', profile.id, nextDevice)
    identityEvent(store, profile.accountId, profile.id, 'password-changed')
  })
}
export async function deviceAction(
  store: Store,
  device: string,
  profile: Profile,
  password: string,
  action: 'rename' | 'revoke' | 'revoke-others',
  sessionId?: string,
  label?: string,
) {
  requireManager(store, profile)
  const proof = await ownerProof(store, device, profile.accountId, password)
  store.transaction(() => {
    proof()
    requireSelectedProfile(store, device, profile)
    requireManager(store, profile)
    if (action === 'revoke-others') {
      revokeHousehold(store, profile.accountId, device)
      identityEvent(store, profile.accountId, profile.id, 'other-devices-revoked')
      return
    }
    const target =
      store.one(
        'SELECT * FROM account_sessions WHERE id=? AND account_id=?',
        sessionId ?? '',
        profile.accountId,
      ) ?? fail(404, 'This household sign-in is unavailable.')
    if (action === 'rename') {
      store.run('UPDATE account_sessions SET label=? WHERE id=?', label!, target.id)
      identityEvent(store, profile.accountId, profile.id, 'device-renamed', target.id, { label })
    } else {
      detachGrant(store, target.device_token, profile.accountId)
      identityEvent(store, profile.accountId, profile.id, 'device-revoked', target.id, {
        label: target.label,
      })
    }
  })
}
export function managedAccounts(store: Store, profile: Profile): ManagedAccount[] {
  realAdmin(store, profile)
  return store
    .all(
      "SELECT a.*,r.requires_approval,(SELECT COUNT(*) FROM profiles p WHERE p.account_id=a.id AND p.disabled=0) profile_count FROM accounts a LEFT JOIN request_policies r ON r.account_id=a.id WHERE a.id<>'demo-household' ORDER BY a.name,a.rowid",
    )
    .map((a) => ({
      ...accountDto(a),
      disabled: !!a.disabled,
      requestLimit: a.request_limit,
      requiresApproval: !!a.requires_approval,
      profiles: a.profile_count,
    }))
}
export type AccountPolicy = {
  name: string
  canRequest: boolean
  canRecord?: boolean
  ageLimit: number | null
  isAdmin: boolean
  disabled: boolean
  requestLimit: number
  requiresApproval: boolean
}
function savePolicy(store: Store, accountId: string, input: AccountPolicy) {
  if (
    (!input.isAdmin || input.disabled) &&
    !store.one(
      "SELECT id FROM accounts WHERE id<>? AND id<>'demo-household' AND is_admin=1 AND disabled=0",
      accountId,
    )
  )
    fail(409, 'Keep at least one enabled native administrator.')
  if (input.isAdmin && accountLibraryScoped(store, accountId)) fail(409, SCOPED_ADMINISTRATOR)
  const prior = store.one('SELECT * FROM accounts WHERE id=?', accountId)!
  store.run(
    'UPDATE accounts SET name=?,can_request=?,can_record=?,age_limit=?,is_admin=?,disabled=?,request_limit=? WHERE id=?',
    input.name,
    input.canRequest ? 1 : 0,
    input.canRecord === undefined ? prior.can_record : input.canRecord ? 1 : 0,
    input.ageLimit,
    input.isAdmin ? 1 : 0,
    input.disabled ? 1 : 0,
    input.requestLimit,
    accountId,
  )
  store.run(
    'INSERT INTO request_policies (account_id,requires_approval) VALUES (?,?) ON CONFLICT(account_id) DO UPDATE SET requires_approval=excluded.requires_approval',
    accountId,
    input.requiresApproval ? 1 : 0,
  )
  if (input.disabled) revokeHousehold(store, accountId)
  else if (
    prior.age_limit !== input.ageLimit ||
    !!prior.can_request !== input.canRequest ||
    (input.canRecord !== undefined && !!prior.can_record !== input.canRecord) ||
    !!prior.is_admin !== input.isAdmin
  )
    clearHousehold(store, accountId)
}
export async function createManagedAccount(
  store: Store,
  device: string,
  profile: Profile,
  password: string,
  input: AccountPolicy & { username: string; newPassword: string },
) {
  const proof = await adminProof(store, device, profile, password),
    encoded = await hashPassword(input.newPassword)
  const username = input.username.normalize('NFKC').trim().toLowerCase()
  return store.transaction(() => {
    proof()
    if (store.one('SELECT id FROM accounts WHERE username=?', username))
      fail(409, 'That username already exists.')
    const accountId = id(),
      ownerId = id()
    store.run(
      'INSERT INTO accounts (id,username,name,password) VALUES (?,?,?,?)',
      accountId,
      username,
      input.name,
      encoded,
    )
    store.run(
      "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,'amber',1)",
      ownerId,
      accountId,
      input.name,
    )
    savePolicy(store, accountId, { ...input, canRecord: input.canRecord ?? input.canRequest })
    identityEvent(store, accountId, profile.id, 'account-created', accountId, { name: input.name })
    return accountId
  })
}
export async function editAccount(
  store: Store,
  device: string,
  profile: Profile,
  password: string,
  accountId: string,
  input: AccountPolicy,
) {
  const proof = await adminProof(store, device, profile, password)
  store.transaction(() => {
    proof()
    if (
      accountId === 'demo-household' ||
      !store.one('SELECT id FROM accounts WHERE id=?', accountId)
    )
      fail(404, 'Household unavailable.')
    savePolicy(store, accountId, input)
    identityEvent(store, accountId, profile.id, 'account-updated', accountId, {
      name: input.name,
      canRequest: input.canRequest,
      canRecord:
        input.canRecord ??
        !!store.one('SELECT can_record FROM accounts WHERE id=?', accountId)!.can_record,
      ageLimit: input.ageLimit,
      isAdmin: input.isAdmin,
      disabled: input.disabled,
      requestLimit: input.requestLimit,
      requiresApproval: input.requiresApproval,
    })
  })
}
export async function resetAccountPassword(
  store: Store,
  device: string,
  profile: Profile,
  password: string,
  accountId: string,
  newPassword: string,
) {
  const proof = await adminProof(store, device, profile, password),
    encoded = await hashPassword(newPassword)
  store.transaction(() => {
    proof()
    if (accountId === profile.accountId) fail(409, 'Use Change password for your own household.')
    if (
      accountId === 'demo-household' ||
      !store.one('SELECT id FROM accounts WHERE id=?', accountId)
    )
      fail(404, 'Household unavailable.')
    store.run('UPDATE accounts SET password=? WHERE id=?', encoded, accountId)
    revokeHousehold(store, accountId)
    identityEvent(store, accountId, profile.id, 'password-reset', accountId)
  })
}

// For the local operator's recovery CLI. No server endpoint bypasses owner proof.
export async function recoverAccount(store: Store, username: string, newPassword: string) {
  if (newPassword.length < 8 || newPassword.length > 256)
    fail(400, 'Use a password between 8 and 256 characters.')
  const normalized = username.normalize('NFKC').trim().toLowerCase(),
    encoded = await hashPassword(newPassword)
  store.transaction(() => {
    const account =
      store.one("SELECT id FROM accounts WHERE username=? AND id<>'demo-household'", normalized) ??
      fail(404, 'Native household not found.')
    store.run('UPDATE accounts SET password=? WHERE id=?', encoded, account.id)
    revokeHousehold(store, account.id)
    identityEvent(store, account.id, null, 'operator-password-reset', account.id)
  })
}
