import { test } from 'node:test'
import assert from 'node:assert/strict'
import { useEffect, useState } from 'react'
import { AuthScreen } from '../src/components/auth.tsx'
import { AccountSetupLinks } from '../src/components/account-setup.tsx'
import { migrationFixture } from './helpers/jellyfin-migration.ts'
import { browser, context } from './helpers/combined-web.tsx'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>

const OWNER_PASSWORD = 'fixture owner password'

async function waitingHousehold(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  let view = await f.drive(started.body.id)
  for (const user of view.users) {
    const decision =
      user.name === 'sofia'
        ? { kind: 'new-household', username: 'sofia', name: 'Sofia', acknowledge: true }
        : { kind: 'skip' }
    view = (await f.call(`${f.base}/migrations/${view.id}/users/${user.ref}`, 'POST', { decision }))
      .body
  }
  await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  await f.drive(view.id)
  delete (f.store.options as { metadataSources?: unknown }).metadataSources
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.member)
  return f.store.one("SELECT id FROM accounts WHERE username='sofia'")!.id as string
}

function DelayedSignIn() {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const show = () => setShown(true)
    window.addEventListener('lantern-test-open', show)
    return () => window.removeEventListener('lantern-test-open', show)
  }, [])
  return shown ? <AuthScreen /> : <p>Closed</p>
}

async function openSignIn(fragment: string) {
  const ctx = context()
  const f = await migrationFixture(ctx.t)
  const accountId = await waitingHousehold(f)
  const b = await browser({ raw: f.ownerRaw, store: f.store } as never, () => <DelayedSignIn />)
  await b.settle(() => b.container.textContent === 'Closed', 'closed page')
  b.win.history.replaceState(null, '', `/signin${fragment}`)
  await b.fire(b.win, 'lantern-test-open')
  return { ctx, f, b, accountId }
}

const changes = (b: Awaited<ReturnType<typeof browser>>) =>
  b.sent.filter((r) => r.method !== 'GET' && /^\/api\/(auth|manage)\//.test(r.path))

const inputs = (b: Awaited<ReturnType<typeof browser>>) =>
  Array.from(
    b.win.document.querySelectorAll('form[aria-label="Choose your Lantern password"] input'),
  ) as unknown as HTMLInputElement[]

test('a setup link clears its fragment, posts the token only in the body and leads to sign-in', async () => {
  const ctx = context()
  const f = await migrationFixture(ctx.t)
  const accountId = await waitingHousehold(f)
  const token = (
    await f.call(`manage/account-setup/${accountId}/invitation`, 'POST', {
      password: OWNER_PASSWORD,
    })
  ).body.token as string
  const b = await browser({ raw: f.ownerRaw, store: f.store } as never, () => <DelayedSignIn />)
  try {
    await b.settle(() => b.container.textContent === 'Closed', 'closed page')
    b.win.history.replaceState(null, '', `/signin#setup=${token}`)
    await b.fire(b.win, 'lantern-test-open')
    await b.settle(
      () => (b.container.textContent ?? '').includes('Choose your password.'),
      'setup form',
    )
    assert.equal(b.win.location.hash, '')
    assert.equal(b.win.location.href, 'http://lantern.local/signin')
    assert.equal(b.query('form:not([hidden]) input[autocomplete="username"]'), null)
    const [password, repeat] = inputs(b)
    await b.type(password, 'sofia lantern password')
    await b.type(repeat, 'sofia lantern password')
    await b.click('Save password')
    await b.settle(
      () => (b.container.textContent ?? '').includes('Your password is saved.'),
      'saved notice',
    )
    assert.equal(b.query<HTMLInputElement>('input[autocomplete="username"]')!.value, 'sofia')
    const writes = changes(b)
    assert.deepEqual(writes, [
      {
        path: '/api/auth/setup',
        method: 'POST',
        body: { token, password: 'sofia lantern password' },
      },
    ])
    assert.ok(b.sent.every((r) => !r.path.includes(token)))
    assert.equal((await f.login('sofia', 'sofia lantern password')).status, 200)
  } finally {
    await b.cleanup()
    await ctx.done()
  }
})

test('different passwords and an incomplete link never reach the server', async () => {
  const opened = await openSignIn('#setup=' + 'b'.repeat(64))
  try {
    const { b } = opened
    await b.settle(
      () => (b.container.textContent ?? '').includes('Choose your password.'),
      'setup form',
    )
    const [password, repeat] = inputs(b)
    await b.type(password, 'first password')
    await b.type(repeat, 'second password')
    await b.click('Save password')
    assert.match(b.container.textContent ?? '', /The two passwords are different\./)
    assert.deepEqual(changes(b), [])
  } finally {
    await opened.b.cleanup()
    await opened.ctx.done()
  }
  const partial = await openSignIn('#setup=abc')
  try {
    const { b } = partial
    await b.settle(
      () => (b.container.textContent ?? '').includes('This setup link is incomplete.'),
      'incomplete notice',
    )
    assert.equal(b.win.location.hash, '')
    assert.ok(b.query('input[autocomplete="username"]'))
    assert.deepEqual(changes(b), [])
  } finally {
    await partial.b.cleanup()
    await partial.ctx.done()
  }
})

test('an administrator creates a link after re-entering their password and sees it once', async () => {
  const ctx = context()
  const f = await migrationFixture(ctx.t)
  const accountId = await waitingHousehold(f)
  let refreshed = 0
  const b = await browser({ raw: f.ownerRaw, store: f.store } as never, () => (
    <AccountSetupLinks
      household={{ accountId, accountName: 'Sofia', username: 'sofia' }}
      expiresAt={null}
      onChange={() => refreshed++}
    />
  ))
  try {
    await b.settle(() => !!b.buttonNamed('Create setup link'), 'create button')
    await b.click('Create setup link')
    await b.type(
      b.query<HTMLInputElement>('input[autocomplete="current-password"]')!,
      OWNER_PASSWORD,
    )
    await b.click('Create link')
    await b.settle(() => !!b.query('input[aria-label="Setup link"]'), 'issued link')
    const link = b.query<HTMLInputElement>('input[aria-label="Setup link"]')!.value
    const match = /^http:\/\/lantern\.local\/signin#setup=([a-f0-9]{64})$/.exec(link)
    assert.ok(match, link)
    assert.deepEqual(changes(b), [
      {
        path: `/api/manage/account-setup/${accountId}/invitation`,
        method: 'POST',
        body: { password: OWNER_PASSWORD },
      },
    ])
    assert.equal(refreshed, 1)
    assert.match(b.container.textContent ?? '', /They sign in as sofia afterwards\./)
    const used = await f.call('auth/setup', 'POST', {
      token: match[1],
      password: 'sofia lantern password',
    })
    assert.deepEqual([used.status, used.body], [200, { username: 'sofia' }])
  } finally {
    await b.cleanup()
    await ctx.done()
  }
})
