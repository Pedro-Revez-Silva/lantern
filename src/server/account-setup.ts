import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  ACCOUNT_SETUP_LIFETIME_MS,
  ACCOUNT_SETUP_MANAGE_PATH,
  ACCOUNT_SETUP_PATH,
  ACCOUNT_SETUP_TOKEN,
  type AccountSetupInvitation,
  type AccountSetupResult,
} from '../lib/account-setup.ts'
import { Store, checkPassword, digest, fail, hashPassword, type Row } from './store.ts'
import { attachedAccount, identityEvent, revokeHousehold } from './sessions.ts'
import { lookupExternalIdentity } from './external-identities.ts'
import { jellyfinMigrationSchemaPresent } from './jellyfin-migration-store.ts'
import { metadataAdministrator } from './metadata-sources.ts'
import { seerrWaitingHousehold } from './seerr-migration-people.ts'

export const WAITING_FOR_FIRST_SIGN_IN =
  "v.state IN ('pending','needs-password') AND a.password=v.sentinel"

const EXPIRED =
  'This setup link has expired or was already used. Ask your Lantern administrator for a new one.'
const NOT_ELIGIBLE =
  'This household is not waiting for its first sign-in, so it cannot get a setup link.'
const PASSWORD_INCORRECT = 'The household password is incorrect.'

type Fresh = () => Profile
type Parse = <T>(schema: z.ZodType<T>) => Promise<T>
type Reply = { status: number; body: unknown }

const ensured = new WeakSet<Store>()
export function ensureAccountSetupSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS account_setup_invitations (
      account_id TEXT PRIMARY KEY REFERENCES accounts(id),
      token_hash TEXT NOT NULL UNIQUE,
      server_id TEXT NOT NULL,
      source_user_id TEXT NOT NULL,
      credential_hash TEXT NOT NULL,
      events_before INTEGER NOT NULL,
      created_by TEXT NOT NULL REFERENCES profiles(id),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `)
  ensured.add(store)
}

function setupSchemaPresent(store: Store) {
  return !!store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_setup_invitations'",
  )
}

function waitingHousehold(store: Store, accountId: string): Row | null {
  return jellyfinWaitingHousehold(store, accountId) ?? seerrWaitingHousehold(store, accountId)
}

function jellyfinWaitingHousehold(store: Store, accountId: string): Row | null {
  if (!jellyfinMigrationSchemaPresent(store)) return null
  const row = store.one(
    `SELECT v.*,a.username,a.password FROM jellyfin_migration_activations v JOIN accounts a ON a.id=v.account_id
     JOIN profiles p ON p.id=v.profile_id AND p.account_id=a.id
     WHERE a.id=? AND a.id<>'demo-household' AND a.disabled=0 AND ${WAITING_FOR_FIRST_SIGN_IN}`,
    accountId,
  )
  if (!row) return null
  const bound = lookupExternalIdentity(store, {
    source: 'jellyfin',
    serverId: row.server_id,
    kind: 'user',
    externalId: row.source_user_id,
  })
  return bound?.nativeId === row.profile_id ? row : null
}

function issuerStillAdministrator(store: Store, profileId: string) {
  return !!store.one(
    `SELECT 1 FROM profiles p JOIN accounts a ON a.id=p.account_id
     WHERE p.id=? AND p.disabled=0 AND p.is_manager=1 AND p.age_limit IS NULL
       AND a.disabled=0 AND a.is_admin=1 AND a.age_limit IS NULL AND a.id<>'demo-household'`,
    profileId,
  )
}

function disabledSince(store: Store, accountId: string, eventsBefore: number) {
  return !!store.one(
    `SELECT 1 FROM identity_events WHERE account_id=? AND rowid>? AND kind='account-updated'
     AND json_extract(detail,'$.disabled')=1`,
    accountId,
    eventsBefore,
  )
}

function liveInvitation(store: Store, invitation: Row | undefined, at: number) {
  if (!invitation || invitation.expires_at <= at) return null
  const household = waitingHousehold(store, invitation.account_id)
  if (
    !household ||
    household.server_id !== invitation.server_id ||
    household.source_user_id !== invitation.source_user_id ||
    digest(household.password) !== invitation.credential_hash ||
    disabledSince(store, invitation.account_id, invitation.events_before) ||
    !issuerStillAdministrator(store, invitation.created_by)
  )
    return null
  return household
}

export function liveSetupInvitations(store: Store): Map<string, number> {
  if (!setupSchemaPresent(store)) return new Map()
  const at = Date.now()
  return new Map(
    store
      .all('SELECT * FROM account_setup_invitations WHERE expires_at>?', at)
      .filter((invitation) => liveInvitation(store, invitation, at))
      .map((invitation) => [invitation.account_id as string, invitation.expires_at as number]),
  )
}

async function administratorProof(store: Store, fresh: Fresh, device: string, password: string) {
  const actor = metadataAdministrator(store, fresh)
  const household = attachedAccount(store, device, actor.accountId)
  if (!(await checkPassword(password, household.password))) fail(403, PASSWORD_INCORRECT)
  return () => {
    const live = metadataAdministrator(store, fresh)
    if (live.id !== actor.id) fail(409, 'The active profile changed.')
    if (attachedAccount(store, device, actor.accountId).password !== household.password)
      fail(409, 'Household access changed. Sign in again.')
    return live
  }
}

export async function issueAccountSetup(
  store: Store,
  fresh: Fresh,
  device: string,
  accountId: string,
  password: string,
): Promise<AccountSetupInvitation> {
  const proof = await administratorProof(store, fresh, device, password)
  ensureAccountSetupSchema(store)
  const token = randomBytes(32).toString('hex')
  const at = Date.now(),
    expiresAt = at + ACCOUNT_SETUP_LIFETIME_MS
  store.transaction(() => {
    const actor = proof()
    const household = waitingHousehold(store, accountId) ?? fail(409, NOT_ELIGIBLE)
    const eventsBefore = Number(
      store.one('SELECT COALESCE(MAX(rowid),0) n FROM identity_events')!.n,
    )
    store.run(
      `INSERT INTO account_setup_invitations
         (account_id,token_hash,server_id,source_user_id,credential_hash,events_before,created_by,created_at,expires_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(account_id) DO UPDATE SET token_hash=excluded.token_hash,server_id=excluded.server_id,
         source_user_id=excluded.source_user_id,credential_hash=excluded.credential_hash,
         events_before=excluded.events_before,created_by=excluded.created_by,
         created_at=excluded.created_at,expires_at=excluded.expires_at`,
      household.account_id,
      digest(token),
      household.server_id,
      household.source_user_id,
      digest(household.password),
      eventsBefore,
      actor.id,
      at,
      expiresAt,
    )
    identityEvent(
      store,
      household.account_id,
      actor.id,
      'account-setup-invitation-created',
      household.account_id,
      { expiresAt },
    )
  })
  return { accountId, token, expiresAt }
}

export async function cancelAccountSetup(
  store: Store,
  fresh: Fresh,
  device: string,
  accountId: string,
  password: string,
) {
  const proof = await administratorProof(store, fresh, device, password)
  ensureAccountSetupSchema(store)
  store.transaction(() => {
    const actor = proof()
    const live = liveSetupInvitations(store).has(accountId)
    store.run('DELETE FROM account_setup_invitations WHERE account_id=?', accountId)
    if (!live) fail(404, 'No setup link is waiting for this household.')
    identityEvent(store, accountId, actor.id, 'account-setup-invitation-cancelled', accountId)
  })
}

export async function completeAccountSetup(
  store: Store,
  token: string,
  password: string,
): Promise<AccountSetupResult> {
  if (!setupSchemaPresent(store)) return fail(404, EXPIRED)
  const tokenHash = digest(token)
  const invitation = () =>
    store.one('SELECT * FROM account_setup_invitations WHERE token_hash=?', tokenHash)
  if (!liveInvitation(store, invitation(), Date.now())) return fail(404, EXPIRED)
  const encoded = await hashPassword(password)
  return store.transaction(() => {
    const household = liveInvitation(store, invitation(), Date.now()) ?? fail(404, EXPIRED)
    const changed = store.run(
      'UPDATE accounts SET password=? WHERE id=? AND password=?',
      encoded,
      household.account_id,
      household.sentinel,
    ).changes
    if (changed !== 1) fail(404, EXPIRED)
    store.run('DELETE FROM account_setup_invitations WHERE account_id=?', household.account_id)
    revokeHousehold(store, household.account_id)
    identityEvent(
      store,
      household.account_id,
      null,
      'account-setup-completed',
      household.account_id,
    )
    return { username: household.username as string }
  })
}

const MANAGE_ROUTE = new RegExp(
  `^${ACCOUNT_SETUP_MANAGE_PATH}/([a-f0-9]{32})/invitation(/cancel)?$`,
)
const proofInput = z.object({ password: z.string().min(1).max(256) }).strict()
const setupInput = z
  .object({ token: z.string().regex(ACCOUNT_SETUP_TOKEN), password: z.string().min(8).max(256) })
  .strict()

export async function routeAccountSetupManagement(context: {
  store: Store
  fresh: Fresh
  device: string
  method: string
  path: string
  parse: Parse
}): Promise<Reply | null> {
  const match = MANAGE_ROUTE.exec(context.path)
  if (!match) return null
  if (context.method !== 'POST') return fail(405, 'Use POST.')
  const { password } = await context.parse(proofInput)
  const [, accountId, cancel] = match
  if (cancel) {
    await cancelAccountSetup(context.store, context.fresh, context.device, accountId, password)
    return { status: 200, body: { accountId } }
  }
  return {
    status: 201,
    body: await issueAccountSetup(
      context.store,
      context.fresh,
      context.device,
      accountId,
      password,
    ),
  }
}

export async function routeAccountSetup(context: {
  store: Store
  method: string
  path: string
  parse: Parse
  limit: (key: string, maximum?: number) => void
}): Promise<Reply | null> {
  if (context.path !== ACCOUNT_SETUP_PATH) return null
  if (context.method !== 'POST') return fail(405, 'Use POST.')
  context.limit('account-setup', 60)
  const input = await context.parse(setupInput)
  context.limit(`account-setup:${digest(input.token)}`, 5)
  return {
    status: 200,
    body: await completeAccountSetup(context.store, input.token, input.password),
  }
}
