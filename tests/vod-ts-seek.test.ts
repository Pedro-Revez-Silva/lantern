import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { pgsVideo } from './helpers/pgs-fixture.ts'
import { dvdHarness } from './helpers/dvd-harness.ts'
import { dvdVideo } from './helpers/dvd-fixture.ts'
import { decodeFrames, sourceFrameTimes } from './helpers/dvd-frames.ts'
import { heldPictureCheck } from '../src/server/vod-ts.ts'
import { episodePartsClock } from '../src/server/episode-parts-clock.ts'
import { episodePartRender } from '../src/server/episode-parts-render.ts'

function fractionalTransport(path: string, video: string, phase: number) {
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-copyts',
    '-f',
    'lavfi',
    '-i',
    video,
    '-f',
    'lavfi',
    '-itsoffset',
    '0.021333333',
    '-i',
    'aevalsrc=0.25*sin(2*PI*(440*t+35*t*t)):s=48000:d=10',
    '-c:v',
    'libx264',
    '-threads:v',
    '1',
    '-preset',
    'ultrafast',
    '-qp',
    '0',
    '-g',
    '28',
    '-bf',
    '0',
    '-enc_time_base:v',
    '1:90000',
    '-vf',
    `settb=1/90000,setpts=PTS+${phase}`,
    '-fps_mode',
    'passthrough',
    '-x264-params',
    'fps=24000/1001',
    '-c:a',
    'aac',
    '-avoid_negative_ts',
    'disabled',
    '-output_ts_offset',
    '1.4',
    '-mpegts_copyts',
    '1',
    '-f',
    'mpegts',
    path,
  ])
}

async function own(
  h: Awaited<ReturnType<typeof dvdHarness>>,
  file: string,
  audio: number | null = 1,
) {
  const offer = await h.open(file, {
    mode: 'auto',
    ...(audio === null ? {} : { audioTrack: audio }),
  })
  const r = await h.call(`playback/${offer.id}/ownership`, 'POST', {})
  assert.equal(r.status, 200, await r.clone().text())
  return r.json() as Promise<typeof offer>
}

test('a late MPEG-TS cut contains the held picture at its rounded half-tick boundary', async (t) => {
  const h = await dvdHarness(t, { concurrency: 1 }),
    path = join(h.media, 'boundary.ts')
  fractionalTransport(
    path,
    "color=s=320x240:r=24000/1001:d=2,format=gray,geq=lum='if(lt(Y,32),if(mod(floor(N/pow(2,floor(X*12/W))),2),235,16),128)',format=yuv420p",
    6787,
  )
  assert.equal(Math.round(sourceFrameTimes(path)[0] * 90000), 6787)
  h.file('boundary', path)
  const session = await own(h, 'boundary'),
    bytes = (await h.segment(session, 240, 1)).body,
    frames = decodeFrames(bytes, 320, 240, 240)
  assert.deepEqual(
    frames.map((frame) => frame.index),
    Array(49).fill(47),
  )
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})

test('a late MPEG-TS cut holds the decoded final picture despite a clipped duration', async (t) => {
  const h = await dvdHarness(t, { concurrency: 1 }),
    path = join(h.media, 'last-picture.ts')
  fractionalTransport(
    path,
    "nullsrc=s=64x64:r=24000/1001:d=0.125125,geq=lum='40+mod(N,160)':cb=128:cr=128",
    0,
  )
  assert.deepEqual(
    decodeFrames(path, 64, 64, 64).map((frame) => frame.at(32, 32)[0]),
    [40, 41, 42],
  )
  h.file('last-picture', path)
  const session = await own(h, 'last-picture'),
    level = session.levels[0]
  for (const index of [1, 0]) {
    const bytes = (await h.segment(session, Number(level.id), index)).body
    const frames = decodeFrames(bytes, level.width, level.videoHeight, 64).map(
      (frame) => frame.at(32, 32)[0],
    )
    assert.deepEqual(frames, index === 1 ? Array(49).fill(42) : [40, 41, ...Array(190).fill(42)])
  }
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})

test('a joined transport cut at 24000/1001 holds picture three when the reported end rounds to two pictures', async (t) => {
  const h = await dvdHarness(t),
    path = join(h.media, 'joined-part.ts'),
    output = join(h.root, 'joined-cut.ts')
  fractionalTransport(
    path,
    "nullsrc=s=64x64:r=24000/1001:d=0.125125,geq=lum='40+mod(N,160)':cb=128:cr=128",
    0,
  )
  const timestamps = sourceFrameTimes(path).map((seconds) => Math.round(seconds * 90000))
  assert.deepEqual(timestamps, [0, 3754, 7508])
  const clock = episodePartsClock([
    {
      fileId: 'transport',
      fpsNum: 24000,
      fpsDen: 1001,
      clock: { phase: 0, end: 902400, videoEnd: 7509, slack: 2, lastFrame: timestamps[2] },
    },
    { fileId: 'following', fpsNum: 24, fpsDen: 1, clock: { phase: 0, end: 180000, slack: 2 } },
  ])
  const { args, cut, heldPicture } = episodePartRender(clock, 1, {
    path,
    origin: 1.4,
    transport: true,
    video: 0,
    audio: 1,
    width: 64,
    height: 64,
    bitrate: 350000,
    level: '3.1',
  })
  assert.equal(heldPicture, timestamps[2], 'the renderer requests verification of the held frame')
  execFileSync('ffmpeg', ['-v', 'error', ...args, output])
  assert.equal(cut.frameTicks.length, 49)
  assert.deepEqual(
    decodeFrames(output, 64, 64, 64).map((frame) => frame.at(32, 32)[0]),
    Array(49).fill(42),
  )
})

test('the held-picture verifier requires one decoded picture at the observed source timestamp', () => {
  const check = heldPictureCheck(7508, 2)!
  const print = (ticks: number) =>
    `[showinfo@lantern_held @ 0x7f071b] [info] n:   0 pts:   ${ticks} pts_time:0.083422\n`
  check(print(7508))
  check('[aist#1:1/aac @ 0x7f071b] [dec:aac @ 0x7f071b] [error] Decoding error\n' + print(7508))
  assert.throws(
    () =>
      check(
        '[vist#0:0/h264 @ 0x7f071b] [dec:h264 @ 0x7f071b] [error] Decoding error\n' + print(7508),
      ),
    /video cut could not be verified/,
  )
  const packet = (stream: number, input = 0) =>
    `[in#${input}/mpegts @ 0x7f071b] [warning] corrupt input packet in stream ${stream}\n`
  check(packet(0) + packet(2, 1) + packet(20) + print(7508))
  assert.throws(() => check(packet(2) + print(7508)), /video cut could not be verified/)
  assert.throws(
    () =>
      check(
        '[vist#0:2/h264 @ 0x7f071b] [dec:h264 @ 0x7f071b] [warning] corrupt decoded frame\n' +
          print(7508),
      ),
    /video cut could not be verified/,
  )
  assert.throws(() => check(print(3754)), /video cut could not be verified/)
  assert.throws(() => check(print(7508) + print(7508)), /video cut could not be verified/)
  assert.throws(() => check(''), /video cut could not be verified/)
})

for (const { m2ts, rate, audio } of [
  { m2ts: false, rate: '24', audio: true },
  { m2ts: true, rate: '24', audio: true },
  { m2ts: false, rate: '24000/1001', audio: true },
  { m2ts: false, rate: '24', audio: false },
])
  test(`MPEG-${m2ts ? 'M2TS' : 'TS'} at ${rate}fps ${audio ? 'with audio' : 'without audio'} keeps every mid-GOP picture through independently requested cuts`, async (t) => {
    const h = await dvdHarness(t, { concurrency: 1 })
    const raw = await dvdVideo(join(h.media, 'source.mkv'), {
      seconds: 41.25,
      rate,
      offset: 0,
      size: { width: 320, height: 240 },
      strip: true,
      tracks: [],
      videoArgs: ['-g', '36', '-keyint_min', '36', '-sc_threshold', '0', '-bf', '2'],
    })
    const path = join(h.media, m2ts ? 'source.m2ts' : 'source.ts')
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      raw,
      '-map',
      '0:v',
      ...(audio ? ['-map', '0:a:1'] : ['-an']),
      '-c',
      'copy',
      ...(m2ts ? ['-mpegts_m2ts_mode', '1'] : []),
      '-f',
      'mpegts',
      path,
    ])
    h.file('ts-file', path)
    const session = await own(h, 'ts-file', audio ? 1 : null),
      parts = new Map<number, number[]>()
    for (const i of [5, 1, 4, 0, 3, 2])
      parts.set(
        i,
        decodeFrames((await h.segment(session, 240, i)).body, 320, 240, 240).map((f) => f.index),
      )
    const actual = [0, 1, 2, 3, 4, 5].flatMap((i) => parts.get(i)!)
    assert.deepEqual(
      actual.slice(0, 990),
      Array.from({ length: 990 }, (_, n) => n),
      'all source pictures, including after a seek beyond the preroll margin',
    )
    assert.ok(actual.slice(990).every((n) => n === 989))
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  })

for (const audioSeconds of [20, 85])
  test(`MPEG-TS holds its last picture through ${audioSeconds}s audio and seeks the actual selected audio`, async (t) => {
    const h = await dvdHarness(t, { concurrency: 1 })
    const raw = await dvdVideo(join(h.media, 'video.mkv'), {
      seconds: 8,
      offset: 0,
      size: { width: 320, height: 240 },
      strip: true,
      tracks: [],
    })
    const audio = join(h.media, 'audio.m4a')
    // A chirp proves the cut's source time, rather than merely finding a tone.
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `aevalsrc=0.125*sin(2*PI*(440*t+10*t*t)):s=48000:d=${audioSeconds}`,
      '-c:a',
      'aac',
      audio,
    ])
    const path = join(h.media, 'tail.ts')
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      raw,
      '-i',
      audio,
      '-map',
      '0:v',
      '-map',
      '0:a:0',
      '-map',
      '1:a:0',
      '-c',
      'copy',
      '-f',
      'mpegts',
      path,
    ])
    h.file('ts-file', path)
    const session = await own(h, 'ts-file', 2)
    const firstVideoTick = Math.round(sourceFrameTimes(path)[0] * 90000)
    const firstCutFrames = Math.ceil((8 * 90000 - firstVideoTick) / 3750)
    assert.ok(
      session.duration >= audioSeconds && session.duration < audioSeconds + 0.12,
      'the actual audio end is included, not the TS duration estimate',
    )
    for (const index of audioSeconds === 20 ? [2, 1, 0] : [10, 9, 2, 0]) {
      const body = (await h.segment(session, 240, index)).body
      const frames = decodeFrames(body, 320, 240, 240).map((f) => f.index)
      assert.ok(frames.length > 0, 'a successful cut always carries video')
      if (index > 0)
        assert.ok(
          frames.every((n) => n === 191),
          'tail pictures are the exact final source picture',
        )
      else
        assert.deepEqual(
          frames,
          Array.from({ length: firstCutFrames }, (_, n) => Math.min(n, 191)),
        )
      const sample = join(h.root, 'audio-sample.ts')
      await writeFile(sample, body)
      const pcm = execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-f',
          'mpegts',
          '-i',
          sample,
          '-ss',
          '0.2',
          '-map',
          '0:a:0',
          '-vn',
          '-ac',
          '1',
          '-ar',
          '48000',
          '-t',
          '0.5',
          '-f',
          's16le',
          'pipe:1',
        ],
        { maxBuffer: 1048576 },
      )
      let crossings = 0
      for (let n = 2; n < pcm.length; n += 2)
        if (pcm.readInt16LE(n - 2) <= 0 && pcm.readInt16LE(n) > 0) crossings++
      assert.ok(
        Math.abs(crossings - (440 + 20 * (index * 8 + 0.45)) / 2) < 8,
        "the selected chirp matches this cut's actual source time",
      )
    }
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  })

test('an unverified long-GOP cut is refused without publishing or caching an empty video', async (t) => {
  const h = await dvdHarness(t, { concurrency: 1 })
  const raw = await dvdVideo(join(h.media, 'long.mkv'), {
    seconds: 72,
    offset: 0,
    size: { width: 320, height: 240 },
    strip: true,
    tracks: [],
    videoArgs: ['-g', '1440', '-keyint_min', '1440', '-sc_threshold', '0', '-bf', '0'],
  })
  const path = join(h.media, 'long.ts')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    raw,
    '-map',
    '0:v',
    '-map',
    '0:a:1',
    '-c',
    'copy',
    path,
  ])
  h.file('ts-file', path)
  const session = await own(h, 'ts-file')
  assert.equal(decodeFrames((await h.segment(session, 240, 0)).body, 320, 240, 240).length, 192)
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await h.resource(session, 'segment/240/5.ts')
    assert.equal(response.status, 503)
    assert.match(await response.text(), /Original/)
    assert.equal((await h.cacheFiles('.ts')).length, 1, 'a failed build publishes no cached cut')
  }
  await h.call(`playback/${session.id}/stop`, 'POST', {})
  const original = await h.open('ts-file', { mode: 'direct' })
  const response = await h.resource(original, 'original')
  assert.equal(response.status, 200)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(path))
  await h.call(`playback/${original.id}/stop`, 'POST', {})
})

test('PGS All and Forced keep their caption input and source time through a TS audio tail', async (t) => {
  const h = await dvdHarness(t, { concurrency: 1 })
  const raw = await pgsVideo(join(h.media, 'captions.mkv'), {
    seconds: 16,
    offset: 0,
    size: { width: 320, height: 240 },
    tracks: [
      [
        {
          at: 2,
          state: 'epoch',
          palette: [[1, 235, 128, 128, 255]],
          define: [{ id: 0, width: 40, height: 20, color: 1 }],
          show: [{ id: 0, x: 100, y: 180, forced: true }],
        },
        { at: 4, state: 'normal', show: [] },
        {
          at: 10,
          state: 'epoch',
          palette: [[1, 235, 128, 128, 255]],
          define: [{ id: 1, width: 40, height: 20, color: 1 }],
          show: [{ id: 1, x: 100, y: 180, forced: true }],
        },
        { at: 12, state: 'normal', show: [] },
      ],
    ],
  })
  const path = join(h.media, 'captions.m2ts')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-t',
    '8',
    '-i',
    raw,
    '-i',
    raw,
    '-map',
    '0:v',
    '-map',
    '1:a:1',
    '-map',
    '1:s:0',
    '-mpegts_m2ts_mode',
    '1',
    '-c',
    'copy',
    path,
  ])
  h.file('ts-file', path)
  for (const mode of ['all', 'forced-only']) {
    const offer = await h.open('ts-file', {
      mode: 'auto',
      audioTrack: 1,
      burnInSubtitleTrack: 2,
      burnInSubtitleMode: mode,
    })
    const tracked = await h.call(`playback/${offer.id}/ownership`, 'POST', {})
    assert.equal(tracked.status, 200)
    const session = (await tracked.json()) as typeof offer
    for (const index of [1, 0]) {
      const frames = decodeFrames((await h.segment(session, 240, index)).body, 320, 240, 240)
      assert.equal(frames.length, 192)
      assert.ok(
        frames[72].at(110, 185)[0] > 200,
        `${mode}: caption on at source second ${index * 8 + 3}`,
      )
      assert.ok(
        frames[144].at(110, 185)[0] < 180,
        `${mode}: caption off at source second ${index * 8 + 6}`,
      )
    }
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  }
})

for (const { rate, videoSeconds, audioSeconds } of [
  { rate: '24000/1001', videoSeconds: 8, audioSeconds: 20 },
  { rate: '24000/1001', videoSeconds: 12, audioSeconds: 14 },
  { rate: '60000/1001', videoSeconds: 8, audioSeconds: 20 },
  { rate: '60000/1001', videoSeconds: 12, audioSeconds: 12.3 },
])
  test(`fractional ${rate} tail keeps its global grid after ${videoSeconds}s video through ${audioSeconds}s audio`, async (t) => {
    const h = await dvdHarness(t, { concurrency: 1 })
    const raw = await dvdVideo(join(h.media, 'fractional.mkv'), {
      seconds: videoSeconds,
      rate,
      offset: 0,
      size: { width: 320, height: 240 },
      strip: true,
      tracks: [],
    })
    const audio = join(h.media, 'tail.m4a')
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=1320:sample_rate=48000:duration=${audioSeconds}`,
      '-c:a',
      'aac',
      audio,
    ])
    const path = join(h.media, 'fractional.ts')
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      raw,
      '-i',
      audio,
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c',
      'copy',
      path,
    ])
    h.file('ts-file', path)
    const session = await own(h, 'ts-file'),
      parts = new Map<number, number[]>()
    const count = Math.ceil(session.duration / 8)
    for (let index = count - 1; index >= 0; index--)
      parts.set(
        index,
        decodeFrames((await h.segment(session, 240, index)).body, 320, 240, 240).map(
          (f) => f.index,
        ),
      )
    const actual = Array.from({ length: count }, (_, n) => parts.get(n)!).flat(),
      frames = Math.ceil((videoSeconds * Number(rate.split('/')[0])) / Number(rate.split('/')[1]))
    assert.deepEqual(
      actual.slice(0, frames),
      Array.from({ length: frames }, (_, n) => n),
    )
    assert.ok(actual.slice(frames).length > 0)
    assert.ok(
      actual.slice(frames).every((n) => n === frames - 1),
      'only the actual final source picture is held',
    )
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  })

test('the first TS audio input reads from the beginning and preserves audio before the first picture', async (t) => {
  const h = await dvdHarness(t, { concurrency: 1 })
  const raw = await dvdVideo(join(h.media, 'lead.mkv'), {
    seconds: 8,
    offset: 0,
    size: { width: 320, height: 240 },
    strip: true,
    tracks: [],
    videoArgs: ['-bf', '2'],
  })
  const path = join(h.media, 'lead.ts')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-itsoffset',
    '0.7',
    '-i',
    raw,
    '-i',
    raw,
    '-map',
    '0:v',
    '-map',
    '1:a:1',
    '-c',
    'copy',
    '-output_ts_offset',
    '600',
    path,
  ])
  h.file('ts-file', path)
  const session = await own(h, 'ts-file'),
    body = (await h.segment(session, 240, 0)).body
  const audio = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-f',
        'mpegts',
        '-i',
        'pipe:0',
        '-select_streams',
        'a:0',
        '-show_packets',
        '-show_entries',
        'packet=pts_time',
        '-of',
        'json',
      ],
      { input: body, encoding: 'utf8' },
    ),
  ).packets
  assert.ok(
    Number(audio[0].pts_time) < 1.45,
    'AAC starts with its original lead, within encoder priming',
  )
  assert.equal(decodeFrames(body, 320, 240, 240)[0].index, 0)
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})
