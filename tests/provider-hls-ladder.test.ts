import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { encodeRamp, frameIds, type Encoded } from './helpers/provider-hls-timeshift.ts'
import { ladderFixture } from './helpers/provider-hls-ladder.ts'
import { encodeFmp4, aacUnits, withFile, type Fmp4Media } from './helpers/provider-fmp4.ts'
import { encryptResource, publicIv, publicKey } from './helpers/provider-fmp4-aes.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import {
  parseProviderMaster,
  parseProviderVariants,
  providerReservation,
} from '../src/server/provider-hls-timeshift.ts'
import { ProviderCohort, type ProviderAlignment } from '../src/server/provider-hls-ladder.ts'

let media: Encoded[]
before(async () => {
  media = []
  for (const size of ['160x120', '320x240'])
    media.push(await encodeRamp({ seconds: 30, frameIds: true, size }))
})
const urls = (text: string) => text.split('\n').filter((line) => line.startsWith('/api/'))

test('two aligned variants produce one bounded snapshot ladder with exact pictures in every rendition', async (t) => {
  const s = await ladderFixture(t, media)
  for (let n = 0; n <= 8; n++) await s.advance(n)
  const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
  const master = await (await s.get(view.streamUrl)).text()
  const variants = urls(master)
  assert.equal(variants.length, 2)
  assert.doesNotMatch(master, /127\.0\.0\.1|public-root/)
  const received: { file: string; frames: number[] }[] = []
  for (let i = 0; i < variants.length; i++) {
    const list = await (await s.get(variants[i])).text()
    const segments = urls(list)
    assert.equal(segments.length, 9)
    for (let n = 0; n < segments.length; n++) {
      const response = await s.get(segments[n])
      assert.equal(response.status, 200)
      const file = join(s.root, `r${i}-${n}.ts`)
      const bytes = Buffer.from(await response.arrayBuffer())
      assert.deepEqual(
        bytes,
        media[i].segments[n],
        'unreordered TS stays byte-identical, including AAC',
      )
      await writeFile(file, bytes)
      received.push({ file, frames: Array.from({ length: 25 }, (_, k) => n * 25 + k) })
    }
  }
  const capped = new URL(view.streamUrl, 'http://fixture')
  capped.searchParams.set('cap', '144')
  const limited = await s.get(capped.pathname + capped.search)
  assert.equal(limited.status, 200)
  assert.equal(urls(await limited.text()).length, 1)
  assert.equal((await s.get(variants[1] + '&cap=144')).status, 403)
  for (let n = 9; n <= 13; n++) await s.advance(n)
  const next = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { at: view.end })
  assert.equal(next.position, view.end, 'one common exact continuation point')
  await s.finish()
  for (const { file, frames } of received) assert.deepEqual(await frameIds(file), frames)
})

test('original master topology is bounded before quality caps, allocations or provider reads', async (t) => {
  const text = (count: number) =>
    '#EXTM3U\n' +
    Array.from(
      { length: count },
      (_, i) => `#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=${160 * (i + 1)}x120\nv${i}.m3u8\n`,
    ).join('')
  assert.equal(parseProviderVariants(text(3), 'https://fixture.invalid/master.m3u8').length, 3)
  assert.throws(
    () => parseProviderVariants(text(4), 'https://fixture.invalid/master.m3u8'),
    /several versions/,
  )
  assert.throws(
    () =>
      parseProviderVariants(
        text(2).replace('v1.m3u8', 'v0.m3u8'),
        'https://fixture.invalid/master.m3u8',
      ),
    /several versions/,
  )
  assert.throws(
    () =>
      parseProviderVariants(
        text(2).replace('BANDWIDTH=500000', 'BANDWIDTH=500000,AUDIO="a"'),
        'https://fixture.invalid/master.m3u8',
      ),
    /renditions/,
  )
  assert.throws(
    () => parseProviderMaster(text(2), 'https://fixture.invalid/master.m3u8'),
    /several versions/,
    'strict single-member API retained',
  )
  const s = await ladderFixture(t, media, { cacheMb: 256 })
  assert.equal(s.archive()!.state, 'capacity')
  assert.equal(s.archive()!.reservation, 2 * providerReservation(60))
  assert.equal(liveManager(s.store).cache!.reservedBytes, 0)
  assert.ok(s.providers.every((p) => p.state.segmentRequests.length === 0))
  await s.finish()
})

test('startup waits for a common live head instead of aligning unrelated local zeroes', async (t) => {
  const s = await ladderFixture(t, media, {
    arrange: (p) => {
      p[1].state.frozen = 1
    },
  })
  await s.until(
    () => s.providers.every((p) => p.state.hits.has('/live/index.m3u8')),
    'both initial playlists read',
  )
  s.providers[0].state.frozen = 1
  await s.until(
    () => s.providers.every((p) => p.state.segmentRequests.includes(1)),
    'same latest head acquired',
  )
  for (let n = 2; n <= 7; n++) await s.advance(n)
  assert.ok(
    s.providers.every((p) => !p.state.segmentRequests.includes(0)),
    'no pre-tune history',
  )
  const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
  const master = await (await s.get(view.streamUrl)).text()
  for (const variant of urls(master)) {
    const first = urls(await (await s.get(variant)).text())[0]
    const path = join(s.root, `head-${urls(master).indexOf(variant)}.ts`)
    await writeFile(path, Buffer.from(await (await s.get(first)).arrayBuffer()))
    assert.deepEqual(
      await frameIds(path),
      Array.from({ length: 25 }, (_, n) => n + 25),
    )
  }
  await s.finish()
})

test('a source clock mismatch refuses the entire ladder before publishing any rendition', async (t) => {
  const shifted = await encodeRamp({ seconds: 10, frameIds: true, size: '320x240', tsOffset: 0.5 })
  const s = await ladderFixture(t, [media[0], shifted])
  await s.until(() => !!s.archive() && !s.archive()!.active, 'clock mismatch refused')
  assert.match(s.archive()!.message!, /aligned video and audio/)
  assert.equal(s.archive()!.diagnostics.entries, 0)
  assert.equal((await s.get(s.lease.streamUrl)).status, 200, 'ordinary live remains available')
  await s.finish()
})

test('B-frame fMP4 variants preserve their source pictures and AAC on the same snapshot clock', async (t) => {
  const fragmented: Fmp4Media[] = []
  for (const size of ['160x120', '320x240'])
    fragmented.push(await encodeFmp4({ seconds: 25, size, bframes: 2 }))
  let keyReads = 0
  const s = await ladderFixture(t, fragmented, {
    fmp4: true,
    lookahead: true,
    arrange(providers) {
      const p = providers[1] as Awaited<
        ReturnType<typeof import('./helpers/provider-fmp4.ts').fmp4Provider>
      >
      p.fmp4.playlist = (text) =>
        text
          .replace(
            /^#EXT-X-MAP:/m,
            `#EXT-X-KEY:METHOD=AES-128,URI="/map-key",IV=0x${publicIv('map', 0).toString('hex')}\n#EXT-X-MAP:`,
          )
          .replace(/(#EXTINF:[^\n]+\n\/seg\/(\d+)\.ts[^\n]*\n)/g, (block, _all, digits) => {
            const n = Number(digits)
            return `#EXT-X-KEY:METHOD=AES-128,URI="/media-key/${n}",IV=0x${publicIv('media', n).toString('hex')}\n${block}`
          })
      p.state.content = (n) => encryptResource(fragmented[1].segments[n], 'media', n)
      p.fmp4.mapHook = (_name, _req, res, bytes) => {
        res.writeHead(200, { 'Content-Type': 'video/mp4' })
        res.end(encryptResource(bytes, 'map', 0))
        return true
      }
      const original = p.state.resource!
      p.state.resource = (req, res) => {
        const path = new URL(req.url!, p.origin).pathname
        const match = /^\/media-key\/(\d+)$/.exec(path)
        if (path !== '/map-key' && !match) return original(req, res)
        keyReads++
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(path === '/map-key' ? publicKey('map', 0) : publicKey('media', Number(match![1])))
        return true
      }
    },
  })
  for (let n = 0; n <= 9; n++) await s.advance(n)
  const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
  assert.equal(view.presentationDelay, 0.04)
  const master = await (await s.get(view.streamUrl)).text()
  for (let i = 0; i < 2; i++) {
    const list = await (await s.get(urls(master)[i])).text()
    const parts: Buffer[] = []
    for (const url of urls(list)) parts.push(Buffer.from(await (await s.get(url)).arrayBuffer()))
    const path = join(s.root, `fmp4-r${i}.ts`)
    await writeFile(path, Buffer.concat(parts))
    assert.deepEqual(
      await frameIds(path),
      Array.from({ length: parts.length * 25 }, (_, n) => n),
    )
    const audio = await aacUnits(path)
    const source = await withFile(
      'ladder-source.mp4',
      Buffer.concat([fragmented[i].init, ...fragmented[i].segments]),
      aacUnits,
    )
    const at = source.indexOf(audio[0])
    assert.ok(at >= 0)
    assert.deepEqual(audio, source.slice(at, at + audio.length))
  }
  assert.equal(keyReads, 20, 'map and media keys are read afresh for every admitted segment')
  await s.finish()
})

test('three aligned variants reserve every rendition and decode the maximum admitted ladder', async (t) => {
  const third = await encodeRamp({ seconds: 20, size: '480x360', frameIds: true })
  const s = await ladderFixture(t, [...media, third])
  for (let n = 0; n <= 6; n++) await s.advance(n)
  assert.equal(s.archive()!.reservation, 3 * providerReservation(60))
  const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
  const variants = urls(await (await s.get(view.streamUrl)).text())
  assert.equal(variants.length, 3)
  for (let i = 0; i < 3; i++) {
    const segments = urls(await (await s.get(variants[i])).text())
    assert.equal(segments.length, 7)
    for (const n of [0, 6]) {
      const path = join(s.root, `max-${i}-${n}.ts`)
      await writeFile(path, Buffer.from(await (await s.get(segments[n])).arrayBuffer()))
      assert.deepEqual(
        await frameIds(path),
        Array.from({ length: 25 }, (_, k) => n * 25 + k),
      )
    }
  }
  await s.finish()
})

test('a held rendition is cancelled when the final eligible viewer is restricted; old views cannot revive it', async (t) => {
  const s = await ladderFixture(t, media)
  for (let n = 0; n <= 5; n++) await s.advance(n)
  const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
  let held = false,
    closed = false
  s.providers[1].state.segment = (n, _req, response, body) => {
    if (n !== 6) return false
    held = true
    response.on('close', () => {
      closed = true
    })
    response.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(body.length) })
    response.write(body.subarray(0, 188))
    return true
  }
  for (const p of s.providers) p.state.frozen = 6
  await s.until(() => held, 'second rendition read is held')
  s.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', s.owner.id)
  await s.until(() => closed && !s.archive()!.active, 'all rendition reads stop')
  assert.equal(s.archive()!.state, 'stopped')
  s.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', s.owner.id)
  assert.equal((await s.json(`tv/timeshift/${s.lease.id}`)).reason, 'restart')
  assert.notEqual((await s.get(view.streamUrl)).status, 200)
  const before = s.providers.map((p) => p.state.segmentRequests.length)
  const root = await s.get(s.lease.streamUrl)
  assert.equal(root.status, 200)
  await root.text()
  assert.deepEqual(
    s.providers.map((p) => p.state.segmentRequests.length),
    before,
    'no automatic buffer restart',
  )
  await s.finish()
})

test('alignment compares source time, presentation delay, frame grids and the muxed audio identity', async () => {
  const base: ProviderAlignment = {
    seq: 11,
    epoch: 0,
    format: 'ts',
    video: 126000n,
    audio: 124080n,
    outputVideo: 126000n,
    outputDts: 126000n,
    outputAudio: 124080n,
    frames: 25,
    audioFrames: 47,
    step: 3600,
    delay: 0,
    rate: 48000,
    channels: 1,
    language: 'en',
    audioType: 0,
    start: 0,
    duration: 1,
  }
  const changes: Partial<ProviderAlignment>[] = [
    { seq: 12 },
    { epoch: 1 },
    { format: 'fmp4' },
    { video: base.video + 3n },
    { audio: base.audio + 3n },
    { outputVideo: base.outputVideo + 3n },
    { outputDts: base.outputDts + 3n },
    { outputAudio: base.outputAudio + 3n },
    { frames: 24 },
    { audioFrames: 48 },
    { step: 3750 },
    { delay: 3600 },
    { rate: 44100 },
    { channels: 2 },
    { language: 'pt' },
    { audioType: 3 },
    { start: 0.5 },
    { duration: 2 },
  ]
  for (const change of changes) {
    const group = new ProviderCohort(2)
    assert.deepEqual(await Promise.all([group.prepare(0, 10), group.prepare(1, 11)]), [11, 11])
    const results = await Promise.allSettled([
      group.admit(0, base),
      group.admit(1, { ...base, ...change }),
    ])
    assert.ok(
      results.every((r) => r.status === 'rejected'),
      Object.keys(change).join(','),
    )
    assert.equal(group.signal.aborted, true)
  }
  const control = new ProviderCohort(2)
  await Promise.all([control.prepare(0, 11), control.prepare(1, 11)])
  await Promise.all([control.admit(0, base), control.admit(1, { ...base, video: base.video + 2n })])
  assert.equal(control.signal.aborted, false, 'bounded timestamp rounding is accepted')
  control.cancel()
})
