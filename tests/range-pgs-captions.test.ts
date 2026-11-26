import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlaybackSession } from '../src/lib/types.ts'
import {
  chunkPlan,
  parseTimeline,
  segmentById,
  type Timeline,
} from '../src/server/episode-segments.ts'
import { indexPgs } from '../src/server/pgs-captions.ts'
import { playbackStats, startPlayback } from '../src/server/playback.ts'
import { digest, id } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  RANGE_PGS_FORCED_EMPTY,
  rangeChunkCaptions,
  rangeChunkHasCaptions,
  rangeHasForced,
  reviewedPgsStream,
} from '../src/server/range-pgs.ts'
import {
  api,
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
  HEIGHT,
  INTEGER,
  INTEGER_TRACK,
  INTEGER_TRACK_2,
  RATIONAL,
  RATIONAL_TRACK,
  SAMPLES,
  WIDTH,
  INTEGER_CROP,
  TICK,
  captioned,
  chroma,
  chunkFrames,
  compareFrames,
  referenceFrames,
  registerRanges,
  rangeSource,
  type Crop,
  type FrameSet,
  type Layout,
  type Sampler,
  type Source,
} from './helpers/range-pgs.ts'
import { PGS_COLORS, encodeSup, type PgsDisplaySet } from './helpers/pgs-fixture.ts'

/** The same household on another device (its own session limit and cookie). */
async function secondDevice(f: Fixture): Promise<Fixture> {
  const raw = id() + id(),
    device = digest(raw)
  f.store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 864e5)
  const account = f.store.one('SELECT account_id FROM profiles WHERE id=?', f.ownerId)!.account_id
  attachAccount(f.store, device, account as string)
  await selectProfile(f.store, device, f.ownerId)
  const request: Fixture['request'] = async (method, path, body) => {
    const response = await handleRequest(
      f.store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
    const type = response.headers.get('Content-Type') ?? ''
    const data = type.includes('json')
      ? await response.json()
      : Buffer.from(await response.arrayBuffer())
    return { status: response.status, data, headers: response.headers }
  }
  const json = async <T>(method: string, path: string, body?: unknown, status = 200) => {
    const result = await request(method, path, body)
    assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.data)}`)
    return result.data as T
  }
  return { ...f, device, raw, request, json: json as Fixture['json'] }
}

async function setup(
  t: Parameters<typeof combinedFixture>[0],
  layout: Layout,
  tracks: FrameSet[][],
) {
  const f = await combinedFixture(t)
  const source = await rangeSource(join(f.media, 'Show'), layout, tracks)
  const hash = await sha256(source.path)
  const { receipt } = await registerRanges(f, source)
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
  // A current client confirms source ownership before opening media.
  await f.json('POST', `playback/${session.id}/ownership`, {})
  return session
}

/**
 * Decodes every chunk of one range session and checks, for every frame: the
 * exact source frame, the caption state at every sample against the
 * reference, and per chunk the episode clock and the selected audio tone.
 */
async function checkSession(
  f: Fixture,
  source: Source,
  session: PlaybackSession,
  part: string,
  audioTrack: 0 | 1,
  reference: Map<number, Sampler>,
  crop: Crop | null,
) {
  const p = source.layout.parts.find((x) => x.name === part)!
  const segment = segmentById(f.store, session.segmentId!)!
  const timeline = parseTimeline(segment.set.timeline)
  const plan = chunkPlan(timeline, p.first, p.end)
  const shown = new Set<number>()
  for (const level of session.levels) {
    const list = await chunks(f, session, level.id)
    assert.equal(list.uris.length, plan.count)
    // Out of order: the last chunk first, so no chunk depends on an earlier render.
    for (const i of [...list.uris.keys()].reverse()) {
      const chunk = plan.chunk(i)
      const { path } = await fetchChunk(f, session, list.uris[i])
      const frames = chunkFrames(path, level.width, level.videoHeight)
      assert.deepEqual(
        frames.map((x) => x.index),
        Array.from({ length: chunk.f1 - chunk.f0 }, (_, j) => chunk.f0 + j),
        `${part} ${level.id} chunk ${i}: exactly frames ${chunk.f0}–${chunk.f1 - 1}`,
      )
      for (const k of compareFrames(
        frames,
        level.width,
        level.videoHeight,
        reference,
        crop,
        `${part} ${level.id}`,
      ))
        shown.add(k)
      // Episode clock: the chunk's first picture at its relative start (+1.4 s
      // MPEG-TS offset), audio on the declared priming offset.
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

test('reviewed ranges burn All and Forced PGS captions frame-exactly, matching an independent FFmpeg decode', async (t) => {
  const { f, source, hash, receipt, segments } = await setup(t, INTEGER, [
    INTEGER_TRACK,
    INTEGER_TRACK_2,
  ])
  const [track, track2] = source.pgs
  const protectedRows = () =>
    JSON.stringify(
      [
        'titles',
        'episodes',
        'files',
        'episode_file_segments',
        'combined_episode_sets',
        'progress',
      ].map((name) => f.store.all(`SELECT * FROM ${name} ORDER BY rowid`)),
    )
  const before = protectedRows()
  const reference = {
    all: referenceFrames(source.path, track, false, TICK),
    forced: referenceFrames(source.path, track, true, TICK),
  }
  // The tie advance changes only frames whose PTS equals a display set's PTS.
  const plain = referenceFrames(source.path, track, false)
  const ties = new Set(INTEGER_TRACK.filter((s) => !s.early).map((s) => s.frame))
  for (const [k, sample] of plain)
    for (const [x, y] of SAMPLES) {
      const a = sample(x, y),
        b = reference.all.get(k)!(x, y)
      if (captioned(a) !== captioned(b))
        assert.ok(ties.has(k), `frame ${k} differs only as an exact tie`)
    }
  for (const k of ties) assert.ok(k > 0)
  // Authored crop: object 2's 40x20 rectangle at object (20,5), drawn at (200,80).
  const crop = INTEGER_CROP
  // The reference agrees on the crop's timing (it draws the whole object).
  for (const [k, sample] of reference.all)
    assert.equal(captioned(sample(210, 84)), k >= 100 && k < 126, `crop timing at ${k}`)

  const sessions: Record<string, PlaybackSession> = {}
  for (const [part, segmentId] of Object.entries(segments)) {
    const episodeId = INTEGER.ranges[part]
    const offer = await openRange(f, receipt.fileId, episodeId, segmentId)
    // Both reviewed PGS streams are offered for burn-in; nothing is chosen by preference.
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
      assert.equal(all.timeline, 'episode-relative')
      assert.equal(all.selectedAudio, source.audio[audio])
      assert.match(all.progressGrant!, /^[a-f0-9]{48}$/)
      assert.deepEqual(all.allowedModes, ['auto'])
      const shown = await checkSession(f, source, all, part, audio, reference.all, crop)
      assert.ok(shown.size > 10, `${part} draws captions`)
      sessions[`${part}:all:${audio}`] = all
    }
    const forced = await openRange(f, receipt.fileId, episodeId, segmentId, {
      burnInSubtitleTrack: track,
      burnInSubtitleMode: 'forced-only',
    })
    assert.equal(forced.burnInSubtitleMode, 'forced-only')
    await checkSession(f, source, forced, part, 0, reference.forced, null)
    sessions[`${part}:forced`] = forced
  }
  // Held cue across A's start, reuse, palette-only, crop, mixed marks and both
  // A edges were all decoded above; spot-check the authored frames themselves.
  const at = (k: number, x: number, y: number) => reference.all.get(k)!(x, y)
  assert.ok(captioned(at(21, 50, 90)) && !captioned(at(30, 50, 90)), 'held into A, erased at 30')
  assert.ok(captioned(at(179, 140, 110)) && !captioned(at(180, 140, 110)), 'ends at A’s end')
  assert.ok(captioned(at(180, 50, 90)) && !captioned(at(179, 50, 90)), 'starts at A’s end')
  assert.ok(captioned(at(209, 50, 90)) && !captioned(at(210, 50, 90)), 'ends at B’s start')
  assert.ok(!captioned(at(330, 50, 90)) && captioned(at(331, 50, 90)), 'starts at B’s end')
  assert.ok(captioned(at(305, 220, 110)) && captioned(at(306, 220, 110)), 'held across B chunks')
  assert.ok(
    chroma(at(59, 70, 100)) && at(59, 70, 100)[2] > 200 && at(60, 70, 100)[2] < 80,
    'palette',
  )

  assert.equal(await sha256(source.path), hash, 'source unchanged')
  assert.equal(protectedRows(), before, 'catalogue, ranges and personal state unchanged')
  const stats = playbackStats(f.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})

/** The tie advance must change only frames whose PTS equals an exact display set. */
function assertTiesOnly(
  source: Source,
  stream: number,
  sets: FrameSet[],
  advanced: Map<number, Sampler>,
) {
  const plain = referenceFrames(source.path, stream, false)
  const ties = new Set(sets.filter((s) => !s.early).map((s) => s.frame))
  let differing = 0
  for (const [k, sample] of plain)
    for (const [x, y] of SAMPLES)
      if (captioned(sample(x, y)) !== captioned(advanced.get(k)!(x, y))) {
        assert.ok(ties.has(k), `frame ${k} differs only as an exact tie`)
        differing++
      }
  assert.ok(differing > 0, 'the fixture really contains exact ties')
}

test('a rational clock with adjacent ranges and a caption-first container zero keeps exact frames', async (t) => {
  const { f, source, hash, receipt, segments } = await setup(t, RATIONAL, [RATIONAL_TRACK])
  const [track] = source.pgs
  // The caption stream starts first, so it is the source clock's zero.
  assert.equal(source.zero, RATIONAL.captions)
  const timeline = parseTimeline(segmentById(f.store, segments.A)!.set.timeline)
  assert.deepEqual([timeline.video.fpsNum, timeline.video.fpsDen], [24000, 1001])
  assert.equal(timeline.formatStartUs, 2750000)
  const reference = {
    all: referenceFrames(source.path, track, false, TICK),
    forced: referenceFrames(source.path, track, true, TICK),
  }
  assertTiesOnly(source, track, RATIONAL_TRACK, reference.all)
  const at = (k: number) => reference.all.get(k)!(220, 102)
  // The forced cue is held across the adjacent cut: each range draws only its own frames.
  assert.ok(captioned(at(259)) && captioned(at(260)) && !captioned(at(300)))
  const drawn: Record<string, Set<number>> = {}
  for (const [part, segmentId] of Object.entries(segments)) {
    const episodeId = RATIONAL.ranges[part]
    for (const audio of [0, 1] as const) {
      const all = await openRange(f, receipt.fileId, episodeId, segmentId, {
        audioTrack: source.audio[audio],
        burnInSubtitleTrack: track,
      })
      drawn[`${part}:${audio}`] = await checkSession(
        f,
        source,
        all,
        part,
        audio,
        reference.all,
        null,
      )
    }
    const forced = await openRange(f, receipt.fileId, episodeId, segmentId, {
      burnInSubtitleTrack: track,
      burnInSubtitleMode: 'forced-only',
    })
    drawn[`${part}:forced`] = await checkSession(f, source, forced, part, 0, reference.forced, null)
  }
  const range = (set: Set<number>) => [Math.min(...set), Math.max(...set)]
  assert.deepEqual(range(drawn['A:forced']), [180, 259], 'A draws the held cue to its last frame')
  assert.deepEqual(range(drawn['B:forced']), [260, 299], 'B draws it from its first frame')
  assert.ok(drawn['B:0'].has(330) && !drawn['B:0'].has(329), 'exact cue on its own frame')
  assert.equal(await sha256(source.path), hash)
})

test('Off, All, Forced, other tracks and other ranges never share frames; caption-free chunks reuse Off', async (t) => {
  const { f, source, receipt, segments } = await setup(t, INTEGER, [INTEGER_TRACK, INTEGER_TRACK_2])
  const [track, track2] = source.pgs
  const open = (part: string, extra: Record<string, unknown>) =>
    openRange(f, receipt.fileId, INTEGER.ranges[part], segments[part], extra)
  // At most four sessions per device: a second device holds the others.
  const second = await secondDevice(f)
  const sessions = {
    off: await open('A', {}),
    all: await open('A', { burnInSubtitleTrack: track }),
    forced: await open('A', { burnInSubtitleTrack: track, burnInSubtitleMode: 'forced-only' }),
    other: await open('A', { burnInSubtitleTrack: track2 }),
    rangeB: await openRange(second, receipt.fileId, 'show-e2', segments.B, {
      burnInSubtitleTrack: track,
    }),
    // A second viewer of exactly the same output.
    again: await openRange(second, receipt.fileId, 'show-e1', segments.A, {
      burnInSubtitleTrack: track,
    }),
  }
  const viewer = new Map<PlaybackSession, Fixture>([
    [sessions.rangeB, second],
    [sessions.again, second],
  ])
  const get = async (s: PlaybackSession, i: number, level = '180') => {
    const result = await (viewer.get(s) ?? f).request(
      'GET',
      `playback/${s.id}/segment/${level}/${i}.ts`,
    )
    assert.equal(result.status, 200, String(result.data))
    return result.data as Buffer
  }
  const before = playbackStats(f.store)
  // Chunk 1 of A (frames 117–179): the crop, mixed marks and both edge cues.
  const [all1, again1, forced1, other1, off1] = await Promise.all([
    get(sessions.all, 1),
    get(sessions.again, 1),
    get(sessions.forced, 1),
    get(sessions.other, 1),
    get(sessions.off, 1),
  ])
  const rendered = playbackStats(f.store)
  // Track 2 draws nothing in frames 117–179: exactly the Off rendition (one key).
  assert.equal(rendered.renders - before.renders, 3, 'All (shared), Forced and Off')
  assert.ok(all1.equals(again1))
  assert.ok(other1.equals(off1), 'a caption-free chunk is the identical Off output')
  assert.ok(!all1.equals(off1) && !forced1.equals(off1) && !all1.equals(forced1))
  // Chunk 0 (frames 21–116) has no forced object: Forced is Off; All differs.
  const [forced0, off0, all0, other0] = [
    await get(sessions.forced, 0),
    await get(sessions.off, 0),
    await get(sessions.all, 0),
    await get(sessions.other, 0),
  ]
  assert.ok(forced0.equals(off0))
  assert.ok(!all0.equals(off0) && !other0.equals(off0) && !other0.equals(all0))
  const b0 = await get(sessions.rangeB, 0)
  assert.ok(!b0.equals(all0))
  const settled = playbackStats(f.store)
  // Off after All (and the reverse) are hits on separate keys, never cross-served.
  assert.ok((await get(sessions.off, 1)).equals(off1))
  assert.ok((await get(sessions.all, 1)).equals(all1))
  assert.equal(playbackStats(f.store).renders, settled.renders)
  // Decoded proof that the Off key never received captioned frames.
  const path = join(f.root, 'off-after.ts')
  await writeFile(path, off1)
  for (const frame of chunkFrames(path, 320, 180))
    for (const [x, y] of SAMPLES) assert.ok(!captioned(frame.at(x, y)), `Off frame ${frame.index}`)
  assert.equal(playbackStats(f.store).active, 0)
})

test('Forced only refuses a range with no forced caption of its own before anything is published', async (t) => {
  const { f, receipt, segments, source } = await setup(t, INTEGER, [INTEGER_TRACK, INTEGER_TRACK_2])
  const track2 = source.pgs[1]
  const rows = () => f.count('episode_segment_grants')
  const grants = rows()
  // Track 2 marks forced cues in A and in the gap before B, never inside B.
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
  assert.doesNotMatch(RANGE_PGS_FORCED_EMPTY, /stream|index|path|range/i)
  assert.equal(rows(), grants, 'no progress grant was issued')
  assert.equal(playbackStats(f.store).active, 0)
  // All on B, and Forced on A (its own forced cue), still open.
  const all = await openRange(f, receipt.fileId, 'show-e2', segments.B, {
    burnInSubtitleTrack: track2,
  })
  assert.equal(all.burnInSubtitleMode, 'all')
  const forcedA = await openRange(f, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track2,
    burnInSubtitleMode: 'forced-only',
  })
  const chunk = await f.request('GET', `playback/${forcedA.id}/segment/180/0.ts`)
  assert.equal(chunk.status, 200)
})

test('range captions keep strict access, ownership, raw denial and unchanged state on the real handler', async (t) => {
  const { f, source, hash, receipt, segments } = await setup(t, INTEGER, [INTEGER_TRACK])
  const [track] = source.pgs
  const rows = () =>
    JSON.stringify(
      ['titles', 'episodes', 'files', 'episode_file_segments', 'combined_episode_sets'].map(
        (name) => f.store.all(`SELECT * FROM ${name} ORDER BY rowid`),
      ),
    )
  const before = rows()
  const base = {
    episodeId: 'show-e1',
    fileId: receipt.fileId,
    segmentId: segments.A,
    burnInSubtitleTrack: track,
  }
  // A profile switch while the first extraction waits fails the start: nothing published.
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
  assert.equal(playbackStats(f.store).active, 0)
  // Strict request validation on the version route.
  for (const [extra, status, reason] of [
    [{ mode: 'direct' }, 409, /need Auto/],
    [{ mode: 'remux' }, 409, /need Auto/],
    [{ burnInSubtitleTrack: 99 }, 400, /Choose a caption track/],
    [{ burnInSubtitleTrack: source.audio[0] }, 400, /Choose a caption track/],
    [{ burnInSubtitleMode: 'forced' }, 400, /./],
    [
      { burnInSubtitleTrack: null, burnInSubtitleMode: 'all' },
      400,
      /Choose a burned-in caption track/,
    ],
  ] as const) {
    const refused = await f.request('POST', 'media-versions/show/playback', {
      mode: 'auto',
      ...base,
      ...extra,
    })
    assert.equal(refused.status, status, JSON.stringify([extra, refused.data]))
    assert.match((refused.data as { error: string }).error, reason)
  }
  // Raw, copied and text routes never expose the combined file or the bitmap.
  const s = await openRange(f, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track,
  })
  for (const resource of ['original', 'remux.mp4', `subtitle/${track}.vtt`])
    assert.equal((await f.request('GET', `playback/${s.id}/${resource}`)).status, 404, resource)
  // Another profile on the same device cannot use the session.
  await selectProfile(f.store, f.device, f.guestId)
  assert.notEqual((await f.request('GET', `playback/${s.id}/segment/144/0.ts`)).status, 200)
  await selectProfile(f.store, f.device, f.ownerId)
  // A paused viewer keeps ownership by heartbeat and resumes with the same bytes.
  const first = await f.request('GET', `playback/${s.id}/segment/144/1.ts`)
  assert.equal(first.status, 200)
  assert.equal((await f.request('POST', `playback/${s.id}/heartbeat`, {})).status, 200)
  const resumed = await f.request('GET', `playback/${s.id}/segment/144/1.ts`)
  assert.ok((resumed.data as Buffer).equals(first.data as Buffer))
  // Two viewers wait on one render; the creator stopping never cancels the other.
  const second = await secondDevice(f)
  const creator = await openRange(f, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track,
  })
  const other = await openRange(second, receipt.fileId, 'show-e1', segments.A, {
    burnInSubtitleTrack: track,
  })
  const renders = playbackStats(f.store).renders
  const creatorChunk = f.request('GET', `playback/${creator.id}/segment/180/1.ts`)
  const otherChunk = second.request('GET', `playback/${other.id}/segment/180/1.ts`)
  await f.json('POST', `playback/${creator.id}/stop`, {})
  const [, delivered] = await Promise.all([creatorChunk, otherChunk])
  assert.equal(delivered.status, 200)
  assert.equal(playbackStats(f.store).renders - renders, 1)
  const path = join(f.root, 'other-viewer.ts')
  await writeFile(path, delivered.data as Buffer)
  const frames = chunkFrames(path, 320, 180)
  assert.equal(frames[0].index, 117)
  assert.ok(captioned(frames[0].at(210, 84)), 'the held crop is drawn on the chunk’s first frame')
  // A stopped session serves nothing more.
  assert.equal((await f.request('GET', `playback/${creator.id}/segment/180/0.ts`)).status, 404)
  // Explicit progress is the only personal write, against the session's own grant.
  const saved = await f.request('POST', 'media-versions/show/progress', {
    itemId: 'show-e1',
    fileId: receipt.fileId,
    segmentId: segments.A,
    grant: s.progressGrant,
    position: 4,
    duration: s.duration,
    completed: false,
    sessionKey: 'range-pgs-session-key-0001',
  })
  assert.equal(saved.status, 200, JSON.stringify(saved.data))
  assert.equal(rows(), before, 'catalogue and immutable ranges unchanged')
  assert.equal(await sha256(source.path), hash)
  const stats = playbackStats(f.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})

/** A synthetic reviewed timeline: 12 fps, Matroska ticks, first frame at 0.25 s. */
const grid = (fpsNum = 12, fpsDen = 1): Timeline => ({
  version: 1,
  formatStartUs: 2250000,
  duration: 60,
  video: {
    index: 0,
    codec: 'h264',
    width: 64,
    height: 64,
    tbNum: 1,
    tbDen: 1000,
    fpsNum,
    fpsDen,
    originPts: 2500,
    frames: 600,
  },
  audio: [],
  subtitles: [{ index: 3, codec: 'hdmv_pgs_subtitle', text: false }],
})
const square = (at: number, color: number, x = 2): PgsDisplaySet => ({
  at,
  state: 'epoch',
  palette: [
    [1, 63, 240, 102, 255],
    [2, 173, 42, 42, 255],
  ],
  define: [{ id: 1, width: 4, height: 4, color }],
  show: [{ id: 1, x, y: 2 }],
})
const plane = { width: 64, height: 64 }
// Source clock of frame k: 0.25 + k/12.
const clock12 = (k: number) => 0.25 + k / 12

test('captions map once from source time to whole source frames, with ties, held and superseded sets', () => {
  const t = grid()
  const track = indexPgs(
    encodeSup(
      [
        square(clock12(5) - 0.01, 1), // held into a chunk starting at 10
        { at: clock12(12), state: 'normal', show: [] }, // exact tie: erased ON frame 12
        square(clock12(14) + 0.0004, 2), // 0.4 ms late: still frame 14 (within one tick)
        square(clock12(14) + 0.02, 1, 10), // superseded before frame 15: never shown
        square(clock12(14) + 0.03, 2, 20), // the state frame 15 shows
        { at: clock12(18) + 0.002, state: 'normal', show: [] }, // 2 ms late: frame 19
      ],
      plane,
    ),
  )
  const r = rangeChunkCaptions(track, t, 10, 30, 'all')!
  assert.deepEqual(
    r.overlays.map((o) => [o.from, o.to, o.x]),
    [
      [0, 2, 2], // frames 10–11
      [4, 5, 2], // frame 14
      [5, 9, 20], // frames 15–18
    ],
  )
  // The whole track is never copied, and an empty interval is no caption.
  assert.equal(rangeChunkCaptions(track, t, 12, 14, 'all'), null)
  assert.equal(rangeChunkHasCaptions(track, t, 19, 40, 'all'), false)
  assert.equal(rangeChunkHasCaptions(track, t, 11, 12, 'all'), true)
  // A rational grid uses its own frame duration, never a rounded rate.
  const ntsc = grid(24000, 1001),
    at = (k: number) => 0.25 + (k * 1001) / 24000
  const held = indexPgs(
    encodeSup([square(at(100) - 0.001, 1), { at: at(101), state: 'normal', show: [] }], plane),
  )
  assert.deepEqual(
    rangeChunkCaptions(held, ntsc, 99, 103, 'all')!.overlays.map((o) => [o.from, o.to]),
    [[1, 2]],
  )
  // Forced marks count only when drawn on a frame of the range.
  const forced = indexPgs(
    encodeSup(
      [
        { ...square(clock12(2), 1), show: [{ id: 1, x: 2, y: 2, forced: true }] },
        { at: clock12(10), state: 'normal', show: [] },
        { ...square(clock12(40) + 0.02, 1), show: [{ id: 1, x: 2, y: 2, forced: true }] },
        { at: clock12(40) + 0.05, state: 'normal', show: [] }, // superseded: never shown
      ],
      plane,
    ),
  )
  assert.equal(rangeHasForced(forced, t, 0, 10), true)
  assert.equal(rangeHasForced(forced, t, 10, 60), false, 'a never-drawn forced set proves nothing')
  assert.equal(rangeHasForced(forced, t, 9, 10), true, 'held to the last frame')
  assert.equal(rangeHasForced(forced, t, 10, 11), false, 'ended exactly at the range start')
  // Only reviewed PGS streams are offered.
  assert.equal(reviewedPgsStream(t, { index: 3, codec_name: 'hdmv_pgs_subtitle' }), true)
  assert.equal(reviewedPgsStream(t, { index: 4, codec_name: 'hdmv_pgs_subtitle' }), false)
  assert.equal(reviewedPgsStream(t, { index: 3, codec_name: 'dvd_subtitle' }), false)
})

test('one-tick caption ties use the same frame at chunk and range boundaries', () => {
  const t = grid(25)
  t.formatStartUs = 0
  t.video.originPts = 80
  // Integer millisecond timestamps make several sums one ulp lower than the cue.
  // Compare each last-frame result with a larger render and the exact authored grid.
  for (const k of [12, 100, 201, 219, 259]) {
    const at = (80 + 40 * k + 1) / 1000
    const track = indexPgs(
      encodeSup(
        [
          { ...square(at, 1), show: [{ id: 1, x: 2, y: 2, forced: true }] },
          { at: at + 0.1, state: 'normal', show: [] },
        ],
        plane,
      ),
    )
    assert.equal(rangeChunkHasCaptions(track, t, k - 5, k, 'all'), false)
    assert.deepEqual(
      rangeChunkCaptions(track, t, k - 5, k + 1, 'all')?.overlays.map((o) => [o.from, o.to]),
      [[5, 6]],
      `frame ${k}: inclusive tie is still drawn on the chunk's last frame`,
    )
    assert.equal(rangeChunkCaptions(track, t, k - 5, k + 5, 'all')!.overlays[0].from, 5)
    assert.equal(rangeHasForced(track, t, k, k + 1), true)
    assert.equal(rangeHasForced(track, t, k - 1, k), false)
    assert.equal(rangeChunkHasCaptions(track, t, k + 1, k + 2, 'all'), true, 'held into next chunk')
    const erased = indexPgs(
      encodeSup(
        [
          { ...square(at - 0.2, 1), show: [{ id: 1, x: 2, y: 2, forced: true }] },
          { at, state: 'normal', show: [] },
        ],
        plane,
      ),
    )
    assert.equal(rangeChunkHasCaptions(erased, t, k, k + 1, 'all'), false)
    assert.equal(rangeHasForced(erased, t, k, k + 1), false)
  }
})

test('range chunks keep every screen, packed-pixel and full decoded-object budget, even for a tiny crop', () => {
  const t = grid()
  // 60 changes on 60 distinct frames of one chunk exceed the per-chunk screen bound.
  const dense = indexPgs(
    encodeSup(
      Array.from({ length: 60 }, (_, i) => square(clock12(i) - 0.01, 1 + (i % 2), 2 + (i % 2) * 8)),
      plane,
    ),
  )
  assert.throws(() => rangeChunkCaptions(dense, t, 0, 96, 'all'), /change too often/)
  // The same track split over chunks stays within bounds.
  assert.ok(rangeChunkCaptions(dense, t, 0, 30, 'all'))
  // A 2x2 crop of a 2048x2100 object still charges the whole decoded object.
  const big = { width: 4096, height: 2160 }
  const huge = indexPgs(
    encodeSup(
      [
        {
          at: clock12(1),
          state: 'epoch',
          palette: [[1, 63, 240, 102, 255]],
          define: [{ id: 1, width: 2048, height: 2100, color: 1 }],
          show: [{ id: 1, x: 10, y: 10, crop: { x: 0, y: 0, width: 2, height: 2 } }],
        },
      ],
      big,
    ),
  )
  const wide = { ...t, video: { ...t.video, width: 4096, height: 2160 } }
  assert.throws(() => rangeChunkCaptions(huge, wide, 0, 96, 'all'), /decoded image memory budget/)
  // Metadata-only key selection never decodes.
  assert.equal(rangeChunkHasCaptions(huge, wide, 0, 96, 'all'), true)
})

test('malformed tracks and over-dense range chunks fail visibly on the real handler and are not cached', async (t) => {
  const missing: FrameSet[] = [
    { ...INTEGER_TRACK[0], show: [{ id: 9, x: 20, y: 80 }] },
    { frame: 40, state: 'normal', show: [] },
  ]
  const dense: FrameSet[] = Array.from({ length: 60 }, (_, i) => ({
    frame: 30 + i,
    early: 0.01,
    state: 'epoch' as const,
    palette: [
      [1, ...PGS_COLORS[i % 2 ? 'red' : 'green'], 255] as [number, number, number, number, number],
    ],
    define: [{ id: 1, width: 40, height: 20, color: 1 }],
    show: [{ id: 1, x: 20 + (i % 2) * 60, y: 80 }],
  }))
  const { f, source, receipt, segments } = await setup(t, INTEGER, [missing, dense])
  const [bad, busy] = source.pgs
  const refused = await f.request('POST', 'media-versions/show/playback', {
    episodeId: 'show-e1',
    fileId: receipt.fileId,
    segmentId: segments.A,
    mode: 'auto',
    burnInSubtitleTrack: bad,
  })
  assert.equal(refused.status, 409)
  assert.match(
    (refused.data as { error: string }).error,
    /can't be shown: a caption refers to a missing image/,
  )
  const s = await openRange(f, receipt.fileId, 'show-e1', segments.A, { burnInSubtitleTrack: busy })
  const before = playbackStats(f.store)
  for (let attempt = 0; attempt < 2; attempt++) {
    const chunk = await f.request('GET', `playback/${s.id}/segment/144/0.ts`)
    assert.equal(chunk.status, 503)
    assert.match((chunk.data as { error: string }).error, /change too often/)
  }
  const after = playbackStats(f.store)
  assert.equal(after.files, before.files, 'nothing partial is cached')
  // The chunk after the dense stretch still renders.
  assert.equal((await f.request('GET', `playback/${s.id}/segment/144/1.ts`)).status, 200)
})
