import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { wholeVodClock, wholeVodPlan } from '../src/server/vod-clock.ts'
import { dvdHarness } from './helpers/dvd-harness.ts'
import { dvdVideo, image, probeStreams } from './helpers/dvd-fixture.ts'
import { decodeFrames } from './helpers/dvd-frames.ts'

test('a sub-frame tail belongs to the segment containing its last picture', () => {
  const clock = wholeVodClock(1.479, 1.5, 9.5, 0.001),
    plan = wholeVodPlan(clock, 24)
  assert.equal(plan.count, 1)
  assert.equal(plan.duration, 8.021)
  assert.equal(plan.targetDuration, 9)
  assert.equal(plan.chunk(0).duration, 8.021)
  assert.throws(() => plan.chunk(1))
  const long = wholeVodPlan(wholeVodClock(1.479, 1.5, 18.75, 0.001), 24)
  assert.equal(long.count, 3)
  assert.ok(Math.abs(long.chunk(2).duration - 1.271) < 1e-9)
})

async function tracked(
  h: Awaited<ReturnType<typeof dvdHarness>>,
  body: Record<string, unknown>,
  file = 'clock-file',
) {
  const offer = await h.open(file, { mode: 'auto', ...body })
  const response = await h.call(`playback/${offer.id}/ownership`, 'POST', {})
  assert.equal(response.status, 200, await response.clone().text())
  return response.json() as Promise<typeof offer>
}

test('whole-file Auto has no phantom tail and keeps every picture with DVD All/Forced and selected audio', async (t) => {
  const h = await dvdHarness(t),
    picture = image(40, 20, () => 1),
    palette = Array(16).fill(0)
  palette[1] = 0xffffff
  const path = await dvdVideo(join(h.media, 'clock.mkv'), {
    seconds: 8,
    size: { width: 320, height: 240 },
    strip: true,
    tracks: [
      {
        size: { width: 320, height: 240 },
        palette,
        packets: [
          {
            at: 1,
            images: [picture],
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
              { date: 176, commands: [{ type: 'stop' }] },
            ],
          },
        ],
      },
    ],
  })
  h.file('clock-file', path)
  let off: number[] | undefined
  for (const mode of ['off', 'all', 'forced-only']) {
    const session = await tracked(h, {
      audioTrack: 2,
      ...(mode === 'off' ? {} : { burnInSubtitleTrack: 3, burnInSubtitleMode: mode }),
    })
    assert.ok(
      session.duration >= 8 && session.duration < 8.1,
      'source span excludes its absolute timestamp origin',
    )
    const playlist = await h.resource(session, 'level/240.m3u8')
    const text = await playlist.text()
    assert.equal((text.match(/#EXTINF:/g) ?? []).length, 1)
    assert.match(text, new RegExp(`#EXT-X-TARGETDURATION:${Math.ceil(session.duration)}`))
    const chunk = (await h.segment(session, 240, 0)).body,
      frames = decodeFrames(chunk, 320, 240, 240).map((f) => f.index)
    assert.deepEqual(
      frames,
      Array.from({ length: 192 }, (_, n) => n),
    )
    if (off) assert.deepEqual(frames, off)
    else off = frames
    const audio = execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'mpegts',
        '-i',
        'pipe:0',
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
        '1',
        '-f',
        's16le',
        'pipe:1',
      ],
      { input: chunk, maxBuffer: 1048576 },
    )
    let crossings = 0
    for (let i = 2; i < audio.length; i += 2)
      if (audio.readInt16LE(i - 2) <= 0 && audio.readInt16LE(i) > 0) crossings++
    assert.ok(Math.abs(crossings - 1320) < 8, 'the selected 1320 Hz track is encoded')
    assert.equal((await h.resource(session, 'segment/240/1.ts')).status, 404)
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  }
})

test('independent whole-file seeks preserve fractional-rate B-frame pictures across every cut', async (t) => {
  const h = await dvdHarness(t)
  const raw = await dvdVideo(join(h.media, 'fractional-source.mkv'), {
    seconds: 17.25,
    rate: '24000/1001',
    size: { width: 320, height: 240 },
    strip: true,
    tracks: [],
    videoArgs: ['-bf', '2'],
  })
  const path = join(h.media, 'fractional.mkv')
  // Force a fractional phase independently of the installed AAC encoder's priming.
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-itsoffset',
    '0.021',
    '-i',
    raw,
    '-i',
    raw,
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-c',
    'copy',
    path,
  ])
  h.file('clock-file', path)
  const session = await tracked(h, { audioTrack: 2 }),
    collected = new Map<number, number[]>()
  assert.ok(session.duration > 17.2 && session.duration < 17.4)
  for (const index of [2, 0, 1])
    collected.set(
      index,
      decodeFrames((await h.segment(session, 240, index)).body, 320, 240, 240).map((f) => f.index),
    )
  const actual = [0, 1, 2].flatMap((index) => collected.get(index)!)
  assert.deepEqual(
    actual,
    Array.from({ length: 414 }, (_, n) => n),
  )
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})

test('120 fps is bounded to 60 fps with the same picture selection as an uninterrupted conversion', async (t) => {
  const h = await dvdHarness(t)
  const generated = await dvdVideo(join(h.media, 'high-rate-source.mkv'), {
    seconds: 17.25,
    rate: '120',
    size: { width: 320, height: 240 },
    strip: true,
    tracks: [],
  })
  const path = join(h.media, 'high-rate.mkv')
  execFileSync('ffmpeg', ['-v', 'error', '-i', generated, '-map', '0:v', '-c', 'copy', path])
  assert.deepEqual(
    probeStreams(path).streams.map((s) => s.codec_type),
    ['video'],
  )
  h.file('clock-file', path)
  const session = await tracked(h, {}),
    actual: number[] = []
  assert.equal(session.frameRate, 60)
  for (let index = 0; index < 3; index++)
    actual.push(
      ...decodeFrames((await h.segment(session, 240, index)).body, 320, 240, 240).map(
        (f) => f.index,
      ),
    )
  const strip = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-map',
      '0:v:0',
      '-an',
      '-vf',
      'setpts=PTS-STARTPTS,fps=60:round=near:eof_action=pass,crop=320:32:0:0,scale=24:2:flags=neighbor,format=gray',
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { maxBuffer: 1048576 },
  )
  const expected: number[] = []
  for (let n = 0; n < strip.length / 48; n++) {
    let value = 0
    for (let bit = 0; bit < 12; bit++) if (strip[n * 48 + bit * 2 + 1] > 170) value |= 1 << bit
    expected.push(value)
  }
  assert.equal(expected.length, 1035)
  assert.deepEqual(
    actual,
    expected,
    'cuts change neither the rate cap nor the chosen source pictures',
  )
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})

test('an audio tail keeps playing over the final picture, including captions authored in that tail', async (t) => {
  const h = await dvdHarness(t),
    picture = image(40, 20, () => 1),
    palette = Array(16).fill(0)
  palette[1] = 0xffffff
  const short = await dvdVideo(join(h.media, 'short.mkv'), {
    seconds: 8,
    offset: 0,
    size: { width: 320, height: 240 },
    strip: true,
    tracks: [],
  })
  const long = await dvdVideo(join(h.media, 'long.mkv'), {
    seconds: 12,
    offset: 0,
    size: { width: 320, height: 240 },
    tracks: [
      {
        size: { width: 320, height: 240 },
        palette,
        packets: [
          {
            at: 10,
            images: [picture],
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
              { date: 88, commands: [{ type: 'stop' }] },
            ],
          },
        ],
      },
    ],
  })
  const path = join(h.media, 'audio-tail.mkv')
  execFileSync('ffmpeg', [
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
  h.file('clock-file', path)
  let off: number[] | undefined
  for (const mode of ['off', 'forced-only']) {
    const session = await tracked(h, {
      audioTrack: 2,
      ...(mode === 'off' ? {} : { burnInSubtitleTrack: 3, burnInSubtitleMode: mode }),
    })
    assert.ok(
      session.duration >= 12 && session.duration < 12.1,
      'the audio tail is in the presentation span',
    )
    const first = decodeFrames((await h.segment(session, 240, 0)).body, 320, 240, 240)
    const chunk = (await h.segment(session, 240, 1)).body
    const last = decodeFrames(chunk, 320, 240, 240)
    const frames = [...first, ...last].map((f) => f.index)
    assert.deepEqual(
      frames.slice(0, 192),
      Array.from({ length: 192 }, (_, n) => n),
    )
    assert.ok(frames.length >= 288 && frames.length <= 290)
    assert.ok(
      frames.slice(192).every((n) => n === 191),
      'only the last picture is held',
    )
    if (off) assert.deepEqual(frames, off)
    else off = frames
    const tail = last.slice(60, 66)
    assert.ok(tail.length === 6)
    assert.ok(
      tail.every((f) => (mode === 'off' ? f.at(110, 190)[0] < 180 : f.at(110, 190)[0] > 210)),
      'a tail caption is composited onto the held picture',
    )
    const pcm = execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'mpegts',
        '-i',
        'pipe:0',
        '-ss',
        '2.3',
        '-map',
        '0:a:0',
        '-vn',
        '-ac',
        '1',
        '-ar',
        '48000',
        '-t',
        '1',
        '-f',
        's16le',
        'pipe:1',
      ],
      { input: chunk, maxBuffer: 1048576 },
    )
    let crossings = 0
    for (let n = 2; n < pcm.length; n += 2)
      if (pcm.readInt16LE(n - 2) <= 0 && pcm.readInt16LE(n) > 0) crossings++
    assert.ok(Math.abs(crossings - 1320) < 8, 'the actual 1320 Hz audio tail survives')
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  }
})

test('MP4 and MPEG-TS keep the same fractional-rate pictures across independently requested cuts', async (t) => {
  const h = await dvdHarness(t)
  const source = await dvdVideo(join(h.media, 'packaging.mkv'), {
    seconds: 17.25,
    offset: 1.5,
    rate: '24000/1001',
    size: { width: 320, height: 240 },
    strip: true,
    tracks: [],
    videoArgs: ['-bf', '2'],
  })
  for (const format of ['mp4', 'mpegts']) {
    const path = join(h.media, `source.${format === 'mp4' ? 'mp4' : 'ts'}`)
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      source,
      '-map',
      '0:v:0',
      '-map',
      '0:a:1',
      '-c',
      'copy',
      '-f',
      format,
      path,
    ])
    const file = `clock-${format}`
    h.file(file, path)
    const session = await tracked(h, { audioTrack: 1 }, file),
      collected = new Map<number, number[]>()
    for (const index of [2, 0, 1])
      collected.set(
        index,
        decodeFrames((await h.segment(session, 240, index)).body, 320, 240, 240).map(
          (f) => f.index,
        ),
      )
    const frames = [0, 1, 2].flatMap((i) => collected.get(i)!)
    assert.deepEqual(
      frames.slice(0, 414),
      Array.from({ length: 414 }, (_, n) => n),
      format,
    )
    assert.ok(
      frames.length <= 416 && frames.slice(414).every((n) => n === 413),
      'only a bounded audio tail may hold the final picture',
    )
    await h.call(`playback/${session.id}/stop`, 'POST', {})
  }
})

test('a source picture just before a seek boundary still supplies its globally sampled frame', async (t) => {
  const h = await dvdHarness(t)
  const raw = await dvdVideo(join(h.media, 'vfr-source.mkv'), {
    seconds: 17.25,
    offset: 0,
    size: { width: 320, height: 240 },
    strip: true,
    tracks: [],
  })
  const path = join(h.media, 'vfr.mkv')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-copyts',
    '-i',
    raw,
    '-map',
    '0:v',
    '-vf',
    'settb=1/90000,setpts=PTS-STARTPTS-if(eq(N\\,192)+eq(N\\,384)\\,900\\,0)',
    '-fps_mode',
    'passthrough',
    '-enc_time_base:v',
    '1:90000',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-bf',
    '0',
    '-g',
    '24',
    path,
  ])
  const source = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_packets',
        '-show_entries',
        'packet=pts_time',
        '-of',
        'json',
        path,
      ],
      { encoding: 'utf8' },
    ),
  )
  assert.ok(Number(source.packets[192].pts_time) < 8 && Number(source.packets[384].pts_time) < 16)
  h.file('clock-file', path)
  const session = await tracked(h, {}),
    frames: number[] = []
  assert.equal(session.frameRate, 24)
  for (let i = 0; i < 3; i++)
    frames.push(
      ...decodeFrames((await h.segment(session, 240, i)).body, 320, 240, 240).map((f) => f.index),
    )
  assert.deepEqual(
    frames.slice(0, 414),
    Array.from({ length: 414 }, (_, n) => n),
  )
  assert.ok(frames.slice(414).every((n) => n === 413))
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})
