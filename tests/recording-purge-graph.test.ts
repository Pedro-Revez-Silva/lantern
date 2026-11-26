import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { id } from '../src/server/store.ts'
import {
  recordingArchivePurgeGraph,
  recordingArchiveReferences,
} from '../src/server/recording-media.ts'
import { ensureRecordingLifecycleSchema } from '../src/server/recording-lifecycle.ts'
import { lifecycleFixture } from './helpers/recording-lifecycle.ts'

test('payload, init and key references are partitioned without changing any history or availability', async (t) => {
  const f = await lifecycleFixture(t),
    native = f.native(),
    files = await f.archive()
  const a = recordingArchivePurgeGraph(f.store.db, [f.ids.A])
  assert.deepEqual(
    new Set(a.targetHashes),
    new Set(Object.values(f.hashes).filter((x) => x !== f.hashes.other)),
  )
  assert.deepEqual(new Set(a.exclusiveHashes), new Set([f.hashes.exclusive, f.hashes.key]))
  assert.deepEqual(new Set(a.sharedHashes), new Set([f.hashes.shared, f.hashes.init]))
  const together = recordingArchivePurgeGraph(f.store.db, [f.ids.A, f.ids.B, f.ids.T])
  assert.deepEqual(new Set(together.exclusiveHashes), new Set(a.targetHashes))
  assert.deepEqual(together.retainedHashes, [f.hashes.other])
  assert.deepEqual(together.sharedHashes, [])
  assert.equal(f.native(), native)
  assert.deepEqual(await f.archive(), files)
  assert.equal(
    f.store.one("SELECT 1 FROM sqlite_master WHERE name='dvr_recording_media'"),
    undefined,
  )
})

test('hidden copies stay references, purged copies drop references, and roles are interchangeable', async (t) => {
  const f = await lifecycleFixture(t)
  ensureRecordingLifecycleSchema(f.store)
  const mark = (recording: string, state: string) =>
    f.store.run('INSERT INTO dvr_recording_media VALUES (?,?,?,1,0)', recording, state, id())
  mark(f.ids.B, 'hidden')
  mark(f.ids.T, 'purged')
  const expected = recordingArchivePurgeGraph(f.store.db, [f.ids.A])
  assert.deepEqual(new Set(expected.sharedHashes), new Set([f.hashes.shared, f.hashes.init]))
  // A key used as another recording's payload is still shared; the role is
  // not part of a content-addressed asset's identity.
  f.store.run('UPDATE dvr_fragments SET asset=? WHERE track_id=?', f.hashes.key, f.tracks.K)
  const mixed = recordingArchivePurgeGraph(f.store.db, [f.ids.A])
  assert.deepEqual(mixed.exclusiveHashes, [f.hashes.exclusive])
  f.store.run("UPDATE dvr_recording_media SET state='purged' WHERE recording_id=?", f.ids.B)
  const after = recordingArchivePurgeGraph(f.store.db, [f.ids.A])
  assert.deepEqual(
    new Set(after.exclusiveHashes),
    new Set([f.hashes.exclusive, f.hashes.shared, f.hashes.init]),
  )
  // Projecting the intended state uses the same graph the backup will read.
  const projection = f.store.transaction(() => {
    mark(f.ids.A, 'purged')
    return recordingArchiveReferences(f.store.db).hashes
  })
  assert.deepEqual(after.retainedHashes, projection)
})

test('an independent publisher changes the next plan, and invalid or orphaned evidence refuses', async (t) => {
  const f = await lifecycleFixture(t),
    peer = new DatabaseSync(f.path)
  t.after(() => peer.close())
  assert.ok(
    recordingArchivePurgeGraph(f.store.db, [f.ids.A]).exclusiveHashes.includes(f.hashes.exclusive),
  )
  peer
    .prepare('UPDATE dvr_fragments SET asset=? WHERE track_id=?')
    .run(f.hashes.exclusive, f.tracks.K)
  assert.equal(
    recordingArchivePurgeGraph(f.store.db, [f.ids.A]).exclusiveHashes.includes(f.hashes.exclusive),
    false,
  )
  for (const selection of [
    [],
    [f.ids.A, f.ids.A],
    ['missing'],
    Array.from({ length: 9 }, () => id()),
  ])
    assert.throws(() => recordingArchivePurgeGraph(f.store.db, selection))
  // Broken legacy fragment membership never makes its hash disposable.
  peer.exec('PRAGMA foreign_keys=OFF')
  peer
    .prepare(
      "INSERT INTO dvr_fragments VALUES (?,'missing-track','run','source',?,1,0,0,NULL,NULL,NULL,0)",
    )
    .run(id(), f.hashes.key)
  assert.equal(
    recordingArchivePurgeGraph(f.store.db, [f.ids.A]).exclusiveHashes.includes(f.hashes.key),
    false,
  )
  ensureRecordingLifecycleSchema(f.store)
  peer
    .prepare("INSERT INTO dvr_recording_media VALUES ('missing-recording','purged','op',1,0)")
    .run()
  assert.throws(() => recordingArchivePurgeGraph(f.store.db, [f.ids.A]), /invalid/)
})

test('one graph uses one WAL snapshot and preserves an enclosing caller transaction', async (t) => {
  const f = await lifecycleFixture(t)
  ensureRecordingLifecycleSchema(f.store)
  const peer = new DatabaseSync(f.path),
    prepare = f.store.db.prepare.bind(f.store.db)
  t.after(() => peer.close())
  let switched = false
  f.store.db.prepare = (sql) => {
    // Commit after the graph's first read established its snapshot, before
    // availability and asset reads. This is a real second SQLite connection.
    if (!switched && sql.includes('SELECT m.recording_id id,m.state')) {
      switched = true
      peer
        .prepare('UPDATE dvr_fragments SET asset=? WHERE track_id=?')
        .run(f.hashes.key, f.tracks.K)
    }
    return prepare(sql)
  }
  let first: ReturnType<typeof recordingArchivePurgeGraph>
  try {
    first = recordingArchivePurgeGraph(f.store.db, [f.ids.A])
  } finally {
    f.store.db.prepare = prepare
  }
  assert.equal(switched, true)
  assert.equal(first.exclusiveHashes.includes(f.hashes.key), true, 'consistent earlier snapshot')
  assert.equal(f.store.db.isTransaction, false)
  assert.equal(
    recordingArchivePurgeGraph(f.store.db, [f.ids.A]).exclusiveHashes.includes(f.hashes.key),
    false,
  )
  const old = f.store.one(
    'SELECT position FROM dvr_progress WHERE recording_id=? AND profile_id=?',
    f.ids.A,
    f.owner.id,
  )!.position
  f.store.db.exec('BEGIN IMMEDIATE')
  try {
    f.store.run(
      'UPDATE dvr_progress SET position=6 WHERE recording_id=? AND profile_id=?',
      f.ids.A,
      f.owner.id,
    )
    recordingArchivePurgeGraph(f.store.db, [f.ids.A])
    assert.equal(f.store.db.isTransaction, true)
    assert.equal(
      f.store.one(
        'SELECT position FROM dvr_progress WHERE recording_id=? AND profile_id=?',
        f.ids.A,
        f.owner.id,
      )!.position,
      6,
    )
  } finally {
    f.store.db.exec('ROLLBACK')
  }
  assert.equal(
    f.store.one(
      'SELECT position FROM dvr_progress WHERE recording_id=? AND profile_id=?',
      f.ids.A,
      f.owner.id,
    )!.position,
    old,
  )
})
