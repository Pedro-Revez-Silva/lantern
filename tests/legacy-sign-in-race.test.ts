import test from 'node:test'
import assert from 'node:assert/strict'
import { Store, type Row } from '../src/server/store.ts'
import { createAccount } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'

const OTHER_SERVER = '0123456789abcdef0123456789abcdef'
const KID = '00000000000000000000000000000503'
const ALREADY_MOVED =
  'This Jellyfin account already moved to Lantern. Sign in with your Lantern username, or ask your Lantern administrator for a setup link.'
const ALREADY_MIGRATED = 'This Jellyfin account was already migrated. Use its Lantern username.'

function memoryStore(t: { after: (fn: () => void) => void }, jellyfinUrl: string) {
  const store = new Store(':memory:', { jellyfinUrl })
  t.after(() => store.close())
  return store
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
    identities: table('external_identities', 'source,server_id,kind,external_id'),
    progress: table('progress', 'profile_id,item_id'),
    favorites: table('favorites', 'profile_id,title_id'),
  }
}

function racingUpstream(t: { after: (fn: () => void) => void }, body: Row) {
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  const held: Record<string, (() => void)[]> = { auth: [], logout: [] }
  const barrier = (kind: 'auth' | 'logout') =>
    new Promise<void>((release) => {
      held[kind].push(release)
      if (held[kind].length === 2) for (const go of held[kind]) go()
    })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/Sessions/Logout')) {
      await barrier('logout')
      return new Response(null, { status: 204 })
    }
    await barrier('auth')
    return Response.json(body)
  }) as typeof fetch
}

const loginRequest = (username: string) =>
  new Request('http://lantern.local/api/auth/login', {
    method: 'POST',
    headers: {
      Origin: 'http://lantern.local',
      'X-Lantern-Request': '1',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ username, password: 'shared jellyfin password' }),
  })

async function race(t: { after: (fn: () => void) => void }, body: Row) {
  const store = memoryStore(t, 'https://jellyfin.test')
  await createAccount(store, 'native-owner', 'native owner password', 'Owner')
  racingUpstream(t, body)
  const before = identityRows(store)
  const replies = await Promise.all(
    ['first-name', 'second-name'].map(async (name) => {
      const response = await handleRequest(store, loginRequest(name))
      return { name, status: response.status, body: await response.json() }
    }),
  )
  return { store, before, replies }
}

for (const [shape, body, refusal] of [
  [
    'a canonical Jellyfin identity',
    {
      ServerId: OTHER_SERVER,
      User: { Id: KID, Name: 'Kid' },
      AccessToken: 'public-fixture-token',
    },
    ALREADY_MOVED,
  ],
  [
    'the old legacy shape',
    { User: { Id: 'upstream-id', Name: 'Legacy user' }, AccessToken: 'public-fixture-token' },
    ALREADY_MIGRATED,
  ],
] as const)
  test(`two first sign-ins racing for ${shape} make exactly one household and one precise refusal`, async (t) => {
    const { store, before, replies } = await race(t, body)
    assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409])
    const winner = replies.find((r) => r.status === 200)!
    const loser = replies.find((r) => r.status === 409)!
    assert.deepEqual(loser.body, { error: refusal })
    const after = identityRows(store)
    assert.equal(after.accounts.length, before.accounts.length + 1)
    assert.equal(after.profiles.length, before.profiles.length + 1)
    assert.deepEqual(
      store
        .all("SELECT username FROM accounts WHERE username IN ('first-name','second-name')")
        .map((r) => r.username),
      [winner.name],
    )
    const created = store.one('SELECT id FROM accounts WHERE username=?', winner.name)!.id
    assert.deepEqual(
      after.sessions.map((r) => r.account_id),
      [created],
    )
    assert.deepEqual(after.progress, before.progress)
    assert.deepEqual(after.favorites, before.favorites)
    assert.deepEqual(
      after.identities.map((r) => [r.server_id, r.external_id]),
      shape === 'a canonical Jellyfin identity' ? [[OTHER_SERVER, KID]] : [],
    )
  })
