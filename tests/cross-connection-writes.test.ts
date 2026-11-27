import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { profileDto } from '../src/server/domain.ts'
import { ensureMediaVersionsSchema, saveVersionProgress } from '../src/server/media-versions.ts'
import { Store, digest, hashPassword, type Row } from '../src/server/store.ts'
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

test('version progress and its activity order commit before a second connection can save a newer position', async (t) => {
  const f = await compatFixture(t)
  const titleId = f.addTitle({ name: 'Shared Progress', kind: 'movie' })
  const { fileId } = await f.addFile({ titleId, library: 'movies', name: 'shared-progress.mp4' })
  const { store } = f
  ensureMediaVersionsSchema(store)
  const profile = profileDto(store.one('SELECT * FROM profiles WHERE id=?', f.aliceOwner)!)
  const other = new DatabaseSync(store.db.location()!)
  other.exec('PRAGMA busy_timeout = 0')
  t.after(() => other.close())
  const saveNewerPosition = () => {
    other.exec('BEGIN IMMEDIATE')
    try {
      other
        .prepare(
          'UPDATE progress SET position=9,activity_order=activity_order+1 WHERE profile_id=? AND item_id=?',
        )
        .run(profile.id, titleId)
      other
        .prepare(
          'INSERT INTO media_version_progress (profile_id,file_id,title_id,item_id,position,duration,completed,progress_order,updated_at) SELECT profile_id,?,title_id,item_id,position,duration,completed,activity_order,0 FROM progress WHERE profile_id=? AND item_id=? ON CONFLICT(profile_id,file_id) DO UPDATE SET position=excluded.position,progress_order=excluded.progress_order',
        )
        .run(fileId, profile.id, titleId)
      other.exec('COMMIT')
    } catch (error) {
      other.exec('ROLLBACK')
      throw error
    }
  }
  const read = store.one.bind(store)
  let attempted = false
  let blocked = false
  store.one = <T = Row>(sql: string, ...values: SQLInputValue[]) => {
    const result = read<T>(sql, ...values)
    if (
      sql === 'SELECT activity_order FROM progress WHERE profile_id=? AND item_id=?' &&
      !attempted
    ) {
      attempted = true
      try {
        saveNewerPosition()
      } catch (error) {
        if (
          !error ||
          typeof error !== 'object' ||
          !('errcode' in error) ||
          (Number(error.errcode) & 255) !== 5
        )
          throw error
        blocked = true
      }
    }
    return result
  }
  const assertPosition = (expected: number) => {
    const saved = store.one(
      `SELECT p.position,p.activity_order,v.position version_position,v.progress_order
       FROM progress p JOIN media_version_progress v ON v.profile_id=p.profile_id AND v.item_id=p.item_id
       WHERE p.profile_id=? AND p.item_id=? AND v.file_id=?`,
      profile.id,
      titleId,
      fileId,
    )!
    assert.equal(saved.position, expected)
    assert.equal(saved.version_position, expected)
    assert.equal(saved.progress_order, saved.activity_order)
  }
  saveVersionProgress(store, profile, titleId, {
    itemId: titleId,
    fileId,
    position: 3,
    duration: 60,
    completed: false,
  })
  assert.equal(attempted, true)
  if (blocked) {
    assertPosition(3)
    saveNewerPosition()
  }
  assertPosition(9)
})
