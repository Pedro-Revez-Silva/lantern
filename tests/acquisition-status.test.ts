import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootstrap } from '../src/server/domain.ts'
import { serverOverview } from '../src/server/overview.ts'
import { libraryStatus } from '../src/server/library.ts'
import { Store } from '../src/server/store.ts'
import { arrConfiguration } from '../src/server/arr-config.ts'
import type { Profile } from '../src/lib/types.ts'
import { arrFixture } from './helpers/arr-fixture.ts'
import { sonarrFixture } from './helpers/sonarr-fixture.ts'

const changedUrl = 'http://127.0.0.1:7979/'

function configureTargets(store: Store, targets: unknown[]) {
  store.options.arr = { targets: JSON.stringify(targets) }
}

function targetRevision(store: Store, id: string) {
  return arrConfiguration(store).targets.find((target) => target.id === id)!.revision
}

async function assertAcquisition(f: { store: Store; ownerProfile: () => Profile }, want: boolean) {
  assert.equal(bootstrap(f.store, null).acquisition, want)
  assert.equal((await serverOverview(f.store, f.ownerProfile())).sources.acquisition, want)
  assert.equal(libraryStatus(f.store).acquisition, want ? 'configured' : 'not-configured')
}

test('bootstrap and overview report configured Radarr and Sonarr routes without Prowlarr or a downloader', async (t) => {
  const radarr = await arrFixture(t)
  assert.equal(bootstrap(radarr.store, null).acquisition, false)
  assert.equal(
    (await serverOverview(radarr.store, radarr.ownerProfile())).sources.acquisition,
    false,
  )
  assert.equal(libraryStatus(radarr.store).acquisition, 'not-configured')
  assert.equal((await radarr.enableRoute()).status, 200)
  assert.equal(bootstrap(radarr.store, null).acquisition, true)
  assert.equal(
    (await serverOverview(radarr.store, radarr.ownerProfile())).sources.acquisition,
    true,
  )
  assert.equal(libraryStatus(radarr.store).acquisition, 'configured')
  const disabled = await radarr.call('manage/arr/routes/movie/standard/disable', 'POST', {})
  assert.equal(disabled.status, 200, disabled.text)
  assert.equal(bootstrap(radarr.store, null).acquisition, false)
  assert.equal(
    (await serverOverview(radarr.store, radarr.ownerProfile())).sources.acquisition,
    false,
  )

  const sonarr = await sonarrFixture(t)
  assert.equal(bootstrap(sonarr.store, null).acquisition, false)
  assert.equal((await sonarr.enableSeriesRoute()).status, 200)
  assert.equal(bootstrap(sonarr.store, null).acquisition, true)
  assert.equal(
    (await serverOverview(sonarr.store, sonarr.ownerProfile())).sources.acquisition,
    true,
  )
})

test('no acquisition service or configured target reports acquisition as disconnected', () => {
  const store = new Store(':memory:')
  try {
    assert.equal(bootstrap(store, null).acquisition, false)
    assert.equal(libraryStatus(store).acquisition, 'not-configured')
  } finally {
    store.close()
  }
})

test('an enabled route whose target is not configured does not report acquisition as connected', async (t) => {
  const f = await arrFixture(t)
  assert.equal((await f.enableRoute()).status, 200)
  f.store.run("UPDATE arr_routes SET target_id='missing' WHERE kind='movie'")
  await assertAcquisition(f, false)
})

test('stale, invalid, drifted and duplicate Radarr targets do not report acquisition as connected', async (t) => {
  const f = await arrFixture(t)
  const targets = JSON.parse(f.store.options.arr!.targets!) as Record<string, unknown>[]
  const radarr = targets[0]
  assert.equal((await f.enableRoute()).status, 200)
  const revision = targetRevision(f.store, 'radarr')
  await assertAcquisition(f, true)
  f.store.run("UPDATE arr_routes SET config_revision='stale' WHERE kind='movie'")
  await assertAcquisition(f, false)
  f.store.run("UPDATE arr_routes SET config_revision=? WHERE kind='movie'", revision)
  configureTargets(f.store, [{ ...radarr, url: changedUrl }])
  await assertAcquisition(f, false)
  configureTargets(f.store, [{ ...radarr, app: 'sonarr' }])
  f.store.run(
    "UPDATE arr_routes SET config_revision=? WHERE kind='movie'",
    targetRevision(f.store, 'radarr'),
  )
  await assertAcquisition(f, false)
  configureTargets(f.store, [radarr, { ...radarr, url: changedUrl }])
  f.store.run("UPDATE arr_routes SET config_revision=? WHERE kind='movie'", revision)
  await assertAcquisition(f, false)
  configureTargets(f.store, targets)
  await assertAcquisition(f, true)
})

test('stale, invalid, drifted and duplicate Sonarr targets do not report acquisition as connected', async (t) => {
  const f = await sonarrFixture(t)
  const targets = JSON.parse(f.store.options.arr!.targets!) as Record<string, unknown>[]
  const radarr = targets.find((target) => target.id === 'radarr')!
  const sonarr = targets.find((target) => target.id === 'sonarr')!
  assert.equal((await f.enableSeriesRoute()).status, 200)
  const revision = targetRevision(f.store, 'sonarr')
  await assertAcquisition(f, true)
  f.store.run("UPDATE arr_series_routes SET config_revision='stale' WHERE kind='series'")
  await assertAcquisition(f, false)
  f.store.run("UPDATE arr_series_routes SET config_revision=? WHERE kind='series'", revision)
  configureTargets(f.store, [radarr, { ...sonarr, url: changedUrl }])
  await assertAcquisition(f, false)
  configureTargets(f.store, [radarr, { ...sonarr, app: 'radarr' }])
  f.store.run(
    "UPDATE arr_series_routes SET config_revision=? WHERE kind='series'",
    targetRevision(f.store, 'sonarr'),
  )
  await assertAcquisition(f, false)
  configureTargets(f.store, [radarr, sonarr, { ...sonarr }])
  f.store.run("UPDATE arr_series_routes SET config_revision=? WHERE kind='series'", revision)
  await assertAcquisition(f, false)
  configureTargets(f.store, targets)
  await assertAcquisition(f, true)
})

test('a stale route does not hide a valid route for the other app', async (t) => {
  const f = await sonarrFixture(t)
  assert.equal((await f.enableRoute()).status, 200)
  assert.equal((await f.enableSeriesRoute()).status, 200)
  const radarrRevision = targetRevision(f.store, 'radarr')
  await assertAcquisition(f, true)
  f.store.run("UPDATE arr_routes SET config_revision='stale' WHERE kind='movie'")
  await assertAcquisition(f, true)
  f.store.run("UPDATE arr_series_routes SET config_revision='stale' WHERE kind='series'")
  await assertAcquisition(f, false)
  f.store.run("UPDATE arr_routes SET config_revision=? WHERE kind='movie'", radarrRevision)
  await assertAcquisition(f, true)
})
