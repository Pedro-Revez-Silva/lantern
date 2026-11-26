import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Store, id } from '../src/server/store.ts'
import {
  recordingArchivePurgeCandidates,
  recordingArchivePurgeGraph,
} from '../src/server/recording-media.ts'
import { ensureRecordingLifecycleSchema } from '../src/server/recording-lifecycle.ts'
import { lifecycleFixture } from './helpers/recording-lifecycle.ts'

const indexes = [
  'dvr_fragment_asset',
  'dvr_fragment_init',
  'dvr_fragment_key',
  'dvr_fragment_invalid_reference',
]
const partition = (g: ReturnType<typeof recordingArchivePurgeCandidates>) => ({
  targetHashes: g.targetHashes,
  exclusiveHashes: g.exclusiveHashes,
  sharedHashes: g.sharedHashes,
})

test('candidate-only graph agrees with backup references across states, roles and broken legacy membership', async (t) => {
  const f = await lifecycleFixture(t)
  const check = () => {
    for (const selected of [[f.ids.A], [f.ids.A, f.ids.B, f.ids.T], [f.ids.B]])
      assert.deepEqual(
        recordingArchivePurgeCandidates(f.store.db, selected),
        partition(recordingArchivePurgeGraph(f.store.db, selected)),
      )
  }
  check()
  ensureRecordingLifecycleSchema(f.store)
  f.store.run(
    "INSERT INTO dvr_recording_media VALUES (?,'hidden','hide',1,0),(?,'purged','purge',1,0)",
    f.ids.B,
    f.ids.T,
  )
  check()
  // Every role can protect a hash used under another role in the selected recording.
  f.store.run(
    'UPDATE dvr_fragments SET asset=?,init_asset=?,key_asset=? WHERE track_id=?',
    f.hashes.key,
    f.hashes.exclusive,
    f.hashes.init,
    f.tracks.K,
  )
  check()
  f.store.run("UPDATE dvr_recording_media SET state='purged' WHERE recording_id=?", f.ids.B)
  check()
  const peer = new DatabaseSync(f.path)
  t.after(() => peer.close())
  peer.exec('PRAGMA foreign_keys=OFF')
  peer
    .prepare(
      "INSERT INTO dvr_fragments VALUES (?,'missing-track','run','orphan',?,1,0,0,NULL,NULL,NULL,0)",
    )
    .run(id(), f.hashes.shared)
  check()
  assert.ok(
    recordingArchivePurgeCandidates(f.store.db, [f.ids.A]).sharedHashes.includes(f.hashes.shared),
  )
  peer.prepare("INSERT INTO dvr_recording_media VALUES ('orphan','purged','op',1,0)").run()
  assert.throws(() => recordingArchivePurgeCandidates(f.store.db, [f.ids.A]), /invalid/)
})

test('candidate queries use one WAL snapshot and preserve an enclosing transaction', async (t) => {
  const f = await lifecycleFixture(t)
  ensureRecordingLifecycleSchema(f.store)
  const peer = new DatabaseSync(f.path)
  t.after(() => peer.close())
  const before = recordingArchivePurgeCandidates(f.store.db, [f.ids.A])
  const prepare = f.store.db.prepare.bind(f.store.db)
  let changed = false
  f.store.db.prepare = (sql) => {
    if (!changed && sql.includes('SELECT m.recording_id id,m.state')) {
      changed = true
      peer
        .prepare('UPDATE dvr_fragments SET asset=? WHERE track_id=?')
        .run(f.hashes.key, f.tracks.K)
    }
    return prepare(sql)
  }
  try {
    assert.deepEqual(recordingArchivePurgeCandidates(f.store.db, [f.ids.A]), before)
  } finally {
    f.store.db.prepare = prepare
  }
  assert.ok(changed)
  assert.equal(f.store.db.isTransaction, false)
  assert.ok(
    recordingArchivePurgeCandidates(f.store.db, [f.ids.A]).sharedHashes.includes(f.hashes.key),
  )
  f.store.db.exec('BEGIN IMMEDIATE')
  try {
    f.store.run('UPDATE dvr_progress SET position=6 WHERE recording_id=?', f.ids.A)
    recordingArchivePurgeCandidates(f.store.db, [f.ids.A])
    assert.equal(f.store.db.isTransaction, true)
    assert.equal(
      f.store.one('SELECT position FROM dvr_progress WHERE recording_id=?', f.ids.A)!.position,
      6,
    )
  } finally {
    f.store.db.exec('ROLLBACK')
  }
})

test('missing or wrong lookup indexes refuse without rebuilding during a graph read; startup migrates old data intact', async (t) => {
  const f = await lifecycleFixture(t)
  const before = f.native(),
    archive = await f.archive()
  for (const name of indexes) f.store.db.exec(`DROP INDEX ${name}`)
  assert.throws(() => recordingArchivePurgeCandidates(f.store.db, [f.ids.A]), /indexes/)
  assert.equal(
    f.store.all(
      "SELECT name FROM sqlite_master WHERE name IN ('dvr_fragment_asset','dvr_fragment_init','dvr_fragment_key')",
    ).length,
    0,
  )
  // Reopen just as server startup does, before any capture worker or request.
  const migrated = new Store(f.path, { ...f.store.options })
  t.after(() => migrated.close())
  assert.equal(f.native(), before)
  assert.deepEqual(await f.archive(), archive)
  assert.deepEqual(
    recordingArchivePurgeCandidates(migrated.db, [f.ids.A]),
    partition(recordingArchivePurgeGraph(migrated.db, [f.ids.A])),
  )
  f.store.db.exec(
    'DROP INDEX dvr_fragment_key; CREATE INDEX dvr_fragment_key ON dvr_fragments(track_id)',
  )
  assert.throws(() => recordingArchivePurgeCandidates(f.store.db, [f.ids.A]), /indexes/)
  assert.equal(f.native(), before)
})

test("duplicate init and key history never drops another track's protection", async (t) => {
  const f = await lifecycleFixture(t)
  ensureRecordingLifecycleSchema(f.store)
  const insert = f.store.db.prepare('INSERT INTO dvr_fragments VALUES(?,?,?,?,?,4,0,0,?,?,NULL,0)')
  f.store.transaction(() => {
    for (let n = 0; n < 20000; n++)
      insert.run(
        id(),
        f.tracks.A,
        'duplicates',
        String(n),
        f.hashes.exclusive,
        f.hashes.init,
        f.hashes.key,
      )
  })
  f.store.run(
    "INSERT INTO dvr_recording_media VALUES (?,'purged','p',1,0),(?,'purged','p',1,0)",
    f.ids.B,
    f.ids.T,
  )
  let plan = recordingArchivePurgeCandidates(f.store.db, [f.ids.A])
  assert.deepEqual(plan.sharedHashes, [])
  f.store.run('UPDATE dvr_fragments SET init_asset=? WHERE track_id=?', f.hashes.key, f.tracks.K)
  plan = recordingArchivePurgeCandidates(f.store.db, [f.ids.A])
  assert.deepEqual(plan.sharedHashes, [f.hashes.key])
  assert.deepEqual(plan, partition(recordingArchivePurgeGraph(f.store.db, [f.ids.A])))
})

test('corrupt references outside the selection still refuse without a full graph scan', async (t) => {
  const f = await lifecycleFixture(t)
  for (const [column, value] of [
    ['asset', '../not-a-hash'],
    ['init_asset', 'X'.repeat(64)],
    ['key_asset', Buffer.alloc(64, 97)],
  ] as const) {
    f.store.db.exec('BEGIN IMMEDIATE')
    try {
      f.store.db
        .prepare(`UPDATE dvr_fragments SET ${column}=? WHERE track_id=?`)
        .run(value, f.tracks.K)
      assert.throws(() => recordingArchivePurgeCandidates(f.store.db, [f.ids.A]), /invalid/)
      assert.throws(() => recordingArchivePurgeGraph(f.store.db, [f.ids.A]), /invalid/)
    } finally {
      f.store.db.exec('ROLLBACK')
    }
  }
  ensureRecordingLifecycleSchema(f.store)
  f.store.run("INSERT INTO dvr_recording_media VALUES (?,'purged','p',1,0)", f.ids.K)
  const insert = f.store.db.prepare(
    "INSERT INTO dvr_fragments VALUES (?,?, 'bad','duplicate-'||?,'not-a-hash',1,0,0,NULL,NULL,NULL,0)",
  )
  f.store.transaction(() => {
    for (let n = 0; n < 20000; n++) insert.run(id(), f.tracks.K, String(n))
  })
  assert.deepEqual(
    recordingArchivePurgeCandidates(f.store.db, [f.ids.A]),
    partition(recordingArchivePurgeGraph(f.store.db, [f.ids.A])),
    'purged corrupt references are excluded, with duplicate history skipped',
  )
  f.store.db.exec(
    'DROP INDEX dvr_fragment_invalid_reference; CREATE INDEX dvr_fragment_invalid_reference ON dvr_fragments(id) WHERE asset IS NULL',
  )
  assert.throws(() => recordingArchivePurgeCandidates(f.store.db, [f.ids.A]), /indexes/)
})
