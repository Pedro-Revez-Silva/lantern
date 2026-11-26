import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tvFixture } from './helpers/tv.ts'
import { video } from './helpers/acquisition.ts'
import { handleRequest } from '../src/server/http.ts'
import { selectProfile } from '../src/server/domain.ts'

test('configured libraries scan independently through HTTP and catalogue filters retain profile content limits', async (t) => {
  const f = await tvFixture(t)
  const family = join(f.root, 'family'),
    adults = join(f.root, 'adults')
  await mkdir(family)
  await mkdir(adults)
  f.store.options.libraries = [
    { id: 'family', name: 'Family library', path: family, kind: 'movies' },
    { id: 'adults', name: 'Adult library', path: adults, kind: 'movies' },
  ]
  await video(family, 'eng', 'Family Film (2025).mp4', '320x180')
  await video(adults, 'eng', 'Adult Film (2025).mp4', '320x180')
  const first = await handleRequest(
    f.store,
    f.request('library/scan', 'POST', { library: 'family' }),
  )
  assert.equal(first.status, 200, await first.clone().text())
  assert.equal((await first.json()).files, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 1)
  assert.equal(
    (await handleRequest(f.store, f.request('library/scan', 'POST', { library: 'adults' }))).status,
    200,
  )
  f.store.run("UPDATE titles SET age_rating=CASE name WHEN 'Family Film' THEN 6 ELSE 18 END")
  const ownStatus = await (await handleRequest(f.store, f.request('library/status'))).json()
  assert.equal(ownStatus.libraries.length, 2)
  assert.ok(!JSON.stringify(ownStatus).includes(f.root))
  assert.equal(
    (await handleRequest(f.store, f.request('library/scan', 'POST', { path: family }))).status,
    400,
  )
  const selected = await (
    await handleRequest(f.store, f.request('catalogue?sourceLibrary=family&library=true'))
  ).json()
  assert.deepEqual(
    selected.map((title: { name: string }) => title.name),
    ['Family Film'],
  )
  assert.equal(
    (await handleRequest(f.store, f.request('catalogue?sourceLibrary=../outside'))).status,
    400,
  )
  await selectProfile(f.store, f.device, f.child.id)
  const childAdult = await (
    await handleRequest(f.store, f.request('catalogue?sourceLibrary=adults'))
  ).json()
  assert.deepEqual(childAdult, [])
  const facets = await (await handleRequest(f.store, f.request('catalogue/facets'))).json()
  assert.deepEqual(
    facets.libraries.map((library: { id: string }) => library.id),
    ['family'],
  )
  const status = await (await handleRequest(f.store, f.request('library/status'))).json()
  assert.deepEqual(status.libraries, [])
  assert.equal(
    (await handleRequest(f.store, f.request('library/scan', 'POST', { library: 'family' }))).status,
    403,
  )
})
