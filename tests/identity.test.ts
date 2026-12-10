import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { spawn } from 'node:child_process'
import { Store, id, digest, seedDemo, hashPassword } from '../src/server/store.ts'
import {
  createAccount,
  attachAccount,
  selectProfile,
  active,
  profileDto,
  bootstrap,
  profiles,
  requestTitle,
  saveProgress,
  signIn,
  requireManager,
} from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  householdAccess,
  editProfile,
  editAccount,
  createManagedAccount,
  managedAccounts,
  changePassword,
  deviceAction,
  resetAccountPassword,
} from '../src/server/identity.ts'
import { detachGrant } from '../src/server/sessions.ts'
import { approvedScope } from '../src/server/acquisition.ts'
import { video } from './helpers/acquisition.ts'

const passwords = {
  alice: 'public-alice-fixture',
  bob: 'public-bob-fixture',
  new: 'public-new-password',
}
const policy = {
  name: 'Friends',
  canRequest: true,
  ageLimit: null,
  isAdmin: false,
  disabled: false,
  requestLimit: 20,
  requiresApproval: false,
}
async function fixture(t: TestContext, persistent = false) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'identity-'))
  const store = new Store(persistent ? join(root, 'lantern.db') : ':memory:', {
    demo: true,
    mediaRoot: root,
  })
  t.after(() => {
    store.close()
    return rm(root, { recursive: true, force: true })
  })
  await seedDemo(store)
  const alice = await createAccount(store, 'alice', passwords.alice, 'Alice'),
    bob = await createAccount(store, 'bob', passwords.bob, 'Bob')
  const owner = (account: string) =>
    profileDto(
      store.one(
        'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.account_id=? AND p.is_manager=1',
        account,
      )!,
    )
  const device = async (accounts: string[], selected?: string) => {
    const raw = id() + id(),
      token = digest(raw)
    store.run(
      'INSERT INTO devices (token,expires_at) VALUES (?,?)',
      token,
      Date.now() + 30 * 86400000,
    )
    for (const a of accounts) attachAccount(store, token, a)
    if (selected) await selectProfile(store, token, selected)
    return { cookie: `lantern_device=${raw}`, token }
  }
  const actor = owner(alice),
    friend = owner(bob),
    control = await device([alice], actor.id),
    tv = await device([alice, bob], actor.id)
  const req = (path: string, client = control, method = 'GET', body?: unknown, profile?: string) =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: client.cookie,
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
        Origin: 'http://lantern.local',
        ...(profile ? { 'X-Lantern-Profile': profile } : {}),
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  const call = (path: string, body?: unknown, client = control) =>
    handleRequest(store, req(path, client, body === undefined ? 'GET' : 'POST', body))
  return { store, root, alice, bob, actor, friend, control, tv, owner, device, req, call }
}
const cookie = (r: Response) => r.headers.get('Set-Cookie')!.split(';')[0]

test('profile-scoped household writes recheck the device selection after password verification', async (t) => {
  const operations: Record<string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>> = {
    'change password': (f) =>
      changePassword(f.store, f.tv.token, f.actor, passwords.alice, passwords.new, id()),
    'revoke devices': (f) =>
      deviceAction(f.store, f.tv.token, f.actor, passwords.alice, 'revoke-others'),
    'create account': (f) =>
      createManagedAccount(f.store, f.tv.token, f.actor, passwords.alice, {
        ...policy,
        username: 'friends',
        newPassword: passwords.new,
      }),
    'edit account': (f) =>
      editAccount(f.store, f.tv.token, f.actor, passwords.alice, f.bob, policy),
    'reset account password': (f) =>
      resetAccountPassword(f.store, f.tv.token, f.actor, passwords.alice, f.bob, passwords.new),
  }
  for (const [name, write] of Object.entries(operations)) {
    for (const selection of ['cleared', 'switched']) {
      await t.test(`${name}, selection ${selection}`, async (t) => {
        const f = await fixture(t)
        const pending = write(f)
        f.store.run(
          'UPDATE devices SET active_profile_id=? WHERE token=?',
          selection === 'cleared' ? null : f.friend.id,
          f.tv.token,
        )
        const tables = ['accounts', 'profiles', 'devices', 'account_sessions', 'identity_events']
        const snapshot = () => tables.map((table) => f.store.all(`SELECT * FROM ${table}`))
        const before = snapshot()
        await assert.rejects(pending, { status: 409, message: 'The active profile changed.' })
        assert.deepEqual(snapshot(), before)
      })
    }
  }
})

test('household device IDs are public metadata, grants stay independent and revocation preserves personal history', async (t) => {
  const f = await fixture(t)
  requestTitle(f.store, f.actor, 'sintel')
  saveProgress(f.store, f.actor, 'sintel', 'sintel', 8, 100, false, 'retained-view')
  const access = householdAccess(f.store, f.control.token, f.actor),
    target = access.devices.find((d) => !d.current)!
  const bobId = f.store.one(
    'SELECT id FROM account_sessions WHERE account_id=? AND device_token=?',
    f.bob,
    f.tv.token,
  )!.id
  const encoded = JSON.stringify(access)
  for (const privateValue of [
    f.control.token,
    f.tv.token,
    f.store.one('SELECT password FROM accounts WHERE id=?', f.alice)!.password,
    passwords.alice,
  ])
    assert.equal(encoded.includes(privateValue), false)
  assert.equal(
    (
      await f.call('household/devices', {
        action: 'rename',
        sessionId: target.id,
        label: 'Living room TV',
        password: passwords.alice,
      })
    ).status,
    200,
  )
  assert.equal(
    f.store.one('SELECT label FROM account_sessions WHERE id=?', target.id)!.label,
    'Living room TV',
  )
  assert.equal(
    (
      await f.call('household/devices', {
        action: 'revoke',
        sessionId: target.id,
        password: passwords.alice,
      })
    ).status,
    200,
  )
  assert.equal((await f.call('catalogue', undefined, f.tv)).status, 401)
  assert.deepEqual(
    bootstrap(f.store, f.tv.token).accounts.map((a) => a.id),
    [f.bob],
  )
  assert.equal(
    f.store.one(
      'SELECT id FROM account_sessions WHERE account_id=? AND device_token=?',
      f.bob,
      f.tv.token,
    )!.id,
    bobId,
  )
  await selectProfile(f.store, f.tv.token, f.friend.id)
  assert.equal((await f.call('catalogue', undefined, f.tv)).status, 200)
  assert.equal(
    f.store.one('SELECT position FROM progress WHERE profile_id=?', f.actor.id)!.position,
    8,
  )
  assert.equal(
    f.store.one('SELECT withdrawn FROM interests WHERE profile_id=?', f.actor.id)!.withdrawn,
    0,
  )
  assert.equal(
    f.store.one('SELECT COUNT(*) count FROM viewing_sessions WHERE profile_id=?', f.actor.id)!
      .count,
    1,
  )
})

test('device revocation validates live household ownership and cannot target another household session', async (t) => {
  const f = await fixture(t),
    target = f.store.one(
      'SELECT id FROM account_sessions WHERE account_id=? AND device_token=?',
      f.bob,
      f.tv.token,
    )!.id
  assert.equal(
    (
      await f.call('household/devices', {
        action: 'revoke',
        sessionId: target,
        password: passwords.alice,
      })
    ).status,
    404,
  )
  const mine = householdAccess(f.store, f.control.token, f.actor).devices[0].id
  assert.equal(
    (
      await f.call('household/devices', {
        action: 'revoke',
        sessionId: mine,
        password: 'wrong-fixture-password',
      })
    ).status,
    403,
  )
  const child = id()
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar) VALUES (?,?,'Child','blue')",
    child,
    f.alice,
  )
  await selectProfile(f.store, f.control.token, child)
  assert.equal((await f.call('household')).status, 403)
  assert.equal(
    (await f.call('household/devices', { action: 'revoke-others', password: passwords.alice }))
      .status,
    403,
  )
  await selectProfile(f.store, f.control.token, f.actor.id)
  const pending = f.call('household/devices', {
    action: 'revoke-others',
    password: passwords.alice,
  })
  detachGrant(f.store, f.control.token, f.alice)
  assert.equal((await pending).status, 403)
  assert.ok(
    f.store.one(
      'SELECT id FROM account_sessions WHERE account_id=? AND device_token=?',
      f.alice,
      f.tv.token,
    ),
  )
})

test('login rotates the device cookie and preserves other household grant IDs without extending their expiry', async (t) => {
  const f = await fixture(t),
    before = f.store.one(
      'SELECT * FROM account_sessions WHERE device_token=? AND account_id=?',
      f.tv.token,
      f.alice,
    )!
  f.store.run('UPDATE account_sessions SET expires_at=? WHERE id=?', Date.now() + 60000, before.id)
  const expiry = f.store.one(
    'SELECT expires_at FROM account_sessions WHERE id=?',
    before.id,
  )!.expires_at
  const login = await f.call('auth/login', { username: 'bob', password: passwords.bob }, f.tv)
  assert.equal(login.status, 200)
  const next = { cookie: cookie(login), token: '' }
  assert.ok(next.cookie !== f.tv.cookie)
  assert.equal(
    (await f.call('bootstrap', undefined, f.tv).then((r) => r.json())).accounts.length,
    0,
  )
  const state = await login.json()
  assert.equal(state.accounts.length, 2)
  assert.equal(state.activeProfile, null)
  const after = f.store.one('SELECT * FROM account_sessions WHERE id=?', before.id)!
  assert.equal(after.expires_at, expiry)
  assert.ok(after.device_token !== f.tv.token)
  assert.equal((await f.call('profiles/select', { profileId: f.actor.id }, next)).status, 200)
  assert.equal((await f.call('catalogue', undefined, next)).status, 200)
})

test('household grant expiry and disabled accounts are enforced without losing other households', async (t) => {
  const f = await fixture(t)
  f.store.run(
    'UPDATE account_sessions SET expires_at=0 WHERE account_id=? AND device_token=?',
    f.alice,
    f.tv.token,
  )
  assert.deepEqual(
    bootstrap(f.store, f.tv.token).accounts.map((a) => a.id),
    [f.bob],
  )
  assert.ok(!profiles(f.store, f.tv.token).some((p) => p.accountId === f.alice))
  assert.equal((await f.call('profiles/select', { profileId: f.actor.id }, f.tv)).status, 403)
  assert.equal(
    (
      await f.call(
        'profiles/create',
        {
          accountId: f.alice,
          password: passwords.alice,
          name: 'Expired',
          avatar: 'sage',
          ageLimit: null,
          canRequest: true,
        },
        f.tv,
      )
    ).status,
    403,
  )
  await selectProfile(f.store, f.tv.token, f.friend.id)
  f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', f.bob)
  assert.equal((await f.call('catalogue', undefined, f.tv)).status, 403)
  await assert.rejects(() => signIn(f.store, 'bob', passwords.bob), /incorrect/)
  f.store.run('UPDATE accounts SET disabled=0 WHERE id=?', f.bob)
  f.store.run('UPDATE devices SET expires_at=0 WHERE token=?', f.tv.token)
  assert.equal((await f.call('catalogue', undefined, f.tv)).status, 401)
})

test('a native password change rotates current credentials and revokes only this household elsewhere', async (t) => {
  const f = await fixture(t)
  attachAccount(f.store, f.control.token, f.bob)
  await selectProfile(f.store, f.control.token, f.actor.id)
  const other = f.store.one(
    'SELECT id,expires_at FROM account_sessions WHERE account_id=? AND device_token=?',
    f.bob,
    f.control.token,
  )!
  const changed = await f.call('household/password', {
    password: passwords.alice,
    newPassword: passwords.new,
  })
  assert.equal(changed.status, 200)
  const next = { cookie: cookie(changed), token: '' }
  assert.ok(next.cookie !== f.control.cookie)
  assert.equal((await changed.json()).activeProfile.id, f.actor.id)
  assert.equal((await f.call('catalogue', undefined, next)).status, 200)
  const retained = f.store.one(
    'SELECT id,expires_at,device_token FROM account_sessions WHERE id=?',
    other.id,
  )!
  assert.equal(retained.expires_at, other.expires_at)
  assert.ok(retained.device_token !== f.control.token)
  assert.equal((await f.call('catalogue')).status, 401)
  assert.equal((await f.call('catalogue', undefined, f.tv)).status, 401)
  assert.deepEqual(
    bootstrap(f.store, f.tv.token).accounts.map((a) => a.id),
    [f.bob],
  )
  await assert.rejects(() => signIn(f.store, 'alice', passwords.alice), /incorrect/)
  assert.equal(await signIn(f.store, 'alice', passwords.new), f.alice)
  const audit = JSON.stringify(f.store.all('SELECT detail FROM identity_events'))
  assert.equal(
    audit.includes(passwords.alice) || audit.includes(passwords.new) || audit.includes('scrypt:'),
    false,
  )
})

test('profile editing keeps identity/history, enforces household ceilings and invalidates selected access', async (t) => {
  const f = await fixture(t)
  f.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', f.alice)
  const created = await f.call('profiles/create', {
    accountId: f.alice,
    password: passwords.alice,
    name: 'Child',
    avatar: 'blue',
    ageLimit: 8,
    canRequest: true,
  })
  assert.equal(created.status, 201)
  const child = (await created.json()).profiles.find((p: { name: string }) => p.name === 'Child')
  await selectProfile(f.store, f.tv.token, child.id)
  const actor = active(f.store, f.tv.token)
  requestTitle(f.store, actor, 'caminandes')
  saveProgress(f.store, actor, 'caminandes', 'caminandes', 9, 120, false, 'child-history')
  const input = {
    accountId: f.alice,
    profileId: child.id,
    password: passwords.alice,
    name: 'Young viewer',
    avatar: 'sage',
    ageLimit: 8,
    canRequest: false,
    disabled: true,
  }
  assert.equal((await f.call('profiles/edit', { ...input, ageLimit: 18 })).status, 403)
  assert.equal((await f.call('profiles/edit', { ...input, isManager: true })).status, 400)
  assert.equal((await f.call('profiles/edit', { ...input, profileId: f.friend.id })).status, 404)
  assert.equal((await f.call('profiles/edit', input)).status, 200)
  assert.ok(!profiles(f.store, f.tv.token).some((p) => p.id === child.id))
  assert.equal((await f.call('catalogue', undefined, f.tv)).status, 401)
  assert.equal(
    f.store.one('SELECT position FROM progress WHERE profile_id=?', child.id)!.position,
    9,
  )
  assert.equal(approvedScope(f.store, 'caminandes').approved, false)
  assert.equal(
    (await f.call('profiles/edit', { ...input, disabled: false, canRequest: true, pin: '2468' }))
      .status,
    200,
  )
  await assert.rejects(() => selectProfile(f.store, f.tv.token, child.id), /PIN/)
  await selectProfile(f.store, f.tv.token, child.id, '2468')
  assert.equal(active(f.store, f.tv.token).ageLimit, 8)
  assert.equal(approvedScope(f.store, 'caminandes').approved, true)
  assert.equal(
    (await f.call('profiles/edit', { ...input, profileId: f.actor.id, disabled: true })).status,
    409,
  )
})

test('profile mutation proof is rechecked after asynchronous credential/PIN work', async (t) => {
  const f = await fixture(t),
    input = {
      accountId: f.alice,
      profileId: f.actor.id,
      password: passwords.alice,
      name: 'Do not apply',
      avatar: 'blue',
      ageLimit: null,
      canRequest: true,
      disabled: false,
      pin: '9876',
    }
  const pending = editProfile(f.store, f.control.token, input)
  f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', f.alice)
  await assert.rejects(() => pending, /Sign in/)
  assert.equal(f.store.one('SELECT name FROM profiles WHERE id=?', f.actor.id)!.name, 'Alice')
  f.store.run('UPDATE accounts SET disabled=0 WHERE id=?', f.alice)
  const password = await hashPassword('different-public-fixture')
  const login = f.call('auth/login', { username: 'alice', password: passwords.alice })
  f.store.run('UPDATE accounts SET password=? WHERE id=?', password, f.alice)
  assert.equal((await login).status, 401)
})

test('native administrators manage accounts, approval and ceilings while the last administrator stays available', async (t) => {
  const f = await fixture(t)
  assert.equal((await f.call('manage/accounts')).status, 200)
  assert.equal(
    (
      await f.call('manage/accounts', {
        ...policy,
        username: 'created',
        newPassword: passwords.new,
        password: passwords.alice,
      })
    ).status,
    201,
  )
  const created = f.store.one("SELECT id FROM accounts WHERE username='created'")!.id
  assert.equal(
    (
      await f.call(`manage/accounts/${created}`, {
        ...policy,
        name: 'Restricted friend',
        ageLimit: 12,
        canRequest: false,
        requiresApproval: true,
        requestLimit: 3,
        password: passwords.alice,
      })
    ).status,
    200,
  )
  const saved = managedAccounts(f.store, f.actor).find((a) => a.id === created)!
  assert.equal(saved.ageLimit, 12)
  assert.equal(saved.canRequest, false)
  assert.equal(saved.requiresApproval, true)
  assert.equal(saved.requestLimit, 3)
  assert.equal(
    (
      await f.call(`manage/accounts/${f.alice}`, {
        ...policy,
        name: 'Alice',
        isAdmin: false,
        password: passwords.alice,
      })
    ).status,
    409,
  )
  assert.equal(
    (
      await f.call(`manage/accounts/${f.alice}`, {
        ...policy,
        name: 'Alice',
        isAdmin: true,
        disabled: true,
        password: passwords.alice,
      })
    ).status,
    409,
  )
  const bobDevice = await f.device([f.bob], f.friend.id)
  assert.equal((await f.call('manage/accounts', undefined, bobDevice)).status, 403)
  assert.equal(
    (
      await f.call(
        'manage/accounts',
        { ...policy, username: 'forbidden', newPassword: passwords.new, password: passwords.bob },
        bobDevice,
      )
    ).status,
    403,
  )
  const duplicate = await f.call('manage/accounts', {
    ...policy,
    username: 'ＢＯＢ',
    newPassword: passwords.new,
    password: passwords.alice,
  })
  assert.equal(duplicate.status, 409)
  const detail = JSON.stringify(f.store.all('SELECT detail FROM identity_events'))
  assert.equal(
    detail.includes(passwords.alice) ||
      detail.includes(passwords.new) ||
      detail.includes('scrypt:'),
    false,
  )
})

test('administrator resets revoke only the target household and preserve identities and viewing/request state', async (t) => {
  const f = await fixture(t)
  requestTitle(f.store, f.friend, 'sintel')
  saveProgress(f.store, f.friend, 'sintel', 'sintel', 16, 120, false, 'bob-history')
  const response = await f.call(`manage/accounts/${f.bob}/password`, {
    password: passwords.alice,
    newPassword: passwords.new,
  })
  assert.equal(response.status, 200)
  assert.equal(await signIn(f.store, 'bob', passwords.new), f.bob)
  await assert.rejects(() => signIn(f.store, 'bob', passwords.bob), /incorrect/)
  assert.ok(
    f.store.one(
      'SELECT account_id FROM device_accounts WHERE device_token=? AND account_id=?',
      f.tv.token,
      f.alice,
    ),
  )
  assert.ok(!f.store.one('SELECT account_id FROM device_accounts WHERE account_id=?', f.bob))
  assert.equal(
    f.store.one('SELECT position FROM progress WHERE profile_id=?', f.friend.id)!.position,
    16,
  )
  assert.equal(
    f.store.one('SELECT withdrawn FROM interests WHERE profile_id=?', f.friend.id)!.withdrawn,
    0,
  )
  assert.equal(
    (
      await f.call(`manage/accounts/${f.alice}/password`, {
        password: passwords.alice,
        newPassword: passwords.new,
      })
    ).status,
    409,
  )
})

test('administrator and background authority cannot survive account demotion or disabling', async (t) => {
  const f = await fixture(t)
  const pending = createManagedAccount(f.store, f.control.token, f.actor, passwords.alice, {
    ...policy,
    username: 'must-not-create',
    newPassword: passwords.new,
  })
  f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.alice)
  await assert.rejects(() => pending, /household owner/)
  assert.ok(!f.store.one("SELECT id FROM accounts WHERE username='must-not-create'"))
  assert.throws(() => requireManager(f.store, f.actor, true), /household owner/)
  f.store.run('UPDATE accounts SET is_admin=1,disabled=1 WHERE id=?', f.alice)
  assert.throws(() => requireManager(f.store, f.actor, true), /household owner/)
})

test('the public demo account cannot administer native households or expose their management data', async (t) => {
  const f = await fixture(t),
    demo = await f.device(['demo-household'], 'pedro')
  assert.equal((await f.call('manage/accounts', undefined, demo)).status, 403)
  assert.equal((await f.call('household', undefined, demo)).status, 403)
  assert.equal((await f.call('manage/requests', undefined, demo)).status, 403)
  assert.equal(bootstrap(f.store, demo.token).accounts[0].isAdmin, false)
  requestTitle(f.store, active(f.store, demo.token), 'cosmos-laundromat')
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.req('requests/cosmos-laundromat/demo', demo, 'PATCH', { status: 'searching', progress: null }),
      )
    ).status,
    200,
  )
})

test('household PIN recovery works at the profile picker and does not require the forgotten PIN', async (t) => {
  const f = await fixture(t)
  assert.equal(
    (
      await f.call('profiles/protect', {
        profileId: f.actor.id,
        password: passwords.alice,
        pin: '1234',
      })
    ).status,
    200,
  )
  assert.equal(bootstrap(f.store, f.control.token).activeProfile, null)
  assert.equal(bootstrap(f.store, f.tv.token).activeProfile, null)
  assert.equal((await f.call('profiles/select', { profileId: f.actor.id })).status, 403)
  assert.equal(
    (
      await f.call('profiles/protect', {
        profileId: f.actor.id,
        password: 'incorrect-public-password',
        pin: '9876',
      })
    ).status,
    403,
  )
  assert.equal(
    (
      await f.call('profiles/protect', {
        profileId: f.actor.id,
        password: passwords.alice,
        pin: '9876',
      })
    ).status,
    200,
  )
  assert.equal(
    (await f.call('profiles/select', { profileId: f.actor.id, pin: '9876' })).status,
    200,
  )
  assert.equal(
    (
      await f.call('profiles/protect', {
        profileId: f.friend.id,
        password: passwords.bob,
        pin: null,
      })
    ).status,
    403,
  )
})

test('concurrent profile creation cannot exceed the enabled-profile ceiling', async (t) => {
  const f = await fixture(t)
  for (let n = 0; n < 10; n++)
    f.store.run(
      "INSERT INTO profiles (id,account_id,name,avatar) VALUES (?,?,'Existing','sage')",
      id(),
      f.alice,
    )
  const create = (name: string) =>
    f.call('profiles/create', {
      accountId: f.alice,
      password: passwords.alice,
      name,
      avatar: 'blue',
      ageLimit: null,
      canRequest: true,
      pin: '1234',
    })
  const results = await Promise.all([create('One'), create('Two')])
  assert.equal(results.filter((r) => r.status === 201).length, 1)
  const refused = results.find((r) => r.status !== 201)!
  assert.ok([400, 409].includes(refused.status), `Unexpected refusal status ${refused.status}`)
  assert.deepEqual(await refused.json(), {
    error:
      refused.status === 400
        ? 'This household already has 12 profiles.'
        : 'This household already has 12 enabled profiles.',
  })
  assert.equal(
    f.store.one('SELECT COUNT(*) count FROM profiles WHERE account_id=? AND disabled=0', f.alice)!
      .count,
    12,
  )
})

test('administrator disable/restore revokes household sign-ins while preserving identities and other households', async (t) => {
  const f = await fixture(t)
  requestTitle(f.store, f.friend, 'sintel')
  saveProgress(f.store, f.friend, 'sintel', 'sintel', 19, 120, false, 'disabled-retained')
  const fields = { ...policy, name: 'Bob', disabled: true, password: passwords.alice }
  assert.equal((await f.call(`manage/accounts/${f.bob}`, fields)).status, 200)
  assert.ok(
    f.store.one(
      'SELECT id FROM account_sessions WHERE account_id=? AND device_token=?',
      f.alice,
      f.tv.token,
    ),
  )
  assert.equal(
    f.store.one('SELECT COUNT(*) count FROM account_sessions WHERE account_id=?', f.bob)!.count,
    0,
  )
  await assert.rejects(() => signIn(f.store, 'bob', passwords.bob), /incorrect/)
  assert.equal(approvedScope(f.store, 'sintel').approved, false)
  assert.equal(
    (await f.call(`manage/accounts/${f.bob}`, { ...fields, disabled: false })).status,
    200,
  )
  assert.equal(await signIn(f.store, 'bob', passwords.bob), f.bob)
  assert.equal((await f.call('profiles/select', { profileId: f.friend.id }, f.tv)).status, 403)
  assert.equal(
    f.store.one('SELECT position FROM progress WHERE profile_id=?', f.friend.id)!.position,
    19,
  )
  assert.equal(
    f.store.one('SELECT withdrawn FROM interests WHERE profile_id=?', f.friend.id)!.withdrawn,
    0,
  )
  assert.equal(approvedScope(f.store, 'sintel').approved, true)
})

test('revocation denies an existing native playback manifest on the next authenticated request', async (t) => {
  const f = await fixture(t),
    generated = await video(f.root, 'eng', 'media/native.mp4')
  f.store.run(
    'INSERT INTO files (id,title_id,path,mime,duration) VALUES (?,?,?,?,?)',
    'revocation-video',
    'sintel',
    join(f.root, generated.name),
    'video/mp4',
    0.5,
  )
  const playback = await f.call('playback', { fileId: 'revocation-video', mode: 'auto' }, f.tv)
  assert.equal(playback.status, 200)
  const session = await playback.json(),
    path = new URL(session.url, 'http://lantern.local').pathname.replace('/api/', '')
  assert.equal((await f.call(path, undefined, f.tv)).status, 200)
  const target = householdAccess(f.store, f.control.token, f.actor).devices.find((d) => !d.current)!
  assert.equal(
    (
      await f.call('household/devices', {
        action: 'revoke',
        sessionId: target.id,
        password: passwords.alice,
      })
    ).status,
    200,
  )
  assert.equal((await f.call(path, undefined, f.tv)).status, 401)
})

test('existing household sessions migrate with unknown activity and preserve expiry across restart', async (t) => {
  const f = await fixture(t, true),
    path = join(f.root, 'lantern.db'),
    expiry = f.store.one('SELECT expires_at FROM devices WHERE token=?', f.tv.token)!.expires_at
  f.store.db.exec(
    'DROP TABLE account_sessions; ALTER TABLE accounts DROP COLUMN disabled; ALTER TABLE profiles DROP COLUMN disabled',
  )
  f.store.close()
  const migrated = new Store(path, { demo: true })
  t.after(() => migrated.close())
  const session = migrated.one(
    'SELECT * FROM account_sessions WHERE device_token=? AND account_id=?',
    f.tv.token,
    f.alice,
  )!
  assert.equal(session.expires_at, expiry)
  assert.equal(session.created_at, null)
  assert.equal(session.last_seen_at, null)
  assert.equal(active(migrated, f.tv.token).id, f.actor.id)
  const publicId = session.id
  migrated.close()
  const restarted = new Store(path, { demo: true })
  t.after(() => restarted.close())
  assert.equal(
    restarted.one(
      'SELECT id FROM account_sessions WHERE device_token=? AND account_id=?',
      f.tv.token,
      f.alice,
    )!.id,
    publicId,
  )
})

test('local recovery takes passwords only on stdin, revokes target sign-ins and preserves account history', async (t) => {
  const f = await fixture(t, true)
  requestTitle(f.store, f.actor, 'sintel')
  saveProgress(f.store, f.actor, 'sintel', 'sintel', 21, 120, false, 'operator-retained')
  const run = (input: string) =>
    new Promise<{ code: number | null; output: string }>((resolveResult) => {
      const child = spawn(
        process.execPath,
        ['--experimental-strip-types', 'scripts/reset-password.mts', '--username', 'alice'],
        {
          cwd: resolve('.'),
          env: { ...process.env, LANTERN_DB: join(f.root, 'lantern.db') },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      )
      let output = ''
      child.stdout.on('data', (c) => (output += c))
      child.stderr.on('data', (c) => (output += c))
      child.on('close', (code) => resolveResult({ code, output }))
      child.stdin.end(input)
    })
  const mismatch = await run(`${passwords.new}\nnot-the-same-fixture\n`)
  assert.equal(mismatch.code, 1)
  assert.equal(await signIn(f.store, 'alice', passwords.alice), f.alice)
  const result = await run(`${passwords.new}\n${passwords.new}\n`)
  assert.equal(result.code, 0)
  assert.equal(result.output.includes(passwords.new), false)
  assert.equal(await signIn(f.store, 'alice', passwords.new), f.alice)
  assert.equal(
    f.store.one('SELECT COUNT(*) count FROM account_sessions WHERE account_id=?', f.alice)!.count,
    0,
  )
  assert.ok(f.store.one('SELECT id FROM account_sessions WHERE account_id=?', f.bob))
  assert.equal(
    f.store.one('SELECT position FROM progress WHERE profile_id=?', f.actor.id)!.position,
    21,
  )
  assert.equal(
    f.store.one('SELECT withdrawn FROM interests WHERE profile_id=?', f.actor.id)!.withdrawn,
    0,
  )
  assert.ok(
    f.store.one(
      "SELECT id FROM identity_events WHERE kind='operator-password-reset' AND account_id=?",
      f.alice,
    ),
  )
})
