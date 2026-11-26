/**
 * Reviewed return of staged media on genuinely captured, generated programmes
 * (docs/recording-purge-return.md). The production DVR worker captures
 * FFmpeg-generated media whose frames carry their frame number as a bar code,
 * and a real reviewed trim makes a copy. One removal of every recording stages
 * all of their media with zero removals (the real purge-v1 refuses a read-only
 * private item directory). After the reviewed return and the separate
 * existing recovery, every recording decodes exactly as before from its served
 * URLs, with the same inodes and no other byte added, moved or removed.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, lstat, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  capturedFixture,
  capture,
  frameNumbers,
  generateSource,
  trackBytes,
  waitFor,
} from './helpers/dvr-edits.ts'
import { mediaHelper, releaseHelper } from './helpers/library-quarantine.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  createRecordingEdit,
  previewRecordingEdit,
  recordingEditJob,
  settleDvrEdits,
} from '../src/server/dvr-edits.ts'
import {
  confirmRecordingLifecyclePolicy,
  confirmRecordingReview,
  previewRecordingHide,
  previewRecordingLifecyclePolicy,
  previewRecordingRecovery,
  recordingLifecycleRecording,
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
import {
  confirmRecordingPurgeReturn,
  previewRecordingPurgeReturn,
  recordingPurgeReturn,
} from '../src/server/recording-purge-return.ts'

after(releaseHelper)
const DAY = 24 * 3600 * 1000

test(
  'captured and trimmed recordings staged with zero removals return and decode exactly after recovery',
  { timeout: 400000 },
  async (t) => {
    const f = await capturedFixture(t)
    f.store.options.mediaFilesystemHelper = (await mediaHelper()).helper
    const fresh = f.active
    const A = f.recording
    const B = await capture(f.store, f.owner, f.channel.id)
    // A real reviewed trim copy of A.
    const preview = await previewRecordingEdit(f.store, f.owner, {
      recordingId: A,
      start: 3.3,
      end: 9.71,
    })
    const job = await createRecordingEdit(f.store, f.owner, {
      recordingId: A,
      start: 3.3,
      end: 9.71,
      confirmation: preview.confirmation,
    })
    await waitFor(
      () =>
        !['queued', 'running', 'retry'].includes(recordingEditJob(f.store, f.owner, job.id).state),
      120000,
      'for the trim',
    )
    await settleDvrEdits(f.store)
    const T = f.store.one('SELECT copy_id FROM dvr_edit_jobs WHERE id=?', job.id)!.copy_id as string
    assert.ok(T, 'trim copy created')
    const other = await generateSource(join(f.root, 'media-q'), { hdr: true })
    f.state.resources.clear()
    for (const [name, data] of other.files) f.state.resources.set(`/src/${name}`, data)
    const C = await capture(f.store, f.owner, f.channel.id)
    const all = [A, B, T, C]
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
        const file = join(f.root, `decoded-${recording}-${Date.now()}.ts`)
        await writeFile(file, bytes)
        return frameNumbers(file)
      } finally {
        await handleRequest(
          f.store,
          f.request(`recordings/${recording}/viewer/${id}`, 'DELETE', {}),
        )
      }
    }
    const frames = new Map<string, number[]>()
    for (const r of all) frames.set(r, await decode(r))
    assert.ok(frames.get(A)!.length > 100 && frames.get(C)!.length > 100)
    assert.ok(frames.get(T)!.length > 50 && frames.get(T)!.length < frames.get(A)!.length)
    const assets = join(f.store.options.recordingsRoot!, 'assets')
    const published = async () => {
      const out: Record<string, string> = {}
      for (const name of (await readdir(assets)).sort()) {
        const path = join(assets, name)
        out[name] =
          String((await lstat(path)).ino) +
          ':' +
          createHash('sha256')
            .update(await readFile(path))
            .digest('hex')
      }
      return out
    }
    const nativeRows = () =>
      JSON.stringify(
        [
          'dvr_recordings',
          'dvr_tracks',
          'dvr_fragments',
          'dvr_events',
          'dvr_progress',
          'dvr_edit_links',
          'dvr_edit_jobs',
        ].map((n) => f.store.all(`SELECT * FROM ${n} ORDER BY rowid`)),
      )
    // Hide/recovery and removal on; everything hidden.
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
      items: all.map((id) => ({ id, revision: 0 })),
    })
    const hidden = await confirmRecordingReview(f.store, fresh, 'hide', hide.id, {
      digest: hide.digest,
      acknowledge: true,
    })
    const before = await published()
    const rows = nativeRows()
    // One removal of all four: every candidate is moved, the real purge-v1 refuses each hold.
    const locked: string[] = []
    setRecordingPurgeTestHooks(f.store, {
      clockOffset: 8 * DAY,
      replyWaitMs: 300000,
      point: async (name, detail) => {
        if (name !== 'moved') return
        const items = join(f.store.options.recordingsRoot!, 'lifecycle', 'items', detail.operation)
        for (const item of await readdir(items)) {
          const path = join(items, item)
          if ((await readdir(path)).includes('main') && !locked.includes(path)) {
            await chmod(path, 0o500)
            locked.push(path)
          }
        }
      },
    })
    const review = await previewRecordingPurge(f.store, fresh, {
      items: all.map((id) => ({ id, revision: 1, operationId: hidden.operation.id })),
    })
    assert.equal(review.counts.shared, 0)
    const done = await confirmRecordingPurge(f.store, fresh, 'purge', review.id, {
      digest: review.digest,
      acknowledge: true,
    })
    await recordingPurgeIdle(f.store)
    for (const path of locked) await chmod(path, 0o700)
    setRecordingPurgeTestHooks(f.store, { clockOffset: 8 * DAY, replyWaitMs: 300000 })
    const op = recordingPurgeOperation(f.store, fresh, done.operation!.id)
    assert.equal(op.counts.removed, 0)
    assert.equal(op.counts.staged, review.counts.removable)
    assert.ok(op.counts.staged > 10, `${op.counts.staged} staged`)
    assert.deepEqual(await readdir(assets), [], 'every asset is private now')
    for (const r of all)
      assert.equal(
        (await handleRequest(f.store, f.request(`recordings/${r}/viewer`, 'POST', {}))).status,
        409,
      )
    // The reviewed return, then the existing separate recovery.
    const back = await previewRecordingPurgeReturn(f.store, fresh, { operationId: op.id })
    assert.equal(back.counts.move, op.counts.staged)
    const receipt = await confirmRecordingPurgeReturn(f.store, fresh, back.id, {
      digest: back.digest,
      acknowledge: true,
    })
    await recordingPurgeIdle(f.store)
    const result = recordingPurgeReturn(f.store, fresh, receipt.return.id)
    assert.equal(result.state, 'returned')
    assert.equal(result.counts.returned, op.counts.staged)
    assert.deepEqual(await published(), before, 'the same inodes and bytes, nothing else')
    for (const r of all)
      assert.equal(recordingLifecycleRecording(f.store, fresh, r).state, 'hidden')
    const recover = previewRecordingRecovery(f.store, fresh, {
      operationId: hidden.operation.id,
      items: all.map((id) => ({
        id,
        revision: recordingLifecycleRecording(f.store, fresh, id).revision,
      })),
    })
    await confirmRecordingReview(f.store, fresh, 'recover', recover.id, {
      digest: recover.digest,
      acknowledge: true,
    })
    for (const r of all) assert.deepEqual(await decode(r), frames.get(r), `${r} decodes exactly`)
    console.log(
      JSON.stringify({
        staged: op.counts.staged,
        returned: result.counts.returned,
        frames: all.map((r) => frames.get(r)!.length),
      }),
    )
    assert.equal(nativeRows(), rows, 'recording, trim and history rows unchanged')
  },
)
