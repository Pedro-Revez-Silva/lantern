import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, seedDemo, id, digest } from '../src/server/store.ts'
import {
  active,
  attachAccount,
  selectProfile,
  saveProgress,
  titleDto,
  titleRow,
} from '../src/server/domain.ts'
import { libraryStatus, scanLibrary, streamFile } from '../src/server/library.ts'
import {
  libraryScanRequest,
  libraryTitleIds,
  parseLibraryDescriptors,
  requireLibrary,
  resolveLibraries,
  titleLibraries,
  type LibraryStoreOptions,
} from '../src/server/library-sources.ts'
import { mediaPath, mediaRoots, readableMedia } from '../src/server/media-paths.ts'
import { withExecution } from '../src/server/execution.ts'

const run = promisify(execFile)

async function scratch(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'libraries-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
/** A real, ffprobe-readable H.264 MP4 of the given length. */
async function video(path: string, seconds: number, height = 240) {
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `testsrc=size=320x${height}:rate=10:duration=${seconds}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-threads',
    '1',
    '-y',
    path,
  ])
}
async function open(path: string, options: LibraryStoreOptions) {
  const store = new Store(path, { demo: true, ...options } as LibraryStoreOptions)
  await seedDemo(store)
  const device = digest(id() + id())
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  return { store, pedro: active(store, device) }
}
async function layout(t: TestContext) {
  const root = await scratch(t)
  const films = join(root, 'films'),
    shows = join(root, 'shows')
  await mkdir(films)
  await mkdir(shows)
  const options: LibraryStoreOptions = {
    downloadRoot: join(root, 'downloads'),
    playbackCacheRoot: join(root, 'playback-cache'),
    iptvCacheRoot: join(root, 'live-cache'),
    recordingsRoot: join(root, 'recordings'),
    libraries: JSON.stringify([
      { id: 'films', name: 'Films', path: films, kind: 'movies' },
      { id: 'shows', name: 'Shows', path: shows, kind: 'series' },
    ]),
  }
  await mkdir(options.downloadRoot!)
  return { root, films, shows, options, database: join(root, 'lantern.sqlite') }
}
const outcome = (result: Awaited<ReturnType<typeof scanLibrary>>, library: string) =>
  result.libraries.find((l) => l.id === library)!
const fileRow = (store: Store, name: string) =>
  store.one('SELECT * FROM files WHERE path LIKE ? ORDER BY present DESC,rowid DESC', `%/${name}`)!

for (const kind of ['series', 'mixed'])
  test(`unregistered combined episodes are deferred without blocking single episodes (${kind})`, async (t) => {
    const f = await layout(t)
    const descriptors = JSON.parse(f.options.libraries as string)
    descriptors[1].kind = kind
    const { store, pedro } = await open(f.database, {
      ...f.options,
      libraries: JSON.stringify(descriptors),
    })
    t.after(() => store.close())
    await video(join(f.shows, 'Garden.Show.S01E01.mp4'), 1)
    await scanLibrary(store, { libraryId: 'shows' })
    const original = fileRow(store, 'Garden.Show.S01E01.mp4')
    saveProgress(store, pedro, original.title_id, original.episode_id, 0.4, 1, false)
    const history = store.all('SELECT * FROM progress ORDER BY rowid')
    const deferred = ['Garden.Show.S01E02E03.mp4', 'Garden.Show.S01E04-05.mp4']
    for (const name of deferred) await writeFile(join(f.shows, name), 'unreviewed combined source')
    await video(join(f.shows, 'Garden.Show.S01E06.mp4'), 1)
    const scanned = outcome(await scanLibrary(store, { libraryId: 'shows' }), 'shows')
    assert.deepEqual(
      [
        scanned.state,
        scanned.files,
        scanned.probed,
        scanned.reused,
        scanned.skipped,
        scanned.missing,
      ],
      ['ready', 2, 1, 1, 2, 0],
    )
    assert.match(scanned.message!, /2 files.*episode.*skipped/i)
    assert.match(scanned.message!, /Review each file/)
    assert.equal(scanned.message!.includes(f.root), false)
    assert.deepEqual(fileRow(store, 'Garden.Show.S01E01.mp4'), original)
    assert.deepEqual(store.all('SELECT * FROM progress ORDER BY rowid'), history)
    for (const name of deferred) {
      const path = join(f.shows, name)
      assert.equal(store.one('SELECT id FROM files WHERE path=?', path), undefined)
      assert.equal(store.one('SELECT path FROM library_probes WHERE path=?', path), undefined)
    }
    const episodes = store.all(
      'SELECT number FROM episodes WHERE title_id=? ORDER BY number',
      original.title_id,
    )
    assert.deepEqual(
      episodes.map((e) => e.number),
      [1, 6],
      'no boundaries or episode rows were inferred',
    )
    const again = outcome(await scanLibrary(store, { libraryId: 'shows' }), 'shows')
    assert.deepEqual([again.probed, again.reused, again.skipped], [0, 2, 2])
    assert.equal(
      libraryStatus(store).libraries.find((l) => l.id === 'shows')!.message,
      scanned.message,
    )

    // Legacy catalogue identities at an ambiguous path still require review;
    // skipping them must not silently mark their existing file rows missing.
    const sixth = fileRow(store, 'Garden.Show.S01E06.mp4')
    const legacyPath = join(f.shows, 'Garden.Show.S01E07E08.mp4')
    await rename(sixth.path, legacyPath)
    store.run('UPDATE files SET path=? WHERE id=?', legacyPath, sixth.id)
    store.run('UPDATE library_probes SET path=? WHERE path=?', legacyPath, sixth.path)
    const filesBefore = store.all('SELECT * FROM files ORDER BY id')
    const probesBefore = store.all('SELECT * FROM library_probes ORDER BY path')
    await assert.rejects(
      scanLibrary(store, { libraryId: 'shows' }),
      /Combined or ambiguous episode files/,
    )
    assert.deepEqual(store.all('SELECT * FROM files ORDER BY id'), filesBefore)
    assert.deepEqual(store.all('SELECT * FROM library_probes ORDER BY path'), probesBefore)
    assert.deepEqual(store.all('SELECT * FROM progress ORDER BY rowid'), history)
  })

test('descriptor validation fails closed, rejects duplicates and never echoes folders', () => {
  const secret = '/srv/private-folder-name'
  for (const [raw, pattern] of [
    ['{not json', /not valid JSON/],
    [JSON.stringify({ id: 'films' }), /JSON array/],
    [JSON.stringify([{ id: 'Films!', name: 'Films', path: secret }]), /invalid id/],
    [JSON.stringify([{ id: 'films', name: 'Films', path: 'relative/films' }]), /invalid path/],
    [JSON.stringify([{ id: 'films', name: 'Films', path: secret, kind: 'music' }]), /invalid kind/],
    [JSON.stringify([{ id: 'films', name: 'Films', path: secret, extra: 1 }]), /invalid entry/],
    [
      JSON.stringify([
        { id: 'films', name: 'Films', path: secret },
        { id: 'films', name: 'Other', path: `${secret}-2` },
      ]),
      /id "films" is used more than once/,
    ],
    [
      JSON.stringify([
        { id: 'films', name: 'Films', path: secret },
        { id: 'more', name: 'films', path: `${secret}-2` },
      ]),
      /name "films" is used more than once/,
    ],
  ] as const) {
    const parsed = parseLibraryDescriptors(raw)
    assert.match(parsed.error!, pattern)
    assert.ok(!parsed.error!.includes(secret))
    assert.deepEqual(parsed.descriptors, [])
  }
  const store = new Store(':memory:', {
    mediaRoot: '/srv/legacy',
    libraries: JSON.stringify([{ id: 'media', name: 'Clash', path: secret }]),
  } as LibraryStoreOptions)
  try {
    const config = resolveLibraries(store)
    assert.match(config.error!, /reserved while LANTERN_MEDIA_ROOT/)
    // Configured libraries fail closed; the legacy root keeps working.
    assert.deepEqual(
      config.libraries.map((l) => l.id),
      ['media'],
    )
    // Even rejected folders stay protected from caches and recordings.
    assert.ok(mediaRoots(store).includes(secret))
    assert.ok(!JSON.stringify(libraryStatus(store)).includes(secret))
    assert.equal(libraryScanRequest.safeParse({ path: '/etc' }).success, false)
    assert.equal(libraryScanRequest.safeParse({ library: '../etc' }).success, false)
    assert.deepEqual(libraryScanRequest.parse({ library: 'media' }), { library: 'media' })
    assert.throws(() => requireLibrary(store, '/srv/legacy'), /Choose a configured library/)
    assert.throws(() => requireLibrary(store, 'films'), /Unknown library/)
  } finally {
    store.close()
  }
})

test('library folders must be disjoint from each other, downloads, caches, recordings and symlinked escapes', async (t) => {
  const root = await scratch(t)
  const dirs = Object.fromEntries(
    ['films', 'downloads', 'cache', 'live', 'recordings', 'other'].map((n) => [n, join(root, n)]),
  )
  for (const dir of Object.values(dirs)) await mkdir(dir)
  await mkdir(join(dirs.films, 'nested'))
  await symlink(dirs.downloads, join(root, 'linked-downloads'))
  await writeFile(join(dirs.downloads, 'Payload.2020.mp4'), 'partial payload')
  const options = (libraries: unknown[]) =>
    ({
      downloadRoot: dirs.downloads,
      playbackCacheRoot: dirs.cache,
      iptvCacheRoot: dirs.live,
      recordingsRoot: dirs.recordings,
      libraries,
    }) as LibraryStoreOptions
  const cases: [unknown[], string, RegExp][] = [
    [
      [
        { id: 'films', name: 'Films', path: dirs.films },
        { id: 'nested', name: 'Nested', path: join(dirs.films, 'nested') },
      ],
      'nested',
      /overlaps another configured library/,
    ],
    [[{ id: 'dl', name: 'Downloads', path: dirs.downloads }], 'dl', /separate from downloads/],
    [[{ id: 'dl', name: 'Linked', path: join(root, 'linked-downloads') }], 'dl', /separate/],
    [[{ id: 'cache', name: 'Cache', path: join(dirs.cache, 'x') }], 'cache', /playback caches/],
    [[{ id: 'live', name: 'Live', path: dirs.live }], 'live', /live caches/],
    [[{ id: 'rec', name: 'Rec', path: root }], 'rec', /recordings/],
  ]
  for (const [libraries, target, pattern] of cases) {
    const store = new Store(':memory:', options(libraries))
    try {
      const library = resolveLibraries(store).libraries.find((l) => l.id === target)!
      assert.match(library.problem!, pattern)
      await assert.rejects(scanLibrary(store, { libraryId: target }), pattern)
      assert.equal(libraryStatus(store).libraries.find((l) => l.id === target)!.state, 'invalid')
      assert.equal(store.one('SELECT COUNT(*) n FROM files')!.n, 0)
    } finally {
      store.close()
    }
  }
  // A valid library never authorizes a download payload via a symlink inside it.
  await symlink(join(dirs.downloads, 'Payload.2020.mp4'), join(dirs.other, 'Payload.2020.mp4'))
  const store = new Store(':memory:', options([{ id: 'other', name: 'Other', path: dirs.other }]))
  t.after(() => store.close())
  assert.equal((await scanLibrary(store)).files, 0)
  assert.throws(() => mediaPath(store, join(dirs.cache, 'missing.mp4')), /no longer available/)
  await writeFile(join(dirs.cache, 'chunk.mp4'), 'cache payload')
  assert.throws(() => mediaPath(store, join(dirs.cache, 'chunk.mp4')), /outside/)
})

test('separate libraries scan incrementally, reuse unchanged probes and re-probe changed sources across restarts', async (t) => {
  const f = await layout(t)
  await video(join(f.films, 'Our.Film.2020.mp4'), 1)
  await writeFile(join(f.films, 'Broken.Film.2021.mp4'), 'not-a-container-fixture')
  await writeFile(join(f.films, 'Our.Film.2020.en.srt'), '1\n00:00:00,000 --> 00:00:01,000\nHi\n')
  await mkdir(join(f.shows, 'Season 1'))
  await video(join(f.shows, 'Season 1', 'Garden.Show.S01E01.mp4'), 1)
  // Kind mismatches are skipped, not catalogued under the wrong identity.
  await writeFile(join(f.films, 'Garden.Show.S01E02.mp4'), 'episode-in-film-library')
  await writeFile(join(f.shows, 'Stray.Movie.2019.mp4'), 'film-in-series-library')

  let { store, pedro } = await open(f.database, f.options)
  const first = await scanLibrary(store)
  assert.equal(first.files, 3)
  assert.deepEqual(
    [outcome(first, 'films'), outcome(first, 'shows')].map((o) => [
      o.state,
      o.probed,
      o.reused,
      o.unprobed,
      o.skipped,
    ]),
    [
      ['ready', 2, 0, 1, 1],
      ['ready', 1, 0, 0, 1],
    ],
  )
  const film = fileRow(store, 'Our.Film.2020.mp4'),
    broken = fileRow(store, 'Broken.Film.2021.mp4'),
    episode = fileRow(store, 'Garden.Show.S01E01.mp4')
  assert.equal(film.library_id, 'films')
  assert.equal(episode.library_id, 'shows')
  assert.ok(Math.abs(film.duration - 1) < 0.3)
  assert.equal(film.resolution, '240p')
  // Unreadable bytes keep filename-based presence; readiness is reported honestly.
  assert.equal(broken.present, 1)
  assert.equal(broken.duration, 0)
  const status = libraryStatus(store)
  assert.equal(status.mediaRootConfigured, true)
  assert.deepEqual(
    status.libraries.map((l) => [l.id, l.available, l.state, l.files, l.probed, l.unprobed]),
    [
      ['films', true, 'ready', 2, 1, 1],
      ['shows', true, 'ready', 1, 1, 0],
    ],
  )
  assert.ok(!JSON.stringify(status).includes(f.root))
  assert.deepEqual(
    [...libraryTitleIds(store, 'films')].sort(),
    [broken.title_id, film.title_id].sort(),
  )
  assert.deepEqual(
    titleLibraries(store, episode.title_id).map((l) => l.id),
    ['shows'],
  )
  saveProgress(store, pedro, episode.title_id, episode.episode_id, 0.5, 1, false)

  const second = await scanLibrary(store)
  assert.deepEqual(
    [outcome(second, 'films'), outcome(second, 'shows')].map((o) => [o.probed, o.reused]),
    // The unreadable fixture is re-probed every scan; failures are never cached.
    [
      [1, 1],
      [0, 1],
    ],
  )
  store.close()

  // Restart: the probe cache, identities and progress persist in SQLite.
  ;({ store, pedro } = await open(f.database, f.options))
  t.after(() => store.close())
  await video(join(f.films, 'Our.Film.2020.mp4'), 2, 360)
  const third = await scanLibrary(store)
  assert.deepEqual(
    [outcome(third, 'films'), outcome(third, 'shows')].map((o) => [o.probed, o.reused]),
    [
      [2, 0],
      [0, 1],
    ],
  )
  const changed = fileRow(store, 'Our.Film.2020.mp4')
  assert.equal(changed.id, film.id)
  assert.equal(changed.title_id, film.title_id)
  assert.ok(Math.abs(changed.duration - 2) < 0.3)
  assert.equal(changed.resolution, '360p')
  assert.deepEqual(fileRow(store, 'Garden.Show.S01E01.mp4'), episode)
  const show = titleDto(store, pedro, titleRow(store, pedro, episode.title_id))
  assert.equal(show.episodes[0].fileId, episode.id)
  assert.equal(show.episodes[0].position, 0.5)
  const movie = titleDto(store, pedro, titleRow(store, pedro, film.title_id))
  assert.equal(movie.subtitles.length, 1)
  const response = await streamFile(
    store,
    pedro,
    film.id,
    new Request('http://lantern.local', { headers: { Range: 'bytes=0-3' } }),
  )
  assert.equal(response.status, 206)
  await response.arrayBuffer()
})

test('offline, emptied, failed and interrupted libraries never mark their own or other libraries missing', async (t) => {
  const f = await layout(t)
  await video(join(f.films, 'Our.Film.2020.mp4'), 1)
  await video(join(f.films, 'Second.Film.2022.mp4'), 1)
  await video(join(f.shows, 'Garden.Show.S01E01.mp4'), 1)
  const { store, pedro } = await open(f.database, f.options)
  t.after(() => store.close())
  await scanLibrary(store)
  const episode = fileRow(store, 'Garden.Show.S01E01.mp4'),
    second = fileRow(store, 'Second.Film.2022.mp4')
  saveProgress(store, pedro, episode.title_id, episode.episode_id, 0.4, 1, false)
  const presence = () =>
    Object.fromEntries(
      store.all('SELECT path,present FROM files ORDER BY path').map((r) => [r.path, r.present]),
    )

  // Offline: the shows folder disappears; films still commit and shows keep presence.
  await rename(f.shows, `${f.shows}-unmounted`)
  await video(join(f.films, 'Third.Film.2023.mp4'), 1)
  await assert.rejects(scanLibrary(store), (e: Error & { status?: number }) => {
    assert.equal(e.status, 503)
    assert.match(e.message, /Shows: The Shows folder is unavailable/)
    assert.match(e.message, /other libraries were scanned/)
    assert.ok(!e.message.includes(f.root))
    return true
  })
  assert.ok(fileRow(store, 'Third.Film.2023.mp4'))
  assert.equal(fileRow(store, 'Garden.Show.S01E01.mp4').present, 1)
  const offline = titleDto(store, pedro, titleRow(store, pedro, episode.title_id))
  assert.equal(offline.available, false)
  assert.equal(offline.episodes[0].position, 0.4)
  assert.equal(readableMedia(store, episode.path), false)
  const shows = libraryStatus(store).libraries.find((l) => l.id === 'shows')!
  assert.deepEqual([shows.available, shows.state, shows.files], [false, 'offline', 1])

  // An empty mount point is treated as offline rather than as mass deletion.
  await mkdir(f.shows)
  await assert.rejects(scanLibrary(store, { libraryId: 'shows' }), /empty, as if its drive/)
  assert.equal(fileRow(store, 'Garden.Show.S01E01.mp4').present, 1)
  await rm(f.shows, { recursive: true })
  await rename(`${f.shows}-unmounted`, f.shows)

  // Failed: a path mapped to multiple identities blocks only its own library; a removed film is still
  // marked missing while a removed episode stays present until shows scans cleanly.
  await rm(join(f.films, 'Second.Film.2022.mp4'))
  await rename(join(f.shows, 'Garden.Show.S01E01.mp4'), join(f.root, 'held.mp4'))
  const collision = join(f.shows, 'Garden.Show.S01E02.mp4')
  await writeFile(collision, 'ambiguous catalogue identity')
  const collisionIds = [id(), id()]
  for (const [index, titleId] of [episode.title_id, second.title_id].entries())
    store.run(
      "INSERT INTO files (id,title_id,path,mime,source,library_id) VALUES (?,?,?,'video/mp4','library','shows')",
      collisionIds[index],
      titleId,
      collision,
    )
  const before = presence()
  await assert.rejects(
    scanLibrary(store),
    /Shows: This library path is mapped to multiple catalogue identities/,
  )
  assert.equal(store.one('SELECT present FROM files WHERE id=?', second.id)!.present, 0)
  assert.equal(fileRow(store, 'Garden.Show.S01E01.mp4').present, 1)
  assert.deepEqual(
    Object.entries(presence()).filter(([p]) => !p.endsWith('Second.Film.2022.mp4')),
    Object.entries(before).filter(([p]) => !p.endsWith('Second.Film.2022.mp4')),
  )
  assert.equal(libraryStatus(store).libraries.find((l) => l.id === 'shows')!.state, 'failed')
  for (const fileId of collisionIds) store.run('DELETE FROM files WHERE id=?', fileId)
  await rm(collision)
  await rename(join(f.root, 'held.mp4'), join(f.shows, 'Garden.Show.S01E01.mp4'))

  // Interrupted: cancellation mid-scan commits nothing for the library in progress.
  await rm(join(f.films, 'Third.Film.2023.mp4'))
  const snapshot = presence()
  let calls = 0
  const controller = new AbortController()
  await assert.rejects(
    withExecution(
      {
        signal: controller.signal,
        checkpoint: () => {
          if (++calls > 2) throw new Error('lease lost')
        },
        linkDownload: () => {},
      },
      () => scanLibrary(store),
    ),
    /lease lost/,
  )
  assert.deepEqual(presence(), snapshot)
  assert.equal(libraryStatus(store).libraries.find((l) => l.id === 'films')!.state, 'interrupted')

  // Recovery keeps file and title identities, progress and episode binding.
  const recovered = await scanLibrary(store)
  assert.deepEqual(
    recovered.libraries.map((l) => [l.id, l.state, l.missing]),
    [
      ['films', 'ready', 1],
      ['shows', 'ready', 0],
    ],
  )
  assert.deepEqual(fileRow(store, 'Garden.Show.S01E01.mp4'), episode)
  const back = titleDto(store, pedro, titleRow(store, pedro, episode.title_id))
  assert.equal(back.available, true)
  assert.equal(back.episodes[0].position, 0.4)
})

test('moves keep reviewed bindings and probes; legacy roots are adopted without identity changes', async (t) => {
  const f = await layout(t)
  const legacy = join(f.root, 'legacy')
  await mkdir(legacy)
  await video(join(legacy, 'Garden.Show.S01E01.mp4'), 1)
  await video(join(legacy, 'Old.Film.2001.mp4'), 1)
  // Phase 1: LANTERN_MEDIA_ROOT only, as before library descriptors existed.
  let { store, pedro } = await open(f.database, { mediaRoot: legacy })
  await scanLibrary(store)
  store.run('UPDATE files SET library_id=NULL') // Rows written before membership existed.
  const episode = fileRow(store, 'Garden.Show.S01E01.mp4'),
    film = fileRow(store, 'Old.Film.2001.mp4')
  // A reviewed binding to a non-default native episode.
  store.run(
    'INSERT INTO episodes VALUES (?,?,?,?,?)',
    'garden-special',
    episode.title_id,
    0,
    1,
    'Reviewed special',
  )
  store.run('UPDATE files SET episode_id=? WHERE id=?', 'garden-special', episode.id)
  store.run(
    'UPDATE file_episode_sources SET episode_id=?,evidence=? WHERE file_id=?',
    'garden-special',
    'Reviewed by the household manager.',
    episode.id,
  )
  saveProgress(store, pedro, episode.title_id, 'garden-special', 0.7, 1, false)
  assert.equal(libraryStatus(store).unassignedFiles, 2)
  const legacyScan = await scanLibrary(store)
  assert.equal(outcome(legacyScan, 'media').reused, 2)
  assert.equal(libraryStatus(store).unassignedFiles, 0)
  assert.equal(fileRow(store, 'Old.Film.2001.mp4').library_id, 'media')
  store.close()

  // Phase 2: the operator moves to explicit libraries and reorganises folders.
  await rename(join(legacy, 'Garden.Show.S01E01.mp4'), join(f.shows, 'Garden.Show.S01E01.mp4'))
  await mkdir(join(f.shows, 'Season 1'))
  ;({ store, pedro } = await open(f.database, {
    ...f.options,
    libraries: JSON.stringify([
      { id: 'shows', name: 'Shows', path: f.shows, kind: 'series' },
      { id: 'archive', name: 'Archive', path: legacy, kind: 'movies' },
    ]),
  }))
  t.after(() => store.close())
  const adopted = await scanLibrary(store)
  // Files of the retired legacy library are adopted by the library now containing them.
  assert.deepEqual({ ...fileRow(store, 'Old.Film.2001.mp4') }, { ...film, library_id: 'archive' })
  assert.equal(outcome(adopted, 'archive').reused, 1)
  const moved = fileRow(store, 'Garden.Show.S01E01.mp4')
  assert.equal(moved.library_id, 'shows')
  assert.equal(moved.episode_id, 'garden-special')
  assert.equal(outcome(adopted, 'shows').reused, 1)
  assert.equal(store.one('SELECT present FROM files WHERE id=?', episode.id)!.present, 0)
  await rename(
    join(f.shows, 'Garden.Show.S01E01.mp4'),
    join(f.shows, 'Season 1', 'Garden.Show.S01E01.mp4'),
  )
  const reorganised = await scanLibrary(store)
  assert.deepEqual(
    [outcome(reorganised, 'shows').probed, outcome(reorganised, 'shows').reused],
    [0, 1],
  )
  const nested = fileRow(store, 'Season 1/Garden.Show.S01E01.mp4')
  assert.notEqual(nested.id, moved.id)
  assert.equal(nested.episode_id, 'garden-special')
  assert.equal(nested.title_id, episode.title_id)
  const provenance = store.one('SELECT * FROM file_episode_sources WHERE file_id=?', nested.id)!
  assert.equal(provenance.evidence, 'Reviewed by the household manager.')
  const title = titleDto(store, pedro, titleRow(store, pedro, episode.title_id))
  const special = title.episodes.find((e) => e.id === 'garden-special')!
  assert.equal(special.fileId, nested.id)
  assert.equal(special.position, 0.7)
  // Renaming to a different filename is classified afresh (a possible correction).
  await rename(
    join(f.shows, 'Season 1', 'Garden.Show.S01E01.mp4'),
    join(f.shows, 'Season 1', 'Garden.Show.S01E02.mp4'),
  )
  const corrected = await scanLibrary(store)
  assert.equal(outcome(corrected, 'shows').reused, 1)
  const renumbered = fileRow(store, 'Season 1/Garden.Show.S01E02.mp4')
  assert.equal(renumbered.title_id, episode.title_id)
  assert.notEqual(renumbered.episode_id, 'garden-special')
  assert.equal(
    store.all("SELECT id FROM files WHERE source='library' AND present=1 AND library_id='shows'")
      .length,
    1,
  )
})
