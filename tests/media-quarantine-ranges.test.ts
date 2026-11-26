/**
 * A reviewed combined-range source (docs/combined-episode-segments.md) under
 * library quarantine (docs/library-quarantine.md): range playback refuses while
 * the source is retained, and recovery leaves every range, caption and the
 * source bytes identical. Production handler, on-disk SQLite, generated media
 * and the actual compiled helper.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { combinedFixture, register, seg, sha256 } from './helpers/combined-episodes.ts'
import { mediaHelper, releaseHelper } from './helpers/library-quarantine.ts'
import { snapshot } from './helpers/file-bindings.ts'
import {
  confirmLifecyclePolicy,
  previewLifecyclePolicy,
} from '../src/server/media-lifecycle-policy.ts'
import {
  confirmLibraryAction,
  previewLibraryQuarantine,
  previewLibraryRecovery,
} from '../src/server/media-quarantine.ts'

after(releaseHelper)
const RANGES = [
  'combined_episode_sets',
  'episode_file_segments',
  'subtitles',
  'episodes',
  'progress',
  'viewing_sessions',
]

test('range playback refuses a retained combined source; recovery keeps every range identical', async (t) => {
  const f = await combinedFixture(t)
  const { receipt } = await register(f)
  const segment = seg(receipt, 'show-e1')
  const fileId = f.store.one(
    'SELECT c.file_id FROM episode_file_segments s JOIN combined_episode_sets c ON c.id=s.set_id WHERE s.id=?',
    segment,
  )!.file_id as string
  // Regression: configuring a separate recovery directory must not invalidate
  // existing reviewed ranges (their library digest covers scan exclusions).
  f.store.options.mediaFilesystemHelper = (await mediaHelper()).helper
  const q = join(await realpath(f.root), 'recovery')
  await mkdir(q, { mode: 0o700 })
  ;(f.store.options.libraries as { quarantine?: string }[])[0].quarantine = q
  const play = () =>
    f.request('POST', 'media-versions/show/playback', {
      episodeId: 'show-e1',
      fileId,
      segmentId: segment,
      mode: 'auto',
    })
  const stop = (id: string) =>
    f.request('POST', `playback/${id}/stop`, {}, { 'X-Lantern-Profile': f.ownerId })
  const before = await play()
  assert.equal(before.status, 200, JSON.stringify(before.data))
  await stop((before.data as { id: string }).id)
  const policy = previewLifecyclePolicy(f.store, f.owner, { action: 'enable', expectedRevision: 0 })
  await confirmLifecyclePolicy(f.store, f.owner, policy.id, {
    digest: policy.digest,
    acknowledge: true,
  })
  const ranges = snapshot(f.store, RANGES)
  const review = await previewLibraryQuarantine(f.store, f.owner, { fileIds: [fileId] })
  const moved = await confirmLibraryAction(f.store, f.owner, 'quarantine', review.id, {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(moved.operation.state, 'quarantined', JSON.stringify(moved.operation))
  const refused = await play()
  assert.ok(refused.status >= 400, `range playback must refuse: ${refused.status}`)
  const recovery = await previewLibraryRecovery(f.store, f.owner, {
    operationId: moved.operation.id,
  })
  const back = await confirmLibraryAction(f.store, f.owner, 'recover', recovery.id, {
    digest: recovery.digest,
    acknowledge: true,
  })
  assert.equal(back.operation.state, 'recovered')
  assert.equal(await sha256(f.source.path), f.hashes.source)
  assert.deepEqual(snapshot(f.store, RANGES), ranges)
  const again = await play()
  assert.equal(again.status, 200, JSON.stringify(again.data))
  await stop((again.data as { id: string }).id)
})
