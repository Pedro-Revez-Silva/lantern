import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/server/store.ts'
import { untilNextWrite } from '../src/server/title-identity.ts'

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
