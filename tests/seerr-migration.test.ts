import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, id } from '../src/server/store.ts'
import { approvedScope } from '../src/server/acquisition.ts'
import { BackgroundWorker, configureAutomation } from '../src/server/jobs.ts'
import { profileDto, requestTitle, requests } from '../src/server/domain.ts'
import {
  optInNotificationDelivery,
  runNotificationDeliveryPass,
} from '../src/server/notification-delivery.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { updateAcquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { seerrConfiguration } from '../src/server/seerr-migration-source.ts'
import { excludeUnreadableTitle } from '../src/server/seerr-migration.ts'
import {
  INSTANCE,
  JELLYFIN_SERVER,
  OTHER_INSTANCE,
  SEERR_KEY,
  TMDB,
  protectedState,
  seerrFixture,
} from './helpers/seerr-migration.ts'

const automation = {
  acquisition: true,
  library: false,
  iptv: false,
  searchMinutes: 30,
  libraryMinutes: 60,
  iptvMinutes: 360,
}

type Fixture = Awaited<ReturnType<typeof seerrFixture>>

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

function nativePreconditions(f: Fixture) {
  const interest = id()
  f.store.run(
    "INSERT INTO interests (id,profile_id,title_id,requested_at,withdrawn) VALUES (?,?,?,'2023-06-01 10:00:00',1)",
    interest,
    f.owner,
    f.titles.blade,
  )
  f.store.run(
    "INSERT INTO request_decisions (interest_id,state,seasons,updated_at) VALUES (?,'approved','null','2023-06-01 10:00:00')",
    interest,
  )
  return interest
}

async function reviewed(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(started.status, 201, JSON.stringify(started.body))
  const view = await f.drive(started.body.id)
  assert.equal(view.state, 'review', JSON.stringify(view))
  return view
}

async function decide(
  f: Fixture,
  migrationId: string,
  sourceUserId: string,
  profileId: string | null,
) {
  return f.call(`${f.base}/migrations/${migrationId}/users/${sourceUserId}`, 'POST', {
    decision: profileId ? { kind: 'profile', profileId } : { kind: 'skip' },
  })
}

async function allRequests(f: Fixture, migrationId: string) {
  const page = await f.call(`${f.base}/migrations/${migrationId}/requests?offset=0`)
  assert.equal(page.status, 200, JSON.stringify(page.body))
  return new Map<string, any>(page.body.items.map((r: any) => [r.sourceRequestId, r]))
}

async function textInDatabase(store: Store, root: string) {
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const names = (await readdir(root)).filter((n) => n.startsWith('lantern.sqlite'))
  return (await Promise.all(names.map((n) => readFile(join(root, n)))))
    .map((b) => b.toString('latin1'))
    .join('\n')
}

test('baseline: an approved request row with no import hold is dispatched by the background worker', async (t) => {
  const f = await seerrFixture(t)
  updateAcquisitionPolicy(
    f.store,
    f.store.one('SELECT * FROM titles WHERE id=?', f.titles.sintel)!,
    {
      audioMode: 'auto',
      originalLanguage: 'en',
      minHeight: 0,
      maxHeight: null,
      note: '',
    },
  )
  const interest = id()
  f.store.run(
    "INSERT INTO interests (id,profile_id,title_id,requested_at) VALUES (?,?,?,'2024-04-08 10:00:00')",
    interest,
    f.owner,
    f.titles.sintel,
  )
  f.store.run(
    "INSERT INTO request_decisions (interest_id,state,seasons,updated_at) VALUES (?,'approved','null','2024-04-08 11:00:00')",
    interest,
  )
  configureAutomation(f.store, profileOf(f.store, f.owner), automation)
  const worker = new BackgroundWorker(f.store)
  for (let i = 0; i < 3; i++) await worker.runOnce()
  assert.equal(approvedScope(f.store, f.titles.sintel).approved, true)
  assert.equal(f.effects.downloads, 1)
  assert.ok(acquisitionCalls(f).includes('GET /prowlarr/api/v1/search'))
})

test('a reviewed Seerr move imports requests on hold through the production routes with no acquisition or notification effects', async (t) => {
  const f = await seerrFixture(t)
  const withdrawn = nativePreconditions(f)
  for (const titleId of [f.titles.arrival, f.titles.sintel, f.titles.heat])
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
  const titlesBefore = new Set(f.store.all('SELECT id FROM titles').map((r) => r.id))
  const before = protectedState(f.store)

  const status = await f.call(f.base)
  assert.equal(status.status, 200)
  assert.deepEqual(status.body.configuration, { state: 'ready', jellyfinLinks: true })
  const denied = await f.callAs(f.sofiaRaw, f.sofia, f.base)
  assert.equal(denied.status, 403)

  const view = await reviewed(f)
  assert.ok(f.seerr.log.every((l) => l.method === 'GET'))
  assert.ok(
    f.seerr.log.every((l) =>
      /^\/api\/v1\/(settings\/public|user|request|request\/\d+|movie\/\d+|tv\/\d+)(\?|$)/.test(
        l.path,
      ),
    ),
  )
  assert.ok(
    f.seerr.log
      .filter((l) => l.path !== '/api/v1/settings/public')
      .every((l) => l.key === SEERR_KEY),
  )
  assert.deepEqual(
    f.seerr.log
      .filter((l) => /\/(movie|tv)\//.test(l.path))
      .map((l) => l.path)
      .sort(),
    [`/api/v1/movie/${TMDB.dune}`, `/api/v1/movie/${TMDB.unrated}`, `/api/v1/tv/${TMDB.expanse}`],
  )

  const users = new Map<string, any>(view.users.map((u: any) => [u.sourceUserId, u]))
  assert.deepEqual(users.get('1').decision, { kind: 'profile', profileId: f.owner })
  assert.equal(users.get('1').proof, 'jellyfin-link')
  for (const other of ['2', '3', '4', '5'])
    assert.deepEqual(users.get(other).decision, { kind: 'skip' })
  assert.equal(users.get('3').username, 'sofia')

  assert.equal((await decide(f, view.id, '2', f.sofia)).status, 200)
  const clash = await decide(f, view.id, '3', f.sofia)
  assert.equal(clash.status, 409)
  assert.match(clash.body.error ?? clash.text, /already going to this profile/)
  assert.equal((await decide(f, view.id, '4', f.kid)).status, 200)

  const planned = await allRequests(f, view.id)
  const outcome = (n: number) => planned.get(String(n)).outcome
  assert.deepEqual(
    Object.fromEntries([...planned.values()].map((r) => [r.sourceRequestId, r.outcome])),
    {
      '11': 'import',
      '12': 'import',
      '13': 'import',
      '14': 'already-in-lantern',
      '15': 'import',
      '16': 'import',
      '17': 'not-classified-for-profile',
      '18': 'title-conflict',
      '19': 'import',
      '20': 'person-not-mapped',
      '21': 'person-not-mapped',
      '22': 'import',
    },
  )
  assert.equal(outcome(15), 'import')
  assert.equal(planned.get('15').newTitle, true)
  assert.equal(planned.get('15').titleName, 'Dune: Part Two')
  assert.deepEqual(planned.get('13').missingSeasons, [3])
  assert.equal(planned.get('12').quality, '4k')
  assert.equal(planned.get('19').status, 'failed')
  assert.equal(planned.get('13').sourceAvailability, 'available')

  const current = (await f.call(`${f.base}/migrations/${view.id}`)).body
  assert.equal(current.counts.toImport, 7)
  assert.equal(current.counts.newTitles, 2)
  const wrong = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: 'a'.repeat(64),
    acknowledge: true,
  })
  assert.equal(wrong.status, 409)
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: current.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  assert.equal(confirmed.body.duplicate, false)
  const again = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: current.digest,
    acknowledge: true,
  })
  assert.equal(again.body.duplicate, true)

  const applied = await f.drive(view.id)
  assert.equal(applied.state, 'completed')
  assert.deepEqual(acquisitionCalls(f), [])
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)

  const interest = (profileId: string, titleId: string) =>
    f.store.one(
      'SELECT i.*,d.state,d.seasons,d.reviewed_by,d.updated_at decided_at,d.note FROM interests i JOIN request_decisions d ON d.interest_id=i.id WHERE i.profile_id=? AND i.title_id=?',
      profileId,
      titleId,
    )
  const arrival = interest(f.owner, f.titles.arrival)!
  assert.equal(arrival.requested_at, '2024-01-10 08:30:00')
  assert.equal(arrival.decided_at, '2024-02-01 09:00:00')
  assert.equal(arrival.state, 'approved')
  assert.equal(arrival.reviewed_by, f.owner)
  assert.equal(arrival.seasons, 'null')
  const hold = (interestId: string) =>
    f.store.one('SELECT * FROM request_import_holds WHERE interest_id=?', interestId)!
  assert.equal(hold(arrival.id).quality, 'both')
  assert.deepEqual(JSON.parse(hold(arrival.id).source_statuses), ['approved', 'completed'])

  const severance = interest(f.sofia, f.titles.severance)!
  assert.equal(severance.state, 'pending')
  assert.equal(severance.seasons, '[1,2]')
  assert.equal(severance.reviewed_by, null)

  const dune = f.store.one(
    'SELECT t.*,m.provider_id FROM titles t JOIN title_metadata m ON m.title_id=t.id WHERE m.kind=? AND m.provider_id=?',
    'movie',
    TMDB.dune,
  )!
  assert.equal(dune.name, 'Dune: Part Two')
  assert.equal(dune.year, 2024)
  assert.equal(dune.age_rating, 12)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files WHERE title_id=?', dune.id)!.n, 0)
  assert.equal(interest(f.sofia, dune.id)!.reviewed_by, f.owner)
  const expanse = f.store.one(
    "SELECT t.* FROM titles t JOIN title_metadata m ON m.title_id=t.id WHERE m.kind='series' AND m.provider_id=?",
    TMDB.expanse,
  )!
  assert.equal(expanse.age_rating, 16)
  assert.deepEqual(
    f.store
      .all(
        'SELECT number,episode_count FROM title_seasons WHERE title_id=? ORDER BY number',
        expanse.id,
      )
      .map((r) => [r.number, r.episode_count]),
    [
      [1, 10],
      [2, 13],
    ],
  )
  assert.equal(interest(f.owner, expanse.id)!.state, 'declined')
  assert.equal(interest(f.sofia, f.titles.heat)!.state, 'approved')
  assert.equal(hold(interest(f.sofia, f.titles.blade)!.id).quality, '4k')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM titles WHERE name=?', 'Unrated Discovery')!.n, 0)

  const blade = f.store.one('SELECT * FROM interests WHERE id=?', withdrawn)!
  assert.equal(blade.withdrawn, 1)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM request_import_holds WHERE interest_id=?', withdrawn)!.n,
    0,
  )
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM seerr_request_imports WHERE source_request_id='14'")!.n,
    0,
  )

  for (const titleId of [
    f.titles.arrival,
    f.titles.severance,
    f.titles.heat,
    f.titles.blade,
    dune.id,
    expanse.id,
  ])
    assert.equal(approvedScope(f.store, titleId).approved, false, titleId)
  assert.deepEqual(
    f.store
      .all('SELECT DISTINCT kind FROM request_events WHERE profile_id IN (?,?)', f.owner, f.sofia)
      .map((r) => r.kind),
    ['requested'],
  )

  const after = protectedState(f.store)
  assert.deepEqual(after.files, before.files)
  assert.deepEqual(after.episodes, before.episodes)
  assert.deepEqual(after.viewing, before.viewing)
  assert.deepEqual(after.progress, before.progress)
  assert.deepEqual(after.accounts, before.accounts)
  assert.deepEqual(after.profiles, before.profiles)
  assert.deepEqual(after.jellyfinIdentities, before.jellyfinIdentities)
  assert.deepEqual(after.policies, before.policies)
  assert.deepEqual(
    after.existingTitles.filter((r) => titlesBefore.has(r.id)),
    before.existingTitles,
  )
  assert.deepEqual(
    f.store
      .all(
        "SELECT external_id,native_id FROM external_identities WHERE source='seerr' AND server_id=? AND kind='user' ORDER BY CAST(external_id AS INTEGER)",
        INSTANCE,
      )
      .map((r) => [r.external_id, r.native_id]),
    [
      ['1', f.owner],
      ['2', f.sofia],
      ['4', f.kid],
    ],
  )
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM external_identities WHERE source='jellyfin' AND server_id=?",
      JELLYFIN_SERVER,
    )!.n,
    1,
  )

  const raw = await textInDatabase(f.store, f.root)
  for (const secret of [
    SEERR_KEY,
    'leaked-jellyfin-token',
    'never-store',
    'plex-token',
    '@example.invalid',
    'upstream failure',
  ])
    assert.equal(raw.includes(secret), false, secret)

  const worker = new BackgroundWorker(f.store)
  for (let i = 0; i < 6; i++) await worker.runOnce()
  await runNotificationDeliveryPass(f.store)
  assert.deepEqual(acquisitionCalls(f), [])
  assert.deepEqual(f.effects.notifications, [])
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)

  const reopened = f.reopen()
  const restarted = new BackgroundWorker(reopened)
  for (let i = 0; i < 6; i++) await restarted.runOnce()
  await runNotificationDeliveryPass(reopened)
  assert.deepEqual(acquisitionCalls(f), [])
  assert.deepEqual(f.effects.notifications, [])

  const sofiaView = await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.heat}`)
  assert.equal(sofiaView.status, 200)
  assert.equal(sofiaView.body.importHold.state, 'held')
  assert.equal(sofiaView.body.review.state, 'approved')
  const withdrawnHeat = await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.heat}`, 'DELETE')
  assert.equal(withdrawnHeat.status, 200)
  assert.equal(withdrawnHeat.body.status, 'withdrawn')

  const pendingReview = await f.call(`manage/review/${severance.id}`, 'POST', {
    state: 'approved',
    note: '',
  })
  assert.equal(pendingReview.status, 200)
  assert.equal(approvedScope(reopened, f.titles.severance).approved, true)
  assert.equal(
    (await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.severance}`)).body.importHold.state,
    'allowed',
  )

  const held = await f.call(`${f.base}/holds?offset=0`)
  assert.equal(held.status, 200)
  const heldBy = new Map<string, any>(held.body.items.map((h: any) => [h.titleId, h]))
  assert.equal(heldBy.get(f.titles.arrival).availability, 'ready')
  assert.equal(heldBy.get(f.titles.arrival).fourKAvailable, false)
  assert.deepEqual(heldBy.get(f.titles.arrival).sourceRequestIds, ['11', '12'])
  assert.equal(heldBy.has(f.titles.heat), false)
  assert.equal(heldBy.has(f.titles.severance), false)

  const fourK = heldBy.get(f.titles.blade)
  const refused4k = await f.call(`${f.base}/holds/${fourK.interestId}/allow`, 'POST', {})
  assert.equal(refused4k.status, 409)
  assert.match(refused4k.text, /4K/)
  assert.equal(approvedScope(reopened, f.titles.blade).approved, false)
  const memberDenied = await f.callAs(
    f.sofiaRaw,
    f.sofia,
    `${f.base}/holds/${fourK.interestId}/allow`,
    'POST',
    {},
  )
  assert.equal(memberDenied.status, 403)
  const allowed4k = await f.call(`${f.base}/holds/${fourK.interestId}/allow`, 'POST', {
    acknowledgeQuality: true,
  })
  assert.equal(allowed4k.status, 200, allowed4k.text)
  assert.equal(allowed4k.body.hold.state, 'allowed')
  assert.equal(approvedScope(reopened, f.titles.blade).approved, true)

  const report = await f.call(`${f.base}/migrations/${view.id}/report`)
  assert.equal(report.status, 200)
  assert.deepEqual(report.body.imported, { requests: 7, titles: 6, people: 2, newTitles: 2 })
  assert.equal(report.body.availability.fourKRequested, 2)
  assert.equal(report.body.availability.fourKAvailable, 0)
  assert.equal(report.body.availability.seerrSaidAvailableButNotInLantern, 2)
  assert.deepEqual(
    Object.fromEntries(report.body.notImported.map((o: any) => [o.outcome, o.count])),
    {
      'already-in-lantern': 1,
      'not-classified-for-profile': 1,
      'title-conflict': 1,
      'person-not-mapped': 2,
    },
  )

  requestTitle(reopened, profileOf(reopened, f.owner), f.titles.sintel)
  assert.equal(approvedScope(reopened, f.titles.sintel).approved, true)
  const control = new BackgroundWorker(reopened)
  const sintelJob = () =>
    reopened.one('SELECT 1 FROM download_jobs WHERE title_id=?', f.titles.sintel)
  for (let i = 0; i < 12 && !sintelJob(); i++) await control.runOnce()
  assert.ok(sintelJob())
  assert.ok(f.effects.downloads >= 1)
  for (const titleId of [f.titles.arrival, f.titles.heat, dune.id, expanse.id])
    assert.equal(
      reopened.one('SELECT COUNT(*) n FROM download_jobs WHERE title_id=?', titleId)!.n,
      0,
    )
  assert.equal(
    reopened.one(
      "SELECT COUNT(*) n FROM notifications WHERE title_id=? AND kind='available'",
      f.titles.arrival,
    )!.n,
    0,
  )

  const second = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(second.status, 201)
  const secondView = await f.drive(second.body.id)
  const secondUsers = new Map<string, any>(secondView.users.map((u: any) => [u.sourceUserId, u]))
  assert.equal(secondUsers.get('2').proof, 'earlier-migration')
  assert.deepEqual(secondUsers.get('2').decision, { kind: 'profile', profileId: f.sofia })
  const repeat = await allRequests(f, second.body.id)
  for (const n of ['11', '12', '13', '15', '16', '19', '22'])
    assert.equal(repeat.get(n).outcome, 'imported-earlier', n)
  assert.equal(repeat.get('14').outcome, 'already-in-lantern')
  const interestsBefore = reopened.one('SELECT COUNT(*) n FROM interests')!.n
  await f.call(`${f.base}/migrations/${second.body.id}/confirm`, 'POST', {
    digest: secondView.digest,
    acknowledge: true,
  })
  assert.equal((await f.drive(second.body.id)).state, 'completed')
  assert.equal(reopened.one('SELECT COUNT(*) n FROM interests')!.n, interestsBefore)
  assert.equal(interest(f.sofia, f.titles.heat)!.withdrawn, 1)
  assert.equal(interest(f.sofia, f.titles.severance)!.reviewed_by, f.owner)
})

async function importAll(f: Fixture) {
  const view = await reviewed(f)
  await decide(f, view.id, '2', f.sofia)
  const digest = (await f.call(`${f.base}/migrations/${view.id}`)).body.digest
  await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', { digest, acknowledge: true })
  assert.equal((await f.drive(view.id)).state, 'completed')
  return view
}

const interestOf = (f: Fixture, profileId: string, titleId: string) =>
  f.store.one(
    'SELECT i.*,d.state,d.seasons FROM interests i JOIN request_decisions d ON d.interest_id=i.id WHERE i.profile_id=? AND i.title_id=?',
    profileId,
    titleId,
  )!

const duneTitle = (f: Fixture) =>
  f.store.one(
    "SELECT title_id FROM title_metadata WHERE kind='movie' AND provider_id=?",
    TMDB.dune,
  )!.title_id as string

test('native approval of an old imported request honours today’s allowance while ordinary approvals are unchanged', async (t) => {
  const f = await seerrFixture(t)
  await importAll(f)
  f.store.run('UPDATE accounts SET request_limit=1 WHERE id=?', f.familyAccount)
  f.store.run(
    'INSERT INTO request_policies (account_id,requires_approval) VALUES (?,1)',
    f.familyAccount,
  )
  const native = await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.sintel}`, 'POST', {})
  assert.equal(native.status, 201, native.text)
  assert.equal(native.body.review.state, 'pending')
  const severance = interestOf(f, f.sofia, f.titles.severance)
  assert.equal(severance.state, 'pending')
  const eventsBefore = f.store.one('SELECT COUNT(*) n FROM request_events')!.n
  const refused = await f.call(`manage/review/${severance.id}`, 'POST', {
    state: 'approved',
    note: '',
  })
  assert.equal(refused.status, 429, refused.text)
  assert.equal(interestOf(f, f.sofia, f.titles.severance).state, 'pending')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM request_events')!.n, eventsBefore)
  assert.equal(approvedScope(f.store, f.titles.severance).approved, false)
  const ordinary = await f.call(`manage/review/${native.body.id}`, 'POST', {
    state: 'approved',
    note: '',
  })
  assert.equal(ordinary.status, 200, ordinary.text)
  assert.equal(approvedScope(f.store, f.titles.sintel).approved, true)
  assert.equal((await f.callAs(f.sofiaRaw, f.sofia, 'requests/allowance')).body.used, 1)
  f.store.run('UPDATE accounts SET request_limit=3 WHERE id=?', f.familyAccount)
  const approved = await f.call(`manage/review/${severance.id}`, 'POST', {
    state: 'approved',
    note: '',
  })
  assert.equal(approved.status, 200, approved.text)
  assert.equal(approvedScope(f.store, f.titles.severance).approved, true)
  const hold = f.store.one('SELECT * FROM request_import_holds WHERE interest_id=?', severance.id)!
  assert.equal(hold.allowed_by, f.owner)
  assert.equal(interestOf(f, f.sofia, f.titles.severance).requested_at, '2024-03-05 18:00:00')
  const allowance = (await f.callAs(f.sofiaRaw, f.sofia, 'requests/allowance')).body
  assert.equal(allowance.used, 2)
  assert.equal(allowance.remaining, 1)
  const fourK = interestOf(f, f.sofia, f.titles.blade)
  const fourKApproval = await f.call(`manage/review/${fourK.id}`, 'POST', {
    state: 'declined',
    note: 'Not now',
  })
  assert.equal(fourKApproval.status, 200)
  const reapproved = await f.call(`manage/review/${fourK.id}`, 'POST', {
    state: 'approved',
    note: '',
  })
  assert.equal(reapproved.status, 200)
  assert.equal(approvedScope(f.store, f.titles.blade).approved, false)
  assert.equal(
    (await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.blade}`)).body.importHold.state,
    'held',
  )
})

test('allowing an old imported request consumes today’s allowance in either order and keeps its original time', async (t) => {
  const f = await seerrFixture(t)
  await importAll(f)
  f.store.run(
    'UPDATE accounts SET request_limit=1 WHERE id IN (?,?)',
    f.familyAccount,
    f.ownerAccount,
  )
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const allowed = await f.call(`${f.base}/holds/${dune.id}/allow`, 'POST', {})
  assert.equal(allowed.status, 200, allowed.text)
  assert.equal(interestOf(f, f.sofia, duneTitle(f)).requested_at, '2024-04-01 10:00:00')
  const allowance = (await f.callAs(f.sofiaRaw, f.sofia, 'requests/allowance')).body
  assert.equal(allowance.used, 1)
  assert.equal(allowance.remaining, 0)
  assert.ok(allowance.resetsAt)
  const after = await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.sintel}`, 'POST', {})
  assert.equal(after.status, 429)
  const context = await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.sintel}/context`)
  assert.equal(context.status, 200)
  assert.equal(context.body.canRequest, false)
  assert.equal(context.body.allowance.remaining, 0)
  const heat = await f.call(
    `${f.base}/holds/${interestOf(f, f.sofia, f.titles.heat).id}/allow`,
    'POST',
    {},
  )
  assert.equal(heat.status, 429)
  assert.equal(approvedScope(f.store, f.titles.heat).approved, false)

  const first = await f.call(`requests/${f.titles.sintel}`, 'POST', {})
  assert.equal(first.status, 201, first.text)
  const blade = await f.call(
    `${f.base}/holds/${interestOf(f, f.owner, f.titles.blade).id}/allow`,
    'POST',
    {},
  )
  assert.equal(blade.status, 429)
  assert.equal(approvedScope(f.store, f.titles.blade).approved, false)
  assert.equal(
    f.store.one(
      'SELECT allowed_at FROM request_import_holds WHERE interest_id=?',
      interestOf(f, f.owner, f.titles.blade).id,
    )!.allowed_at,
    null,
  )
})

test('the confirmed plan is kept when Lantern’s seasons or title identities change between review, confirmation and apply', async (t) => {
  const f = await seerrFixture(t)
  const view = await reviewed(f)
  await decide(f, view.id, '2', f.sofia)
  const digest = (await f.call(`${f.base}/migrations/${view.id}`)).body.digest
  f.store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES (?,3,'Season 3',8,1)",
    f.titles.severance,
  )
  const changed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest,
    acknowledge: true,
  })
  assert.equal(changed.status, 409)
  f.store.run('DELETE FROM title_seasons WHERE title_id=? AND number=3', f.titles.severance)
  assert.equal(
    (await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', { digest, acknowledge: true }))
      .status,
    200,
  )
  f.store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES (?,3,'Season 3',8,1)",
    f.titles.severance,
  )
  const nativeDune = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Dune Part Two','movie',2024,12,?)",
    nativeDune,
    JSON.stringify({ tmdb: TMDB.dune }),
  )
  const otherHeat = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Heat (another)','movie',1995,16,?)",
    otherHeat,
    JSON.stringify({ tmdb: TMDB.heat }),
  )
  assert.equal((await f.drive(view.id)).state, 'completed')
  const outcomes = Object.fromEntries(
    f.store
      .all(
        'SELECT source_request_id,outcome FROM seerr_migration_requests WHERE migration_id=?',
        view.id,
      )
      .map((r) => [r.source_request_id, r.outcome]),
  )
  assert.equal(interestOf(f, f.sofia, f.titles.severance).seasons, '[1,2]')
  assert.equal(outcomes['13'], 'imported')
  assert.equal(outcomes['15'], 'changed-in-lantern')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM interests WHERE title_id=?', nativeDune)!.n, 0)
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM title_metadata WHERE kind='movie' AND provider_id=?",
      TMDB.dune,
    )!.n,
    0,
  )
  assert.equal(outcomes['19'], 'title-conflict')
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM interests WHERE profile_id=? AND title_id IN (?,?)',
      f.sofia,
      f.titles.heat,
      otherHeat,
    )!.n,
    0,
  )
  const expanse = f.store.one(
    "SELECT title_id FROM title_metadata WHERE kind='series' AND provider_id=?",
    TMDB.expanse,
  )!.title_id
  assert.equal(outcomes['16'], 'imported')
  assert.equal(interestOf(f, f.owner, expanse).seasons, '[1,2]')
})

test('source changes after review, a swapped instance, lost replies and a failed batch never apply old work', async (t) => {
  const f = await seerrFixture(t)
  const view = await reviewed(f)
  await decide(f, view.id, '2', f.sofia)
  const digest = (await f.call(`${f.base}/migrations/${view.id}`)).body.digest
  const request15 = f.seerr.requests.find((r) => r.id === 15)!
  request15.status = 3
  f.seerr.hiddenRequests.add(19)
  assert.equal(
    (await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', { digest, acknowledge: true }))
      .status,
    200,
  )
  const people = await f.call(`${f.base}/migrations/${view.id}/steps`, 'POST', {
    step: view.step + 1,
  })
  assert.equal(people.status, 200)
  const lost = await f.call(`${f.base}/migrations/${view.id}/steps`, 'POST', {
    step: view.step + 1,
  })
  assert.equal(lost.body.duplicate, true)
  assert.equal(lost.body.message, people.body.message)
  const skipped = await f.call(`${f.base}/migrations/${view.id}/steps`, 'POST', {
    step: view.step + 5,
  })
  assert.equal(skipped.status, 409)

  const interestsBefore = f.store.one('SELECT COUNT(*) n FROM interests')!.n
  f.seerr.failNext = /^\/api\/v1\/request\/19$/
  const failed = await f.call(`${f.base}/migrations/${view.id}/steps`, 'POST', {
    step: view.step + 2,
  })
  assert.equal(failed.status, 502)
  assert.equal(failed.text.includes(SEERR_KEY), false)
  assert.equal(failed.text.includes('upstream failure'), false)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM interests')!.n, interestsBefore)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM request_import_holds')!.n, 0)
  const resumed = await f.drive(view.id)
  assert.equal(resumed.state, 'completed')
  const outcomes = Object.fromEntries(
    f.store
      .all(
        'SELECT source_request_id,outcome FROM seerr_migration_requests WHERE migration_id=?',
        view.id,
      )
      .map((r) => [r.source_request_id, r.outcome]),
  )
  assert.equal(outcomes['15'], 'changed-in-seerr')
  assert.equal(outcomes['19'], 'removed-from-seerr')
  assert.equal(outcomes['13'], 'imported')
  assert.equal(f.store.one("SELECT COUNT(*) n FROM titles WHERE name='Dune: Part Two'")!.n, 0)
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM interests WHERE profile_id=? AND title_id=?',
      f.sofia,
      f.titles.heat,
    )!.n,
    0,
  )

  const next = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(next.status, 201)
  f.seerr.instance = OTHER_INSTANCE
  const swapped = await f.call(`${f.base}/migrations/${next.body.id}/steps`, 'POST', { step: 1 })
  assert.equal(swapped.status, 409)
  assert.equal((await f.call(`${f.base}/migrations/${next.body.id}`)).body.state, 'stale')
  assert.equal((await f.call(`${f.base}/migrations`, 'POST', {})).status, 409)
  f.seerr.instance = INSTANCE
})

test('profiles and ceilings that change after confirmation refuse their requests instead of importing them', async (t) => {
  const f = await seerrFixture(t)
  const view = await reviewed(f)
  await decide(f, view.id, '2', f.sofia)
  const before = (await f.call(`${f.base}/migrations/${view.id}`)).body.digest
  f.store.run('UPDATE profiles SET can_request=0 WHERE id=?', f.sofia)
  const changed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: before,
    acknowledge: true,
  })
  assert.equal(changed.status, 409)
  f.store.run('UPDATE profiles SET can_request=1 WHERE id=?', f.sofia)
  const digest = (await f.call(`${f.base}/migrations/${view.id}`)).body.digest
  assert.equal(digest, before)
  assert.equal(
    (await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', { digest, acknowledge: true }))
      .status,
    200,
  )
  f.store.run('UPDATE accounts SET age_limit=10 WHERE id=?', f.familyAccount)
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.owner)
  const ownerStepAttempt = await f.call(`${f.base}/migrations/${view.id}/steps`, 'POST', {
    step: view.step + 1,
  })
  assert.equal(ownerStepAttempt.status, 403)
  f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', f.owner)
  f.store.run('UPDATE accounts SET can_request=0 WHERE id=?', f.ownerAccount)
  assert.equal((await f.drive(view.id)).state, 'completed')
  const outcomes = Object.fromEntries(
    f.store
      .all(
        'SELECT source_request_id,outcome FROM seerr_migration_requests WHERE migration_id=?',
        view.id,
      )
      .map((r) => [r.source_request_id, r.outcome]),
  )
  assert.equal(outcomes['15'], 'not-classified-for-profile')
  assert.equal(outcomes['11'], 'profile-unavailable')
  assert.equal(outcomes['13'], 'not-classified-for-profile')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM interests WHERE profile_id=?', f.owner)!.n, 0)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM titles WHERE name='Dune: Part Two'")!.n, 0)
})

test('a restored backup marks an unfinished move stale and keeps completed imports and their holds', async (t) => {
  const f = await seerrFixture(t)
  const view = await reviewed(f)
  await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: (await f.call(`${f.base}/migrations/${view.id}`)).body.digest,
    acknowledge: true,
  })
  assert.equal((await f.drive(view.id)).state, 'completed')
  const open = await f.call(`${f.base}/migrations`, 'POST', {})
  await f.drive(open.body.id)
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const backup = join(f.root, 'backup'),
    restoredRoot = join(f.root, 'restored')
  await createBackup({ database: f.dbPath, destination: backup })
  const result = await restoreBackup({ source: backup, destination: restoredRoot })
  const restored = new Store(result.database, f.storeOptions as never)
  t.after(() => restored.close())
  const db = new DatabaseSync(result.database, { readOnly: true })
  try {
    assert.equal(
      db.prepare('SELECT state FROM seerr_migrations WHERE id=?').get(open.body.id)!.state,
      'stale',
    )
    assert.equal(
      db.prepare('SELECT state FROM seerr_migrations WHERE id=?').get(view.id)!.state,
      'completed',
    )
  } finally {
    db.close()
  }
  assert.ok(Number(restored.one('SELECT COUNT(*) n FROM request_import_holds')!.n) > 0)
  assert.ok(Number(restored.one('SELECT COUNT(*) n FROM seerr_request_imports')!.n) > 0)
  assert.equal(approvedScope(restored, f.titles.arrival).approved, false)
  configureAutomation(restored, profileOf(restored, f.owner), automation)
  const worker = new BackgroundWorker(restored)
  for (let i = 0; i < 6; i++) await worker.runOnce()
  assert.deepEqual(acquisitionCalls(f), [])
})

test('the source connection is off by default, refuses partial settings without echoing them and reads strictly', async (t) => {
  const f = await seerrFixture(t)
  const off = new Store(':memory:', {})
  t.after(() => off.close())
  assert.deepEqual(seerrConfiguration(off), { state: 'off' })
  const partial = new Store(':memory:', {
    seerrMigration: { url: 'http://user:secret@seerr.local/' },
  } as never)
  t.after(() => partial.close())
  const problem = seerrConfiguration(partial)
  assert.equal(problem.state, 'invalid')
  assert.equal(JSON.stringify(problem).includes('secret'), false)
  const credentials = new Store(':memory:', {
    seerrMigration: {
      url: 'http://user:secret@seerr.local/',
      apiKey: SEERR_KEY,
      instance: INSTANCE,
    },
  } as never)
  t.after(() => credentials.close())
  const refused = seerrConfiguration(credentials)
  assert.equal(refused.state, 'invalid')
  assert.equal(JSON.stringify(refused).includes('secret'), false)
  assert.equal(JSON.stringify(refused).includes(SEERR_KEY), false)

  f.seerr.redirect = true
  const redirected = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(redirected.status, 502)
  f.seerr.redirect = false
  const view = await reviewed(f)
  assert.equal(view.state, 'review')
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM seerr_migration_requests WHERE migration_id=? AND data<>'null'",
      view.id,
    )!.n,
    12,
  )
  const stored = f.store
    .all('SELECT data FROM seerr_migration_requests WHERE migration_id=?', view.id)
    .map((r) => r.data)
    .join('\n')
  for (const field of [
    'email',
    'serviceUrl',
    'profileName',
    'rootFolder',
    'jellyfinMediaId',
    'settings',
  ])
    assert.equal(stored.includes(`"${field}"`), false, field)
  assert.equal(
    requests(f.store, profileOf(f.store, f.owner)).some((r) => 'importHold' in r),
    false,
  )
})

const dunePath = `/api/v1/movie/${TMDB.dune}`

async function untilTitles(f: Fixture, migrationId: string) {
  let view = (await f.call(`${f.base}/migrations/${migrationId}`)).body
  while (view.state === 'reading' && view.phase !== 'titles') {
    const r = await f.call(`${f.base}/migrations/${migrationId}/steps`, 'POST', {
      step: view.step + 1,
    })
    assert.equal(r.status, 200, r.text)
    view = r.body.migration
  }
  return view
}

async function attempt(f: Fixture, migrationId: string) {
  const view = (await f.call(`${f.base}/migrations/${migrationId}`)).body
  const result = await f.call(`${f.base}/migrations/${migrationId}/steps`, 'POST', {
    step: view.step + 1,
  })
  return { result, view: (await f.call(`${f.base}/migrations/${migrationId}`)).body }
}

const leaveOut = (
  f: Fixture,
  migrationId: string,
  body: unknown,
  raw = f.ownerRaw,
  profile = f.owner,
) =>
  f.callAs(
    raw,
    profile,
    `${f.base}/migrations/${migrationId}/titles/movie/${TMDB.dune}/unavailable`,
    'POST',
    body,
  )

const failureRows = (f: Fixture, migrationId: string) =>
  f.store.all('SELECT * FROM seerr_migration_read_failures WHERE migration_id=?', migrationId)

test('a title Seerr keeps failing to describe can be left out explicitly while the rest is reviewed and imported on hold', async (t) => {
  const f = await seerrFixture(t)
  f.seerr.requests.push({
    id: 23,
    status: 2,
    kind: 'movie',
    tmdbId: TMDB.dune,
    mediaId: 5,
    by: 1,
    modifiedBy: 1,
    createdAt: '2024-04-11T10:00:00.000Z',
    updatedAt: '2024-04-11T11:00:00.000Z',
  })
  f.seerr.titles.delete(`movie:${TMDB.dune}`)
  configureAutomation(f.store, profileOf(f.store, f.owner), automation)
  optInNotificationDelivery(f.store, profileOf(f.store, f.owner))
  optInNotificationDelivery(f.store, profileOf(f.store, f.sofia))
  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  const migrationId = started.body.id as string
  await untilTitles(f, migrationId)

  const first = await attempt(f, migrationId)
  assert.equal(first.result.status, 502)
  assert.deepEqual(first.result.body, {
    error: 'Seerr could not answer this read. Try again shortly.',
  })
  assert.equal(first.view.state, 'reading')
  assert.equal(first.view.readFailure.kind, 'server-error')
  assert.equal(first.view.readFailure.status, 500)
  assert.equal(first.view.readFailure.serverErrors, 1)
  assert.equal(first.view.readFailure.requests, 2)
  assert.deepEqual(first.view.readFailure.title, { kind: 'movie', tmdbId: TMDB.dune })
  assert.equal(first.view.readFailure.canContinueWithout, false)
  const early = await leaveOut(f, migrationId, {
    acknowledge: true,
    revision: first.view.readFailure.revision,
  })
  assert.equal(early.status, 409)
  assert.match(early.body.error, /repeated/)

  const second = await attempt(f, migrationId)
  assert.equal(second.result.status, 502)
  assert.equal(second.view.step, first.view.step)
  assert.equal(second.view.readFailure.serverErrors, 2)
  assert.equal(second.view.readFailure.attempts, 2)
  assert.equal(second.view.readFailure.canContinueWithout, true)
  assert.notEqual(second.view.readFailure.revision, first.view.readFailure.revision)
  const stale = await leaveOut(f, migrationId, {
    acknowledge: true,
    revision: first.view.readFailure.revision,
  })
  assert.equal(stale.status, 409)
  const unacknowledged = await leaveOut(f, migrationId, {
    revision: second.view.readFailure.revision,
  })
  assert.equal(unacknowledged.status, 400)
  const member = await leaveOut(
    f,
    migrationId,
    { acknowledge: true, revision: second.view.readFailure.revision },
    f.sofiaRaw,
    f.sofia,
  )
  assert.equal(member.status, 403)
  assert.equal(
    f.store.one(
      'SELECT state FROM seerr_migration_titles WHERE migration_id=? AND tmdb_id=?',
      migrationId,
      TMDB.dune,
    )!.state,
    'wanted',
  )

  const left = await leaveOut(f, migrationId, {
    acknowledge: true,
    revision: second.view.readFailure.revision,
  })
  assert.equal(left.status, 200, left.text)
  assert.equal(left.body.duplicate, false)
  assert.equal(left.body.migration.readFailure, undefined)
  assert.deepEqual(left.body.migration.excludedTitles, [
    {
      title: { kind: 'movie', tmdbId: TMDB.dune },
      requests: 2,
      serverErrors: 2,
      decidedAt: left.body.migration.excludedTitles[0].decidedAt,
    },
  ])
  const again = await leaveOut(f, migrationId, {
    acknowledge: true,
    revision: second.view.readFailure.revision,
  })
  assert.equal(again.status, 200)
  assert.equal(again.body.duplicate, true)
  const decision = failureRows(f, migrationId)[0]
  assert.equal(decision.state, 'excluded')
  assert.equal(decision.decided_by, f.owner)
  assert.equal(
    f.store.one(
      'SELECT state,provider FROM seerr_migration_titles WHERE migration_id=? AND tmdb_id=?',
      migrationId,
      TMDB.dune,
    )!.state,
    'unavailable',
  )

  const view = await f.drive(migrationId)
  assert.equal(view.state, 'review')
  assert.equal(f.seerr.log.filter((l) => l.path.split('?')[0] === dunePath).length, 2)
  await decide(f, migrationId, '2', f.sofia)
  const planned = await allRequests(f, migrationId)
  assert.equal(planned.get('15').outcome, 'title-source-error')
  assert.equal(planned.get('23').outcome, 'title-source-error')
  assert.equal(planned.get('13').outcome, 'import')
  assert.equal(planned.get('19').outcome, 'import')
  const digest = (await f.call(`${f.base}/migrations/${migrationId}`)).body.digest
  const confirmed = await f.call(`${f.base}/migrations/${migrationId}/confirm`, 'POST', {
    digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, confirmed.text)
  assert.equal((await f.drive(migrationId)).state, 'completed')
  const report = (await f.call(`${f.base}/migrations/${migrationId}/report`)).body
  assert.equal(report.notImported.find((o: any) => o.outcome === 'title-source-error').count, 2)
  assert.deepEqual(
    report.excludedTitles.map((x: any) => [x.title.tmdbId, x.requests, x.serverErrors]),
    [[TMDB.dune, 2, 2]],
  )
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM title_metadata WHERE kind='movie' AND provider_id=?",
      TMDB.dune,
    )!.n,
    0,
  )
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM seerr_request_imports WHERE source_request_id IN ('15','23')",
    )!.n,
    0,
  )
  assert.ok(interestOf(f, f.sofia, f.titles.heat))
  assert.equal(approvedScope(f.store, f.titles.heat).approved, false)
  const worker = new BackgroundWorker(f.store)
  for (let i = 0; i < 6; i++) await worker.runOnce()
  await runNotificationDeliveryPass(f.store)
  assert.deepEqual(acquisitionCalls(f), [])
  assert.equal(f.effects.downloads, 0)
  assert.deepEqual(f.effects.notifications, [])
  assert.ok(f.seerr.log.every((l) => l.method === 'GET'))

  const later = await f.call(`${f.base}/migrations`, 'POST', {})
  await untilTitles(f, later.body.id)
  const retried = await attempt(f, later.body.id)
  assert.equal(retried.result.status, 502)
  assert.equal(retried.view.readFailure.serverErrors, 1)
  assert.equal(f.seerr.log.filter((l) => l.path.split('?')[0] === dunePath).length, 3)
})

test('a title that answers again invalidates the earlier failure so a stale form cannot leave it out', async (t) => {
  const f = await seerrFixture(t)
  let failures = 2
  f.seerr.override = (path) =>
    path === dunePath && failures-- > 0 ? { status: 503, body: '{"message":"busy"}' } : null
  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  const migrationId = started.body.id as string
  await untilTitles(f, migrationId)
  await attempt(f, migrationId)
  const eligible = await attempt(f, migrationId)
  assert.equal(eligible.view.readFailure.canContinueWithout, true)
  const recovered = await attempt(f, migrationId)
  assert.equal(recovered.result.status, 200)
  assert.equal(recovered.view.readFailure, undefined)
  assert.equal(failureRows(f, migrationId)[0].state, 'recovered')
  const late = await leaveOut(f, migrationId, {
    acknowledge: true,
    revision: eligible.view.readFailure.revision,
  })
  assert.equal(late.status, 409)
  assert.equal(
    f.store.one(
      'SELECT state FROM seerr_migration_titles WHERE migration_id=? AND tmdb_id=?',
      migrationId,
      TMDB.dune,
    )!.state,
    'described',
  )
  assert.equal((await f.drive(migrationId)).state, 'review')
})

test('only repeated real Seerr server errors can lead to leaving a title out', async (t) => {
  const huge = 'x'.repeat(5 * 1024 * 1024)
  const cases: [
    string,
    () => { status: number; body?: string; headers?: Record<string, string> },
  ][] = [
    ['guard 503', () => ({ status: 503, body: '{}', headers: { 'X-Pilot-Guard': 'refused' } })],
    ['guard 404', () => ({ status: 404, body: '{}', headers: { 'X-Pilot-Guard': 'refused' } })],
    [
      'guard 200 empty',
      () => ({ status: 200, body: '{}', headers: { 'X-Pilot-Guard': 'refused' } }),
    ],
    [
      'guard 200 title',
      () => ({
        status: 200,
        body: JSON.stringify({ id: TMDB.dune, title: 'Dune: Part Two', adult: false }),
        headers: { 'X-Pilot-Guard': 'refused' },
      }),
    ],
    ['busy 429', () => ({ status: 429, body: '{}' })],
    ['auth 401', () => ({ status: 401, body: '{}' })],
    ['auth 403', () => ({ status: 403, body: '{}' })],
    ['bad 400', () => ({ status: 400, body: '{}' })],
    ['bad body', () => ({ status: 200, body: 'not json', type: 'application/json' }) as never],
    ['oversized body', () => ({ status: 200, body: huge })],
    ['network', () => ({ status: 0 })],
    ['redirect', () => ({ status: 302, headers: { Location: 'http://127.0.0.1:9/' } })],
  ]
  for (const [name, response] of cases) {
    const f = await seerrFixture(t)
    f.seerr.override = (path) => (path === dunePath ? response() : null)
    const started = await f.call(`${f.base}/migrations`, 'POST', {})
    const migrationId = started.body.id as string
    await untilTitles(f, migrationId)
    const one = await attempt(f, migrationId)
    const two = await attempt(f, migrationId)
    assert.equal(one.result.status, 502, name)
    assert.equal(two.result.status, 502, name)
    assert.equal(two.view.readFailure, undefined, name)
    assert.deepEqual(failureRows(f, migrationId), [], name)
    assert.equal(
      f.store.one(
        'SELECT state FROM seerr_migration_titles WHERE migration_id=? AND tmdb_id=?',
        migrationId,
        TMDB.dune,
      )!.state,
      'wanted',
      name,
    )
    const refused = await leaveOut(f, migrationId, { acknowledge: true, revision: 'a'.repeat(64) })
    assert.equal(refused.status, 409, name)
  }

  const f = await seerrFixture(t)
  let calls = 0
  f.seerr.override = (path) =>
    path === dunePath
      ? ++calls <= 2
        ? { status: 500, body: '{}' }
        : { status: 502, body: '{}', headers: { 'X-Pilot-Guard': 'quota' } }
      : null
  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  const migrationId = started.body.id as string
  await untilTitles(f, migrationId)
  await attempt(f, migrationId)
  const eligible = await attempt(f, migrationId)
  assert.equal(eligible.view.readFailure.canContinueWithout, true)
  const guarded = await attempt(f, migrationId)
  assert.equal(guarded.result.status, 502)
  assert.equal(guarded.view.readFailure.kind, 'intermediary')
  assert.equal(guarded.view.readFailure.serverErrors, 0)
  assert.equal(guarded.view.readFailure.canContinueWithout, false)
  for (const revision of [eligible.view.readFailure.revision, guarded.view.readFailure.revision])
    assert.equal((await leaveOut(f, migrationId, { acknowledge: true, revision })).status, 409)
})

test('leaving a title out rechecks the move, its configuration, the answering Seerr and running steps', async (t) => {
  const prepared = async () => {
    const f = await seerrFixture(t)
    f.seerr.titles.delete(`movie:${TMDB.dune}`)
    const started = await f.call(`${f.base}/migrations`, 'POST', {})
    const migrationId = started.body.id as string
    await untilTitles(f, migrationId)
    await attempt(f, migrationId)
    const eligible = await attempt(f, migrationId)
    assert.equal(eligible.view.readFailure.canContinueWithout, true)
    return { f, migrationId, revision: eligible.view.readFailure.revision as string }
  }

  const swapped = await prepared()
  swapped.f.seerr.instance = OTHER_INSTANCE
  const swappedResult = await leaveOut(swapped.f, swapped.migrationId, {
    acknowledge: true,
    revision: swapped.revision,
  })
  assert.equal(swappedResult.status, 409)
  assert.equal(
    (await swapped.f.call(`${swapped.f.base}/migrations/${swapped.migrationId}`)).body.state,
    'stale',
  )
  assert.equal(failureRows(swapped.f, swapped.migrationId)[0].state, 'failing')

  const reconfigured = await prepared()
  ;(reconfigured.f.store.options as any).seerrMigration = {
    ...(reconfigured.f.store.options as any).seerrMigration,
    jellyfinServer: 'b1b2c3d4e5f60718293a4b5c6d7e8f90',
  }
  assert.equal(
    (
      await leaveOut(reconfigured.f, reconfigured.migrationId, {
        acknowledge: true,
        revision: reconfigured.revision,
      })
    ).status,
    409,
  )
  assert.equal(failureRows(reconfigured.f, reconfigured.migrationId)[0].state, 'failing')

  const cancelled = await prepared()
  await cancelled.f.call(
    `${cancelled.f.base}/migrations/${cancelled.migrationId}/cancel`,
    'POST',
    {},
  )
  assert.equal(
    (
      await leaveOut(cancelled.f, cancelled.migrationId, {
        acknowledge: true,
        revision: cancelled.revision,
      })
    ).status,
    409,
  )

  const racing = await prepared()
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => (release = r))
  racing.f.seerr.override = async (path) => {
    if (path !== '/api/v1/settings/public') return null
    await gate
    return null
  }
  const view = (await racing.f.call(`${racing.f.base}/migrations/${racing.migrationId}`)).body
  const running = racing.f.call(`${racing.f.base}/migrations/${racing.migrationId}/steps`, 'POST', {
    step: view.step + 1,
  })
  await new Promise((r) => setTimeout(r, 200))
  const during = await leaveOut(racing.f, racing.migrationId, {
    acknowledge: true,
    revision: racing.revision,
  })
  assert.equal(during.status, 409)
  assert.match(during.body.error, /already running/)
  release()
  assert.equal((await running).status, 502)

  const restarted = await prepared()
  restarted.f.reopen()
  const fresh = (await restarted.f.call(`${restarted.f.base}/migrations/${restarted.migrationId}`))
    .body
  assert.equal(fresh.readFailure.revision, restarted.revision)
  assert.equal(
    (
      await leaveOut(restarted.f, restarted.migrationId, {
        acknowledge: true,
        revision: restarted.revision,
      })
    ).status,
    200,
  )

  const restored = await prepared()
  restored.f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const backup = join(restored.f.root, 'backup'),
    target = join(restored.f.root, 'restored')
  await createBackup({ database: restored.f.dbPath, destination: backup })
  const result = await restoreBackup({ source: backup, destination: target })
  const copy = new Store(result.database, restored.f.storeOptions as never)
  t.after(() => copy.close())
  assert.equal(
    copy.one('SELECT state FROM seerr_migrations WHERE id=?', restored.migrationId)!.state,
    'stale',
  )
  await assert.rejects(
    excludeUnreadableTitle(
      copy,
      () => profileOf(copy, restored.f.owner),
      restored.migrationId,
      'movie',
      String(TMDB.dune),
      {
        acknowledge: true,
        revision: restored.revision,
      },
    ),
    (error: Error & { status?: number }) => error.status === 409,
  )
})

test('a change of administrator, move or configuration while Seerr is answering prevents recording and leaving out', async (t) => {
  const changes: [string, (f: Fixture, migrationId: string) => void, number][] = [
    [
      'administrator',
      (f) => f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.ownerAccount),
      403,
    ],
    [
      'move',
      (f, migrationId) =>
        f.store.run(
          "UPDATE seerr_migrations SET state='cancelled',active=NULL WHERE id=?",
          migrationId,
        ),
      409,
    ],
    [
      'configuration',
      (f) =>
        ((f.store.options as any).seerrMigration = {
          ...(f.store.options as any).seerrMigration,
          jellyfinServer: 'b1b2c3d4e5f60718293a4b5c6d7e8f90',
        }),
      409,
    ],
  ]
  for (const [name, change, decisionStatus] of changes) {
    const recording = await seerrFixture(t)
    const started = await recording.call(`${recording.base}/migrations`, 'POST', {})
    const migrationId = started.body.id as string
    await untilTitles(recording, migrationId)
    let open: () => void = () => {}
    const gate = new Promise<void>((r) => (open = r))
    recording.seerr.override = async (path) => {
      if (path !== dunePath) return null
      await gate
      return { status: 500, body: '{}' }
    }
    const pending = attempt(recording, migrationId)
    await new Promise((r) => setTimeout(r, 300))
    change(recording, migrationId)
    open()
    assert.equal((await pending).result.status, 502, name)
    assert.deepEqual(failureRows(recording, migrationId), [], name)

    const deciding = await seerrFixture(t)
    deciding.seerr.titles.delete(`movie:${TMDB.dune}`)
    const second = await deciding.call(`${deciding.base}/migrations`, 'POST', {})
    const decidingId = second.body.id as string
    await untilTitles(deciding, decidingId)
    await attempt(deciding, decidingId)
    const eligible = await attempt(deciding, decidingId)
    assert.equal(eligible.view.readFailure.canContinueWithout, true, name)
    let release: () => void = () => {}
    const pin = new Promise<void>((r) => (release = r))
    deciding.seerr.override = async (path) => {
      if (path !== '/api/v1/settings/public') return null
      await pin
      return null
    }
    const decision = leaveOut(deciding, decidingId, {
      acknowledge: true,
      revision: eligible.view.readFailure.revision,
    })
    await new Promise((r) => setTimeout(r, 300))
    change(deciding, decidingId)
    release()
    assert.equal((await decision).status, decisionStatus, name)
    assert.equal(failureRows(deciding, decidingId)[0].state, 'failing', name)
    assert.equal(
      deciding.store.one(
        'SELECT state FROM seerr_migration_titles WHERE migration_id=? AND tmdb_id=?',
        decidingId,
        TMDB.dune,
      )!.state,
      'wanted',
      name,
    )
  }
})

test('a title that recovers while a later title in the same batch fails cannot be left out with its old failure', async (t) => {
  const f = await seerrFixture(t)
  let duneFailures = 2
  let unratedReads = 0
  f.seerr.override = (path) => {
    if (path === dunePath && duneFailures-- > 0) return { status: 500, body: '{}' }
    if (path === `/api/v1/movie/${TMDB.unrated}` && ++unratedReads === 1)
      return { status: 502, body: '{}' }
    return null
  }
  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  const migrationId = started.body.id as string
  await untilTitles(f, migrationId)
  await attempt(f, migrationId)
  const eligible = await attempt(f, migrationId)
  assert.equal(eligible.view.readFailure.title.tmdbId, TMDB.dune)
  assert.equal(eligible.view.readFailure.canContinueWithout, true)
  const mixed = await attempt(f, migrationId)
  assert.equal(mixed.result.status, 502)
  assert.equal(mixed.view.step, eligible.view.step)
  assert.equal(mixed.view.readFailure.title.tmdbId, TMDB.unrated)
  assert.equal(mixed.view.readFailure.serverErrors, 1)
  const rows = new Map(failureRows(f, migrationId).map((r) => [r.tmdb_id, r]))
  assert.equal(rows.get(TMDB.dune)!.state, 'recovered')
  assert.notEqual(rows.get(TMDB.dune)!.revision, eligible.view.readFailure.revision)
  assert.equal(rows.get(TMDB.unrated)!.state, 'failing')
  assert.deepEqual(
    f.store
      .all(
        'SELECT tmdb_id,state,provider FROM seerr_migration_titles WHERE migration_id=? AND tmdb_id IN (?,?) ORDER BY tmdb_id',
        migrationId,
        TMDB.dune,
        TMDB.unrated,
      )
      .map((r) => [r.tmdb_id, r.state, r.provider]),
    [
      [TMDB.dune, 'wanted', null],
      [TMDB.unrated, 'wanted', null],
    ],
  )
  const stale = await leaveOut(f, migrationId, {
    acknowledge: true,
    revision: eligible.view.readFailure.revision,
  })
  assert.equal(stale.status, 409)
  const done = await attempt(f, migrationId)
  assert.equal(done.result.status, 200)
  assert.equal((await f.drive(migrationId)).state, 'review')
})
