import test from 'node:test'
import assert from 'node:assert/strict'
import { handleRequest } from '../src/server/http.ts'
import { completeAccountSetup } from '../src/server/account-setup.ts'
import { recoverAccount } from '../src/server/identity.ts'
import { digest, hashPassword, type Row } from '../src/server/store.ts'
import { migrationFixture } from './helpers/jellyfin-migration.ts'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>

const OWNER_PASSWORD = 'fixture owner password'
const EXPIRED =
  'This setup link has expired or was already used. Ask your Lantern administrator for a new one.'
const NOT_ELIGIBLE =
  'This household is not waiting for its first sign-in, so it cannot get a setup link.'

async function migrated(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  let view = await f.drive(started.body.id)
  const decide = async (name: string, decision: unknown) => {
    const ref = view.users.find((u: Row) => u.name === name).ref
    const reply = await f.call(`${f.base}/migrations/${view.id}/users/${ref}`, 'POST', {
      decision,
    })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    view = reply.body
  }
  await decide('pedro', { kind: 'profile', profileId: f.owner })
  await decide('sofia', {
    kind: 'new-household',
    username: 'sofia',
    name: 'Sofia',
    acknowledge: true,
  })
  await decide('kid', { kind: 'new-profile', accountId: f.accountId, name: 'Kid' })
  await decide('guest', { kind: 'new-household', username: 'guest-user', name: 'Guest' })
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  const done = await f.drive(view.id)
  const account = (username: string) =>
    f.store.one('SELECT id FROM accounts WHERE username=?', username)!.id as string
  return { migrationId: done.id as string, sofia: account('sofia'), guest: account('guest-user') }
}

const withoutJellyfin = (f: Fixture) => {
  delete (f.store.options as { metadataSources?: unknown }).metadataSources
}

const issue = (f: Fixture, accountId: string, password = OWNER_PASSWORD) =>
  f.call(`manage/account-setup/${accountId}/invitation`, 'POST', { password })
const cancel = (f: Fixture, accountId: string, password = OWNER_PASSWORD) =>
  f.call(`manage/account-setup/${accountId}/invitation/cancel`, 'POST', { password })

async function setup(f: Fixture, body: unknown, headers: Record<string, string> = {}) {
  const response = await handleRequest(
    f.store,
    new Request('http://lantern.local/api/auth/setup', {
      method: 'POST',
      headers: {
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, body: await response.json(), headers: response.headers }
}

const loginStatus = async (f: Fixture, username: string, password: string) =>
  (await f.login(username, password)).status

function identitySnapshot(f: Fixture, accountId: string) {
  const { password: _password, ...account } = f.store.one(
    'SELECT * FROM accounts WHERE id=?',
    accountId,
  )!
  return {
    account,
    profiles: f.store.all('SELECT * FROM profiles WHERE account_id=? ORDER BY id', accountId),
    scopes: f.store.all(
      "SELECT * FROM sqlite_master WHERE type='table' AND name='library_access_scopes'",
    ).length
      ? f.store.all(
          'SELECT * FROM library_access_scopes WHERE subject_id=? OR subject_id IN (SELECT id FROM profiles WHERE account_id=?) ORDER BY subject_id',
          accountId,
          accountId,
        )
      : [],
    bindings: f.store.all(
      "SELECT source,server_id,kind,external_id,native_id FROM external_identities WHERE kind='user' ORDER BY external_id",
    ),
    activation: f.store.one(
      'SELECT account_id,profile_id,server_id,source_user_id,source_name,state,sentinel,migration_id,created_at,claimed_at FROM jellyfin_migration_activations WHERE account_id=?',
      accountId,
    ),
  }
}

function everyStoredText(f: Fixture) {
  const tables = f.store
    .all("SELECT name FROM sqlite_master WHERE type='table'")
    .map((t) => t.name as string)
  return tables.flatMap((table) =>
    f.store
      .all(`SELECT * FROM "${table}"`)
      .flatMap((row) => Object.values(row).filter((v): v is string => typeof v === 'string')),
  )
}

async function waitingView(f: Fixture, migrationId: string) {
  const status = (await f.call(f.base)).body
  const report = (await f.call(`${f.base}/migrations/${migrationId}/report`)).body
  return {
    activations: Object.fromEntries(
      status.activations.map((a: Row) => [
        a.username,
        { state: a.state, waiting: a.waiting, link: a.setupInvitationExpiresAt !== null },
      ]),
    ),
    depends: report.dependsOnJellyfin.map((p: Row) => p.username),
    needsPassword: report.needsPassword.map((p: Row) => p.username),
    waitingUsers: report.users
      .filter((u: Row) => u.activationWaiting)
      .map((u: Row) => u.name)
      .sort(),
  }
}

test('a migrated household chooses its own password through a setup link with Jellyfin gone', async (t) => {
  const f = await migrationFixture(t)
  const { migrationId, sofia, guest } = await migrated(f)
  withoutJellyfin(f)
  const before = { sofia: identitySnapshot(f, sofia), guest: identitySnapshot(f, guest) }
  assert.equal((await f.login('sofia', 'sofia jellyfin password')).status, 502)
  const jellyfinCalls = f.jellyfin.log.length

  const issuedAt = Date.now()
  const issued = await issue(f, sofia)
  assert.equal(issued.status, 201, JSON.stringify(issued.body))
  assert.equal(issued.response.headers.get('Cache-Control'), 'private, no-store')
  assert.deepEqual(Object.keys(issued.body).sort(), ['accountId', 'expiresAt', 'token'])
  assert.equal(issued.body.accountId, sofia)
  assert.match(issued.body.token, /^[a-f0-9]{64}$/)
  const stored = f.store.one('SELECT * FROM account_setup_invitations WHERE account_id=?', sofia)!
  assert.equal(stored.token_hash, digest(issued.body.token))
  assert.equal(stored.expires_at - stored.created_at, 24 * 60 * 60 * 1000)
  assert.equal(issued.body.expiresAt, stored.expires_at)
  assert.ok(stored.created_at >= issuedAt && stored.created_at <= Date.now())
  assert.ok(everyStoredText(f).every((text) => !text.includes(issued.body.token)))

  assert.deepEqual(await waitingView(f, migrationId), {
    activations: {
      sofia: { state: 'pending', waiting: true, link: true },
      'guest-user': { state: 'needs-password', waiting: true, link: false },
    },
    depends: ['sofia'],
    needsPassword: ['guest-user'],
    waitingUsers: ['guest', 'sofia'],
  })

  const done = await setup(f, { token: issued.body.token, password: 'sofia lantern password' })
  assert.equal(done.status, 200)
  assert.deepEqual(done.body, { username: 'sofia' })
  assert.equal(done.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(done.headers.get('Set-Cookie'), null)
  assert.equal(await loginStatus(f, 'sofia', 'sofia lantern password'), 200)
  assert.equal(await loginStatus(f, 'sofia', 'sofia jellyfin password'), 401)

  const replay = await setup(f, { token: issued.body.token, password: 'another password' })
  assert.deepEqual([replay.status, replay.body.error], [404, EXPIRED])
  assert.equal(await loginStatus(f, 'sofia', 'sofia lantern password'), 200)

  const guestLink = await issue(f, guest)
  assert.equal(guestLink.status, 201)
  assert.equal(
    (await setup(f, { token: guestLink.body.token, password: 'guest lantern password' })).status,
    200,
  )
  assert.equal(await loginStatus(f, 'guest-user', 'guest lantern password'), 200)

  assert.deepEqual(identitySnapshot(f, sofia), before.sofia)
  assert.deepEqual(identitySnapshot(f, guest), before.guest)
  assert.deepEqual(await waitingView(f, migrationId), {
    activations: {
      sofia: { state: 'pending', waiting: false, link: false },
      'guest-user': { state: 'needs-password', waiting: false, link: false },
    },
    depends: [],
    needsPassword: [],
    waitingUsers: [],
  })
  assert.equal(f.jellyfin.log.length, jellyfinCalls)
  assert.deepEqual(
    f.store
      .all(
        'SELECT kind,actor_id,detail FROM identity_events WHERE account_id=? ORDER BY rowid',
        sofia,
      )
      .filter((e) => e.kind.startsWith('account-setup-'))
      .map((e) => [e.kind, e.actor_id, Object.keys(JSON.parse(e.detail))]),
    [
      ['account-setup-invitation-created', f.owner, ['expiresAt']],
      ['account-setup-completed', null, []],
    ],
  )
})

test('only an unrestricted native administrator who re-enters their password issues or cancels links', async (t) => {
  const f = await migrationFixture(t)
  const { sofia } = await migrated(f)
  assert.deepEqual((await issue(f, sofia, 'wrong password')).status, 403)
  const family = await f.session(f.family, f.familyOwner)
  const asFamily = await f.callAs(
    family,
    f.familyOwner,
    `manage/account-setup/${sofia}/invitation`,
    'POST',
    {
      password: 'fixture family password',
    },
  )
  assert.equal(asFamily.status, 403)
  const member = await f.session(f.accountId, f.member)
  const asMember = await f.callAs(
    member,
    f.member,
    `manage/account-setup/${sofia}/invitation`,
    'POST',
    {
      password: OWNER_PASSWORD,
    },
  )
  assert.equal(asMember.status, 403)
  f.store.run('UPDATE profiles SET age_limit=16 WHERE id=?', f.owner)
  assert.equal((await issue(f, sofia)).status, 403)
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner)
  assert.equal((await f.call(`manage/account-setup/${sofia}/invitation`, 'GET')).status, 405)
  assert.equal(
    (
      await f.call(`manage/account-setup/${sofia}/invitation`, 'POST', {
        password: OWNER_PASSWORD,
        extra: 1,
      })
    ).status,
    400,
  )
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM sqlite_master WHERE name='account_setup_invitations'")!.n,
    0,
  )
  assert.equal((await issue(f, sofia)).status, 201)
  assert.equal((await cancel(f, sofia, 'wrong password')).status, 403)
  assert.equal(
    (
      await f.callAs(
        family,
        f.familyOwner,
        `manage/account-setup/${sofia}/invitation/cancel`,
        'POST',
        {
          password: 'fixture family password',
        },
      )
    ).status,
    403,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM account_setup_invitations')!.n, 1)
})

test('only households still waiting on their exact migration sentinel can get a link', async (t) => {
  const f = await migrationFixture(t)
  const { sofia, guest } = await migrated(f)
  const refused = async (accountId: string) => {
    const reply = await issue(f, accountId)
    return [reply.status, reply.body.error]
  }
  assert.deepEqual(await refused(f.accountId), [409, NOT_ELIGIBLE])
  assert.deepEqual(await refused(f.family), [409, NOT_ELIGIBLE])
  assert.deepEqual(await refused('0'.repeat(32)), [409, NOT_ELIGIBLE])

  assert.equal(await loginStatus(f, 'sofia', 'sofia jellyfin password'), 200)
  assert.deepEqual(await refused(sofia), [409, NOT_ELIGIBLE])

  f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', guest)
  assert.deepEqual(await refused(guest), [409, NOT_ELIGIBLE])
  f.store.run('UPDATE accounts SET disabled=0 WHERE id=?', guest)
  f.store.run("UPDATE accounts SET password='jellyfin-migration-pending:other' WHERE id=?", guest)
  assert.deepEqual(await refused(guest), [409, NOT_ELIGIBLE])
})

test('reissue, cancel, disable, revoke and an administrator reset end a link', async (t) => {
  const f = await migrationFixture(t)
  const { sofia, guest } = await migrated(f)
  const ended = async (token: string) => {
    const reply = await setup(f, { token, password: 'a new lantern password' })
    return [reply.status, reply.body.error]
  }
  const fresh = async (accountId: string) => {
    const reply = await issue(f, accountId)
    assert.equal(reply.status, 201, JSON.stringify(reply.body))
    return reply.body.token as string
  }

  const first = await fresh(sofia)
  const second = await fresh(sofia)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM account_setup_invitations WHERE account_id=?', sofia)!.n,
    1,
  )
  assert.deepEqual(await ended(first), [404, EXPIRED])

  assert.equal((await cancel(f, sofia)).status, 200)
  assert.deepEqual(await ended(second), [404, EXPIRED])
  assert.deepEqual([(await cancel(f, sofia)).status], [404])

  const beforeDisable = await fresh(sofia)
  const policy = (disabled: boolean) => ({
    password: OWNER_PASSWORD,
    name: 'Sofia',
    canRequest: false,
    ageLimit: null,
    isAdmin: false,
    disabled,
    requestLimit: 5,
    requiresApproval: true,
  })
  assert.equal((await f.call(`manage/accounts/${sofia}`, 'POST', policy(true))).status, 200)
  assert.equal((await f.call(`manage/accounts/${sofia}`, 'POST', policy(false))).status, 200)
  assert.deepEqual(await ended(beforeDisable), [404, EXPIRED])

  const beforeRevoke = await fresh(sofia)
  assert.equal((await f.call(`${f.base}/activations/${sofia}/revoke`, 'POST', {})).status, 200)
  assert.deepEqual(await ended(beforeRevoke), [404, EXPIRED])

  const beforeReset = await fresh(guest)
  const reset = await f.call(`manage/accounts/${guest}/password`, 'POST', {
    password: OWNER_PASSWORD,
    newPassword: 'administrator chosen password',
  })
  assert.equal(reset.status, 200, JSON.stringify(reset.body))
  assert.deepEqual(await ended(beforeReset), [404, EXPIRED])
  assert.equal(await loginStatus(f, 'guest-user', 'administrator chosen password'), 200)
  assert.equal(
    f.store.one('SELECT state FROM jellyfin_migration_activations WHERE account_id=?', guest)!
      .state,
    'needs-password',
  )
  assert.deepEqual((await issue(f, guest)).status, 409)
})

test('operator recovery, binding and issuer changes end a link', async (t) => {
  const f = await migrationFixture(t)
  const { sofia, guest } = await migrated(f)
  const ended = async (token: string) =>
    (await setup(f, { token, password: 'a new lantern password' })).status
  const fresh = async (accountId: string) => (await issue(f, accountId)).body.token as string

  const beforeRecovery = await fresh(sofia)
  await recoverAccount(f.store, 'sofia', 'operator chosen password')
  assert.equal(await ended(beforeRecovery), 404)
  assert.equal(await loginStatus(f, 'sofia', 'operator chosen password'), 200)

  const beforeRebind = await fresh(guest)
  const binding = f.store.one(
    "SELECT * FROM external_identities WHERE source='jellyfin' AND kind='user' AND native_id=(SELECT profile_id FROM jellyfin_migration_activations WHERE account_id=?)",
    guest,
  )!
  f.store.run(
    'UPDATE external_identities SET native_id=? WHERE source=? AND server_id=? AND kind=? AND external_id=?',
    f.familyOwner,
    binding.source,
    binding.server_id,
    binding.kind,
    binding.external_id,
  )
  assert.equal(await ended(beforeRebind), 404)
  f.store.run(
    'UPDATE external_identities SET native_id=? WHERE source=? AND server_id=? AND kind=? AND external_id=?',
    binding.native_id,
    binding.source,
    binding.server_id,
    binding.kind,
    binding.external_id,
  )

  const beforeDemotion = await fresh(guest)
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.family)
  f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.accountId)
  assert.equal(await ended(beforeDemotion), 404)
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.accountId)
  assert.equal(await ended(beforeDemotion), 200)
})

test('a link works until exactly 24 hours after it was issued', async (t) => {
  const f = await migrationFixture(t)
  const { sofia, guest } = await migrated(f)
  const sofiaLink = (await issue(f, sofia)).body
  const guestLink = (await issue(f, guest)).body
  const expiry = (accountId: string) =>
    f.store.one('SELECT expires_at FROM account_setup_invitations WHERE account_id=?', accountId)!
      .expires_at as number

  t.mock.timers.enable({ apis: ['Date'], now: expiry(guest) - 1 })
  assert.equal((await setup(f, { token: guestLink.token, password: 'guest in time' })).status, 200)
  t.mock.timers.setTime(expiry(sofia))
  assert.equal((await setup(f, { token: sofiaLink.token, password: 'sofia too late' })).status, 404)
  t.mock.timers.reset()
  assert.equal(await loginStatus(f, 'guest-user', 'guest in time'), 200)
  assert.equal(await loginStatus(f, 'sofia', 'sofia too late'), 401)
})

test('a consumed link cannot race a reset, a reissue or a second use of itself', async (t) => {
  const f = await migrationFixture(t)
  const { sofia, guest } = await migrated(f)
  const failure = async (pending: Promise<unknown>) =>
    pending.then(
      () => null,
      (error: { status: number; message: string }) => [error.status, error.message],
    )

  const resetLink = (await issue(f, sofia)).body.token
  const resetHash = await hashPassword('administrator chosen password')
  const racingReset = completeAccountSetup(f.store, resetLink, 'setup during reset')
  f.store.run('UPDATE accounts SET password=? WHERE id=?', resetHash, sofia)
  assert.deepEqual(await failure(racingReset), [404, EXPIRED])
  assert.equal(f.store.one('SELECT password FROM accounts WHERE id=?', sofia)!.password, resetHash)

  const oldLink = (await issue(f, guest)).body.token
  const racingReissue = completeAccountSetup(f.store, oldLink, 'setup during reissue')
  f.store.run(
    'UPDATE account_setup_invitations SET token_hash=? WHERE account_id=?',
    digest('replacement'),
    guest,
  )
  assert.deepEqual(await failure(racingReissue), [404, EXPIRED])

  const sharedLink = (await issue(f, guest)).body.token
  const racers = ['first racer password', 'second racer password']
  const outcomes = await Promise.allSettled(
    racers.map((password) => completeAccountSetup(f.store, sharedLink, password)),
  )
  assert.deepEqual(outcomes.map((o) => o.status).sort(), ['fulfilled', 'rejected'])
  const winner = racers[outcomes.findIndex((o) => o.status === 'fulfilled')]
  const loser = racers.find((password) => password !== winner)!
  assert.equal(await loginStatus(f, 'guest-user', winner), 200)
  assert.equal(await loginStatus(f, 'guest-user', loser), 401)
})

test('the public setup endpoint discloses nothing and is limited like sign-in', async (t) => {
  const f = await migrationFixture(t)
  const { sofia } = await migrated(f)
  const unknown = 'a'.repeat(64)
  const reply = await setup(f, { token: unknown, password: 'long enough password' })
  assert.deepEqual([reply.status, reply.body], [404, { error: EXPIRED }])
  assert.equal(reply.headers.get('Cache-Control'), 'no-store')
  assert.equal((await setup(f, { token: 'short', password: 'long enough password' })).status, 400)
  assert.equal(
    (await setup(f, { token: unknown, password: 'long enough password', username: 'sofia' }))
      .status,
    400,
  )
  const link = (await issue(f, sofia)).body.token
  assert.equal((await setup(f, { token: link, password: 'short' })).status, 400)
  assert.equal(
    (await setup(f, { token: link, password: 'long enough password' }, { 'X-Lantern-Request': '' }))
      .status,
    403,
  )
  assert.equal(
    (
      await setup(
        f,
        { token: link, password: 'long enough password' },
        { Origin: 'http://evil.example' },
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await setup(
        f,
        { token: link, password: 'long enough password' },
        { Authorization: 'LanternDevice abc' },
      )
    ).status,
    403,
  )
  const attempts = []
  for (let i = 0; i < 6; i++)
    attempts.push((await setup(f, { token: unknown, password: 'long enough password' })).status)
  assert.deepEqual(attempts, [404, 404, 404, 404, 429, 429])
  assert.equal((await setup(f, { token: link, password: 'sofia lantern password' })).status, 200)
})

test('account setup handed back by the front door uses the front door counters', async (t) => {
  const f = await migrationFixture(t)
  const { sofia } = await migrated(f)
  const token = 'f'.repeat(64)
  const payload = JSON.stringify({ token, password: 'fixture setup passphrase' })
  const complete = (counted?: string) =>
    handleRequest(
      f.store,
      new Request('http://lantern.local/api/auth/setup', {
        method: 'POST',
        headers: { 'X-Lantern-Request': '1' },
        body: payload,
      }),
      counted,
    )
  for (let i = 0; i < 6; i++) assert.equal((await complete('account-setup')).status, 404)
  for (let i = 0; i < 5; i++) assert.equal((await complete()).status, 404)
  assert.equal((await complete()).status, 429)
  assert.equal((await issue(f, sofia)).status, 201)
})
