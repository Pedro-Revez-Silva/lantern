import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { capPlaylist, requestedQualityCap, attributeList } from '../src/server/hls-quality.ts'
import { HttpError } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv, tvGuide, classifyChannel } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { scheduleRecording, DvrWorker, recordingDetails } from '../src/server/dvr.ts'
import { tvFixture } from './helpers/tv.ts'
import { ladderMaster, serveLadder, variantHeights } from './helpers/hls-ladder.ts'

const run = promisify(execFile)
const status = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error))
    return { status: error.status, message: error.message }
  }
  assert.fail('Expected an HTTP error')
}
const apiPath = (path: string) => (path.startsWith('/api/') ? path.slice(5) : path)

test('quality cap filter keeps only declared heights within the cap and preserves every non-variant tag', () => {
  const capped = capPlaylist(ladderMaster, 720, { top: true })
  assert.deepEqual(variantHeights(capped.text), [720, 480, 0])
  assert.ok(capped.text.includes('/audio-only.m3u8'), 'audio-only variant is not video')
  assert.ok(!capped.text.includes('/v1080.m3u8'))
  assert.ok(!capped.text.includes('/unknown.m3u8'), 'undeclared video resolution is excluded')
  assert.ok(!capped.text.includes('iframe1080'))
  assert.ok(capped.text.includes('iframe480'))
  for (const line of ladderMaster
    .split('\n')
    .filter((line) => /^#EXT(?:M3U|-X-VERSION|-X-INDEPENDENT|-X-SESSION-KEY|-X-MEDIA:)/.test(line)))
    assert.ok(capped.text.split('\n').includes(line), `Preserved byte-for-byte: ${line}`)
  assert.deepEqual(capped.heights, [720, 480])
  assert.deepEqual([...capped.allowed].sort(), [
    '/audio-en.m3u8',
    '/audio-only.m3u8',
    '/audio-pt.m3u8',
    '/iframe480.m3u8',
    '/subs-pt.m3u8',
    '/v480.m3u8',
    '/v720.m3u8',
  ])
  // Every retained variant still references groups present in the output.
  for (const group of ['GROUP-ID="aud"', 'GROUP-ID="subs"', 'GROUP-ID="cc"'])
    assert.ok(capped.text.includes(group))
  // Cap at or above the top rung changes nothing except dropping undeclared video.
  assert.deepEqual(
    variantHeights(capPlaylist(ladderMaster, 2160, { top: true }).text),
    [1080, 720, 480, 0],
  )
  // Exact boundary: a 480 cap keeps 480p and never rounds up to 720p.
  assert.deepEqual(variantHeights(capPlaylist(ladderMaster, 480, { top: true }).text), [480, 0])
  assert.deepEqual(variantHeights(capPlaylist(ladderMaster, 719, { top: true }).text), [480, 0])

  const below = status(() => capPlaylist(ladderMaster, 360, { top: true, subject: 'channel' }))
  assert.equal(below.status, 422)
  assert.match(
    below.message,
    /No version of this channel fits within 360p\. The lowest available is 480p/,
  )

  const undeclared =
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1.4d401e"\nv.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"\na.m3u8\n'
  const unknown = status(() => capPlaylist(undeclared, 1080, { top: true, subject: 'recording' }))
  assert.equal(unknown.status, 422)
  assert.match(unknown.message, /recording does not declare its resolution/)

  const media = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n'
  assert.equal(status(() => capPlaylist(media, 720, { top: true })).status, 422)
  assert.equal(capPlaylist(media, 720, { top: false }).text, media, 'nested media is untouched')

  // Malformed or zero resolutions are treated as undeclared, never as small.
  for (const resolution of ['0x0', '1280x', 'x720', '1280X720', '-1x480'])
    assert.equal(
      status(() =>
        capPlaylist(
          `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=${resolution}\nv.m3u8\n`,
          2160,
          { top: true },
        ),
      ).status,
      422,
      resolution,
    )
  // Alternate video renditions follow their variant.
  const angles = capPlaylist(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="hd",NAME="Angle",URI="hd-angle.m3u8"\n#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="sd",NAME="Angle",URI="sd-angle.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=5,RESOLUTION=1920x1080,VIDEO="hd"\nhd.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360,VIDEO="sd"\nsd.m3u8\n',
    720,
    { top: true },
  )
  assert.ok(!angles.text.includes('hd-angle') && angles.text.includes('sd-angle'))
  assert.equal(
    status(() =>
      capPlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1x1\n', 720, { top: true }),
    ).status,
    502,
  )
  // RFC 8216 attribute lists keep quoted commas intact.
  assert.equal(
    attributeList('BANDWIDTH=1,CODECS="avc1.4d401e,mp4a.40.2",RESOLUTION=640x360')?.get('CODECS'),
    'avc1.4d401e,mp4a.40.2',
  )
  assert.equal(attributeList('BANDWIDTH=1,BANDWIDTH=2'), null)
  assert.equal(attributeList('CODECS="unterminated'), null)

  const url = (query: string) => new URL(`http://lantern.local/api/x${query}`)
  assert.equal(requestedQualityCap(url('')), null)
  assert.equal(requestedQualityCap(url('?cap=720')), 720)
  assert.equal(requestedQualityCap(url('?cap=2160')), 2160)
  for (const query of [
    '?cap=',
    '?cap=0',
    '?cap=0720',
    '?cap=720.5',
    '?cap=2161',
    '?cap=720&cap=480',
  ])
    assert.equal(status(() => requestedQualityCap(url(query))).status, 400, query)
})

async function ladderFixture(t: TestContext, root = '/ladder.m3u8') {
  const f = await tvFixture(t)
  f.state.playlistId = 'guide-family'
  f.state.root = serveLadder(f.state.resources, root)
  await refreshTv(f.store, true)
  f.channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, f.channel.id, 6)
  return f
}

test('live provider HLS honours authenticated caps, issues no tokens for removed variants and keeps alternate media', async (t) => {
  const f = await ladderFixture(t)
  const claim = await handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST'))
  assert.equal(claim.status, 200)
  const live = await claim.json()
  const get = (path: string, profile?: string) =>
    handleRequest(f.store, f.request(apiPath(path), 'GET', undefined, profile))

  const auto = await get(live.streamUrl)
  assert.equal(auto.status, 200)
  const autoText = await auto.text()
  assert.deepEqual(variantHeights(autoText), [1080, 720, 480, 0, 0], 'Auto is unchanged')
  assert.ok(!autoText.includes('cap='))

  const capped = await get(`${live.streamUrl}&cap=720`)
  assert.equal(capped.status, 200)
  assert.equal(capped.headers.get('Cache-Control'), 'private, no-store')
  const text = await capped.text()
  assert.deepEqual(variantHeights(text), [720, 480, 0])
  assert.ok(!text.includes(f.origin), 'provider origin stays hidden')
  assert.equal((text.match(/#EXT-X-MEDIA:TYPE=AUDIO/g) ?? []).length, 2)
  assert.match(text, /#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="pt-PT"/)
  assert.match(text, /#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc"/)
  assert.match(text, /#EXT-X-SESSION-KEY:METHOD=AES-128,URI="\/api\/tv\/stream\/[^"]+&cap=720"/)
  const links = text
    .split('\n')
    .flatMap((line) =>
      line.startsWith('#')
        ? [...line.matchAll(/URI="([^"]+)"/g)].map((m) => m[1])
        : line
          ? [line]
          : [],
    )
  assert.ok(links.length >= 7)
  for (const link of links) assert.match(link, /^\/api\/tv\/stream\/.+&cap=720$/)

  // A retained variant is reachable and its media playlist keeps the cap on its links.
  const variant = text.split('\n')[text.split('\n').findIndex((l) => l.includes('1280x720')) + 1]
  const media = await get(variant)
  assert.equal(media.status, 200, await media.clone().text())
  assert.match(await media.text(), /&cap=720\n/)
  assert.ok(!f.state.requests.includes('/v1080.m3u8'), 'removed variants are never fetched')

  const unavailable = await get(`${live.streamUrl}&cap=240`)
  assert.equal(unavailable.status, 422)
  assert.match((await unavailable.json()).error, /lowest available is 480p/)
  assert.equal((await get(`${live.streamUrl}&cap=wide`)).status, 400)

  // Profile and device boundaries are unchanged by caps.
  assert.notEqual((await get(`${live.streamUrl}&cap=720`, f.child.id)).status, 200)
  const anonymous = await handleRequest(
    f.store,
    new Request(`http://lantern.local${live.streamUrl}&cap=720`, {
      headers: { 'X-Lantern-Request': '1', Origin: 'http://lantern.local' },
    }),
  )
  assert.equal(anonymous.status, 401)
  assert.equal(liveManager(f.store).stats().viewers, 1)
})

test('single-version live channels refuse an unverifiable cap instead of exceeding it', async (t) => {
  const f = await ladderFixture(t, '/v480.m3u8')
  const live = await (
    await handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST'))
  ).json()
  const capped = await handleRequest(f.store, f.request(apiPath(`${live.streamUrl}&cap=1080`)))
  assert.equal(capped.status, 422)
  assert.match((await capped.json()).error, /single version without a declared resolution/)
  const auto = await handleRequest(f.store, f.request(apiPath(live.streamUrl)))
  assert.equal(auto.status, 200)
})

test('recording masters filter captured variants, reject capped access to larger tracks and keep audio and subtitles', async (t) => {
  const f = await ladderFixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const recording = await scheduleRecording(f.store, f.owner, f.channel.id, { durationSeconds: 60 })
  const worker = new DvrWorker(f.store)
  await worker.tick()
  await worker.settled()
  assert.equal(recordingDetails(f.store, f.owner, recording.id).available, true)
  const get = (path: string) => handleRequest(f.store, f.request(apiPath(path)))
  const base = `/api/recordings/${recording.id}/master.m3u8?profile=${f.owner.id}`
  const auto = await (await get(base)).text()
  assert.deepEqual(variantHeights(auto), [1080, 720, 480, 0, 0])
  const capped = await get(`${base}&cap=480`)
  assert.equal(capped.status, 200)
  const text = await capped.text()
  assert.deepEqual(variantHeights(text), [480, 0])
  assert.equal((text.match(/#EXT-X-MEDIA:TYPE=AUDIO/g) ?? []).length, 2)
  assert.match(text, /#EXT-X-MEDIA:TYPE=SUBTITLES[^\n]+URI="\/api\/recordings\/[^"]+&cap=480"/)
  const track = (master: string, height: number) =>
    master.split('\n')[master.split('\n').findIndex((l) => l.includes(`x${height},`)) + 1]
  const kept = track(text, 480)
  assert.match(kept, /&cap=480$/)
  assert.equal((await get(kept)).status, 200)
  const large = track(auto, 1080)
  assert.equal((await get(large)).status, 200, 'Auto still serves the full ladder')
  const blocked = await get(`${large}&cap=480`)
  assert.equal(blocked.status, 403)
  assert.match((await blocked.json()).error, /above the selected quality cap/)
  const none = await get(`${base}&cap=360`)
  assert.equal(none.status, 422)
  assert.match((await none.json()).error, /No version of this recording fits within 360p/)
  assert.equal((await get(`${base}&cap=9999`)).status, 400)
  // Another profile cannot use a cap to reach the recording master.
  const other = await handleRequest(
    f.store,
    f.request(apiPath(`${base}&cap=480`), 'GET', undefined, f.child.id),
  )
  assert.notEqual(other.status, 200)
})

test('recordings captured from one undeclared media playlist refuse a cap', async (t) => {
  const f = await ladderFixture(t, '/v480.m3u8')
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const recording = await scheduleRecording(f.store, f.owner, f.channel.id, { durationSeconds: 60 })
  const worker = new DvrWorker(f.store)
  await worker.tick()
  await worker.settled()
  const base = `recordings/${recording.id}/master.m3u8?profile=${f.owner.id}`
  assert.equal((await handleRequest(f.store, f.request(base))).status, 200)
  const capped = await handleRequest(f.store, f.request(`${base}&cap=2160`))
  assert.equal(capped.status, 422)
  assert.match((await capped.json()).error, /does not declare its resolution/)
})

test('Lantern-encoded live ladders apply the cap to the master, child playlists and segments', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'quality-raw-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'fixture.ts')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=1280x720:r=24:d=12',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=12',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-g',
    '48',
    '-c:a',
    'aac',
    '-metadata:s:a:0',
    'language=por',
    '-f',
    'mpegts',
    path,
  ])
  const f = await tvFixture(t)
  f.store.options.iptvGuide = undefined
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvTuners = 1
  f.state.root = '/raw.ts'
  f.state.raw = await readFile(path)
  await refreshTv(f.store, true)
  const live = await (
    await handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST'))
  ).json()
  const get = (link: string) => handleRequest(f.store, f.request(apiPath(link)))
  const auto = await get(live.streamUrl)
  assert.equal(auto.status, 200, await auto.clone().text())
  const autoText = await auto.text()
  assert.deepEqual(variantHeights(autoText), [720, 360, 180])
  const capped = await get(`${live.streamUrl}&cap=360`)
  assert.equal(capped.status, 200)
  const text = await capped.text()
  assert.deepEqual(variantHeights(text), [360, 180])
  assert.match(text, /#EXT-X-MEDIA:TYPE=AUDIO[^\n]+LANGUAGE="pt"/)
  for (const line of text.split('\n').filter((l) => l && !l.startsWith('#')))
    assert.match(line, /&native=stream\d+\.m3u8&cap=360$/)
  const largest =
    autoText.split('\n')[autoText.split('\n').findIndex((l) => l.includes('x720')) + 1]
  const name = /native=(stream\d+\.m3u8)/.exec(largest)![1]
  const blocked = await get(`${live.streamUrl}&native=${name}&cap=360`)
  assert.equal(blocked.status, 403)
  const blockedSegment = await get(
    `${live.streamUrl}&native=${name.replace('stream', 'seg').replace('.m3u8', '-000000000.ts')}&cap=360`,
  )
  assert.equal(blockedSegment.status, 403)
  const kept = text.split('\n').find((l) => !l.startsWith('#') && l.includes('native=stream'))!
  const child = await get(kept)
  assert.equal(child.status, 200)
  const segment = (await child.text()).split('\n').find((l) => l.includes('native=seg'))
  assert.ok(segment?.endsWith('&cap=360'))
  assert.equal((await get(`${live.streamUrl}&cap=144`)).status, 422)
  assert.equal((await get(`${live.streamUrl}&native=${name}`)).status, 200, 'Auto is unchanged')
})
