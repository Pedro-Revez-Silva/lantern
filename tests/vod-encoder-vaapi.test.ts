/**
 * Real VAAPI acceptance through the production handler. Opt-in, because it
 * needs a working DRM render node and FFmpeg h264_vaapi:
 *
 *   LANTERN_TEST_VAAPI_DEVICE=/dev/dri/renderD128 \
 *     node --experimental-strip-types --test tests/vod-encoder-vaapi.test.ts
 *
 * Without the variable every test is reported as skipped, never as passed.
 * Each segment is decoded back: picture size, profile/level, cadence, frame
 * count, MPEG-TS timeline, the selected audio track's tone, and the encoder's
 * own identity in the H.264 stream (VAAPI vs. x264).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectProfile } from '../src/server/domain.ts'
import { playbackStats, withProcessingSlot } from '../src/server/playback.ts'
import { encoderFixture, madeBy, probeSegment } from './helpers/vod-encoder.ts'
import { frameCount, tone } from './helpers/pgs-fixture.ts'
import { avcCodec, extradataBytes } from '../src/server/tv-remux.ts'

const device = process.env.LANTERN_TEST_VAAPI_DEVICE
const skip = device ? false : 'Set LANTERN_TEST_VAAPI_DEVICE to a render node to run.'
const hardware = { vodEncoder: 'vaapi', vaapiDevice: device }
const until = async (check: () => boolean, what: string) => {
  const end = Date.now() + 20000
  while (!check()) {
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

test(
  'VAAPI Auto segments decode with the selected audio, exact timeline, levels and caps',
  { skip, timeout: 180000 },
  async (t) => {
    const f = await encoderFixture(t, hardware)
    const check = await f.json('manage/encoder/check', 'POST')
    assert.equal(check.status, 200)
    assert.equal(check.body.vaapi.state, 'available', JSON.stringify(check.body))
    assert.equal(check.body.vaapi.failure, null)

    const session = await f.json('playback', 'POST', {
      fileId: 'film',
      mode: 'auto',
      audioTrack: 2,
    })
    assert.equal(session.status, 200, JSON.stringify(session.body))
    assert.equal(session.body.selectedAudio, 2)
    assert.deepEqual(
      session.body.levels.map((l: { height: number }) => l.height),
      [144, 240, 360, 480, 720],
    )
    const master = (await f.resource(session.body.id, 'master.m3u8')).bytes.toString()
    const offered = session.body.capabilities.levels as { id: string; videoCodec: string }[]
    const codec = offered.find((l) => l.id === '720')!.videoCodec
    assert.match(codec, /^avc1\.64[0-9a-f]{2}1f$/)
    assert.ok(master.includes(`RESOLUTION=1280x720,FRAME-RATE=24.000,CODECS="${codec},mp4a.40.2"`))
    const playlist = (await f.resource(session.body.id, 'level/720.m3u8')).bytes.toString()
    assert.match(playlist, /#EXTINF:8\.000000,\n\.\.\/segment\/720\/0\.ts/)
    assert.match(playlist, /#EXTINF:2\.000000,\n\.\.\/segment\/720\/1\.ts/)

    const renders = playbackStats(f.store).renders
    for (const [height, width, index, frames] of [
      [720, 1280, 0, 192],
      [360, 640, 1, 48],
      [144, 256, 0, 192],
    ]) {
      const segment = await f.resource(session.body.id, `segment/${height}/${index}.ts`)
      assert.equal(segment.status, 200, segment.bytes.toString().slice(0, 200))
      assert.equal(segment.bytes[0], 0x47)
      assert.deepEqual(madeBy(segment.bytes), { vaapi: true, x264: false }, 'hardware encoder')
      const path = await f.save(`vaapi-${height}-${index}.ts`, segment.bytes)
      const { video, audio } = await probeSegment(path)
      assert.equal(
        avcCodec(extradataBytes(video.extradata)),
        offered.find((l) => l.id === String(height))!.videoCodec,
        'browser offer matches the actual SPS, including constraint flags',
      )
      assert.equal(video.codec_name, 'h264')
      assert.equal(video.profile, 'High')
      assert.equal(Number(video.width), width)
      assert.equal(Number(video.height), height)
      assert.equal(Number(video.level), height <= 720 ? 31 : 40)
      assert.equal(video.r_frame_rate, '24/1')
      assert.ok(
        Math.abs(Number(video.start_time) - (index * 8 + 1.4)) < 0.05,
        `${video.start_time}`,
      )
      assert.equal(audio?.codec_name, 'aac')
      assert.equal(Number(audio?.sample_rate), 48000)
      assert.equal(Number(audio?.channels), 2)
      assert.ok(Math.abs(Number(audio?.start_time) - (index * 8 + 1.4)) < 0.05)
      assert.equal(await frameCount(segment.bytes), frames, 'every frame decodes')
      const hz = await tone(segment.bytes)
      // Zero-crossing estimate; ±10% still excludes the 440 Hz English track.
      assert.ok(Math.abs(hz - 880) < 88, `selected Portuguese track, measured ${hz} Hz`)
      t.diagnostic(
        `${height}p #${index}: ${frames} frames, ${hz.toFixed(1)} Hz, start ${video.start_time}`,
      )
    }
    assert.equal(playbackStats(f.store).renders, renders + 3)
    const repeat = await f.resource(session.body.id, 'segment/720/0.ts')
    assert.equal(repeat.status, 200)
    assert.equal(playbackStats(f.store).renders, renders + 3, 'a repeat is a cache hit')
    const status = (await f.json('manage/encoder')).body.vaapi
    assert.equal(status.renders, 3)
    assert.equal(status.failures, 0)
    assert.equal(status.device, device)

    // A profile cap bounds hardware Auto exactly as it bounds software.
    const capped = await f.json('playback', 'POST', { fileId: 'film', mode: 'auto', cap: 360 })
    assert.deepEqual(
      capped.body.levels.map((l: { height: number }) => l.height),
      [144, 240, 360],
    )
    const cappedMaster = (await f.resource(capped.body.id, 'master.m3u8')).bytes.toString()
    assert.equal(/RESOLUTION=(?:854x480|1280x720)/.test(cappedMaster), false)
    assert.equal((await f.resource(capped.body.id, 'segment/720/0.ts')).status, 404)
  },
)

test(
  'hardware and software outputs never share derived-cache entries',
  { skip, timeout: 180000 },
  async (t) => {
    const f = await encoderFixture(t, hardware)
    const bindings: string[] = []
    const open = async () => {
      const dto = (
        await f.json('playback', 'POST', { fileId: 'film', mode: 'auto', audioTrack: 1 })
      ).body
      bindings.push(dto.capabilities.binding)
      return dto.id
    }
    const segment = async (session: string) => {
      const before = playbackStats(f.store).renders
      const result = await f.resource(session, 'segment/240/1.ts')
      assert.equal(result.status, 200)
      return { by: madeBy(result.bytes), rendered: playbackStats(f.store).renders - before }
    }
    const hardwareSession = await open()
    assert.deepEqual(await segment(hardwareSession), {
      by: { vaapi: true, x264: false },
      rendered: 1,
    })
    delete f.store.options.vodEncoder
    const softwareSession = await open()
    // Same source, audio, level and chunk: still a separate software render.
    assert.deepEqual(await segment(softwareSession), {
      by: { vaapi: false, x264: true },
      rendered: 1,
    })
    assert.deepEqual(await segment(softwareSession), {
      by: { vaapi: false, x264: true },
      rendered: 0,
    })
    f.store.options.vodEncoder = 'vaapi'
    const second = await open()
    assert.notEqual(bindings[0], bindings[1], 'a decoder observation cannot cross encoder backends')
    assert.equal(bindings[0], bindings[2], 'the same source/backend scope survives a reopen')
    assert.deepEqual(await segment(second), { by: { vaapi: true, x264: false }, rendered: 0 })
    // The older software session refuses rather than switch to the hardware output.
    assert.equal((await f.resource(softwareSession, 'segment/240/1.ts')).status, 409)
  },
)

test(
  'HDR and burned-in captions stay on software even with working VAAPI',
  { skip, timeout: 180000 },
  async (t) => {
    const f = await encoderFixture(t, { ...hardware, hdr: true, pgs: true })
    const hdr = await f.json('playback', 'POST', { fileId: 'hdr', mode: 'auto' })
    assert.equal(hdr.status, 200)
    const tone = await f.resource(hdr.body.id, 'segment/180/0.ts')
    assert.equal(tone.status, 200, tone.bytes.toString().slice(0, 200))
    assert.deepEqual(madeBy(tone.bytes), { vaapi: false, x264: true })
    const pgs = await f.json('playback', 'POST', {
      fileId: 'pgs',
      mode: 'auto',
      burnInSubtitleTrack: 3,
    })
    assert.equal(pgs.status, 200)
    const caption = await f.resource(pgs.body.id, 'segment/360/0.ts')
    assert.equal(caption.status, 200)
    assert.deepEqual(madeBy(caption.bytes), { vaapi: false, x264: true })
    // No hardware check was needed for either.
    assert.equal((await f.json('manage/encoder')).body.vaapi.state, 'unchecked')
    // The same captioned file without captions does use hardware.
    const off = await f.json('playback', 'POST', { fileId: 'pgs', mode: 'auto' })
    assert.equal(off.status, 200)
    const plain = await f.resource(off.body.id, 'segment/360/0.ts')
    assert.deepEqual(madeBy(plain.bytes), { vaapi: true, x264: false })
  },
)

test(
  'a start that waited through a profile switch is refused after its real check',
  { skip, timeout: 120000 },
  async (t) => {
    const f = await encoderFixture(t, { ...hardware, playbackConcurrency: 1 })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const held = withProcessingSlot(f.store, () => gate)
    await until(() => playbackStats(f.store).active === 1, 'held slot')
    // The probe and then the hardware check both wait for the held slot.
    const start = f.json('playback', 'POST', { fileId: 'film', mode: 'auto' })
    await until(() => playbackStats(f.store).queued === 1, 'queued start')
    await selectProfile(f.store, f.device, 'enc-child')
    release()
    await held
    const result = await start
    assert.equal(result.status, 409)
    assert.match(result.body.error, /active profile changed/)
    await selectProfile(f.store, f.device, f.owner.id)
    // The check itself ran and is reusable; only the stale start was refused.
    assert.equal((await f.json('manage/encoder')).body.vaapi.state, 'available')
  },
)
