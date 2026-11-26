import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store, id } from '../src/server/store.ts'
import { approvedScope } from '../src/server/acquisition.ts'
import { BackgroundWorker, configureAutomation } from '../src/server/jobs.ts'
import { profileDto } from '../src/server/domain.ts'
import {
  optInNotificationDelivery,
  runNotificationDeliveryPass,
} from '../src/server/notification-delivery.ts'
import { updateAcquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { bindExternalIdentity } from '../src/server/external-identities.ts'
import { ensureLibraryAccessSchema } from '../src/server/library-access.ts'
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

const profileOf = (store: Store, profileId: string) =>
  profileDto(
    store.one(
      `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
       FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
      profileId,
    )!,
  )

const acquisitionCalls = (f: Fixture) =>
  f.effects.acquisition.filter((c) => /\/(prowlarr|qb)\//.test(c))

const linkJellyfin = (f: Fixture, jellyfinUserId: string, profileId: string) =>
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: JELLYFIN_SERVER,
    kind: 'user',
    externalId: jellyfinUserId,
    nativeId: profileId,
  })

const unlinkJellyfin = (f: Fixture, jellyfinUserId: string) =>
  f.store.run(
    "DELETE FROM external_identities WHERE source='jellyfin' AND server_id=? AND kind='user' AND external_id=?",
    JELLYFIN_SERVER,
    jellyfinUserId,
  )

const withoutRequests = (f: Fixture, accountId: string) =>
  f.store.run('UPDATE accounts SET can_request=0 WHERE id=?', accountId)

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

async function outcomes(f: Fixture, migrationId: string) {
  return Object.fromEntries(
    [...(await planned(f, migrationId)).values()].map((r) => [r.sourceRequestId, r.outcome]),
  )
}

const storedOutcomes = (f: Fixture, migrationId: string) =>
  Object.fromEntries(
    f.store
      .all(
        'SELECT source_request_id,outcome FROM seerr_migration_requests WHERE migration_id=?',
        migrationId,
      )
      .map((r) => [r.source_request_id, r.outcome]),
  )

const confirm = (f: Fixture, migrationId: string, digest: string) =>
  f.call(`${f.base}/migrations/${migrationId}/confirm`, 'POST', { digest, acknowledge: true })

const seerrLinks = (f: Fixture) =>
  f.store
    .all(
      "SELECT external_id,native_id FROM external_identities WHERE source='seerr' AND server_id=? AND kind='user' ORDER BY CAST(external_id AS INTEGER)",
      INSTANCE,
    )
    .map((r) => [r.external_id, r.native_id])

const interestOf = (f: Fixture, profileId: string, titleId: string) =>
  f.store.one(
    'SELECT i.*,d.state,d.seasons,d.reviewed_by,d.updated_at decided_at FROM interests i JOIN request_decisions d ON d.interest_id=i.id WHERE i.profile_id=? AND i.title_id=?',
    profileId,
    titleId,
  )

const titleByTmdb = (f: Fixture, kind: string, tmdbId: number) =>
  f.store.one('SELECT title_id FROM title_metadata WHERE kind=? AND provider_id=?', kind, tmdbId)
    ?.title_id as string | undefined

async function quietWorkers(f: Fixture, store: Store, deliveredByAdministrator = 0) {
  const worker = new BackgroundWorker(store)
  for (let i = 0; i < 6; i++) await worker.runOnce()
  await runNotificationDeliveryPass(store)
  assert.deepEqual(acquisitionCalls(f), [])
  assert.equal(f.effects.notifications.length, deliveredByAdministrator)
  assert.equal(
    store.one("SELECT COUNT(*) n FROM notifications WHERE message<>'Your request was approved.'")!
      .n,
    0,
  )
  assert.equal(f.effects.downloads, 0)
  assert.equal(store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
}

const SOFIA_REQUESTS = ['13', '15', '18', '19', '22']
const HISTORY = ['13', '15', '19', '22']

test('a proven Seerr person whose profile cannot request stays mapped and keeps their history on hold only when chosen, with no new rights', async (t) => {
  const f = await seerrFixture(t)
  linkJellyfin(f, JELLYFIN_USERS.sofia, f.sofia)
  withoutRequests(f, f.familyAccount)
  for (const titleId of [f.titles.arrival, f.titles.heat, f.titles.severance, f.titles.blade])
    updateAcquisitionPolicy(f.store, f.store.one('SELECT * FROM titles WHERE id=?', titleId)!, {
      audioMode: 'auto',
      originalLanguage: 'en',
      minHeight: 0,
      maxHeight: null,
      note: '',
    })
  configureAutomation(f.store, profileOf(f.store, f.owner), automation)
  optInNotificationDelivery(f.store, profileOf(f.store, f.owner))
  optInNotificationDelivery(f.store, profileOf(f.store, f.sofia))
  const before = protectedState(f.store)

  const view = await reviewed(f)
  const users = usersOf(view)
  assert.deepEqual(users.get('2').decision, { kind: 'profile', profileId: f.sofia })
  assert.equal(users.get('2').proof, 'jellyfin-link')
  assert.equal(users.get('2').access, 'history-only')
  assert.equal(users.get('2').problem, null)
  assert.equal(users.get('1').access, 'requests')
  assert.equal(users.get('4').notice, 'jellyfin-not-linked')
  assert.equal(users.get('2').notice, null)
  assert.equal(users.get('3').notice, null)

  const omitted = await planned(f, view.id)
  for (const n of SOFIA_REQUESTS) {
    assert.equal(omitted.get(n).outcome, 'profile-cannot-request', n)
    assert.equal(omitted.get(n).historyOnly, false, n)
  }
  assert.equal(omitted.get('11').outcome, 'import')
  const omittedDigest = view.digest
  assert.equal(view.counts.historyOnly, 0)
  assert.equal(view.counts.toImport, 4)

  const refusedShape = await decide(f, view.id, '2', {
    kind: 'profile',
    profileId: f.sofia,
    historyWithoutRequestPermission: 'yes',
  })
  assert.equal(refusedShape.status, 400)
  const chosen = await decide(f, view.id, '2', {
    kind: 'profile',
    profileId: f.sofia,
    historyWithoutRequestPermission: true,
  })
  assert.equal(chosen.status, 200, chosen.text)
  assert.deepEqual(usersOf(chosen.body).get('2').decision, {
    kind: 'profile',
    profileId: f.sofia,
    historyWithoutRequestPermission: true,
  })
  const kept = await planned(f, view.id)
  for (const n of HISTORY) {
    assert.equal(kept.get(n).outcome, 'import', n)
    assert.equal(kept.get(n).historyOnly, true, n)
  }
  assert.equal(kept.get('18').outcome, 'title-conflict')
  assert.equal(kept.get('11').historyOnly, false)
  const current = await viewOf(f, view.id)
  assert.equal(current.counts.historyOnly, 4)
  assert.equal(current.counts.toImport, 8)
  assert.notEqual(current.digest, omittedDigest)
  assert.equal((await confirm(f, view.id, omittedDigest)).status, 409)

  const confirmed = await confirm(f, view.id, current.digest)
  assert.equal(confirmed.status, 200, confirmed.text)
  assert.equal((await f.drive(view.id)).state, 'completed')
  assert.deepEqual(acquisitionCalls(f), [])

  const severance = interestOf(f, f.sofia, f.titles.severance)!
  assert.equal(severance.requested_at, '2024-03-05 18:00:00')
  assert.equal(severance.state, 'pending')
  assert.equal(severance.seasons, '[1,2]')
  const heat = interestOf(f, f.sofia, f.titles.heat)!
  assert.equal(heat.state, 'approved')
  assert.equal(heat.reviewed_by, f.owner)
  assert.equal(heat.requested_at, '2024-04-07 10:00:00')
  const blade = interestOf(f, f.sofia, f.titles.blade)!
  const dune = titleByTmdb(f, 'movie', 693134)!
  const hold = (interestId: string) =>
    f.store.one('SELECT * FROM request_import_holds WHERE interest_id=?', interestId)!
  assert.equal(hold(blade.id).quality, '4k')
  assert.deepEqual(JSON.parse(hold(heat.id).source_statuses), ['failed'])
  for (const interest of [severance, heat, blade, interestOf(f, f.sofia, dune)!])
    assert.equal(hold(interest.id).allowed_at, null)
  assert.deepEqual(
    f.store
      .all(
        'SELECT source_request_id,profile_id,requested_by,source_status,quality FROM seerr_request_imports WHERE profile_id=? ORDER BY CAST(source_request_id AS INTEGER)',
        f.sofia,
      )
      .map((r) => [r.source_request_id, r.requested_by, r.source_status, r.quality]),
    [
      ['13', '2', 'pending', 'standard'],
      ['15', '2', 'approved', 'standard'],
      ['19', '2', 'failed', 'standard'],
      ['22', '2', 'approved', '4k'],
    ],
  )
  assert.deepEqual(seerrLinks(f), [
    ['1', f.owner],
    ['2', f.sofia],
  ])
  const after = protectedState(f.store)
  assert.deepEqual(after.accounts, before.accounts)
  assert.deepEqual(after.profiles, before.profiles)
  assert.deepEqual(after.policies, before.policies)
  assert.deepEqual(after.jellyfinIdentities, before.jellyfinIdentities)
  for (const titleId of [f.titles.severance, f.titles.heat, f.titles.blade, dune])
    assert.equal(approvedScope(f.store, titleId).approved, false, titleId)
  await quietWorkers(f, f.store)

  const report = (await f.call(`${f.base}/migrations/${view.id}/report`)).body
  assert.equal(report.historyOnly, 4)
  assert.equal(report.imported.people, 2)

  const newRequest = await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.sintel}`, 'POST', {})
  assert.equal(newRequest.status, 403)
  const holds = new Map<string, any>(
    (await f.call(`${f.base}/holds?offset=0`)).body.items.map((h: any) => [h.interestId, h]),
  )
  assert.equal(holds.get(heat.id).canAllow, false)
  assert.match(holds.get(heat.id).allowBlocked, /can’t make requests/)
  const release = await f.call(`${f.base}/holds/${heat.id}/allow`, 'POST', {})
  assert.equal(release.status, 409)
  const approval = await f.call(`manage/review/${severance.id}`, 'POST', {
    state: 'approved',
    note: '',
  })
  assert.equal(approval.status, 200, approval.text)
  assert.equal(hold(severance.id).allowed_at, null)
  assert.equal(approvedScope(f.store, f.titles.severance).approved, false)
  const withdrawn = await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.heat}`, 'DELETE')
  assert.equal(withdrawn.status, 200, withdrawn.text)
  await quietWorkers(f, f.store, 1)
  assert.deepEqual(
    f.store
      .all('SELECT profile_id,title_id,kind FROM notifications')
      .map((r) => [r.profile_id, r.title_id, r.kind]),
    [[f.sofia, f.titles.severance, 'request']],
  )

  const reopened = f.reopen()
  await quietWorkers(f, reopened, 1)
  const second = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(second.status, 201)
  const secondView = await f.drive(second.body.id)
  assert.equal(usersOf(secondView).get('2').proof, 'earlier-migration')
  assert.deepEqual(usersOf(secondView).get('2').decision, {
    kind: 'profile',
    profileId: f.sofia,
  })
  const repeat = await outcomes(f, second.body.id)
  for (const n of HISTORY) assert.equal(repeat[n], 'imported-earlier', n)
  assert.equal(repeat['18'], 'profile-cannot-request')
  const interestsBefore = reopened.all('SELECT * FROM interests ORDER BY id')
  const decisionsBefore = reopened.all('SELECT * FROM request_decisions ORDER BY interest_id')
  assert.equal((await confirm(f, second.body.id, secondView.digest)).status, 200)
  assert.equal((await f.drive(second.body.id)).state, 'completed')
  assert.deepEqual(reopened.all('SELECT * FROM interests ORDER BY id'), interestsBefore)
  assert.deepEqual(
    reopened.all('SELECT * FROM request_decisions ORDER BY interest_id'),
    decisionsBefore,
  )
  assert.equal(interestOf(f, f.sofia, f.titles.heat)!.withdrawn, 1)
  assert.equal(interestOf(f, f.sofia, f.titles.severance)!.state, 'approved')
  await quietWorkers(f, reopened, 1)

  reopened.run('UPDATE accounts SET can_request=1 WHERE id=?', f.familyAccount)
  await quietWorkers(f, reopened, 1)
  const stillHeld = await f.callAs(f.sofiaRaw, f.sofia, `requests/${dune}`)
  assert.equal(stillHeld.body.importHold.state, 'held')
  assert.equal(approvedScope(reopened, dune).approved, false)
  const allowed = await f.call(
    `${f.base}/holds/${interestOf(f, f.sofia, dune)!.id}/allow`,
    'POST',
    {},
  )
  assert.equal(allowed.status, 200, allowed.text)
  assert.equal(allowed.body.hold.state, 'allowed')
  assert.equal(approvedScope(reopened, dune).approved, true)
})

test('a manual choice cannot contradict a proven Jellyfin or Seerr identity, and identity changes after confirmation refuse and bind nothing', async (t) => {
  const f = await seerrFixture(t)
  linkJellyfin(f, JELLYFIN_USERS.sofia, f.member)
  const view = await reviewed(f)
  assert.deepEqual(usersOf(view).get('2').decision, { kind: 'profile', profileId: f.member })

  const contradicting = await decide(f, view.id, '2', { kind: 'profile', profileId: f.sofia })
  assert.equal(contradicting.status, 409)
  assert.match(contradicting.text, /Jellyfin account is linked to another Lantern profile/)
  assert.deepEqual(usersOf(await viewOf(f, view.id)).get('2').decision, {
    kind: 'profile',
    profileId: f.member,
  })
  const otherJellyfin = await decide(f, view.id, '4', { kind: 'profile', profileId: f.member })
  assert.equal(otherJellyfin.status, 409)
  assert.match(otherJellyfin.text, /different Jellyfin person/)
  const ownerTaken = await decide(f, view.id, '4', { kind: 'profile', profileId: f.owner })
  assert.equal(ownerTaken.status, 409)
  assert.equal((await decide(f, view.id, '4', { kind: 'profile', profileId: f.kid })).status, 200)
  assert.equal((await decide(f, view.id, '3', { kind: 'profile', profileId: f.sofia })).status, 200)
  const chosen = await viewOf(f, view.id)
  assert.equal(usersOf(chosen).get('4').notice, 'jellyfin-not-linked')
  assert.equal(usersOf(chosen).get('4').problem, null)
  const reviewedDigest = chosen.digest

  linkJellyfin(f, JELLYFIN_USERS.kid, f.sofia)
  const conflicted = await viewOf(f, view.id)
  assert.match(usersOf(conflicted).get('4').problem, /Jellyfin account is linked to another/)
  assert.equal(usersOf(conflicted).get('3').problem, null)
  assert.notEqual(conflicted.digest, reviewedDigest)
  assert.equal((await outcomes(f, view.id))['17'], 'identity-conflict')
  const refused = await confirm(f, view.id, reviewedDigest)
  assert.equal(refused.status, 409)
  assert.equal((await confirm(f, view.id, conflicted.digest)).status, 409)
  unlinkJellyfin(f, JELLYFIN_USERS.kid)
  assert.equal((await viewOf(f, view.id)).digest, reviewedDigest)

  assert.equal((await confirm(f, view.id, reviewedDigest)).status, 200)
  const spare = id()
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES (?,?,'Spare','blue',NULL,0)",
    spare,
    f.ownerAccount,
  )
  unlinkJellyfin(f, JELLYFIN_USERS.sofia)
  unlinkJellyfin(f, JELLYFIN_USERS.pedro)
  linkJellyfin(f, JELLYFIN_USERS.pedro, spare)
  bindExternalIdentity(f.store, {
    source: 'seerr',
    serverId: INSTANCE,
    kind: 'user',
    externalId: '6',
    nativeId: f.kid,
  })
  assert.equal((await f.drive(view.id)).state, 'completed')
  const applied = storedOutcomes(f, view.id)
  for (const n of HISTORY) assert.equal(applied[n], 'identity-changed', n)
  assert.equal(applied['18'], 'title-conflict')
  for (const n of ['11', '12', '14', '16']) assert.equal(applied[n], 'identity-conflict', n)
  assert.equal(applied['20'], 'imported')
  const sintel = interestOf(f, f.sofia, f.titles.sintel)!
  assert.equal(sintel.reviewed_by, null)
  const sintelImport = f.store.one(
    "SELECT modified_by,modified_by_profile FROM seerr_request_imports WHERE source_request_id='20'",
  )!
  assert.equal(sintelImport.modified_by, '1')
  assert.equal(sintelImport.modified_by_profile, null)
  assert.equal(applied['17'], 'not-classified-for-profile')
  assert.deepEqual(seerrLinks(f), [
    ['3', f.sofia],
    ['6', f.kid],
  ])
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM interests WHERE profile_id IN (?,?)', f.owner, f.member)!.n,
    0,
  )
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM seerr_request_imports WHERE requested_by IN ('1','2')")!.n,
    0,
  )
  assert.deepEqual(acquisitionCalls(f), [])
})

test('the permission basis, target and ceilings are pinned by the review and a mid-apply permission change refuses instead of falling back', async (t) => {
  const f = await seerrFixture(t)
  linkJellyfin(f, JELLYFIN_USERS.sofia, f.sofia)
  withoutRequests(f, f.familyAccount)
  const view = await reviewed(f)
  const keep = { kind: 'profile', profileId: f.sofia, historyWithoutRequestPermission: true }
  assert.equal((await decide(f, view.id, '2', keep)).status, 200)
  const historyDigest = (await viewOf(f, view.id)).digest

  f.store.run('UPDATE accounts SET can_request=1 WHERE id=?', f.familyAccount)
  const granted = await viewOf(f, view.id)
  assert.equal(usersOf(granted).get('2').access, 'requests')
  assert.notEqual(granted.digest, historyDigest)
  assert.equal((await planned(f, view.id)).get('13').historyOnly, false)
  assert.equal((await confirm(f, view.id, historyDigest)).status, 409)
  withoutRequests(f, f.familyAccount)
  assert.equal((await viewOf(f, view.id)).digest, historyDigest)

  assert.equal(
    (await decide(f, view.id, '3', { kind: 'profile', profileId: f.member })).status,
    200,
  )
  assert.notEqual((await viewOf(f, view.id)).digest, historyDigest)
  assert.equal((await decide(f, view.id, '3', { kind: 'skip' })).status, 200)
  assert.equal((await viewOf(f, view.id)).digest, historyDigest)

  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.member)
  const disabled = await decide(f, view.id, '3', { kind: 'profile', profileId: f.member })
  assert.equal(disabled.status, 409)
  assert.match(disabled.text, /not available/)
  f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', f.member)
  const demo = f.store.one("SELECT id FROM profiles WHERE account_id='demo-household'")
  if (demo) {
    const refusedDemo = await decide(f, view.id, '3', { kind: 'profile', profileId: demo.id })
    assert.equal(refusedDemo.status, 409)
  }
  assert.equal(
    (await viewOf(f, view.id)).profiles.some((p: any) => p.id === demo?.id),
    false,
  )

  f.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', f.familyAccount)
  const ceiling = await outcomes(f, view.id)
  assert.equal(ceiling['13'], 'not-classified-for-profile')
  assert.equal(ceiling['19'], 'not-classified-for-profile')
  assert.equal(ceiling['22'], 'not-classified-for-profile')
  assert.equal(ceiling['15'], 'import')
  f.store.run('UPDATE accounts SET age_limit=16 WHERE id=?', f.familyAccount)
  ensureLibraryAccessSchema(f.store)
  f.store.run(
    "INSERT INTO library_access_scopes (subject,subject_id,libraries,origin,revision,updated_at) VALUES ('account',?,'[]','jellyfin-migration',1,?)",
    f.familyAccount,
    Date.now(),
  )
  const scoped = await outcomes(f, view.id)
  assert.equal(scoped['22'], 'outside-profile-libraries')
  assert.equal(scoped['13'], 'import')
  assert.equal(scoped['19'], 'import')
  const scopedView = await viewOf(f, view.id)
  assert.equal(scopedView.counts.historyOnly, 3)
  const before = protectedState(f.store)

  assert.equal((await confirm(f, view.id, scopedView.digest)).status, 200)
  f.store.run('UPDATE accounts SET can_request=1 WHERE id=?', f.familyAccount)
  assert.equal((await f.drive(view.id)).state, 'completed')
  const applied = storedOutcomes(f, view.id)
  for (const n of ['13', '15', '19']) assert.equal(applied[n], 'permission-changed', n)
  assert.equal(applied['22'], 'outside-profile-libraries')
  assert.equal(applied['11'], 'imported')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM interests WHERE profile_id=?', f.sofia)!.n, 0)
  assert.equal(titleByTmdb(f, 'movie', 693134), undefined)
  assert.deepEqual(seerrLinks(f), [
    ['1', f.owner],
    ['2', f.sofia],
  ])
  const after = protectedState(f.store)
  assert.deepEqual(
    after.accounts.map((a: any) => ({ ...a, can_request: undefined })),
    before.accounts.map((a: any) => ({ ...a, can_request: undefined })),
  )
  assert.deepEqual(after.profiles, before.profiles)
  assert.deepEqual(acquisitionCalls(f), [])
})

test('the people step links only people whose reviewed proof, profile and Seerr link still hold, including people without requests', async (t) => {
  const f = await seerrFixture(t)
  const quietJellyfin = '3f1e2d3c4b5a69788796a5b4c3d2e1f0'
  const template: Record<string, unknown> = f.seerr.users[5]
  ;(f.seerr.users as Record<string, unknown>[]).push(
    {
      ...template,
      id: 7,
      displayName: 'Quiet',
      email: 'quiet@example.invalid',
      jellyfinUsername: 'quiet',
      jellyfinUserId: quietJellyfin,
      userType: 3,
    },
    { ...template, id: 8, displayName: 'Lurker', email: 'lurker@example.invalid', userType: 2 },
  )
  linkJellyfin(f, quietJellyfin, f.member)
  bindExternalIdentity(f.store, {
    source: 'seerr',
    serverId: INSTANCE,
    kind: 'user',
    externalId: '3',
    nativeId: f.sofia,
  })
  const view = await reviewed(f)
  const users = usersOf(view)
  assert.equal(users.get('7').requests, 0)
  assert.equal(users.get('7').proof, 'jellyfin-link')
  assert.deepEqual(users.get('7').decision, { kind: 'profile', profileId: f.member })
  assert.equal(users.get('3').proof, 'earlier-migration')
  assert.equal((await decide(f, view.id, '8', { kind: 'profile', profileId: f.kid })).status, 200)

  const reviewedDigest = (await viewOf(f, view.id)).digest
  unlinkJellyfin(f, quietJellyfin)
  const unproven = await viewOf(f, view.id)
  assert.equal(usersOf(unproven).get('7').problem, null)
  assert.notEqual(unproven.digest, reviewedDigest)
  assert.equal((await confirm(f, view.id, reviewedDigest)).status, 409)
  linkJellyfin(f, quietJellyfin, f.member)
  assert.equal((await viewOf(f, view.id)).digest, reviewedDigest)
  assert.equal((await confirm(f, view.id, reviewedDigest)).status, 200)

  f.store.run(
    "DELETE FROM external_identities WHERE source='seerr' AND server_id=? AND external_id='3'",
    INSTANCE,
  )
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.kid)
  const confirmedView = await viewOf(f, view.id)
  const people = await f.call(`${f.base}/migrations/${view.id}/steps`, 'POST', {
    step: confirmedView.step + 1,
  })
  assert.equal(people.status, 200, people.text)
  assert.deepEqual(seerrLinks(f), [
    ['1', f.owner],
    ['7', f.member],
  ])
  unlinkJellyfin(f, JELLYFIN_USERS.pedro)
  assert.equal((await f.drive(view.id)).state, 'completed')
  assert.deepEqual(seerrLinks(f), [
    ['1', f.owner],
    ['7', f.member],
  ])
  const applied = storedOutcomes(f, view.id)
  assert.equal(applied['20'], 'identity-changed')
  for (const n of ['11', '12', '14', '16']) assert.equal(applied[n], 'identity-changed', n)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM interests WHERE profile_id=?', f.owner)!.n, 0)
  assert.equal(interestOf(f, f.sofia, f.titles.sintel), undefined)
  assert.deepEqual(acquisitionCalls(f), [])
})
