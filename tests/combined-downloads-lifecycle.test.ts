/**
 * Reviewed combined-download import lifecycle (docs/combined-download-review.md):
 * full v1/hybrid/v2 identity proofs, fresh local availability (root mapping
 * drift fails closed and recovers; a downloader that is down or forgot the
 * torrent does not stop playback), old-server fail-closed origin, backup and
 * restore, and a genuine legacy (version 1) range table upgraded at startup.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/server/store.ts'
import { active, attachAccount, selectProfile } from '../src/server/domain.ts'
import {
  libraryFor,
  ensureSegmentSchema,
  segmentSchemaVersion,
} from '../src/server/episode-segments.ts'
import { LIBRARY_ID_PATTERN } from '../src/lib/library-sources.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import {
  combinedDownloadStatus,
  confirmCombinedDownload,
  inspectCombinedDownload,
  reviewCombinedDownload,
} from '../src/server/combined-downloads.ts'
import type { Title } from '../src/lib/types.ts'
import type {
  CombinedDownloadFacts,
  CombinedDownloadStatus,
} from '../src/lib/combined-downloads.ts'
import type { CombinedTitleRegistrations } from '../src/lib/combined-episodes.ts'
import { MULTI_PARTS, MULTI_RANGES, RANGE_A, RANGE_B, sha256 } from './helpers/combined-episodes.ts'
import { PATH, TITLE, chunkFile, downloadFixture, playlist } from './helpers/combined-downloads.ts'
import { databaseState, toLegacyV1 } from './helpers/segment-storage.ts'

const two = [
  { episodeId: 'pack-e1', ...RANGE_A },
  { episodeId: 'pack-e2', ...RANGE_B },
]

for (const version of ['hybrid', 'v2'] as const)
  test(`a ${version} download is imported only with its full proven identity`, async (t) => {
    const f = await downloadFixture(t, { version })
    const facts = await f.inspect()
    assert.equal(facts.torrent.version, version)
    const receipt = await f.confirm(await f.review(two))
    const proof = JSON.parse(f.store.one('SELECT proof FROM combined_download_imports')!.proof)
    const built = f.state.torrents[0]
    assert.deepEqual(
      [proof.torrent.v1, proof.torrent.v2, proof.torrent.complete],
      [built.infohash_v1 || null, built.infohash_v2, true],
    )
    assert.equal(proof.torrent.v2.length, 64, 'the full v2 hash, never the truncated TorrentID')
    assert.equal(receipt.available, true)
    assert.equal(await sha256(f.combined), f.hashes.combined)
  })

test('availability is checked locally at every access: mapping drift fails closed and recovers; the downloader is not needed', async (t) => {
  const f = await downloadFixture(t)
  const receipt = await f.confirm(await f.review(two))
  const playable = async () =>
    (await f.json<Title>('GET', `titles/${TITLE}`)).episodes.find((e) => e.id === 'pack-e1')!
      .playable?.kind ?? null
  assert.equal(await playable(), 'segment')
  // The downloader is down and has forgotten the torrent: playback still works.
  const url = f.store.options.qbittorrentUrl!
  f.state.torrents.length = 0
  f.store.options.qbittorrentUrl = 'http://127.0.0.1:9/qb/'
  const session = await f.open('pack-e1', receipt)
  const list = await playlist(f, session, '180')
  await chunkFile(f, session, list.uris[0])
  f.store.options.qbittorrentUrl = url
  // A changed downloader-side mapping makes every range unavailable, and back.
  f.store.options.downloadClientPath = '/srv/torrents'
  assert.equal(await playable(), null)
  assert.notEqual((await f.request('GET', `playback/${session.id}/${list.uris[0]}`)).status, 200)
  const registrations = await f.json<CombinedTitleRegistrations>(
    'GET',
    `manage/combined-episodes/titles/${TITLE}`,
  )
  assert.deepEqual(
    registrations.registrations.map((r) => [r.available, r.unavailable]),
    [[false, 'download']],
  )
  f.store.options.downloadClientPath = '/downloads'
  assert.equal(await playable(), 'segment')
  // The same directory reached through another configured root path is a new mapping.
  const alias = join(f.root, 'downloads-link')
  await symlink(f.downloads, alias)
  const root = f.store.options.downloadRoot!
  f.store.options.downloadRoot = alias
  assert.equal(await playable(), null)
  f.store.options.downloadRoot = root
  assert.equal(await playable(), 'segment')
  // An older server reads the origin as a library id: none can match, so it fails closed.
  const set = f.store.one('SELECT * FROM combined_episode_sets')!
  assert.equal(LIBRARY_ID_PATTERN.test(set.library_id), false)
  assert.equal(libraryFor(f.store, set.library_id, set.path), null)
  // Immutable records.
  assert.throws(() => f.store.run("UPDATE combined_download_imports SET evidence='x'"), /immutable/)
  assert.throws(() => f.store.run('DELETE FROM combined_download_imports'), /immutable/)
  assert.equal(await sha256(f.combined), f.hashes.combined)
})

test('backup and restore keep the import, ranges and receipt; pending tokens and reviews do not survive', async (t) => {
  const f = await downloadFixture(t)
  const review = await f.review(two)
  const receipt = await f.confirm(review)
  // An unconfirmed candidate token of the other payload file (inspection only).
  const other = await f.request('GET', `${PATH}/jobs/${f.job.id}/candidates/${f.otherIndex}`)
  assert.equal(other.status, 200, JSON.stringify(other.data))
  const session = await f.open('pack-e2', receipt)
  assert.ok(session.progressGrant)
  // Two unconfirmed candidate tokens: the imported file's and the other file's.
  assert.equal(
    f.count("combined_download_staging WHERE confirmed_at IS NULL AND kind='candidate'"),
    2,
  )
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const backup = join(f.root, 'backup'),
    restored = join(f.root, 'restored')
  await createBackup({ database: f.database, destination: backup })
  const result = await restoreBackup({ source: backup, destination: restored })
  const original = databaseState(f.store.db)
  const db = new DatabaseSync(result.database, { readOnly: true })
  try {
    const copy = databaseState(db)
    for (const table of [
      'combined_download_imports',
      'combined_episode_sets',
      'episode_file_segments',
      'files',
      'download_files',
      'catalogued_file_identities',
      'acquisition_audit',
    ])
      assert.deepEqual(copy.tables[table], original.tables[table], table)
    assert.deepEqual(
      db
        .prepare('SELECT id,confirmed_at IS NOT NULL confirmed FROM combined_download_staging')
        .all()
        .map((r) => [r.id, r.confirmed]),
      [[review.id, 1]],
    )
    assert.equal(
      (db.prepare('SELECT COUNT(*) n FROM episode_segment_grants').get() as { n: number }).n,
      0,
    )
  } finally {
    db.close()
  }
  const back = new Store(result.database, f.store.options)
  t.after(() => back.close())
  // Restore signs every device out; sign this one in again.
  back.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', f.device, Date.now() + 864e5)
  attachAccount(back, f.device, f.account)
  await selectProfile(back, f.device, f.ownerId)
  const fresh = () => active(back, f.device)
  const status: CombinedDownloadStatus = combinedDownloadStatus(back, fresh, review.id)
  assert.equal(status.state, 'confirmed')
  assert.equal(status.receipt!.setId, receipt.setId)
  assert.equal(status.receipt!.available, true)
  const replay = await confirmCombinedDownload(back, fresh, review.id, {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(replay.replayed, true)
  assert.equal(back.one('SELECT COUNT(*) n FROM combined_download_imports')!.n, 1)
})

test('a genuine version 1 range database upgrades at startup and then imports four ranges', async (t) => {
  const f = await downloadFixture(t, { parts: MULTI_PARTS })
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  // The release before more than two ranges: version 1 storage, no download tables.
  toLegacyV1(f.database)
  const legacy = new DatabaseSync(f.database, { readOnly: true })
  assert.equal(
    legacy
      .prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'combined_download%'")
      .get()!.n,
    0,
  )
  legacy.close()
  const store = new Store(f.database, f.store.options)
  t.after(() => store.close())
  assert.equal(segmentSchemaVersion(store), 1)
  ensureSegmentSchema(store)
  assert.equal(segmentSchemaVersion(store), 2)
  const fresh = () => active(store, f.device)
  const facts: CombinedDownloadFacts = await inspectCombinedDownload(
    store,
    fresh,
    f.job.id,
    String(f.index),
  )
  const review = await reviewCombinedDownload(store, fresh, {
    candidateId: facts.candidateId,
    ranges: (['A', 'B', 'C', 'D'] as const).map((name, i) => ({
      episodeId: `pack-e${i + 1}`,
      ...MULTI_RANGES[name],
    })),
    evidence: 'Checked every boundary by eye.',
  })
  const receipt = await confirmCombinedDownload(store, fresh, review.id, {
    digest: review.digest,
    acknowledge: true,
  })
  assert.deepEqual(
    receipt.segments.map((s) => s.ordinal),
    [1, 2, 3, 4],
  )
  assert.equal(receipt.available, true)
})
