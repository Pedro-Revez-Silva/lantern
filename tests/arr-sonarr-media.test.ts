import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { requestDetails } from '../src/server/domain.ts'
import { digest } from '../src/server/store.ts'
import { scanLibrary } from '../src/server/library.ts'
import { gatedProbe } from './helpers/arr-fixture.ts'
import { sonarrFixture } from './helpers/sonarr-fixture.ts'

type F = Awaited<ReturnType<typeof sonarrFixture>>

const TITLES: Record<number, string> = { 1: 'Episode 1', 2: 'Echoes', 3: 'Endgame' }

const ADD = 'POST /api/v3/series'
const MONITOR = 'PUT /api/v3/episode/monitor'
const SEARCH = 'POST /api/v3/command'

const SOURCE_RULE = {
  kind: 'library',
  indexerId: 0,
  group: '',
  name: 'Sonarr library naming',
  evidence: 'Sonarr names this series’ files with Lantern’s own season and episode numbers.',
}

async function sourceRule(f: F, mode: 'native' | 'review') {
  const saved = await f.call('series/pioneers/matching/sources', 'POST', { ...SOURCE_RULE, mode })
  assert.equal(saved.status, 200, saved.text)
}

async function tracking(f: F, seasons = [1], configured = true) {
  f.seedSeries()
  if (configured) await sourceRule(f, 'native')
  const enabled = await f.enableSeriesRoute()
  assert.equal(enabled.status, 200, enabled.text)
  f.approveSeasons('pioneers', seasons)
  f.automation()
  await f.drive(8)
  assert.equal(f.seriesSubmission()!.state, 'tracking')
  return f.sonarr.series[0]
}

async function importSeason(
  f: F,
  seriesId: number,
  numbers = [1, 2, 3],
  language = (_: number) => 'eng',
  remote = (path: string) => path,
) {
  const files = []
  for (const n of numbers) {
    const relative = `Pioneers/Season 01/Pioneers - S01E0${n} - ${TITLES[n]} Bluray-720p.mkv`
    const real = await f.video(relative, language(n))
    files.push({ n, real, record: f.importFile(seriesId, [[1, n]], real, remote(real.path)) })
  }
  return files
}

const episodeFiles = (f: F) =>
  f.store
    .all(
      "SELECT f.id,f.path,f.episode_id,f.present,f.source,f.library_id FROM files f WHERE f.title_id='pioneers' ORDER BY f.episode_id",
    )
    .map((r) => ({ ...r }))

test('Sonarr files become the exact native episodes only after local proof, then play, resume and survive rescans with both sources down', async (t) => {
  const f = await sonarrFixture(t)
  const series = await tracking(f, [1], false)
  const [first] = await importSeason(f, series.id, [1])
  await f.drive(3)
  assert.equal(f.seriesSubmission()!.state, 'tracking')
  assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'pioneers').status, 'ready')
  assert.deepEqual(
    episodeFiles(f).map((r) => r.episode_id),
    ['pioneers-s1e1'],
  )
  await importSeason(f, series.id, [2, 3])
  await f.drive(4)
  const row = f.seriesSubmission()!
  assert.equal(row.state, 'available', row.message)
  const files = episodeFiles(f)
  assert.deepEqual(
    files.map((r) => [r.episode_id, r.present, r.source, r.library_id]),
    [
      ['pioneers-s1e1', 1, 'library', 'shows'],
      ['pioneers-s1e2', 1, 'library', 'shows'],
      ['pioneers-s1e3', 1, 'library', 'shows'],
    ],
  )
  assert.equal(files[0].path, first.real.path)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'pioneers').status, 'ready')
  assert.equal(f.job('pioneers')!.state, 'completed')
  f.sonarr.down = true
  f.radarr.down = true
  const stream = await f.call(`stream/${files[1].id}`)
  assert.equal(stream.status, 200)
  const saved = await f.call('media-versions/pioneers/progress', 'POST', {
    itemId: 'pioneers-s1e2',
    fileId: files[1].id,
    position: 0.25,
    duration: 0.5,
    completed: false,
  })
  assert.equal(saved.status, 200, saved.text)
  const versions = await f.call('media-versions/pioneers?episode=pioneers-s1e2')
  assert.equal(versions.status, 200, versions.text)
  assert.equal(versions.body.versions.length, 1)
  assert.equal(versions.body.versions[0].fileId, files[1].id)
  assert.equal(versions.body.versions[0].resume.position, 0.25)
  await scanLibrary(f.store)
  assert.deepEqual(episodeFiles(f), files)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'pioneers').status, 'ready')
  assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
})

test('an episode that fails the series policy never fulfils the request, even after a normal scan', async (t) => {
  const f = await sonarrFixture(t)
  const series = await tracking(f)
  await importSeason(f, series.id, [1, 2, 3], (n) => (n === 2 ? 'fra' : 'eng'))
  await f.drive(4)
  const row = f.seriesSubmission()!
  assert.equal(row.state, 'nonconforming')
  assert.match(row.message, /S01E02 does not show EN audio/)
  await scanLibrary(f.store)
  await f.drive(2)
  const request = requestDetails(f.store, f.ownerProfile(), 'pioneers')
  assert.notEqual(request.status, 'ready')
  assert.equal(f.seriesSubmission()!.state, 'nonconforming')
})

test('a normal scan that catalogues Sonarr files first never counts as fulfilment; the same file ids are then proved', async (t) => {
  const f = await sonarrFixture(t)
  const series = await tracking(f)
  await importSeason(f, series.id)
  await scanLibrary(f.store)
  const scanned = episodeFiles(f)
  assert.equal(scanned.length, 3)
  assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'pioneers').status, 'ready')
  await f.drive(4)
  assert.equal(f.seriesSubmission()!.state, 'available', f.seriesSubmission()!.message)
  assert.deepEqual(episodeFiles(f), scanned)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'pioneers').status, 'ready')
})

test('a Sonarr file already catalogued as another series’ episode is never rebound, and the request is never fulfilled', async (t) => {
  const f = await sonarrFixture(t)
  const series = await tracking(f)
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES ('frontier','Frontier','series',2019,12,'{}')",
  )
  f.store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('frontier-s1e1','frontier',1,1,'Arrival')",
  )
  const [first] = await importSeason(f, series.id)
  f.store.run(
    "INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id) VALUES (?,'frontier','frontier-s1e1',?,'video/x-matroska',0.5,'720p',1,'library','shows')",
    `file-${digest(first.real.path).slice(0, 24)}`,
    first.real.path,
  )
  const frontier = () =>
    f.store
      .all("SELECT id,title_id,episode_id,present FROM files WHERE title_id='frontier'")
      .map((r) => ({ ...r }))
  const bound = frontier()
  await scanLibrary(f.store)
  assert.deepEqual(frontier(), bound)
  assert.deepEqual(
    episodeFiles(f).map((r) => r.episode_id),
    ['pioneers-s1e2', 'pioneers-s1e3'],
  )
  await f.drive(4)
  const row = f.seriesSubmission()!
  assert.notEqual(row.state, 'available')
  assert.match(row.message, /already catalogues this file under another title or episode/)
  await scanLibrary(f.store)
  assert.deepEqual(frontier(), bound)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE episode_id='pioneers-s1e1'")!.n, 0)
  assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'pioneers').status, 'ready')
  assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
})

test('a provider-linked series without a reviewed library source rule refuses ordinary scans precisely until the household reviews one', async (t) => {
  const f = await sonarrFixture(t)
  const series = await tracking(f, [1], false)
  await importSeason(f, series.id)
  const refusal =
    /Review library source numbering and native metadata for Pioneers before scanning\. Existing file presence was retained\./
  await assert.rejects(scanLibrary(f.store), refusal)
  assert.equal(episodeFiles(f).length, 0)
  await sourceRule(f, 'review')
  await assert.rejects(scanLibrary(f.store), refusal)
  assert.equal(episodeFiles(f).length, 0)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM titles WHERE name LIKE 'Pioneers%'")!.n, 1)
  await sourceRule(f, 'native')
  await scanLibrary(f.store)
  assert.deepEqual(
    episodeFiles(f).map((r) => r.episode_id),
    ['pioneers-s1e1', 'pioneers-s1e2', 'pioneers-s1e3'],
  )
  assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'pioneers').status, 'ready')
  assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
})

test('a Sonarr root seen through an explicit path mapping is bridged by suffix and always sent Sonarr’s own path', async (t) => {
  const remote = '/srv/sonarr/tv'
  const f = await sonarrFixture(t, {
    remoteRoot: remote,
    pathMaps: [{ target: 'sonarr', arrRoot: remote, library: 'shows' }],
  })
  const series = await tracking(f)
  assert.equal(f.sonarr.bodies.find((b) => b.call === ADD)!.body.rootFolderPath, remote)
  await importSeason(
    f,
    series.id,
    [1, 2, 3],
    () => 'eng',
    (path) => path.replace(f.shows, remote),
  )
  await f.drive(4)
  assert.equal(f.seriesSubmission()!.state, 'available', f.seriesSubmission()!.message)
  for (const file of episodeFiles(f)) assert.ok(file.path.startsWith(f.shows))
})

test('missing, resized or outside files never make a requested season ready', async (t) => {
  const f = await sonarrFixture(t)
  const series = await tracking(f)
  const files = await importSeason(f, series.id)
  f.sonarr.files[0].size += 1
  await rm(files[1].real.path)
  f.sonarr.files[2].path = join(f.root, 'elsewhere.mkv')
  await f.drive(4)
  assert.notEqual(f.seriesSubmission()!.state, 'available')
  assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'pioneers').status, 'ready')
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM arr_series_episodes WHERE submission_id=? AND file_id IS NOT NULL',
      f.seriesSubmission()!.id,
    )!.n,
    0,
  )
})

test('releasing a series while an episode file is being probed leaves nothing catalogued', async (t) => {
  const f = await sonarrFixture(t)
  const series = await tracking(f)
  await importSeason(f, series.id, [1])
  const probe = await gatedProbe(f.root)
  await probe.during(async () => {
    f.store.run("UPDATE background_jobs SET next_at=0 WHERE kind='acquire'")
    const { BackgroundWorker } = await import('../src/server/jobs.ts')
    const running = new BackgroundWorker(f.store).runOnce()
    await probe.started()
    const row = f.seriesSubmission()!
    const released = await f.call(`manage/arr/series-submissions/${row.id}/release`, 'POST', {
      acknowledge: true,
      updatedAt: row.updated_at,
    })
    assert.equal(released.status, 200, released.text)
    await probe.release()
    await running
  })
  assert.equal(episodeFiles(f).length, 0)
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM arr_series_events WHERE kind='episode-available'")!.n,
    0,
  )
})
