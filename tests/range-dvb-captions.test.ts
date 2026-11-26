/**
 * DVB captions on reviewed episode ranges through the production handler,
 * on-disk SQLite and ranges registered by browse → review → confirm
 * (docs/dvb-bitmap-captions.md). Every chunk at every level, both audio
 * tracks, frame-exact against FFmpeg's own DVB decoder and the authored cues.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlaybackSession } from '../src/lib/types.ts'
import { chunkPlan, parseTimeline, segmentById } from '../src/server/episode-segments.ts'
import { playbackStats, startPlayback } from '../src/server/playback.ts'
import { selectProfile } from '../src/server/domain.ts'
import { DVB_FORCED_UNAVAILABLE, reviewedDvbStream } from '../src/server/dvb-captions.ts'
import {
  chunks,
  combinedFixture,
  decodeAudio,
  fetchChunk,
  sha256,
  startTimes,
  tone,
  type Fixture,
} from './helpers/combined-episodes.ts'
import {
  INTEGER,
  RATIONAL,
  TICK,
  captioned,
  chunkFrames,
  referenceFrames,
  registerRanges,
  type Layout,
  type Sampler,
} from './helpers/range-pgs.ts'
import {
  cueColor,
  dvbRangeSource,
  yuv,
  type Box,
  type DvbRangeSource,
  type FrameCue,
} from './helpers/dvb-media.ts'

const P = (x: number, y: number, color: Box['color'], region = 1): Box => ({
  region,
  x,
  y,
  width: 60,
  height: 20,
  color,
})
const QUAD = (x: number, y: number): Box => ({
  region: 2,
  x,
  y,
  width: 80,
  height: 30,
  color: ['red', 'green', 'blue', 'yellow'],
})
const R = (x: number, y: number, color: Box['color'] = 'yellow'): Box => ({
  region: 3,
  x,
  y,
  width: 40,
  height: 20,
  color,
  depth: 2,
})

/**
 * INTEGER track 1: held across A's start (15), erase (30), quadrants in their
 * own 4-bit CLUT next to a 2-bit region with its own CLUT across A's chunk
 * boundary, cues ending/starting exactly at A's end (180), one ending at B's
 * start (210), one held across B's chunk boundary, one starting at B's end.
 */
const TRACK_1: (FrameCue & { stop: number })[] = [
  { frame: 15, early: 0.03, boxes: [P(20, 80, 'red')], stop: 30 },
  { frame: 50, boxes: [P(40, 90, 'green')], stop: 70 },
  { frame: 100, early: 0.01, boxes: [QUAD(200, 80), R(120, 100)], stop: 126 },
  { frame: 140, early: 0.05, boxes: [P(20, 80, 'blue'), R(200, 100)], stop: 161 },
  { frame: 170, boxes: [R(120, 100, 'magenta')], stop: 180 },
  { frame: 180, boxes: [P(20, 80, 'blue')], stop: 210 },
  { frame: 290, early: 0.02, boxes: [R(200, 100, 'magenta')], stop: 320 },
  { frame: 331, boxes: [P(20, 80, 'red')], stop: 345 },
]
const TRACK_2: (FrameCue & { stop: number })[] = [
  {
    frame: 40,
    boxes: [{ region: 5, x: 100, y: 80, width: 50, height: 20, color: 'magenta', depth: 8 }],
    stop: 60,
  },
  {
    frame: 230,
    boxes: [{ region: 5, x: 100, y: 80, width: 50, height: 20, color: 'green', depth: 8 }],
    stop: 250,
  },
]
/** RATIONAL: a cue held across the adjacent A/B cut, an erase, a caption-first container zero. */
const TRACK_R: (FrameCue & { stop: number })[] = [
  { frame: 20, early: 0.01, boxes: [P(20, 80, 'blue')], stop: 33 },
  {
    frame: 180,
    early: 0.015,
    boxes: [{ region: 4, x: 200, y: 90, width: 40, height: 24, color: 'red' }],
    stop: 300,
  },
  { frame: 330, boxes: [P(20, 80, 'green')], stop: 420 },
]
/**
 * Display sets: each cue, then an erase on its stop frame (exactly on its
 * time), unless the next cue replaces it on that frame: display sets need
 * distinct PTS (EN 300 743 §8.3).
 */
const sets = (track: (FrameCue & { stop: number })[]): FrameCue[] =>
  track
    .flatMap((c) => [
      c,
      ...(track.some((n) => n.frame === c.stop) ? [] : [{ frame: c.stop, boxes: [] }]),
    ])
    .sort((a, b) => a.frame - b.frame)
const SAMPLES: [number, number][] = [
  [50, 90],
  [70, 100],
  [215, 87],
  [255, 87],
  [215, 102],
  [255, 102],
  [220, 110],
  [140, 110],
  [125, 90],
  [220, 102],
]

async function setup(
  t: Parameters<typeof combinedFixture>[0],
  layout: Layout,
  tracks: (FrameCue & { stop: number })[][],
) {
  const f = await combinedFixture(t)
  const source = await dvbRangeSource(join(f.media, 'Show'), layout, tracks.map(sets))
  const hash = await sha256(source.path)
  const { receipt } = await registerRanges(f, source as never)
  const segments = Object.fromEntries(
    Object.entries(layout.ranges).map(([part, episodeId]) => [
      part,
      receipt.segments.find((s) => s.episodeId === episodeId)!.segmentId,
    ]),
  )
  return { f, source, hash, receipt, segments }
}
async function openRange(
  f: Fixture,
  fileId: string,
  episodeId: string,
  segmentId: string,
  extra: Record<string, unknown> = {},
) {
  const session = await f.json<PlaybackSession>('POST', 'media-versions/show/playback', {
    episodeId,
    fileId,
    segmentId,
    mode: 'auto',
    cap: null,
    ...extra,
  })
  await f.json('POST', `playback/${session.id}/ownership`, {})
  return session
}
/** Authored truth: the colour drawn on source frame k (cue frame ≤ k < stop). */
function authored(track: (FrameCue & { stop: number })[], k: number, x: number, y: number) {
  const cue = track.find((c) => c.frame <= k && k < c.stop)
  return cue ? cueColor({ ticks: 0, boxes: cue.boxes }, x, y) : null
}
/** At least 2 px inside its box (the reference overlays onto 4:2:0 video, so edges mix chroma). */
function interior(track: (FrameCue & { stop: number })[], k: number, x: number, y: number) {
  const cue = track.find((c) => c.frame <= k && k < c.stop)
  return !!cue?.boxes.some(
    (b) => x >= b.x + 2 && x < b.x + b.width - 2 && y >= b.y + 2 && y < b.y + b.height - 2,
  )
}

async function checkSession(
  f: Fixture,
  source: DvbRangeSource,
  session: PlaybackSession,
  part: string,
  audioTrack: 0 | 1,
  reference: Map<number, Sampler>,
  track: (FrameCue & { stop: number })[],
) {
  const p = source.layout.parts.find((x) => x.name === part)!
  const timeline = parseTimeline(segmentById(f.store, session.segmentId!)!.set.timeline)
  const plan = chunkPlan(timeline, p.first, p.end)
  const shown = new Set<number>()
  for (const level of session.levels) {
    const list = await chunks(f, session, level.id)
    assert.equal(list.uris.length, plan.count)
    for (const i of [...list.uris.keys()].reverse()) {
      const chunk = plan.chunk(i)
      const { path } = await fetchChunk(f, session, list.uris[i])
      const frames = chunkFrames(path, level.width, level.videoHeight)
      assert.deepEqual(
        frames.map((x) => x.index),
        Array.from({ length: chunk.f1 - chunk.f0 }, (_, j) => chunk.f0 + j),
        `${part} ${level.id} chunk ${i}: exactly frames ${chunk.f0}–${chunk.f1 - 1}`,
      )
      const sx = level.width / 320,
        sy = level.videoHeight / 180
      for (const frame of frames)
        for (const [x, y] of SAMPLES) {
          const color = authored(track, frame.index, x, y)
          const want = reference.get(frame.index)!(x, y),
            got = frame.at(x * sx, y * sy)
          const where = `${part} ${level.id} frame ${frame.index} at ${x},${y}: got ${got} ref ${want} authored ${color}`
          // FFmpeg's decode and the authored cues agree; the output matches both.
          assert.equal(captioned(want), !!color, `reference ${where}`)
          assert.equal(captioned(got), !!color, where)
          if (color) {
            shown.add(frame.index)
            const c = yuv(color)
            // FFmpeg converts CLUTs through clipped RGB: saturated red moves ~10 levels.
            if (interior(track, frame.index, x, y))
              assert.ok(
                Math.abs(want[1] - c[1]) <= 16 && Math.abs(want[2] - c[2]) <= 16,
                `reference colour ${where}`,
              )
            assert.ok(Math.abs(got[1] - c[1]) <= 36 && Math.abs(got[2] - c[2]) <= 36, where)
          } else assert.ok(Math.abs(got[0] - want[0]) <= 30, where)
        }
      const starts = startTimes(path)
      assert.ok(
        Math.abs(starts.video - 1.4 - chunk.start) < 0.0011,
        `${starts.video} vs ${chunk.start}`,
      )
      assert.ok(Math.abs(starts.video - starts.audio - session.mediaTimeOffset!) < 0.0011)
      const samples = decodeAudio(path)
      const middle = samples.subarray(
        Math.floor(samples.length * 0.2),
        Math.floor(samples.length * 0.8),
      )
      assert.ok(tone(middle, p.tones[audioTrack]) > 0.1, `${part} audio ${audioTrack} tone`)
      for (const other of source.layout.parts)
        if (other.tones[audioTrack] !== p.tones[audioTrack])
          assert.ok(tone(middle, other.tones[audioTrack]) < 0.02, `no ${other.name} audio`)
    }
  }
  return shown
}

test('reviewed ranges burn DVB captions frame-exactly against FFmpeg’s decoder and the authored cues', async (t) => {
  const { f, source, hash, receipt, segments } = await setup(t, INTEGER, [TRACK_1, TRACK_2])
  const [track, track2] = source.pgs
  const timeline = parseTimeline(segmentById(f.store, segments.A)!.set.timeline)
  assert.ok(reviewedDvbStream(timeline, { index: track, codec_name: 'dvb_subtitle' }))
  assert.ok(!reviewedDvbStream(timeline, { index: track, codec_name: 'hdmv_pgs_subtitle' }))
  const reference = referenceFrames(source.path, track, false, TICK)
  // The tie advance changes only frames whose time equals a cue's start or stop.
  const plain = referenceFrames(source.path, track, false)
  const ties = new Set(
    sets(TRACK_1)
      .filter((c) => !c.early)
      .map((c) => c.frame),
  )
  for (const [k, sample] of plain)
    for (const [x, y] of SAMPLES)
      if (captioned(sample(x, y)) !== captioned(reference.get(k)!(x, y)))
        assert.ok(ties.has(k), `frame ${k} differs only as an exact tie`)
  for (const [part, segmentId] of Object.entries(segments)) {
    const episodeId = INTEGER.ranges[part]
    const offer = await openRange(f, receipt.fileId, episodeId, segmentId)
    assert.equal(offer.burnInSubtitleTrack, null)
    for (const index of [track, track2])
      assert.deepEqual(offer.subtitles.find((s) => s.index === index)!.burnIn, {
        available: true,
        reason: null,
      })
    await f.json('POST', `playback/${offer.id}/stop`, {})
    for (const audio of [0, 1] as const) {
      const all = await openRange(f, receipt.fileId, episodeId, segmentId, {
        audioTrack: source.audio[audio],
        burnInSubtitleTrack: track,
      })
      assert.equal(all.burnInSubtitleTrack, track)
      assert.equal(all.burnInSubtitleMode, 'all')
      assert.equal(all.segmentId, segmentId)
      assert.match(all.progressGrant!, /^[a-f0-9]{48}$/)
      const shown = await checkSession(f, source, all, part, audio, reference, TRACK_1)
      assert.ok(shown.size > 10, `${part} draws captions`)
      await f.json('POST', `playback/${all.id}/stop`, {})
    }
  }
  // The edges: held into A, ends at A's end, starts at A's end, ends at B's
  // start, held across B's chunk boundary, starts at B's end.
  const at = (k: number, x: number, y: number) => reference.get(k)!(x, y)
  assert.ok(captioned(at(21, 50, 90)) && !captioned(at(30, 50, 90)))
  assert.ok(captioned(at(179, 140, 110)) && !captioned(at(180, 140, 110)))
  assert.ok(captioned(at(180, 50, 90)) && !captioned(at(179, 50, 90)))
  assert.ok(captioned(at(209, 50, 90)) && !captioned(at(210, 50, 90)))
  assert.ok(captioned(at(305, 220, 110)) && captioned(at(306, 220, 110)))
  assert.ok(!captioned(at(330, 50, 90)) && captioned(at(331, 50, 90)))
  assert.equal(await sha256(source.path), hash, 'source unchanged')
  const stats = playbackStats(f.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})

test('adjacent 24000/1001 ranges with a caption-first container zero split a held DVB cue at the cut', async (t) => {
  const { f, source, receipt, segments } = await setup(t, RATIONAL, [TRACK_R])
  const [track] = source.pgs
  assert.equal(source.zero, RATIONAL.captions, 'the caption stream is the container zero')
  const reference = referenceFrames(source.path, track, false, TICK)
  for (const [part, segmentId] of Object.entries(segments)) {
    const s = await openRange(f, receipt.fileId, RATIONAL.ranges[part], segmentId, {
      burnInSubtitleTrack: track,
    })
    const shown = await checkSession(f, source, s, part, 0, reference, TRACK_R)
    // The red cue (180–299) is drawn by A up to its last frame 259 and by B from 260.
    if (part === 'A') assert.ok(shown.has(259) && !shown.has(260))
    else assert.ok(shown.has(260) && shown.has(299) && !shown.has(300))
  }
})

test('DVB range Forced is refused before any grant; cache identity, raw denial, revocation and shared renders hold', async (t) => {
  const { f, receipt, segments, source } = await setup(t, INTEGER, [TRACK_1, TRACK_2])
  const [track, track2] = source.pgs
  const grants = f.count('episode_segment_grants')
  const refused = await f.request('POST', 'media-versions/show/playback', {
    episodeId: 'show-e2',
    fileId: receipt.fileId,
    segmentId: segments.B,
    mode: 'auto',
    burnInSubtitleTrack: track,
    burnInSubtitleMode: 'forced-only',
  })
  assert.equal(refused.status, 409)
  assert.equal((refused.data as { error: string }).error, DVB_FORCED_UNAVAILABLE)
  assert.equal(f.count('episode_segment_grants'), grants, 'no progress grant was issued')
  // Off, All, the other track and the other range never share frames; a chunk
  // drawing nothing is byte-for-byte the Off range rendition.
  const off = await openRange(f, receipt.fileId, 'show-e2', segments.B)
  const all = await openRange(f, receipt.fileId, 'show-e2', segments.B, {
    burnInSubtitleTrack: track,
  })
  const other = await openRange(f, receipt.fileId, 'show-e2', segments.B, {
    burnInSubtitleTrack: track2,
  })
  const get = async (s: PlaybackSession, i: number) => {
    const r = await f.request('GET', `playback/${s.id}/segment/180/${i}.ts`)
    assert.equal(r.status, 200, JSON.stringify(r.data))
    return r.data as Buffer
  }
  const [offB0, allB0, otherB0, offB1, otherB1] = [
    await get(off, 0),
    await get(all, 0),
    await get(other, 0),
    await get(off, 1),
    await get(other, 1),
  ]
  assert.ok(!allB0.equals(offB0), 'track 1 draws in B chunk 0')
  assert.ok(!otherB0.equals(offB0) && !otherB0.equals(allB0), 'track 2 draws its 230 cue')
  assert.ok(otherB1.equals(offB1), 'track 2 draws nothing in B chunk 1: the Off rendition')
  const allA0 = await get(
    await openRange(f, receipt.fileId, 'show-e1', segments.A, { burnInSubtitleTrack: track }),
    0,
  )
  assert.ok(!allA0.equals(allB0))
  // Raw/copied routes of the bitmap are 404; Original/Remux are refused.
  for (const resource of ['original', 'remux.mp4', `subtitle/${track}.vtt`])
    assert.equal((await f.request('GET', `playback/${all.id}/${resource}`)).status, 404, resource)
  for (const mode of ['direct', 'remux'])
    assert.equal(
      (
        await f.request('POST', 'media-versions/show/playback', {
          episodeId: 'show-e2',
          fileId: receipt.fileId,
          segmentId: segments.B,
          mode,
          burnInSubtitleTrack: track,
        })
      ).status,
      409,
    )
  // A session of range A cannot fetch range B's resources (its own session only).
  assert.equal((await f.request('GET', `playback/${all.id}/segment/180/99.ts`)).status, 404)
  // A real profile switch while the start runs fails it before any grant.
  const expect = { titleId: 'show', episodeId: 'show-e1', segmentId: segments.A }
  const before = f.count('episode_segment_grants')
  const pending = startPlayback(f.store, f.owner(), f.device, {
    fileId: receipt.fileId,
    mode: 'auto',
    expect,
    burnInSubtitleTrack: track,
  })
  await selectProfile(f.store, f.device, f.guestId)
  await assert.rejects(pending, /active profile changed/)
  await selectProfile(f.store, f.device, f.ownerId)
  assert.equal(f.count('episode_segment_grants'), before)
  // Paused ownership by heartbeat; a shared render survives its creator stopping.
  const s = await openRange(f, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track,
  })
  const first = await f.request('GET', `playback/${s.id}/segment/144/1.ts`)
  assert.equal(first.status, 200)
  assert.equal((await f.request('POST', `playback/${s.id}/heartbeat`, {})).status, 200)
  assert.ok(
    ((await f.request('GET', `playback/${s.id}/segment/144/1.ts`)).data as Buffer).equals(
      first.data as Buffer,
    ),
  )
  const creator = await openRange(f, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track,
  })
  const viewer = await openRange(f, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track,
  })
  const renders = playbackStats(f.store).renders
  const creatorChunk = f.request('GET', `playback/${creator.id}/segment/180/1.ts`)
  const viewerChunk = f.request('GET', `playback/${viewer.id}/segment/180/1.ts`)
  await f.json('POST', `playback/${creator.id}/stop`, {})
  const [, delivered] = await Promise.all([creatorChunk, viewerChunk])
  assert.equal(delivered.status, 200)
  assert.equal(playbackStats(f.store).renders - renders, 1)
  const path = join(f.root, 'viewer.ts')
  await writeFile(path, delivered.data as Buffer)
  const frames = chunkFrames(path, 320, 180)
  assert.equal(frames[0].index, 117)
  // The quadrant cue (100–125) is held into chunk 1's first frame.
  assert.ok(captioned(frames[0].at(215, 87)))
  assert.equal((await f.request('GET', `playback/${creator.id}/segment/180/0.ts`)).status, 404)
  const stats = playbackStats(f.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})
