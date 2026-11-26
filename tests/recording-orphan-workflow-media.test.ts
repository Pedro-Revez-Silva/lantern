/**
 * Reviewed orphan staging and recovery beside a genuinely captured, generated
 * programme (docs/recording-orphan-workflow.md). The production DVR worker
 * captures FFmpeg-generated media whose frames carry their frame number as a
 * bar code. An abandoned (never referenced) archive write is staged and
 * returned through the reviewed workflow with the real native helper. The
 * recording decodes to exactly the same frames from its served URLs before,
 * while the orphan is private and after it returns; its referenced media are
 * never offered, moved or changed. This is FFmpeg decoding in Node, not
 * browser or device playback acceptance.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { capturedFixture, frameNumbers, trackBytes } from './helpers/dvr-edits.ts'
import { mediaHelper, releaseHelper } from './helpers/library-quarantine.ts'
import { handleRequest } from '../src/server/http.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import {
  confirmRecordingLifecyclePolicy,
  previewRecordingLifecyclePolicy,
  recordingLifecycleCutoverState,
} from '../src/server/recording-lifecycle.ts'
import {
  confirmRecordingOrphanPolicy,
  confirmRecordingOrphanRecovery,
  confirmRecordingOrphanStage,
  previewRecordingOrphanPolicy,
  previewRecordingOrphanRecovery,
  previewRecordingOrphanStage,
  recordingOrphanIdle,
  setRecordingOrphanTestHooks,
} from '../src/server/recording-orphan-workflow.ts'

after(releaseHelper)

test(
  'a captured recording decodes identically while an abandoned archive write is staged and returned',
  { timeout: 400000 },
  async (t) => {
    const f = await capturedFixture(t)
    f.store.options.mediaFilesystemHelper = (await mediaHelper()).helper
    setRecordingOrphanTestHooks(f.store, { replyWaitMs: 60000 })
    t.after(() => recordingOrphanIdle(f.store))
    const fresh = f.active
    const A = f.recording
    const decode = async () => {
      const viewer = await handleRequest(f.store, f.request(`recordings/${A}/viewer`, 'POST', {}))
      assert.equal(viewer.status, 201, await viewer.clone().text())
      const id = (await viewer.json()).id
      try {
        const master = await (
          await handleRequest(f.store, f.request(`recordings/${A}/master.m3u8?viewer=${id}`))
        ).text()
        const track = master
          .split('\n')
          .find((l) => l.startsWith('/api/recordings/') && l.includes('/track/'))!
        const { bytes } = await trackBytes(f.store, (p) => f.request(p), track)
        const file = join(f.root, `decoded-${Date.now()}.ts`)
        await writeFile(file, bytes)
        return frameNumbers(file)
      } finally {
        await handleRequest(f.store, f.request(`recordings/${A}/viewer/${id}`, 'DELETE', {}))
      }
    }
    // An abandoned write: bytes published through the archive writer, never referenced.
    const abandoned = Buffer.from(Array.from({ length: 188 * 64 }, (_, n) => (n * 31) % 256))
    const orphan = await recordingStorage(f.store).put(abandoned)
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
    const referenced = f.store
      .all(
        'SELECT DISTINCT f.asset FROM dvr_fragments f JOIN dvr_tracks k ON k.id=f.track_id WHERE k.recording_id=?',
        A,
      )
      .map((r) => r.asset as string)
    assert.ok(referenced.length > 3)
    const rows = () =>
      JSON.stringify(
        ['dvr_recordings', 'dvr_tracks', 'dvr_fragments', 'dvr_events', 'dvr_progress'].map((n) =>
          f.store.all(`SELECT * FROM ${n} ORDER BY rowid`),
        ),
      )
    const frames = await decode()
    assert.ok(frames.length > 100)
    const before = await published(),
      native = rows()
    // Every file is now older than a day (the clock moves; the bytes do not).
    const real = Date.now.bind(Date)
    t.mock.method(Date, 'now', () => real() + 72 * 3600 * 1000)
    const life = previewRecordingLifecyclePolicy(f.store, fresh, {
      action: 'enable',
      expectedRevision: 0,
    })
    await confirmRecordingLifecyclePolicy(f.store, fresh, life.id, {
      digest: life.digest,
      acknowledge: true,
    })
    while (recordingLifecycleCutoverState(f.store) !== 'complete')
      await new Promise((r) => setTimeout(r, 10))
    const policy = previewRecordingOrphanPolicy(f.store, fresh, {
      action: 'enable',
      expectedRevision: 0,
    })
    confirmRecordingOrphanPolicy(f.store, fresh, policy.id, {
      digest: policy.digest,
      acknowledge: true,
    })
    const review = await previewRecordingOrphanStage(f.store, fresh, {
      hashes: [orphan, ...referenced.slice(0, 7)],
    })
    assert.deepEqual(
      review.items.map((i) => i.hash),
      [orphan],
    )
    assert.ok(review.skipped.every((s) => s.reason === 'referenced'))
    const staged = await confirmRecordingOrphanStage(f.store, fresh, review.id, {
      digest: review.digest,
      acknowledge: true,
    })
    await recordingOrphanIdle(f.store)
    assert.equal(staged.operation!.state, 'complete')
    const during = await published()
    assert.deepEqual(
      during,
      Object.fromEntries(Object.entries(before).filter(([name]) => name !== orphan + '.bin')),
      'only the orphan left the published archive',
    )
    assert.deepEqual(await decode(), frames, 'decodes identically while the orphan is private')
    const recovery = await previewRecordingOrphanRecovery(f.store, fresh, {
      operationId: staged.operation!.id,
    })
    const returned = await confirmRecordingOrphanRecovery(f.store, fresh, recovery.id, {
      digest: recovery.digest,
      acknowledge: true,
    })
    await recordingOrphanIdle(f.store)
    assert.equal(returned.operation!.state, 'complete')
    assert.deepEqual(await published(), before, 'same names, inodes and bytes')
    assert.deepEqual(await readFile(join(assets, orphan + '.bin')), abandoned)
    assert.deepEqual(await decode(), frames, 'decodes identically after the return')
    assert.equal(rows(), native)
  },
)
