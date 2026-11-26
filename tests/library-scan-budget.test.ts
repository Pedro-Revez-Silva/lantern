import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, seedDemo, id, digest, HttpError } from '../src/server/store.ts'
import { active, attachAccount, selectProfile, saveProgress } from '../src/server/domain.ts'
import { libraryStatus, scanLibrary } from '../src/server/library.ts'
import {
  ensureLibrarySchema,
  libraryScanRequest,
  type LibraryStoreOptions,
} from '../src/server/library-sources.ts'
import {
  invalidLibraryScanBudgetMessage,
  libraryScanBudgetLimits,
  resolveLibraryScanBudget,
} from '../src/server/library-scan-budget.ts'
import { withExecution } from '../src/server/execution.ts'

const run = promisify(execFile)

async function scratch(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await realpath(await mkdtemp(join(base, 'scan-budget-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

/** Two movie libraries; `films` is the one whose size is varied. */
async function layout(t: TestContext) {
  const root = await scratch(t)
  const films = join(root, 'films'),
    extra = join(root, 'extra')
  await mkdir(films)
  await mkdir(extra)
  const options: LibraryStoreOptions = {
    demo: true,
    downloadRoot: join(root, 'downloads'),
    playbackCacheRoot: join(root, 'playback-cache'),
    iptvCacheRoot: join(root, 'live-cache'),
    recordingsRoot: join(root, 'recordings'),
    libraries: JSON.stringify([
      { id: 'films', name: 'Films', path: films, kind: 'movies' },
      { id: 'extra', name: 'Extra', path: extra, kind: 'movies' },
    ]),
  }
  await mkdir(options.downloadRoot!)
  return { root, films, extra, options, database: join(root, 'lantern.sqlite') }
}

async function open(
  database: string,
  options: LibraryStoreOptions,
  libraryScanMaxFiles?: number | string,
) {
  const store = new Store(database, {
    ...options,
    ...(libraryScanMaxFiles === undefined ? {} : { libraryScanMaxFiles }),
  } as LibraryStoreOptions)
  await seedDemo(store)
  ensureLibrarySchema(store)
  return store
}

const filmName = (n: number) => `Budget Film ${String(n).padStart(5, '0')} (2001).mp4`

/**
 * Small non-media files plus a matching cached ffprobe result per file, so the
 * production scanner reuses the probe (as on an incremental rescan) instead of
 * spawning ffprobe for hundreds of synthetic files.
 */
async function addFilms(store: Store, library: string, folder: string, from: number, to: number) {
  const paths: string[] = []
  for (let n = from; n <= to; n++) {
    const path = join(folder, filmName(n))
    await writeFile(path, `synthetic ${n}`)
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
      '240p',
      1,
    )
    paths.push(path)
  }
  return paths
}

/** Every catalogue/presence/identity/probe/history table, excluding scan status and claims. */
function catalogue(store: Store) {
  const excluded = new Set(['library_sources', 'media_claims', 'media_claim_resources'])
  const tables = store
    .all(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .map((row) => row.name as string)
    .filter((name) => !excluded.has(name))
  return Object.fromEntries(
    tables.map((name) => [name, store.all(`SELECT * FROM "${name}" ORDER BY rowid`)]),
  )
}

/** Same rows as the snapshot; tables a scan's schema setup created since stay empty. */
function assertUnchanged(store: Store, snapshot: ReturnType<typeof catalogue>) {
  const now = catalogue(store)
  for (const [name, rows] of Object.entries(now))
    if (!(name in snapshot)) assert.deepEqual(rows, [], `${name} stays empty`)
  assert.deepEqual(
    Object.fromEntries(Object.keys(snapshot).map((name) => [name, now[name]])),
    snapshot,
  )
}

const present = (store: Store, library: string) =>
  store
    .all(
      "SELECT path FROM files WHERE source='library' AND present=1 AND library_id=? ORDER BY path",
      library,
    )
    .map((row) => row.path as string)

async function rejection(promise: Promise<unknown>) {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`)
    return error
  }
  assert.fail('Expected the scan to be refused.')
}

test('budget resolver accepts only whole numbers 1..50000, defaulting unset or blank to 500', () => {
  assert.deepEqual(libraryScanBudgetLimits, { defaultFiles: 500, minFiles: 1, maxFiles: 50000 })
  for (const [raw, expected] of [
    [undefined, 500],
    [null, 500],
    ['', 500],
    ['   ', 500],
    ['1', 1],
    ['500', 500],
    [' 20000 ', 20000],
    ['50000', 50000],
    [1, 1],
    [20000, 20000],
    [50000, 50000],
  ] as const)
    assert.deepEqual(
      resolveLibraryScanBudget(raw),
      { maxFiles: expected, error: null },
      String(raw),
    )
  for (const raw of [
    '0',
    '00',
    '-1',
    '+5',
    '0500',
    '1.5',
    '20000.0',
    '1e3',
    '0x10',
    '50001',
    '999999',
    '12abc',
    'abc',
    'NaN',
    'Infinity',
    'unlimited',
    '1 000',
    0,
    -1,
    1.5,
    50001,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 2,
    true,
    {},
    [],
    BigInt(1000),
  ]) {
    const resolved = resolveLibraryScanBudget(raw)
    assert.equal(resolved.maxFiles, null, String(raw))
    assert.equal(resolved.error, invalidLibraryScanBudgetMessage)
  }
})

test('over-budget library is refused under the default, keeps every row, and an explicit budget accepts it with identities and history intact', async (t) => {
  const f = await layout(t)
  const first = await open(f.database, f.options)
  const original = await addFilms(first, 'films', f.films, 1, 3)
  const initial = await scanLibrary(first, { libraryId: 'films' })
  assert.equal(initial.libraries[0].state, 'ready')
  assert.equal(initial.libraries[0].files, 3)
  assert.equal(initial.libraries[0].probed, 0, 'the cached probes are reused')
  const ids = Object.fromEntries(
    original.map((path) => [
      path,
      first.one('SELECT id,title_id FROM files WHERE path=?', path) as {
        id: string
        title_id: string
      },
    ]),
  )
  const device = digest(id() + id())
  first.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(first, device, 'demo-household')
  await selectProfile(first, device, 'pedro')
  const profile = active(first, device)
  const watched = ids[original[0]]
  saveProgress(first, profile, watched.title_id, watched.title_id, 42, 600, false)

  // Grow the library past the default: 501 eligible files.
  await addFilms(first, 'films', f.films, 4, 501)
  const before = catalogue(first)
  const refused = await rejection(scanLibrary(first, { libraryId: 'films' }))
  assert.equal(refused.status, 400)
  assert.match(refused.message, /Films has more than 500 video files/)
  assert.match(refused.message, /LANTERN_SCAN_MAX_FILES/)
  assert.ok(!refused.message.includes(f.root), 'the refusal never names folders')
  assert.deepEqual(catalogue(first), before, 'no catalogue, presence, probe or history change')
  assert.equal(present(first, 'films').length, 3)
  const status = libraryStatus(first).libraries.find((l) => l.id === 'films')!
  assert.equal(status.state, 'failed')
  first.close()

  // Operator restarts with an explicit higher budget (the raw env representation).
  const raised = await open(f.database, f.options, '20000')
  t.after(() => raised.close())
  const accepted = await scanLibrary(raised, { libraryId: 'films' })
  assert.equal(accepted.libraries[0].state, 'ready')
  assert.equal(accepted.libraries[0].files, 501)
  assert.equal(accepted.libraries[0].probed, 0)
  assert.equal(accepted.libraries[0].reused, 501)
  assert.equal(accepted.libraries[0].missing, 0)
  assert.equal(present(raised, 'films').length, 501)
  for (const path of original)
    assert.deepEqual(raised.one('SELECT id,title_id FROM files WHERE path=?', path), ids[path])
  assert.equal(
    raised.one(
      'SELECT position FROM progress WHERE profile_id=? AND title_id=?',
      profile.id,
      watched.title_id,
    )!.position,
    42,
  )
})

test('exact budget passes, one over refuses without partial presence changes, other libraries stay independent', async (t) => {
  const f = await layout(t)
  const store = await open(f.database, f.options, 20)
  t.after(() => store.close())
  const films = await addFilms(store, 'films', f.films, 1, 20)
  await addFilms(store, 'extra', f.extra, 101, 102)
  const exact = await scanLibrary(store)
  assert.deepEqual(
    exact.libraries.map((l) => [l.id, l.state, l.files]),
    [
      ['films', 'ready', 20],
      ['extra', 'ready', 2],
    ],
  )

  // One file disappears and two arrive: 21 eligible files, one over the budget.
  await unlink(films[0])
  await addFilms(store, 'films', f.films, 21, 22)
  const extraFile = (await addFilms(store, 'extra', f.extra, 103, 103))[0]
  const filmsBefore = catalogue(store).files.filter((row: any) => row.library_id === 'films')
  const err = await rejection(scanLibrary(store))
  assert.equal(err.status, 409)
  assert.match(err.message, /Films: Films has more than 20 video files/)
  assert.match(err.message, /The other libraries were scanned/)
  // Nothing of Films changed: the vanished file is still present, the new ones are absent.
  assert.deepEqual(
    catalogue(store).files.filter((row: any) => row.library_id === 'films'),
    filmsBefore,
  )
  assert.ok(present(store, 'films').includes(films[0]))
  assert.ok(!store.one('SELECT 1 FROM files WHERE path=?', join(f.films, filmName(21))))
  // The independent library committed its own new file.
  assert.ok(present(store, 'extra').includes(extraFile))

  // A smaller budget refuses too; a budget matching the new size accepts it.
  for (const smaller of [1, 5]) {
    const snapshot = catalogue(store)
    store.options.libraryScanMaxFiles = smaller
    const small = await rejection(scanLibrary(store, { libraryId: 'films' }))
    assert.match(small.message, new RegExp(`more than ${smaller} video files`))
    assert.deepEqual(catalogue(store), snapshot)
  }
  store.options.libraryScanMaxFiles = 21
  const larger = await scanLibrary(store, { libraryId: 'films' })
  assert.equal(larger.libraries[0].files, 21)
  assert.equal(larger.libraries[0].missing, 1)
  assert.ok(!present(store, 'films').includes(films[0]))
  assert.equal(present(store, 'films').length, 21)
})

test('invalid explicit budgets refuse every scan before any work; requests cannot override the budget', async (t) => {
  const f = await layout(t)
  const store = await open(f.database, f.options, 10)
  t.after(() => store.close())
  await addFilms(store, 'films', f.films, 1, 3)
  await addFilms(store, 'extra', f.extra, 101, 101)
  const snapshot = catalogue(store)
  const statusBefore = store.all('SELECT * FROM library_sources ORDER BY id')
  for (const invalid of [
    '0',
    '-5',
    '2.5',
    '1e4',
    'NaN',
    'Infinity',
    '50001',
    'lots',
    0,
    1.5,
    50001,
    Number.NaN,
  ]) {
    store.options.libraryScanMaxFiles = invalid
    for (const options of [{}, { libraryId: 'films' }]) {
      const err = await rejection(scanLibrary(store, options))
      assert.equal(err.status, 409)
      assert.equal(err.message, invalidLibraryScanBudgetMessage)
    }
    assert.deepEqual(catalogue(store), snapshot, String(invalid))
    assert.deepEqual(store.all('SELECT * FROM library_sources ORDER BY id'), statusBefore)
  }
  // A scan request carries no budget: the strict schema rejects it, and a stray
  // option on the server call does not lift the configured bound.
  assert.equal(libraryScanRequest.safeParse({ libraryScanMaxFiles: 50000 }).success, false)
  assert.equal(libraryScanRequest.safeParse({ library: 'films', maxFiles: 50000 }).success, false)
  store.options.libraryScanMaxFiles = 2
  const bounded = await rejection(
    scanLibrary(store, { libraryId: 'films', libraryScanMaxFiles: 50000 } as never),
  )
  assert.match(bounded.message, /more than 2 video files/)
  // Valid control on the same files.
  store.options.libraryScanMaxFiles = '3'
  const ok = await scanLibrary(store)
  assert.deepEqual(
    ok.libraries.map((l) => [l.id, l.state, l.files]),
    [
      ['films', 'ready', 3],
      ['extra', 'ready', 1],
    ],
  )
})

test('a long discovery walk stops at the next directory once ownership is lost', async (t) => {
  const f = await layout(t)
  const store = await open(f.database, f.options, 10)
  t.after(() => store.close())
  for (let n = 1; n <= 30; n++) {
    const folder = join(f.films, `Folder ${String(n).padStart(2, '0')}`)
    await mkdir(folder)
    await addFilms(store, 'films', folder, n, n)
  }
  const snapshot = catalogue(store)
  let calls = 0
  const controller = new AbortController()
  // Interruption wins over the over-budget refusal the full walk would reach.
  await assert.rejects(
    withExecution(
      {
        signal: controller.signal,
        checkpoint: () => {
          if (++calls > 3) throw new Error('lease lost')
        },
        linkDownload: () => {},
      },
      () => scanLibrary(store, { libraryId: 'films' }),
    ),
    /lease lost/,
  )
  assertUnchanged(store, snapshot)
  assert.equal(libraryStatus(store).libraries.find((l) => l.id === 'films')!.state, 'interrupted')
})

test('production startup wires LANTERN_SCAN_MAX_FILES into the Store and its scans', async (t) => {
  const f = await layout(t)
  await writeFile(join(f.films, filmName(1)), 'synthetic 1')
  await writeFile(join(f.films, filmName(2)), 'synthetic 2')
  await writeFile(join(f.films, filmName(3)), 'synthetic 3')
  const child = `
    const { getStore } = await import(${JSON.stringify(resolve('src/server/http.ts'))})
    const { libraryScanBudget } = await import(${JSON.stringify(resolve('src/server/library-scan-budget.ts'))})
    const { scanLibrary } = await import(${JSON.stringify(resolve('src/server/library.ts'))})
    const store = await getStore()
    let scan
    try {
      const result = await scanLibrary(store, { libraryId: 'films' })
      scan = { ok: true, files: result.libraries[0].files }
    } catch (error) {
      scan = { ok: false, status: error.status, message: error.message }
    }
    const raw = store.options.libraryScanMaxFiles
    process.stdout.write(JSON.stringify({ raw: raw ?? null, budget: libraryScanBudget(store), scan }))
    store.close()
    process.exit(0)
  `
  const startup = async (value: string | undefined, database: string) => {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      LANTERN_DEMO: 'false',
      LANTERN_DB: join(f.root, database),
      LANTERN_LIBRARIES: JSON.stringify([
        { id: 'films', name: 'Films', path: f.films, kind: 'movies' },
      ]),
      LANTERN_DOWNLOAD_ROOT: f.options.downloadRoot!,
      LANTERN_PLAYBACK_CACHE_ROOT: f.options.playbackCacheRoot!,
      LANTERN_IPTV_CACHE_ROOT: f.options.iptvCacheRoot!,
      LANTERN_RECORDINGS_ROOT: f.options.recordingsRoot!,
    }
    if (value !== undefined) env.LANTERN_SCAN_MAX_FILES = value
    const { stdout } = await run(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', child],
      { cwd: resolve('.'), env, timeout: 60000 },
    )
    return JSON.parse(stdout)
  }
  const unset = await startup(undefined, 'unset.sqlite')
  assert.equal(unset.raw, null)
  assert.deepEqual(unset.budget, { maxFiles: 500, error: null })
  const tight = await startup('2', 'tight.sqlite')
  assert.equal(tight.raw, '2')
  assert.equal(tight.scan.ok, false)
  assert.equal(tight.scan.status, 400)
  assert.match(tight.scan.message, /more than 2 video files/)
  const junk = await startup('lots', 'junk.sqlite')
  assert.equal(junk.budget.maxFiles, null)
  assert.deepEqual(junk.scan, { ok: false, status: 409, message: invalidLibraryScanBudgetMessage })
  const exact = await startup('3', 'exact.sqlite')
  assert.deepEqual(exact.budget, { maxFiles: 3, error: null })
  assert.deepEqual(exact.scan, { ok: true, files: 3 })
})
