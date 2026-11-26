import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, hashPassword } from '../src/server/store.ts'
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
