import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, readFile, writeFile, unlink, symlink, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, seedDemo } from '../src/server/store.ts'
import { attachAccount } from '../src/server/domain.ts'
import { RecordingStorage } from '../src/server/dvr-storage.ts'
import { ensureDvrRuleSchema } from '../src/server/dvr-rules.ts'
import { ensureDvrEditSchema } from '../src/server/dvr-edits.ts'
import { ensureNotificationDeliverySchema } from '../src/server/notification-delivery.ts'
import { DatabaseSync } from 'node:sqlite'
import {
  createBackup,
  verifyBackup,
  restoreBackup,
  inspectArchive,
  recoverArchive,
  operationsStatus,
} from '../src/server/operations.ts'

async function fixture(t: TestContext) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/operations-'))
  const database = join(root, 'source.sqlite'),
    recordingsRoot = join(root, 'archive')
  const store = new Store(database, { demo: true, recordingsRoot })
  t.after(() => {
    store.close()
    return rm(root, { recursive: true, force: true })
  })
  await seedDemo(store)
  store.run(
    "INSERT INTO tv_channels (id,name,number,channel_group,guide_id) VALUES ('ops-channel','Fixture',1,'Test','test')",
  )
  store.run(
    "INSERT INTO dvr_recordings (id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,master,created_at,updated_at) VALUES ('recording','pedro','ops-channel','Recorded fixture',0,10000,6,'source','complete','#EXTM3U',0,0)",
  )
  store.run("INSERT INTO dvr_tracks VALUES ('track','recording',0,'video','{}')")
  const media = Buffer.from('isolated immutable media fixture'),
    storage = new RecordingStorage(store)
  const hash = await storage.put(media)
  store.run(
    "INSERT INTO dvr_fragments VALUES ('fragment','track','run','source',?,10,0,0,NULL,NULL,NULL,0)",
    hash,
  )
  store.run("INSERT INTO dvr_progress VALUES ('recording','sofia',3,10,0,0)")
  return { root, database, recordingsRoot, store, hash, media, destination: join(root, 'backup') }
}

test('isolated restore cancels unfinished trims and preserves completed copies and source state', async (t) => {
  const f = await fixture(t)
  ensureDvrEditSchema(f.store)
  f.store.run(
    "INSERT INTO dvr_recordings (id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,master,created_at,updated_at) VALUES ('trimmed-copy','pedro','ops-channel','Trimmed fixture',1000,9000,6,'source','complete','#EXTM3U',0,0)",
  )
  f.store.run("INSERT INTO dvr_tracks VALUES ('copy-track','trimmed-copy',0,'video','{}')")
  f.store.run(
    "INSERT INTO dvr_fragments VALUES ('copy-fragment','copy-track','copy-run','source',?,8,0,0,NULL,NULL,NULL,0)",
    f.hash,
  )
  f.store.run("INSERT INTO dvr_progress VALUES ('trimmed-copy','sofia',4,8,0,0)")
  for (const state of ['queued', 'running', 'retry', 'complete', 'failed', 'cancelled'])
    f.store.run(
      "INSERT INTO dvr_edit_jobs (id,source_id,requester_id,requested_start,requested_end,start_time,end_time,source_revision,confirmation,copy_title,state,phase,message,lease_owner,lease_until,copy_id,created_at,updated_at) VALUES (?,'recording','pedro',1,9,1,9,'revision','confirmation','Trimmed fixture',?,'encoding','Original job state','lease',999999,?,0,0)",
      state,
      state,
      state === 'complete' ? 'trimmed-copy' : null,
    )
  f.store.run(
    "INSERT INTO dvr_edit_links VALUES ('trimmed-copy','recording','complete',1,9,192,'revision','range','{}',0)",
  )
  const sourceJobs = f.store.all('SELECT * FROM dvr_edit_jobs ORDER BY id')
  await createBackup(f)
  const restored = await restoreBackup({
    source: f.destination,
    destination: join(f.root, 'restored-trims'),
  })
  const db = new DatabaseSync(restored.database, { readOnly: true })
  try {
    for (const row of db.prepare('SELECT * FROM dvr_edit_jobs').all()) {
      const unfinished = ['queued', 'running', 'retry'].includes(String(row.id))
      assert.equal(row.state, unfinished ? 'cancelled' : row.id)
      if (unfinished) {
        assert.equal(row.lease_owner, null)
        assert.equal(row.lease_until, 0)
        assert.equal(row.phase, 'done')
        assert.match(String(row.message), /review the trim again/)
      }
    }
    assert.equal(
      db.prepare("SELECT state FROM dvr_recordings WHERE id='trimmed-copy'").get()!.state,
      'complete',
    )
    assert.equal(
      db.prepare("SELECT source_id FROM dvr_edit_links WHERE recording_id='trimmed-copy'").get()!
        .source_id,
      'recording',
    )
    assert.equal(
      db.prepare("SELECT position FROM dvr_progress WHERE recording_id='trimmed-copy'").get()!
        .position,
      4,
    )
    assert.equal(
      db.prepare("SELECT position FROM dvr_progress WHERE recording_id='recording'").get()!
        .position,
      3,
    )
    assert.equal(
      await readFile(join(restored.recordingsRoot!, 'assets', f.hash + '.bin'), 'utf8'),
      f.media.toString(),
    )
  } finally {
    db.close()
  }
  assert.deepEqual(f.store.all('SELECT * FROM dvr_edit_jobs ORDER BY id'), sourceJobs)
})

test('isolated restore opts every notification profile out and retains cancelled outgoing evidence without changing the source', async (t) => {
  const f = await fixture(t)
  ensureNotificationDeliverySchema(f.store)
  f.store.run(
    "INSERT INTO notification_delivery_profiles (profile_id,enabled,revision,updated_at) VALUES ('pedro',1,2,0)",
  )
  for (const state of ['queued', 'sending', 'retry', 'held', 'delivered'])
    f.store.run(
      "INSERT INTO notification_deliveries (id,profile_id,kind,source_key,state,fingerprint,lease_owner,lease_until,occurred_at,created_at,updated_at) VALUES (?,'pedro','test',?,?,'fixture','lease',999999,0,0,0)",
      state,
      state,
      state,
    )
  f.store.run("INSERT INTO settings VALUES ('notification_delivery_runtime','fixture')")
  await createBackup(f)
  const restored = await restoreBackup({
      source: f.destination,
      destination: join(f.root, 'restored-notifications'),
    }),
    db = new DatabaseSync(restored.database, { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT enabled FROM notification_delivery_profiles').get()!.enabled, 0)
    assert.equal(
      db.prepare('SELECT revision FROM notification_delivery_profiles').get()!.revision,
      3,
    )
    const rows = db
      .prepare('SELECT id,state,lease_owner,lease_until FROM notification_deliveries ORDER BY id')
      .all()
    for (const row of rows) {
      assert.equal(row.state, row.id === 'delivered' ? 'delivered' : 'cancelled')
      if (row.id !== 'delivered') {
        assert.equal(row.lease_owner, null)
        assert.equal(row.lease_until, 0)
      }
    }
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM settings WHERE key='notification_delivery_runtime'").get()!
        .n,
      0,
    )
  } finally {
    db.close()
  }
  assert.equal(f.store.one('SELECT enabled FROM notification_delivery_profiles')!.enabled, 1)
  assert.equal(
    f.store.one("SELECT state FROM notification_deliveries WHERE id='sending'")!.state,
    'sending',
  )
})
test('damaged recording recovery preserves corrupt bytes, restores verified media and retains progress', async (t) => {
  const f = await fixture(t)
  await createBackup(f)
  const damaged = Buffer.from('damaged media for diagnosis'),
    path = join(f.recordingsRoot, 'assets', f.hash + '.bin'),
    quarantine = join(f.root, 'preserved-damage')
  await writeFile(path, damaged)
  const report = await recoverArchive({ ...f, source: f.destination, quarantine })
  assert.deepEqual(report.recovered, [f.hash])
  assert.deepEqual(await readFile(path), f.media)
  assert.deepEqual(await readFile(join(quarantine, f.hash + '.damaged')), damaged)
  assert.match(await readFile(join(quarantine, 'recovery.jsonl'), 'utf8'), /"kind":"preserved"/)
  assert.equal(
    f.store.one("SELECT position FROM dvr_progress WHERE profile_id='sofia'")!.position,
    3,
  )
  assert.deepEqual((await inspectArchive(f)).damaged, [])
  await assert.rejects(recoverArchive({ ...f, source: f.destination, quarantine }))
})
test('archive recovery refuses symlinks and unrelated backups without replacing media', async (t) => {
  const f = await fixture(t)
  await createBackup(f)
  const path = join(f.recordingsRoot, 'assets', f.hash + '.bin'),
    unrelated = join(f.root, 'unrelated')
  await writeFile(unrelated, 'keep unrelated data')
  await unlink(path)
  await symlink(unrelated, path)
  await assert.rejects(
    recoverArchive({ ...f, source: f.destination, quarantine: join(f.root, 'diagnosis') }),
    /non-regular/,
  )
  assert.equal(await readFile(unrelated, 'utf8'), 'keep unrelated data')
  await unlink(path)
  await writeFile(path, 'corrupt')
  await assert.rejects(
    recoverArchive({
      ...f,
      source: f.destination,
      quarantine: join(f.recordingsRoot, 'diagnosis'),
    }),
    /separate/,
  )
  assert.equal(await readFile(path, 'utf8'), 'corrupt')
})
test('operator status detects missing/damaged archives, validates backup age and never changes stored data', async (t) => {
  const f = await fixture(t)
  await createBackup(f)
  const before = f.store.one('SELECT COUNT(*) n FROM dvr_events')!.n
  const healthy = await operationsStatus({ ...f, backupSource: f.destination })
  assert.equal(healthy.healthy, true)
  assert.equal(healthy.backup?.healthy, true)
  assert.equal(healthy.database, 'ok')
  const path = join(f.recordingsRoot, 'assets', f.hash + '.bin')
  await writeFile(path, 'damaged')
  assert.equal((await operationsStatus(f)).healthy, false)
  await unlink(path)
  assert.equal((await operationsStatus(f)).healthy, false)
  await assert.rejects(operationsStatus({ ...f, maximumBackupAgeHours: -1 }), /maximum backup age/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_events')!.n, before)
  assert.equal(
    f.store.one("SELECT position FROM dvr_progress WHERE profile_id='sofia'")!.position,
    3,
  )
})
test('operator status distinguishes an empty uninitialized archive without creating ownership metadata', async (t) => {
  const f = await fixture(t)
  const database = join(f.root, 'fresh.sqlite'),
    recordingsRoot = join(f.root, 'fresh-archive')
  const fresh = new Store(database)
  await mkdir(recordingsRoot)
  try {
    const status = await operationsStatus({ database, recordingsRoot })
    assert.equal(status.healthy, true)
    assert.equal(status.archiveState, 'uninitialized')
    assert.equal(
      fresh.one("SELECT value FROM settings WHERE key='recording_storage_id'"),
      undefined,
    )
    await assert.rejects(readFile(join(recordingsRoot, '.owner')))
  } finally {
    fresh.close()
  }
})
test('online SQLite backup includes referenced immutable archive media and restore preserves identities and private progress', async (t) => {
  const f = await fixture(t)
  ensureDvrRuleSchema(f.store)
  f.store.run(
    "INSERT INTO dvr_rules (id,profile_id,channel_id,title,title_key,source_key,enabled,created_at,updated_at) VALUES ('restore-rule','pedro','ops-channel','News','news','fixture',1,0,0)",
  )
  f.store.run(
    'INSERT INTO devices (token,expires_at) VALUES (?,?)',
    'public-tv-device-digest',
    Date.now() + 86400000,
  )
  f.store.run('INSERT INTO native_devices VALUES (?,?)', 'public-tv-device-digest', Date.now())
  attachAccount(f.store, 'public-tv-device-digest', 'demo-household')
  f.store.run(
    "INSERT INTO settings VALUES ('automation',?)",
    JSON.stringify({ acquire: true, library: true, iptv: true }),
  )
  f.store.run(
    "UPDATE dvr_recordings SET state='recording',lease_owner='old-worker',lease_until=?",
    Date.now() + 30000,
  )
  await createBackup(f)
  const manifest = await verifyBackup(f.destination)
  assert.equal(manifest.assets.length, 1)
  assert.equal((await stat(f.destination)).mode & 0o777, 0o700)
  assert.equal((await stat(join(f.destination, 'lantern.sqlite'))).mode & 0o777, 0o600)
  const restored = await restoreBackup({
    source: f.destination,
    destination: join(f.root, 'restored'),
  })
  const store = new Store(restored.database, { recordingsRoot: restored.recordingsRoot! })
  try {
    assert.equal(
      store.one("SELECT position FROM dvr_progress WHERE profile_id='sofia'")!.position,
      3,
    )
    assert.equal(
      store.one("SELECT title FROM dvr_recordings WHERE id='recording'")!.title,
      'Recorded fixture',
    )
    assert.deepEqual(await new RecordingStorage(store).get(f.hash), f.media)
    assert.equal(store.one('SELECT COUNT(*) n FROM devices')!.n, 0)
    assert.equal(store.one('SELECT COUNT(*) n FROM native_devices')!.n, 0)
    assert.equal(store.one("SELECT value FROM settings WHERE key='automation'"), undefined)
    assert.equal(
      store.one("SELECT state FROM dvr_recordings WHERE id='recording'")!.state,
      'cancelled',
    )
    assert.equal(store.one("SELECT enabled FROM dvr_rules WHERE id='restore-rule'")!.enabled, 0)
    assert.equal(
      store.one("SELECT status FROM dvr_rules WHERE id='restore-rule'")!.status,
      'disabled',
    )
    assert.ok(
      store.one("SELECT id FROM dvr_rule_events WHERE rule_id='restore-rule' AND kind='restored'"),
    )
  } finally {
    store.close()
  }
  assert.deepEqual(await new RecordingStorage(f.store).get(f.hash), f.media)
  assert.equal(
    f.store.one("SELECT state FROM dvr_recordings WHERE id='recording'")!.state,
    'recording',
  )
})
test('backup refuses incomplete media, existing destinations, archive overlap, and symlinked assets', async (t) => {
  const f = await fixture(t)
  await assert.rejects(
    createBackup({ database: f.database, destination: f.destination }),
    /archive root/,
  )
  await mkdir(f.destination)
  await assert.rejects(createBackup(f), /EEXIST/)
  await assert.rejects(
    createBackup({ ...f, destination: join(f.recordingsRoot, 'nested') }),
    /separate/,
  )
  await assert.rejects(
    createBackup({ ...f, destination: join(f.recordingsRoot, '..backup') }),
    /separate/,
  )
  const asset = join(f.recordingsRoot, 'assets', f.hash + '.bin')
  await unlink(asset)
  const foreign = join(f.root, 'foreign')
  await writeFile(foreign, f.media)
  await symlink(foreign, asset)
  await assert.rejects(createBackup({ ...f, destination: join(f.root, 'symlink-backup') }), /ELOOP/)
})
test('verification detects tampering and restore never overwrites an existing destination', async (t) => {
  const f = await fixture(t)
  await createBackup(f)
  const destination = join(f.root, 'restore')
  await mkdir(destination)
  await writeFile(join(destination, 'keep'), 'keep')
  await assert.rejects(restoreBackup({ source: f.destination, destination }), /EEXIST/)
  await writeFile(join(f.destination, 'assets', f.hash + '.bin'), 'damaged')
  await assert.rejects(verifyBackup(f.destination), /checksum/)
  assert.equal(await readFile(join(destination, 'keep'), 'utf8'), 'keep')
})
test('inventory repairs missing assets only from a verified matching backup and preserves damaged or unreferenced files', async (t) => {
  const f = await fixture(t)
  await createBackup(f)
  const asset = join(f.recordingsRoot, 'assets', f.hash + '.bin')
  await unlink(asset)
  assert.deepEqual((await inspectArchive(f)).missing, [f.hash])
  const report = await inspectArchive({ ...f, repairFrom: f.destination })
  assert.deepEqual(report.repaired, [f.hash])
  assert.deepEqual(await readFile(asset), f.media)
  await writeFile(asset, 'damaged')
  const damaged = await inspectArchive({ ...f, repairFrom: f.destination })
  assert.deepEqual(damaged.damaged, [f.hash])
  assert.equal(await readFile(asset, 'utf8'), 'damaged')
})

test('verify and restore reject a committed WAL outside the checksummed database', async (t) => {
  const f = await fixture(t)
  await createBackup(f)
  const path = join(f.destination, 'lantern.sqlite')
  const before = await readFile(path)
  const writer = new DatabaseSync(path)
  try {
    writer.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
      INSERT INTO settings (key,value) VALUES ('wal-only-fixture','committed only to WAL');`)
    assert.ok((await stat(path + '-wal')).size > 32)
    assert.deepEqual(await readFile(path), before)
    const destination = join(f.root, 'restored-wal')
    await assert.rejects(verifyBackup(f.destination), /WAL/)
    await assert.rejects(restoreBackup({ source: f.destination, destination }), /WAL/)
    await assert.rejects(stat(destination), { code: 'ENOENT' })
  } finally {
    writer.close()
  }
})
