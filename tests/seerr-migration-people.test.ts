import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Store, id } from '../src/server/store.ts'
import { approvedScope } from '../src/server/acquisition.ts'
import { BackgroundWorker, configureAutomation } from '../src/server/jobs.ts'
import { authenticate, profileDto, requestTitle } from '../src/server/domain.ts'
import {
  optInNotificationDelivery,
  runNotificationDeliveryPass,
} from '../src/server/notification-delivery.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { bindExternalIdentity } from '../src/server/external-identities.ts'
import { ensureLibraryAccessSchema, titleLibraryHidden } from '../src/server/library-access.ts'
import { ensureJellyfinMigrationSchema } from '../src/server/jellyfin-migration-store.ts'
import { CREATE_BLOCKED_TEXT } from '../src/lib/seerr-migration.ts'
import {
  INSTANCE,
  JELLYFIN_SERVER,
  JELLYFIN_USERS,
  protectedState,
  seerrFixture,
} from './helpers/seerr-migration.ts'

type Fixture = Awaited<ReturnType<typeof seerrFixture>>

const automation = {
  acquisition: true,
  library: false,
  iptv: false,
  searchMinutes: 30,
  libraryMinutes: 60,
  iptvMinutes: 360,
}

const profileRow = (store: Store, profileId: string) =>
  store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
     FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
    profileId,
  )!

const profileOf = (store: Store, profileId: string) => profileDto(profileRow(store, profileId))

const acquisitionCalls = (f: Fixture) =>
  f.effects.acquisition.filter((c) => /\/(prowlarr|qb)\//.test(c))

async function reviewed(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(started.status, 201, JSON.stringify(started.body))
  const view = await f.drive(started.body.id)
  assert.equal(view.state, 'review', JSON.stringify(view))
  return view
}

const decide = (f: Fixture, migrationId: string, sourceUserId: string, decision: unknown) =>
  f.call(`${f.base}/migrations/${migrationId}/users/${sourceUserId}`, 'POST', { decision })

const viewOf = async (f: Fixture, migrationId: string) =>
  (await f.call(`${f.base}/migrations/${migrationId}`)).body

const usersOf = (view: any) => new Map<string, any>(view.users.map((u: any) => [u.sourceUserId, u]))

async function planned(f: Fixture, migrationId: string) {
  const page = await f.call(`${f.base}/migrations/${migrationId}/requests?offset=0`)
  assert.equal(page.status, 200, JSON.stringify(page.body))
  return new Map<string, any>(page.body.items.map((r: any) => [r.sourceRequestId, r]))
}

const confirm = (f: Fixture, migrationId: string, digest: string) =>
  f.call(`${f.base}/migrations/${migrationId}/confirm`, 'POST', { digest, acknowledge: true })

const storedOutcomes = (f: Fixture, migrationId: string) =>
  Object.fromEntries(
    f.store
      .all(
        'SELECT source_request_id,outcome FROM seerr_migration_requests WHERE migration_id=?',
        migrationId,
      )
      .map((r) => [r.source_request_id, r.outcome]),
  )

const seerrLinks = (f: Fixture) =>
  f.store
    .all(
      "SELECT external_id,native_id FROM external_identities WHERE source='seerr' AND server_id=? AND kind='user' ORDER BY CAST(external_id AS INTEGER)",
      INSTANCE,
    )
    .map((r) => [r.external_id, r.native_id])

const linkedProfile = (f: Fixture, sourceUserId: string) =>
  f.store.one(
    "SELECT native_id FROM external_identities WHERE source='seerr' AND server_id=? AND kind='user' AND external_id=?",
    INSTANCE,
    sourceUserId,
  )?.native_id as string | undefined

const newHousehold = {
  kind: 'new-household',
  username: 'Sam',
  name: 'Sam',
  ageLimit: null,
  historyWithoutRequestPermission: true,
}

async function quiet(f: Fixture, store: Store) {
  const worker = new BackgroundWorker(store)
  for (let i = 0; i < 6; i++) await worker.runOnce()
  await runNotificationDeliveryPass(store)
  assert.deepEqual(acquisitionCalls(f), [])
  assert.deepEqual(f.effects.notifications, [])
  assert.equal(store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
}

const setup = (f: Fixture, accountId: string, action = '') =>
  f.call(`manage/account-setup/${accountId}/invitation${action}`, 'POST', {
    password: 'fixture owner password',
  })

const finishSetup = (f: Fixture, token: string, password: string) =>
  f.call('auth/setup', 'POST', { token, password })

async function createSam(
  f: Fixture,
  extra: (migrationId: string) => Promise<void> = async () => {},
) {
  const view = await reviewed(f)
  assert.equal((await decide(f, view.id, '3', newHousehold)).status, 200)
  await extra(view.id)
  const digest = (await viewOf(f, view.id)).digest
  assert.equal((await confirm(f, view.id, digest)).status, 200)
  assert.equal((await f.drive(view.id)).state, 'completed')
  const account = f.store.one("SELECT * FROM accounts WHERE username='sam'")!
  return { view, account, profileId: linkedProfile(f, '3')! }
}

test('a local Seerr person becomes a new household with held history and an independent setup link, with no source rights', async (t) => {
  const f = await seerrFixture(t)
  configureAutomation(f.store, profileOf(f.store, f.owner), automation)
  optInNotificationDelivery(f.store, profileOf(f.store, f.owner))
  const before = protectedState(f.store)
  const view = await reviewed(f)
  const users = usersOf(view)
  assert.equal(users.get('3').canCreate, true)
  assert.equal(users.get('5').canCreate, false)
  assert.equal(users.get('5').createBlocked, CREATE_BLOCKED_TEXT.other)
  assert.equal(users.get('2').createBlocked, CREATE_BLOCKED_TEXT.jellyfin)
  assert.equal(users.get('6').requests, 0)

  const plex = await decide(f, view.id, '5', newHousehold)
  assert.equal(plex.status, 409)
  assert.equal(plex.body.error, CREATE_BLOCKED_TEXT.other)
  const jellyfin = await decide(f, view.id, '2', {
    kind: 'new-profile',
    accountId: f.familyAccount,
    name: 'Sofia',
    ageLimit: null,
  })
  assert.equal(jellyfin.status, 409)
  assert.equal(jellyfin.body.error, CREATE_BLOCKED_TEXT.jellyfin)
  const taken = await decide(f, view.id, '3', { ...newHousehold, username: 'owner' })
  assert.equal(taken.status, 409)
  assert.match(taken.text, /already exists/)
  const malformed = await decide(f, view.id, '3', { ...newHousehold, ageLimit: 30 })
  assert.equal(malformed.status, 400)
  const extra = await decide(f, view.id, '3', { ...newHousehold, isAdmin: true })
  assert.equal(extra.status, 400)

  const omitted = await decide(f, view.id, '3', {
    kind: 'new-household',
    username: 'Sam',
    name: 'Sam',
    ageLimit: null,
  })
  assert.equal(omitted.status, 200)
  assert.equal((await planned(f, view.id)).get('20').outcome, 'profile-cannot-request')
  const chosen = await decide(f, view.id, '3', newHousehold)
  assert.equal(chosen.status, 200)
  const sam = usersOf(chosen.body).get('3')
  assert.deepEqual(sam.decision, { ...newHousehold, username: 'sam' })
  assert.deepEqual(sam.target, {
    kind: 'new-household',
    householdName: 'Sam',
    profileName: 'Sam',
    username: 'sam',
    ageLimit: null,
    access: 'history-only',
  })
  const duplicate = await decide(f, view.id, '6', { ...newHousehold, username: 'SAM' })
  assert.equal(duplicate.status, 409)
  assert.match(duplicate.text, /same Lantern username/)
  const sintel = (await planned(f, view.id)).get('20')
  assert.equal(sintel.outcome, 'import')
  assert.equal(sintel.historyOnly, true)
  assert.equal(f.store.one("SELECT 1 FROM accounts WHERE username='sam'"), undefined)

  const digest = (await viewOf(f, view.id)).digest
  assert.equal((await confirm(f, view.id, digest)).status, 200)
  assert.equal((await confirm(f, view.id, digest)).body.duplicate, true)
  assert.equal((await f.drive(view.id)).state, 'completed')

  const account = f.store.one("SELECT * FROM accounts WHERE username='sam'")!
  assert.equal(account.is_admin, 0)
  assert.equal(account.can_request, 0)
  assert.equal(account.can_record, 0)
  assert.equal(account.disabled, 0)
  assert.equal(account.age_limit, null)
  assert.match(account.password, /^seerr-migration-pending:[a-f0-9]{32}$/)
  assert.equal(account.external_id, `seerr-migration:${INSTANCE}:3`)
  const profiles = f.store.all('SELECT * FROM profiles WHERE account_id=?', account.id)
  assert.equal(profiles.length, 1)
  assert.equal(profiles[0].is_manager, 1)
  assert.equal(profiles[0].can_request, 0)
  assert.equal(profiles[0].can_record, 0)
  assert.equal(profiles[0].pin, null)
  assert.equal(linkedProfile(f, '3'), profiles[0].id)
  const activation = f.store.one(
    'SELECT * FROM seerr_migration_activations WHERE account_id=?',
    account.id,
  )!
  assert.equal(activation.profile_id, profiles[0].id)
  assert.equal(activation.instance_id, INSTANCE)
  assert.equal(activation.source_user_id, '3')
  assert.equal(activation.sentinel, account.password)
  assert.equal(
    f.store.one("SELECT 1 FROM sqlite_master WHERE name='jellyfin_migration_activations'"),
    undefined,
  )

  const after = protectedState(f.store)
  assert.deepEqual(
    after.accounts.filter((a: any) => a.id !== account.id),
    before.accounts,
  )
  assert.deepEqual(
    after.profiles.filter((p: any) => p.account_id !== account.id),
    before.profiles,
  )
  const interest = f.store.one(
    'SELECT i.*,d.state,d.reviewed_by FROM interests i JOIN request_decisions d ON d.interest_id=i.id WHERE i.profile_id=? AND i.title_id=?',
    profiles[0].id,
    f.titles.sintel,
  )!
  assert.equal(interest.requested_at, '2024-04-08 10:00:00')
  assert.equal(interest.state, 'approved')
  assert.equal(interest.reviewed_by, f.owner)
  const provenance = f.store.one(
    "SELECT * FROM seerr_request_imports WHERE source_request_id='20'",
  )!
  assert.equal(provenance.requested_by, '3')
  assert.equal(provenance.profile_id, profiles[0].id)
  assert.equal(provenance.source_status, 'approved')
  assert.equal(provenance.quality, 'standard')
  assert.equal(
    f.store.one('SELECT allowed_at FROM request_import_holds WHERE interest_id=?', interest.id)!
      .allowed_at,
    null,
  )
  assert.equal(approvedScope(f.store, f.titles.sintel).approved, false)
  await quiet(f, f.store)

  await assert.rejects(authenticate(f.store, 'sam', account.password), /incorrect/)
  await assert.rejects(authenticate(f.store, 'sam', 'any password at all'), /incorrect/)
  assert.throws(() => requestTitle(f.store, profileOf(f.store, profiles[0].id), f.titles.arrival))
  const held = (await f.call(`${f.base}/holds?offset=0`)).body.items.find(
    (h: any) => h.interestId === interest.id,
  )
  assert.equal(held.canAllow, false)
  assert.equal((await f.call(`${f.base}/holds/${interest.id}/allow`, 'POST', {})).status, 409)

  delete (f.storeOptions as any).seerrMigration
  const reopened = f.reopen()
  const status = await f.call(f.base)
  assert.equal(status.body.configuration.state, 'off')
  assert.deepEqual(
    status.body.waitingHouseholds.map((h: any) => [h.accountId, h.username, h.waiting]),
    [[account.id, 'sam', true]],
  )
  const issued = await setup(f, account.id)
  assert.equal(issued.status, 201, issued.text)
  assert.equal(
    reopened.one('SELECT server_id FROM account_setup_invitations WHERE account_id=?', account.id)!
      .server_id,
    `seerr:${INSTANCE}`,
  )
  const listed = await f.call(f.base)
  assert.equal(listed.body.waitingHouseholds[0].setupInvitationExpiresAt, issued.body.expiresAt)
  const done = await finishSetup(f, issued.body.token, 'a native password for sam')
  assert.equal(done.status, 200, done.text)
  assert.deepEqual(done.body, { username: 'sam' })
  assert.equal((await finishSetup(f, issued.body.token, 'another password')).status, 404)
  const signedIn = await authenticate(reopened, 'sam', 'a native password for sam')
  assert.equal(signedIn.accountId, account.id)
  assert.equal((await f.call(f.base)).body.waitingHouseholds[0].waiting, false)
  assert.equal((await setup(f, account.id)).status, 409)
  const live = reopened.one('SELECT * FROM accounts WHERE id=?', account.id)!
  assert.equal(live.is_admin, 0)
  assert.equal(live.can_request, 0)
  assert.equal(approvedScope(reopened, f.titles.sintel).approved, false)
  await quiet(f, reopened)
})

test('Seerr setup links refuse other accounts, Jellyfin leftovers, reissued, reset, rebound, disabled and expired states', async (t) => {
  const f = await seerrFixture(t, { jellyfinLinks: false })
  const { account, profileId } = await createSam(f)
  assert.equal((await setup(f, f.familyAccount)).status, 409)
  assert.equal((await setup(f, f.ownerAccount)).status, 409)

  ensureJellyfinMigrationSchema(f.store)
  const leftover = id(),
    leftoverProfile = id()
  f.store.run(
    "INSERT INTO accounts (id,username,name,password,is_admin,can_request,can_record) VALUES (?,'leftover','Leftover','jellyfin-migration-pending:x',0,0,0)",
    leftover,
  )
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,'Leftover','amber',1)",
    leftoverProfile,
    leftover,
  )
  f.store.run(
    "INSERT INTO jellyfin_migration_activations (account_id,profile_id,server_id,source_user_id,source_name,state,sentinel,migration_id,created_at) VALUES (?,?,'a1b2c3d4e5f60718293a4b5c6d7e8f90','9f1e2d3c4b5a69788796a5b4c3d2e1f0','leftover','revoked','jellyfin-migration-pending:x','m',1)",
    leftover,
    leftoverProfile,
  )
  assert.equal((await setup(f, leftover)).status, 409)
  const lookalike = id(),
    lookalikeProfile = id()
  f.store.run(
    "INSERT INTO accounts (id,username,name,password,is_admin,can_request,can_record) VALUES (?,'lookalike','Lookalike','seerr-migration-pending:0123',0,0,0)",
    lookalike,
  )
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,'Lookalike','amber',1)",
    lookalikeProfile,
    lookalike,
  )
  assert.equal((await setup(f, lookalike)).status, 409)

  const first = (await setup(f, account.id)).body.token
  const second = (await setup(f, account.id)).body.token
  assert.equal((await finishSetup(f, first, 'a native password')).status, 404)

  f.store.run(
    "DELETE FROM external_identities WHERE source='seerr' AND server_id=? AND external_id='3'",
    INSTANCE,
  )
  bindExternalIdentity(f.store, {
    source: 'seerr',
    serverId: INSTANCE,
    kind: 'user',
    externalId: '3',
    nativeId: f.member,
  })
  assert.equal((await finishSetup(f, second, 'a native password')).status, 404)
  assert.equal((await setup(f, account.id)).status, 409)
  f.store.run(
    "DELETE FROM external_identities WHERE source='seerr' AND server_id=? AND external_id='3'",
    INSTANCE,
  )
  bindExternalIdentity(f.store, {
    source: 'seerr',
    serverId: INSTANCE,
    kind: 'user',
    externalId: '3',
    nativeId: profileId,
  })

  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', profileId)
  assert.equal((await setup(f, account.id)).status, 409)
  f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', profileId)

  const expiring = (await setup(f, account.id)).body.token
  f.store.run(
    'UPDATE account_setup_invitations SET expires_at=? WHERE account_id=?',
    Date.now() - 1,
    account.id,
  )
  assert.equal((await finishSetup(f, expiring, 'a native password')).status, 404)

  const disabling = (await setup(f, account.id)).body.token
  f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', account.id)
  assert.equal((await finishSetup(f, disabling, 'a native password')).status, 404)
  assert.equal((await setup(f, account.id)).status, 409)
  f.store.run('UPDATE accounts SET disabled=0 WHERE id=?', account.id)

  const resetting = (await setup(f, account.id)).body.token
  f.store.run("UPDATE accounts SET password='scrypt:reset:by-admin' WHERE id=?", account.id)
  assert.equal((await finishSetup(f, resetting, 'a native password')).status, 404)
  assert.equal((await setup(f, account.id)).status, 409)
  assert.equal(
    f.store.one('SELECT password FROM accounts WHERE id=?', account.id)!.password,
    'scrypt:reset:by-admin',
  )
})

test('a new profile inside a restricted household inherits its ceilings, respects the profile cap and is pinned by the review', async (t) => {
  const f = await seerrFixture(t)
  f.store.run('UPDATE accounts SET age_limit=12,can_request=0 WHERE id=?', f.familyAccount)
  f.store.run("UPDATE profiles SET pin='scrypt:pin:kept' WHERE id=?", f.sofia)
  ensureLibraryAccessSchema(f.store)
  f.store.run(
    "INSERT INTO library_access_scopes (subject,subject_id,libraries,origin,revision,updated_at) VALUES ('account',?,'[]','native',1,?)",
    f.familyAccount,
    Date.now(),
  )
  const before = protectedState(f.store)
  const view = await reviewed(f)
  const household = (await viewOf(f, view.id)).households.find(
    (h: any) => h.accountId === f.familyAccount,
  )
  assert.deepEqual(household, {
    accountId: f.familyAccount,
    name: 'Sofia',
    ageLimit: 12,
    canRequest: false,
    enabledProfiles: 2,
    librariesLimited: true,
  })
  const target = {
    kind: 'new-profile',
    accountId: f.familyAccount,
    name: 'Sam',
    ageLimit: null,
    historyWithoutRequestPermission: true,
  }
  const older = await decide(f, view.id, '3', { ...target, ageLimit: 16 })
  assert.equal(older.status, 409)
  assert.match(older.text, /exceed the household age limit/)
  assert.equal(
    (await decide(f, view.id, '3', { ...target, accountId: 'demo-household' })).status,
    409,
  )
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.kid)
  assert.equal((await decide(f, view.id, '3', target)).status, 200)
  assert.deepEqual(usersOf(await viewOf(f, view.id)).get('3').target, {
    kind: 'new-profile',
    householdName: 'Sofia',
    profileName: 'Sam',
    username: null,
    ageLimit: 12,
    access: 'history-only',
  })
  assert.equal((await planned(f, view.id)).get('20').outcome, 'import')
  const reviewedDigest = (await viewOf(f, view.id)).digest

  for (let i = 0; i < 11; i++)
    f.store.run(
      "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,'Filler','blue',0)",
      id(),
      f.familyAccount,
    )
  const full = await viewOf(f, view.id)
  assert.match(usersOf(full).get('3').problem, /more than 12 enabled profiles/)
  assert.equal((await planned(f, view.id)).get('20').outcome, 'new-target-unavailable')
  assert.notEqual(full.digest, reviewedDigest)
  assert.equal((await confirm(f, view.id, reviewedDigest)).status, 409)
  f.store.run("DELETE FROM profiles WHERE name='Filler' AND account_id=?", f.familyAccount)
  assert.equal((await viewOf(f, view.id)).digest, reviewedDigest)
  f.store.run('UPDATE accounts SET age_limit=10 WHERE id=?', f.familyAccount)
  assert.notEqual((await viewOf(f, view.id)).digest, reviewedDigest)
  f.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', f.familyAccount)
  assert.equal((await confirm(f, view.id, reviewedDigest)).status, 200)
  assert.equal((await f.drive(view.id)).state, 'completed')

  const created = linkedProfile(f, '3')!
  const row = profileRow(f.store, created)
  assert.equal(row.account_id, f.familyAccount)
  assert.equal(row.is_manager, 0)
  assert.equal(row.can_request, 0)
  assert.equal(row.can_record, 0)
  assert.equal(row.pin, null)
  const dto = profileOf(f.store, created)
  assert.equal(dto.ageLimit, 12)
  assert.equal(dto.canRequest, false)
  assert.equal(titleLibraryHidden(f.store, dto, f.titles.arrival), true)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM seerr_migration_activations')!.n, 0)
  const after = protectedState(f.store)
  assert.deepEqual(after.accounts, before.accounts)
  assert.deepEqual(
    after.profiles.filter((p: any) => p.id !== created).map((p: any) => ({ ...p })),
    before.profiles.map((p: any) => ({ ...p, ...(p.id === f.kid ? { disabled: 1 } : {}) })),
  )
  assert.equal(storedOutcomes(f, view.id)['20'], 'imported')
  assert.deepEqual(acquisitionCalls(f), [])
})

test('target changes after confirmation refuse creation, source links decide eligibility, and a repeat move creates nothing twice', async (t) => {
  const f = await seerrFixture(t)
  bindExternalIdentity(f.store, {
    source: 'seerr',
    serverId: INSTANCE,
    kind: 'user',
    externalId: '6',
    nativeId: f.member,
  })
  const view = await reviewed(f)
  assert.equal(usersOf(view).get('6').createBlocked, CREATE_BLOCKED_TEXT.linked)
  const linked = await decide(f, view.id, '6', { ...newHousehold, username: 'guest' })
  assert.equal(linked.status, 409)
  assert.equal(linked.body.error, CREATE_BLOCKED_TEXT.linked)
  assert.equal(
    (
      await decide(f, view.id, '3', {
        kind: 'new-profile',
        accountId: f.familyAccount,
        name: 'Sam',
        ageLimit: null,
        historyWithoutRequestPermission: true,
      })
    ).status,
    200,
  )
  assert.equal((await confirm(f, view.id, (await viewOf(f, view.id)).digest)).status, 200)
  f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', f.familyAccount)
  const profilesBefore = f.store.all('SELECT * FROM profiles ORDER BY id')
  assert.equal((await f.drive(view.id)).state, 'completed')
  assert.equal(storedOutcomes(f, view.id)['20'], 'new-target-unavailable')
  assert.deepEqual(f.store.all('SELECT * FROM profiles ORDER BY id'), profilesBefore)
  assert.equal(linkedProfile(f, '3'), undefined)
  f.store.run('UPDATE accounts SET disabled=0 WHERE id=?', f.familyAccount)

  const { account, profileId } = await createSam(f)
  const accountsBefore = f.store.all('SELECT * FROM accounts ORDER BY id')
  const profilesAfter = f.store.all('SELECT * FROM profiles ORDER BY id')
  const interestsBefore = f.store.all('SELECT * FROM interests ORDER BY id')
  const third = await reviewed(f)
  const sam = usersOf(third).get('3')
  assert.equal(sam.proof, 'earlier-migration')
  assert.deepEqual(sam.decision, { kind: 'profile', profileId })
  assert.equal(sam.canCreate, false)
  assert.equal((await planned(f, third.id)).get('20').outcome, 'imported-earlier')
  assert.equal((await confirm(f, third.id, third.digest)).status, 200)
  assert.equal((await f.drive(third.id)).state, 'completed')
  assert.deepEqual(f.store.all('SELECT * FROM accounts ORDER BY id'), accountsBefore)
  assert.deepEqual(f.store.all('SELECT * FROM profiles ORDER BY id'), profilesAfter)
  assert.deepEqual(f.store.all('SELECT * FROM interests ORDER BY id'), interestsBefore)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM seerr_migration_created WHERE source_user_id=?', '3')!.n,
    1,
  )
  assert.deepEqual(seerrLinks(f), [
    ['1', f.owner],
    ['3', profileId],
    ['6', f.member],
  ])
  assert.equal(account.username, 'sam')
})

test('a restored backup keeps the waiting household, its placeholder and held history without replaying acquisition', async (t) => {
  const f = await seerrFixture(t)
  const { account } = await createSam(f)
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const backup = join(f.root, 'backup'),
    restoredRoot = join(f.root, 'restored')
  await createBackup({ database: f.dbPath, destination: backup })
  const result = await restoreBackup({ source: backup, destination: restoredRoot })
  const restored = new Store(result.database, f.storeOptions as never)
  t.after(() => restored.close())
  assert.equal(
    restored.one('SELECT password FROM accounts WHERE id=?', account.id)!.password,
    account.password,
  )
  assert.equal(
    restored.one(
      'SELECT COUNT(*) n FROM seerr_migration_activations WHERE account_id=?',
      account.id,
    )!.n,
    1,
  )
  assert.equal(
    Number(
      restored.one(
        'SELECT COUNT(*) n FROM request_import_holds h JOIN interests i ON i.id=h.interest_id JOIN profiles p ON p.id=i.profile_id WHERE p.account_id=? AND h.allowed_at IS NULL',
        account.id,
      )!.n,
    ),
    1,
  )
  configureAutomation(restored, profileOf(restored, f.owner), automation)
  const worker = new BackgroundWorker(restored)
  for (let i = 0; i < 6; i++) await worker.runOnce()
  assert.deepEqual(acquisitionCalls(f), [])
  assert.equal(approvedScope(restored, f.titles.sintel).approved, false)
})

test('a local Seerr person who carries a Jellyfin user id is refused a new household, before review and at the people step', async (t) => {
  const f = await seerrFixture(t)
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: JELLYFIN_SERVER,
    kind: 'user',
    externalId: JELLYFIN_USERS.kid,
    nativeId: f.kid,
  })
  const local = (f.seerr.users as Record<string, unknown>[]).find((u) => u.id === 3)!
  local.jellyfinUserId = JELLYFIN_USERS.kid
  const view = await reviewed(f)
  const sam = usersOf(view).get('3')
  assert.equal(sam.kind, 'local')
  assert.equal(sam.canCreate, false)
  assert.equal(sam.createBlocked, CREATE_BLOCKED_TEXT.jellyfin)
  assert.equal(sam.proof, null)
  const refused = await decide(f, view.id, '3', newHousehold)
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error, CREATE_BLOCKED_TEXT.jellyfin)
  assert.equal(f.store.one("SELECT 1 FROM accounts WHERE username='sam'"), undefined)

  assert.equal((await f.call(`${f.base}/migrations/${view.id}/cancel`, 'POST', {})).status, 200)
  local.jellyfinUserId = null
  const clean = await reviewed(f)
  assert.equal(usersOf(clean).get('3').canCreate, true)
  assert.equal((await decide(f, clean.id, '3', newHousehold)).status, 200)
  const digest = (await viewOf(f, clean.id)).digest
  f.store.run(
    "UPDATE seerr_migration_users SET jellyfin_user_id=? WHERE migration_id=? AND source_user_id='3'",
    JELLYFIN_USERS.kid,
    clean.id,
  )
  assert.equal(usersOf(await viewOf(f, clean.id)).get('3').problem, CREATE_BLOCKED_TEXT.jellyfin)
  assert.equal((await confirm(f, clean.id, digest)).status, 409)
  f.store.run(
    "UPDATE seerr_migration_users SET jellyfin_user_id=NULL WHERE migration_id=? AND source_user_id='3'",
    clean.id,
  )
  assert.equal((await confirm(f, clean.id, digest)).status, 200)
  f.store.run(
    "UPDATE seerr_migration_users SET jellyfin_user_id=? WHERE migration_id=? AND source_user_id='3'",
    JELLYFIN_USERS.kid,
    clean.id,
  )
  assert.equal((await f.drive(clean.id)).state, 'completed')
  assert.equal(f.store.one("SELECT 1 FROM accounts WHERE username='sam'"), undefined)
  assert.equal(storedOutcomes(f, clean.id)['20'], 'new-target-unavailable')
  assert.deepEqual(acquisitionCalls(f), [])
})
