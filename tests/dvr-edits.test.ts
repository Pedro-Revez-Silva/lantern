// Reviewed frame-accurate trims through the production DVR capture, archive,
// trim worker, FFmpeg/FFprobe and archive playback APIs. Media is generated
// locally; nothing reaches a real provider.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { handleRequest } from '../src/server/http.ts'
import {
  recordingDetails,
  saveRecordingProgress,
  editRecordingMetadata,
} from '../src/server/dvr.ts'
import {
  previewRecordingEdit,
  createRecordingEdit,
  recordingEditJob,
  recordingEditStatus,
  startDvrEdits,
  settleDvrEdits,
  parseSegmentVtt,
} from '../src/server/dvr-edits.ts'
import { createBackup, verifyBackup } from '../src/server/operations.ts'
import type { DvrEditJob } from '../src/lib/dvr-edits.ts'
import {
  capturedFixture,
  frameNumbers,
  tone,
  trackBytes,
  waitFor,
  FPS,
} from './helpers/dvr-edits.ts'

type F = Awaited<ReturnType<typeof capturedFixture>>
/** Source rows, asset bytes and progress that a trim must never change. */
async function snapshot(f: F, recording = f.recording) {
  const rows = {
    recording: f.store.one('SELECT * FROM dvr_recordings WHERE id=?', recording),
    tracks: f.store.all(
      'SELECT * FROM dvr_tracks WHERE recording_id=? ORDER BY track_index',
      recording,
    ),
    fragments: f.store.all(
      'SELECT f.* FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? ORDER BY f.rowid',
      recording,
    ),
    progress: f.store.all(
      'SELECT * FROM dvr_progress WHERE recording_id=? ORDER BY profile_id',
      recording,
    ),
  }
  const hashes: Record<string, string> = {}
  for (const fr of rows.fragments)
    for (const h of [fr.asset, fr.init_asset, fr.key_asset].filter(Boolean))
      hashes[h] = createHash('sha256')
        .update(await readFile(join(f.store.options.recordingsRoot!, 'assets', h + '.bin')))
        .digest('hex')
  return JSON.stringify({ rows, hashes })
}
async function finished(f: F, job: string) {
  await waitFor(
    () => !['queued', 'running', 'retry'].includes(recordingEditJob(f.store, f.owner, job).state),
    120000,
    'for the trim',
  )
  await settleDvrEdits(f.store)
  return recordingEditJob(f.store, f.owner, job)
}
async function trim(f: F, start: number, end: number) {
  const preview = await previewRecordingEdit(f.store, f.owner, {
    recordingId: f.recording,
    start,
    end,
  })
  const job = await createRecordingEdit(f.store, f.owner, {
    recordingId: f.recording,
    start,
    end,
    confirmation: preview.confirmation,
  })
  return { preview, job: await finished(f, job.id) }
}
const masterOf = async (f: F, recording: string) => {
  const response = await handleRequest(f.store, f.request(`recordings/${recording}/master.m3u8`))
  assert.equal(response.status, 200)
  return response.text()
}

test(
  'a reviewed trim publishes exactly the selected decoded frames as a new recording with isolated audio, retimed captions and an untouched original',
  { timeout: 180000 },
  async (t) => {
    const f = await capturedFixture(t, { ladder: true, subtitles: true })
    saveRecordingProgress(f.store, f.owner, f.recording, { position: 5, completed: false })
    const before = await snapshot(f)
    const status = recordingEditStatus(f.store, f.owner, f.recording)
    assert.equal(status.canTrim, true, status.reason)
    assert.equal(status.derivedFrom, null)

    // Review through the production HTTP handler.
    const reviewed = await handleRequest(
      f.store,
      f.request('recording-edits/preview', 'POST', {
        recordingId: f.recording,
        start: 3.3,
        end: 9.71,
      }),
    )
    assert.equal(reviewed.status, 200, await reviewed.clone().text())
    const preview = await reviewed.json()
    // Start: the frame shown at 3.3 s is frame 79 (3.2917 s). End is exclusive:
    // the frame shown at 9.71 s (233, 9.7083 s) is the first one left out.
    assert.equal(preview.start.frame, 79)
    assert.ok(Math.abs(preview.start.time - 79 / FPS) < 1e-6, String(preview.start.time))
    assert.equal(preview.end.frame, 233)
    assert.ok(Math.abs(preview.end.time - 233 / FPS) < 1e-6)
    assert.equal(preview.end.endOfRecording, false)
    assert.ok(Math.abs(preview.duration - 154 / FPS) < 1e-6)
    assert.equal(preview.approximateFrames, 154)
    assert.deepEqual(preview.video, {
      width: 320,
      height: 180,
      frameRate: 24,
      codec: 'H.264',
      range: 'SDR',
    })
    assert.match(preview.copyTitle, /· 0:03\.292–0:09\.708$/)
    assert.match(preview.confirmation, /^[a-f0-9]{64}$/)
    assert.ok(preview.notes.some((n: string) => /re-encodes/.test(n) && /original keeps/.test(n)))
    assert.ok(preview.notes.some((n: string) => /Only one quality, 320×180/.test(n)))
    const kinds = preview.tracks.map((tr: Record<string, string>) => [
      tr.kind,
      tr.name,
      tr.language,
      tr.characteristics,
      tr.action,
    ])
    assert.deepEqual(kinds, [
      ['video', '180p video', null, null, 'encode'],
      ['audio', 'English', 'en', null, 'encode'],
      ['audio', 'Português', 'pt', 'public.accessibility.describes-video', 'encode'],
      ['subtitle', 'Português (Portugal)', 'pt-PT', null, 'retime'],
      ['video', '90p video', null, null, 'omit-rung'],
      ['audio', 'Audio-only version', null, null, 'omit-duplicate'],
    ])
    assert.equal(preview.existingCopyId, null)
    // Nothing is written by a review.
    assert.equal(await snapshot(f), before)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 1)

    // A forged or stale confirmation is refused.
    const forged = await handleRequest(
      f.store,
      f.request('recording-edits', 'POST', {
        recordingId: f.recording,
        start: 3.3,
        end: 9.8,
        confirmation: preview.confirmation,
      }),
    )
    assert.equal(forged.status, 409)
    const created = await handleRequest(
      f.store,
      f.request('recording-edits', 'POST', {
        recordingId: f.recording,
        start: 3.3,
        end: 9.71,
        confirmation: preview.confirmation,
      }),
    )
    assert.equal(created.status, 201, await created.clone().text())
    const queued = (await created.json()) as DvrEditJob
    assert.equal(queued.copyId, null)
    assert.ok(['queued', 'running'].includes(queued.state))
    const job = await finished(f, queued.id)
    assert.equal(job.state, 'complete', job.message)
    assert.equal(job.frames, 154)
    assert.ok(job.copyId)

    // The original: rows, asset bytes and personal progress are unchanged.
    assert.equal(await snapshot(f), before)
    assert.equal(recordingDetails(f.store, f.owner, f.recording).position, 5)

    // The copy is an ordinary complete recording with its own state.
    const copy = recordingDetails(f.store, f.owner, job.copyId!)
    assert.equal(copy.state, 'complete')
    assert.ok(copy.available)
    assert.equal(copy.position, 0)
    assert.equal(copy.ownerId, f.owner.id)
    assert.equal(copy.title, preview.copyTitle)
    assert.ok(Math.abs(copy.duration - 154 / FPS) < 0.05, String(copy.duration))
    assert.ok(
      copy.events.some(
        (e) => e.kind === 'trimmed' && /original recording.*unchanged/.test(e.message),
      ),
    )
    assert.ok(
      recordingDetails(f.store, f.owner, f.recording).events.some((e) => e.kind === 'trim-copy'),
    )
    const copyStatus = recordingEditStatus(f.store, f.owner, job.copyId!)
    assert.equal(copyStatus.derivedFrom?.sourceId, f.recording)
    assert.equal(copyStatus.derivedFrom?.sourceAvailable, true)

    // Master: one truthful rung at the source resolution; exact language/role semantics.
    const master = await masterOf(f, job.copyId!)
    const variants = master.split('\n').filter((l) => l.startsWith('#EXT-X-STREAM-INF:'))
    assert.equal(variants.length, 1)
    assert.match(variants[0], /RESOLUTION=320x180/)
    assert.match(variants[0], /CODECS="avc1\.64[0-9a-f]{4},mp4a\.40\.2"/)
    assert.match(variants[0], /AUDIO="aud"/)
    assert.match(variants[0], /SUBTITLES="subs"/)
    assert.match(variants[0], /FRAME-RATE=24\.000/)
    const media = master.split('\n').filter((l) => l.startsWith('#EXT-X-MEDIA:'))
    assert.equal(media.length, 3)
    assert.match(media[0], /NAME="English",LANGUAGE="en"/)
    assert.match(media[1], /NAME="Português",LANGUAGE="pt",/)
    assert.match(media[1], /CHARACTERISTICS="public\.accessibility\.describes-video"/)
    assert.ok(!/LANGUAGE="pt-PT"/.test(media[1]))
    assert.match(media[2], /TYPE=SUBTITLES.*NAME="Português \(Portugal\)",LANGUAGE="pt-PT"/)
    assert.ok(!master.includes(f.origin))

    // Video through the archive API: exactly frames 79..232, in order.
    const videoUri = master.split('\n').find((l) => l.startsWith('/api/'))!
    const video = await trackBytes(f.store, f.request, videoUri)
    const videoFile = join(f.root, 'copy-video.ts')
    await writeFile(videoFile, video.bytes)
    const frames = await frameNumbers(videoFile)
    assert.equal(frames.length, 154)
    assert.deepEqual(
      frames,
      Array.from({ length: 154 }, (_, i) => 79 + i),
    )
    assert.match(video.playlist, /#EXT-X-ENDLIST/)

    // Alternate audio stays isolated and aligned to the cut.
    const uris = media.map((l) => /URI="([^"]+)"/.exec(l)![1])
    for (const [i, expected] of [
      [0, 440],
      [1, 880],
    ] as const) {
      const track = await trackBytes(f.store, f.request, uris[i])
      const file = join(f.root, `copy-audio-${i}.ts`)
      await writeFile(file, track.bytes)
      const measured = await tone(file)
      assert.ok(
        Math.abs(measured.hz - expected) < 8,
        `${expected} Hz track measured ${measured.hz}`,
      )
      assert.ok(Math.abs(measured.seconds - 154 / FPS) < 0.08, `audio ${measured.seconds}s`)
      assert.ok(measured.audible > 154 / FPS - 0.1, `audible ${measured.audible}s`)
    }

    // Captions: kept verbatim (ids, settings, styling) and retimed to the new start.
    const subtitles = await trackBytes(f.store, f.request, uris[2])
    const text = subtitles.bytes.toString('utf8')
    assert.match(text, /^WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:\d+,LOCAL:00:00:00\.000/)
    assert.match(text, /STYLE\n::cue \{ color: yellow \}/)
    const outFirstPts = Number(/MPEGTS:(\d+)/.exec(text)![1])
    const probe = JSON.parse(
      (
        await (
          await import('./helpers/dvr-edits.ts')
        ).run('ffprobe', [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=start_pts',
          '-of',
          'json',
          videoFile,
        ])
      ).stdout,
    )
    assert.equal(outFirstPts, Number(probe.streams[0].start_pts))
    const cues = parseSegmentVtt(text).cues.map((c) => ({
      ...c,
      start: Math.round((c.start - outFirstPts / 90000) * 1000) / 1000,
      end: Math.round((c.end - outFirstPts / 90000) * 1000) / 1000,
    }))
    const offset = 79 / FPS
    const round = (v: number) => Math.round(v * 1000) / 1000
    assert.deepEqual(cues[0], {
      id: 'cue-3',
      start: 0,
      end: round(3.75 - offset),
      settings: 'line:0 align:start',
      text: 'Cue 3',
    })
    assert.deepEqual(
      cues.find((c) => c.id === 'cue-5'),
      {
        id: 'cue-5',
        start: round(5.25 - offset),
        end: round(5.75 - offset),
        settings: 'line:0 align:start',
        text: '<i>Cue 5</i>\nsecond line',
      },
    )
    assert.deepEqual(cues.at(-1), {
      id: 'cue-9',
      start: round(9.25 - offset),
      end: round(154 / FPS),
      settings: 'line:0 align:start',
      text: 'Cue 9',
    })
    assert.equal(cues.length, 7)

    // Independent progress in both directions.
    saveRecordingProgress(f.store, f.owner, job.copyId!, { position: 2 })
    assert.equal(recordingDetails(f.store, f.owner, f.recording).position, 5)
    assert.equal(recordingDetails(f.store, f.owner, job.copyId!).position, 2)
    // Shared viewing follows the same rules: the child (age limit 12) sees the 6+ copy.
    assert.equal(recordingDetails(f.store, f.child, job.copyId!).position, 0)

    // The same frames cannot be queued again; the preview points at the copy.
    const again = await previewRecordingEdit(f.store, f.owner, {
      recordingId: f.recording,
      start: 3.3,
      end: 9.71,
    })
    assert.equal(again.existingCopyId, job.copyId)
    await assert.rejects(
      createRecordingEdit(f.store, f.owner, {
        recordingId: f.recording,
        start: 3.3,
        end: 9.71,
        confirmation: again.confirmation,
      }),
      /already exists/,
    )

    // Backup inventory covers the copy's media with checksums.
    const copyAssets = f.store
      .all(
        'SELECT f.asset FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
        job.copyId!,
      )
      .map((r) => r.asset)
    assert.ok(copyAssets.length >= 4)
    const backup = await createBackup({
      database: f.path,
      recordingsRoot: f.store.options.recordingsRoot,
      destination: join(f.root, 'backup'),
    })
    const manifest = await verifyBackup(backup.destination)
    const inventory = new Set(manifest.assets.map((a) => a.hash))
    for (const asset of copyAssets) assert.ok(inventory.has(asset))
    // Trim scratch is removed precisely; only the ownership marker remains.
    assert.deepEqual(await readdir(join(f.root, 'edit-work')), ['.owner'])
    void editRecordingMetadata
    void startDvrEdits
  },
)
