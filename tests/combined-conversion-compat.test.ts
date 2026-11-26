/**
 * Existing-file range conversion beside existing range storage
 * (docs/existing-file-range-conversion.md): a genuine two-range release
 * database (version 1 table shape) with a never-catalogued registration,
 * receipts and per-range positions is upgraded as at startup; then an
 * ordinarily scanned whole episode file in the same library is converted. The
 * legacy registration, its receipt replay and resume are unchanged, and the
 * never-catalogued registration flow still refuses the catalogued file.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Store } from '../src/server/store.ts'
import { ensureCatalogueIdentitySchema } from '../src/server/catalogue-identities.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import { ensureSegmentSchema, segmentSchemaVersion } from '../src/server/episode-segments.ts'
import { scanLibrary } from '../src/server/library.ts'
import type { MediaVersionList } from '../src/lib/media-versions.ts'
import type { CombinedReceipt, CombinedTitleRegistrations } from '../src/lib/combined-episodes.ts'
import type {
  CombinedConversionPreview,
  CombinedConversionReceipt,
} from '../src/lib/combined-conversion.ts'
import type { PlaybackSession } from '../src/lib/types.ts'
import {
  RANGE_A,
  RANGE_B,
  combinedFixture,
  combinedSource,
  open,
  register,
  seg,
  sha256,
} from './helpers/combined-episodes.ts'
import { databaseState, requester, stateChanges, toLegacyV1 } from './helpers/segment-storage.ts'
import type { CombinedDirectoryPage } from '../src/lib/combined-episodes.ts'

test('a legacy two-range database upgrades, then converts a catalogued file beside its registration', async (t) => {
  const f = await combinedFixture(t)
  const legacy = await register(f)
  const a = seg(legacy.receipt, 'show-e1')
  const session = await open(f, 'show-e1', a)
  assert.equal(
    (
      await f.request('POST', 'media-versions/show/progress', {
        itemId: 'show-e1',
        fileId: legacy.receipt.fileId,
        segmentId: a,
        grant: session.progressGrant,
        position: 6.5,
        duration: session.duration,
        completed: false,
        sessionKey: 'compat-legacy-owner-0001',
      })
    ).status,
    200,
  )
  await f.request('POST', `playback/${session.id}/stop`, {})
  // A second, ordinary whole episode file is catalogued by a normal scan.
  const second = await combinedSource(join(f.media, 'Show'), 'Show.S01E04')
  await scanLibrary(f.store)
  const whole = f.store.one('SELECT * FROM files WHERE path=?', second.path)!
  assert.equal(whole.episode_id, 'show-e4')
  const hash = await sha256(second.path)
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  f.store.close()
  toLegacyV1(f.database)

  // As at startup: identity ledger and library schema, then the range storage upgrade.
  const store = new Store(f.database, f.store.options)
  t.after(() => store.close())
  ensureCatalogueIdentitySchema(store)
  ensureLibrarySchema(store)
  assert.equal(segmentSchemaVersion(store), 1)
  ensureSegmentSchema(store)
  assert.equal(segmentSchemaVersion(store), 2)
  const http = requester(store, f.raw)
  const upgraded = databaseState(store.db)

  // The legacy receipt replays and its resume is intact.
  const replay = await http.json<CombinedReceipt>(
    'POST',
    `manage/combined-episodes/previews/${legacy.preview.id}/confirm`,
    { digest: legacy.preview.digest, acknowledge: true },
  )
  assert.deepEqual([replay.replayed, replay.setId], [true, legacy.receipt.setId])
  const resume = await http.json<MediaVersionList>('GET', 'media-versions/show?episode=show-e1')
  assert.deepEqual([resume.versions[0].segmentId, resume.versions[0].resume.position], [a, 6.5])

  // Navigate to the catalogued file: no registration token, a conversion token.
  const libraries = await http.json<{ libraries: { root: string }[] }>(
    'GET',
    'manage/combined-episodes/libraries',
  )
  const top = await http.json<CombinedDirectoryPage>(
    'GET',
    `manage/combined-episodes/directories/${libraries.libraries[0].root}`,
  )
  const folder = top.entries.find((e) => e.kind === 'directory' && e.name === 'Show')!
  assert.ok(folder.kind === 'directory')
  const page = await http.json<CombinedDirectoryPage>(
    'GET',
    `manage/combined-episodes/directories/${folder.token}`,
  )
  const entry = page.entries.find((e) => e.name === 'Show.S01E04.mov')!
  const registered = page.entries.find((e) => e.name === 'Show.S01E01-E02.mov')!
  assert.ok(entry.kind === 'video' && registered.kind === 'video')
  assert.deepEqual([entry.status, entry.token], ['catalogued', null])
  assert.deepEqual([registered.status, registered.conversionToken ?? null], ['registered', null])
  const refused = await http.request('POST', 'manage/combined-episodes/previews', {
    candidateId: entry.conversionToken,
    titleId: 'show',
    ranges: [
      { episodeId: 'show-e3', ...RANGE_A },
      { episodeId: 'show-e4', ...RANGE_B },
    ],
  })
  assert.equal(refused.status, 404)
  const preview = await http.json<CombinedConversionPreview>(
    'POST',
    'manage/combined-episodes/conversions',
    {
      candidateId: entry.conversionToken,
      titleId: 'show',
      ranges: [
        { episodeId: 'show-e3', ...RANGE_A },
        { episodeId: 'show-e4', ...RANGE_B },
      ],
    },
    201,
  )
  const receipt = await http.json<CombinedConversionReceipt>(
    'POST',
    `manage/combined-episodes/conversions/${preview.id}/confirm`,
    { digest: preview.digest, acknowledge: true },
  )
  assert.equal(receipt.fileId, whole.id)
  assert.deepEqual(
    stateChanges(upgraded, databaseState(store.db)).tables.filter(
      (name) => !['combined_episode_staging', 'combined_episode_conversions'].includes(name),
    ),
    ['combined_episode_sets', 'episode_file_segments', 'files'],
  )
  // e3: its ordinary whole file first, then the new range (physical catalogue order).
  const e3 = await http.json<MediaVersionList>('GET', 'media-versions/show?episode=show-e3')
  assert.deepEqual(
    e3.versions.map((v) => v.sourceKind),
    ['file', 'segment'],
  )
  const ranged = await http.json<PlaybackSession>('POST', 'media-versions/show/playback', {
    episodeId: 'show-e4',
    fileId: whole.id,
    segmentId: seg(receipt, 'show-e4'),
    mode: 'auto',
  })
  assert.equal(ranged.segmentId, seg(receipt, 'show-e4'))
  const list = await http.json<CombinedTitleRegistrations>(
    'GET',
    'manage/combined-episodes/titles/show',
  )
  assert.deepEqual(
    list.registrations.map((r) => [r.setId, r.conversion?.from.number ?? null]),
    [
      [legacy.receipt.setId, null],
      [receipt.setId, 4],
    ],
  )
  // The legacy position is still there and still resumes.
  const again = await http.json<MediaVersionList>('GET', 'media-versions/show?episode=show-e1')
  assert.equal(again.versions[0].resume.position, 6.5)
  assert.equal(await sha256(second.path), hash)
  assert.equal(await sha256(f.source.path), f.hashes.source)
})
