/**
 * Storage upgrade of reviewed episode ranges from the two-range releases
 * (`CHECK(ordinal IN (1,2))`, version 1) to 2–8 ranges (version 2), on real
 * file-backed SQLite populated through the production handler: ids, review
 * receipts, immutable registration facts, ranges, grants, per-range positions,
 * viewing associations and ordinary history are kept exactly; foreign keys,
 * unique keys, the index and append-only triggers survive; a failed or
 * interrupted upgrade leaves the legacy database exactly as it was; a first
 * lazy use inside a caller's transaction refuses without writes; backups of
 * either version restore. docs/combined-episode-segments.md ("Storage").
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { HttpError, Store } from '../src/server/store.ts'
import { profileDto, selectProfile } from '../src/server/domain.ts'
import { ensureSegmentSchema, segmentSchemaVersion } from '../src/server/episode-segments.ts'
import { mediaVersions } from '../src/server/media-versions.ts'
import { ensureCatalogueIdentitySchema } from '../src/server/catalogue-identities.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import type { MediaVersionList } from '../src/lib/media-versions.ts'
import type { PlaybackSession, Title } from '../src/lib/types.ts'
import { combinedFixture, open, register, seg, sha256 } from './helpers/combined-episodes.ts'
import {
  LEGACY_V1,
  databaseState,
  fileState,
  requester,
  segmentObjects,
  stateChanges,
  toLegacyV1,
} from './helpers/segment-storage.ts'

/**
 * A two-range registration with real child state, written by the production
 * handler, then stored in the exact legacy table shape. Owner: e1 at 6.5 s,
 * e2 completed; guest: e1 at 3.25 s; manual history for the ordinary e3.
 */
async function populated(t: TestContext) {
  const f = await combinedFixture(t)
  const { preview, receipt } = await register(f)
  const a = seg(receipt, 'show-e1'),
    b = seg(receipt, 'show-e2')
  const save = async (session: PlaybackSession, body: Record<string, unknown>) =>
    assert.equal(
      (
        await f.request('POST', 'media-versions/show/progress', {
          fileId: receipt.fileId,
          grant: session.progressGrant,
          duration: session.duration,
          completed: false,
          ...body,
        })
      ).status,
      200,
    )
  const sa = await open(f, 'show-e1', a)
  await save(sa, {
    itemId: 'show-e1',
    segmentId: a,
    position: 6.5,
    sessionKey: 'legacy-owner-a-session-0001',
  })
  const sb = await open(f, 'show-e2', b)
  await save(sb, {
    itemId: 'show-e2',
    segmentId: b,
    position: sb.duration,
    completed: true,
    sessionKey: 'legacy-owner-b-session-0001',
  })
  assert.equal(
    (await f.request('POST', 'watched/show', { watched: true, episodeId: 'show-e3' })).status,
    200,
  )
  await selectProfile(f.store, f.device, f.guestId)
  const ga = await open(f, 'show-e1', a)
  await save(ga, {
    itemId: 'show-e1',
    segmentId: a,
    position: 3.25,
    sessionKey: 'legacy-guest-a-session-0001',
  })
  await selectProfile(f.store, f.device, f.ownerId)
  for (const s of [sa, sb, ga]) await f.request('POST', `playback/${s.id}/stop`, {})
  const counts = {
    sets: f.count('combined_episode_sets'),
    segments: f.count('episode_file_segments'),
    positions: f.count('episode_segment_progress'),
    viewings: f.count('episode_segment_viewings'),
    grants: f.count('episode_segment_grants'),
    staging: f.count('combined_episode_staging'),
  }
  assert.deepEqual(counts, {
    sets: 1,
    segments: 2,
    positions: 3,
    viewings: 3,
    grants: 3,
    staging: counts.staging,
  })
  assert.ok(counts.staging >= 2)
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  f.store.close()
  toLegacyV1(f.database)
  // As at startup: the identity ledger (whose backfill records an observation
  // for every readable catalogue row) and library schema come first, so state
  // comparisons below isolate the reviewed range storage upgrade.
  const reopen = () => {
    const store = new Store(f.database, f.store.options)
    t.after(() => store.close())
    ensureCatalogueIdentitySchema(store)
    ensureLibrarySchema(store)
    return store
  }
  return { f, preview, receipt, a, b, reopen }
}
const enforced = (store: Store) => Number(store.one('PRAGMA foreign_keys')!.foreign_keys)

test('a populated two-range database upgrades in place with ids, receipts, children and history intact', async (t) => {
  const { f, preview, receipt, a, b, reopen } = await populated(t)
  const store = reopen()
  assert.equal(segmentSchemaVersion(store), 1)
  const before = databaseState(store.db)
  ensureSegmentSchema(store)
  assert.equal(segmentSchemaVersion(store), 2)
  const after = databaseState(store.db)
  // Only the table definition changed: no row of any table, no other object.
  assert.deepEqual(stateChanges(before, after), {
    tables: [],
    schema: ['table:episode_file_segments'],
  })
  assert.match(after.schema['table:episode_file_segments'], /CHECK\(ordinal BETWEEN 1 AND 8\)/)
  assert.match(
    after.schema['table:episode_file_segments'],
    /UNIQUE\(set_id,ordinal\), UNIQUE\(set_id,episode_id\)/,
  )
  for (const key of [
    'index:episode_file_segments_episode',
    'trigger:episode_file_segments_no_delete',
    'trigger:episode_file_segments_no_update',
  ] as const)
    assert.equal(after.schema[key], LEGACY_V1[key])
  assert.equal(enforced(store), 1)
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), [])
  assert.equal(store.one('PRAGMA integrity_check')!.integrity_check, 'ok')
  assert.equal(store.db.isTransaction, false)

  // The production handler serves the upgraded state as before.
  const http = requester(store, f.raw)
  const title = await http.json<Title>('GET', 'titles/show')
  assert.deepEqual(
    title.episodes.map((e) => [e.id, e.playable?.segmentId ?? e.playable?.kind ?? null]),
    [
      ['show-e1', a],
      ['show-e2', b],
      ['show-e3', 'file'],
      ['show-e4', null],
    ],
  )
  const versions = (episode: string) =>
    http.json<MediaVersionList>('GET', `media-versions/show?episode=${episode}`)
  assert.deepEqual(
    [
      (await versions('show-e1')).versions[0].resume.position,
      (await versions('show-e2')).versions[0].resume.completed,
    ],
    [6.5, true],
  )
  await selectProfile(store, f.device, f.guestId)
  assert.equal((await versions('show-e1')).versions[0].resume.position, 3.25)
  await selectProfile(store, f.device, f.ownerId)
  // A lost reply of the legacy confirmation still replays its original receipt.
  const replay = await http.json<{
    setId: string
    replayed: boolean
    segments: { segmentId: string; ordinal: number; episodeId: string }[]
  }>('POST', `manage/combined-episodes/previews/${preview.id}/confirm`, {
    digest: preview.digest,
    acknowledge: true,
  })
  assert.equal(replay.replayed, true)
  assert.equal(replay.setId, receipt.setId)
  assert.deepEqual(replay.segments, [
    { segmentId: a, ordinal: 1, episodeId: 'show-e1' },
    { segmentId: b, ordinal: 2, episodeId: 'show-e2' },
  ])
  // Append-only triggers and child foreign keys are enforced on the new table.
  assert.throws(() => store.run('UPDATE episode_file_segments SET first_frame=0'), /immutable/)
  assert.throws(() => store.run('DELETE FROM episode_file_segments'), /immutable/)
  assert.throws(
    () =>
      store.run(
        "INSERT INTO episode_segment_progress VALUES (?,'missing-segment','show','show-e1',1,2,0,0,0)",
        f.ownerId,
      ),
    /FOREIGN KEY/,
  )
  // The ordinal bound is now 1–8 (checked, then rolled back).
  const set = store.one('SELECT * FROM combined_episode_sets')!
  const insert = (ordinal: number, episode: string) =>
    store.run(
      "INSERT INTO episode_file_segments VALUES (lower(hex(randomblob(16))),?,?,'show',?,400,401,40,41,'{}')",
      set.id,
      ordinal,
      episode,
    )
  store.db.exec('BEGIN')
  try {
    insert(3, 'show-e3')
    insert(8, 'show-e4')
    assert.throws(() => insert(9, 'other-e1'), /CHECK/)
    assert.throws(() => insert(0, 'other-e1'), /CHECK/)
  } finally {
    store.db.exec('ROLLBACK')
  }
  assert.equal(store.one('SELECT COUNT(*) n FROM episode_file_segments')!.n, 2)
  // New grant-bound progress on an upgraded range is still independent.
  const session = await (async () => {
    const result = await http.json<PlaybackSession>('POST', 'media-versions/show/playback', {
      episodeId: 'show-e1',
      fileId: receipt.fileId,
      segmentId: a,
      mode: 'auto',
    })
    return result
  })()
  assert.equal(
    (
      await http.request('POST', 'media-versions/show/progress', {
        itemId: 'show-e1',
        fileId: receipt.fileId,
        segmentId: a,
        grant: session.progressGrant,
        position: 7,
        duration: session.duration,
        completed: false,
        sessionKey: 'upgraded-owner-a-session-0001',
      })
    ).status,
    200,
  )
  assert.equal(
    store.one(
      'SELECT position FROM episode_segment_progress WHERE profile_id=? AND segment_id=?',
      f.guestId,
      a,
    )!.position,
    3.25,
  )
  await http.request('POST', `playback/${session.id}/stop`, {})
  // Reopening is a no-op upgrade: same version, same rows.
  const settled = databaseState(store.db)
  store.close()
  const again = reopen()
  ensureSegmentSchema(again)
  assert.equal(segmentSchemaVersion(again), 2)
  assert.deepEqual(stateChanges(settled, databaseState(again.db)), { tables: [], schema: [] })
  assert.equal(await sha256(f.source.path), f.hashes.source)
})

test('a failed or interrupted upgrade leaves the legacy database exactly as it was', async (t) => {
  const { f, reopen } = await populated(t)
  // A failure inside the upgrade (here: its new table's name is taken) rolls back.
  const store = reopen()
  store.db.exec('CREATE TABLE episode_file_segments_v2 (blocker TEXT)')
  const before = databaseState(store.db)
  assert.throws(() => ensureSegmentSchema(store), /already exists/)
  assert.deepEqual(stateChanges(before, databaseState(store.db)), { tables: [], schema: [] })
  assert.deepEqual(segmentObjects(store.db), LEGACY_V1)
  assert.equal(segmentSchemaVersion(store), 1)
  assert.equal(enforced(store), 1)
  assert.equal(store.db.isTransaction, false)
  store.db.exec('DROP TABLE episode_file_segments_v2')
  // An object Lantern did not create on the table is never silently dropped.
  store.db.exec('CREATE INDEX episode_file_segments_extra ON episode_file_segments(set_id)')
  const extra = databaseState(store.db)
  assert.throws(() => ensureSegmentSchema(store), /could not upgrade/)
  assert.deepEqual(stateChanges(extra, databaseState(store.db)), { tables: [], schema: [] })
  store.db.exec('DROP INDEX episode_file_segments_extra')
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  store.close()

  // A process killed after the drop and rename, before commit: the journal rolls it back.
  const legacy = fileState(f.database)
  const child = join(f.root, 'interrupt-upgrade.mts')
  const source = (path: string) => pathToFileURL(resolve(path)).href
  await writeFile(
    child,
    `import { Store } from ${JSON.stringify(source('src/server/store.ts'))}
import { ensureSegmentSchema } from ${JSON.stringify(source('src/server/episode-segments.ts'))}
const store = new Store(process.argv[2])
const exec = store.db.exec.bind(store.db)
let renamed = false
store.db.exec = (sql) => {
  const result = exec(sql)
  if (sql.startsWith('ALTER TABLE episode_file_segments_v2 RENAME')) renamed = true
  else if (renamed && sql.includes('episode_file_segments_no_delete')) process.kill(process.pid, 'SIGKILL')
  return result
}
ensureSegmentSchema(store)
console.log('not interrupted')
`,
  )
  const run = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--max-old-space-size=2048', child, f.database],
    { encoding: 'utf8', timeout: 60000 },
  )
  assert.equal(run.signal, 'SIGKILL', `${run.stdout}${run.stderr}`)
  const recovered = fileState(f.database)
  assert.deepEqual(stateChanges(legacy, recovered), { tables: [], schema: [] })
  const check = new DatabaseSync(f.database)
  try {
    assert.deepEqual(segmentObjects(check), LEGACY_V1)
    assert.equal(
      check.prepare("SELECT 1 FROM sqlite_master WHERE name='episode_file_segments_v2'").get(),
      undefined,
    )
  } finally {
    check.close()
  }
  // The next start upgrades normally.
  const next = reopen()
  ensureSegmentSchema(next)
  assert.equal(segmentSchemaVersion(next), 2)
  assert.deepEqual(stateChanges(recovered, databaseState(next.db)).tables, [])
})

test('a first lazy use inside a transaction refuses with no writes; outside it upgrades once across connections', async (t) => {
  const { f, a, reopen } = await populated(t)
  const first = reopen(),
    second = reopen()
  const before = databaseState(first.db)
  assert.throws(
    () => first.transaction(() => ensureSegmentSchema(first)),
    (error: unknown) => error instanceof HttpError && error.status === 503,
  )
  assert.deepEqual(stateChanges(before, databaseState(first.db)), { tables: [], schema: [] })
  assert.equal(segmentSchemaVersion(first), 1)
  assert.equal(enforced(first), 1)
  // The first production request outside a transaction upgrades lazily.
  const title = await requester(first, f.raw).json<Title>('GET', 'titles/show')
  assert.equal(title.episodes.find((e) => e.id === 'show-e1')!.playable?.segmentId, a)
  assert.equal(segmentSchemaVersion(first), 2)
  const upgraded = databaseState(first.db)
  assert.deepEqual(stateChanges(before, upgraded), {
    tables: [],
    schema: ['table:episode_file_segments'],
  })
  // A connection opened before the upgrade re-checks under its lock and does nothing.
  ensureSegmentSchema(second)
  assert.deepEqual(stateChanges(upgraded, databaseState(second.db)), { tables: [], schema: [] })
  const list = (
    await requester(second, f.raw).json<MediaVersionList>(
      'GET',
      'media-versions/show?episode=show-e1',
    )
  ).versions[0]
  assert.deepEqual([list.segmentId, list.resume.position], [a, 6.5])
})

test('backups of a legacy and of an upgraded database both restore with their ranges and positions', async (t) => {
  const { f, a, reopen } = await populated(t)
  const facts = (database: string) => {
    const state = fileState(database)
    return Object.fromEntries(
      [
        'combined_episode_sets',
        'episode_file_segments',
        'episode_segment_progress',
        'episode_segment_viewings',
        'progress',
        'viewing_sessions',
        'files',
        'episodes',
      ].map((name) => [name, state.tables[name]]),
    )
  }
  const legacyFacts = facts(f.database)
  const legacyBackup = join(f.root, 'backup-v1'),
    legacyRestored = join(f.root, 'restored-v1')
  await createBackup({ database: f.database, destination: legacyBackup })
  const fromLegacy = await restoreBackup({ source: legacyBackup, destination: legacyRestored })
  const restoredLegacy = new DatabaseSync(fromLegacy.database, { readOnly: true })
  try {
    assert.deepEqual(segmentObjects(restoredLegacy), LEGACY_V1)
    // Restore's own contract: unconfirmed tokens/reviews and every grant are gone.
    assert.equal(
      restoredLegacy.prepare('SELECT COUNT(*) n FROM episode_segment_grants').get()!.n,
      0,
    )
  } finally {
    restoredLegacy.close()
  }
  assert.deepEqual(facts(fromLegacy.database), legacyFacts)
  const back = new Store(fromLegacy.database, f.store.options)
  t.after(() => back.close())
  ensureSegmentSchema(back)
  assert.equal(segmentSchemaVersion(back), 2)
  assert.deepEqual(facts(fromLegacy.database), legacyFacts)
  // Restore signs devices out; resolve as the stored owner profile directly.
  const owner = profileDto(
    back.one(
      'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
      f.ownerId,
    )!,
  )
  const list = mediaVersions(back, owner, 'show', 'show-e1')
  assert.deepEqual([list.versions[0].segmentId, list.versions[0].resume.position], [a, 6.5])

  // An upgraded database backs up and restores as version 2 with the same facts.
  const upgraded = reopen()
  ensureSegmentSchema(upgraded)
  upgraded.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const upgradedFacts = facts(f.database)
  assert.deepEqual(upgradedFacts, legacyFacts)
  const v2Backup = join(f.root, 'backup-v2'),
    v2Restored = join(f.root, 'restored-v2')
  await createBackup({ database: f.database, destination: v2Backup })
  const fromV2 = await restoreBackup({ source: v2Backup, destination: v2Restored })
  const restoredV2 = new Store(fromV2.database, f.store.options)
  t.after(() => restoredV2.close())
  assert.equal(segmentSchemaVersion(restoredV2), 2)
  const before = databaseState(restoredV2.db)
  ensureSegmentSchema(restoredV2)
  assert.deepEqual(stateChanges(before, databaseState(restoredV2.db)), { tables: [], schema: [] })
  assert.deepEqual(facts(fromV2.database), legacyFacts)
})
