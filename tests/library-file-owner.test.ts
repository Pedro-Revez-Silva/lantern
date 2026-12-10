import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { refreshDownloads } from '../src/server/acquisition.ts'
import { ensureSegmentSchema } from '../src/server/episode-segments.ts'
import { ensureFileBindingSchema } from '../src/server/file-bindings.ts'
import { fileRecordOwner, protectFileRecords } from '../src/server/file-record-owner.ts'
import { handleRequest } from '../src/server/http.ts'
import { BackgroundWorker } from '../src/server/jobs.ts'
import { scanLibrary } from '../src/server/library.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import { ensureCoordinateSchema } from '../src/server/source-coordinates.ts'
import { Store } from '../src/server/store.ts'
import { ensureTitleConsolidationSchema } from '../src/server/title-consolidation.ts'
import { tvFixture } from './helpers/tv.ts'

test('Node refuses inconsistent file record ownership at startup', () => {
  assert.equal(fileRecordOwner({}), 'node')
  assert.equal(fileRecordOwner({ LANTERN_NATIVE_ROUTES: 'all' }), 'node')
  const selected = { LANTERN_NATIVE_ROUTES: 'all, library-scanning', LANTERN_DEMO: 'false' }
  assert.throws(() => fileRecordOwner(selected), /must be selected together/)
  assert.throws(
    () => fileRecordOwner({ LANTERN_FILE_RECORD_OWNER: 'lanternd' }),
    /selected together/,
  )
  assert.throws(
    () => fileRecordOwner({ ...selected, LANTERN_FILE_RECORD_OWNER: 'go' }),
    /must be node or lanternd/,
  )
  assert.throws(
    () =>
      fileRecordOwner({ ...selected, LANTERN_FILE_RECORD_OWNER: 'lanternd', LANTERN_DEMO: 'true' }),
    /requires LANTERN_DEMO=false/,
  )
  for (const demo of ['false', '0', undefined])
    assert.equal(
      fileRecordOwner({ ...selected, LANTERN_FILE_RECORD_OWNER: 'lanternd', LANTERN_DEMO: demo }),
      'lanternd',
    )
})

test('cutover fences Node SQL on shared records and keeps other connections writable', async (t) => {
  const f = await tvFixture(t, true)
  const root = join(f.root, 'movies')
  await mkdir(root)
  const media = join(root, 'Film.mp4')
  await writeFile(media, 'physical media')
  f.store.run("INSERT INTO titles (id,name,kind) VALUES ('film','Film','movie')")
  f.store.run(
    "INSERT INTO files(id,title_id,path,mime) VALUES ('file','film',?,'video/mp4')",
    media,
  )
  f.store.options.fileRecordOwner = 'lanternd'
  ensureLibrarySchema(f.store)
  ensureFileBindingSchema(f.store)
  ensureCoordinateSchema(f.store)
  ensureSegmentSchema(f.store)
  ensureTitleConsolidationSchema(f.store)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM catalogued_file_identities')?.n, 0)
  protectFileRecords(f.store)
  assert.throws(
    () => f.store.run("UPDATE files SET present=0 WHERE id='file'"),
    /owned by lanternd/,
  )
  assert.throws(() => f.store.run("DELETE FROM files WHERE id='file'"), /owned by lanternd/)
  assert.throws(
    () =>
      f.store.run(
        "INSERT OR IGNORE INTO files(id,title_id,path,mime) VALUES ('file','film',?,'video/mp4')",
        media,
      ),
    /owned by lanternd/,
  )
  assert.throws(
    () => f.store.run("UPDATE titles SET name='new' WHERE id='film'"),
    /owned by lanternd/,
  )
  const independent = new Store(f.path)
  t.after(() => independent.close())
  independent.run("UPDATE files SET present=0 WHERE id='file'")
  assert.equal(f.store.one("SELECT present FROM files WHERE id='file'")?.present, 0)
})

test('cutover leaves scheduled scan leases for Go and refuses the Node scan', async (t) => {
  const f = await tvFixture(t)
  f.store.options.fileRecordOwner = 'lanternd'
  f.store.run(
    "INSERT INTO settings VALUES ('automation',?)",
    JSON.stringify({ library: true, revision: 'scheduled', actorId: f.owner.id }),
  )
  f.store.run(
    "INSERT INTO background_jobs (id,kind,target,signature) VALUES ('pending-scan','library','default','scheduled')",
  )
  const worker = new BackgroundWorker(f.store)
  t.after(() => worker.stop())
  assert.equal(await worker.runOnce(), false)
  assert.deepEqual(
    {
      ...f.store.one<{ state: string; owner: string | null; attempts: number }>(
        "SELECT state,owner,attempts FROM background_jobs WHERE id='pending-scan'",
      ),
    },
    { state: 'queued', owner: null, attempts: 0 },
  )
  await assert.rejects(() => scanLibrary(f.store), { status: 503, message: /owned by lanternd/ })
  for (const [route, method] of [
    ['library/scan', 'POST'],
    ['manage/file-bindings/targets', 'GET'],
    ['manage/acquisition-upgrades', 'GET'],
    ['manage/combined-downloads/reviews/' + 'a'.repeat(32), 'GET'],
    ['manage/title-consolidations/preview', 'POST'],
    ['manage/combined-episodes/libraries', 'GET'],
    ['manage/episode-parts/inspect', 'POST'],
  ]) {
    const response = await handleRequest(f.store, f.request(route, method))
    assert.equal(response.status, 503, await response.clone().text())
  }
})

test('Node writers cannot reattach rows to a title absorbed by Go', async (t) => {
  const f = await tvFixture(t, true)
  f.store.options.fileRecordOwner = 'lanternd'
  ensureFileBindingSchema(f.store)
  ensureCoordinateSchema(f.store)
  ensureSegmentSchema(f.store)
  ensureTitleConsolidationSchema(f.store)
  protectFileRecords(f.store)
  const writer = new Store(f.path)
  t.after(() => writer.close())
  writer.run(
    "INSERT INTO titles (id,name,kind) VALUES ('keep','Keep','series'),('old','Old','series')",
  )
  writer.run(
    "INSERT INTO title_consolidations VALUES ('merge','keep','[\"old\"]','digest','{}','{}',?,1)",
    f.owner.id,
  )
  writer.run("INSERT INTO title_redirects VALUES ('old','keep','merge',1)")
  assert.throws(
    () => f.store.run("INSERT INTO favorites (profile_id,title_id) VALUES (?,'old')", f.owner.id),
    /consolidated/,
  )
  f.store.run("INSERT INTO favorites (profile_id,title_id) VALUES (?,'keep')", f.owner.id)
  writer.db.exec('CREATE TABLE later_extension (title_id TEXT NOT NULL)')
  assert.throws(() => f.store.run("INSERT INTO later_extension VALUES ('old')"), /consolidated/)
  f.store.run("INSERT INTO later_extension VALUES ('keep')")
})

test('Node matches the same library title and correction target under a Turkish locale', async (t) => {
  const f = await tvFixture(t, true)
  const media = join(f.root, 'movies')
  await mkdir(media)
  await writeFile(join(media, 'ISTANBUL (2022).mp4'), 'fixture')
  f.store.run("INSERT INTO titles (id,name,kind,year) VALUES ('existing','Istanbul','movie',2022)")
  const run = promisify(execFile)
  const program = `
    import { Store } from './src/server/store.ts'
    import { scanLibrary } from './src/server/library.ts'
    import { fileBindingTargets } from './src/server/file-bindings.ts'
    const store = new Store(process.argv[1], { demo: false, mediaRoot: process.argv[2] })
    await scanLibrary(store)
    const file = store.one('SELECT title_id FROM files')
    const targets = fileBindingTargets(store, { id: process.argv[3], accountId: process.argv[4], ageLimit: null }, 'ISTANBUL')
    console.log(JSON.stringify([file.title_id, targets.titles.map((title) => title.id)]))
    store.close()
  `
  const { stdout } = await run(
    process.execPath,
    ['--input-type=module', '-e', program, f.path, media, f.owner.id, f.owner.accountId],
    { env: { ...process.env, LANG: 'tr_TR.UTF-8', LC_ALL: 'tr_TR.UTF-8' } },
  )
  assert.deepEqual(JSON.parse(stdout), ['existing', ['existing']])
})

test('Node catalogue refresh leaves download proof and job rows for the file record owner', async (t) => {
  const f = await tvFixture(t)
  f.store.options.fileRecordOwner = 'lanternd'
  f.store.options.prowlarrUrl = 'http://127.0.0.1:1'
  f.store.options.prowlarrKey = 'fixture'
  f.store.options.qbittorrentUrl = 'http://127.0.0.1:1'
  f.store.options.qbittorrentUsername = 'fixture'
  f.store.options.qbittorrentPassword = 'fixture'
  f.store.options.downloadRoot = f.root
  f.store.run("INSERT INTO titles (id,name,kind) VALUES ('series','Series','series')")
  f.store.run(
    `INSERT INTO download_jobs(id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by)
      VALUES ('job','series',?,'Release',1,'Fixture','{}','validating',?)`,
    'a'.repeat(40),
    f.owner.id,
  )
  const query = "SELECT * FROM download_jobs WHERE id='job'"
  const before = f.store.one(query)
  await refreshDownloads(f.store, f.owner, ['series'])
  assert.deepEqual(f.store.one(query), before)
})
