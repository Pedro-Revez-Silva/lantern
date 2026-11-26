/** Explicit HLS clock epochs: real routes, SQLite, provider bytes and FFmpeg. */
import { test, before, type TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tvFixture } from './helpers/tv.ts'
import {
  encodeRamp,
  rollingProvider,
  decode,
  second,
  run,
  type Encoded,
} from './helpers/provider-hls-timeshift.ts'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv, classifyChannel } from '../src/server/tv.ts'
import { liveManager, settleLiveStreams } from '../src/server/tv-sessions.ts'
import { parseProviderMedia, inspectTs } from '../src/server/provider-hls-timeshift.ts'

const base = 'http://provider.invalid/live/index.m3u8'
const manifest = (epoch = 7) =>
  `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-DISCONTINUITY-SEQUENCE:${epoch}\n#EXTINF:1,\na.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:1,\nb.ts\n#EXTINF:1,\nc.ts\n`

test('explicit discontinuities define segment epochs while rolling sequence headers stay outside topology', () => {
  const parsed = parseProviderMedia(manifest(), base)
  assert.deepEqual(
    parsed.segments.map((s) => s.epoch),
    [7, 8, 8],
  )
  assert.equal(parsed.discontinuitySequence, 7)
  const rolled = parseProviderMedia(manifest(8), base)
  assert.equal(
    parsed.header,
    rolled.header,
    'a legitimate epoch-base advance is not a format change',
  )
  for (const bad of [
    manifest().replace('SEQUENCE:7', 'SEQUENCE:-1'),
    manifest().replace('#EXT-X-DISCONTINUITY\n', '#EXT-X-DISCONTINUITY:unexpected\n'),
    manifest() + '#EXT-X-DISCONTINUITY\n',
    manifest()
      .replace('#EXT-X-DISCONTINUITY-SEQUENCE:7\n', '')
      .replace('a.ts\n', 'a.ts\n#EXT-X-DISCONTINUITY-SEQUENCE:7\n'),
    manifest().replace(
      '#EXT-X-DISCONTINUITY\n',
      '#EXT-X-DISCONTINUITY\n#EXT-X-DISCONTINUITY-SEQUENCE:9\n',
    ),
  ])
    assert.throws(() => parseProviderMedia(bad, base), /malformed/)
})

let source: Encoded, different: Encoded
before(async () => {
  ;[source, different] = await Promise.all([
    encodeRamp({ seconds: 100 }),
    encodeRamp({ seconds: 4, size: '480x360' }),
  ])
})
const mediaIndex = [
  ...Array.from({ length: 12 }, (_, i) => i + 10),
  ...Array.from({ length: 12 }, (_, i) => i),
  ...Array.from({ length: 60 }, (_, i) => i + 30),
]
const boundaries = [12, 24]
const composite = (): Encoded => ({
  segments: mediaIndex.map((i) => source.segments[i]),
  durations: mediaIndex.map((i) => source.durations[i]),
})
const api = (url: string) => (url.startsWith('/api/') ? url.slice(5) : url)
const links = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))
async function wait(check: () => boolean | Promise<boolean>, timeout = 20000) {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > end) assert.fail('Provider epoch acceptance did not become ready')
    await new Promise((r) => setTimeout(r, 40))
  }
}
async function setup(t: TestContext, labels = true) {
  const f = await tvFixture(t)
  const provider = await rollingProvider(t, { media: composite(), speed: 3, window: 6 })
  if (labels)
    provider.state.playlist = (text, last) => {
      const first = Math.max(0, last - provider.state.window + 1)
      const baseEpoch = 40 + boundaries.filter((at) => at < first).length
      return text
        .replace(
          /(#EXT-X-MEDIA-SEQUENCE:[^\n]+\n)/,
          `$1#EXT-X-DISCONTINUITY-SEQUENCE:${baseEpoch}\n`,
        )
        .replace(/#EXTINF:[^\n]+\n\/seg\/(\d+)\.ts\?[^\n]+\n/g, (block, n) =>
          boundaries.includes(Number(n)) ? `#EXT-X-DISCONTINUITY\n${block}` : block,
        )
    }
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvCacheBytes = 512 * 1048576
  f.store.options.iptvTimeshiftMinutes = '1'
  f.store.options.iptvAllowedOrigins = [provider.origin]
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family",Epoch fixture\n${provider.root()}`
  await refreshTv(f.store, true)
  const channel = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
  classifyChannel(f.store, f.owner, channel, 6)
  const get = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(f.store, f.request(api(path), method, body))
  const json = async (path: string, method = 'GET', body?: unknown) => {
    const response = await get(path, method, body)
    const data = await response.json()
    assert.equal(response.status, 200, data.error)
    return data
  }
  const lease = await json(`tv/playback/${channel}`, 'POST', {})
  assert.equal((await get(lease.streamUrl)).status, 200)
  const status = () => json(`tv/timeshift/${lease.id}`)
  return { ...f, provider, channel, lease, get, json, status }
}

test('labelled backwards and forwards timestamp resets remain playable on one logical rewind clock', async (t) => {
  const f = await setup(t)
  await wait(async () => {
    const s = await f.status()
    return s.available && s.window.live >= 30
  })
  const firstRemote = f.provider.state.segmentRequests[0]
  assert.ok(firstRemote < boundaries[0], 'capture begins before the two explicit boundaries')
  const view = await f.json(`tv/timeshift/${f.lease.id}`, 'POST', { oldest: true })
  const response = await f.get(view.streamUrl)
  assert.equal(response.status, 200)
  const playlist = await response.text()
  assert.match(playlist, /#EXT-X-DISCONTINUITY-SEQUENCE:0\n/)
  assert.equal(playlist.split('\n').filter((l) => l === '#EXT-X-DISCONTINUITY').length, 2)
  const urls = links(playlist)
  const dir = await mkdtemp(join(resolve('.data/test-tmp'), 'provider-epochs-decode-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let audioFrames = 0
  for (let i = 0; i < urls.length; i++) {
    const resource = await f.get(urls[i])
    assert.equal(resource.status, 200)
    const bytes = Buffer.from(await resource.arrayBuffer())
    const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex')
    assert.equal(
      hash(bytes),
      hash(source.segments[mediaIndex[firstRemote + i]]),
      'the provider bytes are unchanged',
    )
    audioFrames += inspectTs(bytes).audio.frames
    await writeFile(join(dir, `${i}.ts`), bytes)
    if ([11, 12, 23, 24].includes(firstRemote + i)) {
      const decoded = await decode(bytes)
      assert.equal(second(decoded.luma), mediaIndex[firstRemote + i])
      assert.equal(Number(decoded.video!.nb_read_frames), 25)
    }
  }
  let next = 0
  const local = playlist
    .split('\n')
    .map((l) => (l.startsWith('/api/') ? `${next++}.ts` : l))
    .join('\n')
  await writeFile(join(dir, 'view.m3u8'), local)
  const { stdout, stderr } = await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file,crypto,data',
      '-i',
      join(dir, 'view.m3u8'),
      '-map',
      '0:v:0',
      '-an',
      '-vf',
      'crop=2:2:0:0,extractplanes=y',
      '-fps_mode',
      'passthrough',
      '-pix_fmt',
      'gray',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 1048576 },
  )
  assert.equal(stderr.length, 0)
  assert.equal(
    stdout.length,
    urls.length * 25 * 4,
    'every displayed frame survives both epoch boundaries',
  )
  for (let frame = 0; frame < urls.length * 25; frame++)
    assert.equal(second(stdout[frame * 4]), mediaIndex[firstRemote + Math.floor(frame / 25)])
  const audio = await run('ffprobe', [
    '-v',
    'error',
    '-protocol_whitelist',
    'file,crypto,data',
    '-count_frames',
    '-show_entries',
    'stream=codec_type,nb_read_frames',
    '-of',
    'json',
    join(dir, 'view.m3u8'),
  ])
  assert.equal(audio.stderr, '')
  const audioStream = JSON.parse(audio.stdout).streams.find(
    (s: { codec_type: string }) => s.codec_type === 'audio',
  )
  assert.equal(
    Number(audioStream.nb_read_frames),
    audioFrames,
    'every original AAC frame decodes across both boundaries',
  )
  const metrics = await f.json('tv/manage?limit=1')
  assert.equal(metrics.tuners.used, 1)
  await wait(async () => {
    const status = await f.status()
    return status.available && status.window.oldest + firstRemote >= boundaries[1]
  }, 35000)
  assert.equal((await f.get(urls[0])).status, 410, 'old snapshots do not pin retired epoch media')
  const rolled = await f.json(`tv/timeshift/${f.lease.id}`, 'POST', { oldest: true })
  const after = await (await f.get(rolled.streamUrl)).text()
  assert.match(after, /#EXT-X-DISCONTINUITY-SEQUENCE:2\n/)
  assert.equal(after.split('\n').filter((l) => l === '#EXT-X-DISCONTINUITY').length, 0)
  await f.json(`tv/session/${f.lease.id}`, 'DELETE', {})
  await settleLiveStreams(f.store)
  assert.equal(liveManager(f.store).cache?.reservedBytes ?? 0, 0)
})

test('an unlabelled reset still interrupts rather than inventing a clock boundary', async (t) => {
  const f = await setup(t, false)
  await wait(async () => (await f.status()).reason === 'interrupted')
  const s = await f.status()
  assert.match(s.message, /timeline changed or has a gap/)
  const live = await f.get(f.lease.streamUrl)
  assert.equal(live.status, 200)
  await f.json(`tv/session/${f.lease.id}`, 'DELETE', {})
})

test('rolling epoch labels cannot be changed retroactively or moved backwards', async (t) => {
  for (const mode of ['relabel', 'backwards'] as const)
    await t.test(mode, async (t) => {
      const f = await setup(t)
      await wait(async () => {
        const s = await f.status()
        return s.available && s.window.live >= 6
      })
      const previous = f.provider.state.playlist!
      f.provider.state.playlist = (text, last) =>
        previous(text, last).replace(
          /#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/,
          (_tag, value) =>
            `#EXT-X-DISCONTINUITY-SEQUENCE:${Number(value) + (mode === 'relabel' ? 1 : -1)}`,
        )
      await wait(async () => (await f.status()).reason === 'interrupted')
      assert.match(
        (await f.status()).message,
        mode === 'relabel' ? /playlist changed/ : /timeline changed/,
      )
      await f.json(`tv/session/${f.lease.id}`, 'DELETE', {})
    })
})

test('TS discontinuity indicators are allowed only on the first packet of each PID at an explicit epoch', () => {
  const bytes = source.segments[5]
  const eligible: number[] = []
  for (let at = 0; at < bytes.length; at += 188) {
    const pid = ((bytes[at + 1] & 0x1f) << 8) | bytes[at + 2]
    if (pid === 0x100 && bytes[at + 3] & 0x20 && bytes[at + 4]) eligible.push(at)
  }
  assert.ok(eligible.length >= 2)
  const initial = Buffer.from(bytes)
  initial[eligible[0] + 5] |= 0x80
  assert.throws(() => inspectTs(initial), /timeline changed/)
  assert.equal(inspectTs(initial, { initialDiscontinuity: true }).video.frames, 25)
  const middle = Buffer.from(bytes)
  middle[eligible[1] + 5] |= 0x80
  assert.throws(() => inspectTs(middle, { initialDiscontinuity: true }), /timeline changed/)
})

test('an explicit boundary never authorizes an unreviewed track or codec change', async (t) => {
  const f = await setup(t)
  await wait(async () => {
    const status = await f.status()
    return status.available && status.window.live >= 6
  })
  const previous = f.provider.state.content
  f.provider.state.content = (n) =>
    n >= boundaries[0] ? different.segments[n % different.segments.length] : previous(n)
  await wait(async () => (await f.status()).reason === 'interrupted')
  assert.match((await f.status()).message, /changed its streams or encoding/)
  await f.json(`tv/session/${f.lease.id}`, 'DELETE', {})
})
