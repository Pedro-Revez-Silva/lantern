import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { approvedScope } from '../src/server/acquisition.ts'
import { bindExternalIdentity } from '../src/server/external-identities.ts'
import { handleRequest } from '../src/server/http.ts'
import { JELLYFIN_SERVER, JELLYFIN_USERS, seerrFixture } from './helpers/seerr-migration.ts'

type Fixture = Awaited<ReturnType<typeof seerrFixture>>

const OWNER_PASSWORD = 'fixture owner password'
const FAMILY_PASSWORD = 'fixture family password'
const SAM_PASSWORD = 'a native password for sam'

const NEW_HOUSEHOLD = {
  kind: 'new-household',
  username: 'Sam',
  name: 'Sam',
  ageLimit: null,
  historyWithoutRequestPermission: true,
}

type Ceiling = { name: string; canRequest: boolean; ageLimit: number | null; requestLimit: number }

const setCeiling = (f: Fixture, accountId: string, ceiling: Ceiling) =>
  f.call(`manage/accounts/${accountId}`, 'POST', {
    ...ceiling,
    isAdmin: false,
    disabled: false,
    requiresApproval: false,
    password: OWNER_PASSWORD,
  })

const profileEdit = (accountId: string, profileId: string, password: string, row: any) => ({
  accountId,
  profileId,
  password,
  name: row.name,
  avatar: row.avatar,
  ageLimit: row.age_limit,
  disabled: false,
})

const profileRow = (f: Fixture, profileId: string) =>
  f.store.one('SELECT * FROM profiles WHERE id=?', profileId)!

const editOwnProfile = (
  f: Fixture,
  raw: string,
  accountId: string,
  profileId: string,
  password: string,
  canRequest: boolean,
) =>
  f.callAs(raw, profileId, 'profiles/edit', 'POST', {
    ...profileEdit(accountId, profileId, password, profileRow(f, profileId)),
    canRequest,
  })

const select = async (f: Fixture, raw: string, profileId: string) => {
  const selected = await f.callAs(raw, profileId, 'profiles/select', 'POST', { profileId })
  assert.equal(selected.status, 200, selected.text)
}

async function signIn(f: Fixture, username: string, password: string) {
  const response = await handleRequest(
    f.store,
    new Request('http://lantern.local/api/auth/login', {
      method: 'POST',
      headers: {
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username, password }),
    }),
  )
  assert.equal(response.status, 200, await response.text())
  const raw = /lantern_device=([a-f0-9]{64})/.exec(response.headers.get('set-cookie') ?? '')?.[1]
  assert.ok(raw)
  return raw
}

const interestId = (f: Fixture, profileId: string, titleId: string) =>
  f.store.one('SELECT id FROM interests WHERE profile_id=? AND title_id=?', profileId, titleId)!
    .id as string

const decisionOf = (f: Fixture, interest: string) =>
  f.store.one('SELECT state FROM request_decisions WHERE interest_id=?', interest)!.state

const allowedAt = (f: Fixture, interest: string) =>
  f.store.one('SELECT allowed_at FROM request_import_holds WHERE interest_id=?', interest)!
    .allowed_at

const heldList = async (f: Fixture) => {
  const page = await f.call(`${f.base}/holds?offset=0`)
  assert.equal(page.status, 200, page.text)
  return new Map<string, any>(page.body.items.map((h: any) => [h.interestId, h]))
}

const allow = (f: Fixture, interest: string, acknowledgeQuality = false) =>
  f.call(
    `${f.base}/holds/${interest}/allow`,
    'POST',
    acknowledgeQuality ? { acknowledgeQuality: true } : {},
  )

const unrelatedRows = (f: Fixture) => ({
  accounts: f.store.all('SELECT * FROM accounts WHERE id=?', f.ownerAccount),
  profiles: f.store.all(
    'SELECT * FROM profiles WHERE account_id=? OR id=? ORDER BY id',
    f.ownerAccount,
    f.kid,
  ),
})

async function migrated(t: TestContext) {
  const f = await seerrFixture(t)
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: JELLYFIN_SERVER,
    kind: 'user',
    externalId: JELLYFIN_USERS.sofia,
    nativeId: f.sofia,
  })
  const withoutRequests = await setCeiling(f, f.familyAccount, {
    name: 'Sofia',
    canRequest: false,
    ageLimit: null,
    requestLimit: 20,
  })
  assert.equal(withoutRequests.status, 200, withoutRequests.text)
  const unrelated = unrelatedRows(f)

  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(started.status, 201, started.text)
  const review = await f.drive(started.body.id)
  assert.equal(review.state, 'review', JSON.stringify(review))
  const people = new Map<string, any>(review.users.map((u: any) => [u.sourceUserId, u]))
  assert.equal(people.get('2').access, 'history-only')
  assert.equal(people.get('3').canCreate, true)
  const history = await f.call(`${f.base}/migrations/${review.id}/users/2`, 'POST', {
    decision: { kind: 'profile', profileId: f.sofia, historyWithoutRequestPermission: true },
  })
  assert.equal(history.status, 200, history.text)
  const created = await f.call(`${f.base}/migrations/${review.id}/users/3`, 'POST', {
    decision: NEW_HOUSEHOLD,
  })
  assert.equal(created.status, 200, created.text)
  const digest = (await f.call(`${f.base}/migrations/${review.id}`)).body.digest
  const confirmed = await f.call(`${f.base}/migrations/${review.id}/confirm`, 'POST', {
    digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, confirmed.text)
  assert.equal((await f.drive(review.id)).state, 'completed')

  delete (f.storeOptions as any).seerrMigration
  f.reopen()
  assert.equal((await f.call(f.base)).body.configuration.state, 'off')
  const seerrCalls = f.seerr.log.length

  const samAccount = f.store.one("SELECT * FROM accounts WHERE username='sam'")!
  const samProfile = f.store.one('SELECT * FROM profiles WHERE account_id=?', samAccount.id)!
  assert.equal(samAccount.can_request, 0)
  assert.equal(samProfile.can_request, 0)
  assert.equal(
    f.store.one('SELECT can_request FROM accounts WHERE id=?', f.familyAccount)!.can_request,
    0,
  )
  assert.equal(profileRow(f, f.sofia).can_request, 1)

  const dune = f.store.one(
    "SELECT title_id FROM title_metadata WHERE kind='movie' AND provider_id=693134",
  )!.title_id as string
  assert.equal(f.store.one('SELECT age_rating FROM titles WHERE id=?', dune)!.age_rating, 12)
  const titles = {
    arrival: f.titles.arrival,
    blade: f.titles.blade,
    dune,
    heat: f.titles.heat,
    severance: f.titles.severance,
    sintel: f.titles.sintel,
  }
  const held = {
    dune: interestId(f, f.sofia, dune),
    heat: interestId(f, f.sofia, f.titles.heat),
    blade: interestId(f, f.sofia, f.titles.blade),
    severance: interestId(f, f.sofia, f.titles.severance),
    sintel: interestId(f, samProfile.id, f.titles.sintel),
    ownerArrival: interestId(f, f.owner, f.titles.arrival),
    ownerBlade: interestId(f, f.owner, f.titles.blade),
  }
  for (const interest of Object.values(held)) assert.equal(allowedAt(f, interest), null)
  assert.equal(decisionOf(f, held.severance), 'pending')
  assert.equal(
    f.store.one('SELECT quality FROM request_import_holds WHERE interest_id=?', held.blade)!
      .quality,
    '4k',
  )

  const eligible = () =>
    Object.entries(titles)
      .filter(([, titleId]) => approvedScope(f.store, titleId).approved)
      .map(([name]) => name)
      .sort()
  assert.deepEqual(eligible(), [])

  const finish = () => {
    assert.equal(f.seerr.log.length, seerrCalls)
    assert.deepEqual(
      f.seerr.log.filter((c) => c.method !== 'GET'),
      [],
    )
    assert.deepEqual(f.effects.acquisition, [])
    assert.equal(f.effects.downloads, 0)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
    assert.equal(allowedAt(f, held.ownerArrival), null)
    assert.equal(allowedAt(f, held.ownerBlade), null)
    assert.deepEqual(unrelatedRows(f), unrelated)
  }

  return {
    f,
    sam: { account: samAccount.id as string, profile: samProfile.id as string },
    titles,
    held,
    eligible,
    finish,
  }
}

test('a new Seerr household gains request rights only through the administrator ceiling, its own setup and its owner, and its held history needs an explicit release', async (t) => {
  const { f, sam, held, eligible, finish } = await migrated(t)
  const samCeiling = { name: 'Sam', canRequest: true, ageLimit: null, requestLimit: 20 }

  const issued = await f.call(`manage/account-setup/${sam.account}/invitation`, 'POST', {
    password: OWNER_PASSWORD,
  })
  assert.equal(issued.status, 201, issued.text)
  const chosen = await f.call('auth/setup', 'POST', {
    token: issued.body.token,
    password: SAM_PASSWORD,
  })
  assert.equal(chosen.status, 200, chosen.text)
  const reused = await f.call('auth/setup', 'POST', {
    token: issued.body.token,
    password: 'another native password',
  })
  assert.equal(reused.status, 404)
  const samRaw = await signIn(f, 'sam', SAM_PASSWORD)
  await select(f, samRaw, sam.profile)

  const refusedRequest = await f.callAs(
    samRaw,
    sam.profile,
    `requests/${f.titles.arrival}`,
    'POST',
    {},
  )
  assert.equal(refusedRequest.status, 403)
  const aboveCeiling = await editOwnProfile(f, samRaw, sam.account, sam.profile, SAM_PASSWORD, true)
  assert.equal(aboveCeiling.status, 403)
  assert.equal(aboveCeiling.body.error, 'Requests are disabled for this household.')
  assert.equal(profileRow(f, sam.profile).can_request, 0)

  const granted = await setCeiling(f, sam.account, samCeiling)
  assert.equal(granted.status, 200, granted.text)
  assert.equal(
    f.store.one('SELECT can_request FROM accounts WHERE id=?', sam.account)!.can_request,
    1,
  )

  for (const password of [SAM_PASSWORD, OWNER_PASSWORD]) {
    const bypass = await f.call('profiles/edit', 'POST', {
      ...profileEdit(sam.account, sam.profile, password, profileRow(f, sam.profile)),
      canRequest: true,
    })
    assert.equal(bypass.status, 403)
    assert.equal(bypass.body.error, 'Sign in to that household first.')
  }
  assert.equal(profileRow(f, sam.profile).can_request, 0)

  assert.equal(allowedAt(f, held.sintel), null)
  assert.deepEqual(eligible(), [])
  const ceilingOnly = (await heldList(f)).get(held.sintel)
  assert.equal(ceilingOnly.canAllow, false)
  assert.match(ceilingOnly.allowBlocked, /can’t make requests/)
  assert.equal((await allow(f, held.sintel)).status, 409)
  assert.equal(allowedAt(f, held.sintel), null)
  await select(f, samRaw, sam.profile)
  const stillRefused = await f.callAs(
    samRaw,
    sam.profile,
    `requests/${f.titles.arrival}`,
    'POST',
    {},
  )
  assert.equal(stillRefused.status, 403)
  assert.equal(stillRefused.body.error, 'Requests are disabled for this profile.')

  const enabled = await editOwnProfile(f, samRaw, sam.account, sam.profile, SAM_PASSWORD, true)
  assert.equal(enabled.status, 200, enabled.text)
  assert.equal(profileRow(f, sam.profile).can_request, 1)
  assert.equal(allowedAt(f, held.sintel), null)
  assert.deepEqual(eligible(), [])
  const permitted = (await heldList(f)).get(held.sintel)
  assert.equal(permitted.canAllow, true)
  assert.equal(permitted.allowBlocked, null)

  const released = await allow(f, held.sintel)
  assert.equal(released.status, 200, released.text)
  assert.equal(released.body.hold.state, 'allowed')
  assert.equal(
    f.store.one('SELECT allowed_by FROM request_import_holds WHERE interest_id=?', held.sintel)!
      .allowed_by,
    f.owner,
  )
  assert.deepEqual(eligible(), ['sintel'])
  for (const interest of [held.dune, held.heat, held.blade, held.severance])
    assert.equal(allowedAt(f, interest), null)
  finish()
})

test('a retained history-only household releases held history one explicit choice at a time within its age ceiling, 4K acknowledgement and daily allowance', async (t) => {
  const { f, held, eligible, finish } = await migrated(t)
  const family = { name: 'Sofia', canRequest: true, ageLimit: 12, requestLimit: 2 }

  const granted = await setCeiling(f, f.familyAccount, family)
  assert.equal(granted.status, 200, granted.text)
  for (const interest of [held.dune, held.heat, held.blade, held.severance])
    assert.equal(allowedAt(f, interest), null)
  assert.deepEqual(eligible(), [])

  const capped = await heldList(f)
  assert.equal(capped.get(held.dune).canAllow, true)
  assert.match(capped.get(held.heat).allowBlocked, /not classified for this person’s age limit/)
  assert.match(capped.get(held.blade).allowBlocked, /not classified for this person’s age limit/)
  assert.match(capped.get(held.severance).allowBlocked, /waiting for approval/)
  assert.equal(capped.get(held.severance).canAllow, false)

  const aboveAge = await allow(f, held.heat)
  assert.equal(aboveAge.status, 409)
  assert.match(aboveAge.body.error, /not classified for this person’s age limit/)
  assert.equal((await allow(f, held.severance)).status, 409)
  assert.equal((await allow(f, held.dune)).status, 200)
  assert.deepEqual(eligible(), ['dune'])

  const approved = await f.call(`manage/review/${held.severance}`, 'POST', {
    state: 'approved',
    note: '',
  })
  assert.equal(approved.status, 200, approved.text)
  assert.equal(decisionOf(f, held.severance), 'approved')
  assert.equal(allowedAt(f, held.severance), null)
  assert.deepEqual(eligible(), ['dune'])

  const raised = await setCeiling(f, f.familyAccount, { ...family, ageLimit: null })
  assert.equal(raised.status, 200, raised.text)
  assert.deepEqual(eligible(), ['dune'])
  assert.equal((await allow(f, held.heat)).status, 200)
  assert.deepEqual(eligible(), ['dune', 'heat'])

  const unacknowledged = await allow(f, held.blade)
  assert.equal(unacknowledged.status, 409)
  assert.match(unacknowledged.body.error, /asked for in 4K/)
  const overAllowance = await allow(f, held.blade, true)
  assert.equal(overAllowance.status, 429)
  assert.match(overAllowance.body.error, /daily request allowance/)
  assert.equal((await allow(f, held.severance)).status, 429)
  assert.equal(allowedAt(f, held.blade), null)
  assert.equal(allowedAt(f, held.severance), null)
  assert.deepEqual(eligible(), ['dune', 'heat'])

  const widened = await setCeiling(f, f.familyAccount, {
    ...family,
    ageLimit: null,
    requestLimit: 4,
  })
  assert.equal(widened.status, 200, widened.text)
  assert.equal((await allow(f, held.blade, true)).status, 200)
  assert.equal((await allow(f, held.severance)).status, 200)
  assert.deepEqual(eligible(), ['blade', 'dune', 'heat', 'severance'])
  assert.deepEqual(approvedScope(f.store, f.titles.severance).seasons, [1, 2])
  assert.equal(allowedAt(f, held.sintel), null)
  finish()
})

test('revoking request rights at either level removes released history from acquisition, and the household ceiling still bounds its owner', async (t) => {
  const { f, held, eligible, finish } = await migrated(t)
  const family = { name: 'Sofia', canRequest: true, ageLimit: null, requestLimit: 20 }

  assert.equal((await setCeiling(f, f.familyAccount, family)).status, 200)
  assert.equal((await allow(f, held.dune)).status, 200)
  assert.equal((await allow(f, held.heat)).status, 200)
  assert.deepEqual(eligible(), ['dune', 'heat'])
  const released = [allowedAt(f, held.dune), allowedAt(f, held.heat)]

  const bypass = await f.call('profiles/edit', 'POST', {
    ...profileEdit(f.familyAccount, f.sofia, OWNER_PASSWORD, profileRow(f, f.sofia)),
    canRequest: false,
  })
  assert.equal(bypass.status, 403)
  assert.equal(bypass.body.error, 'Sign in to that household first.')
  assert.equal(profileRow(f, f.sofia).can_request, 1)
  assert.deepEqual(eligible(), ['dune', 'heat'])

  const profileOff = await editOwnProfile(
    f,
    f.sofiaRaw,
    f.familyAccount,
    f.sofia,
    FAMILY_PASSWORD,
    false,
  )
  assert.equal(profileOff.status, 200, profileOff.text)
  assert.deepEqual(eligible(), [])
  await select(f, f.sofiaRaw, f.sofia)
  assert.equal(
    (await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.sintel}`, 'POST', {})).status,
    403,
  )
  const profileOn = await editOwnProfile(
    f,
    f.sofiaRaw,
    f.familyAccount,
    f.sofia,
    FAMILY_PASSWORD,
    true,
  )
  assert.equal(profileOn.status, 200, profileOn.text)
  assert.deepEqual(eligible(), ['dune', 'heat'])

  const householdOff = await setCeiling(f, f.familyAccount, { ...family, canRequest: false })
  assert.equal(householdOff.status, 200, householdOff.text)
  assert.deepEqual(eligible(), [])
  assert.equal(profileRow(f, f.sofia).can_request, 1)
  await select(f, f.sofiaRaw, f.sofia)
  assert.equal(
    (await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.sintel}`, 'POST', {})).status,
    403,
  )
  const ownerAbove = await editOwnProfile(
    f,
    f.sofiaRaw,
    f.familyAccount,
    f.sofia,
    FAMILY_PASSWORD,
    true,
  )
  assert.equal(ownerAbove.status, 403)
  assert.equal(ownerAbove.body.error, 'Requests are disabled for this household.')

  const householdOn = await setCeiling(f, f.familyAccount, family)
  assert.equal(householdOn.status, 200, householdOn.text)
  assert.deepEqual(eligible(), ['dune', 'heat'])
  assert.deepEqual([allowedAt(f, held.dune), allowedAt(f, held.heat)], released)
  for (const interest of [held.blade, held.severance, held.sintel])
    assert.equal(allowedAt(f, interest), null)
  finish()
})
