import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, digest, hashPassword } from '../src/server/store.ts'
import { untilNextWrite } from '../src/server/title-identity.ts'
import { compatFixture, passwords } from './helpers/jellyfin-compat-fixture.ts'

async function storeWithNeighbour(t: { after: (fn: () => Promise<void>) => void }) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'cross-connection-'))
  const path = join(root, 'lantern.db')
  const store = new Store(path)
  const neighbour = new DatabaseSync(path)
  neighbour.exec('PRAGMA busy_timeout = 5000')
  t.after(async () => {
    neighbour.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  return { store, neighbour }
}

test('a write committed by another connection invalidates the until-next-write cache', async (t) => {
  const { store, neighbour } = await storeWithNeighbour(t)
  let computed = 0
  const read = () => untilNextWrite(store, 'probe', () => ++computed)
  assert.equal(read(), 1)
  assert.equal(read(), 1)
  neighbour.prepare("INSERT INTO settings (key,value) VALUES ('probe','other process')").run()
  assert.equal(read(), 2)
  assert.equal(read(), 2)
  store.run("UPDATE settings SET value='this process' WHERE key='probe'")
  assert.equal(read(), 3)
})

function beforeNextTransaction(store: Store, write: (other: DatabaseSync) => void) {
  const begin = store.transaction.bind(store)
  const other = new DatabaseSync(store.db.location()!)
  other.exec('PRAGMA busy_timeout = 5000')
  store.transaction = (<T>(fn: () => T) => {
    store.transaction = begin
    write(other)
    other.close()
    return begin(fn)
  }) as typeof store.transaction
}

test('a PIN committed by another connection before the session is issued refuses the Jellyfin sign-in', async (t) => {
  const f = await compatFixture(t)
  const pin = await hashPassword('1357')
  beforeNextTransaction(f.store, (other) =>
    other.prepare('UPDATE profiles SET pin=? WHERE id=?').run(pin, f.aliceOwner),
  )
  const refused = await f.json('POST', '/Users/AuthenticateByName', {
    body: { Username: 'alice', Pw: passwords.alice },
  })
  assert.equal(refused.status, 401)
  assert.match(refused.body.title, /Quick Connect/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM jellyfin_compat_devices')!.n, 0)
})

test('an API-key revocation committed by another connection is not undone by the renewal', async (t) => {
  const f = await compatFixture(t)
  const alice = await f.login('alice', passwords.alice, 'seerr-device')
  await f.request('POST', '/Auth/Keys?App=Seerr', { token: alice.AccessToken })
  const keys = await f.json('GET', '/Auth/Keys', { token: alice.AccessToken })
  const key = keys.body.Items.find((item: { AppName: string }) => item.AppName === 'Seerr')
  const device = digest(key.AccessToken)
  const soon = Date.now() + 60000
  f.store.run('UPDATE account_sessions SET expires_at=? WHERE device_token=?', soon, device)
  f.store.run('UPDATE devices SET expires_at=? WHERE token=?', soon, device)
  beforeNextTransaction(f.store, (other) =>
    other.prepare('DELETE FROM device_accounts WHERE device_token=?').run(device),
  )
  await f.request('GET', '/System/Info', { token: key.AccessToken })
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM device_accounts WHERE device_token=?', device)!.n,
    0,
  )
  assert.equal(
    f.store.one('SELECT expires_at FROM devices WHERE token=?', device)!.expires_at,
    soon,
  )
})

test('an API key that is due and still granted is renewed', async (t) => {
  const f = await compatFixture(t)
  const alice = await f.login('alice', passwords.alice, 'seerr-device')
  await f.request('POST', '/Auth/Keys?App=Seerr', { token: alice.AccessToken })
  const keys = await f.json('GET', '/Auth/Keys', { token: alice.AccessToken })
  const key = keys.body.Items.find((item: { AppName: string }) => item.AppName === 'Seerr')
  const device = digest(key.AccessToken)
  const soon = Date.now() + 60000
  f.store.run('UPDATE account_sessions SET expires_at=? WHERE device_token=?', soon, device)
  f.store.run('UPDATE devices SET expires_at=? WHERE token=?', soon, device)
  assert.equal((await f.request('GET', '/System/Info', { token: key.AccessToken })).status, 200)
  assert.ok(f.store.one('SELECT expires_at FROM devices WHERE token=?', device)!.expires_at > soon)
  assert.ok(
    f.store.one('SELECT expires_at FROM account_sessions WHERE device_token=?', device)!
      .expires_at > soon,
  )
})

test('a taste committed by another connection survives an unfavourite from a Jellyfin client', async (t) => {
  const f = await compatFixture(t)
  const title = f.addTitle({ name: 'Shared Taste', kind: 'movie', year: 2001 })
  await f.addFile({ titleId: title, library: 'movies', name: 'shared.mp4' })
  const alice = await f.login('alice', passwords.alice)
  const items = (await f.json('GET', '/Items?Recursive=true', { token: alice.AccessToken })).body
    .Items
  const item = items.find((i: { Name: string }) => i.Name === 'Shared Taste')
  f.store.run('INSERT INTO favorites VALUES (?,?)', f.aliceOwner, title)
  f.store.run("INSERT INTO recommendation_feedback VALUES (?,?,'like',1)", f.aliceOwner, title)
  beforeNextTransaction(f.store, (other) => {
    other
      .prepare('DELETE FROM favorites WHERE profile_id=? AND title_id=?')
      .run(f.aliceOwner, title)
    other
      .prepare("UPDATE recommendation_feedback SET signal='hide' WHERE profile_id=? AND title_id=?")
      .run(f.aliceOwner, title)
  })
  const cleared = await f.json('DELETE', `/UserFavoriteItems/${item.Id}`, {
    token: alice.AccessToken,
  })
  assert.equal(cleared.status, 200)
  assert.equal(
    f.store.one(
      'SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
      f.aliceOwner,
      title,
    )?.signal,
    'hide',
  )
})
