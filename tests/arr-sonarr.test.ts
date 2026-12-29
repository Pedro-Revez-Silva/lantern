import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { acquisitionContext } from '../src/server/acquisition.ts'
import { acquisitionPolicy, updateAcquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { catalogueIdentity } from '../src/server/catalogue-identities.ts'
import { arrRequestStage, assertNativeScope } from '../src/server/arr-fence.ts'
import { recordImportHold } from '../src/server/request-import-holds.ts'
import { requestDetails } from '../src/server/domain.ts'
import { HttpError } from '../src/server/store.ts'
import { SERIES, SONARR_KEY, sonarrFixture } from './helpers/sonarr-fixture.ts'

type F = Awaited<ReturnType<typeof sonarrFixture>>

const ADD = 'POST /api/v3/series'
const MONITOR = 'PUT /api/v3/episode/monitor'
const SEARCH = 'POST /api/v3/command'

async function routed(t: Parameters<typeof sonarrFixture>[0], seasons: number[] | null = [1]) {
  const f = await sonarrFixture(t)
  f.seedSeries()
  const enabled = await f.enableSeriesRoute()
  assert.equal(enabled.status, 200, enabled.text)
  f.approveSeasons('pioneers', seasons)
  f.automation()
  return f
}

function bodyOf(f: F, call: string) {
  return f.sonarr.bodies.filter((b) => b.call.startsWith(call)).map((b) => b.body)
}

test('series route review shows exact bounded semantics, confirms only the reviewed digest and is admin-only', async (t) => {
  const f = await sonarrFixture(t)
  const review = await f.call('manage/arr/routes/review', 'POST', { translation: f.translation() })
  assert.equal(review.status, 200, review.text)
  assert.match(review.body.review.digest, /^[a-f0-9]{32}$/)
  const semantics = review.body.review.semantics.join('\n')
  assert.match(semantics, /every season unmonitored, new seasons unmonitored and no search/)
  assert.match(semantics, /whole-series request, specials \(season 0\) and anime, daily/)
  assert.match(semantics, /asks Sonarr once to search for the exact requested episodes/)
  assert.match(semantics, /required through custom format “Original audio”/)
  const family = await f.call(
    'manage/arr/routes/review',
    'POST',
    { translation: f.translation() },
    'sofia',
  )
  assert.equal(family.status, 403)
  const stale = await f.call('manage/arr/routes/confirm', 'POST', {
    translation: f.translation({ searchMissing: false }),
    digest: review.body.review.digest,
    acknowledge: true,
  })
  assert.equal(stale.status, 409)
  const upgrades = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation({ qualityProfileId: 2 }),
  })
  assert.equal(upgrades.status, 409)
  assert.match(upgrades.body.error, /allows upgrades/)
  const wrongApp = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation({ targetId: 'radarr' }),
  })
  assert.equal(wrongApp.status, 409)
  assert.match(wrongApp.body.error, /only to a Sonarr target/)
  const filmToSonarr = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.movieTranslation({ targetId: 'sonarr' }),
  })
  assert.equal(filmToSonarr.status, 409)
  assert.match(filmToSonarr.body.error, /only to a Radarr target/)
  f.sonarr.formats[0].specifications[0].required = false
  f.sonarr.formats[0].specifications.push({
    name: 'English',
    implementation: 'LanguageSpecification',
    negate: false,
    required: false,
    fields: [{ name: 'value', value: 1 }],
  })
  const weak = await f.call('manage/arr/routes/review', 'POST', { translation: f.translation() })
  assert.equal(weak.status, 409)
  assert.match(weak.body.error, /cannot guarantee original-language audio/)
  f.sonarr.formats[0].specifications.pop()
  f.sonarr.formats[0].specifications[0].required = true
  const enabled = await f.enableSeriesRoute()
  assert.equal(enabled.status, 200, enabled.text)
  assert.equal(enabled.body.route.kind, 'series')
  assert.equal(enabled.body.route.stale, false)
  const status = await f.call('manage/arr')
  assert.equal(status.status, 200)
  assert.deepEqual(
    status.body.targets.map((x: { id: string; app: string }) => [x.id, x.app]),
    [
      ['radarr', 'radarr'],
      ['sonarr', 'sonarr'],
    ],
  )
  assert.equal(status.body.targets[1].verified.version, '4.0')
  assert.deepEqual(status.body.routes, [])
  assert.equal(status.body.series.routes.length, 1)
  assert.deepEqual(f.writes(), [])
  const disabled = await f.call('manage/arr/routes/series/standard/disable', 'POST', {})
  assert.deepEqual(disabled.body, { disabled: true })
})

test('a pending request writes nothing; one approved season adds once with every season unmonitored, monitors and searches only its episodes', async (t) => {
  const f = await sonarrFixture(t)
  f.seedSeries()
  assert.equal((await f.enableSeriesRoute()).status, 200)
  f.store.run(
    "INSERT INTO interests (id,profile_id,title_id) VALUES ('pending-1',?,'pioneers')",
    f.owner,
  )
  f.store.run(
    "INSERT INTO request_decisions (interest_id,state,seasons) VALUES ('pending-1','pending','[1]')",
  )
  f.automation()
  await f.drive(4)
  assert.deepEqual(f.writes(), [])
  assert.equal(f.tmdb.calls.length, 0)
  f.store.run("UPDATE request_decisions SET state='approved' WHERE interest_id='pending-1'")
  await f.drive(8)
  assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
  const [add] = bodyOf(f, ADD)
  assert.deepEqual(add.seasons, [
    { seasonNumber: 0, monitored: false },
    { seasonNumber: 1, monitored: false },
    { seasonNumber: 2, monitored: false },
  ])
  assert.equal(add.monitorNewItems, 'none')
  assert.equal(add.seriesType, 'standard')
  assert.deepEqual(add.addOptions, {
    monitor: 'skip',
    searchForMissingEpisodes: false,
    searchForCutoffUnmetEpisodes: false,
  })
  assert.equal('languageProfileId' in add, false)
  assert.equal(add.rootFolderPath, f.sonarrRoot)
  const series = f.sonarr.series[0]
  const s1 = [1, 2, 3].map((n) => f.byCoordinate(1, n, series.id).id).sort((a, b) => a - b)
  assert.deepEqual(bodyOf(f, MONITOR), [{ episodeIds: s1, monitored: true }])
  assert.deepEqual(bodyOf(f, SEARCH), [{ name: 'EpisodeSearch', episodeIds: s1 }])
  assert.deepEqual(f.monitoredCoordinates(), ['1x1', '1x2', '1x3'])
  assert.deepEqual(f.searchedCoordinates(), [
    { command: 'EpisodeSearch', episodes: ['1x1', '1x2', '1x3'] },
  ])
  assert.deepEqual(
    series.seasons.map((s: { monitored: boolean }) => s.monitored),
    [false, false, false],
  )
  const row = f.seriesSubmission()!
  assert.equal(row.state, 'tracking')
  assert.equal(row.scope, '[1]')
  assert.equal(f.tmdb.calls.length, 3)
  await f.drive(6)
  f.store.run("UPDATE background_jobs SET signature='changed' WHERE kind='acquire'")
  await f.drive(4)
  assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
  f.sonarr.catalogue.seasons.push(3)
  f.sonarr.catalogue.episodes.push({
    seasonNumber: 3,
    episodeNumber: 1,
    tvdbId: 70031,
    airDateUtc: new Date(Date.now() - 86400000).toISOString(),
  })
  f.refresh(series.id)
  assert.deepEqual(f.monitoredCoordinates(), ['1x1', '1x2', '1x3'])
  assert.equal(
    series.seasons.find((s: { seasonNumber: number }) => s.seasonNumber === 3).monitored,
    false,
  )
  assert.deepEqual(f.searchedCoordinates().length, 1)
  const request = requestDetails(f.store, f.ownerProfile(), 'pioneers')
  assert.notEqual(request.status, 'ready')
})

test('the fixture reproduces Sonarr 4: monitor=all or a missing season would broaden, monitor=skip with complete flags does not', async (t) => {
  const f = await sonarrFixture(t)
  const base = (overrides: Record<string, unknown>) => ({
    tvdbId: SERIES.tvdb,
    title: 'Pioneers',
    qualityProfileId: 3,
    rootFolderPath: f.sonarrRoot,
    seasonFolder: true,
    seriesType: 'standard',
    monitored: true,
    monitorNewItems: 'none',
    tags: [],
    ...overrides,
  })
  const target = JSON.parse(f.store.options.arr!.targets!).find(
    (x: { id: string }) => x.id === 'sonarr',
  )
  const post = (body: unknown) =>
    fetch(new URL('api/v3/series', target.url), {
      method: 'POST',
      headers: { 'X-Api-Key': SONARR_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const settle = async () => {
    for (let i = 0; i < 3; i++)
      await fetch(new URL('api/v3/system/status', target.url), {
        headers: { 'X-Api-Key': SONARR_KEY },
      })
  }
  const reset = () => {
    f.sonarr.series.length = 0
    f.sonarr.episodes.length = 0
    f.sonarr.searched.length = 0
  }
  assert.equal(
    (
      await post(
        base({
          seasons: [
            { seasonNumber: 0, monitored: false },
            { seasonNumber: 1, monitored: false },
            { seasonNumber: 2, monitored: false },
          ],
          addOptions: {
            monitor: 'all',
            searchForMissingEpisodes: true,
            searchForCutoffUnmetEpisodes: false,
          },
        }),
      )
    ).status,
    201,
  )
  await settle()
  assert.deepEqual(f.monitoredCoordinates(), ['1x1', '1x2', '1x3', '2x1', '2x2'])
  assert.deepEqual(f.searchedCoordinates(), [
    { command: 'MissingEpisodeSearch', episodes: ['1x1', '1x2', '1x3', '2x1'] },
  ])
  reset()
  await post(
    base({
      monitorNewItems: 'all',
      seasons: [{ seasonNumber: 1, monitored: false }],
      addOptions: {
        monitor: 'skip',
        searchForMissingEpisodes: false,
        searchForCutoffUnmetEpisodes: false,
      },
    }),
  )
  await settle()
  assert.deepEqual(f.monitoredCoordinates(), ['2x1', '2x2'])
  reset()
  await post(
    base({
      seasons: [{ seasonNumber: 1, monitored: false }],
      addOptions: {
        monitor: 'skip',
        searchForMissingEpisodes: false,
        searchForCutoffUnmetEpisodes: false,
      },
    }),
  )
  await settle()
  assert.deepEqual(f.monitoredCoordinates(), [])
  reset()
  await post(
    base({
      seasons: [
        { seasonNumber: 0, monitored: false },
        { seasonNumber: 1, monitored: false },
        { seasonNumber: 2, monitored: false },
      ],
      addOptions: {
        monitor: 'skip',
        searchForMissingEpisodes: false,
        searchForCutoffUnmetEpisodes: false,
      },
    }),
  )
  await settle()
  assert.deepEqual(f.monitoredCoordinates(), [])
  assert.deepEqual(f.searchedCoordinates(), [])
  assert.equal(f.sonarr.series[0].addOptions, null)
})

test('whole-series, specials, attached, 4K and unidentified requests are refused before any Sonarr or provider write', async (t) => {
  const cases: [string, (f: F) => void, RegExp][] = [
    ['whole series', (f) => f.approveSeasons('pioneers', null), /whole series/],
    ['specials', (f) => f.approveSeasons('pioneers', [0, 1]), /specials \(season 0\)/],
    [
      'no tvdb',
      (f) => {
        f.store.run(`UPDATE titles SET external_ids='{"tmdb":${SERIES.tmdb}}' WHERE id='pioneers'`)
        f.approveSeasons('pioneers', [1])
      },
      /no TVDB identity/,
    ],
    [
      'conflicting tvdb',
      (f) => {
        f.store.run(
          `UPDATE titles SET external_ids='{"tmdb":${SERIES.tmdb},"tvdb":${SERIES.tvdb},"tvdb_conflict":9}' WHERE id='pioneers'`,
        )
        f.approveSeasons('pioneers', [1])
      },
      /two different TVDB identities/,
    ],
    [
      '4K',
      (f) => {
        const interest = f.approveSeasons('pioneers', [1])
        recordImportHold(f.store, {
          interestId: interest,
          instanceId: 'seerr',
          migrationId: 'm',
          quality: '4k',
          sourceStatuses: ['approved'],
          now: Date.now(),
        })
        f.store.run('UPDATE request_import_holds SET allowed_at=?', Date.now())
      },
      /4K/,
    ],
    ['unknown season', (f) => f.approveSeasons('pioneers', [5]), /no season 5/],
    [
      'tmdb episode without tvdb',
      (f) => {
        f.tmdb.episodes.set('1x2', null)
        f.approveSeasons('pioneers', [1])
      },
      /no valid TVDB identity for S01E02/,
    ],
    ...(
      [
        ['a boolean', true],
        ['an array', [70012]],
        ['a hex string', '0x10'],
      ] as const
    ).map(
      ([kind, value]) =>
        [
          `tmdb episode tvdb is ${kind}`,
          (f: F) => {
            f.tmdb.episodes.set('1x2', value)
            f.approveSeasons('pioneers', [1])
          },
          /no valid TVDB identity for S01E02/,
        ] as [string, (f: F) => void, RegExp],
    ),
    [
      'anime lookup',
      (f) => {
        f.sonarr.catalogue.seriesType = 'anime'
        f.approveSeasons('pioneers', [1])
      },
      /lists this series as anime/,
    ],
    [
      'lookup tmdb disagrees',
      (f) => {
        f.sonarr.catalogue.tmdbId = 1234
        f.approveSeasons('pioneers', [1])
      },
      /different TMDB identity/,
    ],
  ]
  for (const [name, arrange, message] of cases) {
    await t.test(name, async (st) => {
      const f = await sonarrFixture(st)
      f.seedSeries()
      assert.equal((await f.enableSeriesRoute()).status, 200)
      arrange(f)
      f.automation()
      await f.drive(5)
      assert.deepEqual(f.writes(), [], name)
      const job = f.job('pioneers')!
      assert.equal(job.state, 'review', `${name}: ${job.message}`)
      assert.match(job.message, message)
    })
  }
})

test('an episode order mismatch, an extra Sonarr episode or a combined file refuses precisely with no monitoring or search', async (t) => {
  await t.test('order differs after the add', async (st) => {
    const f = await sonarrFixture(st)
    const episodes = f.sonarr.catalogue.episodes
    episodes.find((e) => e.seasonNumber === 1 && e.episodeNumber === 2)!.tvdbId = 70013
    episodes.find((e) => e.seasonNumber === 1 && e.episodeNumber === 3)!.tvdbId = 70012
    f.seedSeries()
    assert.equal((await f.enableSeriesRoute()).status, 200)
    f.approveSeasons('pioneers', [1])
    f.automation()
    await f.drive(8)
    assert.deepEqual(f.writes(), [ADD])
    assert.deepEqual(f.monitoredCoordinates(), [])
    assert.deepEqual(f.searchedCoordinates(), [])
    const row = f.seriesSubmission()!
    assert.equal(row.state, 'conflict')
    assert.match(row.message, /Lantern’s S01E02 is Sonarr’s S01E03 by TVDB identity/)
  })
  await t.test('Sonarr lists an extra episode in the requested season', async (st) => {
    const f = await sonarrFixture(st)
    f.sonarr.catalogue.episodes.push({
      seasonNumber: 1,
      episodeNumber: 4,
      tvdbId: 70014,
      airDateUtc: new Date(Date.now() - 86400000).toISOString(),
    })
    f.existingSeries()
    f.seedSeries()
    assert.equal((await f.enableSeriesRoute()).status, 200)
    f.approveSeasons('pioneers', [1])
    f.automation()
    await f.drive(6)
    assert.deepEqual(f.writes(), [])
    assert.match(f.seriesSubmission()!.message, /Sonarr lists S01E04 in a requested season/)
  })
  await t.test('a combined file', async (st) => {
    const f = await sonarrFixture(st)
    const series = f.existingSeries({}, [1])
    f.importFile(
      series.id,
      [
        [1, 1],
        [1, 2],
      ],
      { path: join(f.sonarrRoot, 'Pioneers/Season 01/Pioneers - S01E01-E02.mkv'), size: 10 },
    )
    f.seedSeries()
    assert.equal((await f.enableSeriesRoute()).status, 200)
    f.approveSeasons('pioneers', [1])
    f.automation()
    await f.drive(6)
    assert.deepEqual(f.writes(), [])
    assert.match(f.seriesSubmission()!.message, /also holds other episodes. Combined files/)
    assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='pioneers'")!.n, 0)
  })
})

test('an existing series is adopted without add: queued and present episodes are not searched and unrelated seasons keep their monitoring', async (t) => {
  const f = await sonarrFixture(t)
  const series = f.existingSeries({}, [2])
  f.byCoordinate(1, 2, series.id).monitored = true
  f.sonarr.queue.push({
    seriesId: series.id,
    episodeId: f.byCoordinate(1, 2, series.id).id,
    size: 100,
    sizeleft: 40,
    trackedDownloadState: 'downloading',
  })
  f.seedSeries()
  assert.equal((await f.enableSeriesRoute()).status, 200)
  f.approveSeasons('pioneers', [1])
  f.automation()
  const before = f.monitoredCoordinates()
  assert.deepEqual(before, ['1x2', '2x1', '2x2'])
  await f.drive(8)
  assert.deepEqual(f.writes(), [MONITOR, SEARCH])
  const ids = (n: number) => f.byCoordinate(1, n, series.id).id
  assert.deepEqual(bodyOf(f, MONITOR), [{ episodeIds: [ids(1), ids(3)], monitored: true }])
  assert.deepEqual(bodyOf(f, SEARCH), [{ name: 'EpisodeSearch', episodeIds: [ids(1), ids(3)] }])
  assert.deepEqual(f.monitoredCoordinates(), ['1x1', '1x2', '1x3', '2x1', '2x2'])
  assert.equal(f.byCoordinate(0, 1, series.id).monitored, false)
  assert.equal(f.sonarr.series.length, 1)
  assert.equal(series.qualityProfileId, 3)
})

test('an existing series with another profile, folder or type is reported and never changed', async (t) => {
  for (const [name, overrides, message] of [
    ['profile', { qualityProfileId: 1 }, /different quality profile/],
    ['folder', { path: '/elsewhere/Pioneers' }, /different root folder/],
    ['daily', { seriesType: 'daily' }, /daily series/],
    ['unmonitored', { monitored: false }, /not monitoring it/],
    ['tmdb', { tmdbId: 9999 }, /different TMDB identity/],
  ] as const) {
    await t.test(name, async (st) => {
      const f = await sonarrFixture(st)
      f.existingSeries(overrides)
      f.seedSeries()
      assert.equal((await f.enableSeriesRoute()).status, 200)
      f.approveSeasons('pioneers', [1])
      f.automation()
      await f.drive(5)
      assert.deepEqual(f.writes(), [])
      assert.equal(f.seriesSubmission()!.state, 'mismatch')
      assert.match(f.seriesSubmission()!.message, message)
    })
  }
})

test('a lost reply after each committed Sonarr change is read back without sending it again', async (t) => {
  for (const phase of ['addMode', 'monitorMode', 'searchMode'] as const) {
    await t.test(phase, async (st) => {
      const f = await routed(st)
      f.sonarr[phase] = 'drop-after-commit'
      await f.drive(10)
      assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
      assert.equal(f.seriesSubmission()!.state, 'tracking')
      assert.deepEqual(f.monitoredCoordinates(), ['1x1', '1x2', '1x3'])
      const events = f.store
        .all('SELECT kind FROM arr_series_events WHERE submission_id=?', f.seriesSubmission()!.id)
        .map((e) => e.kind)
      assert.ok(events.includes('unknown'), `${phase}: ${events.join(',')}`)
    })
  }
})

test('a search whose outcome cannot be read back stays unknown across restart and is never repeated until released', async (t) => {
  const f = await routed(t)
  f.sonarr.searchMode = 'drop-after-commit'
  let searched = false
  f.sonarr.onRequest = (call) => {
    if (call === SEARCH) searched = true
    else if (searched && call.startsWith('GET /api/v3/series?')) {
      f.sonarr.onRequest = null
      f.sonarr.commands.length = 0
      for (const e of f.sonarr.episodes) e.lastSearchTime = null
    }
  }
  await f.drive(8)
  let row = f.seriesSubmission()!
  assert.equal(row.state, 'unknown')
  assert.equal(row.phase, 'search')
  assert.match(row.message, /will not ask again/)
  f.store.run('UPDATE arr_series_submissions SET sent_at=0 WHERE id=?', row.id)
  f.store.close()
  f.reopen()
  await f.drive(6)
  assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
  row = f.seriesSubmission()!
  assert.equal(row.state, 'unknown')
  assert.equal(f.job('pioneers')!.state, 'review')
  const released = await f.call(`manage/arr/series-submissions/${row.id}/release`, 'POST', {
    acknowledge: true,
    updatedAt: row.updated_at,
  })
  assert.equal(released.status, 200, released.text)
  assert.equal(released.body.released, true)
  assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
})

test('a definite rejection sends nothing more and retries only through an explicit job retry', async (t) => {
  const f = await routed(t)
  f.sonarr.monitorMode = 'reject'
  await f.drive(8)
  assert.deepEqual(f.writes(), [ADD, MONITOR])
  assert.equal(f.seriesSubmission()!.state, 'failed')
  assert.equal(f.job('pioneers')!.state, 'review')
  await f.drive(4)
  assert.deepEqual(f.writes(), [ADD, MONITOR])
})

test('a backup taken while monitoring was being sent is restored fenced: no monitor or search replay, continuing only from what Sonarr shows', async (t) => {
  const f = await routed(t)
  const backup = join(f.root, 'backup')
  f.sonarr.onRequest = async (call) => {
    if (call !== MONITOR) return
    f.sonarr.onRequest = null
    assert.equal(f.seriesSubmission()!.state, 'sending')
    await createBackup({ database: f.dbPath, destination: backup })
  }
  await f.drive(8)
  assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
  const restored = join(f.root, 'restored')
  await restoreBackup({ source: backup, destination: restored })
  f.store.close()
  f.reopen(join(restored, 'lantern.sqlite'))
  const after = f.seriesSubmission()!
  assert.equal(after.state, 'unknown')
  assert.equal(after.phase, 'monitor')
  assert.equal(after.fenced, 1)
  assert.match(after.message, /Restored from a backup/)
  f.automation()
  await f.drive(8)
  assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
  assert.equal(f.seriesSubmission()!.state, 'tracking')
  assert.equal(f.sonarr.searched.length, 1)
})

test('a backup restored after the add but before monitoring stays fenced: Lantern sends nothing and waits for Sonarr to show the episodes monitored', async (t) => {
  const f = await routed(t)
  f.sonarr.monitorMode = 'reject'
  await f.drive(4)
  assert.deepEqual(f.writes(), [ADD, MONITOR])
  assert.equal(f.seriesSubmission()!.state, 'failed')
  const backup = join(f.root, 'backup')
  await createBackup({ database: f.dbPath, destination: backup })
  const restored = join(f.root, 'restored')
  await restoreBackup({ source: backup, destination: restored })
  f.store.close()
  f.reopen(join(restored, 'lantern.sqlite'))
  f.sonarr.monitorMode = 'ok'
  f.automation()
  await f.drive(6)
  assert.deepEqual(f.writes(), [ADD, MONITOR])
  assert.equal(f.seriesSubmission()!.state, 'unknown')
  assert.match(f.job('pioneers')!.message, /sends Sonarr nothing more/)
  for (const n of [1, 2, 3]) f.byCoordinate(1, n).monitored = true
  f.store.run("UPDATE background_jobs SET signature='operator' WHERE kind='acquire'")
  await f.drive(6)
  assert.deepEqual(f.writes(), [ADD, MONITOR])
  assert.equal(f.seriesSubmission()!.state, 'tracking')
})

test('turning the route off or changing the reviewed episodes before a change is sent fails closed with no write', async (t) => {
  await t.test('route disabled after the add', async (st) => {
    const f = await routed(st)
    f.sonarr.onRequest = (call) => {
      if (call.startsWith('GET /api/v3/episode?')) {
        f.sonarr.onRequest = null
        f.store.run("DELETE FROM arr_series_routes WHERE kind='series'")
      }
    }
    await f.drive(8)
    assert.deepEqual(f.writes(), [ADD])
    assert.match(f.seriesSubmission()!.message, /turned off or changed/)
    assert.throws(
      () => assertNativeScope(f.store, 'pioneers'),
      (e: unknown) => e instanceof HttpError && /Sonarr manages/.test(e.message),
    )
  })
  await t.test('native episodes change before monitoring', async (st) => {
    const f = await routed(st)
    f.sonarr.onRequest = (call) => {
      if (call.startsWith('GET /api/v3/episode?')) {
        f.sonarr.onRequest = null
        f.store.run(
          "UPDATE title_seasons SET episode_count=4 WHERE title_id='pioneers' AND number=1",
        )
        f.store.run(
          "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('pioneers-s1e4','pioneers',1,4,'Episode 4')",
        )
      }
    }
    await f.drive(8)
    assert.deepEqual(f.writes(), [ADD])
    assert.match(
      f.seriesSubmission()!.message,
      /episodes or this series’ acquisition policy changed/,
    )
  })
  await t.test('a new season request after routing', async (st) => {
    const f = await routed(st)
    await f.drive(8)
    const sent = f.writes()
    f.approveSeasons('pioneers', [2], f.sofia)
    await f.drive(4)
    assert.deepEqual(f.writes(), sent)
    assert.match(f.job('pioneers')!.message, /requested seasons changed/)
  })
})

test('Sonarr settings that change after routing stop Lantern before the next monitor or search', async (t) => {
  for (const [name, trigger, sent] of [
    ['between the add and monitoring', 'GET /api/v3/episode?', [ADD]],
    ['between monitoring and the search', MONITOR, [ADD, MONITOR]],
  ] as const) {
    await t.test(name, async (st) => {
      const f = await routed(st)
      f.sonarr.onRequest = (call) => {
        if (call.startsWith(trigger)) {
          f.sonarr.onRequest = null
          f.sonarr.profiles.find((p) => p.id === 3)!.upgradeAllowed = true
        }
      }
      await f.drive(8)
      assert.deepEqual(f.writes(), sent)
      assert.equal(f.seriesSubmission()!.state, 'failed')
      assert.match(f.seriesSubmission()!.message, /changed after this series was routed/)
      await f.drive(4)
      assert.deepEqual(f.writes(), sent)
    })
  }
})

test('an existing Sonarr series with another TMDB identity is never adopted after an add race or a lost add reply', async (t) => {
  await t.test('series appears between the plan and the add', async (st) => {
    const f = await routed(st)
    let reads = 0
    f.sonarr.onRequest = (call) => {
      if (call.startsWith('GET /api/v3/series?tvdbId=') && ++reads === 2) {
        f.sonarr.onRequest = null
        f.existingSeries({ tmdbId: 9999 })
      }
    }
    await f.drive(8)
    assert.deepEqual(f.writes(), [])
    assert.equal(f.seriesSubmission()!.state, 'mismatch')
    assert.match(f.seriesSubmission()!.message, /different TMDB identity/)
  })
  await t.test('lost add reply read back as a series with another TMDB identity', async (st) => {
    const f = await routed(st)
    f.sonarr.addMode = 'drop-after-commit'
    f.sonarr.onRequest = (call) => {
      if (call.startsWith(ADD)) {
        f.sonarr.onRequest = null
        f.sonarr.catalogue.tmdbId = 9999
      }
    }
    await f.drive(10)
    assert.deepEqual(f.writes(), [ADD])
    assert.equal(f.seriesSubmission()!.state, 'mismatch')
    assert.match(f.seriesSubmission()!.message, /different TMDB identity/)
  })
})

async function provedSeason(f: F) {
  const row = f.seriesSubmission()!
  const policy = acquisitionPolicy(
    f.store,
    f.store.one("SELECT * FROM titles WHERE id='pioneers'")!,
  ).signature
  for (const n of [1, 2, 3]) {
    const path = join(f.shows, `Pioneers - S01E0${n}.mkv`)
    await writeFile(path, `proved placeholder ${n}\n`)
    f.store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id) VALUES (?,'pioneers',?,?,'video/x-matroska',1,'720p',1,'library','shows')",
      `file-proved-${n}`,
      `pioneers-s1e${n}`,
      path,
    )
    f.store.run(
      'UPDATE arr_series_episodes SET file_id=?,proof=?,proof_policy=? WHERE submission_id=? AND episode_id=?',
      `file-proved-${n}`,
      JSON.stringify(catalogueIdentity(path)),
      policy,
      row.id,
      `pioneers-s1e${n}`,
    )
  }
}

test('a proof made under an earlier acquisition policy no longer fulfils the request and is never reused', async (t) => {
  const f = await routed(t)
  await f.drive(8)
  assert.equal(f.seriesSubmission()!.state, 'tracking')
  await provedSeason(f)
  await f.drive(2)
  assert.equal(f.seriesSubmission()!.state, 'available')
  assert.equal(arrRequestStage(f.store, 'pioneers')!.unfulfilled, false)
  const sent = f.writes()
  updateAcquisitionPolicy(f.store, f.store.one("SELECT * FROM titles WHERE id='pioneers'")!, {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 1080,
    maxHeight: null,
    note: '',
  })
  const stage = arrRequestStage(f.store, 'pioneers')!
  assert.equal(stage.unfulfilled, true)
  assert.match(stage.message, /acquisition policy changed since Lantern checked it/)
  assert.equal(
    acquisitionContext(
      f.store,
      f.ownerProfile(),
      'pioneers',
    ).arr!.series!.submission!.episodes.some((e) => e.available),
    false,
  )
  await f.drive(3)
  assert.notEqual(f.seriesSubmission()!.state, 'available')
  assert.notEqual(f.job('pioneers')!.state, 'completed')
  assert.equal(arrRequestStage(f.store, 'pioneers')!.unfulfilled, true)
  assert.deepEqual(f.writes(), sent)
})

test('native episodes added to a requested season after routing refuse completion and never count as fulfilled', async (t) => {
  for (const when of ['while tracking', 'after the season was available'] as const) {
    await t.test(when, async (st) => {
      const f = await routed(st)
      await f.drive(8)
      assert.equal(f.seriesSubmission()!.state, 'tracking')
      await provedSeason(f)
      if (when === 'after the season was available') {
        await f.drive(2)
        assert.equal(f.seriesSubmission()!.state, 'available')
      }
      const sent = f.writes()
      f.store.run("UPDATE title_seasons SET episode_count=4 WHERE title_id='pioneers' AND number=1")
      f.store.run(
        "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('pioneers-s1e4','pioneers',1,4,'Episode 4')",
      )
      f.store.run(
        "INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id) VALUES ('file-scanned-4','pioneers','pioneers-s1e4',?,'video/x-matroska',1,'720p',1,'library','shows')",
        join(f.shows, 'Pioneers - S01E04.mkv'),
      )
      assert.equal(arrRequestStage(f.store, 'pioneers')!.unfulfilled, true)
      await f.drive(3)
      assert.equal(f.seriesSubmission()!.state, 'conflict')
      assert.match(f.seriesSubmission()!.message, /episodes for the requested seasons changed/)
      assert.notEqual(f.job('pioneers')!.state, 'completed')
      assert.equal(arrRequestStage(f.store, 'pioneers')!.unfulfilled, true)
      assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'pioneers').status, 'ready')
      assert.deepEqual(f.writes(), sent)
    })
  }
})

test('unrated family and animation series wait for classification while unrated drama routes to Sonarr', async (t) => {
  for (const c of [
    { name: 'family animation', genres: ['Family', 'Animation'], blocked: true },
    { name: 'drama', genres: ['Drama'], blocked: false },
  ]) {
    await t.test(c.name, async (st) => {
      const f = await sonarrFixture(st)
      f.seedSeries()
      f.store.run(
        "UPDATE titles SET age_rating=NULL, genres=? WHERE id='pioneers'",
        JSON.stringify(c.genres),
      )
      const title = f.store.one("SELECT * FROM titles WHERE id='pioneers'")!
      const policy = acquisitionPolicy(f.store, title)
      assert.equal(policy.audio, c.blocked ? 'blocked' : 'original')
      if (c.blocked)
        assert.deepEqual(policy.reasons, [
          'Classify this title before acquisition; an unknown rating is not an older-audience classification.',
        ])
      assert.equal((await f.enableSeriesRoute()).status, 200)
      f.approveSeasons('pioneers', [1])
      f.automation()
      await f.drive(8)
      if (c.blocked) {
        assert.deepEqual(f.writes(), [])
        assert.equal(f.seriesSubmission(), undefined)
        assert.equal(f.job('pioneers')!.state, 'review')
        assert.match(f.job('pioneers')!.message, /Classify this title before acquisition/)
      } else {
        assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
        assert.ok(f.seriesSubmission())
      }
    })
  }
})

test('series routing fences native acquisition for series only and keeps film routing outputs unchanged', async (t) => {
  const f = await sonarrFixture(t)
  f.seedSeries()
  assert.doesNotThrow(() => assertNativeScope(f.store, 'pioneers'))
  assert.equal((await f.enableSeriesRoute()).status, 200)
  assert.throws(() => assertNativeScope(f.store, 'pioneers'), /Sonarr manages acquisition/)
  assert.doesNotThrow(() => assertNativeScope(f.store, 'sintel'))
  const context = acquisitionContext(f.store, f.ownerProfile(), 'sintel')
  assert.equal('arr' in context, false)
  const series = acquisitionContext(f.store, f.ownerProfile(), 'pioneers')
  assert.deepEqual(series.arr, {
    route: null,
    submission: null,
    series: { route: { kind: 'series', tier: 'standard', targetId: 'sonarr' }, submission: null },
  })
  f.store.run(
    "INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,scope,state,selected_by) VALUES ('native-1','pioneers','abc','Pioneers',1,'x','{}','[1]','downloading',?)",
    f.owner,
  )
  await f.call('manage/arr/routes/series/standard/disable', 'POST', {})
  const blocked = await f.enableSeriesRoute()
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /series download is still tracked/)
})

test('the Sonarr key never reaches the database, responses, events or job messages', async (t) => {
  const f = await routed(t)
  f.sonarr.searchMode = 'drop-after-commit'
  await f.drive(8)
  const status = await f.call('manage/arr')
  assert.equal(status.text.includes(SONARR_KEY), false)
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const bytes = await readFile(f.dbPath)
  assert.equal(bytes.includes(Buffer.from(SONARR_KEY)), false)
  for (const row of f.store.all('SELECT message,details FROM arr_series_events'))
    assert.equal(JSON.stringify(row).includes(SONARR_KEY), false)
  assert.equal(JSON.stringify(f.job('pioneers')).includes(SONARR_KEY), false)
})
