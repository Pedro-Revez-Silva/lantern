import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  open,
  writeFile,
  rm,
  symlink,
  link,
  utimes,
  mkdir,
  rename,
  readFile,
  rmdir,
} from 'node:fs/promises'
import { join } from 'node:path'
import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import {
  archiveAssetScope,
  recordingMediaScope,
  ARCHIVE_MEDIA_SCOPE,
} from '../src/server/archive-claims.ts'
import { RecordingArchiveLock } from '../src/server/recording-archive-lock.ts'
import { inspectRecordingOrphans } from '../src/server/recording-orphan-inventory.ts'
import { orphanFixture } from './helpers/recording-orphans.ts'

test('exact bounded inspection distinguishes an old verified orphan without changing rows, bytes or policy', async (t) => {
  const f = await orphanFixture(t),
    before = f.native(),
    archive = await f.archive()
  const fresh = await f.inspect()
  assert.equal(fresh.assessments[0].reason, 'recent')
  f.age()
  const result = await f.inspect()
  assert.equal(result.inspectionOnly, true)
  assert.deepEqual(result.assessments, [
    {
      hash: f.hash,
      state: 'review-candidate',
      reason: 'unreferenced-old-unowned',
      bytes: f.data.length,
    },
  ])
  assert.equal(f.native(), before)
  assert.deepEqual(await f.archive(), archive)
  assert.deepEqual(
    f.store.all("SELECT name FROM sqlite_master WHERE name LIKE 'recording_orphan%'"),
    [],
  )
  assert.equal(f.store.db.isTransaction, false)
})

test('every effective asset/init/key reference and hidden media is retained; purged history stays in its managed workflow', async (t) => {
  const f = await orphanFixture(t)
  f.age()
  for (const role of ['asset', 'init_asset', 'key_asset'] as const) {
    f.store.run('DELETE FROM dvr_fragments')
    f.addReference(f.hash, role)
    assert.equal((await f.inspect()).assessments[0].state, 'referenced', role)
  }
  f.store.db.exec(
    "CREATE TABLE dvr_recording_media(recording_id TEXT PRIMARY KEY,state TEXT,operation_id TEXT,revision INTEGER,updated_at INTEGER); INSERT INTO dvr_recording_media VALUES('recording','hidden','hide',1,0)",
  )
  assert.equal((await f.inspect()).assessments[0].state, 'referenced')
  f.store.run("UPDATE dvr_recording_media SET state='purged'")
  assert.equal((await f.inspect()).assessments[0].reason, 'purged-reference')
  f.store.run("UPDATE dvr_recording_media SET state='future'")
  assert.equal((await f.inspect()).assessments[0].reason, 'reference-unknown')
})

test('live and expired publishers, asset readers, archive fences and physical aliases remain protective', async (t) => {
  const f = await orphanFixture(t)
  f.age()
  const st = await f.stat(f.hash)
  for (const [kind, resources, reason] of [
    ['capture', [recordingMediaScope('recording')], 'publication-pending'],
    ['trim', [archiveAssetScope('b'.repeat(64))], 'publication-pending'],
    ['cache', [archiveAssetScope(f.hash)], 'owned'],
    ['playback', [ARCHIVE_MEDIA_SCOPE], 'owned'],
    [
      'import',
      [
        {
          kind: 'file',
          id: 'another-name',
          libraryId: 'library',
          device: String(st.dev),
          inode: String(st.ino),
        },
      ],
      'owned',
    ],
  ] as const) {
    const hold = acquireMediaClaim(f.store, kind, [...resources])
    try {
      assert.equal((await f.inspect()).assessments[0].reason, reason)
      f.store.run('UPDATE media_claims SET lease_until=0')
      assert.equal((await f.inspect()).assessments[0].reason, reason, 'expiry is not I/O closure')
    } finally {
      assert.equal(hold.release(), true)
    }
    assert.equal((await f.inspect()).assessments[0].state, 'review-candidate')
  }
})

test('file age is strict at 24h and cannot predate any unresolved archive owner', async (t) => {
  const f = await orphanFixture(t),
    s = await f.stat(f.hash)
  const newest = [s.birthtimeNs, s.ctimeNs, s.mtimeNs].reduce((a, b) => (a > b ? a : b))
  const boundary = Number(newest / 1000000n) + 86400000
  f.age(boundary)
  assert.equal((await f.inspect()).assessments[0].reason, 'recent')
  Date.now = () => boundary + 1
  assert.equal((await f.inspect()).assessments[0].state, 'review-candidate')
  const hold = acquireMediaClaim(f.store, 'playback', [recordingMediaScope('unrelated')])
  try {
    f.store.run('UPDATE media_claims SET created_at=?,lease_until=0', Number(newest / 1000000n))
    assert.equal((await f.inspect()).assessments[0].reason, 'claim-age')
    f.store.run('UPDATE media_claims SET created_at=?', boundary)
    assert.equal((await f.inspect()).assessments[0].state, 'review-candidate')
  } finally {
    hold.release()
  }
})

test('missing, corrupt, symlinked, hardlinked, oversized and future-clock entries stay unresolved', async (t) => {
  const f = await orphanFixture(t)
  f.age()
  await rm(f.file(f.hash))
  assert.equal((await f.inspect()).assessments[0].reason, 'missing')
  await symlink(join(f.root, 'foreign'), f.file(f.hash))
  assert.equal((await f.inspect()).assessments[0].reason, 'foreign-entry')
  await rm(f.file(f.hash))
  await writeFile(f.file(f.hash), f.data)
  await link(f.file(f.hash), join(f.root, 'alias'))
  assert.equal((await f.inspect()).assessments[0].reason, 'foreign-entry')
  await rm(join(f.root, 'alias'))
  await writeFile(f.file(f.hash), 'wrong content')
  assert.equal((await f.inspect()).assessments[0].reason, 'content-mismatch')
  const fd = await open(f.file(f.hash), 'r+')
  await fd.truncate(24 * 1048576 + 1)
  await fd.close()
  assert.equal((await f.inspect()).assessments[0].reason, 'oversized')
  await writeFile(f.file(f.hash), f.data)
  await utimes(f.file(f.hash), new Date(Date.now() + 1000), new Date(Date.now() + 1000))
  assert.equal((await f.inspect()).assessments[0].reason, 'clock-unknown')
})

test('missing indexes/owner schemas and malformed references are unknown; inspection creates no repair metadata', async (t) => {
  const f = await orphanFixture(t)
  f.age()
  f.store.db.exec('DROP INDEX dvr_fragment_asset')
  assert.equal((await f.inspect()).assessments[0].reason, 'indexes-unavailable')
  f.store.db.exec('CREATE INDEX dvr_fragment_asset ON dvr_fragments(asset,track_id)')
  f.addReference('not-a-content-hash')
  assert.equal((await f.inspect()).assessments[0].reason, 'reference-unknown')
  f.store.run('DELETE FROM dvr_fragments')
  f.addReference(f.hash)
  f.store.db.exec(
    "PRAGMA foreign_keys=OFF; UPDATE dvr_fragments SET track_id='missing-track'; PRAGMA foreign_keys=ON",
  )
  assert.equal((await f.inspect()).assessments[0].reason, 'reference-unknown')
  f.store.run('DELETE FROM dvr_fragments')
  f.store.db.exec('DROP TABLE media_claim_resources; DROP TABLE media_claims')
  assert.equal((await f.inspect()).assessments[0].reason, 'claim-unknown')
  assert.equal(f.store.one("SELECT 1 FROM sqlite_master WHERE name='media_claims'"), undefined)
})

test('restore markers, managed lifecycle storage and oversized owner evidence never become orphan candidates', async (t) => {
  const f = await orphanFixture(t)
  f.age()
  f.store.run("INSERT INTO settings VALUES('recording_purge_restored','1')")
  assert.equal((await f.inspect()).assessments[0].reason, 'restore-required')
  f.store.run("DELETE FROM settings WHERE key='recording_purge_restored'")
  await mkdir(join(f.recordingsRoot, 'lifecycle'), { mode: 0o700 })
  assert.equal((await f.inspect()).assessments[0].reason, 'managed-lifecycle')
  await rmdir(join(f.recordingsRoot, 'lifecycle'))
  f.store.db.exec(
    "PRAGMA foreign_keys=OFF; INSERT INTO media_claim_resources VALUES('missing-owner',0,'asset','unknown','archive:recordings',NULL,NULL); PRAGMA foreign_keys=ON",
  )
  assert.equal((await f.inspect()).assessments[0].reason, 'claim-unknown')
  f.store.run("DELETE FROM media_claim_resources WHERE claim_id='missing-owner'")
  f.store.transaction(() => {
    for (let i = 0; i < 257; i++) {
      f.store.run(
        "INSERT INTO media_claims VALUES (?,?,'playback',0,?)",
        'claim' + i,
        'owner',
        Date.now(),
      )
      f.store.run(
        "INSERT INTO media_claim_resources VALUES (?,0,'recording',?,'archive:recordings',NULL,NULL)",
        'claim' + i,
        'unrelated' + i,
      )
    }
  })
  assert.equal((await f.inspect()).assessments[0].reason, 'claim-budget')
  // Even unrelated legacy file rows can make a filtered SQL search expensive;
  // the resource budget applies before that search, not just to its matches.
  f.store.run("UPDATE media_claim_resources SET scope='file',library_id=NULL")
  assert.equal((await f.inspect()).assessments[0].reason, 'claim-budget')
})

test('short bounded reads hash the exact base64 content id, yield to timers and respect cancellation/locks', async (t) => {
  const f = await orphanFixture(t)
  const data = Buffer.alloc(1024 * 1024 + 5, 31),
    hash = await f.storage.put(data)
  f.age()
  const fd = await open(f.file(hash), 'r'),
    proto = Object.getPrototypeOf(fd),
    original = proto.read
  await fd.close()
  let ticks = 0,
    lockObserved = false
  const timer = setInterval(() => ticks++, 0)
  // Force short reads not divisible by three; this is the actual FileHandle
  // API, with actual disk I/O, not a fake media/hash implementation.
  const mocked = t.mock.method(proto, 'read', async function (this: unknown, ...args: any[]) {
    if (!lockObserved) {
      assert.throws(
        () => new RecordingArchiveLock(f.recordingsRoot, f.identity(), 'removal'),
        /being backed up or maintained/,
      )
      lockObserved = true
    }
    args[0] = args[0].subarray(0, 97)
    return original.apply(this, args)
  })
  try {
    assert.equal((await f.inspect([hash])).assessments[0].state, 'review-candidate')
    assert.ok(ticks > 0, 'real I/O pass handed time to the timer')
    assert.equal(lockObserved, true, 'the actual payload read held archive exclusion')
  } finally {
    clearInterval(timer)
    mocked.mock.restore()
  }
  const hold = new RecordingArchiveLock(f.recordingsRoot, f.identity(), 'removal')
  try {
    await assert.rejects(f.inspect([hash]), /being backed up or maintained/)
  } finally {
    hold.close()
  }
  const aborted = AbortSignal.abort(new Error('owned cancellation'))
  await assert.rejects(f.inspect([hash], aborted), /owned cancellation/)
  const free = new RecordingArchiveLock(f.recordingsRoot, f.identity(), 'removal')
  free.close()
})

test('operator command assesses selected hashes and rejects extra/malformed options before any media work', async (t) => {
  const f = await orphanFixture(t)
  const run = async (...args: string[]) => {
    const child = spawn(
      process.execPath,
      [
        '--max-old-space-size=96',
        '--experimental-strip-types',
        join(process.cwd(), 'scripts/operations.mts'),
        ...args,
      ],
      {
        cwd: f.root,
        env: { ...process.env, NODE_OPTIONS: '', TMPDIR: f.root },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let out = '',
      err = ''
    child.stdout.on('data', (b) => (out += b))
    child.stderr.on('data', (b) => (err += b))
    const [exit] = await once(child, 'close')
    return { exit, out, err }
  }
  const before = f.native(),
    archive = await f.archive()
  const result = await run(
    'inspect-orphans',
    '--database',
    f.database,
    '--recordings',
    f.recordingsRoot,
    '--asset',
    f.hash,
  )
  assert.equal(result.exit, 0, result.err)
  assert.equal(JSON.parse(result.out).assessments[0].reason, 'recent')
  const bad = await run(
    'inspect-orphans',
    '--database',
    f.database,
    '--recordings',
    f.recordingsRoot,
    '--asset',
    '../escape',
  )
  assert.equal(bad.exit, 1)
  const extra = await run(
    'inspect-orphans',
    '--database',
    f.database,
    '--recordings',
    f.recordingsRoot,
    '--asset',
    f.hash,
    '--destination',
    join(f.root, 'bad'),
  )
  assert.equal(extra.exit, 1)
  assert.equal(f.native(), before)
  assert.deepEqual(await f.archive(), archive)
})

test(
  'real peer publication during hashing and during a later asset invalidates the candidate evidence',
  { timeout: 15000 },
  async (t) => {
    const f = await orphanFixture(t)
    const later = await f.storage.put(Buffer.alloc(200003, 53))
    const laterStat = await f.stat(later)
    const descriptor = await open(f.file(later), 'r'),
      proto = Object.getPrototypeOf(descriptor),
      original = proto.read
    await descriptor.close()
    f.age()
    for (const mode of ['pin', 'reference']) {
      const child = fork(
        new URL('./helpers/recording-orphan-publisher.mts', import.meta.url),
        [f.database, f.recordingsRoot, f.hash, mode],
        {
          execArgv: ['--max-old-space-size=64', '--experimental-strip-types'],
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        },
      )
      let stderr = ''
      child.stderr!.on('data', (b) => (stderr += b))
      t.after(() => {
        if (child.exitCode === null) child.kill('SIGKILL')
      })
      assert.deepEqual((await once(child, 'message'))[0], { ready: true })
      let called = false
      const mocked = t.mock.method(proto, 'read', async function (this: any, ...args: any[]) {
        const result = await original.apply(this, args)
        const info = await this.stat({ bigint: true })
        // The reference is published while hashing the LATER asset, after the
        // first candidate's hash/metadata check had already completed.
        if (!called && (mode === 'pin' || info.ino === laterStat.ino)) {
          called = true
          child.send('publish')
          const response = (await once(child, 'message'))[0] as any
          assert.equal(response.published, true, JSON.stringify({ response, stderr }))
        }
        return result
      })
      try {
        const report = await f.inspect(mode === 'pin' ? [f.hash] : [f.hash, later])
        assert.equal(called, true)
        assert.equal(report.assessments[0].state, mode === 'pin' ? 'protected' : 'referenced')
        assert.equal(
          report.assessments[0].reason,
          mode === 'pin' ? 'publication-pending' : 'referenced',
        )
      } finally {
        mocked.mock.restore()
        child.send('stop')
        await once(child, 'exit')
      }
      if (mode === 'pin') assert.equal((await f.inspect()).assessments[0].state, 'review-candidate')
    }
  },
)

test('cancellation, same-content rewrites and a swapped asset directory close reads and never publish a candidate', async (t) => {
  const f = await orphanFixture(t),
    hash = await f.storage.put(Buffer.alloc(200003, 72))
  f.age()
  const descriptor = await open(f.file(hash), 'r'),
    proto = Object.getPrototypeOf(descriptor),
    original = proto.read
  await descriptor.close()
  for (const mode of ['cancel', 'rewrite', 'directory']) {
    const controller = new AbortController()
    let acted = false
    const mock = t.mock.method(proto, 'read', async function (this: any, ...args: any[]) {
      const result = await original.apply(this, args)
      if (!acted) {
        acted = true
        if (mode === 'cancel') controller.abort(new Error('cancelled during owned read'))
        if (mode === 'rewrite') await writeFile(f.file(hash), await readFile(f.file(hash)))
        if (mode === 'directory') {
          await rename(join(f.recordingsRoot, 'assets'), join(f.recordingsRoot, 'held-assets'))
          await mkdir(join(f.recordingsRoot, 'assets'))
        }
      }
      return result
    })
    try {
      if (mode === 'cancel')
        await assert.rejects(f.inspect([hash], controller.signal), /cancelled during owned read/)
      if (mode === 'rewrite')
        assert.equal((await f.inspect([hash])).assessments[0].reason, 'changed')
      if (mode === 'directory') await assert.rejects(f.inspect([hash]), /directories changed/)
      assert.equal(acted, true)
    } finally {
      mock.mock.restore()
      if (mode === 'directory') {
        await rm(join(f.recordingsRoot, 'assets'), { recursive: true })
        await rename(join(f.recordingsRoot, 'held-assets'), join(f.recordingsRoot, 'assets'))
      }
    }
    const free = new RecordingArchiveLock(f.recordingsRoot, f.identity(), 'removal')
    free.close()
  }
})

test('selection bounds and duplicate hashes refuse before opening a missing database', async () => {
  for (const hashes of [
    [],
    ['0'.repeat(64), '0'.repeat(64)],
    ['/path'],
    Array.from({ length: 33 }, (_, n) => n.toString(16).padStart(64, '0')),
  ])
    await assert.rejects(
      inspectRecordingOrphans({
        database: '/missing-generated-fixture/db',
        recordingsRoot: '/missing-generated-fixture/archive',
        hashes,
      }),
      /1–32 distinct/,
    )
})

test('a caller changing its selection during an asynchronous read cannot expand the inspected scope', async (t) => {
  const f = await orphanFixture(t),
    other = await f.storage.put(Buffer.from('another generated asset'))
  f.age()
  const hashes = [f.hash]
  const descriptor = await open(f.file(f.hash), 'r'),
    proto = Object.getPrototypeOf(descriptor),
    original = proto.read
  await descriptor.close()
  let changed = false
  const mock = t.mock.method(proto, 'read', async function (this: any, ...args: any[]) {
    const result = await original.apply(this, args)
    if (!changed) {
      changed = true
      hashes.push(other)
    }
    return result
  })
  try {
    const report = await f.inspect(hashes)
    assert.equal(changed, true)
    assert.deepEqual(
      report.assessments.map((r) => r.hash),
      [f.hash],
    )
  } finally {
    mock.mock.restore()
  }
})
