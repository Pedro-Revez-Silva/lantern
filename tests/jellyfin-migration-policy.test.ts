import test from 'node:test'
import assert from 'node:assert/strict'
import { createAccount } from '../src/server/domain.ts'
import { bindExternalIdentity } from '../src/server/external-identities.ts'
import { scopeOf } from '../src/server/library-access.ts'
import { userWarningText } from '../src/lib/jellyfin-migration.ts'
import type { Row } from '../src/server/store.ts'
import {
  JELLYFIN_POLICY_FLAGS,
  SERVER_ID,
  USERS,
  migrationFixture,
} from './helpers/jellyfin-migration.ts'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>

const OWNER_PASSWORD = 'fixture owner password'
const WATCHER = '00000000000000000000000000000801'
const TVLESS = '00000000000000000000000000000802'
const UNREAD = '00000000000000000000000000000803'
const NORECORD = '00000000000000000000000000000804'
const PRIVATE = '00000000000000000000000000000805'
const BOTH = '00000000000000000000000000000806'
const RECORDER = '00000000000000000000000000000807'
const OFFPLAY = '00000000000000000000000000000808'
const ONPLAY = '00000000000000000000000000000809'
const ACCEPT = /accept the warnings/
const NOT_ELIGIBLE =
  'This household is not waiting for its first sign-in, so it cannot get a setup link.'
const LEGACY =
  'Lantern did not read this person’s Jellyfin playback, live TV, recording and remote limits. Cancel this move and start a new one so Lantern reads Jellyfin again.'
const GAP =
  'Some Jellyfin limits were not kept or could not be read; this move does not finish retiring Jellyfin until each listed person is resolved.'

function addSourceUser(
  f: Fixture,
  idValue: string,
  name: string,
  policy: Row,
  password: string | null = null,
) {
  f.jellyfin.users.push({
    Id: idValue,
    Name: name,
    HasPassword: true,
    Policy: {
      IsAdministrator: false,
      IsDisabled: false,
      EnableAllFolders: true,
      ...JELLYFIN_POLICY_FLAGS,
      ...policy,
    },
    Configuration: {},
  })
  if (password) f.jellyfin.passwords.set(name, { id: idValue, password })
}

const sourceUser = (f: Fixture, idValue: string) =>
  f.jellyfin.users.find((u) => u.Id === idValue)! as Row

async function reviewed(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  const view = await f.drive(started.body.id)
  assert.equal(view.state, 'review')
  return view
}

async function decide(f: Fixture, view: Row, name: string, decision: unknown) {
  const ref = view.users.find((u: Row) => u.name === name).ref
  const reply = await f.call(`${f.base}/migrations/${view.id}/users/${ref}`, 'POST', { decision })
  assert.equal(reply.status, 200, JSON.stringify(reply.body))
  return reply.body
}

const person = (view: Row, name: string) => view.users.find((u: Row) => u.name === name)

async function confirmAndApply(f: Fixture, view: Row) {
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  const done = await f.drive(view.id)
  assert.equal(done.state, 'completed')
  return done
}

const report = async (f: Fixture, migrationId: string) =>
  (await f.call(`${f.base}/migrations/${migrationId}/report`)).body

const accountOf = (f: Fixture, username: string) =>
  f.store.one('SELECT * FROM accounts WHERE username=?', username)

const profileRowOf = (f: Fixture, profileId: string) =>
  ({ ...f.store.one('SELECT * FROM profiles WHERE id=?', profileId)! }) as Row

const enable = (f: Fixture, accountId: string, name: string) =>
  f.call(`manage/accounts/${accountId}`, 'POST', {
    password: OWNER_PASSWORD,
    name,
    canRequest: false,
    ageLimit: null,
    isAdmin: false,
    disabled: false,
    requestLimit: 5,
    requiresApproval: true,
  })

test('a person Jellyfin did not let play gets a new household turned off until an administrator decides', async (t) => {
  const f = await migrationFixture(t)
  addSourceUser(f, WATCHER, 'watcher', { EnableMediaPlayback: false }, 'watcher jellyfin password')
  let view = await reviewed(f)
  view = await decide(f, view, 'watcher', {
    kind: 'new-household',
    username: 'watcher',
    name: 'Watcher',
  })
  assert.deepEqual(person(view, 'watcher').warnings, ['created-off-playback'])
  assert.equal(person(view, 'watcher').problem, null)
  const done = await confirmAndApply(f, view)
  assert.equal(person(done, 'watcher').outcome, 'applied')
  const account = accountOf(f, 'watcher')!
  assert.equal(account.disabled, 1)
  assert.equal(
    f.store.one(
      'SELECT state FROM jellyfin_migration_activations WHERE account_id=?',
      account.id,
    )!.state,
    'pending',
  )
  assert.deepEqual(person(done, 'watcher').policy, {
    evidence: 'read',
    kept: ['downloads', 'listing', 'playback'],
    notKept: [],
    unread: [],
    createdOff: true,
  })
  assert.notEqual((await f.login('watcher', 'watcher jellyfin password')).status, 200)
  const refused = await f.call(`manage/account-setup/${account.id}/invitation`, 'POST', {
    password: OWNER_PASSWORD,
  })
  assert.deepEqual([refused.status, refused.body.error], [409, NOT_ELIGIBLE])
  assert.equal((await enable(f, account.id, 'Watcher')).status, 200)
  const issued = await f.call(`manage/account-setup/${account.id}/invitation`, 'POST', {
    password: OWNER_PASSWORD,
  })
  assert.equal(issued.status, 201, JSON.stringify(issued.body))
  assert.equal((await f.login('watcher', 'watcher jellyfin password')).status, 200)
  assert.equal(
    f.store.one('SELECT state FROM jellyfin_migration_activations WHERE account_id=?', account.id)!
      .state,
    'claimed',
  )
})

test('a new profile turned off for playback never changes its household or the other profiles', async (t) => {
  const f = await migrationFixture(t)
  addSourceUser(f, WATCHER, 'watcher', { EnableMediaPlayback: false })
  const household = () => ({ ...f.store.one('SELECT * FROM accounts WHERE id=?', f.accountId)! })
  const others = () =>
    f.store
      .all('SELECT * FROM profiles WHERE account_id=? ORDER BY id', f.accountId)
      .map((p) => ({ ...p }))
  const before = { household: household(), others: others() }
  let view = await reviewed(f)
  view = await decide(f, view, 'watcher', {
    kind: 'new-profile',
    accountId: f.accountId,
    name: 'Watcher',
  })
  assert.deepEqual(person(view, 'watcher').warnings, ['created-off-playback'])
  await confirmAndApply(f, view)
  const created = f.store.one("SELECT * FROM profiles WHERE name='Watcher'")!
  assert.equal(created.disabled, 1)
  assert.deepEqual(household(), before.household)
  assert.deepEqual(
    others().filter((p) => p.id !== created.id),
    before.others,
  )
})

test('an existing profile is never turned off; a lost playback limit is an explicit decision and is reported', async (t) => {
  const f = await migrationFixture(t)
  addSourceUser(f, WATCHER, 'watcher', { EnableMediaPlayback: false })
  const before = profileRowOf(f, f.member)
  let view = await reviewed(f)
  view = await decide(f, view, 'watcher', { kind: 'profile', profileId: f.member })
  assert.deepEqual(person(view, 'watcher').warnings, ['playback-not-kept'])
  assert.match(person(view, 'watcher').problem, ACCEPT)
  view = await decide(f, view, 'watcher', {
    kind: 'profile',
    profileId: f.member,
    acknowledge: true,
  })
  assert.equal(person(view, 'watcher').problem, null)
  const done = await confirmAndApply(f, view)
  assert.deepEqual(profileRowOf(f, f.member), before)
  const result = await report(f, done.id)
  assert.deepEqual(result.policyGaps, [
    { name: 'watcher', profileName: 'Member', evidence: 'read', notKept: ['playback'], unread: [] },
  ])
  assert.ok(result.limits.includes(GAP))
})

test('live TV, remote and recording limits Lantern cannot keep are disclosed, and unread values say so', async (t) => {
  const f = await migrationFixture(t)
  addSourceUser(f, TVLESS, 'tvless', {
    EnableLiveTvAccess: false,
    EnableRemoteAccess: false,
    EnableLiveTvManagement: false,
  })
  addSourceUser(f, UNREAD, 'unread', {})
  for (const key of Object.keys(JELLYFIN_POLICY_FLAGS)) delete sourceUser(f, UNREAD).Policy[key]
  addSourceUser(f, NORECORD, 'norecord', { EnableLiveTvManagement: false })
  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.member)
  const familyBefore = profileRowOf(f, f.familyOwner)
  let view = await reviewed(f)
  view = await decide(f, view, 'tvless', { kind: 'profile', profileId: f.familyOwner })
  view = await decide(f, view, 'unread', {
    kind: 'new-household',
    username: 'unread',
    name: 'Unread',
  })
  view = await decide(f, view, 'norecord', { kind: 'profile', profileId: f.member })
  assert.deepEqual(person(view, 'tvless').warnings, [
    'recording-not-kept',
    'live-tv-not-kept',
    'remote-not-kept',
  ])
  assert.deepEqual(person(view, 'unread').warnings, [
    'created-off-playback-unread',
    'live-tv-unread',
    'remote-unread',
  ])
  assert.deepEqual(person(view, 'norecord').warnings, [])
  assert.match(person(view, 'tvless').problem, ACCEPT)
  assert.match(person(view, 'unread').problem, ACCEPT)
  assert.equal(person(view, 'norecord').problem, null)
  for (const warning of [...person(view, 'tvless').warnings, ...person(view, 'unread').warnings])
    assert.match(
      userWarningText[warning as keyof typeof userWarningText],
      /not kept|cannot keep|could not read/i,
    )
  for (const warning of person(view, 'unread').warnings)
    assert.match(userWarningText[warning as keyof typeof userWarningText], /could not read/i)
  view = await decide(f, view, 'tvless', {
    kind: 'profile',
    profileId: f.familyOwner,
    acknowledge: true,
  })
  view = await decide(f, view, 'unread', {
    kind: 'new-household',
    username: 'unread',
    name: 'Unread',
    acknowledge: true,
  })
  const done = await confirmAndApply(f, view)
  assert.deepEqual(profileRowOf(f, f.familyOwner), familyBefore)
  assert.equal(accountOf(f, 'unread')!.disabled, 1)
  assert.deepEqual(
    (await report(f, done.id)).policyGaps.map((g: Row) => [g.name, g.notKept, g.unread]),
    [
      ['tvless', ['live-tv', 'remote', 'recording'], []],
      ['unread', [], ['live-tv', 'remote']],
    ],
  )
})

test('downloads and public listing need no decision because Lantern offers neither', async (t) => {
  const f = await migrationFixture(t)
  addSourceUser(f, PRIVATE, 'private', { EnableContentDownloading: false, IsHidden: false })
  let view = await reviewed(f)
  view = await decide(f, view, 'private', {
    kind: 'new-household',
    username: 'private',
    name: 'Private',
  })
  assert.deepEqual(person(view, 'private').warnings, [])
  assert.equal(person(view, 'private').problem, null)
  assert.deepEqual(person(view, 'private').policy.kept, ['downloads', 'listing'])
  const done = await confirmAndApply(f, view)
  assert.equal(accountOf(f, 'private')!.disabled, 0)
  assert.deepEqual((await report(f, done.id)).policyGaps, [])
})

test('a person disabled in Jellyfin keeps an existing profile on only by an explicit decision', async (t) => {
  const f = await migrationFixture(t)
  const before = profileRowOf(f, f.member)
  let view = await reviewed(f)
  view = await decide(f, view, 'old', { kind: 'profile', profileId: f.member })
  assert.deepEqual(person(view, 'old').warnings, ['source-disabled-kept-on'])
  assert.match(person(view, 'old').problem, ACCEPT)
  view = await decide(f, view, 'old', { kind: 'profile', profileId: f.member, acknowledge: true })
  await confirmAndApply(f, view)
  assert.deepEqual(profileRowOf(f, f.member), before)
})

test('a link no administrator reviewed never waives the warnings for that person', async (t) => {
  const f = await migrationFixture(t)
  const household = await createAccount(f.store, 'legacy-kid', 'legacy kid password', 'Legacy kid')
  const profile = f.store.one('SELECT id FROM profiles WHERE account_id=?', household)!
    .id as string
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: SERVER_ID,
    kind: 'user',
    externalId: USERS.kid,
    nativeId: profile,
  })
  const view = await reviewed(f)
  assert.deepEqual(person(view, 'kid').decision, { kind: 'profile', profileId: profile })
  assert.deepEqual(person(view, 'kid').warnings, ['less-restrictive-age'])
  assert.match(person(view, 'kid').problem, ACCEPT)
  assert.equal(view.canConfirm, false)
})

test('recorded consent waives the same warnings only while every fact behind them is unchanged', async (t) => {
  const f = await migrationFixture(t)
  let first = await reviewed(f)
  first = await decide(f, first, 'kid', {
    kind: 'profile',
    profileId: f.familyOwner,
    acknowledge: true,
  })
  await confirmAndApply(f, first)
  const rerun = async () => {
    const view = await reviewed(f)
    const kid = person(view, 'kid')
    const cancelled = await f.call(`${f.base}/migrations/${view.id}/cancel`, 'POST', {})
    assert.equal(cancelled.status, 200)
    return kid
  }
  const same = await rerun()
  assert.deepEqual(same.warnings, ['less-restrictive-age'])
  assert.equal(same.problem, null)
  sourceUser(f, USERS.kid).Policy.MaxParentalRating = 12
  assert.match((await rerun()).problem, ACCEPT)
  sourceUser(f, USERS.kid).Policy.MaxParentalRating = 10
  assert.equal((await rerun()).problem, null)
  f.store.run('UPDATE profiles SET age_limit=16 WHERE id=?', f.familyOwner)
  assert.match((await rerun()).problem, ACCEPT)
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.familyOwner)
  sourceUser(f, USERS.kid).Policy.EnableLiveTvAccess = false
  assert.match((await rerun()).problem, ACCEPT)
  sourceUser(f, USERS.kid).Policy.EnableLiveTvAccess = true
  assert.equal((await rerun()).problem, null)
  const consent = JSON.parse(
    f.store.one(
      'SELECT consent FROM jellyfin_migration_users WHERE migration_id=? AND source_user_id=?',
      first.id,
      USERS.kid,
    )!.consent,
  )
  assert.deepEqual(consent.waived, ['less-restrictive-age'])
  f.store.run(
    'UPDATE jellyfin_migration_users SET consent=NULL WHERE migration_id=? AND source_user_id=?',
    first.id,
    USERS.kid,
  )
  assert.match((await rerun()).problem, ACCEPT)
})

test('old inventories apply nobody until Jellyfin is read again; confirmed history keeps its contract and is reported unread', async (t) => {
  const f = await migrationFixture(t)
  const asLegacy = (migrationId: string) => {
    f.store.run('UPDATE jellyfin_migrations SET policy_read=NULL WHERE id=?', migrationId)
    f.store.run(
      'UPDATE jellyfin_migration_users SET policy_flags=NULL WHERE migration_id=?',
      migrationId,
    )
  }
  let legacy = await reviewed(f)
  asLegacy(legacy.id)
  legacy = await decide(f, legacy, 'pedro', { kind: 'profile', profileId: f.owner })
  assert.equal(person(legacy, 'pedro').problem, LEGACY)
  assert.equal(legacy.canConfirm, false)
  assert.ok(legacy.blockers.includes(`pedro: ${LEGACY}`))
  legacy = await decide(f, legacy, 'pedro', { kind: 'skip' })
  assert.equal(legacy.canConfirm, true)
  const skipped = await confirmAndApply(f, legacy)
  assert.ok(skipped.users.every((u: Row) => u.outcome === 'skipped'))

  let confirmed = await reviewed(f)
  confirmed = await decide(f, confirmed, 'pedro', { kind: 'profile', profileId: f.owner })
  confirmed = await decide(f, confirmed, 'old', {
    kind: 'profile',
    profileId: f.member,
    acknowledge: true,
  })
  assert.deepEqual(person(confirmed, 'old').warnings, ['source-disabled-kept-on'])
  const accepted = await f.call(`${f.base}/migrations/${confirmed.id}/confirm`, 'POST', {
    digest: confirmed.digest,
    acknowledge: true,
  })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  asLegacy(confirmed.id)
  const done = await f.drive(confirmed.id)
  assert.equal(done.state, 'completed')
  assert.equal(person(done, 'pedro').outcome, 'applied')
  assert.equal(person(done, 'old').outcome, 'applied')
  assert.deepEqual(person(done, 'old').warnings, ['source-disabled'])
  assert.equal(
    f.store.one(
      'SELECT consent FROM jellyfin_migration_users WHERE migration_id=? AND source_user_id=?',
      confirmed.id,
      USERS.pedro,
    )!.consent,
    null,
  )
  const result = await report(f, confirmed.id)
  assert.deepEqual(result.policyGaps, [
    { name: 'old', profileName: 'Member', evidence: 'legacy', notKept: [], unread: [] },
    {
      name: 'pedro',
      profileName: person(done, 'pedro').target.profileName,
      evidence: 'legacy',
      notKept: [],
      unread: [],
    },
  ])
  assert.ok(result.limits.includes(GAP))
})

test('a limit that changes after review or after confirm is refused before anything is created', async (t) => {
  const f = await migrationFixture(t)
  addSourceUser(f, WATCHER, 'watcher', { EnableMediaPlayback: false })
  let view = await reviewed(f)
  view = await decide(f, view, 'watcher', {
    kind: 'new-household',
    username: 'watcher',
    name: 'Watcher',
  })
  sourceUser(f, WATCHER).Policy.EnableLiveTvAccess = false
  const refused = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /^watcher changed in Jellyfin after the review/)
  sourceUser(f, WATCHER).Policy.EnableLiveTvAccess = true
  const accepted = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  sourceUser(f, WATCHER).Policy.EnableRemoteAccess = false
  const done = await f.drive(view.id)
  assert.equal(person(done, 'watcher').outcome, 'refused')
  assert.match(person(done, 'watcher').problem, /Changed or removed in Jellyfin after the review/)
  assert.equal(accountOf(f, 'watcher'), undefined)
  assert.equal(
    f.store.one(
      "SELECT 1 FROM external_identities WHERE source='jellyfin' AND kind='user' AND external_id=?",
      WATCHER,
    ),
    undefined,
  )

  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.member)
  addSourceUser(f, NORECORD, 'norecord', { EnableLiveTvManagement: false })
  let second = await reviewed(f)
  second = await decide(f, second, 'norecord', { kind: 'profile', profileId: f.member })
  assert.deepEqual(person(second, 'norecord').warnings, [])
  f.store.run('UPDATE profiles SET can_record=1 WHERE id=?', f.member)
  const moved = await f.call(`${f.base}/migrations/${second.id}/confirm`, 'POST', {
    digest: second.digest,
    acknowledge: true,
  })
  assert.equal(moved.status, 409)
  assert.match(moved.body.error, /Something changed since you reviewed/)
})

test('with Jellyfin switched off the report still lists every limit Lantern did not keep, without contacting it', async (t) => {
  const f = await migrationFixture(t)
  addSourceUser(f, TVLESS, 'tvless', { EnableLiveTvAccess: false })
  const familyBefore = profileRowOf(f, f.familyOwner)
  let view = await reviewed(f)
  view = await decide(f, view, 'tvless', {
    kind: 'profile',
    profileId: f.member,
    acknowledge: true,
  })
  view = await decide(f, view, 'old', {
    kind: 'profile',
    profileId: f.familyOwner,
    acknowledge: true,
  })
  assert.deepEqual(person(view, 'old').warnings, ['source-disabled-kept-on'])
  const done = await confirmAndApply(f, view)
  assert.deepEqual(profileRowOf(f, f.familyOwner), familyBefore)
  const before = await report(f, done.id)
  delete (f.store.options as { metadataSources?: unknown }).metadataSources
  const calls = f.jellyfin.log.length
  const after = await report(f, done.id)
  assert.deepEqual(after.policyGaps, before.policyGaps)
  assert.deepEqual(after.policyGaps, [
    {
      name: 'old',
      profileName: familyBefore.name,
      evidence: 'read',
      notKept: ['disabled'],
      unread: [],
    },
    { name: 'tvless', profileName: 'Member', evidence: 'read', notKept: ['live-tv'], unread: [] },
  ])
  assert.ok(after.limits.includes(GAP))
  assert.equal(f.jellyfin.log.length, calls)
})

test('a chosen profile that changes before confirm moves the review even when its warnings read the same', async (t) => {
  const f = await migrationFixture(t)
  f.store.run('UPDATE profiles SET age_limit=18 WHERE id=?', f.familyOwner)
  let view = await reviewed(f)
  view = await decide(f, view, 'kid', {
    kind: 'profile',
    profileId: f.familyOwner,
    acknowledge: true,
  })
  assert.deepEqual(person(view, 'kid').warnings, ['less-restrictive-age'])
  assert.equal(person(view, 'kid').problem, null)
  f.store.run('UPDATE profiles SET age_limit=21 WHERE id=?', f.familyOwner)
  const fresh = (await f.call(`${f.base}/migrations/${view.id}`)).body
  assert.deepEqual(person(fresh, 'kid').warnings, ['less-restrictive-age'])
  const refused = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /Something changed since you reviewed/)
  assert.notEqual(fresh.digest, view.digest)
})

test('a warning that appears after confirm refuses that person instead of reusing the earlier acceptance', async (t) => {
  const f = await migrationFixture(t)
  addSourceUser(f, BOTH, 'both', { EnableMediaPlayback: false, EnableLiveTvManagement: false })
  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.member)
  let view = await reviewed(f)
  view = await decide(f, view, 'both', {
    kind: 'profile',
    profileId: f.member,
    acknowledge: true,
  })
  assert.equal(person(view, 'both').problem, null)
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  f.store.run('UPDATE profiles SET can_record=1 WHERE id=?', f.member)
  const member = profileRowOf(f, f.member)
  const done = await f.drive(view.id)
  assert.equal(done.state, 'completed')
  assert.equal(person(done, 'both').outcome, 'refused')
  assert.match(person(done, 'both').problem, /changed after you confirmed/)
  assert.deepEqual(profileRowOf(f, f.member), member)
  assert.equal(
    f.store.one(
      "SELECT 1 FROM external_identities WHERE source='jellyfin' AND kind='user' AND external_id=?",
      BOTH,
    ),
    undefined,
  )
  assert.equal(scopeOf(f.store, 'profile', f.member), null)
  assert.equal(
    f.store.one(
      'SELECT consent FROM jellyfin_migration_users WHERE migration_id=? AND source_user_id=?',
      view.id,
      BOTH,
    )!.consent,
    null,
  )
})

test('a move keeps reporting the recording disposition it applied when native recording changes later', async (t) => {
  const f = await migrationFixture(t)
  addSourceUser(f, NORECORD, 'norecord', { EnableLiveTvManagement: false })
  addSourceUser(f, RECORDER, 'recorder', { EnableLiveTvManagement: false })
  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.member)
  let view = await reviewed(f)
  view = await decide(f, view, 'norecord', { kind: 'profile', profileId: f.member })
  view = await decide(f, view, 'recorder', {
    kind: 'profile',
    profileId: f.familyOwner,
    acknowledge: true,
  })
  assert.deepEqual(person(view, 'norecord').warnings, [])
  assert.deepEqual(person(view, 'recorder').warnings, ['recording-not-kept'])
  const done = await confirmAndApply(f, view)
  const gaps = (await report(f, done.id)).policyGaps.map((g: Row) => [g.name, g.notKept])
  assert.deepEqual(gaps, [['recorder', ['recording']]])
  f.store.run('UPDATE profiles SET can_record=1 WHERE id=?', f.member)
  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.familyOwner)
  delete (f.store.options as { metadataSources?: unknown }).metadataSources
  const later = await report(f, done.id)
  assert.deepEqual(
    later.policyGaps.map((g: Row) => [g.name, g.notKept]),
    gaps,
  )
  assert.deepEqual(person(later, 'norecord').policy.kept, ['downloads', 'listing', 'recording'])
})

test('people created off for playback do not use up the household places of people created on', async (t) => {
  const f = await migrationFixture(t)
  for (let i = 0; i < 9; i++)
    f.store.run(
      "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES (?,?,?,'sage',NULL,0)",
      `extra-profile-${i}`,
      f.accountId,
      `Extra ${i}`,
    )
  const enabled = () =>
    Number(
      f.store.one('SELECT COUNT(*) n FROM profiles WHERE account_id=? AND disabled=0', f.accountId)!
        .n,
    )
  assert.equal(enabled(), 11)
  addSourceUser(f, OFFPLAY, 'offplay', { EnableMediaPlayback: false })
  addSourceUser(f, ONPLAY, 'onplay', {})
  let view = await reviewed(f)
  view = await decide(f, view, 'offplay', {
    kind: 'new-profile',
    accountId: f.accountId,
    name: 'Off play',
  })
  view = await decide(f, view, 'onplay', {
    kind: 'new-profile',
    accountId: f.accountId,
    name: 'On play',
  })
  assert.deepEqual(person(view, 'offplay').warnings, ['created-off-playback'])
  assert.equal(person(view, 'onplay').problem, null)
  assert.equal(view.canConfirm, true)
  const done = await confirmAndApply(f, view)
  assert.equal(person(done, 'offplay').outcome, 'applied')
  assert.equal(person(done, 'onplay').outcome, 'applied')
  assert.equal(enabled(), 12)
  assert.equal(f.store.one("SELECT disabled FROM profiles WHERE name='Off play'")!.disabled, 1)
})

test('two new profiles that exactly fill a household are both applied, not counted twice', async (t) => {
  const f = await migrationFixture(t)
  for (let i = 0; i < 8; i++)
    f.store.run(
      "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES (?,?,?,'sage',NULL,0)",
      `extra-profile-${i}`,
      f.accountId,
      `Extra ${i}`,
    )
  addSourceUser(f, OFFPLAY, 'first', {})
  addSourceUser(f, ONPLAY, 'second', {})
  let view = await reviewed(f)
  view = await decide(f, view, 'first', { kind: 'new-profile', accountId: f.accountId, name: 'First' })
  view = await decide(f, view, 'second', {
    kind: 'new-profile',
    accountId: f.accountId,
    name: 'Second',
  })
  assert.equal(person(view, 'first').problem, null)
  assert.equal(person(view, 'second').problem, null)
  const done = await confirmAndApply(f, view)
  assert.deepEqual(
    ['first', 'second'].map((n) => person(done, n).outcome),
    ['applied', 'applied'],
  )
  assert.equal(
    Number(
      f.store.one('SELECT COUNT(*) n FROM profiles WHERE account_id=? AND disabled=0', f.accountId)!
        .n,
    ),
    12,
  )
})
