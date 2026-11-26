import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Store, digest, id } from '../src/server/store.ts'
import {
  attachAccount,
  createAccount,
  profileDto,
  saveProgress,
  selectProfile,
} from '../src/server/domain.ts'
import { scanLibrary } from '../src/server/library.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import {
  classifySourceNumbering,
  matchDownloadedEpisode,
  seriesReleaseMatch,
} from '../src/server/series-matching.ts'
import { handleRequest } from '../src/server/http.ts'
import { confirmConsolidation, previewConsolidation } from '../src/server/title-consolidation.ts'

const run = promisify(execFile)

const ORDINARY: [string, number, number][] = [
  ['Pioneers - S01E01 - Pilot WEBDL-1080p', 1, 1],
  ['Pioneers - S01E01 - Episode 1 WEBDL-1080p', 1, 1],
  ['Pioneers - S01E02 - Echoes Bluray-720p', 1, 2],
  ['Pioneers - S01E03 - Endgame HDTV-720p', 1, 3],
  ['Pioneers - S01E04 - E-Day HDTV-720p', 1, 4],
  ['Pioneers - S01E05 - Eleven HDTV-720p', 1, 5],
  ['Pioneers - 1x02 - Echoes HDTV-720p', 1, 2],
  ['Pioneers.S01E01.Episode.1.720p.WEB', 1, 1],
  ['Pioneers - S01E01 - The 2 Rivers HDTV-720p', 1, 1],
  ['Show S01E01 - E.T.', 1, 1],
  ['Show S01E01 - eChoEs', 1, 1],
  ['Show s01e01 - eNDGAME', 1, 1],
  ['Show S01E01 - E (Part 2)', 1, 1],
  ['Show S01E01 - \u00c9lan 2', 1, 1],
  ['Show S01E01 24 Hours', 1, 1],
]

const PROTECTED = [
  'Pioneers - S01E01E02 - Pilot',
  'Pioneers - S01E01-E02 - Pilot',
  'Pioneers - S01E01 - E02 - Pilot',
  'Pioneers - S01E01 -E02 - Pilot',
  'Pioneers - S01E01 - E2',
  'Pioneers - S01E01-02 - Pilot',
  'Pioneers - S01E01 - 02 - Pilot',
  'Pioneers - S01E01 - 24 Hours',
  'Pioneers - S01E01 - S01E02',
  'Pioneers - S01E01 - 1x02',
  'Pioneers - S01E01 - 2026-10-26',
  'Show.S01E01E02',
  'Show.S01E01-E02',
  'Show.S01E01-02',
  'Show.S01E01.S02E01',
  'Show S01E01 - E 02',
  'Show S01E01 - E.02',
  'Show S01E01 - E_02',
  'Show S01E01 - E-02',
  'Show S01E01 - e 02-03',
  'Show S01E01 - E[02]',
  'Show S01E01 - E(02)',
  'Show S01E01 - E\u201302',
  'Show S01E01 - E\u201402',
  'Show S01E01 \u2013 E02',
  'Show S01E01 \u2014 E02',
  'Show S01E01 [E02]',
  'Show S01E01\t- E02',
  'Show 1x01 - E 02',
  'Show S01E01 S01-S02',
  'Show S01E01 - Echoes S01-S02',
  'Show S01E01 - Endgame S02-S03',
  'Show S01E01 - Pilot Season 2',
  'Show S01E01 - E    02',
  'Show S01E01 - E [  02',
  'Show S01E01 - E ... 02',
  'Show S01E01 - E\t\t02',
  'Show S01E01 - E(((02',
  'Show S01E01 -   ( 02 )',
  'Show S01E01 \u2010 02',
  'Show S01E01 - \uff10\uff12',
]

test('ordinary episode titles after one marker are episodes, while combined, multi-marker and mixed names stay protected', () => {
  for (const [name, season, number] of ORDINARY)
    assert.deepEqual(classifySourceNumbering(name), { kind: 'episode', season, number }, name)
  for (const name of PROTECTED) assert.equal(classifySourceNumbering(name).kind, 'unknown', name)
})

test('release and download matching never auto-accept a separated second episode or extra seasons beside an ordinary title', () => {
  const episode = { id: 'show-s1e1', title_id: 'show', season: 1, number: 1 }
  const source = {
    id: 'source',
    title_id: 'show',
    mode: 'native',
    revision: 'r1',
    name: 'Native',
    release_group: '',
  }
  const store = {
    one(sql: string) {
      if (sql === 'SELECT name FROM titles WHERE id=?') return { name: 'Show' }
      if (sql.startsWith('SELECT * FROM episodes WHERE title_id=?')) return episode
      return undefined
    },
    all(sql: string) {
      return sql.includes('FROM series_sources') ? [source] : []
    },
  } as unknown as Store
  const outcome = (title: string) => {
    const release = { title, indexerId: 7 }
    return [
      seriesReleaseMatch(store, 'show', release, [1]).automatic,
      matchDownloadedEpisode(store, 'show', release, `${title}.mkv`).episodeId,
    ]
  }
  assert.deepEqual(outcome('Show S01E01 - Echoes'), [true, 'show-s1e1'])
  for (const title of [
    'Show S01E01 - E 02',
    'Show S01E01 - E-02',
    'Show S01E01 - Endgame S02-S03',
    'Show S01E01 \u2013 E02',
    'Show S01E01 - E    02',
    'Show S01E01 - E [  02',
    'Show S01E01 - E ... 02',
    'Show S01E01 -   ( 02 )',
  ])
    assert.deepEqual(outcome(title), [false, null], title)
})

async function fixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await realpath(await mkdtemp(join(base, 'episode-titles-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const shows = join(root, 'shows')
  const films = join(root, 'films')
  await mkdir(shows)
  await mkdir(films)
  await mkdir(join(root, 'downloads'))
  const store = new Store(join(root, 'lantern.sqlite'), {
    downloadRoot: join(root, 'downloads'),
    playbackCacheRoot: join(root, 'playback-cache'),
    iptvCacheRoot: join(root, 'live-cache'),
    recordingsRoot: join(root, 'recordings'),
    libraries: JSON.stringify([
      { id: 'shows', name: 'Shows', path: shows, kind: 'series' },
      { id: 'films', name: 'Films', path: films, kind: 'movies' },
    ]),
  } as never)
  t.after(() => store.close())
  ensureLibrarySchema(store)
  const account = await createAccount(store, 'owner', 'fixture owner password', 'Pedro')
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string
  const profile = () =>
    profileDto(
      store.one(
        `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
         FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
        owner,
      )!,
    )
  store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES ('pioneers','Pioneers','series',2020,12,'{}')",
  )
  store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('pioneers',1,'Season 1',5,1)",
  )
  for (let n = 1; n <= 5; n++)
    store.run(
      "INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,'pioneers',1,?,?)",
      `pioneers-s1e${n}`,
      n,
      `Episode ${n}`,
    )
  const place = async (library: 'shows' | 'films', relative: string) => {
    const path = join(library === 'shows' ? shows : films, relative)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `synthetic ${relative}`)
    const info = await stat(path, { bigint: true })
    store.run(
      `INSERT INTO library_probes (path,library_id,device,inode,size,mtime,ok,duration,resolution,probed_at)
       VALUES (?,?,?,?,?,?,1,?,?,?)`,
      path,
      library,
      String(info.dev),
      String(info.ino),
      String(info.size),
      String(info.mtimeNs),
      600,
      '720p',
      1,
    )
    return path
  }
  const bind = (path: string, titleId: string, episodeId: string | null) => {
    const fileId = `file-${digest(path).slice(0, 24)}`
    store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id) VALUES (?,?,?,?,'video/x-matroska',600,'720p',1,'library',?)",
      fileId,
      titleId,
      episodeId,
      path,
      path.startsWith(shows) ? 'shows' : 'films',
    )
    return fileId
  }
  const files = () =>
    store
      .all(
        'SELECT f.id,f.title_id,f.episode_id,f.present,t.name FROM files f JOIN titles t ON t.id=f.title_id ORDER BY f.path',
      )
      .map((r) => ({ ...r }))
  const titles = () =>
    store
      .all('SELECT name,kind,year FROM titles ORDER BY name,kind,year')
      .map((r) => `${r.name}|${r.kind}|${r.year}`)
  return { root, shows, films, store, owner, profile, place, bind, files, titles }
}

const SONARR_DEFAULT = [
  ['Pioneers - S01E01 - Episode 1 WEBDL-1080p.mkv', 'pioneers-s1e1'],
  ['Pioneers - S01E02 - Echoes WEBDL-1080p.mkv', 'pioneers-s1e2'],
  ['Pioneers - S01E03 - Endgame WEBDL-1080p.mkv', 'pioneers-s1e3'],
  ['Pioneers - S01E04 - Pilot WEBDL-1080p.mkv', 'pioneers-s1e4'],
] as const

test('a scan binds Sonarr default names to the native series and its episodes, and a rescan keeps every id and saved position', async (t) => {
  const f = await fixture(t)
  for (const [name] of SONARR_DEFAULT) await f.place('shows', `Pioneers/Season 01/${name}`)
  await scanLibrary(f.store)
  const first = f.files()
  assert.deepEqual(
    first.map((r) => [r.title_id, r.episode_id, r.present]),
    SONARR_DEFAULT.map(([, episode]) => ['pioneers', episode, 1]),
  )
  assert.deepEqual(
    f.titles().filter((x) => x.startsWith('Pioneers')),
    ['Pioneers|series|2020'],
  )
  saveProgress(f.store, f.profile(), 'pioneers', 'pioneers-s1e2', 120, 600, false)
  const progress = () =>
    f.store
      .all("SELECT item_id,position FROM progress WHERE title_id='pioneers'")
      .map((r) => ({ ...r }))
  const saved = progress()
  assert.equal(saved.length, 1)
  await scanLibrary(f.store)
  assert.deepEqual(f.files(), first)
  assert.deepEqual(progress(), saved)
})

test('a rescan keeps a known file whose ordinary title starts with E, instead of refusing the library', async (t) => {
  const f = await fixture(t)
  const path = await f.place(
    'shows',
    'Pioneers/Season 01/Pioneers - S01E01 - Episode 1 WEBDL-1080p.mkv',
  )
  const fileId = f.bind(path, 'pioneers', 'pioneers-s1e1')
  await scanLibrary(f.store)
  assert.deepEqual(
    f.files().map((r) => [r.id, r.title_id, r.episode_id, r.present]),
    [[fileId, 'pioneers', 'pioneers-s1e1', 1]],
  )
})

test('genuinely combined names stay deferred, and a known combined file still refuses the scan', async (t) => {
  const f = await fixture(t)
  await f.place('shows', 'Pioneers/Season 01/Pioneers - S01E01-E02 - Pilot WEBDL-1080p.mkv')
  await f.place('shows', 'Pioneers/Season 01/Pioneers - S01E03 - E04 - Endgame WEBDL-1080p.mkv')
  await f.place('shows', 'Pioneers/Season 01/Pioneers - S01E05 - Eleven WEBDL-1080p.mkv')
  await scanLibrary(f.store)
  assert.deepEqual(
    f.files().map((r) => [r.title_id, r.episode_id]),
    [['pioneers', 'pioneers-s1e5']],
  )
  const known = await f.place(
    'shows',
    'Pioneers/Season 01/Pioneers - S01E01E02 - Pilot WEBDL-1080p.mkv',
  )
  f.bind(known, 'pioneers', 'pioneers-s1e1')
  await assert.rejects(
    scanLibrary(f.store),
    /Combined or ambiguous episode files need explicit segment review/,
  )
})

test('existing conflicting records are never silently rebound or merged, and duplicate native titles still refuse', async (t) => {
  const legacy = (f: Awaited<ReturnType<typeof fixture>>) => {
    f.store.run(
      "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES ('legacy-dash','Pioneers -','series',0,NULL,'{}')",
    )
    for (const n of [1, 2])
      f.store.run(
        "INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,'legacy-dash',1,?,?)",
        `legacy-dash-s1e${n}`,
        n,
        `Episode ${n}`,
      )
  }
  await t.test(
    'an older dash-named title beside the native series keeps receiving its dash-named files, unchanged',
    async (st) => {
      const f = await fixture(st)
      legacy(f)
      const path = await f.place(
        'shows',
        'Pioneers/Season 01/Pioneers - S01E01 - Episode 1 WEBDL-1080p.mkv',
      )
      const fileId = f.bind(path, 'legacy-dash', 'legacy-dash-s1e1')
      saveProgress(f.store, f.profile(), 'legacy-dash', 'legacy-dash-s1e1', 90, 600, false)
      await f.place('shows', 'Pioneers/Season 01/Pioneers - S01E02 - Echoes WEBDL-1080p.mkv')
      await scanLibrary(f.store)
      assert.deepEqual(
        f.files().map((r) => [r.id === fileId ? 'known' : 'new', r.title_id, r.episode_id]),
        [
          ['known', 'legacy-dash', 'legacy-dash-s1e1'],
          ['new', 'legacy-dash', 'legacy-dash-s1e2'],
        ],
      )
      assert.deepEqual(
        f.store.all('SELECT title_id,item_id,position FROM progress').map((r) => ({ ...r })),
        [{ title_id: 'legacy-dash', item_id: 'legacy-dash-s1e1', position: 90 }],
      )
      assert.deepEqual(
        f.titles().filter((x) => x.startsWith('Pioneers')),
        ['Pioneers|series|2020', 'Pioneers -|series|0'],
      )
    },
  )
  await t.test(
    'after a real consolidation, new dash-named files follow the survivor instead of the absorbed title',
    async (st) => {
      const f = await fixture(st)
      f.store.run(
        "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES ('legacy-dash','Pioneers -','series',0,NULL,'{}')",
      )
      f.store.run(
        "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('legacy-dash-s2e1','legacy-dash',2,1,'Frontier')",
      )
      const old = await f.place(
        'shows',
        'Pioneers/Season 02/Pioneers - S02E01 - Frontier WEBDL-1080p.mkv',
      )
      const oldId = f.bind(old, 'legacy-dash', 'legacy-dash-s2e1')
      const plan = previewConsolidation(f.store, {
        survivorId: 'pioneers',
        absorbedIds: ['legacy-dash'],
      })
      assert.deepEqual(plan.conflicts, [])
      confirmConsolidation(f.store, f.profile, {
        survivorId: 'pioneers',
        absorbedIds: ['legacy-dash'],
        digest: plan.digest,
        acknowledge: true,
      })
      await f.place('shows', 'Pioneers/Season 01/Pioneers - S01E03 - Endgame WEBDL-1080p.mkv')
      await scanLibrary(f.store)
      const rows = f.files()
      assert.deepEqual(
        rows.map((r) => [r.id === oldId ? 'moved' : 'new', r.title_id, r.episode_id]),
        [
          ['new', 'pioneers', 'pioneers-s1e3'],
          ['moved', 'pioneers', 'legacy-dash-s2e1'],
        ],
      )
      assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='legacy-dash'")!.n, 0)
    },
  )
  await t.test(
    'two titles with the selected dash spelling refuse the scan and never fall through to the trimmed spelling',
    async (st) => {
      const f = await fixture(st)
      for (const id of ['legacy-a', 'legacy-b'])
        f.store.run(
          "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Pioneers -','series',0,NULL,'{}')",
          id,
        )
      await f.place('shows', 'Pioneers/Season 01/Pioneers - S01E02 - Echoes WEBDL-1080p.mkv')
      await assert.rejects(scanLibrary(f.store), /Ambiguous library match for Pioneers -\./)
      assert.deepEqual(f.files(), [])
    },
  )
  await t.test(
    'an absorbed dash-named title is never a competing literal target beside a live one',
    async (st) => {
      const f = await fixture(st)
      for (const id of ['absorbed-dash', 'live-dash'])
        f.store.run(
          "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Pioneers -','series',0,NULL,'{}')",
          id,
        )
      f.store.run(
        "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('absorbed-dash-s3e1','absorbed-dash',3,1,'Elsewhere')",
      )
      const plan = previewConsolidation(f.store, {
        survivorId: 'pioneers',
        absorbedIds: ['absorbed-dash'],
      })
      assert.deepEqual(plan.conflicts, [])
      confirmConsolidation(f.store, f.profile, {
        survivorId: 'pioneers',
        absorbedIds: ['absorbed-dash'],
        digest: plan.digest,
        acknowledge: true,
      })
      await f.place('shows', 'Pioneers/Season 01/Pioneers - S01E02 - Echoes WEBDL-1080p.mkv')
      await scanLibrary(f.store)
      assert.deepEqual(
        f.files().map((r) => r.title_id),
        ['live-dash'],
      )
    },
  )
  await t.test(
    'a hyphen attached to a name never joins a different series even when only that series exists',
    async (st) => {
      const f = await fixture(st)
      f.store.run(
        "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES ('signal','Signal','series',0,NULL,'{}')",
      )
      await f.place('shows', 'Signal-/Season 01/Signal- S01E01 - Pilot WEBDL-1080p.mkv')
      await scanLibrary(f.store)
      const rows = f.files()
      assert.equal(rows.length, 1)
      assert.notEqual(rows[0].title_id, 'signal')
      assert.equal(rows[0].name, 'Signal-')
    },
  )
  await t.test('an old dash-named title alone keeps receiving its files', async (st) => {
    const f = await fixture(st)
    f.store.run("DELETE FROM episodes WHERE title_id='pioneers'")
    f.store.run("DELETE FROM title_seasons WHERE title_id='pioneers'")
    f.store.run("DELETE FROM titles WHERE id='pioneers'")
    legacy(f)
    await f.place('shows', 'Pioneers/Season 01/Pioneers - S01E02 - Echoes WEBDL-1080p.mkv')
    await scanLibrary(f.store)
    assert.deepEqual(
      f.files().map((r) => [r.title_id, r.episode_id]),
      [['legacy-dash', 'legacy-dash-s1e2']],
    )
    assert.deepEqual(
      f.titles().filter((x) => x.startsWith('Pioneers')),
      ['Pioneers -|series|0'],
    )
  })
  await t.test('a hyphen that belongs to the series name is kept', async (st) => {
    const f = await fixture(st)
    for (const [titleId, name] of [
      ['signal', 'Signal'],
      ['signal-dash', 'Signal-'],
    ]) {
      f.store.run(
        "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,?,'series',0,NULL,'{}')",
        titleId,
        name,
      )
      for (const n of [1, 2])
        f.store.run(
          'INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,1,?,?)',
          `${titleId}-s1e${n}`,
          titleId,
          n,
          `Episode ${n}`,
        )
    }
    await f.place('shows', 'Signal-/Season 01/Signal- S01E01 - Pilot WEBDL-1080p.mkv')
    await f.place('shows', 'Signal/Season 01/Signal - S01E02 - Echoes WEBDL-1080p.mkv')
    await scanLibrary(f.store)
    assert.deepEqual(
      f.files().map((r) => [r.title_id, r.episode_id]),
      [
        ['signal-dash', 'signal-dash-s1e1'],
        ['signal', 'signal-s1e2'],
      ],
    )
  })
  await t.test('two native series with the same name refuse the scan', async (st) => {
    const f = await fixture(st)
    f.store.run(
      "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES ('pioneers-2','Pioneers','series',2021,12,'{}')",
    )
    await f.place('shows', 'Pioneers/Season 01/Pioneers - S01E01 - Pilot WEBDL-1080p.mkv')
    await assert.rejects(scanLibrary(f.store), /Ambiguous library match for Pioneers/)
  })
})

test('film names are catalogued exactly as before', async (t) => {
  const f = await fixture(t)
  for (const name of [
    'Heat (1995).mkv',
    'Heat.1995.1080p.BluRay.mkv',
    'Arrival - 2016 - Bluray-1080p.mkv',
    'Sintel.mkv',
    'Tears of Steel - Bluray.mkv',
  ])
    await f.place('films', name)
  await scanLibrary(f.store)
  assert.deepEqual(
    f.titles().filter((x) => x.endsWith('|movie|1995') || /\|movie\|/.test(x)),
    [
      'Arrival -|movie|2016',
      'Heat|movie|1995',
      'Sintel|movie|0',
      'Tears of Steel - Bluray|movie|0',
    ],
  )
})

test('a real Sonarr-named episode scans, plays, saves its position and keeps it across a rescan', async (t) => {
  const f = await fixture(t)
  const path = join(f.shows, 'Pioneers/Season 01/Pioneers - S01E02 - Echoes WEBDL-720p.mkv')
  await mkdir(dirname(path), { recursive: true })
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=1280x720:d=0.5',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=stereo',
    '-t',
    '0.5',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    '-c:a',
    'aac',
    '-metadata:s:a:0',
    'language=eng',
    '-y',
    path,
  ])
  await scanLibrary(f.store)
  const file = f.store.one("SELECT * FROM files WHERE title_id='pioneers'")!
  assert.equal(file.episode_id, 'pioneers-s1e2')
  const raw = id() + id()
  f.store.run(
    'INSERT INTO devices (token,expires_at) VALUES (?,?)',
    digest(raw),
    Date.now() + 86400000,
  )
  attachAccount(
    f.store,
    digest(raw),
    f.store.one('SELECT account_id FROM profiles WHERE id=?', f.owner)!.account_id,
  )
  await selectProfile(f.store, digest(raw), f.owner)
  const call = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(
      f.store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': f.owner,
          'Content-Type': 'application/json',
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const stream = await call(`stream/${file.id}`)
  assert.equal(stream.status, 200)
  await stream.body?.cancel()
  const saved = await call('media-versions/pioneers/progress', 'POST', {
    itemId: 'pioneers-s1e2',
    fileId: file.id,
    position: 0.25,
    duration: 0.5,
    completed: false,
  })
  assert.equal(saved.status, 200, await saved.text())
  await scanLibrary(f.store)
  const again = f.store.one("SELECT * FROM files WHERE title_id='pioneers'")!
  assert.deepEqual([again.id, again.episode_id, again.present], [file.id, 'pioneers-s1e2', 1])
  const versions = await call('media-versions/pioneers?episode=pioneers-s1e2')
  const body = await versions.json()
  assert.equal(body.versions[0].fileId, file.id)
  assert.equal(body.versions[0].resume.position, 0.25)
})
