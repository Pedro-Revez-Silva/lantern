import test from 'node:test'
import assert from 'node:assert/strict'
import { Store, type Row } from '../src/server/store.ts'
import { createAccount, signIn } from '../src/server/domain.ts'
import { recoverAccount } from '../src/server/identity.ts'
import { ensureExternalIdentitiesSchema } from '../src/server/external-identities.ts'
import {
  ALREADY_MOVED,
  UNCONFIRMED_SERVER,
  legacySourceIdentity,
} from '../src/server/legacy-sign-in.ts'
import { SERVER_ID, USERS, migrationFixture } from './helpers/jellyfin-migration.ts'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>

const OTHER_SERVER = '0123456789abcdef0123456789abcdef'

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
    username: 'sofia-lantern',
    name: 'Sofia',
    acknowledge: true,
  })
  await decide('kid', { kind: 'new-profile', accountId: f.accountId, name: 'Kid' })
  await decide('guest', { kind: 'new-household', username: 'guest-lantern', name: 'Guest' })
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  await f.drive(view.id)
  f.jellyfin.passwords.set('kid', { id: USERS.kid, password: 'kid jellyfin password' })
  f.jellyfin.passwords.set('guest', { id: USERS.guest, password: 'guest jellyfin password' })
  f.store.options.jellyfinUrl = `http://127.0.0.1:${f.port}/jf`
}

function identityRows(store: Store) {
  const table = (name: string, order: string) =>
    store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
      ? store.all(`SELECT * FROM ${name} ORDER BY ${order}`).map((row) => ({ ...row }))
      : []
  return {
    accounts: table('accounts', 'id'),
    profiles: table('profiles', 'id'),
    sessions: table('account_sessions', 'id'),
    devices: table('device_accounts', 'device_token,account_id'),
    identities: table('external_identities', 'source,server_id,kind,external_id'),
    activations: table('jellyfin_migration_activations', 'account_id'),
    progress: table('progress', 'profile_id,item_id'),
    favorites: table('favorites', 'profile_id,title_id'),
  }
}

async function refusal(f: Fixture, username: string, password: string) {
  const response = await f.login(username, password)
  return [response.status, (await response.json()).error]
}

const upstreamAuthentications = (f: Fixture) =>
  f.jellyfin.log.filter((l) => l.method === 'POST' && l.path === '/Users/AuthenticateByName').length
const upstreamLogouts = (f: Fixture) =>
  f.jellyfin.log.filter((l) => l.method === 'POST' && l.path === '/Sessions/Logout').length

test('a person a reviewed move already handled never gets a second household under another username', async (t) => {
  const f = await migrationFixture(t)
  await migrated(f)
  const before = identityRows(f.store)
  const authentications = upstreamAuthentications(f)

  assert.deepEqual(await refusal(f, 'kid', 'kid jellyfin password'), [409, ALREADY_MOVED])
  assert.deepEqual(await refusal(f, 'sofia', 'sofia jellyfin password'), [409, ALREADY_MOVED])
  assert.deepEqual(await refusal(f, 'guest', 'guest jellyfin password'), [409, ALREADY_MOVED])
  assert.deepEqual(await refusal(f, 'pedro', 'pedro jellyfin password'), [409, ALREADY_MOVED])
  assert.equal(upstreamAuthentications(f) - authentications, 4)
  assert.equal(upstreamLogouts(f), upstreamAuthentications(f))
  assert.deepEqual(identityRows(f.store), before)

  const claimed = await f.login('sofia-lantern', 'sofia jellyfin password')
  assert.equal(claimed.status, 200)
  const guest = f.store.one("SELECT id FROM accounts WHERE username='guest-lantern'")!.id
  const revoked = await f.call(`${f.base}/activations/${guest}/revoke`, 'POST', {})
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body))
  await recoverAccount(f.store, 'guest-lantern', 'operator chosen password')
  const after = identityRows(f.store)
  assert.deepEqual(
    f.store
      .all(
        'SELECT source_user_id,state FROM jellyfin_migration_activations ORDER BY source_user_id',
      )
      .map((r) => [r.source_user_id, r.state]),
    [
      [USERS.sofia, 'claimed'],
      [USERS.guest, 'revoked'],
    ],
  )
  assert.deepEqual(await refusal(f, 'sofia', 'sofia jellyfin password'), [409, ALREADY_MOVED])
  assert.deepEqual(await refusal(f, 'guest', 'guest jellyfin password'), [409, ALREADY_MOVED])
  assert.deepEqual(identityRows(f.store), after)
  assert.equal((await f.login('guest-lantern', 'operator chosen password')).status, 200)
  assert.equal((await f.login('sofia-lantern', 'sofia jellyfin password')).status, 200)
})

test('the same user on another verified server is another person, bound atomically on first sign-in', async (t) => {
  const f = await migrationFixture(t)
  await migrated(f)
  f.jellyfin.serverId = OTHER_SERVER
  const response = await f.login('kid', 'kid jellyfin password')
  assert.equal(response.status, 200)
  const account = f.store.one("SELECT * FROM accounts WHERE username='kid'")!
  assert.equal(account.is_admin, 0)
  assert.match(account.external_id, /^[a-f0-9]{64}:[a-f0-9]{32}$/)
  const owner = f.store.one(
    'SELECT id FROM profiles WHERE account_id=? AND is_manager=1',
    account.id,
  )!
  assert.deepEqual(
    {
      ...f.store.one(
        "SELECT server_id,external_id,native_id FROM external_identities WHERE source='jellyfin' AND kind='user' AND server_id=?",
        OTHER_SERVER,
      )!,
    },
    { server_id: OTHER_SERVER, external_id: USERS.kid, native_id: owner.id },
  )
  const authentications = upstreamAuthentications(f)
  assert.equal((await f.login('kid', 'kid jellyfin password')).status, 200)
  assert.equal(upstreamAuthentications(f), authentications)
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM external_identities WHERE source='jellyfin' AND kind='user' AND external_id=?",
      USERS.kid,
    )!.n,
    2,
  )
})

function upstream(t: { after: (fn: () => void) => void }, initial: Row) {
  const original = globalThis.fetch
  const calls: string[] = []
  let body = initial
  t.after(() => {
    globalThis.fetch = original
  })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input))
    if (String(input).endsWith('/Sessions/Logout')) return new Response(null, { status: 204 })
    return Response.json(body)
  }) as typeof fetch
  return {
    calls,
    answer: (next: Row) => {
      body = next
    },
  }
}

function memoryStore(t: { after: (fn: () => void) => void }, jellyfinUrl?: string) {
  const store = new Store(':memory:', jellyfinUrl ? { jellyfinUrl } : {})
  t.after(() => store.close())
  return store
}

function reviewedBinding(store: Store, serverId: string, userId: string) {
  ensureExternalIdentitiesSchema(store)
  const profile = store.one('SELECT id FROM profiles LIMIT 1')!.id
  store.run(
    "INSERT INTO external_identities (source,server_id,kind,external_id,native_id,created_at) VALUES ('jellyfin',?,'user',?,?,?)",
    serverId,
    userId,
    profile,
    Date.now(),
  )
}

test('without reviewed evidence the old legacy shape still signs in once and then natively', async (t) => {
  const store = memoryStore(t, 'https://jellyfin.test')
  const { calls } = upstream(t, {
    User: { Id: 'upstream-id', Name: 'Legacy user' },
    AccessToken: 'public-fixture-upstream-token',
  })
  const account = await signIn(store, 'legacy', 'fixture-password')
  assert.equal(await signIn(store, 'legacy', 'fixture-password'), account)
  assert.deepEqual(
    calls.map((c) => c.replace('https://jellyfin.test', '')),
    ['/Users/AuthenticateByName', '/Sessions/Logout'],
  )
  assert.equal(
    store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_identities'"),
    undefined,
  )
})

test('missing or contradictory server identity is refused once reviewed identities exist', async (t) => {
  const missing = memoryStore(t, 'https://jellyfin.test')
  await createAccount(missing, 'native-owner', 'native owner password', 'Owner')
  reviewedBinding(missing, SERVER_ID, USERS.kid)
  const source = upstream(t, {
    User: { Id: USERS.kid, Name: 'Kid' },
    AccessToken: 'public-fixture-token',
  })
  const before = identityRows(missing)
  await assert.rejects(
    () => signIn(missing, 'kid', 'kid password'),
    (error: Error & { status?: number }) =>
      error.status === 409 && error.message === UNCONFIRMED_SERVER,
  )
  assert.deepEqual(identityRows(missing), before)

  const contradictory = memoryStore(t, 'https://jellyfin.test')
  await createAccount(contradictory, 'native-owner', 'native owner password', 'Owner')
  reviewedBinding(contradictory, SERVER_ID, USERS.kid)
  source.answer({
    ServerId: OTHER_SERVER,
    User: { Id: USERS.kid, Name: 'Kid', ServerId: SERVER_ID },
    AccessToken: 'public-fixture-token',
  })
  const contradictoryBefore = identityRows(contradictory)
  await assert.rejects(
    () => signIn(contradictory, 'kid', 'kid password'),
    (error: Error & { status?: number }) =>
      error.status === 409 && error.message === UNCONFIRMED_SERVER,
  )
  assert.deepEqual(identityRows(contradictory), contradictoryBefore)
})

test('a move binding that appears after the first check refuses inside the creating transaction', async (t) => {
  const store = memoryStore(t)
  await createAccount(store, 'native-owner', 'native owner password', 'Owner')
  const identity = legacySourceIdentity(
    store,
    { ServerId: SERVER_ID, User: { Id: USERS.kid, Name: 'Kid' } },
    'marker',
  )
  reviewedBinding(store, SERVER_ID, USERS.kid)
  const before = identityRows(store)
  await assert.rejects(
    () => createAccount(store, 'kid', 'kid password', 'Kid', 'marker', identity),
    (error: Error & { status?: number }) => error.status === 409 && error.message === ALREADY_MOVED,
  )
  assert.deepEqual(identityRows(store), before)
})

test('an unknown native username without JELLYFIN_URL makes no source call', async (t) => {
  const store = memoryStore(t)
  const { calls } = upstream(t, { User: { Id: USERS.kid } })
  await assert.rejects(() => signIn(store, 'nobody', 'any password'), /incorrect/)
  assert.deepEqual(calls, [])
})
