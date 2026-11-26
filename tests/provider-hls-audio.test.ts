import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { ProviderAudioTs } from '../src/server/provider-hls-audio-ts.ts'
import { inspectTs } from '../src/server/provider-hls-timeshift.ts'
import { parseProviderAudioMaster } from '../src/server/provider-hls-audio.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { frameIds, run } from './helpers/provider-hls-timeshift.ts'
import { aacUnits, withFile } from './helpers/provider-fmp4.ts'
import {
  audioFixture,
  encodeAudioRenditions,
  type AudioMedia,
} from './helpers/provider-hls-audio.ts'
let media: AudioMedia
before(async () => {
  media = await encodeAudioRenditions()
})
const urls = (text: string) => text.split('\n').filter((line) => line.startsWith('/api/'))
const audioUrls = (text: string) => [...text.matchAll(/URI="([^"\n]+)"/g)].map((m) => m[1])
async function packetTimes(bytes: Buffer, stream: string) {
  return withFile('clock.ts', bytes, async (file) => {
    const { stdout, stderr } = await run('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      stream,
      '-show_packets',
      '-show_entries',
      'packet=pts',
      '-of',
      'json',
      file,
    ])
    assert.equal(stderr, '')
    return (JSON.parse(stdout).packets as { pts: number }[]).map((p) => p.pts)
  })
}

test('external AAC packetization keeps every original picture, AAC frame and timestamp', async () => {
  for (let track = 0; track < 2; track++) {
    const muxer = new ProviderAudioTs(),
      splitter = new ProviderAudioTs()
    for (let n = 0; n < 3; n++) {
      const bytes = muxer.combine(media.video.segments[n], media.audio[track].segments[n], n === 0)
      const facts = inspectTs(bytes, { initialDiscontinuity: n === 0 })
      assert.equal(facts.video.frames, 25)
      await withFile('combined.ts', bytes, async (file) => {
        assert.deepEqual(
          await frameIds(file),
          Array.from({ length: 25 }, (_, k) => n * 25 + k),
        )
        const source = await withFile('audio.ts', media.audio[track].segments[n], aacUnits)
        assert.deepEqual(await aacUnits(file), source)
        await withFile('audio-only.ts', splitter.audio(bytes), async (audioFile) => {
          assert.deepEqual(await aacUnits(audioFile), source)
          const { stdout, stderr } = await run('ffprobe', [
            '-v',
            'error',
            '-show_streams',
            '-of',
            'json',
            audioFile,
          ])
          assert.equal(stderr, '')
          const streams = JSON.parse(stdout).streams
          assert.equal(streams.length, 1)
          assert.equal(streams[0].codec_name, 'aac')
          await run('ffmpeg', ['-v', 'error', '-xerror', '-i', audioFile, '-f', 'null', '-'])
        })
      })
    }
  }
})

test('a real provider audio group produces bounded snapshots with both exact audio renditions', async (t) => {
  const f = await audioFixture(t, media)
  for (let n = 0; n <= 7; n++) await f.advance(n)
  const view = await f.json(`tv/timeshift/${f.lease.id}`, 'POST', { oldest: true })
  const text = await (await f.get(view.streamUrl)).text()
  assert.match(text, /#EXT-X-MEDIA:TYPE=AUDIO/)
  assert.match(text, /NAME="English"/)
  assert.match(text, /NAME="Portuguese"/)
  assert.doesNotMatch(text, /127\.0\.0\.1|public-root/)
  const paths = [...text.matchAll(/URI="([^"\n]+)"/g)].map((m) => m[1])
  assert.equal(paths.length, 2)
  const captured: Buffer[][] = []
  for (let track = 0; track < paths.length; track++) {
    const playlist = await (await f.get(paths[track])).text()
    const segments = playlist.split('\n').filter((line) => line.startsWith('/api/'))
    assert.equal(segments.length, 8)
    captured.push([])
    for (let n = 0; n < segments.length; n++) {
      const response = await f.get(segments[n])
      assert.equal(response.status, 200)
      const bytes = Buffer.from(await response.arrayBuffer())
      captured[track].push(bytes)
      assert.deepEqual(
        Buffer.from(await (await f.get(segments[n])).arrayBuffer()),
        bytes,
        'the same snapshot is immutable when fetched again',
      )
    }
  }
  const video = urls(await (await f.get(urls(text)[0])).text())
  const pictures: Buffer[] = []
  for (let n = 0; n < video.length; n++) {
    const bytes = Buffer.from(await (await f.get(video[n])).arrayBuffer())
    pictures.push(bytes)
  }
  const capped = view.streamUrl + '&cap=144'
  const capMaster = await (await f.get(capped)).text()
  assert.equal(audioUrls(capMaster).length, 2)
  for (const path of audioUrls(capMaster)) assert.equal((await f.get(path)).status, 200)
  assert.equal((await f.get(view.streamUrl + '&cap=100')).status, 422)
  for (let n = 8; n <= 11; n++) await f.advance(n)
  const next = await f.json(`tv/timeshift/${f.lease.id}`, 'POST', { at: view.end })
  assert.equal(next.position, view.end)
  assert.equal(next.clamped, false)
  await f.finish()
  // Fetch exact authorized URLs before offline decoding; a deliberately frozen
  // provider must otherwise stop at its ordinary three-second stall deadline.
  for (const [track, chunks] of captured.entries())
    for (const [n, bytes] of chunks.entries()) {
      const expected = await withFile('source.ts', media.audio[track].segments[n], aacUnits)
      assert.deepEqual(await withFile('served.ts', bytes, aacUnits), expected)
      assert.deepEqual(
        await packetTimes(bytes, 'a'),
        await packetTimes(media.audio[track].segments[n], 'a'),
      )
      assert.deepEqual(
        await packetTimes(bytes, 'v'),
        [],
        'audio renditions contain no hidden video',
      )
    }
  for (const [n, bytes] of pictures.entries()) {
    await withFile('picture.ts', bytes, async (file) => {
      assert.deepEqual(
        await frameIds(file),
        Array.from({ length: 25 }, (_, k) => n * 25 + k),
      )
    })
    assert.deepEqual(await packetTimes(bytes, 'v'), await packetTimes(media.video.segments[n], 'v'))
  }
})

test('audio groups are admitted completely before reads, and preserve the declared default', async (t) => {
  await t.test('capacity', async (t) => {
    const f = await audioFixture(t, media, { cacheMb: 256 })
    assert.equal(f.archive().state, 'capacity')
    assert.equal(liveManager(f.store).cache!.reservedBytes, 0)
    assert.ok(f.providers.every((p) => !p.state.segmentRequests.length))
    await f.finish()
  })
  await t.test('second track is the default', async (t) => {
    const f = await audioFixture(t, media, {
      arrange: (p) => {
        p[0].state.masterText = p[0].state
          .masterText!.replace('DEFAULT=YES', 'DEFAULT=SWAP')
          .replace('DEFAULT=NO', 'DEFAULT=YES')
          .replace('DEFAULT=SWAP', 'DEFAULT=NO')
      },
    })
    for (let n = 0; n <= 5; n++) await f.advance(n)
    const view = await f.json(`tv/timeshift/${f.lease.id}`, 'POST', { oldest: true })
    const master = await (await f.get(view.streamUrl)).text()
    assert.match(master, /NAME="Portuguese"[^\n]*DEFAULT=YES/)
    const video = urls(await (await f.get(urls(master)[0])).text())[0]
    const bytes = Buffer.from(await (await f.get(video)).arrayBuffer())
    assert.deepEqual(
      await withFile('default.ts', bytes, aacUnits),
      await withFile('portuguese.ts', media.audio[1].segments[0], aacUnits),
    )
    await f.finish()
  })
})

test('incompatible, private, relabelled or unreadable companions never publish a partial group', async (t) => {
  for (const variant of [
    'clock',
    'private',
    'declared-channels',
    'declared-language',
    'key',
    'unreadable',
  ] as const)
    await t.test(variant, async (t) => {
      const f = await audioFixture(t, media, {
        arrange: (p) => {
          if (variant === 'clock') p[2].state.content = () => media.audio[1].segments[1]
          if (variant === 'private') p[2].state.headers = { 'Cache-Control': 'private' }
          if (variant === 'declared-channels')
            p[0].state.masterText = p[0].state.masterText!.replaceAll(
              'CHANNELS="1"',
              'CHANNELS="2"',
            )
          if (variant === 'declared-language')
            p[0].state.masterText = p[0].state.masterText!.replace('LANGUAGE="en"', 'LANGUAGE="fr"')
          if (variant === 'key')
            p[2].state.playlist = (text) =>
              text.replace('#EXTINF:', '#EXT-X-KEY:METHOD=AES-128,URI="/never-read-key"\n#EXTINF:')
          if (variant === 'unreadable')
            p[2].state.segment = (_n, _req, response) => {
              response.writeHead(503)
              response.end()
              return true
            }
        },
      })
      await f.until(() => !f.archive().active, 'whole audio group refuses')
      assert.equal(
        f.archive().state,
        ['clock', 'unreadable'].includes(variant) ? 'interrupted' : 'refused',
      )
      assert.equal(f.archive().bounds(), null)
      assert.notEqual(
        (await f.get(`tv/timeshift/${f.lease.id}`, 'POST', { oldest: true })).status,
        200,
      )
      assert.doesNotMatch(f.archive().message ?? '', /127\.0\.0\.1|public-/)
      if (variant === 'unreadable') {
        assert.equal(f.archive().state, 'interrupted')
        assert.match(f.archive().message!, /could not be read/)
      }
      if (variant === 'key')
        assert.equal(
          [...f.providers[2].state.hits.keys()].some((k) => k.includes('never-read-key')),
          false,
        )
      await f.finish()
    })
})

test('a held audio body is cancelled on restriction and cannot be revived through an old view', async (t) => {
  const f = await audioFixture(t, media)
  for (let n = 0; n <= 5; n++) await f.advance(n)
  const view = await f.json(`tv/timeshift/${f.lease.id}`, 'POST', { oldest: true })
  let held = false,
    closed = false
  f.providers[2].state.segment = (n, _req, response, body) => {
    if (n !== 6) return false
    held = true
    response.on('close', () => {
      closed = true
    })
    response.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': body.length })
    response.write(body.subarray(0, 188))
    return true
  }
  for (const p of f.providers) p.state.frozen = 6
  await f.until(() => held, 'external audio read held')
  f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.owner.id)
  await f.until(() => closed && !f.archive().active, 'all reads cancelled')
  assert.equal(f.archive().state, 'stopped')
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner.id)
  assert.notEqual((await f.get(view.streamUrl)).status, 200)
  await f.finish()
})

test('the audio master accepts only its exact bounded topology and RFC default flags', () => {
  const make = (tags: string, variant = 'AUDIO="a"') =>
    '#EXTM3U\n' +
    tags +
    `#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=160x120,${variant}\nv.m3u8\n`
  const a = '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="A",URI="a.m3u8"\n',
    b = '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="B",URI="b.m3u8"\n'
  assert.equal(
    parseProviderAudioMaster(make(a + b), 'https://fixture.invalid/root').tracks.length,
    2,
  )
  assert.equal(
    parseProviderAudioMaster(
      make(a.replace('URI=', 'DEFAULT=YES,URI=') + b),
      'https://fixture.invalid/root',
    ).tracks[0].declared.get('DEFAULT'),
    'YES',
  )
  for (const text of [
    make(a),
    make(a + b + b.replace('NAME="B"', 'NAME="C"')),
    make(a + b.replace('b.m3u8', 'a.m3u8')),
    make(a + b.replace('TYPE=AUDIO', 'TYPE=SUBTITLES')),
    make(a + b, 'AUDIO="other"'),
    make(a + b.replace('NAME="B"', 'NAME="A"')),
    make(a + b.replace('URI="b.m3u8"', 'URI="file:///etc/passwd"')),
    make(a.replace('URI=', 'DEFAULT=YES,AUTOSELECT=NO,URI=') + b),
    make(a + b.replace('URI=', 'CODECS="mp4a.40.2",URI=')),
  ])
    assert.throws(() => parseProviderAudioMaster(text, 'https://fixture.invalid/root'))
})

test('external audio topology and transport discontinuities stay bound to the tuned source', async (t) => {
  for (const change of ['master', 'unlabelled-epoch'] as const)
    await t.test(change, async (t) => {
      const f = await audioFixture(t, media)
      for (let n = 0; n <= 5; n++) await f.advance(n)
      const view = await f.json(`tv/timeshift/${f.lease.id}`, 'POST', { oldest: true })
      if (change === 'master') {
        f.providers[0].state.masterText = f.providers[0].state.masterText!.replace(
          'Portuguese',
          'Changed track',
        )
      } else {
        const altered = Buffer.from(media.audio[1].segments[6])
        let changed = false
        for (let at = 0; at < altered.length; at += 188)
          if (
            (altered.readUInt16BE(at + 1) & 0x1fff) === 256 &&
            altered[at + 1] & 0x40 &&
            altered[at + 3] & 0x20 &&
            altered[at + 4]
          ) {
            altered[at + 5] |= 0x80
            changed = true
            break
          }
        assert.equal(changed, true, 'fixture inserts a real TS discontinuity indicator')
        f.providers[2].state.content = (n) => (n === 6 ? altered : media.audio[1].segments[n])
        for (const p of f.providers) p.state.frozen = 6
      }
      await f.until(() => !f.archive().active, 'changed group stops completely')
      if (change === 'master') assert.match(f.archive().message!, /changed/)
      else assert.match(f.archive().message!, /external audio/)
      assert.notEqual((await f.get(view.streamUrl)).status, 200)
      await f.finish()
    })
})

test('regional HLS language labels agree with their primary ISO transport language and stay intact', async (t) => {
  const f = await audioFixture(t, media, {
    arrange: (p) => {
      p[0].state.masterText = p[0].state
        .masterText!.replace('LANGUAGE="en"', 'LANGUAGE="en-US"')
        .replace('LANGUAGE="pt"', 'LANGUAGE="pt-PT"')
    },
  })
  for (let n = 0; n <= 5; n++) await f.advance(n)
  const view = await f.json(`tv/timeshift/${f.lease.id}`, 'POST', { oldest: true })
  const master = await (await f.get(view.streamUrl)).text()
  assert.match(master, /LANGUAGE="en-US"/)
  assert.match(master, /LANGUAGE="pt-PT"/)
  await f.finish()
})
