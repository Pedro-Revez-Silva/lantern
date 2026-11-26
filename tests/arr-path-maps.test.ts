import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { requestDetails } from '../src/server/domain.ts'
import { dispatchRelease } from '../src/server/acquisition.ts'
import { scanLibrary } from '../src/server/library.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import { arrFixture, gatedProbe } from './helpers/arr-fixture.ts'

const REMOTE = '/srv/lantern-test-remote-arr/movies'
const POST_MOVIE = 'POST /api/v3/movie'

async function mappedFixture(t: TestContext, remote = REMOTE) {
  assert.equal(existsSync(remote), false)
  return arrFixture(t, {
    remoteRoot: `${remote}/`,
    pathMaps: [{ target: 'radarr', arrRoot: remote, library: 'films' }],
  })
}

test('an explicit path mapping lets a Radarr root that does not exist here be reviewed as a Lantern library, and Radarr is sent its own path', async (t) => {
  const f = await mappedFixture(t)
  const review = await f.call('manage/arr/routes/review', 'POST', { translation: f.translation() })
  assert.equal(review.status, 200)
  assert.match(
    review.body.review.semantics.join(' '),
    /through an explicit path mapping as its own “Films” library folder/,
  )
  const status = await f.call('manage/arr')
  assert.deepEqual(status.body.targets[0].verified.rootFolders, [
    { path: `${REMOTE}/`, mapped: true, libraryId: 'films', pathMapped: true },
  ])
  assert.deepEqual(status.body.problems, [])
  assert.equal((await f.enableRoute()).status, 200)
  f.approve('sintel')
  f.automation()
  await f.drive(4)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.radarr.posts[0].rootFolderPath, `${REMOTE}/`)
  assert.equal(f.submission('sintel')!.state, 'searching')
  assert.equal(JSON.stringify(f.radarr.posts).includes(f.films), false)
})

test('invalid, ambiguous or unusable path mappings refuse the route precisely instead of falling back', async (t) => {
  const shows = resolve('.data/test-tmp/arr-m1-shows')
  await mkdir(shows, { recursive: true })
  t.after(() => rm(shows, { recursive: true, force: true }))
  const f = await arrFixture(t, {
    remoteRoot: `${REMOTE}/`,
    extraLibraries: [{ id: 'shows', name: 'Shows', path: shows, kind: 'series' }],
  })
  const cases: [unknown, RegExp][] = [
    ['not json', /not valid JSON/],
    [[{ target: 'other', arrRoot: REMOTE, library: 'films' }], /not configured/],
    [[{ target: 'radarr', arrRoot: 'srv/movies', library: 'films' }], /absolute and normalised/],
    [[{ target: 'radarr', arrRoot: `${REMOTE}/`, library: 'films' }], /absolute and normalised/],
    [
      [{ target: 'radarr', arrRoot: `${REMOTE}/../movies`, library: 'films' }],
      /absolute and normalised/,
    ],
    [
      [{ target: 'radarr', arrRoot: REMOTE, library: 'missing' }],
      /not a configured Lantern library/,
    ],
    [
      [
        { target: 'radarr', arrRoot: REMOTE, library: 'films' },
        { target: 'radarr', arrRoot: REMOTE, library: 'films' },
      ],
      /mapped more than once/,
    ],
    [
      [
        { target: 'radarr', arrRoot: REMOTE, library: 'films' },
        { target: 'radarr', arrRoot: `${REMOTE}/new`, library: 'shows' },
      ],
      /overlap/,
    ],
    [
      [
        { target: 'radarr', arrRoot: REMOTE, library: 'films' },
        { target: 'radarr', arrRoot: '/srv/other', library: 'films' },
      ],
      /same Lantern library/,
    ],
  ]
  for (const [maps, expected] of cases) {
    ;(f.store.options as { arr: { pathMaps?: string } }).arr.pathMaps =
      typeof maps === 'string' ? maps : JSON.stringify(maps)
    const review = await f.call('manage/arr/routes/review', 'POST', {
      translation: f.translation(),
    })
    assert.equal(review.status, 409, String(expected))
    assert.match(review.body.error, expected)
  }
  ;(f.store.options as { arr: { pathMaps?: string } }).arr.pathMaps = JSON.stringify([
    { target: 'radarr', arrRoot: REMOTE, library: 'shows' },
  ])
  const wrongKind = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation(),
  })
  assert.equal(wrongKind.status, 409)
  assert.match(wrongKind.body.error, /not the same folder as a Lantern film library/)
  assert.deepEqual(f.mutatingCalls(), [])
})

test('a mapping change after review refuses the add, and an unknown add stays owned after the mapping is removed across a restart', async (t) => {
  const f = await mappedFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  ;(f.store.options as { arr: { pathMaps?: string } }).arr.pathMaps = JSON.stringify([
    { target: 'radarr', arrRoot: '/srv/elsewhere', library: 'films' },
  ])
  await f.drive(3)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.match(f.job('sintel')!.message, /settings or folders changed/)
  ;(f.store.options as { arr: { pathMaps?: string } }).arr.pathMaps = JSON.stringify([
    { target: 'radarr', arrRoot: REMOTE, library: 'films' },
  ])
  f.store.run("UPDATE background_jobs SET state='queued'")
  f.radarr.postMode = 'error-before-commit'
  await f.drive(3)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.submission('sintel')!.state, 'unknown')
  f.radarr.postMode = 'ok'
  f.store.close()
  f.reopen(undefined, {
    arr: { targets: (f.store.options as { arr: { targets: string } }).arr.targets },
  })
  f.store.run("UPDATE background_jobs SET state='queued',owner=NULL,lease_until=0")
  await f.drive(4)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.submission('sintel')!.state, 'unknown')
  await assert.rejects(
    dispatchRelease(f.store, f.ownerProfile(), 'sintel', 'x', '', null),
    /Radarr manages acquisition/,
  )
})

async function addedThroughMap(t: TestContext) {
  const f = await mappedFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  await f.drive(4)
  assert.equal(f.submission('sintel')!.state, 'searching')
  return { f, movie: f.radarr.movies[0] }
}

test('a mapped Radarr file is proven from local bytes only, becomes native media and keeps its identity across playback and rescans', async (t) => {
  const { f, movie } = await addedThroughMap(t)
  const real = await f.video('Sintel (2010)/Sintel (2010) Bluray-720p.mkv')
  const remote = `${REMOTE}/Sintel (2010)/Sintel (2010) Bluray-720p.mkv`
  f.radarr.files.push({ id: 1, movieId: movie.id, path: remote, size: real.size })
  await f.drive(3)
  const row = f.submission('sintel')!
  assert.equal(row.state, 'available')
  const file = { ...f.store.one("SELECT * FROM files WHERE title_id='sintel'")! }
  assert.equal(file.path, real.path)
  assert.equal(file.source, 'library')
  assert.equal(file.library_id, 'films')
  assert.equal(row.file_id, file.id)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files WHERE path=?', remote)!.n, 0)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
  assert.equal((await f.call(`stream/${file.id}`)).status, 200)
  const saved = await f.call('media-versions/sintel/progress', 'POST', {
    itemId: 'sintel',
    fileId: file.id,
    position: 0.25,
    duration: 0.5,
    completed: false,
  })
  assert.equal(saved.status, 200)
  await scanLibrary(f.store)
  assert.deepEqual(
    f.store
      .all("SELECT id,title_id,present,source FROM files WHERE title_id='sintel'")
      .map((r) => ({ ...r })),
    [{ id: file.id, title_id: 'sintel', present: 1, source: 'library' }],
  )
  const versions = await f.call('media-versions/sintel')
  assert.equal(versions.body.versions[0].resume.position, 0.25)
  assert.equal(versions.body.versions[0].resume.basis, 'version')
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
})

test('mapped paths that leave the reviewed root, escape the library, are missing, resized or fail policy never make the film ready', async (t) => {
  const { f, movie } = await addedThroughMap(t)
  const real = await f.video('Sintel (2010)/Sintel (2010).mkv', 'fra')
  const report = (path: string, size = real.size) => {
    f.radarr.files.length = 0
    f.radarr.files.push({ id: 1, movieId: movie.id, path, size })
    f.store.run("UPDATE background_jobs SET state='queued'")
  }
  const outcomes: [string, number, RegExp][] = [
    [
      `${REMOTE}-other/Sintel (2010)/Sintel (2010).mkv`,
      real.size,
      /outside the reviewed root folder/,
    ],
    [`${REMOTE}/Sintel (2010)/../../escape.mkv`, real.size, /outside the reviewed root folder/],
    [`${REMOTE}/Sintel (2010)/missing.mkv`, real.size, /cannot see in its library yet/],
    [`${REMOTE}/Sintel (2010)/Sintel (2010).mkv`, real.size + 1, /does not match the size/],
  ]
  for (const [path, size, expected] of outcomes) {
    report(path, size)
    await f.drive(2)
    assert.match(f.submission('sintel')!.message, expected, path)
  }
  const outside = join(f.root, 'outside.mkv')
  await writeFile(outside, 'x')
  await symlink(outside, join(f.films, 'Sintel (2010)', 'link.mkv'))
  report(`${REMOTE}/Sintel (2010)/link.mkv`, 1)
  await f.drive(2)
  assert.match(f.submission('sintel')!.message, /resolves outside the Lantern library/)
  report(`${REMOTE}/Sintel (2010)/Sintel (2010).mkv`)
  await f.drive(2)
  assert.equal(f.submission('sintel')!.state, 'nonconforming')
  assert.match(f.submission('sintel')!.message, /does not show EN audio/)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='sintel'")!.n, 0)
  assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
})

test('a replaced library root or a changed mapping after the add stops the bridge without cataloguing', async (t) => {
  const { f, movie } = await addedThroughMap(t)
  const real = await f.video('Sintel (2010)/Sintel (2010).mkv')
  f.radarr.files.push({
    id: 1,
    movieId: movie.id,
    path: `${REMOTE}/Sintel (2010)/Sintel (2010).mkv`,
    size: real.size,
  })
  ;(f.store.options as { arr: { pathMaps?: string } }).arr.pathMaps = JSON.stringify([
    { target: 'radarr', arrRoot: '/srv/elsewhere', library: 'films' },
  ])
  await f.drive(2)
  assert.match(f.submission('sintel')!.message, /path mapping changed/)
  ;(f.store.options as { arr: { pathMaps?: string } }).arr.pathMaps = JSON.stringify([
    { target: 'radarr', arrRoot: REMOTE, library: 'films' },
  ])
  await rename(f.films, `${f.films}-old`)
  await mkdir(f.films)
  await rename(join(`${f.films}-old`, 'Sintel (2010)'), join(f.films, 'Sintel (2010)'))
  f.store.run("UPDATE background_jobs SET state='queued'")
  await f.drive(2)
  assert.match(f.submission('sintel')!.message, /unavailable or changed/)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='sintel'")!.n, 0)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
})

async function pausedBridge(f: Awaited<ReturnType<typeof arrFixture>>, movieId: number) {
  const real = await f.video('Sintel (2010)/Sintel (2010).mkv')
  f.radarr.files.push({
    id: 1,
    movieId,
    path: `${REMOTE}/Sintel (2010)/Sintel (2010).mkv`,
    size: real.size,
  })
  f.store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution,present,source) VALUES ('heat-kept','heat',?,'video/x-matroska',60,'720p',1,'library')",
    join(f.films, 'Heat (1995).mkv'),
  )
  f.store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,'heat','heat',12,60,0)",
    f.owner,
  )
  ensureLibrarySchema(f.store)
  const before = {
    heat: { ...f.store.one("SELECT * FROM files WHERE id='heat-kept'")! },
    progress: f.store.all('SELECT * FROM progress').map((r) => ({ ...r })),
  }
  const gate = await gatedProbe(f.root)
  f.store.run("UPDATE background_jobs SET next_at=0 WHERE state IN ('waiting','retry','queued')")
  const { BackgroundWorker } = await import('../src/server/jobs.ts')
  const worker = new BackgroundWorker(f.store)
  const running = gate.during(() => worker.runOnce())
  await gate.started()
  const unchanged = () => {
    assert.deepEqual({ ...f.store.one("SELECT * FROM files WHERE id='heat-kept'")! }, before.heat)
    assert.deepEqual(
      f.store.all('SELECT * FROM progress').map((r) => ({ ...r })),
      before.progress,
    )
    assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='sintel'")!.n, 0)
    assert.equal(f.store.one("SELECT COUNT(*) n FROM media_claims WHERE kind='import'")?.n ?? 0, 0)
    assert.equal(
      f.store.one("SELECT COUNT(*) n FROM arr_submission_events WHERE kind='available'")!.n,
      0,
    )
    assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
  }
  return { real, gate, running, unchanged }
}

test('a mapping change while the probe is paused commits nothing; only the reviewed mapping or a fresh review plus release proceeds', async (t) => {
  const { f, movie } = await addedThroughMap(t)
  const alt = join(f.root, 'films-alt')
  await mkdir(alt)
  const libraries = (f.store.options as { libraries: string }).libraries
  ;(f.store.options as { libraries: string }).libraries = JSON.stringify([
    ...JSON.parse(libraries),
    { id: 'films-alt', name: 'Films (alt)', path: alt, kind: 'movies' },
  ])
  const { gate, running, unchanged } = await pausedBridge(f, movie.id)
  const maps = (library: string) =>
    ((f.store.options as { arr: { pathMaps?: string } }).arr.pathMaps = JSON.stringify([
      { target: 'radarr', arrRoot: REMOTE, library },
    ]))
  maps('films-alt')
  await gate.release()
  await running
  assert.match(
    f.submission('sintel')!.message,
    /reviewed library folder changed while Lantern was reading the file/,
  )
  unchanged()
  await f.drive(2)
  assert.match(f.submission('sintel')!.message, /path mapping changed since the route was reviewed/)
  unchanged()
  assert.equal((await f.enableRoute()).status, 200)
  await f.drive(2)
  assert.match(f.submission('sintel')!.message, /path mapping changed since the route was reviewed/)
  unchanged()
  await mkdir(join(alt, 'Sintel (2010)'))
  await rename(
    join(f.films, 'Sintel (2010)', 'Sintel (2010).mkv'),
    join(alt, 'Sintel (2010)', 'Sintel (2010).mkv'),
  )
  const row = f.submission('sintel')!
  assert.equal(
    (
      await f.call(`manage/arr/submissions/${row.id}/release`, 'POST', {
        acknowledge: true,
        updatedAt: row.updated_at,
      })
    ).status,
    200,
  )
  await f.drive(4)
  assert.equal(f.submission('sintel')!.state, 'available')
  assert.equal(
    f.store.one("SELECT path FROM files WHERE title_id='sintel'")!.path,
    join(alt, 'Sintel (2010)', 'Sintel (2010).mkv'),
  )
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
})

test('replacing the mapped library root while the probe is paused commits nothing and stales the route', async (t) => {
  const { f, movie } = await addedThroughMap(t)
  const { gate, running, unchanged } = await pausedBridge(f, movie.id)
  await rename(f.films, `${f.films}-old`)
  await mkdir(f.films)
  await gate.release()
  await running
  assert.match(
    f.submission('sintel')!.message,
    /reviewed library folder changed while Lantern was reading the file/,
  )
  unchanged()
  f.approve('heat')
  await f.drive(3)
  assert.match(f.job('heat')!.message, /settings or folders changed|already catalogues media/)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
})

test('a review digest pins the mapping: confirming after a mapping is added or removed is refused', async (t) => {
  const f = await arrFixture(t)
  const options = f.store.options as { arr: { pathMaps?: string } }
  const mapSelf = () =>
    (options.arr.pathMaps = JSON.stringify([
      { target: 'radarr', arrRoot: f.films, library: 'films' },
    ]))
  const review = async () =>
    (await f.call('manage/arr/routes/review', 'POST', { translation: f.translation() })).body.review
      .digest as string
  const confirm = (digest: string) =>
    f.call('manage/arr/routes/confirm', 'POST', {
      translation: f.translation(),
      digest,
      acknowledge: true,
    })
  mapSelf()
  const mappedDigest = await review()
  delete options.arr.pathMaps
  assert.equal((await confirm(mappedDigest)).status, 409)
  const identityDigest = await review()
  assert.notEqual(identityDigest, mappedDigest)
  mapSelf()
  assert.equal((await confirm(identityDigest)).status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM arr_routes')!.n, 0)
  assert.equal((await confirm(await review())).status, 200)
  assert.deepEqual(f.mutatingCalls(), [])
})

test('an explicit root and an identity root resolving to the same library are refused at review and before any add', async (t) => {
  const f = await mappedFixture(t)
  assert.equal((await f.enableRoute()).status, 200)
  f.radarr.roots.push({ id: 2, path: f.films, accessible: true, freeSpace: 1 })
  const mapped = await f.call('manage/arr/routes/review', 'POST', { translation: f.translation() })
  assert.equal(mapped.status, 409)
  assert.match(
    mapped.body.error,
    /Two Radarr root folders resolve to the same Lantern library “Films”/,
  )
  const identity = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation({ rootFolderPath: f.films }),
  })
  assert.equal(identity.status, 409)
  assert.match(identity.body.error, /Two Radarr root folders resolve to the same Lantern library/)
  f.approve('sintel')
  f.automation()
  await f.drive(3)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.match(f.job('sintel')!.message, /settings or folders changed|same Lantern library/)
})

test('a mapped library root replaced during the final Radarr lookup is refused at the claim with no add', async (t) => {
  const f = await mappedFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  let lookups = 0
  f.radarr.onLookup = () => {
    if (++lookups !== 2) return
    renameSync(f.films, `${f.films}-old`)
    mkdirSync(f.films)
  }
  await f.drive(2)
  assert.equal(lookups >= 2, true)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.match(
    f.store
      .all("SELECT message FROM arr_submission_events WHERE kind='failed' ORDER BY at,rowid")
      .map((e) => e.message as string)[0],
    /settings or folders changed/,
  )
  assert.notEqual(f.submission('sintel')!.state, 'submitting')
})

test('route status turns stale when its reviewed mapping is removed', async (t) => {
  const f = await mappedFixture(t)
  await f.enableRoute()
  assert.equal((await f.call('manage/arr')).body.routes[0].stale, false)
  delete (f.store.options as { arr: { pathMaps?: string } }).arr.pathMaps
  assert.equal((await f.call('manage/arr')).body.routes[0].stale, true)
  assert.deepEqual(f.mutatingCalls(), [])
})
