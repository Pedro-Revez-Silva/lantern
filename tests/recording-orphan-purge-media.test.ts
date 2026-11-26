/**
 * Reviewed permanent removal of a staged orphan beside a genuinely captured,
 * generated programme (docs/recording-orphan-purge.md). The production DVR
 * worker captures FFmpeg-generated media whose frames carry their frame number
 * as a bar code. Two abandoned (never referenced) archive writes are staged by
 * the reviewed orphan workflow; after the recovery window one is permanently
 * removed with the real native purge-v1 and the other is returned. The
 * recording decodes to exactly the same frames from its served URLs before,
 * while staged, after the removal and after the return; its referenced media
 * are never offered, moved, removed or changed. FFmpeg decoding in Node, not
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
import {
  confirmRecordingOrphanPurge,
  confirmRecordingOrphanPurgePolicy,
  previewRecordingOrphanPurge,
  previewRecordingOrphanPurgePolicy,
  recordingOrphanPurgeIdle,
  setRecordingOrphanPurgeTestHooks,
} from '../src/server/recording-orphan-purge.ts'

after(releaseHelper)

test(
  'a captured recording decodes identically while staged orphans are permanently removed or returned',
  { timeout: 400000 },
  async (t) => {
    const f = await capturedFixture(t)
    f.store.options.mediaFilesystemHelper = (await mediaHelper()).helper
    setRecordingOrphanTestHooks(f.store, { replyWaitMs: 60000 })
    setRecordingOrphanPurgeTestHooks(f.store, { replyWaitMs: 60000 })
    t.after(() => recordingOrphanIdle(f.store))
    t.after(() => recordingOrphanPurgeIdle(f.store))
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
    const kept = Buffer.from(Array.from({ length: 188 * 32 }, (_, n) => (n * 17 + 3) % 256))
    const second = await recordingStorage(f.store).put(kept)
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
    let offset = 72 * 3600 * 1000
    t.mock.method(Date, 'now', () => real() + offset)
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
      hashes: [orphan, second, ...referenced.slice(0, 6)],
    })
    assert.deepEqual(
      review.items.map((i) => i.hash),
      [orphan, second],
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
      Object.fromEntries(
        Object.entries(before).filter(([name]) => ![orphan, second].includes(name.slice(0, 64))),
      ),
      'only the orphans left the published archive',
    )
    assert.deepEqual(await decode(), frames, 'decodes identically while the orphans are private')
    // Permanent removal: its own reviewed policy, the recovery window, one exact item.
    const removal = previewRecordingOrphanPurgePolicy(f.store, fresh, {
      action: 'enable',
      expectedRevision: 0,
      windowDays: 1,
    })
    confirmRecordingOrphanPurgePolicy(f.store, fresh, removal.id, {
      digest: removal.digest,
      acknowledge: true,
    })
    offset += 2 * 24 * 3600 * 1000
    // Referenced media can never be selected: it is not a private item of the staging.
    await assert.rejects(
      previewRecordingOrphanPurge(f.store, fresh, {
        operationId: staged.operation!.id,
        hashes: [referenced[0]],
      }),
      /this staging only/,
    )
    const purge = await previewRecordingOrphanPurge(f.store, fresh, {
      operationId: staged.operation!.id,
      hashes: [orphan],
    })
    const removed = await confirmRecordingOrphanPurge(f.store, fresh, purge.id, {
      digest: purge.digest,
      acknowledge: true,
    })
    await recordingOrphanPurgeIdle(f.store)
    assert.equal(removed.operation!.state, 'complete')
    assert.deepEqual(await published(), during, 'no published name changed')
    assert.deepEqual(await decode(), frames, 'decodes identically after the removal')
    const recovery = await previewRecordingOrphanRecovery(f.store, fresh, {
      operationId: staged.operation!.id,
    })
    assert.deepEqual(
      recovery.items.map((i) => i.hash),
      [second],
    )
    const returned = await confirmRecordingOrphanRecovery(f.store, fresh, recovery.id, {
      digest: recovery.digest,
      acknowledge: true,
    })
    await recordingOrphanIdle(f.store)
    assert.equal(returned.operation!.state, 'complete')
    assert.deepEqual(
      await published(),
      Object.fromEntries(Object.entries(before).filter(([name]) => name !== orphan + '.bin')),
      'same names, inodes and bytes except the removed orphan',
    )
    assert.deepEqual(await readFile(join(assets, second + '.bin')), kept)
    assert.deepEqual(await decode(), frames, 'decodes identically after the return')
    assert.equal(rows(), native)
  },
)
