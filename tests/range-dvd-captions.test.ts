import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlaybackSession } from '../src/lib/types.ts'
import { chunkPlan, parseTimeline, segmentById } from '../src/server/episode-segments.ts'
import { playbackStats, startPlayback } from '../src/server/playback.ts'
import { selectProfile } from '../src/server/domain.ts'
import { RANGE_PGS_FORCED_EMPTY, rangeChunkCaptions } from '../src/server/range-pgs.ts'
import { reviewedDvdStream, indexDvd, dvdExtractionArgs } from '../src/server/dvd-captions.ts'
import { streamPackets } from './helpers/dvd-frames.ts'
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
  TICK,
  captioned,
  chunkFrames,
  referenceFrames,
  registerRanges,
  type Sampler,
} from './helpers/range-pgs.ts'
import {
  DVD_INTEGER_TRACK,
  DVD_INTEGER_TRACK_2,
  DVD_SAMPLES,
  dvdRangeSource,
  type DvdRangeSource,
  type FrameUnit,
} from './helpers/range-dvd.ts'

async function setup(t: Parameters<typeof combinedFixture>[0], tracks: FrameUnit[][]) {
  const f = await combinedFixture(t)
  const source = await dvdRangeSource(join(f.media, 'Show'), INTEGER, tracks)
  const hash = await sha256(source.path)
  const { receipt } = await registerRanges(f, source as never)
  const segments = Object.fromEntries(
    Object.entries(INTEGER.ranges).map(([part, episodeId]) => [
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

/** Authored truth: the unit drawn on source frame k (first frame ≤ k < stop frame). */
function authored(units: FrameUnit[], k: number, forcedOnly: boolean) {
  return units.filter((u) => u.frame <= k && k < u.stop && (!forcedOnly || u.forced))
}

/**
 * Decodes every chunk of a range session (out of order, every level) and
 * checks each frame: the exact source frames, every sample against FFmpeg's
 * own decode (independent), the authored units, the episode clock and tone.
 */
async function checkSession(
  f: Fixture,
  source: DvdRangeSource,
  session: PlaybackSession,
  part: string,
  audioTrack: 0 | 1,
  reference: Map<number, Sampler>,
  units: FrameUnit[],
  forcedOnly: boolean,
) {
  const p = source.layout.parts.find((x) => x.name === part)!
  const segment = segmentById(f.store, session.segmentId!)!
  const timeline = parseTimeline(segment.set.timeline)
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
      for (const frame of frames) {
        const drawn = authored(units, frame.index, forcedOnly)
        for (const [x, y] of DVD_SAMPLES) {
          const want = reference.get(frame.index)!(x, y),
            got = frame.at(x * sx, y * sy)
          const inside = drawn.some(
            (u) => x >= u.x && x < u.x + u.image.width && y >= u.y && y < u.y + u.image.height,
          )
          const where = `${part} ${level.id} frame ${frame.index} at ${x},${y}: got ${got} want ${want}`
          // FFmpeg's decode and the authored units agree, and the output matches both.
          assert.equal(captioned(want), inside, `reference ${where}`)
          assert.equal(captioned(got), inside, where)
          if (inside) {
            shown.add(frame.index)
            assert.ok(Math.abs(got[1] - want[1]) <= 36 && Math.abs(got[2] - want[2]) <= 36, where)
          } else assert.ok(Math.abs(got[0] - want[0]) <= 30, where)
        }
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

test('reviewed ranges burn All and Forced DVD captions frame-exactly against FFmpeg and the authored units', async (t) => {
  const { f, source, hash, receipt, segments } = await setup(t, [
    DVD_INTEGER_TRACK,
    DVD_INTEGER_TRACK_2,
  ])
  const [track, track2] = source.pgs
  const timeline = parseTimeline(segmentById(f.store, segments.A)!.set.timeline)
  assert.ok(reviewedDvdStream(timeline, { index: track, codec_name: 'dvd_subtitle' }))
  assert.ok(!reviewedDvdStream(timeline, { index: track, codec_name: 'hdmv_pgs_subtitle' }))
  const reference = {
    all: referenceFrames(source.path, track, false, TICK),
    forced: referenceFrames(source.path, track, true, TICK),
  }
  // The tie advance changes only frames whose time equals a unit's start.
  const plain = referenceFrames(source.path, track, false)
  const ties = new Set(DVD_INTEGER_TRACK.filter((u) => !u.early).map((u) => u.frame))
  for (const [k, sample] of plain)
    for (const [x, y] of DVD_SAMPLES)
      if (captioned(sample(x, y)) !== captioned(reference.all.get(k)!(x, y)))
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
      const shown = await checkSession(
        f,
        source,
        all,
        part,
        audio,
        reference.all,
        DVD_INTEGER_TRACK,
        false,
      )
      assert.ok(shown.size > 10, `${part} draws captions`)
    }
    const forced = await openRange(f, receipt.fileId, episodeId, segmentId, {
      burnInSubtitleTrack: track,
      burnInSubtitleMode: 'forced-only',
    })
    assert.equal(forced.burnInSubtitleMode, 'forced-only')
    await checkSession(f, source, forced, part, 0, reference.forced, DVD_INTEGER_TRACK, true)
  }
  // The edges themselves: held into A, ends at A's end, starts at A's end, ends
  // at B's start, held across B's chunk boundary, starts at B's end.
  const at = (k: number, x: number, y: number) => reference.all.get(k)!(x, y)
  assert.ok(captioned(at(21, 50, 90)) && !captioned(at(30, 50, 90)))
  assert.ok(captioned(at(179, 140, 110)) && !captioned(at(180, 140, 110)))
  assert.ok(captioned(at(180, 50, 90)) && !captioned(at(179, 50, 90)))
  assert.ok(captioned(at(209, 50, 90)) && !captioned(at(210, 50, 90)))
  assert.ok(captioned(at(305, 220, 112)) && captioned(at(306, 220, 112)))
  assert.ok(!captioned(at(330, 50, 90)) && captioned(at(331, 50, 90)))
  assert.equal(await sha256(source.path), hash, 'source unchanged')
  const stats = playbackStats(f.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})

test('DVD Forced only on a range needs its own FSTA_DSP; refusal precedes any grant; cache identity is exact', async (t) => {
  const { f, receipt, segments, source } = await setup(t, [DVD_INTEGER_TRACK, DVD_INTEGER_TRACK_2])
  const [track, track2] = source.pgs
  const grants = f.count('episode_segment_grants')
  const refused = await f.request('POST', 'media-versions/show/playback', {
    episodeId: 'show-e2',
    fileId: receipt.fileId,
    segmentId: segments.B,
    mode: 'auto',
    burnInSubtitleTrack: track2,
    burnInSubtitleMode: 'forced-only',
  })
  assert.equal(refused.status, 409)
  assert.equal((refused.data as { error: string }).error, RANGE_PGS_FORCED_EMPTY)
  assert.equal(f.count('episode_segment_grants'), grants, 'no progress grant was issued')
  assert.equal(playbackStats(f.store).active, 0)
  const forcedA = await openRange(f, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track2,
    burnInSubtitleMode: 'forced-only',
  })
  assert.equal((await f.request('GET', `playback/${forcedA.id}/segment/180/0.ts`)).status, 200)
  // Off, All, Forced, the other track and the other range never share frames;
  // a chunk drawing nothing is byte-for-byte the Off range rendition.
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
  // B chunk 0 (frames 210–305): track 1 draws nothing until 290 (held into chunk 1).
  const [offB0, allB0, otherB0, offB1, allB1] = [
    await get(off, 0),
    await get(all, 0),
    await get(other, 0),
    await get(off, 1),
    await get(all, 1),
  ]
  assert.ok(!allB0.equals(offB0), 'track 1 draws its 290 unit in chunk 0')
  assert.ok(!otherB0.equals(offB0) && !otherB0.equals(allB0))
  assert.ok(!allB1.equals(offB1))
  const forcedB = await openRange(f, receipt.fileId, 'show-e2', segments.B, {
    burnInSubtitleTrack: track,
    burnInSubtitleMode: 'forced-only',
  })
  // Track 1's only unit drawn in B chunk 0 is forced: the same pictures, but
  // Forced has its own identity, so it is rendered separately, never shared.
  const renders = playbackStats(f.store).renders
  const forcedB0 = await get(forcedB, 0)
  // Separate two-thread VBV encodes are not bit-exact, even for identical raw
  // input. Check the complete render input and the actual media invariants;
  // keep the distinct-cache/render assertion below.
  const timeline = parseTimeline(segmentById(f.store, segments.B)!.set.timeline)
  const indexed = indexDvd(
    execFileSync('ffmpeg', ['-v', 'error', ...dvdExtractionArgs(source.path, track)], {
      maxBuffer: 8e6,
    }),
  )
  assert.deepEqual(
    rangeChunkCaptions(indexed, timeline, 210, 306, 'all'),
    rangeChunkCaptions(indexed, timeline, 210, 306, 'forced-only'),
    'the same complete caption atlas and frame intervals reach the encoder',
  )
  const expectedFrames = Array.from({ length: 96 }, (_, i) => 210 + i)
  const clocks: ReturnType<typeof streamPackets>[] = []
  const sound: ReturnType<typeof streamPackets>[] = []
  for (const [mode, bytes] of [
    ['all', allB0],
    ['forced-only', forcedB0],
  ] as const) {
    const path = join(f.root, `equivalent-${mode}.ts`)
    await writeFile(path, bytes)
    const frames = chunkFrames(path, 320, 180)
    assert.deepEqual(
      frames.map((frame) => frame.index),
      expectedFrames,
      `${mode}: source frames`,
    )
    for (const frame of frames)
      for (const [x, y] of DVD_SAMPLES) {
        const units = authored(DVD_INTEGER_TRACK, frame.index, mode === 'forced-only')
        const inside = units.some(
          (u) => x >= u.x && x < u.x + u.image.width && y >= u.y && y < u.y + u.image.height,
        )
        assert.equal(
          captioned(frame.at(x, y)),
          inside,
          `${mode}: frame ${frame.index} at ${x},${y}`,
        )
      }
    clocks.push(streamPackets(bytes, 'v:0', path))
    sound.push(streamPackets(bytes, 'a:0', path))
  }
  assert.deepEqual(
    clocks[0].times,
    expectedFrames.map((_, i) => [126000 + i * 7500, 126000 + i * 7500]),
  )
  assert.deepEqual(clocks[1].times, clocks[0].times, 'the same complete video clock')
  assert.deepEqual(sound[1].times, sound[0].times, 'the same complete audio clock')
  assert.deepEqual(sound[1].payload, sound[0].payload, 'the same encoded source audio')
  assert.equal(playbackStats(f.store).renders - renders, 1)
  // A range never shares a chunk with the other range's same index.
  const allA0 = await get(
    await openRange(f, receipt.fileId, 'show-e1', segments.A, { burnInSubtitleTrack: track }),
    0,
  )
  assert.ok(!allA0.equals(allB0))
})

test('DVD range captions keep raw denial, ownership, revocation during extraction and shared renders after a creator stops', async (t) => {
  const { f, source, receipt, segments } = await setup(t, [DVD_INTEGER_TRACK])
  const [track] = source.pgs
  const expect = { titleId: 'show', episodeId: 'show-e1', segmentId: segments.A }
  const grants = f.count('episode_segment_grants')
  const pending = startPlayback(f.store, f.owner(), f.device, {
    fileId: receipt.fileId,
    mode: 'auto',
    expect,
    burnInSubtitleTrack: track,
  })
  await selectProfile(f.store, f.device, f.guestId)
  await assert.rejects(pending, /active profile changed/)
  await selectProfile(f.store, f.device, f.ownerId)
  assert.equal(f.count('episode_segment_grants'), grants)
  const s = await openRange(f, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track,
  })
  for (const resource of ['original', 'remux.mp4', `subtitle/${track}.vtt`])
    assert.equal((await f.request('GET', `playback/${s.id}/${resource}`)).status, 404, resource)
  for (const mode of ['direct', 'remux'])
    assert.equal(
      (
        await f.request('POST', 'media-versions/show/playback', {
          episodeId: 'show-e1',
          fileId: receipt.fileId,
          segmentId: segments.A,
          mode,
          burnInSubtitleTrack: track,
        })
      ).status,
      409,
    )
  const first = await f.request('GET', `playback/${s.id}/segment/144/1.ts`)
  assert.equal(first.status, 200)
  assert.equal((await f.request('POST', `playback/${s.id}/heartbeat`, {})).status, 200)
  const resumed = await f.request('GET', `playback/${s.id}/segment/144/1.ts`)
  assert.ok((resumed.data as Buffer).equals(first.data as Buffer))
  // Two sessions wait on one render; the creator stopping never cancels the other.
  const creator = await openRange(f, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track,
  })
  const other = await openRange(f, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track,
  })
  const renders = playbackStats(f.store).renders
  const creatorChunk = f.request('GET', `playback/${creator.id}/segment/180/1.ts`)
  const otherChunk = f.request('GET', `playback/${other.id}/segment/180/1.ts`)
  await f.json('POST', `playback/${creator.id}/stop`, {})
  const [, delivered] = await Promise.all([creatorChunk, otherChunk])
  assert.equal(delivered.status, 200)
  assert.equal(playbackStats(f.store).renders - renders, 1)
  const path = join(f.root, 'other-viewer.ts')
  await writeFile(path, delivered.data as Buffer)
  const frames = chunkFrames(path, 320, 180)
  assert.equal(frames[0].index, 117)
  // The quadrant unit (100–125) is held into chunk 1's first frame.
  assert.ok(captioned(frames[0].at(215, 87)))
  assert.equal((await f.request('GET', `playback/${creator.id}/segment/180/0.ts`)).status, 404)
  const stats = playbackStats(f.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})

test('DVD units map once to whole frames: a held unit with no STP_DSP ends where the next unit takes over', async (t) => {
  const { dvdHarness } = await import('./helpers/dvd-harness.ts')
  const { dvdVideo, image, DVD_PALETTE } = await import('./helpers/dvd-fixture.ts')
  const { indexDvd } = await import('../src/server/dvd-captions.ts')
  const { rangeChunkCaptions, rangeChunkHasCaptions, rangeHasForced } =
    await import('../src/server/range-pgs.ts')
  const { execFileSync } = await import('node:child_process')
  const h = await dvdHarness(t)
  const g = image(20, 10, () => 1)
  const show = (start: 'start' | 'forced') => [
    { type: 'color' as const, values: [0, 2, 0, 0] as [number, number, number, number] },
    { type: 'alpha' as const, values: [0, 15, 0, 0] as [number, number, number, number] },
    { type: 'area' as const, x1: 4, x2: 23, y1: 4, y2: 13 },
    { type: 'image' as const, image: 0 },
    { type: start },
  ]
  const path = await dvdVideo(join(h.media, 'held.mkv'), {
    seconds: 3,
    rate: '12',
    size: { width: 64, height: 64 },
    tracks: [
      {
        size: { width: 64, height: 64 },
        palette: DVD_PALETTE,
        packets: [
          // Exactly on frame 6, never stopped: held until the next unit's first sequence.
          { at: 0.5, images: [g], controls: [{ date: 0, commands: show('start') }] },
          {
            at: 1.25,
            images: [g],
            controls: [
              { date: 0, commands: show('forced') },
              { date: 22, commands: [{ type: 'stop' }] },
            ],
          },
        ],
      },
    ],
  })
  // Use playback's extraction and the source's actual clock zero. Depending on
  // FFmpeg's AAC muxing, audio may start before picture zero in this fixture.
  const data = execFileSync('ffmpeg', ['-v', 'error', ...dvdExtractionArgs(path, 3)])
  const track = indexDvd(data)
  const facts = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  ) as {
    streams: { index: number; start_pts: number; time_base: string }[]
    format: { start_time: string }
  }
  const video = facts.streams.find((s) => s.index === 0)!
  const [tbNum, tbDen] = video.time_base.split('/').map(Number)
  // The actual 12 fps picture grid relative to the probed container origin.
  const grid = {
    version: 1 as const,
    formatStartUs: Math.round(Number(facts.format.start_time) * 1e6),
    duration: 3,
    video: {
      index: 0,
      codec: 'h264',
      width: 64,
      height: 64,
      tbNum,
      tbDen,
      fpsNum: 12,
      fpsDen: 1,
      originPts: video.start_pts,
      frames: 36,
    },
    audio: [],
    subtitles: [{ index: 3, codec: 'dvd_subtitle', text: false }],
  }
  const frames = (selection: 'all' | 'forced-only', f0 = 0, f1 = 36) =>
    rangeChunkCaptions(track, grid, f0, f1, selection)?.overlays.map((o) => [
      o.from + f0,
      o.to + f0,
    ]) ?? []
  // 1.25 + 22·1024/90000 = 1.50031 s is within the reviewed grid's 1 ms tolerance
  // of frame 18 (range-pgs-frames-v2), so frame 18 is the first one erased.
  assert.deepEqual(frames('all'), [
    [6, 15],
    [15, 18],
  ])
  assert.deepEqual(frames('forced-only'), [[15, 18]])
  // Clipped per range: a range starting inside the held unit draws it from its first frame.
  assert.deepEqual(frames('all', 10, 17), [
    [10, 15],
    [15, 17],
  ])
  assert.equal(rangeChunkHasCaptions(track, grid, 18, 36, 'all'), false)
  assert.equal(rangeHasForced(track, grid, 0, 15), false, 'the held unforced unit proves nothing')
  assert.equal(rangeHasForced(track, grid, 17, 30), true)
  assert.equal(rangeHasForced(track, grid, 18, 36), false)
})
