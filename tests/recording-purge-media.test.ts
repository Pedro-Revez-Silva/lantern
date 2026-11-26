/**
 * Recording purge on genuinely captured, generated media (docs/recording-purge.md).
 * The production DVR worker captures FFmpeg-generated programmes whose frames
 * carry their frame number as a bar code; remaining recordings are decoded
 * from their exact served URLs through a tracked viewer. A capture of the very
 * bytes being removed runs during the removal and must survive intact.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import {
  capturedFixture,
  capture,
  frameNumbers,
  generateSource,
  trackBytes,
} from './helpers/dvr-edits.ts'
import { mediaHelper, releaseHelper } from './helpers/library-quarantine.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  confirmRecordingLifecyclePolicy,
  confirmRecordingReview,
  previewRecordingHide,
  previewRecordingLifecyclePolicy,
} from '../src/server/recording-lifecycle.ts'
import {
  confirmRecordingPurge,
  confirmRecordingPurgePolicy,
  previewRecordingPurge,
  previewRecordingPurgePolicy,
  recordingPurgeIdle,
  recordingPurgeOperation,
  setRecordingPurgeTestHooks,
} from '../src/server/recording-purge.ts'

after(releaseHelper)
const DAY = 24 * 3600 * 1000
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

test(
  'removal of captured media: shared captures decode exactly; a concurrent capture of the removed bytes survives',
  { timeout: 300000 },
  async (t) => {
    const f = await capturedFixture(t)
    f.store.options.mediaFilesystemHelper = (await mediaHelper()).helper
    const fresh = f.active
    const A = f.recording
    const B = await capture(f.store, f.owner, f.channel.id)
    // A second, different programme for C (and later D).
    const other = await generateSource(join(f.root, 'media-q'), { hdr: true })
    f.state.resources.clear()
    for (const [name, data] of other.files) f.state.resources.set(`/src/${name}`, data)
    const C = await capture(f.store, f.owner, f.channel.id)
    const decode = async (recording: string) => {
      const viewer = await handleRequest(
        f.store,
        f.request(`recordings/${recording}/viewer`, 'POST', {}),
      )
      assert.equal(viewer.status, 201, await viewer.clone().text())
      const id = (await viewer.json()).id
      try {
        const master = await (
          await handleRequest(
            f.store,
            f.request(`recordings/${recording}/master.m3u8?viewer=${id}`),
          )
        ).text()
        const track = master
          .split('\n')
          .find((l) => l.startsWith('/api/recordings/') && l.includes('/track/'))!
        const { bytes } = await trackBytes(f.store, (p) => f.request(p), track)
        const file = join(f.root, `decoded-${recording}.ts`)
        await writeFile(file, bytes)
        return frameNumbers(file)
      } finally {
        await handleRequest(
          f.store,
          f.request(`recordings/${recording}/viewer/${id}`, 'DELETE', {}),
        )
      }
    }
    const framesA = await decode(A),
      framesC = await decode(C)
    assert.ok(framesA.length > 100 && framesC.length > 100)
    assert.deepEqual(await decode(B), framesA, 'B is an identical capture sharing every asset')
    // Reviewed hide/recovery and removal on, C and A hidden.
    const life = previewRecordingLifecyclePolicy(f.store, fresh, {
      action: 'enable',
      expectedRevision: 0,
    })
    await confirmRecordingLifecyclePolicy(f.store, fresh, life.id, {
      digest: life.digest,
      acknowledge: true,
    })
    const policy = previewRecordingPurgePolicy(f.store, fresh, {
      action: 'enable',
      expectedRevision: 0,
    })
    confirmRecordingPurgePolicy(f.store, fresh, policy.id, {
      digest: policy.digest,
      acknowledge: true,
    })
    const hide = previewRecordingHide(f.store, fresh, {
      items: [
        { id: C, revision: 0 },
        { id: A, revision: 0 },
      ],
    })
    const hidden = await confirmRecordingReview(f.store, fresh, 'hide', hide.id, {
      digest: hide.digest,
      acknowledge: true,
    })
    const nativeRows = () =>
      JSON.stringify(
        ['dvr_recordings', 'dvr_tracks', 'dvr_fragments', 'dvr_events', 'dvr_progress'].map((n) =>
          f.store.all(
            `SELECT * FROM ${n} WHERE ${n === 'dvr_recordings' ? 'id' : n === 'dvr_tracks' || n === 'dvr_events' || n === 'dvr_progress' ? 'recording_id' : 'track_id IN (SELECT id FROM dvr_tracks WHERE recording_id'} IN (?,?,?)${n === 'dvr_fragments' ? ')' : ''} ORDER BY rowid`,
            A,
            B,
            C,
          ),
        ),
      )
    const before = nativeRows()
    const assetsOf = (recording: string) =>
      new Set(
        f.store
          .all(
            'SELECT f.asset hash FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
            recording,
          )
          .map((r) => r.hash as string),
      )
    // Identical audio renditions are shared with A and B; only C's own video is exclusive.
    const shared = new Set([...assetsOf(A), ...assetsOf(B)])
    const cAssets = [...assetsOf(C)].filter((h) => !shared.has(h))
    assert.ok(cAssets.length > 0 && cAssets.length < assetsOf(C).size)
    // While C's first batch owns its assets, D captures the same programme.
    let d: Promise<string> | undefined
    let ticks = 0
    const timer = setInterval(() => ticks++, 25)
    t.after(() => clearInterval(timer))
    setRecordingPurgeTestHooks(f.store, {
      clockOffset: 8 * DAY,
      replyWaitMs: 120000,
      point: async (name) => {
        if (name !== 'intent' || d) return
        d = capture(f.store, f.owner, f.channel.id)
        await new Promise((r) => setTimeout(r, 1500))
      },
    })
    const review = await previewRecordingPurge(f.store, fresh, {
      items: [{ id: C, revision: 1, operationId: hidden.operation.id }],
    })
    assert.equal(review.counts.removable, cAssets.length)
    assert.equal(review.counts.shared, assetsOf(C).size - cAssets.length)
    const started = ticks
    const done = await confirmRecordingPurge(f.store, fresh, 'purge', review.id, {
      digest: review.digest,
      acknowledge: true,
    })
    await recordingPurgeIdle(f.store)
    assert.ok(ticks - started > 40, `timers kept running (${ticks - started})`)
    const op = recordingPurgeOperation(f.store, fresh, done.operation!.id)
    // Every exclusive asset was removed (none was pinned first) and then republished by D.
    assert.equal(op.state, 'purged')
    assert.equal(op.counts.removed, cAssets.length)
    assert.equal(op.counts.unknown, 0)
    const D = await d!
    // D captured every frame of the same programme: removed bytes were republished, never lost.
    assert.deepEqual(await decode(D), framesC)
    for (const hash of cAssets)
      assert.equal(
        await exists(join(f.store.options.recordingsRoot!, 'assets', hash + '.bin')),
        true,
        'republished by D',
      )
    // C's media is refused; A and B still decode exactly; history rows are unchanged.
    assert.equal(
      (await handleRequest(f.store, f.request(`recordings/${C}/master.m3u8`))).status,
      404,
    )
    assert.deepEqual(await decode(B), framesA)
    // Removing A frees nothing (B shares everything) and keeps B decodable.
    const ra = await previewRecordingPurge(f.store, fresh, {
      items: [{ id: A, revision: 1, operationId: hidden.operation.id }],
    })
    assert.equal(ra.counts.removable, 0)
    const da = await confirmRecordingPurge(f.store, fresh, 'purge', ra.id, {
      digest: ra.digest,
      acknowledge: true,
    })
    await recordingPurgeIdle(f.store)
    assert.equal(recordingPurgeOperation(f.store, fresh, da.operation!.id).state, 'purged')
    assert.deepEqual(await decode(B), framesA)
    assert.equal(nativeRows(), before)
  },
)
