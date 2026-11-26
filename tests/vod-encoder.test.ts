/**
 * Encoder selection through the production handler and SQLite store. Portable:
 * no GPU is needed. The configured render node below never exists, so VAAPI is
 * exercised as an explicit, visible configuration failure. Real hardware
 * output is covered by tests/vod-encoder-vaapi.test.ts.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { utimes, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { selectProfile } from '../src/server/domain.ts'
import {
  playbackInvolves,
  playbackStats,
  stopPlayback,
  withProcessingSlot,
} from '../src/server/playback.ts'
import {
  DEVICE_SETTING_MESSAGE,
  ENCODER_CHANGED,
  ENCODER_SETTING_MESSAGE,
  VAAPI_UNAVAILABLE,
  encoderFor,
  sameEncoder,
  vodEncoderConfig,
} from '../src/server/vod-encoder.ts'
import { SOFTWARE_ONLY, VAAPI_FAILURES } from '../src/lib/vod-encoder.ts'
import { encoderFixture } from './helpers/vod-encoder.ts'

const MISSING = '/dev/dri/renderD9999'
const until = async (check: () => boolean, what: string) => {
  const end = Date.now() + 15000
  while (!check()) {
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('the setting parses strictly: software by default, vaapi only on a render node', () => {
  const config = (options: Record<string, string | undefined>) =>
    vodEncoderConfig({ options } as never)
  assert.deepEqual(config({}), { backend: 'software' })
  assert.deepEqual(config({ vodEncoder: ' software ' }), { backend: 'software' })
  assert.deepEqual(config({ vodEncoder: '' }), { backend: 'software' })
  assert.deepEqual(config({ vodEncoder: 'vaapi' }), {
    backend: 'vaapi',
    device: '/dev/dri/renderD128',
  })
  assert.deepEqual(config({ vodEncoder: 'vaapi', vaapiDevice: '/dev/dri/renderD129' }), {
    backend: 'vaapi',
    device: '/dev/dri/renderD129',
  })
  for (const value of ['VAAPI', 'qsv', 'nvenc', 'auto', 'hardware'])
    assert.deepEqual(config({ vodEncoder: value }), {
      backend: 'invalid',
      error: ENCODER_SETTING_MESSAGE,
    })
  for (const device of ['/dev/dri/card1', 'renderD128', '/dev/dri/../dri/renderD128', '/tmp/x'])
    assert.deepEqual(config({ vodEncoder: 'vaapi', vaapiDevice: device }), {
      backend: 'invalid',
      error: DEVICE_SETTING_MESSAGE,
    })
  // HDR, burned captions and reviewed ranges never select hardware.
  const store = { options: { vodEncoder: 'vaapi' } } as never
  const sdr = { hdr: false, burnIn: false, segment: false }
  assert.equal(encoderFor(store, sdr).backend, 'vaapi')
  assert.deepEqual(encoderFor(store, { ...sdr, hdr: true }), { backend: 'software', reason: 'hdr' })
  assert.deepEqual(encoderFor(store, { ...sdr, burnIn: true, hdr: true }), {
    backend: 'software',
    reason: 'burn-in',
  })
  assert.deepEqual(encoderFor(store, { ...sdr, segment: true }), {
    backend: 'software',
    reason: 'range',
  })
  assert.deepEqual(
    SOFTWARE_ONLY.map((r) => r.id),
    ['hdr', 'burn-in', 'range', 'parts'],
  )
  assert.deepEqual(encoderFor(store, { ...sdr, segment: false, parts: true }), {
    backend: 'software',
    reason: 'parts',
  })
  assert.ok(
    sameEncoder({ backend: 'software', reason: 'hdr' }, { backend: 'software', reason: null }),
  )
  assert.ok(
    !sameEncoder({ backend: 'software', reason: null }, { backend: 'vaapi', device: MISSING }),
  )
  assert.ok(
    !sameEncoder(
      { backend: 'vaapi', device: '/dev/dri/renderD128' },
      { backend: 'vaapi', device: '/dev/dri/renderD129' },
    ),
  )
})

test('default software Auto builds once, reuses its cached bytes and reports administrator status', async (t) => {
  const f = await encoderFixture(t)
  const status = await f.json('manage/encoder')
  assert.equal(status.status, 200)
  assert.deepEqual(status.body, {
    configured: 'software',
    error: null,
    vaapi: null,
    softwareOnly: SOFTWARE_ONLY,
  })
  // Only the household owner sees encoder status, and no check runs for software.
  await selectProfile(f.store, f.device, 'enc-child')
  const child = await f.json('manage/encoder', 'GET', undefined, 'enc-child')
  assert.equal(child.status, 403)
  assert.match(child.body.error, /household owner/)
  await selectProfile(f.store, f.device, f.owner.id)
  const check = await f.json('manage/encoder/check', 'POST')
  assert.equal(check.status, 409)
  assert.match(check.body.error, /not configured/)

  const session = await f.json('playback', 'POST', { fileId: 'film', mode: 'auto', audioTrack: 2 })
  assert.equal(session.status, 200)
  const segment = await f.resource(session.body.id, 'segment/144/0.ts')
  assert.equal(segment.status, 200)
  assert.equal(segment.bytes[0], 0x47)
  // Whole-file timing has its own revised identity; selecting software still
  // builds once and reuses those exact bytes without a hardware substitution.
  const cached = (await readdir(join(f.root, 'cache'))).filter((name) => name.endsWith('.ts'))
  assert.equal(cached.length, 1)
  assert.deepEqual(await readFile(join(f.root, 'cache', cached[0])), segment.bytes)
  const repeat = await f.resource(session.body.id, 'segment/144/0.ts')
  assert.equal(repeat.status, 200)
  assert.deepEqual(repeat.bytes, segment.bytes)
})

test('an invalid setting refuses Auto visibly while Original and Remux still play', async (t) => {
  const f = await encoderFixture(t, { vodEncoder: 'nvenc' })
  const status = await f.json('manage/encoder')
  assert.equal(status.body.configured, 'invalid')
  assert.equal(status.body.error, ENCODER_SETTING_MESSAGE)
  assert.equal(status.body.vaapi, null)
  const auto = await f.json('playback', 'POST', { fileId: 'film', mode: 'auto' })
  assert.equal(auto.status, 503)
  assert.match(auto.body.error, /video encoder setting is invalid/)
  assert.equal(auto.body.error.includes('LANTERN_'), false, 'no setting names for viewers')
  for (const mode of ['direct', 'remux']) {
    const session = await f.json('playback', 'POST', { fileId: 'film', mode })
    assert.equal(session.status, 200, mode)
  }
  f.store.options.vodEncoder = 'vaapi'
  f.store.options.vaapiDevice = '/dev/dri/card1'
  assert.equal((await f.json('manage/encoder')).body.error, DEVICE_SETTING_MESSAGE)
  assert.equal((await f.json('playback', 'POST', { fileId: 'film', mode: 'auto' })).status, 503)
})

test('an unavailable configured device refuses SDR Auto without software substitution; HDR and captions stay software', async (t) => {
  const f = await encoderFixture(t, {
    vodEncoder: 'vaapi',
    vaapiDevice: MISSING,
    hdr: true,
    pgs: true,
  })
  const before = await f.json('manage/encoder')
  assert.equal(before.body.configured, 'vaapi')
  assert.deepEqual(
    { state: before.body.vaapi.state, checkedAt: before.body.vaapi.checkedAt },
    { state: 'unchecked', checkedAt: null },
    'reading status never starts a check',
  )
  // Media that never uses hardware does not even wait for a check.
  const hdr = await f.json('playback', 'POST', { fileId: 'hdr', mode: 'auto' })
  assert.equal(hdr.status, 200, JSON.stringify(hdr.body))
  assert.equal(hdr.body.hdr, true)
  const pgs = await f.json('playback', 'POST', {
    fileId: 'pgs',
    mode: 'auto',
    burnInSubtitleTrack: 3,
  })
  assert.equal(pgs.status, 200, JSON.stringify(pgs.body))
  const caption = await f.resource(pgs.body.id, 'segment/360/0.ts')
  assert.equal(caption.status, 200)
  assert.equal((await f.json('manage/encoder')).body.vaapi.state, 'unchecked')

  const renders = playbackStats(f.store).renders
  const refused = await f.json('playback', 'POST', { fileId: 'film', mode: 'auto' })
  assert.equal(refused.status, 503)
  assert.equal(refused.body.error, VAAPI_UNAVAILABLE)
  assert.equal(refused.body.error.includes(MISSING), false, 'no device path for viewers')
  assert.equal(playbackStats(f.store).renders, renders, 'nothing was rendered in software')
  const failed = (await f.json('manage/encoder')).body.vaapi
  assert.equal(failed.state, 'unavailable')
  assert.equal(failed.failure, 'device-missing')
  assert.equal(failed.device, MISSING)
  assert.ok(failed.checkedAt > 0)
  assert.equal(
    Object.keys(failed).sort().join(),
    'checkedAt,device,failure,failures,lastFailureAt,renders,state',
  )
  assert.ok(VAAPI_FAILURES[failed.failure as keyof typeof VAAPI_FAILURES])
  // A recent failure is reused rather than re-running a check for every viewer.
  await new Promise((r) => setTimeout(r, 5))
  assert.equal((await f.json('playback', 'POST', { fileId: 'film', mode: 'auto' })).status, 503)
  assert.equal((await f.json('manage/encoder')).body.vaapi.checkedAt, failed.checkedAt)
  // The administrator can force a new check; it reports the same fixed cause.
  const forced = await f.json('manage/encoder/check', 'POST')
  assert.equal(forced.status, 200)
  assert.equal(forced.body.vaapi.failure, 'device-missing')
  assert.ok(forced.body.vaapi.checkedAt > failed.checkedAt)
  await selectProfile(f.store, f.device, 'enc-child')
  assert.equal((await f.json('manage/encoder/check', 'POST', {}, 'enc-child')).status, 403)
  // Original and Remux are unaffected by the hardware setting.
  for (const mode of ['direct', 'remux'])
    assert.equal(
      (await f.json('playback', 'POST', { fileId: 'film', mode }, 'enc-child')).status,
      200,
      mode,
    )
})

test('a start waiting for its hardware check re-verifies profile and source before the device result', async (t) => {
  const f = await encoderFixture(t, {
    vodEncoder: 'vaapi',
    vaapiDevice: MISSING,
    playbackConcurrency: 1,
  })
  // Probe once, so the next start waits only for the hardware check's slot.
  const probed = await f.json('playback', 'POST', { fileId: 'film', mode: 'direct' })
  assert.equal(probed.status, 200)
  stopPlayback(f.store, f.owner, f.device, probed.body.id)
  const hold = async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const held = withProcessingSlot(f.store, () => gate)
    await until(() => playbackStats(f.store).active === 1, 'held slot')
    return { release, held }
  }
  let slot = await hold()
  const switched = f.json('playback', 'POST', { fileId: 'film', mode: 'auto' })
  await until(() => playbackStats(f.store).queued === 1, 'queued check')
  await selectProfile(f.store, f.device, 'enc-child')
  slot.release()
  await slot.held
  const afterSwitch = await switched
  assert.equal(afterSwitch.status, 409)
  assert.match(afterSwitch.body.error, /active profile changed/)

  await selectProfile(f.store, f.device, f.owner.id)
  slot = await hold()
  const changed = f.json('manage/encoder/check', 'POST')
  await until(() => playbackStats(f.store).queued === 1, 'queued forced check')
  const pending = f.json('playback', 'POST', { fileId: 'film', mode: 'auto' })
  // Its source identity is taken before it joins the running check.
  await until(() => playbackInvolves(f.store, () => true), 'registered start')
  const later = new Date(Date.now() + 5000)
  await utimes(f.film, later, later)
  slot.release()
  await slot.held
  assert.equal((await changed).status, 200)
  const afterSource = await pending
  assert.equal(afterSource.status, 409, JSON.stringify(afterSource.body))
  assert.match(afterSource.body.error, /source changed/)
})

test('a session never changes backend: setting changes end it instead of mixing encoders', async (t) => {
  const f = await encoderFixture(t)
  const session = await f.json('playback', 'POST', { fileId: 'film', mode: 'auto' })
  assert.equal(session.status, 200)
  const renders = playbackStats(f.store).renders
  f.store.options.vodEncoder = 'vaapi'
  f.store.options.vaapiDevice = MISSING
  const changed = await f.resource(session.body.id, 'segment/144/0.ts')
  assert.equal(changed.status, 409)
  assert.equal(JSON.parse(changed.bytes.toString()).error, ENCODER_CHANGED)
  f.store.options.vodEncoder = 'qsv'
  const invalid = await f.resource(session.body.id, 'segment/144/0.ts')
  assert.equal(invalid.status, 503)
  assert.equal(playbackStats(f.store).renders, renders, 'no encode under a changed setting')
  delete f.store.options.vodEncoder
  const restored = await f.resource(session.body.id, 'segment/144/0.ts')
  assert.equal(restored.status, 200)
  assert.equal(playbackStats(f.store).renders, renders + 1)
})
