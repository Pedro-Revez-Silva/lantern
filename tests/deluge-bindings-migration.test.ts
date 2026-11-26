import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, seedDemo, type Row } from '../src/server/store.ts'
import {
  bindJob,
  ensureDownloaderBindingSchema,
  jobDownloader,
  migrateDownloaderBindingSchema,
} from '../src/server/downloaders.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'

/** The binding table exactly as the pre-Deluge code created it. */
const OLD_SCHEMA = `
  CREATE TABLE IF NOT EXISTS acquisition_downloader_bindings (
    job_id TEXT PRIMARY KEY REFERENCES download_jobs(id),
    backend TEXT NOT NULL CHECK (backend IN ('qbittorrent','transmission')),
    endpoint TEXT CHECK (endpoint IS NULL OR (length(endpoint)=32 AND endpoint NOT GLOB '*[^0-9a-f]*')),
    origin TEXT NOT NULL DEFAULT 'dispatch' CHECK (origin IN ('dispatch','legacy')),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`
const QB = 'a'.repeat(32),
  TR = 'b'.repeat(32),
  DG = 'c'.repeat(32)

/** A populated database written by the previous release: jobs, bindings and a legacy row. */
async function oldDatabase(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'deluge-migration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'lantern.sqlite')
  const store = new Store(path, { demo: true })
  await seedDemo(store)
  for (const [index, id] of ['qb-job', 'tr-job', 'legacy-job', 'new-job'].entries())
    store.run(
      "INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by) VALUES (?,'sintel',?,'Sintel 2010 English 720p',7,'Public','{}','downloading','pedro')",
      id,
      String(index + 1).repeat(40),
    )
  store.db.exec(OLD_SCHEMA)
  store.db.exec(
    'CREATE INDEX acquisition_downloader_bindings_backend ON acquisition_downloader_bindings(backend,endpoint)',
  )
  store.run(
    "INSERT INTO acquisition_downloader_bindings (rowid,job_id,backend,endpoint,origin,updated_at) VALUES (7,'qb-job','qbittorrent',?,'legacy','2026-01-02 03:04:05')",
    QB,
  )
  store.run(
    "INSERT INTO acquisition_downloader_bindings (rowid,job_id,backend,endpoint,origin,updated_at) VALUES (42,'tr-job','transmission',?,'dispatch','2026-02-03 04:05:06')",
    TR,
  )
  store.close()
  return { root, path }
}
const tableSql = (store: Store) =>
  store.one(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='acquisition_downloader_bindings'",
  )?.sql as string
const rows = (store: Store) =>
  store.all('SELECT rowid,* FROM acquisition_downloader_bindings ORDER BY rowid')
const EXPECTED = [
  {
    rowid: 7,
    job_id: 'qb-job',
    backend: 'qbittorrent',
    endpoint: QB,
    origin: 'legacy',
    updated_at: '2026-01-02 03:04:05',
  },
  {
    rowid: 42,
    job_id: 'tr-job',
    backend: 'transmission',
    endpoint: TR,
    origin: 'dispatch',
    updated_at: '2026-02-03 04:05:06',
  },
]
const plain = (list: Row[]) => list.map((r) => ({ ...r }))
function assertMigrated(store: Store) {
  assert.match(tableSql(store), /'qbittorrent','transmission','deluge'/)
  assert.deepEqual(
    store
      .all('PRAGMA foreign_key_list(acquisition_downloader_bindings)')
      .map((f) => [f.table, f.from, f.to]),
    [['download_jobs', 'job_id', 'id']],
  )
  assert.ok(
    store.one(
      "SELECT 1 FROM sqlite_master WHERE type='index' AND name='acquisition_downloader_bindings_backend'",
    ),
  )
  assert.equal(store.one('PRAGMA integrity_check')!.integrity_check, 'ok')
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), [])
  assert.ok(
    !store.one(
      "SELECT 1 FROM sqlite_master WHERE name='acquisition_downloader_bindings_migrating'",
    ),
  )
}

test('startup migration extends the backend CHECK atomically, preserving rows, rowids, timestamps, index and FK', async (t) => {
  const { path } = await oldDatabase(t)
  const store = new Store(path, { demo: true })
  t.after(() => store.close())
  // Before: Deluge bindings are impossible under the old CHECK.
  assert.throws(
    () =>
      store.run(
        "INSERT INTO acquisition_downloader_bindings (job_id,backend,endpoint) VALUES ('new-job','deluge',?)",
        DG,
      ),
    /CHECK constraint/,
  )
  // The same call getStore() makes at startup.
  ensureDownloaderBindingSchema(store)
  assertMigrated(store)
  assert.deepEqual(plain(rows(store)), EXPECTED)
  assert.equal(store.one('PRAGMA foreign_keys')!.foreign_keys, 1)
  // Existing bindings keep their meaning; legacy rows without a binding stay qBittorrent.
  assert.equal(jobDownloader(store, { id: 'tr-job' }).backend, 'transmission')
  assert.deepEqual(jobDownloader(store, { id: 'legacy-job' }), {
    backend: 'qbittorrent',
    label: 'qBittorrent',
    binding: 'unconfigured',
    legacy: true,
  })
  bindJob(store, 'new-job', { kind: 'deluge', endpoint: DG })
  assert.equal(jobDownloader(store, { id: 'new-job' }).backend, 'deluge')
  // The extended CHECK still rejects unrelated backend names and foreign keys still hold.
  assert.throws(
    () =>
      store.run(
        "INSERT INTO acquisition_downloader_bindings (job_id,backend) VALUES ('legacy-job','rtorrent')",
      ),
    /CHECK constraint/,
  )
  assert.throws(
    () =>
      store.run(
        "INSERT INTO acquisition_downloader_bindings (job_id,backend) VALUES ('missing','deluge')",
      ),
    /FOREIGN KEY/,
  )
  // Idempotent: a forced re-run and a restart change nothing.
  const after = plain(rows(store)),
    sql = tableSql(store)
  const version = store.one('PRAGMA schema_version')!.schema_version
  migrateDownloaderBindingSchema(store)
  assert.equal(store.one('PRAGMA schema_version')!.schema_version, version)
  store.close()
  const again = new Store(path, { demo: true })
  t.after(() => again.close())
  ensureDownloaderBindingSchema(again)
  assert.equal(tableSql(again), sql)
  assert.deepEqual(plain(rows(again)), after)
})

test('a failed migration rolls back completely, also inside a caller transaction, and later succeeds', async (t) => {
  const { path } = await oldDatabase(t)
  const store = new Store(path, { demo: true })
  t.after(() => store.close())
  const oldSql = tableSql(store)
  // A pre-existing scratch table aborts the rebuild instead of being reused.
  store.db.exec('CREATE TABLE acquisition_downloader_bindings_migrating (job_id TEXT)')
  store.run("INSERT INTO acquisition_downloader_bindings_migrating VALUES ('stray')")
  assert.throws(() => ensureDownloaderBindingSchema(store), /already exists/)
  assert.equal(tableSql(store), oldSql)
  assert.deepEqual(plain(rows(store)), EXPECTED)
  assert.equal(store.db.isTransaction, false)
  assert.equal(store.one('PRAGMA foreign_keys')!.foreign_keys, 1)
  // Lazy path inside a dispatch-style transaction: the savepoint and the caller roll back.
  assert.throws(
    () =>
      store.transaction(() => {
        store.run("UPDATE download_jobs SET message='inside' WHERE id='new-job'")
        bindJob(store, 'new-job', { kind: 'deluge', endpoint: DG })
      }),
    /already exists/,
  )
  assert.equal(tableSql(store), oldSql)
  assert.deepEqual(plain(rows(store)), EXPECTED)
  assert.notEqual(
    store.one("SELECT message FROM download_jobs WHERE id='new-job'")!.message,
    'inside',
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM acquisition_downloader_bindings_migrating')!.n, 1)
  store.db.exec('DROP TABLE acquisition_downloader_bindings_migrating')
  // The lazy path now migrates inside the caller's transaction and records the binding.
  store.transaction(() => bindJob(store, 'new-job', { kind: 'deluge', endpoint: DG }))
  assertMigrated(store)
  assert.deepEqual(plain(rows(store)).slice(0, 2), EXPECTED)
  assert.equal(rows(store)[2].backend, 'deluge')
})

test('an outer rollback never memoizes a successful lazy binding migration', async (t) => {
  const { path } = await oldDatabase(t)
  const store = new Store(path, { demo: true })
  t.after(() => store.close())
  const original = tableSql(store)
  assert.throws(
    () =>
      store.transaction(() => {
        bindJob(store, 'new-job', { kind: 'deluge', endpoint: DG })
        assertMigrated(store)
        throw new Error('Deliberate caller rollback')
      }),
    /Deliberate caller rollback/,
  )
  assert.equal(tableSql(store), original)
  assert.deepEqual(plain(rows(store)), EXPECTED)
  bindJob(store, 'new-job', { kind: 'deluge', endpoint: DG })
  assertMigrated(store)
  assert.equal(jobDownloader(store, { id: 'new-job' }).backend, 'deluge')
})

test('a lazily created binding table is recreated after its caller rolls back', async (t) => {
  const { path } = await oldDatabase(t)
  const store = new Store(path, { demo: true })
  t.after(() => store.close())
  store.db.exec('DROP TABLE acquisition_downloader_bindings')
  assert.throws(
    () =>
      store.transaction(() => {
        bindJob(store, 'new-job', { kind: 'deluge', endpoint: DG })
        throw new Error('Deliberate caller rollback')
      }),
    /Deliberate caller rollback/,
  )
  assert.equal(tableSql(store), undefined)
  bindJob(store, 'new-job', { kind: 'deluge', endpoint: DG })
  assert.equal(jobDownloader(store, { id: 'new-job' }).backend, 'deluge')
  assert.equal(store.one('PRAGMA foreign_keys')!.foreign_keys, 1)
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), [])
})

test('concurrent connections migrate once and old-schema backups restore and migrate on open', async (t) => {
  const { root, path } = await oldDatabase(t)
  // Backup taken by the previous release, before any migration.
  const before = join(root, 'backup-old'),
    restoredOld = join(root, 'restored-old')
  await createBackup({ database: path, destination: before })
  const a = new Store(path, { demo: true }),
    b = new Store(path, { demo: true })
  t.after(() => {
    a.close()
    b.close()
  })
  // b observed the old schema before a migrated; its locked re-check makes it a no-op.
  ensureDownloaderBindingSchema(a)
  const version = b.one('PRAGMA schema_version')!.schema_version
  migrateDownloaderBindingSchema(b)
  // No second rebuild: the schema is untouched by the losing connection.
  assert.equal(b.one('PRAGMA schema_version')!.schema_version, version)
  ensureDownloaderBindingSchema(b)
  assertMigrated(b)
  assert.deepEqual(plain(rows(b)), EXPECTED)
  bindJob(b, 'new-job', { kind: 'deluge', endpoint: DG })
  assert.equal(rows(a).length, 3)
  a.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  // The restored old backup migrates the same way when the new code opens it.
  const old = await restoreBackup({ source: before, destination: restoredOld })
  const reopened = new Store(old.database, { demo: true })
  t.after(() => reopened.close())
  assert.doesNotMatch(tableSql(reopened), /'deluge'/)
  ensureDownloaderBindingSchema(reopened)
  assertMigrated(reopened)
  assert.deepEqual(plain(rows(reopened)), EXPECTED)
  // A backup of the migrated database restores with its Deluge binding intact.
  const after = join(root, 'backup-new'),
    restoredNew = join(root, 'restored-new')
  await createBackup({ database: path, destination: after })
  const restored = await restoreBackup({ source: after, destination: restoredNew })
  const db = new DatabaseSync(restored.database, { readOnly: true })
  try {
    assert.match(
      String(
        (
          db
            .prepare("SELECT sql FROM sqlite_master WHERE name='acquisition_downloader_bindings'")
            .get() as Row
        ).sql,
      ),
      /'deluge'/,
    )
    assert.deepEqual(
      db
        .prepare(
          'SELECT rowid,job_id,backend,endpoint FROM acquisition_downloader_bindings ORDER BY rowid',
        )
        .all()
        .map((r) => ({ ...r })),
      [
        { rowid: 7, job_id: 'qb-job', backend: 'qbittorrent', endpoint: QB },
        { rowid: 42, job_id: 'tr-job', backend: 'transmission', endpoint: TR },
        { rowid: 43, job_id: 'new-job', backend: 'deluge', endpoint: DG },
      ],
    )
  } finally {
    db.close()
  }
})
