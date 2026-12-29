import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootstrap } from '../src/server/domain.ts'
import { serverOverview } from '../src/server/overview.ts'
import { libraryStatus } from '../src/server/library.ts'
import { Store } from '../src/server/store.ts'
import { arrFixture } from './helpers/arr-fixture.ts'
import { sonarrFixture } from './helpers/sonarr-fixture.ts'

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
  assert.equal(bootstrap(f.store, null).acquisition, false)
  assert.equal((await serverOverview(f.store, f.ownerProfile())).sources.acquisition, false)
  assert.equal(libraryStatus(f.store).acquisition, 'not-configured')
})
