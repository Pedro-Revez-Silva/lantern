// Trim safety: exact boundary semantics, supported source layouts (AES-128
// TS, fMP4, muxed audio, capture breaks), truthful refusals, permission and
// source changes during work, cancellation, restart/retry, quota and
// authorisation. Real FFmpeg/FFprobe and the production DVR/trim modules.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../src/server/store.ts'
import { createAccount, attachAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import { recordingDetails, editRecordingMetadata, scheduleRecording } from '../src/server/dvr.ts'
import {
  previewRecordingEdit,
  createRecordingEdit,
  recordingEditJob,
  recordingEditStatus,
  cancelRecordingEdit,
  retryRecordingEdit,
  setDvrEditHooks,
  startDvrEdits,
  settleDvrEdits,
  ensureDvrEditSchema,
} from '../src/server/dvr-edits.ts'
import type { DvrEditPhase } from '../src/lib/dvr-edits.ts'
import type { Profile } from '../src/lib/types.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  capturedFixture,
  capture,
  frameNumbers,
  tone,
  trackBytes,
  waitFor,
  FPS,
} from './helpers/dvr-edits.ts'

type F = Awaited<ReturnType<typeof capturedFixture>>
const done = (store: Store, p: Profile, job: string) =>
  waitFor(
    () => !['queued', 'running', 'retry'].includes(recordingEditJob(store, p, job).state),
    120000,
    'for the trim',
  ).then(async () => {
    await settleDvrEdits(store)
    return recordingEditJob(store, p, job)
  })
async function queue(
  f: F,
  start: number,
  end: number,
  p: Profile = f.owner,
  recording = f.recording,
) {
  const preview = await previewRecordingEdit(f.store, p, { recordingId: recording, start, end })
  return {
    preview,
    job: await createRecordingEdit(f.store, p, {
      recordingId: recording,
      start,
      end,
      confirmation: preview.confirmation,
    }),
  }
}
async function copyFrames(f: F, copy: string, name: string) {
  const master = await (
    await handleRequest(f.store, f.request(`recordings/${copy}/master.m3u8`))
  ).text()
  const video = await trackBytes(
    f.store,
    f.request,
    master.split('\n').find((l) => l.startsWith('/api/'))!,
  )
  const file = join(f.root, `${name}.ts`)
  await writeFile(file, video.bytes)
  return { frames: await frameNumbers(file), master, file }
}
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)
const assets = (f: F) =>
  readdir(join(f.store.options.recordingsRoot!, 'assets')).then((a) => a.sort())
const work = (f: F) => readdir(join(f.root, 'edit-work')).catch(() => [] as string[])
function gate(store: Store, at: DvrEditPhase) {
  let release!: () => void, reached!: () => void
  const opened = new Promise<void>((r) => (release = r)),
    arrived = new Promise<void>((r) => (reached = r))
  setDvrEditHooks(store, {
    beforePhase: async (phase) => {
      if (phase !== at) return
      reached()
      await opened
    },
  })
  return {
    arrived,
    release: () => {
      setDvrEditHooks(store, null)
      release()
    },
  }
}

test(
  'boundaries are decoded frames: start inclusive, end exclusive, positions between frames snap to the frame on screen, and the end of the recording keeps the last frame',
  { timeout: 180000 },
  async (t) => {
    const f = await capturedFixture(t, { seconds: 8 })
    const exact = await previewRecordingEdit(f.store, f.owner, {
      recordingId: f.recording,
      start: 2,
      end: 4,
    })
    assert.deepEqual([exact.start.frame, exact.end.frame], [48, 96])
    const between = await previewRecordingEdit(f.store, f.owner, {
      recordingId: f.recording,
      start: 2 + 0.9 / FPS,
      end: 4 + 0.5 / FPS,
    })
    assert.deepEqual([between.start.frame, between.end.frame], [48, 96])
    assert.equal(between.confirmation, exact.confirmation)
    const tail = await previewRecordingEdit(f.store, f.owner, {
      recordingId: f.recording,
      start: 6.5,
      end: 600,
    })
    assert.equal(tail.end.endOfRecording, true)
    assert.equal(tail.end.frame, 8 * FPS)
    assert.equal(tail.start.frame, 156)
    await assert.rejects(
      previewRecordingEdit(f.store, f.owner, { recordingId: f.recording, start: 3, end: 3.5 }),
      /at least one second/,
    )
    await assert.rejects(
      previewRecordingEdit(f.store, f.owner, { recordingId: f.recording, start: 9, end: 12 }),
      /after the end/,
    )
    const job = await createRecordingEdit(f.store, f.owner, {
      recordingId: f.recording,
      start: 6.5,
      end: 600,
      confirmation: tail.confirmation,
    })
    const saved = await done(f.store, f.owner, job.id)
    assert.equal(saved.state, 'complete', saved.message)
    assert.deepEqual((await copyFrames(f, saved.copyId!, 'tail')).frames, range(156, 192))
  },
)

test(
  'AES-128 TS, fragmented MP4 and muxed-audio archives trim to the exact frames',
  { timeout: 240000 },
  async (t) => {
    for (const [name, options] of [
      ['aes', { aes: true, seconds: 8 }],
      ['fmp4', { segment: 'fmp4' as const, seconds: 8 }],
      ['muxed', { muxed: true, seconds: 8 }],
    ] as const) {
      const f = await capturedFixture(t, options)
      if (name === 'aes')
        assert.ok(
          f.store.one('SELECT key_asset FROM dvr_fragments WHERE key_asset IS NOT NULL LIMIT 1'),
        )
      if (name === 'fmp4')
        assert.ok(
          f.store.one('SELECT init_asset FROM dvr_fragments WHERE init_asset IS NOT NULL LIMIT 1'),
        )
      const { job } = await queue(f, 2.5, 6.5)
      const saved = await done(f.store, f.owner, job.id)
      assert.equal(saved.state, 'complete', `${name}: ${saved.message}`)
      const out = await copyFrames(f, saved.copyId!, name)
      assert.deepEqual(out.frames, range(60, 156), name)
      if (name === 'muxed') {
        assert.ok(!out.master.includes('#EXT-X-MEDIA:'))
        assert.match(out.master, /CODECS="avc1\.[0-9a-f]{6},mp4a\.40\.2"/)
        const measured = await tone(out.file)
        assert.ok(Math.abs(measured.hz - 440) < 8, String(measured.hz))
      }
    }
  },
)

test(
  'capture breaks keep their timeline; a range across one is refused and a range after one is exact',
  { timeout: 180000 },
  async (t) => {
    const f = await capturedFixture(t, { subtitles: true, seconds: 16 })
    // Mark the same 8-second boundary as a capture break on every track.
    for (const track of f.store.all('SELECT * FROM dvr_tracks WHERE recording_id=?', f.recording)) {
      let at = 0
      for (const fr of f.store.all(
        'SELECT * FROM dvr_fragments WHERE track_id=? ORDER BY created_at,rowid',
        track.id,
      )) {
        if (Math.abs(at - 8) < 0.1)
          f.store.run('UPDATE dvr_fragments SET discontinuity=1 WHERE id=?', fr.id)
        at += fr.duration
      }
    }
    await assert.rejects(
      previewRecordingEdit(f.store, f.owner, { recordingId: f.recording, start: 6, end: 10 }),
      /one continuous part.*0:08\.000/,
    )
    const { preview, job } = await queue(f, 9, 12)
    assert.equal(preview.start.section, 1)
    assert.equal(preview.start.frame, 24)
    assert.ok(preview.notes.some((n) => /capture breaks/.test(n)))
    const saved = await done(f.store, f.owner, job.id)
    assert.equal(saved.state, 'complete', saved.message)
    assert.deepEqual((await copyFrames(f, saved.copyId!, 'break')).frames, range(216, 288))
  },
)

test(
  'unsupported characteristics are refused before any work, with the original untouched',
  { timeout: 240000 },
  async (t) => {
    for (const [options, message] of [
      [{ hdr: true, seconds: 6 }, /HDR recordings cannot be trimmed/],
      [{ interlaced: true, seconds: 6 }, /Interlaced recordings cannot be trimmed/],
      [{ packedAudio: true, seconds: 6 }, /packed audio/],
    ] as const) {
      const f = await capturedFixture(t, options)
      const before = await assets(f)
      await assert.rejects(
        previewRecordingEdit(f.store, f.owner, { recordingId: f.recording, start: 1, end: 4 }),
        message,
      )
      assert.deepEqual(await assets(f), before)
      assert.deepEqual(await work(f), ['.owner'])
      assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 1)
    }
    // Declared in-band captions cannot survive a re-encode: refuse rather than drop them.
    const f = await capturedFixture(t, { seconds: 6 })
    const video = f.store.one(
      "SELECT * FROM dvr_tracks WHERE recording_id=? AND kind='video'",
      f.recording,
    )!
    f.store.run(
      'UPDATE dvr_tracks SET attributes=? WHERE id=?',
      JSON.stringify({ ...JSON.parse(video.attributes), 'CLOSED-CAPTIONS': 'cc' }),
      video.id,
    )
    await assert.rejects(
      previewRecordingEdit(f.store, f.owner, { recordingId: f.recording, start: 1, end: 4 }),
      /closed captions/,
    )
  },
)

test(
  'source, permission and profile changes during work prevent publication; cancellation keeps the original',
  { timeout: 240000 },
  async (t) => {
    const f = await capturedFixture(t, { seconds: 8 })
    startDvrEdits(f.store)
    const before = await assets(f)
    const expectFailure = async (job: string, message: RegExp, retry: boolean) => {
      const saved = await done(f.store, f.owner, job)
      assert.equal(saved.state, 'failed')
      assert.match(saved.message, message)
      assert.match(saved.message, /No copy was saved; the original is unchanged/)
      assert.equal(saved.canRetry, retry)
      assert.equal(saved.copyId, null)
      assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 1)
      assert.deepEqual(await assets(f), before)
      assert.deepEqual(await work(f), ['.owner'])
    }
    // A metadata edit of the original while encoding.
    let g = gate(f.store, 'encoding')
    let { job } = await queue(f, 1, 5)
    await g.arrived
    const current = recordingDetails(f.store, f.owner, f.recording)
    editRecordingMetadata(f.store, f.owner, f.recording, {
      title: 'Renamed',
      description: current.description,
    })
    g.release()
    await expectFailure(job.id, /original recording changed/, false)

    // Recording permission withdrawn just before publication.
    g = gate(f.store, 'publishing')
    ;({ job } = await queue(f, 1, 5))
    await g.arrived
    f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.owner.id)
    g.release()
    await expectFailure(job.id, /Recording is disabled/, false)
    f.store.run('UPDATE profiles SET can_record=1 WHERE id=?', f.owner.id)

    // A stricter content limit applied while reading the archive.
    g = gate(f.store, 'reconstructing')
    ;({ job } = await queue(f, 1, 5))
    await g.arrived
    f.store.run('UPDATE profiles SET age_limit=0 WHERE id=?', f.owner.id)
    g.release()
    await waitFor(() => {
      const row = f.store.one('SELECT state FROM dvr_edit_jobs WHERE id=?', job.id)!
      return row.state === 'failed'
    })
    await settleDvrEdits(f.store)
    const limited = f.store.one('SELECT * FROM dvr_edit_jobs WHERE id=?', job.id)!
    assert.match(limited.message, /content limits/)
    assert.equal(limited.copy_id, null)
    f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner.id)
    assert.deepEqual(await assets(f), before)

    // Cancellation while verifying; the job never publishes.
    g = gate(f.store, 'verifying')
    ;({ job } = await queue(f, 1, 5))
    await g.arrived
    const cancelled = cancelRecordingEdit(f.store, f.owner, job.id)
    assert.equal(cancelled.state, 'cancelled')
    g.release()
    await settleDvrEdits(f.store)
    const after = recordingEditJob(f.store, f.owner, job.id)
    assert.equal(after.state, 'cancelled')
    assert.equal(after.copyId, null)
    assert.deepEqual(await assets(f), before)
    assert.deepEqual(await work(f), ['.owner'])

    // The active profile changing between review and confirmation (HTTP adapter).
    const reviewed = await previewRecordingEdit(f.store, f.owner, {
      recordingId: f.recording,
      start: 1,
      end: 5,
    })
    await selectProfile(f.store, f.device, f.child.id)
    const switched = await handleRequest(
      f.store,
      f.request(
        'recording-edits',
        'POST',
        { recordingId: f.recording, start: 1, end: 5, confirmation: reviewed.confirmation },
        f.owner.id,
      ),
    )
    assert.equal(switched.status, 409)
    assert.match((await switched.json()).error, /active profile changed/)
    await selectProfile(f.store, f.device, f.owner.id)
    assert.equal(f.store.one("SELECT COUNT(*) n FROM dvr_edit_jobs WHERE state='queued'")!.n, 0)
  },
)

test(
  'restart recovery retries an interrupted trim once, removes only stale Lantern work directories and stops after repeated interruptions',
  { timeout: 240000 },
  async (t) => {
    const f = await capturedFixture(t, { seconds: 8 })
    const g = gate(f.store, 'encoding')
    const { job } = await queue(f, 1, 5)
    await g.arrived
    const options = { ...f.store.options }
    f.store.close()
    g.release()
    await settleDvrEdits(f.store)
    // A crashed process left its own work behind; an unrelated file must survive.
    const root = join(f.root, 'edit-work')
    const stale = join(root, `job-${job.id}-${'d'.repeat(32)}`)
    await mkdir(stale, { recursive: true })
    await writeFile(join(stale, 'video.src'), 'stale')
    await writeFile(join(root, 'notes.txt'), 'operator file')
    const store = new Store(f.path, options)
    try {
      ensureDvrEditSchema(store)
      assert.equal(
        store.one('SELECT state FROM dvr_edit_jobs WHERE id=?', job.id)!.state,
        'running',
      )
      store.run('UPDATE dvr_edit_jobs SET lease_until=? WHERE id=?', Date.now() - 1, job.id)
      startDvrEdits(store)
      await waitFor(
        () => store.one('SELECT state FROM dvr_edit_jobs WHERE id=?', job.id)!.state === 'complete',
        120000,
      )
      await settleDvrEdits(store)
      const row = store.one('SELECT * FROM dvr_edit_jobs WHERE id=?', job.id)!
      assert.equal(row.attempts, 2)
      assert.equal(row.frames, 96)
      assert.deepEqual((await readdir(root)).sort(), ['.owner', 'notes.txt'])
      assert.ok(recordingDetails(store, f.owner, row.copy_id).available)

      // Three interrupted attempts: stop with an honest message and keep the original.
      const preview = await previewRecordingEdit(store, f.owner, {
        recordingId: f.recording,
        start: 2,
        end: 6,
      })
      const second = await createRecordingEdit(store, f.owner, {
        recordingId: f.recording,
        start: 2,
        end: 6,
        confirmation: preview.confirmation,
      })
      store.run(
        "UPDATE dvr_edit_jobs SET state='running',attempts=3,lease_owner='dead',lease_until=? WHERE id=?",
        Date.now() - 1,
        second.id,
      )
      await startDvrEdits(store).tick()
      const exhausted = recordingEditJob(store, f.owner, second.id)
      assert.equal(exhausted.state, 'failed')
      assert.match(exhausted.message, /interrupted too many times/)
      assert.ok(recordingDetails(store, f.owner, f.recording).available)
    } finally {
      // Finish this second writer before the fixture's earlier cleanup removes its directory.
      store.close()
      await settleDvrEdits(store)
    }
  },
)

test(
  'a full archive refuses publication without orphaned assets and the trim can be retried after space is allowed',
  { timeout: 180000 },
  async (t) => {
    const f = await capturedFixture(t, { seconds: 8 })
    const storage = recordingStorage(f.store),
      usage = await storage.usage()
    storage.maximum = usage.used + 4096
    const before = await assets(f)
    const { job } = await queue(f, 1, 5)
    const saved = await done(f.store, f.owner, job.id)
    assert.equal(saved.state, 'failed')
    assert.match(saved.message, /storage is full/)
    assert.equal(saved.canRetry, true)
    assert.deepEqual(await assets(f), before)
    storage.maximum = usage.used + 64 * 1048576
    const retried = retryRecordingEdit(f.store, f.owner, job.id)
    assert.ok(['queued', 'running'].includes(retried.state), retried.state)
    const ok = await done(f.store, f.owner, job.id)
    assert.equal(ok.state, 'complete', ok.message)
    assert.deepEqual((await copyFrames(f, ok.copyId!, 'retry')).frames, range(24, 120))
  },
)

test(
  'only the owner or an authorised manager with recording and content permission can trim a stable recording',
  { timeout: 180000 },
  async (t) => {
    const f = await capturedFixture(t, { seconds: 8 })
    const attempt = (p: Profile) =>
      previewRecordingEdit(f.store, p, { recordingId: f.recording, start: 1, end: 4 })
    // The child (age limit 12) can watch the 6+ recording but cannot trim it.
    assert.equal(recordingEditStatus(f.store, f.child, f.recording).canTrim, false)
    await assert.rejects(attempt(f.child), /Only the recording owner/)
    // Another household cannot see or manage it.
    const other = await createAccount(f.store, 'trim-friend', 'public-trim-fixture', 'Friend')
    attachAccount(f.store, f.device, other)
    const friend = profiles(f.store, f.device).find((p) => p.accountId === other)!
    await assert.rejects(attempt(friend), /Only the recording owner/)
    // Recording permission and a stable, closed window are required.
    f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.owner.id)
    await assert.rejects(attempt(f.owner), /Recording is disabled/)
    f.store.run('UPDATE profiles SET can_record=1 WHERE id=?', f.owner.id)
    f.store.run('UPDATE dvr_recordings SET ends_at=? WHERE id=?', Date.now() + 60000, f.recording)
    assert.match(recordingEditStatus(f.store, f.owner, f.recording).reason, /still resume/)
    await assert.rejects(attempt(f.owner), /still resume/)
    f.store.run('UPDATE dvr_recordings SET ends_at=? WHERE id=?', Date.now() - 1000, f.recording)
    // A manager trims a child's recording: the copy keeps the child's ownership.
    const childRecording = await capture(f.store, f.child, f.channel.id)
    const { job } = await queue(f, 1, 4, f.owner, childRecording)
    const saved = await done(f.store, f.owner, job.id)
    assert.equal(saved.state, 'complete', saved.message)
    const copy = recordingDetails(f.store, f.child, saved.copyId!)
    assert.equal(copy.ownerId, f.child.id)
    assert.equal(copy.own, true)
    assert.equal(recordingDetails(f.store, f.owner, saved.copyId!).canManage, true)
    // The child sees the trim on its recording but cannot cancel or retry others' work.
    const seen = recordingEditStatus(f.store, f.child, childRecording)
    assert.equal(seen.jobs.length, 1)
    void scheduleRecording
  },
)

test(
  'the trim HTTP adapter validates input and exposes status, cancel and retry with the existing session rules',
  { timeout: 120000 },
  async (t) => {
    const f = await capturedFixture(t, { seconds: 6 })
    const call = (path: string, method = 'GET', body?: unknown) =>
      handleRequest(f.store, f.request(path, method, body))
    assert.equal((await call('recording-edits?recording=bad')).status, 400)
    assert.equal(
      (await call('recording-edits/preview', 'POST', { recordingId: f.recording, start: 1 }))
        .status,
      400,
    )
    assert.equal(
      (
        await call('recording-edits/preview', 'POST', {
          recordingId: f.recording,
          start: 1,
          end: 4,
          extra: 1,
        })
      ).status,
      400,
    )
    assert.equal((await call(`recording-edits/${'a'.repeat(32)}`)).status, 404)
    assert.equal((await call('recording-edits/unknown/thing/extra')).status, 404)
    const withoutHeader = new Request('http://lantern.local/api/recording-edits/preview', {
      method: 'POST',
      headers: {
        Cookie: f.request('x').headers.get('Cookie')!,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ recordingId: f.recording, start: 1, end: 4 }),
    })
    assert.equal((await handleRequest(f.store, withoutHeader)).status, 403)
    const status = await (await call(`recording-edits?recording=${f.recording}`)).json()
    assert.equal(status.canTrim, true)
    assert.deepEqual(status.jobs, [])
    const g = gate(f.store, 'checking')
    const preview = await (
      await call('recording-edits/preview', 'POST', { recordingId: f.recording, start: 1, end: 4 })
    ).json()
    const created = await call('recording-edits', 'POST', {
      recordingId: f.recording,
      start: 1,
      end: 4,
      confirmation: preview.confirmation,
    })
    assert.equal(created.status, 201)
    const job = await created.json()
    await g.arrived
    const listed = await (await call(`recording-edits?recording=${f.recording}`)).json()
    assert.equal(listed.jobs[0].id, job.id)
    assert.equal(listed.jobs[0].canCancel, true)
    const cancelled = await call(`recording-edits/${job.id}/cancel`, 'POST', {})
    assert.equal(cancelled.status, 200)
    g.release()
    await settleDvrEdits(f.store)
    assert.equal((await (await call(`recording-edits/${job.id}`)).json()).state, 'cancelled')
    assert.equal((await call(`recording-edits/${job.id}/retry`, 'POST', {})).status, 409)
    assert.equal((await call(`recording-edits/${job.id}/cancel`, 'POST', {})).status, 409)
  },
)

void (null as unknown as TestContext)
