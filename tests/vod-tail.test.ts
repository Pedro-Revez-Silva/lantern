import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dvdHarness } from './helpers/dvd-harness.ts'
import { dvdVideo, image } from './helpers/dvd-fixture.ts'
import { decodeFrames } from './helpers/dvd-frames.ts'
import {
  command,
  crossings,
  frameIds,
  frameTimes,
  partsVideo,
  sha,
} from './helpers/episode-parts.ts'
import { playbackInternals } from '../src/server/playback.ts'
import { VOD_CLOCK_VERSION } from '../src/server/vod-clock.ts'
import { VOD_TS_VERSION } from '../src/server/vod-ts.ts'
import { digest } from '../src/server/store.ts'
import { factIdentity, memberFacts } from '../src/server/episode-parts-playback.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import type { PlaybackSession } from '../src/lib/types.ts'

type Harness = Awaited<ReturnType<typeof dvdHarness>>
async function tracked(h: Harness, file: string, extra: Record<string, unknown> = {}) {
  const offer = await h.open(file, { mode: 'auto', ...extra })
  const owned = await h.call(`playback/${offer.id}/ownership`, 'POST', {})
  assert.equal(owned.status, 200, await owned.clone().text())
  return owned.json() as Promise<PlaybackSession>
}
const native = (h: Harness) =>
  JSON.stringify([
    h.store.all(
      'SELECT id,title_id,episode_id,path,mime,duration,resolution,present,source FROM files ORDER BY rowid',
    ),
    ...['progress', 'viewing_sessions', 'playback_metrics'].map((table) =>
      h.store.all(`SELECT * FROM ${table} ORDER BY rowid`),
    ),
  ])
const identity = (path: string) => {
  const s = statSync(path, { bigint: true })
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.nlink]
}
async function pictureClock(path: string) {
  const info = JSON.parse(
    await command('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_frames',
      '-show_entries',
      'frame=best_effort_timestamp_time:format=start_time',
      '-of',
      'json',
      path,
    ]),
  )
  return Math.round(
    (Number(info.frames[0].best_effort_timestamp_time) - Number(info.format.start_time)) * 90000,
  )
}
async function sourceAudioEnd(path: string) {
  const info = JSON.parse(
    await command('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_packets',
      '-show_entries',
      'packet=pts_time,duration_time:stream=start_time,duration:format=start_time',
      '-of',
      'json',
      path,
    ]),
  )
  const declaredEnd = Number(info.streams?.[0]?.start_time) + Number(info.streams?.[0]?.duration)
  const end = Number.isFinite(declaredEnd)
    ? declaredEnd
    : Math.max(...info.packets.map((p: any) => Number(p.pts_time) + Number(p.duration_time)))
  return end - Number(info.format.start_time)
}
async function chunk(h: Harness, s: PlaybackSession, index: number, expected: number[]) {
  const response = await h.resource(s, `segment/240/${index}.ts`)
  assert.equal(response.status, 200, await response.clone().text())
  const bytes = Buffer.from(await response.arrayBuffer()),
    path = join(h.root, `cut-${s.id}-${index}.ts`)
  await writeFile(path, bytes)
  const times = await frameTimes(path)
  assert.deepEqual(
    times,
    expected,
    'every advertised picture has its exact global PTS, including the last one',
  )
  return { path, bytes, times, ids: await frameIds(path) }
}
function expectedTimes(
  phase: number,
  fps: number,
  duration: number,
  index: number,
  rational = String(fps),
) {
  const [numerator, denominator = 1] = rational.split('/').map(Number)
  const count = Math.round((duration - phase / 90000) * fps)
  return Array.from(
    { length: count },
    (_, n) => phase + Math.round((n * 90000 * denominator) / numerator),
  )
    .filter(
      (at) => at >= index * 8 * 90000 && at < Math.min((index + 1) * 8, duration) * 90000 - 0.01,
    )
    .map((at) => at + 126000)
}

for (const codec of ['libx264', 'libx265'])
  test(`MP4 Auto refuses a truncated ${codec} packet at the advertised final picture`, async (t) => {
    const h = await dvdHarness(t, { concurrency: 1 }),
      complete = join(h.media, 'complete.mp4'),
      damaged = join(h.media, 'damaged.mp4')
    await command('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-itsoffset',
      '0.021',
      '-i',
      'testsrc2=s=160x90:r=24:d=4',
      '-f',
      'lavfi',
      '-i',
      'sine=r=48000:d=12',
      '-c:v',
      codec,
      '-preset',
      'ultrafast',
      '-threads:v',
      '1',
      '-bf',
      '0',
      ...(codec === 'libx265' ? ['-x265-params', 'pools=1:frame-threads=1:log-level=error'] : []),
      '-video_track_timescale',
      '90000',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      complete,
    ])
    const { packets } = JSON.parse(
      await command('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'packet=pos',
        '-of',
        'json',
        complete,
      ]),
    )
    assert.equal(packets.length, 96)
    await writeFile(damaged, (await readFile(complete)).subarray(0, Number(packets[95].pos) + 2))
    assert.equal(
      await command('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-count_frames',
        '-show_entries',
        'stream=nb_read_frames',
        '-of',
        'csv=p=0',
        damaged,
      ]),
      '95\n',
    )
    h.file('complete', complete)
    const good = await h.open('complete', { mode: 'auto' })
    await h.call(`playback/${good.id}/stop`, 'POST', {})
    h.file('damaged', damaged)
    const bad = await h.status('damaged', { mode: 'auto' })
    assert.equal(bad.status, 503)
    assert.match(bad.message, /final video picture could not be verified/)
  })

test('whole-file tail measurements preserve the durable multipart member facts', async (t) => {
  const h = await dvdHarness(t),
    path = join(h.media, 'member.mkv')
  await partsVideo(path, { frames: 24, rate: '12', base: 0, size: '320x240', tail: 0.093 })
  h.file('member', path)
  ensureLibrarySchema(h.store)
  const file = h.store.one('SELECT * FROM files WHERE id=?', 'member')!,
    stat = statSync(path),
    key = digest(`${path}|${stat.dev}|${stat.ino}|${stat.size}|${stat.mtimeMs}`),
    ref = playbackInternals.memberRef(file, path, null),
    facts = async () => (await memberFacts(h.store, ref, key, file, 0)).fact
  const before = await facts()
  assert.equal(
    Object.hasOwn(before.clock, 'lastFrame'),
    false,
    'whole-file-only measurements cannot enter durable multipart identities',
  )
  const session = await tracked(h, 'member')
  const response = await h.resource(session, 'segment/240/0.ts')
  assert.equal(response.status, 200, await response.clone().text())
  await response.arrayBuffer()
  assert.equal(factIdentity(await facts()), factIdentity(before))
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})

for (const spec of [
  { name: 'MKV fractional tail', ext: 'mkv', rate: '12', frames: 96, tail: 0.093 },
  { name: 'MP4 fractional tail', ext: 'mp4', rate: '12', frames: 96, tail: 0.093 },
  { name: 'sub-frame MKV tail', ext: 'mkv', rate: '10', frames: 20, tail: 0.01 },
  { name: '23.976 boundary control', ext: 'mkv', rate: '24000/1001', frames: 192, tail: 0.031 },
  { name: '29.97 long MKV tail', ext: 'mkv', rate: '30000/1001', frames: 60, tail: 38.013 },
  { name: '27 fps long MP4 tail', ext: 'mp4', rate: '27', frames: 54, tail: 38.013 },
  {
    name: 'large origin and audio lead',
    ext: 'mkv',
    rate: '12',
    frames: 96,
    tail: 0.093,
    origin: 600,
    lead: 0.021,
  },
  { name: '120 fps source capped at 60', ext: 'mp4', rate: '120', frames: 240, tail: 0.013 },
  { name: '120 fps capped long tail', ext: 'mp4', rate: '120', frames: 240, tail: 10.013 },
])
  test(`${spec.name}: all pictures, final hold, audio and source identity survive out-of-order cuts`, async (t) => {
    const h = await dvdHarness(t, { database: 'file', concurrency: 1 }),
      path = join(h.media, `tail.${spec.ext}`)
    await partsVideo(path, { ...spec, base: 0, size: '320x240' })
    h.file('tail-file', path)
    const before = native(h),
      fileIdentity = identity(path),
      fileHash = sha(await readFile(path)),
      phase = await pictureClock(path)
    const session = await tracked(h, 'tail-file'),
      audioEnd = await sourceAudioEnd(path)
    assert.ok(
      session.duration >= audioEnd - 0.002 &&
        session.duration < audioEnd + 1 / session.frameRate + 0.003,
      'presentation includes the actual audio end without inventing a longer tail',
    )
    const manifest = await h.resource(session, 'level/240.m3u8'),
      text = await manifest.text(),
      count = (text.match(/#EXTINF:/g) ?? []).length
    const decoded = new Map<number, number[]>()
    for (const index of Array.from({ length: count }, (_, n) => count - 1 - n)) {
      const result = await chunk(
        h,
        session,
        index,
        expectedTimes(
          phase,
          session.frameRate,
          session.duration,
          index,
          spec.rate === '120' ? '60' : spec.rate,
        ),
      )
      decoded.set(index, result.ids)
      if (session.duration - index * 8 > 0.9) {
        const sound = await crossings(result.path, 0.2, 0.5)
        const expectedCycles = 220 + 10 * index * 8 + 4.5
        assert.ok(
          Math.abs(sound.count - expectedCycles) < 3,
          'audio is from this cut, not replayed from the video seek',
        )
      }
    }
    let original = Array.from({ length: spec.frames }, (_, n) => n)
    if (spec.rate === '120') {
      const raw = Buffer.from(
        await command(
          'ffmpeg',
          [
            '-v',
            'error',
            '-i',
            path,
            '-map',
            '0:v:0',
            '-vf',
            'fps=60:round=near:eof_action=pass,scale=8:2:flags=area',
            '-fps_mode',
            'passthrough',
            '-pix_fmt',
            'gray',
            '-f',
            'rawvideo',
            '-',
          ],
          true,
        ),
      )
      original = Array.from({ length: raw.length / 16 }, (_, n) =>
        Array.from({ length: 16 }, (_, bit) => (raw[n * 16 + bit] > 128 ? 2 ** bit : 0)).reduce(
          (a, b) => a + b,
          0,
        ),
      )
    }
    const actual = Array.from({ length: count }, (_, n) => decoded.get(n)!).flat()
    assert.deepEqual(
      actual.slice(0, original.length),
      original,
      'every selected source picture remains in order',
    )
    assert.ok(
      actual.slice(original.length).every((n) => n === spec.frames - 1),
      'only the actual final source picture is held',
    )
    assert.equal(actual.length, Math.round((session.duration - phase / 90000) * session.frameRate))
    assert.equal(native(h), before)
    assert.deepEqual(identity(path), fileIdentity)
    assert.equal(sha(await readFile(path)), fileHash)
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  })

test('MPEG-4 AVI with PCM audio verifies its final decoded picture before holding later cuts', async (t) => {
  const h = await dvdHarness(t, { database: 'file', concurrency: 1 }),
    seed = join(h.media, 'avi-seed.mkv'),
    path = join(h.media, 'tail.avi')
  await partsVideo(seed, { frames: 20, rate: '10', base: 0, size: '320x240', tail: 10.013 })
  await command('ffmpeg', [
    '-v',
    'error',
    '-i',
    seed,
    '-map',
    '0:v',
    '-map',
    '0:a',
    '-c:v',
    'mpeg4',
    '-q:v',
    '2',
    '-bf',
    '0',
    '-g',
    '12',
    '-c:a',
    'pcm_s16le',
    path,
  ])
  h.file('avi-tail', path)
  const before = native(h),
    session = await tracked(h, 'avi-tail'),
    phase = await pictureClock(path),
    manifest = await h.resource(session, 'level/240.m3u8'),
    count = ((await manifest.text()).match(/#EXTINF:/g) ?? []).length,
    original = await frameIds(path),
    decoded = new Map<number, number[]>()
  assert.ok(count >= 2)
  for (let i = count - 1; i >= 0; i--) {
    const result = await chunk(
      h,
      session,
      i,
      expectedTimes(phase, session.frameRate, session.duration, i),
    )
    decoded.set(i, result.ids)
  }
  const actual = Array.from({ length: count }, (_, n) => decoded.get(n)!).flat()
  assert.deepEqual(actual.slice(0, original.length), original)
  assert.ok(actual.slice(original.length).every((id) => id === original.at(-1)))
  assert.equal(native(h), before)
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})

test('an untimestamped final AVI picture is refused rather than silently holding its predecessor', async (t) => {
  const h = await dvdHarness(t),
    seed = join(h.media, 'untimed-seed.mkv'),
    path = join(h.media, 'untimed.avi')
  await partsVideo(seed, { frames: 20, rate: '10', base: 0, size: '320x240', tail: 10.013 })
  await command('ffmpeg', [
    '-v',
    'error',
    '-i',
    seed,
    '-map',
    '0:v',
    '-map',
    '0:a',
    '-c:v',
    'mpeg4',
    '-q:v',
    '2',
    '-bf',
    '2',
    '-g',
    '12',
    '-c:a',
    'libmp3lame',
    path,
  ])
  h.file('untimed', path)
  const before = native(h),
    hash = sha(await readFile(path)),
    response = await h.start('untimed', { mode: 'auto' })
  assert.equal(response.status, 503)
  assert.match(await response.text(), /final video picture could not be verified/)
  assert.equal(native(h), before)
  assert.equal(sha(await readFile(path)), hash)
})

test('a two-hour MP4 audio tail renders selected late cuts on the global grid, with bounded video work', async (t) => {
  const h = await dvdHarness(t, { database: 'file', concurrency: 1 })
  const video = join(h.media, 'short.mp4'),
    seed = join(h.media, 'tone.m4a'),
    audio = join(h.media, 'long.m4a'),
    path = join(h.media, 'two-hours.mp4')
  await partsVideo(video, { frames: 54, rate: '27', base: 100, size: '320x240', audio: [] })
  await command('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1320:sample_rate=48000:duration=1',
    '-c:a',
    'aac',
    '-b:a',
    '16k',
    seed,
  ])
  await command('ffmpeg', [
    '-v',
    'error',
    '-stream_loop',
    '-1',
    '-i',
    seed,
    '-t',
    '7200.013',
    '-c',
    'copy',
    audio,
  ])
  await command('ffmpeg', [
    '-v',
    'error',
    '-i',
    video,
    '-i',
    audio,
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c',
    'copy',
    path,
  ])
  h.file('long-tail', path)
  const session = await tracked(h, 'long-tail'),
    phase = await pictureClock(path),
    before = native(h)
  const manifest = await h.resource(session, 'level/240.m3u8'),
    count = ((await manifest.text()).match(/#EXTINF:/g) ?? []).length
  assert.ok(session.duration > 7200 && session.duration < 7200.1)
  for (const index of [count - 1, count - 2, 1, 0]) {
    const result = await chunk(
      h,
      session,
      index,
      expectedTimes(phase, session.frameRate, session.duration, index),
    )
    assert.deepEqual(
      result.ids,
      index === 0
        ? Array.from({ length: result.ids.length }, (_, n) => (n < 54 ? 100 + n : 153))
        : Array(result.ids.length).fill(153),
    )
  }
  assert.equal(native(h), before)
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})

test('Forced DVD captions authored over a fractional tail draw on every advertised held picture', async (t) => {
  const h = await dvdHarness(t),
    palette = Array(16).fill(0)
  palette[1] = 0xffffff
  const short = await dvdVideo(join(h.media, 'short.mkv'), {
    seconds: 2,
    offset: 0,
    rate: '12',
    size: { width: 320, height: 240 },
    aacPrimingLead: true,
    strip: true,
    tracks: [],
  })
  const long = await dvdVideo(join(h.media, 'caption.mkv'), {
    seconds: 2.093,
    offset: 0,
    rate: '12',
    size: { width: 320, height: 240 },
    aacPrimingLead: true,
    tracks: [
      {
        size: { width: 320, height: 240 },
        palette,
        packets: [
          {
            at: 2,
            images: [image(40, 20, () => 1)],
            controls: [
              {
                date: 0,
                commands: [
                  { type: 'color', values: [0, 1, 0, 0] },
                  { type: 'alpha', values: [0, 15, 0, 0] },
                  { type: 'area', x1: 100, x2: 139, y1: 180, y2: 199 },
                  { type: 'image', image: 0 },
                  { type: 'forced' },
                ],
              },
              { date: 9, commands: [{ type: 'stop' }] },
            ],
          },
        ],
      },
    ],
  })
  const path = join(h.media, 'caption-tail.mkv')
  await command('ffmpeg', [
    '-v',
    'error',
    '-i',
    short,
    '-i',
    long,
    '-map',
    '0:v:0',
    '-map',
    '1:a',
    '-map',
    '1:s',
    '-c',
    'copy',
    path,
  ])
  h.file('caption-tail', path)
  const phase = await pictureClock(path)
  for (const mode of ['off', 'forced-only']) {
    const session = await tracked(h, 'caption-tail', {
      audioTrack: 2,
      ...(mode === 'off' ? {} : { burnInSubtitleTrack: 3, burnInSubtitleMode: mode }),
    })
    const response = await h.resource(session, 'segment/240/0.ts'),
      bytes = Buffer.from(await response.arrayBuffer())
    assert.equal(response.status, 200, bytes.toString().slice(0, 100))
    const file = join(h.root, mode + '.ts')
    await writeFile(file, bytes)
    assert.deepEqual(
      await frameTimes(file),
      expectedTimes(phase, session.frameRate, session.duration, 0),
    )
    const frames = decodeFrames(bytes, 320, 240, 240)
    assert.deepEqual(
      frames.slice(0, 24).map((f) => f.index),
      Array.from({ length: 24 }, (_, n) => n),
    )
    assert.ok(frames.length > 24)
    for (const frame of frames.slice(24)) {
      assert.equal(frame.index, 23)
      assert.ok(mode === 'off' ? frame.at(110, 190)[0] < 180 : frame.at(110, 190)[0] > 210)
    }
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  }
})

async function wholeCacheKey(
  h: Harness,
  path: string,
  file: string,
  s: PlaybackSession,
  transport = false,
  audioSeam = false,
  clockVersion = VOD_CLOCK_VERSION,
) {
  const info = statSync(path),
    fingerprint = digest(`${path}|${info.dev}|${info.ino}|${info.size}|${info.mtimeMs}`)
  const ref = playbackInternals.memberRef(
    h.store.one('SELECT * FROM files WHERE id=?', file)!,
    path,
    null,
  )
  const metadata = await playbackInternals.probe(h.store, ref, fingerprint)
  const clock = await playbackInternals.videoClock(
    h.store,
    ref,
    fingerprint,
    metadata,
    metadata.streams.find((r: any) => r.codec_type === 'video'),
  )
  return digest(
    `${clockVersion}:${clock.phase}:${clock.end}:${clock.videoEnd}:${clock.slack}:${s.frameRate}|${fingerprint}|${s.selectedAudio}|240|0${audioSeam ? '|audio-seam-v1' : ''}${transport ? `|${VOD_TS_VERSION}` : ''}`,
  )
}
for (const mode of ['no-audio', 'transport', 'tail'])
  test(`cache ${mode}: timing qualifiers identify rendered cuts`, async (t) => {
    const h = await dvdHarness(t),
      path = join(h.media, mode === 'transport' ? 'control.ts' : 'control.mkv')
    await partsVideo(path, {
      frames: 24,
      rate: '12',
      base: 0,
      size: '320x240',
      tail: mode === 'tail' ? 0.093 : 0,
      ...(mode === 'no-audio' ? { audio: [] } : {}),
      transport: mode === 'transport',
    })
    h.file('cache-control', path)
    const session = await tracked(h, 'cache-control'),
      old = await wholeCacheKey(h, path, 'cache-control', session, mode === 'transport')
    const cache = playbackInternals.cache(h.store),
      get = cache.get.bind(cache),
      seen: string[] = []
    if (mode === 'tail') {
      const poison = Buffer.from('historical incomplete tail cache')
      const entry = await get(old, 'ts', 4096, async (file) => {
        await writeFile(file, poison)
      })
      cache.releaseEntry(entry)
    }
    t.mock.method(cache, 'get', async (...args: Parameters<typeof cache.get>) => {
      seen.push(args[0])
      return get(...args)
    })
    const result = await h.segment(session, 240, 0)
    assert.equal(seen.length, 1)
    if (mode === 'tail') {
      assert.notEqual(seen[0], old, 'tail renderer has a distinct cache namespace')
      assert.notEqual(result.body.toString(), 'historical incomplete tail cache')
    } else if (mode === 'transport') {
      assert.notEqual(
        seen[0],
        old,
        'transport chunks encoded before exact audio seams are not reused',
      )
      assert.equal(seen[0], await wholeCacheKey(h, path, 'cache-control', session, true, true))
    } else assert.equal(seen[0], old, 'a video-only cut uses the current whole-file cache key')
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  })

test('whole-file playback bypasses populated v3 and v4 clock cache entries', async (t) => {
  const h = await dvdHarness(t),
    path = join(h.media, 'older-cache.mkv')
  await partsVideo(path, { frames: 24, rate: '12', base: 0, size: '320x240', audio: [] })
  h.file('older-cache', path)
  const session = await tracked(h, 'older-cache'),
    cache = playbackInternals.cache(h.store)
  for (const version of ['segment-clock-v3', 'segment-clock-v4']) {
    const key = await wholeCacheKey(h, path, 'older-cache', session, false, false, version)
    const entry = await cache.get(key, 'ts', 4096, async (file) => {
      await writeFile(file, `old ${version}`)
    })
    cache.releaseEntry(entry)
  }
  const result = await h.segment(session, 240, 0),
    cut = join(h.root, 'new-cache.ts')
  await writeFile(cut, result.body)
  assert.deepEqual(
    await frameIds(cut),
    Array.from({ length: 24 }, (_, i) => i),
  )
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})

for (const offset of [0, 4])
  test(`48000 Hz source-clock offset ${offset}: a late cut holds the actual final picture`, async (t) => {
    const h = await dvdHarness(t),
      seed = join(h.media, 'seed.mp4'),
      path = join(h.media, 'precision.mp4'),
      sourceRate = 12,
      sourceOffset = (offset * sourceRate * 1000) / 48000
    await partsVideo(seed, {
      frames: 25,
      rate: String(sourceRate),
      base: 0,
      size: '320x240',
      tail: 10.013,
    })
    await command('ffmpeg', [
      '-v',
      'error',
      '-copyts',
      '-i',
      seed,
      '-map',
      '0:v',
      '-map',
      '0:a',
      '-c',
      'copy',
      '-bsf:v',
      `setts=pts=PTS+${sourceOffset}:dts=DTS+${sourceOffset}`,
      '-video_track_timescale',
      '48000',
      '-movie_timescale',
      '48000',
      path,
    ])
    const metadata = JSON.parse(
      await command('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_packets',
        '-show_streams',
        '-show_format',
        '-show_entries',
        'packet=pts,pts_time:stream=time_base,start_time,duration:format=start_time',
        '-of',
        'json',
        path,
      ]),
    )
    const last = metadata.packets.reduce((a: any, b: any) =>
      Number(a.pts) > Number(b.pts) ? a : b,
    )
    assert.equal(metadata.streams[0].time_base, '1/48000')
    assert.equal(last.pts, 96000 + offset, 'the authored sub-tick offset reaches the source')
    assert.deepEqual(
      await frameIds(path),
      Array.from({ length: 25 }, (_, n) => n),
    )
    h.file('precision', path)
    const offered = await h.open('precision', { mode: 'auto' }),
      r = await h.call(`playback/${offered.id}/ownership`, 'POST', {})
    assert.equal(r.status, 200)
    const s = await r.json()
    const phase = await pictureClock(path),
      result = await chunk(h, s, 1, expectedTimes(phase, s.frameRate, s.duration, 1, '12'))
    assert.ok(result.ids.length > 0)
    assert.ok(result.ids.every((id) => id === 24))
    await h.call(`playback/${s.id}/stop`, 'POST', {})
  })

test('a recoverable AAC error during an otherwise verifiable held-video cut', async (t) => {
  const h = await dvdHarness(t, { concurrency: 1 })
  const healthy = join(h.media, 'healthy.mp4')
  const damaged = join(h.media, 'damaged-audio.mp4')
  await command('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=320x240:r=24:d=4',
    '-f',
    'lavfi',
    '-i',
    'sine=r=48000:d=12',
    '-c:v',
    'libx264',
    '-threads:v',
    '1',
    '-preset',
    'ultrafast',
    '-bf',
    '0',
    '-video_track_timescale',
    '90000',
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    healthy,
  ])
  const listing: { packets: { pts_time: string; pos: string; size: string }[] } = JSON.parse(
    String(
      await command('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'packet=pts_time,pos,size',
        '-of',
        'json',
        healthy,
      ]),
    ),
  )
  const packet = listing.packets.find((p) => Number(p.pts_time) >= 8.6 && Number(p.size) > 24)
  assert.ok(packet)
  const data = await readFile(healthy)
  data.fill(255, Number(packet.pos), Number(packet.pos) + 24)
  await writeFile(damaged, data)
  const verify = await command('ffprobe', [
    '-v',
    'error',
    '-err_detect',
    'explode',
    '-select_streams',
    'v:0',
    '-count_frames',
    '-show_entries',
    'stream=nb_read_frames',
    '-of',
    'csv=p=0',
    damaged,
  ])
  assert.equal(String(verify).trim(), '96')
  const audioArgs = ['-v', 'error', '-ss', '8', '-i', damaged, '-map', '0:a:0', '-f', 'null', '-']
  const recovered = spawnSync('ffmpeg', audioArgs, { encoding: 'utf8' })
  const failed = spawnSync('ffmpeg', ['-xerror', ...audioArgs], { encoding: 'utf8' })
  assert.equal(recovered.status, 0, recovered.stderr)
  assert.ok(failed.status && failed.status > 0, failed.stderr)
  assert.match(recovered.stderr, /decode|decoding/i)
  for (const [file, path] of [
    ['healthy', healthy],
    ['damaged', damaged],
  ]) {
    h.file(file, path)
    const session = await tracked(h, file, { audioTrack: 1 })
    const level = session.levels[0]
    const first = await h.resource(session, `segment/${level.id}/0.ts`)
    assert.equal(first.status, 200, await first.clone().text())
    await first.arrayBuffer()
    const resource = `segment/${level.id}/1.ts`
    const late = await h.resource(session, resource)
    assert.equal(late.status, 200, await late.clone().text())
    const payload = Buffer.from(await late.arrayBuffer())
    const rendered = join(h.root, `${file}-rendered.ts`)
    await writeFile(rendered, payload)
    const renderedFrames = await command('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-count_frames',
      '-show_entries',
      'stream=nb_read_frames',
      '-of',
      'csv=p=0',
      rendered,
    ])
    assert.deepEqual(new Set(String(renderedFrames).trim().split(/\s+/)), new Set(['96']))
    const cached = await h.resource(session, resource)
    assert.equal(cached.status, 200)
    assert.deepEqual(Buffer.from(await cached.arrayBuffer()), payload)
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  }
})

for (const extension of ['mkv', 'ts'])
  test(`held ${extension.toUpperCase()} cuts refuse a damaged B-frame reference before caching`, async (t) => {
    const h = await dvdHarness(t, { concurrency: 1 })
    const complete = join(h.media, `healthy-reference.${extension}`)
    const damaged = join(h.media, `damaged-reference.${extension}`)
    await command('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x240:r=24:d=4',
      '-f',
      'lavfi',
      '-i',
      'sine=r=48000:d=12',
      '-c:v',
      'libx264',
      '-threads:v',
      '1',
      '-preset',
      'veryfast',
      '-bf',
      '3',
      '-x264-params',
      'b-pyramid=0',
      '-g',
      '48',
      '-c:a',
      'aac',
      complete,
    ])
    const {
      frames,
      packets,
    }: {
      frames: { pts: number; pict_type: string }[]
      packets: { pts: number; pos: string; size: string }[]
    } = await heldReferenceProbe(complete)
    assert.equal(frames.length, 96)
    assert.ok(frames.some((frame) => frame.pict_type === 'B'))
    const last = Math.max(...frames.map((frame) => frame.pts))
    const reference = Math.max(
      ...frames
        .filter((frame) => frame.pts < last && ['I', 'P'].includes(frame.pict_type))
        .map((frame) => frame.pts),
    )
    const packet = packets.find((packet) => packet.pts === reference)
    assert.ok(packet)
    const data = await readFile(complete)
    const pos = Number(packet.pos),
      size = Number(packet.size)
    if (extension === 'ts') {
      const dropped = pos + 2 * 188
      assert.ok(size > 2 * 188 && dropped % 188 === 0 && data[dropped] === 0x47)
      await writeFile(
        damaged,
        Buffer.concat([data.subarray(0, dropped), data.subarray(dropped + 188)]),
      )
    } else {
      assert.ok(size > 32)
      const offset = pos + Math.floor(size / 2)
      data.fill(255, offset, offset + 16)
      await writeFile(damaged, data)
    }

    for (const [file, path, status] of [
      ['healthy', complete, 200],
      ['damaged', damaged, 503],
    ] as const) {
      h.file(file, path)
      const session = await tracked(h, file, { audioTrack: 1 })
      const resource = `segment/${session.levels[0].id}/1.ts`
      const cachedBefore = await h.cacheFiles('.ts')
      for (let attempt = 0; attempt < 2; attempt++) {
        const part = await h.resource(session, resource)
        assert.equal(part.status, status, `${file} held cut, attempt ${attempt + 1}`)
        await part.arrayBuffer()
      }
      const cachedAfter = await h.cacheFiles('.ts')
      assert.equal(cachedAfter.length - cachedBefore.length, status === 200 ? 1 : 0)
      await h.call(`playback/${session.id}/stop`, 'POST', {})
    }
  })

async function heldReferenceProbe(path: string) {
  const prefix = ['-v', 'error', '-select_streams', 'v:0']
  const frameData = JSON.parse(
    await command('ffprobe', [
      ...prefix,
      '-show_entries',
      'frame=pts,pict_type',
      '-of',
      'json',
      path,
    ]),
  )
  const packetData = JSON.parse(
    await command('ffprobe', [
      ...prefix,
      '-show_entries',
      'packet=pts,pos,size',
      '-of',
      'json',
      path,
    ]),
  )
  return { frames: frameData.frames, packets: packetData.packets }
}

for (const { codec, encoder } of [
  { codec: 'H.264', encoder: ['-c:v', 'libx264', '-preset', 'veryfast', '-g', '120'] },
  {
    codec: 'HEVC',
    encoder: [
      '-c:v',
      'libx265',
      '-preset',
      'ultrafast',
      '-x265-params',
      'keyint=120:log-level=error:pools=2:frame-threads=1',
    ],
  },
])
  test(`a healthy ${codec} held TS cut plays after seeking into a GOP`, async (t) => {
    const h = await dvdHarness(t, { concurrency: 1 })
    const path = join(h.media, 'healthy-long-tail.ts')
    await command('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x240:r=24:d=41',
      '-f',
      'lavfi',
      '-i',
      'sine=r=48000:d=60',
      ...encoder,
      '-c:a',
      'aac',
      path,
    ])
    h.file('held', path)
    const session = await tracked(h, 'held', { audioTrack: 1 })
    try {
      const part = await h.call(
        `playback/${session.id}/segment/${session.levels[0].id}/7.ts?profile=${h.first.profile}`,
        'GET',
        undefined,
        h.first,
        AbortSignal.timeout(6000),
      )
      assert.equal(part.status, 200, `healthy ${codec} held cut`)
      assert.ok((await part.arrayBuffer()).byteLength > 0)
    } finally {
      await h.call(`playback/${session.id}/stop`, 'POST', {})
    }
  })
