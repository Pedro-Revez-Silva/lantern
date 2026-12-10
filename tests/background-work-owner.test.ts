import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  acquisitionOwnedByGo,
  arrOwnedByGo,
  checkLanterndBackgroundStartup,
  checkNodeFileBackgroundStartup,
  lockNodeBackgroundWork,
  requireNodeBackgroundWork,
  requireNodeFileBackgroundWork,
  upgradesOwnedByGo,
} from '../src/server/background-work-owner.ts'
import { checkNodeFileRecordRoute } from '../src/server/file-record-owner.ts'
import { BackgroundWorker, startBackgroundJobs } from '../src/server/jobs.ts'
import { Store } from '../src/server/store.ts'

test('the production Node worker accepts an explicit follower selection outside demo', () => {
  assert.doesNotThrow(() => requireNodeBackgroundWork({}))
  assert.doesNotThrow(() =>
    requireNodeBackgroundWork({
      LANTERN_BACKGROUND_WORK_OWNER: 'node',
      LANTERN_NATIVE_ROUTES: 'all,operational-metrics',
    }),
  )
  assert.throws(
    () => requireNodeBackgroundWork({ LANTERN_BACKGROUND_WORK_OWNER: 'both' }),
    /must be node or lanternd/,
  )
  assert.throws(
    () => requireNodeBackgroundWork({ LANTERN_NATIVE_ROUTES: 'all,background-work' }),
    /must be selected together/,
  )
  assert.throws(
    () => requireNodeBackgroundWork({ LANTERN_BACKGROUND_WORK_OWNER: 'lanternd' }),
    /must be selected together/,
  )
  assert.throws(
    () =>
      requireNodeBackgroundWork({
        LANTERN_BACKGROUND_WORK_OWNER: 'lanternd',
        LANTERN_NATIVE_ROUTES: 'all, background-work',
        LANTERN_DEMO: 'true',
      }),
    /requires LANTERN_DEMO=false/,
  )
  for (const demo of [{ LANTERN_DEMO: 'false' }, { LANTERN_DEMO: '0' }, {}])
    assert.equal(
      requireNodeBackgroundWork({
        LANTERN_BACKGROUND_WORK_OWNER: 'lanternd',
        LANTERN_NATIVE_ROUTES: 'all, background-work',
        ...demo,
      }),
      'lanternd',
    )
})

test('the Node follower checks acquisition configuration and stops before enqueueing or claiming', async (t) => {
  const store = new Store(':memory:', { demo: false, backgroundWorkOwner: 'lanternd' })
  t.after(() => store.close())
  const config = { acquisition: false, library: false, iptv: false }
  checkLanterndBackgroundStartup(store, config)
  assert.throws(
    () => checkLanterndBackgroundStartup(store, { ...config, acquisition: true }),
    /settings.automation.acquisition/,
  )
  Object.assign(store.options, {
    prowlarrUrl: 'http://127.0.0.1',
    prowlarrKey: 'fixture',
    downloader: 'transmission',
    transmissionUrl: 'http://127.0.0.1',
    downloadRoot: '/unused',
  })
  assert.throws(() => checkLanterndBackgroundStartup(store, config), /LANTERN_PROWLARR_URL/)
  delete store.options.prowlarrKey
  store.options.arr = { targets: '[]' }
  checkLanterndBackgroundStartup(store, config)
  store.options.arr = { targets: '[{}]' }
  assert.throws(() => checkLanterndBackgroundStartup(store, config), /LANTERN_ARR_TARGETS/)
  delete store.options.arr
  for (const kind of ['acquire', 'upgrade']) {
    store.run(
      "INSERT INTO background_jobs (id,kind,target,state) VALUES (?,?,'title','completed')",
      kind,
      kind,
    )
    checkLanterndBackgroundStartup(store, config)
    for (const state of ['queued', 'running', 'waiting', 'retry', 'review']) {
      store.run('UPDATE background_jobs SET state=? WHERE id=?', state, kind)
      assert.throws(
        () => checkLanterndBackgroundStartup(store, config),
        new RegExp(`${kind}.*${state}`),
      )
    }
    store.run("UPDATE background_jobs SET state='queued' WHERE id=?", kind)
    assert.equal(await new BackgroundWorker(store).runOnce(), false)
    assert.throws(() => checkLanterndBackgroundStartup(store, config), new RegExp(kind))
    store.run("UPDATE background_jobs SET state='completed' WHERE id=?", kind)
  }
  store.run('INSERT INTO settings VALUES (\'automation\',\'{"library":true,"iptv":true}\')')
  assert.equal(startBackgroundJobs(store), undefined)
  assert.equal(await new BackgroundWorker(store).runOnce(), false)
  assert.equal(
    store.one("SELECT COUNT(*) n FROM background_jobs WHERE kind IN ('library','iptv')")?.n,
    0,
  )
})

test('the Arr cutover parks Node management and keeps upgrade work out of the acquire worker', async (t) => {
  const env = {
    LANTERN_NATIVE_ROUTES: 'arr,acquisition,request-review,library-scanning,background-work',
    LANTERN_BACKGROUND_WORK_OWNER: 'lanternd',
    LANTERN_FILE_RECORD_OWNER: 'lanternd',
  }
  assert.equal(arrOwnedByGo({}), false)
  assert.throws(() => arrOwnedByGo({ ...env, LANTERN_FILE_RECORD_OWNER: 'node' }), /arr requires/)
  assert.equal(arrOwnedByGo(env), true)
  const store = new Store(':memory:', {
    demo: false,
    nativeArr: true,
    nativeAcquisition: true,
    backgroundWorkOwner: 'lanternd',
    fileRecordOwner: 'lanternd',
    arr: { targets: '[{}]' },
  })
  t.after(() => store.close())
  const config = { acquisition: true, library: false, iptv: false }
  store.run(
    "INSERT INTO background_jobs (id,kind,target,state) VALUES ('arr','acquire','title','queued')",
  )
  checkLanterndBackgroundStartup(store, config)
  assert.equal(await new BackgroundWorker(store).runOnce(), false)
  for (const path of [
    'manage/arr/routes/movie/standard/disable',
    'acquisition/film/dispatch',
    'downloads/fixture/refresh',
  ]) {
    assert.throws(
      () => checkNodeFileRecordRoute(store, path),
      /File record management is owned by lanternd/,
    )
  }
  store.run("UPDATE background_jobs SET kind='upgrade' WHERE id='arr'")
  assert.throws(() => checkLanterndBackgroundStartup(store, config), /upgrade.*queued/)
})

test('a Node follower admits active reviewed upgrades with the shared native owners', async (t) => {
  const env = {
    LANTERN_NATIVE_ROUTES:
      'acquisition-upgrades,acquisition,request-review,library-scanning,background-work',
    LANTERN_BACKGROUND_WORK_OWNER: 'lanternd',
    LANTERN_FILE_RECORD_OWNER: 'lanternd',
  }
  assert.equal(upgradesOwnedByGo({}), false)
  assert.throws(
    () => upgradesOwnedByGo({ ...env, LANTERN_FILE_RECORD_OWNER: 'node' }),
    /acquisition-upgrades requires/,
  )
  const store = new Store(':memory:', {
    demo: false,
    nativeAcquisition: acquisitionOwnedByGo(env),
    nativeUpgrades: upgradesOwnedByGo(env),
    backgroundWorkOwner: 'lanternd',
    fileRecordOwner: 'lanternd',
  })
  t.after(() => store.close())
  store.db.exec(
    "CREATE TABLE acquisition_upgrade_policies (state TEXT); INSERT INTO acquisition_upgrade_policies VALUES ('active')",
  )
  store.run(
    "INSERT INTO background_jobs (id,kind,target,state) VALUES ('upgrade','upgrade','policy','queued')",
  )
  const config = { acquisition: true, library: false, iptv: false }
  checkLanterndBackgroundStartup(store, config)
  assert.equal(await new BackgroundWorker(store).runOnce(), false)
  assert.throws(
    () => checkNodeFileRecordRoute(store, 'manage/acquisition-upgrades/reviews'),
    /File record management is owned by lanternd/,
  )
  store.options.nativeUpgrades = false
  assert.throws(
    () => checkLanterndBackgroundStartup(store, config),
    /Active acquisition_upgrade_policies/,
  )
})

test('a second background owner cannot take over through a database path alias', () => {
  const root = mkdtempSync(join(tmpdir(), 'lantern-background-work-'))
  const db = join(root, 'lantern.sqlite')
  const alias = join(root, 'alias.sqlite')
  try {
    writeFileSync(db, '')
    symlinkSync(db, alias)
    const release = lockNodeBackgroundWork(db)
    try {
      assert.throws(() => lockNodeBackgroundWork(alias), /Could not lock background work/)
    } finally {
      release()
    }
    lockNodeBackgroundWork(alias)()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the file writer cutover cannot leave automatic scans or acquisition unowned', (t) => {
  const store = new Store(':memory:', { demo: false, fileRecordOwner: 'lanternd' })
  t.after(() => store.close())
  const config = { library: false, acquisition: false }
  checkNodeFileBackgroundStartup(store, config)
  assert.throws(
    () => checkNodeFileBackgroundStartup(store, { ...config, library: true }),
    /require the file record owner/,
  )
  store.run(
    "INSERT INTO background_jobs (id,kind,target,state) VALUES ('pending','upgrade','x','running')",
  )
  assert.throws(
    () => checkNodeFileBackgroundStartup(store, config),
    /require the file record owner/,
  )
  assert.throws(
    () => requireNodeFileBackgroundWork(store, config, 'library'),
    /require the file record owner/,
  )
  assert.doesNotThrow(() => requireNodeFileBackgroundWork(store, config, 'iptv'))
})
