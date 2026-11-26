import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, unlink, access } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { id } from '../src/server/store.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import { recordingDetails } from '../src/server/dvr.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  createBackup,
  verifyBackup,
  restoreBackup,
  inspectArchive,
  recoverArchive,
} from '../src/server/operations.ts'
import { tvFixture } from './helpers/tv.ts'

async function fixture(t: TestContext) {
  const f = await tvFixture(t, true)
  const recordingsRoot = join(f.root, 'recording-media-archive')
  f.store.options.recordingsRoot = recordingsRoot
  const storage = recordingStorage(f.store)
  const bytes = {
    shared: Buffer.from(Array.from({ length: 200003 }, (_, n) => n % 251)),
    exclusive: Buffer.from('exclusive generated payload'),
    init: Buffer.from('shared generated initialization'),
    keyA: Buffer.alloc(16, 0x12),
    hidden: Buffer.from('hidden generated payload'),
    keyH: Buffer.alloc(16, 0x34),
  }
  const hashes = {} as Record<keyof typeof bytes, string>
  for (const key of Object.keys(bytes) as (keyof typeof bytes)[])
    hashes[key] = await storage.put(bytes[key])
  const ids = { A: id(), B: id(), H: id() },
    tracks = { A: id(), B: id(), H: id() }
  for (const key of ['A', 'B', 'H'] as const) {
    f.store.run(
      `INSERT INTO dvr_recordings(id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,master,created_at,updated_at)
       VALUES (?,?,?, ?,0,10000,6,'fixture','complete',?,0,0)`,
      ids[key],
      f.owner.id,
      f.channel.id,
      'Generated ' + key,
      `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x180\ntrack/${tracks[key]}\n`,
    )
    f.store.run("INSERT INTO dvr_tracks VALUES(?,?,0,'video','{}')", tracks[key], ids[key])
    f.store.run(
      'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,8,0,0,?,?,NULL,0)',
      id(),
      tracks[key],
      'run',
      'source',
      key === 'A' ? hashes.exclusive : key === 'B' ? hashes.shared : hashes.hidden,
      hashes.init,
      key === 'A' ? hashes.keyA : key === 'H' ? hashes.keyH : null,
    )
  }
  f.store.run('INSERT INTO dvr_progress VALUES(?,?,3,8,0,0)', ids.A, f.owner.id)
  // Models the future lifecycle producer. No hide/purge route or engine is
  // enabled by these read/backup prerequisites. Unknown states must fail closed.
  f.store.db.exec(
    'CREATE TABLE dvr_recording_media(recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id),state TEXT NOT NULL)',
  )
  const mark = (key: keyof typeof ids, state: string) =>
    f.store.run(
      'INSERT INTO dvr_recording_media VALUES(?,?) ON CONFLICT(recording_id) DO UPDATE SET state=excluded.state',
      ids[key],
      state,
    )
  const call = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(f.store, f.request(path, method, body, f.owner.id))
  const native = () =>
    JSON.stringify(
      [
        'dvr_recordings',
        'dvr_tracks',
        'dvr_fragments',
        'dvr_events',
        'dvr_progress',
        'progress',
        'viewing_sessions',
      ].map((name) => f.store.all(`SELECT * FROM ${name} ORDER BY rowid`)),
    )
  const asset = (name: keyof typeof hashes) => join(recordingsRoot, 'assets', hashes[name] + '.bin')
  const backup = (name: string) =>
    createBackup({ database: f.path, recordingsRoot, destination: join(f.root, name) })
  return {
    ...f,
    database: f.path,
    recordingsRoot,
    bytes,
    hashes,
    ids,
    tracks,
    mark,
    call,
    native,
    asset,
    backup,
  }
}

test('v2 backup keeps hidden/shared references, omits only purged-exclusive bytes and restores all native history', async (t) => {
  const f = await fixture(t),
    before = f.native()
  f.mark('A', 'purged')
  f.mark('H', 'hidden')
  await unlink(f.asset('exclusive'))
  await unlink(f.asset('keyA'))
  const destination = join(f.root, 'v2')
  await f.backup('v2')
  const manifest = await verifyBackup(destination)
  assert.equal(manifest.format, 'lantern-backup-v2')
  assert.deepEqual(
    new Set(manifest.assets.map((a) => a.hash)),
    new Set([f.hashes.shared, f.hashes.init, f.hashes.hidden, f.hashes.keyH]),
  )
  const meta = (manifest as any).recordingMedia
  assert.equal(meta.protocol, 1)
  assert.deepEqual(
    meta.unavailableRecordings,
    [
      { id: f.ids.A, state: 'purged' },
      { id: f.ids.H, state: 'hidden' },
    ].sort((a, b) => a.id.localeCompare(b.id)),
  )
  const restored = await restoreBackup({
    source: destination,
    destination: join(f.root, 'restored'),
  })
  const db = new DatabaseSync(restored.database, { readOnly: true })
  try {
    assert.equal(
      db.prepare('SELECT state FROM dvr_recording_media WHERE recording_id=?').get(f.ids.A)!.state,
      'purged',
    )
    assert.equal(
      db.prepare('SELECT position FROM dvr_progress WHERE recording_id=?').get(f.ids.A)!.position,
      3,
    )
    assert.equal(db.prepare('SELECT COUNT(*) n FROM dvr_fragments').get()!.n, 3)
  } finally {
    db.close()
  }
  assert.equal(
    await access(join(restored.recordingsRoot!, 'assets', f.hashes.exclusive + '.bin')).then(
      () => true,
      () => false,
    ),
    false,
  )
  assert.deepEqual(
    await readFile(join(restored.recordingsRoot!, 'assets', f.hashes.hidden + '.bin')),
    f.bytes.hidden,
  )
  assert.equal(f.native(), before)
})

test('v1 remains compatible; v2 metadata binds every unavailable recording and refuses a downgrade', async (t) => {
  const f = await fixture(t),
    destination = join(f.root, 'formats')
  await f.backup('formats')
  assert.equal((await verifyBackup(destination)).format, 'lantern-backup-v1')
  f.mark('H', 'hidden')
  await f.backup('hidden')
  const dir = join(f.root, 'hidden'),
    path = join(dir, 'manifest.json'),
    text = await readFile(path, 'utf8'),
    original = JSON.parse(text)
  assert.equal(original.format, 'lantern-backup-v2')
  assert.equal(original.assets.length, 6)
  for (const bad of [
    { ...original, format: 'lantern-backup-v1', recordingMedia: undefined },
    { ...original, recordingMedia: undefined },
    {
      ...original,
      recordingMedia: {
        protocol: 1.5,
        unavailableRecordings: original.recordingMedia.unavailableRecordings,
      },
    },
    { ...original, recordingMedia: { protocol: 1, unavailableRecordings: [] } },
    {
      ...original,
      recordingMedia: { protocol: 1, unavailableRecordings: [{ id: f.ids.H, state: 'purged' }] },
    },
    {
      ...original,
      recordingMedia: {
        protocol: 1,
        unavailableRecordings: [
          ...original.recordingMedia.unavailableRecordings,
          ...original.recordingMedia.unavailableRecordings,
        ],
      },
    },
    { ...original, recordingMedia: { ...original.recordingMedia, extra: true } },
    {
      ...original,
      recordingMedia: {
        protocol: 1,
        unavailableRecordings: [{ id: f.ids.H, state: 'hidden', extra: true }],
      },
    },
  ]) {
    await writeFile(path, JSON.stringify(bad))
    await assert.rejects(verifyBackup(dir), /recording media|backup format/i)
  }
  await writeFile(path, text)
  assert.equal((await verifyBackup(dir)).format, 'lantern-backup-v2')
  const restored = await restoreBackup({
    source: destination,
    destination: join(f.root, 'restored-v1'),
  })
  assert.deepEqual(
    await readFile(join(restored.recordingsRoot!, 'assets', f.hashes.exclusive + '.bin')),
    f.bytes.exclusive,
  )
})

test('recovery repairs hidden/live assets but never re-materializes purged-only media from an older backup', async (t) => {
  const f = await fixture(t),
    before = f.native(),
    source = join(f.root, 'before')
  await f.backup('before')
  f.mark('A', 'purged')
  f.mark('H', 'hidden')
  for (const key of ['exclusive', 'keyA', 'hidden'] as const) await unlink(f.asset(key))
  const first = await inspectArchive({ database: f.database, recordingsRoot: f.recordingsRoot })
  assert.deepEqual(first.missing, [f.hashes.hidden])
  const result = await recoverArchive({
    database: f.database,
    recordingsRoot: f.recordingsRoot,
    source,
    quarantine: join(f.root, 'repair'),
  })
  assert.deepEqual(result.recovered, [f.hashes.hidden])
  for (const key of ['exclusive', 'keyA'] as const)
    assert.equal(
      await access(f.asset(key)).then(
        () => true,
        () => false,
      ),
      false,
    )
  assert.deepEqual(await readFile(f.asset('hidden')), f.bytes.hidden)
  await unlink(f.asset('hidden'))
  assert.deepEqual(
    (
      await inspectArchive({
        database: f.database,
        recordingsRoot: f.recordingsRoot,
        repairFrom: source,
      })
    ).repaired,
    [f.hashes.hidden],
  )
  assert.equal(f.native(), before)
})

test('hidden media still requires complete backups, and unknown media states refuse both reads and backups', async (t) => {
  const f = await fixture(t)
  f.mark('H', 'hidden')
  await unlink(f.asset('hidden'))
  await assert.rejects(f.backup('missing-hidden'))
  f.mark('H', 'unsupported')
  await assert.rejects(f.backup('unknown'), /recording media/i)
  assert.throws(() => recordingDetails(f.store, f.owner, f.ids.H), /recording media/i)
})

test('unavailable recordings keep details/history, refuse every media path and cut off subsequent viewer pulls', async (t) => {
  const f = await fixture(t),
    before = f.native()
  f.mark('A', 'purged')
  const details = recordingDetails(f.store, f.owner, f.ids.A)
  assert.equal(details.available, false)
  assert.equal(details.title, 'Generated A')
  assert.equal(details.position, 3)
  assert.equal((await f.call(`recordings/${f.ids.A}/viewer`, 'POST', {})).status, 409)
  for (const path of ['master.m3u8', `track/${f.tracks.A}`, `asset/${f.hashes.init}`]) {
    assert.equal((await f.call(`recordings/${f.ids.A}/${path}`)).status, 404)
    assert.equal((await f.call(`recordings/${f.ids.A}/${path}`, 'HEAD')).status, 404)
  }
  const opened = await f.call(`recordings/${f.ids.B}/viewer`, 'POST', {})
  assert.equal(opened.status, 201)
  const viewer = await opened.json()
  const response = await f.call(
    `recordings/${f.ids.B}/asset/${f.hashes.shared}?viewer=${viewer.id}`,
  )
  assert.equal(response.status, 200)
  const reader = response.body!.getReader()
  assert.ok(!(await reader.read()).done)
  f.mark('B', 'hidden')
  await assert.rejects(reader.read())
  await reader.cancel().catch(() => {})
  assert.equal(
    (await f.call(`recordings/${f.ids.B}/viewer/${viewer.id}/heartbeat`, 'POST', {})).status,
    409,
  )
  assert.equal((await f.call(`recordings/${f.ids.B}/viewer/${viewer.id}`, 'DELETE')).status, 200)
  assert.equal(recordingDetails(f.store, f.owner, f.ids.B).available, false)
  assert.equal(f.native(), before)
})

test('an entirely purged archive restores empty media with intact recording and progress rows', async (t) => {
  const f = await fixture(t),
    before = f.native()
  for (const key of ['A', 'B', 'H'] as const) f.mark(key, 'purged')
  for (const key of Object.keys(f.hashes) as (keyof typeof f.hashes)[]) await unlink(f.asset(key))
  await f.backup('empty')
  const source = join(f.root, 'empty'),
    manifest = await verifyBackup(source)
  assert.equal(manifest.format, 'lantern-backup-v2')
  assert.deepEqual(manifest.assets, [])
  const restored = await restoreBackup({ source, destination: join(f.root, 'restored-empty') })
  const inventory = await inspectArchive({
    database: restored.database,
    recordingsRoot: restored.recordingsRoot!,
  })
  assert.equal(inventory.referenced, 0)
  assert.deepEqual(inventory.missing, [])
  const db = new DatabaseSync(restored.database, { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM dvr_recordings').get()!.n, 3)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM dvr_progress').get()!.n, 1)
  } finally {
    db.close()
  }
  assert.equal(f.native(), before)
})

test('availability reads observe table creation and rollback without stale schema caches', async (t) => {
  const f = await fixture(t)
  f.mark('H', 'hidden')
  assert.equal(recordingDetails(f.store, f.owner, f.ids.H).available, false)
  f.store.db.exec('BEGIN; DROP TABLE dvr_recording_media')
  try {
    assert.equal(recordingDetails(f.store, f.owner, f.ids.H).available, true)
  } finally {
    f.store.db.exec('ROLLBACK')
  }
  assert.equal(recordingDetails(f.store, f.owner, f.ids.H).available, false)
})
