/**
 * DVB captions through the production handler with real SQLite and
 * generated media (docs/dvb-bitmap-captions.md): every chunk of whole-file
 * Auto sessions decoded frame by frame against the authored cues, on
 * Matroska sources with 0, 1.5 and 600 s origins and an MPEG-TS source whose
 * captions sit one 90 kHz tick off the picture grid. Not browser/device proof.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlaybackLevel, PlaybackSession } from '../src/lib/types.ts'
import { playbackStats, startPlayback } from '../src/server/playback.ts'
import { selectProfile } from '../src/server/domain.ts'
import { DVB_FORCED_UNAVAILABLE, dvbCapability } from '../src/server/dvb-captions.ts'
import { dvdHarness } from './helpers/dvd-harness.ts'
import { decodeFrames, streamPackets } from './helpers/dvd-frames.ts'
import { tone } from './helpers/pgs-fixture.ts'
import {
  cueAt,
  cueColor,
  dvbWholeSource,
  yuv,
  type Cue,
  type WholeSource,
} from './helpers/dvb-media.ts'
import { eds, muxDvb, pcs, rcs, transport } from './helpers/dvb-writer.ts'

const F = 3600 // ticks per 25 fps frame
const sha = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

/**
 * Track A on the first video frame's clock. `tick` is the smallest offset the
 * container keeps (1 for MPEG-TS, 90 = 1 ms for Matroska).
 */
function trackA(tick: number): Cue[] {
  const ms = (ticks: number) => Math.round(ticks / 90) * 90
  return [
    // Mid-frame start: first drawn on frame 11.
    {
      ticks: ms(10 * F + 0.37 * F),
      boxes: [
        {
          region: 1,
          x: 100,
          y: 480,
          width: 200,
          height: 40,
          color: ['red', 'green', 'blue', 'yellow'],
        },
      ],
    },
    // Erase exactly on frame 30's time: frame 30 is clear.
    { ticks: 30 * F, boxes: [] },
    // One container tick AFTER frame 50: first drawn on 51. Two regions, two palettes.
    {
      ticks: 50 * F + tick,
      boxes: [
        { region: 1, x: 100, y: 420, width: 200, height: 40, color: 'blue' },
        { region: 2, x: 400, y: 100, width: 100, height: 30, color: 'yellow', depth: 2 },
      ],
    },
    // One tick BEFORE frame 70: drawn on 70.
    {
      ticks: 70 * F - tick,
      boxes: [{ region: 2, x: 400, y: 100, width: 100, height: 30, color: 'yellow', depth: 2 }],
    },
    { ticks: ms(120 * F + F / 2), boxes: [] },
    // Chunk 1 (frames 200–399) draws nothing. Held through the last frame.
    {
      ticks: ms(590 * F + F / 4),
      boxes: [{ region: 1, x: 100, y: 480, width: 200, height: 40, color: 'green' }],
    },
  ]
}
const TRACK_B: Cue[] = [
  {
    ticks: 100 * F + 1800,
    boxes: [{ region: 3, x: 300, y: 300, width: 120, height: 40, color: 'magenta', depth: 8 }],
  },
  { ticks: 150 * F, boxes: [] },
]
const POINTS: [number, number][] = [
  [150, 490],
  [250, 490],
  [150, 510],
  [250, 510],
  [150, 440],
  [450, 115],
  [360, 320],
  [600, 300],
]
const GREY = [128, 128, 128]

/**
 * Every frame of a chunk at every point: the source picture (strip) and the
 * authored colour; returns how many frames drew a caption.
 */
function checkChunk(
  chunk: Buffer,
  level: PlaybackLevel,
  src: WholeSource,
  cues: Cue[],
  first: number,
  count: number,
  what: string,
) {
  const frames = decodeFrames(chunk, level.width, level.videoHeight, 576)
  assert.equal(frames.length, count, `${what}: ${count} pictures`)
  let drawn = 0
  frames.forEach((frame, j) => {
    const k = first + j
    // Pictures after the video's end hold its last picture (audio tail).
    assert.equal(frame.index, Math.min(k, src.frames.length - 1), `${what}: picture ${k}`)
    const pts = src.videoTicks + k * F
    const cue = cueAt(cues, src.videoTicks, pts)
    let any = false
    for (const [x, y] of POINTS) {
      const color = cueColor(cue, x, y)
      const got = frame.at((x * level.width) / 720, (y * level.videoHeight) / 576)
      const where = `${what} frame ${k} at ${x},${y}: got ${got}, want ${color ?? 'none'}`
      if (color) {
        any = true
        const want = yuv(color)
        assert.ok(
          got.every((v, i) => Math.abs(v - want[i]) <= (i ? 24 : 20)),
          where,
        )
      } else
        assert.ok(
          got.every((v, i) => Math.abs(v - GREY[i]) <= (i ? 10 : 18)),
          where,
        )
    }
    if (any) drawn++
  })
  return drawn
}

test('whole-file DVB captions draw frame-exactly on every chunk for 0/1.5/600 s origins and a sub-millisecond TS phase', async (t) => {
  const h = await dvdHarness(t)
  const sources: [string, { origin: number; transport?: boolean }][] = [
    ['mkv-0', { origin: 0 }],
    ['mkv-1.5', { origin: 1.5 }],
    ['mkv-600', { origin: 600 }],
    ['ts-600', { origin: 600, transport: true }],
  ]
  const scratch = join(h.root, 'packets.ts')
  for (const [name, o] of sources) {
    const cues = trackA(o.transport ? 1 : 90)
    const src = await dvbWholeSource(
      join(h.media, 'film', `${name}.${o.transport ? 'ts' : 'mkv'}`),
      {
        ...o,
        sar: '64/45',
        tracks: [{ cues }, { cues: TRACK_B }],
      },
    )
    assert.equal(src.frames.length, 600)
    if (o.transport)
      assert.ok(src.origin < src.videoTicks, 'AAC priming puts the TS origin before the picture')
    const hash = await sha(src.path)
    h.file(name, src.path)
    const offer = await h.open(name, { mode: 'auto' })
    assert.equal(offer.burnInSubtitleTrack, null, 'a language preference never selects a bitmap')
    assert.deepEqual([offer.width, offer.height], [1024, 576], 'anamorphic 16:9 PAL display')
    assert.deepEqual(
      offer.subtitles.map((s) => [s.index, s.codec, s.supported, s.url, s.burnIn]),
      src.dvb.map((index) => [
        index,
        'dvb_subtitle',
        false,
        null,
        { available: true, reason: null },
      ]),
    )
    const all = await h.open(name, { mode: 'auto', burnInSubtitleTrack: src.dvb[0] })
    assert.equal(all.burnInSubtitleTrack, src.dvb[0])
    assert.equal(all.burnInSubtitleMode, 'all')
    const binding = (x: PlaybackSession) =>
      (x.capabilities as { binding?: string } | undefined)?.binding
    assert.notEqual(binding(all), binding(offer), 'a distinct output binding')
    const level = all.levels.find((l) => l.id === '240')!
    assert.deepEqual([level.width, level.videoHeight], [426, 240])
    // Out of order; chunk 1 draws nothing and is exactly the Off rendition.
    const off = new Map<number, Buffer>()
    for (const i of [2, 1, 0]) off.set(i, (await h.segment(offer, 240, i)).body)
    for (const i of [2, 1, 0]) {
      const renders = playbackStats(h.store).renders
      const chunk = (await h.segment(all, 240, i)).body
      const drawn = checkChunk(chunk, level, src, cues, i * 200, 200, `${name} chunk ${i}`)
      if (i === 1) {
        assert.equal(drawn, 0)
        assert.ok(chunk.equals(off.get(1)!), 'a caption-free chunk is the Off rendition')
        assert.equal(playbackStats(h.store).renders, renders, 'and reuses its cache entry')
        continue
      }
      assert.ok(drawn > 0)
      assert.ok(!chunk.equals(off.get(i)!))
      assert.deepEqual(
        streamPackets(chunk, 'v:0', scratch).times,
        streamPackets(off.get(i)!, 'v:0', scratch).times,
        'video timestamps',
      )
      assert.ok(
        streamPackets(chunk, 'a:0', scratch).payload.equals(
          streamPackets(off.get(i)!, 'a:0', scratch).payload,
        ),
        'audio',
      )
    }
    if (name === 'mkv-1.5') {
      // Full display size, the other track, and the other audio with a cap.
      const full = all.levels.at(-1)!
      assert.deepEqual([full.width, full.videoHeight], [1024, 576])
      checkChunk((await h.segment(all, 576, 0)).body, full, src, cues, 0, 200, `${name} 576p`)
      const b = await h.open(name, { mode: 'auto', burnInSubtitleTrack: src.dvb[1] })
      const bChunk = (await h.segment(b, 240, 0)).body
      checkChunk(bChunk, level, src, TRACK_B, 0, 200, `${name} track B`)
      assert.ok(!bChunk.equals((await h.segment(all, 240, 0)).body))
      const por = await h.open(name, {
        mode: 'auto',
        burnInSubtitleTrack: src.dvb[0],
        audioTrack: src.audio[1],
        cap: 144,
      })
      assert.deepEqual(
        por.levels.map((l) => l.id),
        ['144'],
      )
      const small = (await h.segment(por, 144, 0)).body
      assert.ok(Math.abs((await tone(small)) - 1320) < 60)
      checkChunk(small, por.levels[0], src, cues, 0, 200, `${name} por 144p`)
      assert.ok(Math.abs((await tone((await h.segment(all, 240, 0)).body)) - 440) < 60)
    }
    assert.equal(await sha(src.path), hash, 'source unchanged')
  }
  const stats = playbackStats(h.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})

test('a DVB caption beginning in an audio tail is drawn on the held final picture', async (t) => {
  const h = await dvdHarness(t)
  const cues: Cue[] = [
    {
      ticks: 590 * F + 900,
      boxes: [{ region: 1, x: 100, y: 480, width: 200, height: 40, color: 'green' }],
    },
    // In the tail, after the last picture (frame 599 ends at 600 F).
    {
      ticks: 605 * F + 1800,
      boxes: [{ region: 1, x: 100, y: 420, width: 200, height: 40, color: 'blue' }],
    },
  ]
  const src = await dvbWholeSource(join(h.media, 'film', 'tail.mkv'), {
    origin: 2,
    audioSeconds: 24.6,
    sar: '64/45',
    tracks: [{ cues }],
  })
  h.file('tail', src.path)
  const s = await h.open('tail', { mode: 'auto', burnInSubtitleTrack: src.dvb[0] })
  assert.ok(s.duration > 24.5, `duration ${s.duration} covers the audio tail`)
  const level = s.levels.find((l) => l.id === '240')!
  const last = Math.ceil(s.duration / 8) - 1
  const chunk = (await h.segment(s, 240, last)).body
  const count = decodeFrames(chunk, level.width, level.videoHeight, 576).length
  const drawn = checkChunk(chunk, level, src, cues, last * 200, count, 'tail chunk')
  assert.ok(count > 10 && drawn === count, `${count} pictures, all captioned`)
})

test('DVB capability, Forced and refusals are truthful and precede any extraction, session or output', async (t) => {
  const h = await dvdHarness(t)
  const box = { region: 1, x: 100, y: 480, width: 200, height: 40, color: 'red' as const }
  const sd = await dvbWholeSource(join(h.media, 'film', 'sd.mkv'), {
    origin: 0,
    seconds: 4,
    tracks: [{ cues: [{ ticks: F, boxes: [box] }] }],
  })
  h.file('sd', sd.path)
  const track = sd.dvb[0]
  // Forced captions only: DVB has no per-caption forced mark (a hearing-impaired
  // service type or disposition is not one). Refused before extraction.
  for (const route of ['versions', 'legacy'] as const)
    assert.deepEqual(
      await h.status(
        'sd',
        { mode: 'auto', burnInSubtitleTrack: track, burnInSubtitleMode: 'forced-only' },
        route,
      ),
      {
        status: 409,
        message: DVB_FORCED_UNAVAILABLE,
      },
    )
  assert.deepEqual(await h.cacheFiles('.sup'), [], 'nothing was extracted')
  for (const [body, status, reason] of [
    [{ mode: 'direct', burnInSubtitleTrack: track }, 409, /need Auto/],
    [{ mode: 'remux', burnInSubtitleTrack: track }, 409, /need Auto/],
    [{ mode: 'auto', burnInSubtitleTrack: 1 }, 400, /Choose a caption track/],
  ] as const) {
    const result = await h.status('sd', body)
    assert.equal(result.status, status, JSON.stringify([body, result]))
    assert.match(result.message, reason)
  }
  const s = await h.open('sd', { mode: 'auto', burnInSubtitleTrack: track })
  for (const resource of [`subtitle/${track}.vtt`, 'original', 'remux.mp4'])
    assert.equal((await h.resource(s, resource)).status, 404, resource)
  // Unsupported geometry: legacy (no DDS) 720x576 captions on HD video.
  const hd = await dvbWholeSource(join(h.media, 'film', 'hd.mkv'), {
    origin: 0,
    seconds: 3,
    size: { width: 1280, height: 720 },
    tracks: [
      { cues: [{ ticks: F, boxes: [box] }] },
      { cues: [{ ticks: F, boxes: [box], display: { width: 1280, height: 720 } }] },
    ],
  })
  h.file('hd', hd.path, 'film', null, '720p')
  const before = playbackStats(h.store).active
  assert.deepEqual(await h.status('hd', { mode: 'auto', burnInSubtitleTrack: hd.dvb[0] }), {
    status: 409,
    message:
      "These DVB captions can't be shown: the caption display size does not match the video picture.",
  })
  assert.equal(playbackStats(h.store).active, before)
  // With a matching display definition the same picture works.
  const ok = await h.open('hd', { mode: 'auto', burnInSubtitleTrack: hd.dvb[1] })
  assert.equal((await h.resource(ok, 'segment/144/0.ts')).status, 200)
  // HDR, rotation, inexact clocks and pixel shapes are fixed, viewer-facing reasons.
  const video = { sample_aspect_ratio: '64:45' }
  const stream = { codec_name: 'dvb_subtitle', time_base: '1/90000' }
  assert.deepEqual(dvbCapability(stream, video, 60, '599.978667'), {
    available: true,
    reason: null,
  })
  assert.deepEqual(dvbCapability({ ...stream, time_base: '1/1000' }, video, 60, '1.500000'), {
    available: true,
    reason: null,
  })
  for (const [s2, v, duration, start, reason] of [
    [stream, { ...video, color_transfer: 'smpte2084' }, 60, 0, /HDR/],
    [stream, { ...video, color_transfer: 'arib-std-b67' }, 60, 0, /HDR/],
    [stream, { ...video, side_data_list: [{ rotation: 90 }] }, 60, 0, /rotated/],
    [stream, { sample_aspect_ratio: 'x' }, 60, 0, /pixel shape/],
    [{ ...stream, time_base: '1/1000000' }, video, 60, 0, /timing cannot be kept exact/],
    [stream, video, 60, '0.000005', /timing cannot be kept exact/],
    [stream, video, 60, 'N/A', /timing cannot be kept exact/],
    [stream, video, 13 * 3600 + 1, 0, /too long/],
  ] as const) {
    const capability = dvbCapability(s2, v as never, duration, start)
    assert.equal(capability.available, false)
    assert.match(capability.reason!, reason)
  }
  // A malformed track through the real handler is an ordinary 409 with no session.
  const base = await dvbWholeSource(join(h.media, 'film', 'plain.mkv'), {
    origin: 0,
    seconds: 2,
    tracks: [],
  })
  const broken = muxDvb(
    base.path,
    transport([
      {
        ticks: base.videoTicks + F,
        segments: [
          pcs({ version: 0, state: 'mode', regions: [] }),
          rcs({
            id: 1,
            version: 0,
            width: 8,
            height: 2,
            depth: 4,
            depthCode: 0,
            clut: 0,
            objects: [],
          }),
          eds(),
        ],
      },
    ]),
    join(h.media, 'film', 'broken.mkv'),
  )
  h.file('broken', broken)
  for (const route of ['versions', 'legacy'] as const)
    assert.deepEqual(await h.status('broken', { mode: 'auto', burnInSubtitleTrack: 3 }, route), {
      status: 409,
      message: "These DVB captions can't be shown: a caption region uses a reserved depth.",
    })
  const stats = playbackStats(h.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})

test('source replacement and profile switches while DVB extraction waits never publish; shared renders survive a stopped creator', async (t) => {
  const h = await dvdHarness(t, { concurrency: 1 })
  const box = { region: 1, x: 100, y: 480, width: 200, height: 40, color: 'red' as const }
  const cues: Cue[] = [{ ticks: 10 * F, boxes: [box] }]
  const src = await dvbWholeSource(join(h.media, 'film', 'race.mkv'), {
    origin: 1.5,
    seconds: 20,
    tracks: [{ cues }, { cues }],
  })
  h.file('race', src.path)
  const busy = await h.open('race', { mode: 'auto' })
  // Occupy the only processing slot, so the extraction waits behind it.
  let next = 0
  const occupy = () => h.resource(busy, `segment/576/${next++}.ts`)
  let slot = occupy()
  const profile = startPlayback(h.store, h.owner(), h.first.token, {
    fileId: 'race',
    mode: 'auto',
    burnInSubtitleTrack: src.dvb[0],
  })
  await selectProfile(h.store, h.first.token, 'teen')
  await assert.rejects(profile, /active profile changed/)
  await selectProfile(h.store, h.first.token, h.ownerId)
  await slot
  // The shared extraction completed under its own claim.
  assert.equal((await h.cacheFiles('.sup')).length, 1)
  slot = occupy()
  const replaced = startPlayback(h.store, h.owner(), h.first.token, {
    fileId: 'race',
    mode: 'auto',
    burnInSubtitleTrack: src.dvb[1],
  })
  const now = new Date()
  await utimes(src.path, now, new Date(now.getTime() + 5000))
  await assert.rejects(replaced, /source changed|Reopen/)
  await slot.catch(() => null)
  assert.equal((await h.cacheFiles('.sup')).length, 1, 'the replaced source extracted nothing')
  // Two viewers share one render; the creator stopping does not cancel it.
  const second = await h.device()
  const creator = await h.open('race', { mode: 'auto', burnInSubtitleTrack: src.dvb[0] })
  const other = await h.open(
    'race',
    { mode: 'auto', burnInSubtitleTrack: src.dvb[0] },
    'versions',
    second,
  )
  for (const [s, who] of [
    [creator, h.first],
    [other, second],
  ] as const)
    assert.equal((await h.call(`playback/${s.id}/ownership`, 'POST', {}, who)).status, 200)
  const renders = playbackStats(h.store).renders
  const mine = h.resource(creator, 'segment/240/0.ts')
  const theirs = h.resource(other, 'segment/240/0.ts', second)
  assert.equal((await h.call(`playback/${creator.id}/stop`, 'POST', {})).status, 200)
  const [, delivered] = await Promise.all([mine.catch(() => null), theirs])
  assert.equal(delivered.status, 200)
  assert.equal(playbackStats(h.store).renders - renders, 1)
  const level = other.levels.find((l) => l.id === '240')!
  const body = Buffer.from(await delivered.arrayBuffer())
  checkChunk(
    body,
    level,
    { ...src, frames: src.frames } as WholeSource,
    cues,
    0,
    200,
    'shared render',
  )
  assert.equal(
    (await h.resource(creator, 'segment/240/1.ts')).status,
    404,
    'a stopped session serves nothing',
  )
  for (let i = 0; i < 500 && playbackStats(h.store).active; i++)
    await new Promise((r) => setTimeout(r, 10))
  assert.equal(playbackStats(h.store).active, 0)
  assert.equal(
    (await readdir(join(h.root, 'cache'))).filter((n) => n.startsWith('.part-')).length,
    0,
  )
})
