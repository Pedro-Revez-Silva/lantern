import test from 'node:test'
import assert from 'node:assert/strict'
import { migrationFixture } from './helpers/jellyfin-migration.ts'
import { ensureIdentityProviderSchema } from '../src/server/identity-provider.ts'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>

const ISSUER = 'http://127.0.0.1:9/application/o/lantern/'
const provider = (overrides: Record<string, string> = {}) => ({
  enabled: 'on',
  issuer: ISSUER,
  clientId: 'lantern-client',
  clientSecret: 'controlled-client-secret',
  redirectUri: 'http://127.0.0.1:4317/api/auth/oidc/callback',
  name: 'Household SSO',
  ...overrides,
})

async function migrated(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  let view = await f.drive(started.body.id)
  const decide = async (name: string, decision: unknown) => {
    const ref = view.users.find((u: any) => u.name === name).ref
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
  return (await f.drive(view.id)).id as string
}

async function accounting(f: Fixture, migrationId: string) {
  const status = (await f.call(f.base)).body
  const report = (await f.call(`${f.base}/migrations/${migrationId}/report`)).body
  const routes = Object.fromEntries(
    status.activations.map((a: any) => [a.username, a.signInProvider]),
  )
  return {
    routes,
    states: Object.fromEntries(status.activations.map((a: any) => [a.username, a.state])),
    depends: report.dependsOnJellyfin.map((p: any) => p.username),
    needsPassword: report.needsPassword.map((p: any) => p.username),
    sso: report.signsInWithProvider.map((p: any) => [p.username, p.activation, p.provider]),
    limited: report.limits.some((l: string) => /single sign-on/.test(l)),
  }
}

const independentOfNothing = {
  routes: { sofia: null, 'guest-user': null },
  states: { sofia: 'pending', 'guest-user': 'needs-password' },
  depends: ['sofia'],
  needsPassword: ['guest-user'],
  sso: [],
  limited: false,
}

test('the cutover report counts single sign-on only while the current provider can sign the household in', async (t) => {
  const f = await migrationFixture(t)
  const migrationId = await migrated(f)
  const sofia = f.store.one("SELECT id,password FROM accounts WHERE username='sofia'")!
  const guest = f.store.one("SELECT id,password FROM accounts WHERE username='guest-user'")!
  assert.deepEqual(await accounting(f, migrationId), independentOfNothing)

  ensureIdentityProviderSchema(f.store)
  const link = (accountId: string, subject: string, issuer = ISSUER) =>
    f.store.run(
      "INSERT INTO identity_provider_links (issuer,subject,account_id,method,created_by,created_at) VALUES (?,?,?,'invitation',NULL,?)",
      issuer,
      subject,
      accountId,
      Date.now(),
    )
  link(sofia.id, 'subject-sofia')
  link(guest.id, 'subject-guest')
  assert.deepEqual(await accounting(f, migrationId), independentOfNothing, 'provider off')

  f.store.options.identityProvider = provider()
  assert.deepEqual(await accounting(f, migrationId), {
    routes: { sofia: 'Household SSO', 'guest-user': 'Household SSO' },
    states: { sofia: 'pending', 'guest-user': 'needs-password' },
    depends: [],
    needsPassword: [],
    sso: [
      ['sofia', 'pending', 'Household SSO'],
      ['guest-user', 'needs-password', 'Household SSO'],
    ],
    limited: true,
  })
  assert.equal(
    f.store.one('SELECT password FROM accounts WHERE id=?', sofia.id)!.password,
    sofia.password,
  )
  assert.equal(
    f.store.one('SELECT state FROM jellyfin_migration_activations WHERE account_id=?', sofia.id)!
      .state,
    'pending',
  )

  f.store.options.identityProvider = provider({
    issuer: 'http://127.0.0.1:9/application/o/other/',
  })
  assert.deepEqual(await accounting(f, migrationId), independentOfNothing, 'issuer changed')

  f.store.options.identityProvider = provider({ redirectUri: 'http://lantern.example/callback' })
  assert.deepEqual(await accounting(f, migrationId), independentOfNothing, 'misconfigured')

  f.store.options.identityProvider = provider({ enabled: 'off' })
  assert.deepEqual(await accounting(f, migrationId), independentOfNothing, 'switched off')

  f.store.options.identityProvider = provider()
  f.store.run('DELETE FROM identity_provider_links WHERE account_id=?', sofia.id)
  f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', guest.id)
  assert.deepEqual(
    await accounting(f, migrationId),
    independentOfNothing,
    'unlinked and disabled households are not independent',
  )

  f.store.run('UPDATE accounts SET disabled=0 WHERE id=?', guest.id)
  link(sofia.id, 'subject-sofia', 'http://127.0.0.1:9/application/o/other/')
  const mixed = await accounting(f, migrationId)
  assert.deepEqual(mixed.depends, ['sofia'])
  assert.deepEqual(mixed.sso, [['guest-user', 'needs-password', 'Household SSO']])
})
