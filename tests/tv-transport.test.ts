import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, symlink } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv, tvChannel } from '../src/server/tv.ts'
import { liveManager, settleLiveStreams } from '../src/server/tv-sessions.ts'
import { LiveCache } from '../src/server/tv-transport.ts'
import { Store, id, digest } from '../src/server/store.ts'
import { selectProfile, attachAccount } from '../src/server/domain.ts'
const run = promisify(execFile)
let root: string, transport: Buffer
before(async () => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  root = await mkdtemp(join(base, 'raw-tv-source-'))
  const path = join(root, 'fixture.ts')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=1280x720:r=24:d=18',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=18',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=880:sample_rate=48000:duration=18',
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-map',
    '2:a',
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
    'language=eng',
    '-metadata:s:a:1',
    'language=por',
    '-f',
    'mpegts',
    path,
  ])
  transport = await readFile(path)
})
after(() => rm(root, { recursive: true, force: true }))
const wait = async (check: () => boolean | Promise<boolean>, timeout = 5000) => {
  const until = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > until) assert.fail('Timed out waiting for live cleanup')
    await new Promise((r) => setTimeout(r, 25))
  }
}
async function rawFixture(t: Parameters<typeof tvFixture>[0], path = '/raw.ts') {
  const f = await tvFixture(t)
  f.store.options.iptvGuide = undefined
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvTuners = 1
  f.state.root = path
  f.state.raw = transport
  await refreshTv(f.store, true)
  return f
}
const apiPath = (path: string) => (path.startsWith('/api/') ? path.slice(5) : path)

test('raw TS becomes decodable adaptive HLS with audio languages and one shared ingest for separate tabs', async (t) => {
  const f = await rawFixture(t),
    { store, request, channel, state } = f
  const open = async () => {
    const r = await handleRequest(store, request(`tv/playback/${channel.id}`, 'POST'))
    assert.equal(r.status, 200)
    return r.json()
  }
  const first = await open(),
    second = await open()
  assert.notEqual(first.id, second.id, 'Each tab has an independent lease')
  assert.equal(liveManager(store).stats().used, 1)
  assert.equal(liveManager(store).stats().viewers, 2)
  const [a, b] = await Promise.all([
    handleRequest(store, request(apiPath(first.streamUrl))),
    handleRequest(store, request(apiPath(second.streamUrl))),
  ])
  assert.equal(a.status, 200, await a.clone().text())
  assert.equal(b.status, 200)
  const master = await a.text(),
    other = await b.text()
  assert.match(master, /RESOLUTION=1280x720/)
  assert.match(master, /RESOLUTION=640x360/)
  assert.match(master, /RESOLUTION=320x180/)
  assert.match(master, /LANGUAGE="en"/)
  assert.match(master, /LANGUAGE="pt"/)
  assert.ok(!master.includes('pt-PT'))
  assert.ok(!master.includes(f.origin))
  assert.ok(!master.includes('public-provider-fixture'))
  assert.ok(other.includes(second.id))
  assert.ok(!other.includes(first.id))
  assert.equal(state.rawRequests, 1)
  assert.equal(state.rawPeak, 1)
  const videoUrl = master
    .split('\n')
    .find((l) => l.startsWith('/api/') && l.includes('native=stream0.'))!
  const playlist = await (await handleRequest(store, request(apiPath(videoUrl)))).text()
  const segment = playlist.split('\n').find((l) => l.startsWith('/api/'))!
  const chunk = await handleRequest(store, request(apiPath(segment)))
  assert.equal(chunk.status, 200)
  const path = join(f.root, 'decoded.ts')
  await writeFile(path, Buffer.from(await chunk.arrayBuffer()))
  const probe = JSON.parse(
    (await run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path])).stdout,
  )
  assert.equal(probe.streams.find((s: any) => s.codec_type === 'video').height, 720)
  await run('ffmpeg', ['-v', 'error', '-i', path, '-frames:v', '1', '-f', 'null', '-'])
  assert.equal((await handleRequest(store, request(apiPath(segment), 'HEAD'))).status, 200)
  assert.equal(
    (await handleRequest(store, request(`tv/session/${first.id}`, 'DELETE'))).status,
    200,
  )
  assert.equal(liveManager(store).stats().viewers, 1)
  assert.equal((await handleRequest(store, request(apiPath(second.streamUrl)))).status, 200)
  liveManager(store).sessions.get(second.id)!.last = Date.now() - 46000
  liveManager(store).sweep()
  await wait(() => liveManager(store).stats().used === 0)
  await wait(() => state.rawActive === 0)
  assert.deepEqual((await readdir(store.options.iptvCacheRoot!)).sort(), ['.lock', '.owner'])
})
test('extensionless MPEG-TS is detected without opening the provider twice', async (t) => {
  const f = await rawFixture(t, '/extensionless')
  const response = await handleRequest(f.store, f.request(`tv/stream/${f.channel.id}`))
  assert.equal(response.status, 200, await response.clone().text())
  assert.match(await response.text(), /#EXT-X-STREAM-INF/)
  assert.equal(f.state.rawRequests, 1)
  assert.equal((await tvChannel(f.store, f.owner, f.channel.id)).format, 'hls')
})
test('connection limits include legacy HLS requests; same-channel viewers share while another channel waits', async (t) => {
  const f = await tvFixture(t),
    { store, request, state } = f
  store.options.iptvGuide = undefined
  store.options.iptvTuners = 1
  state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="one",One\n${f.origin}/master.m3u8\n#EXTINF:-1 tvg-id="two",Two\n${f.origin}/master.m3u8?two`
  await refreshTv(store, true)
  const ids = store
    .all('SELECT id FROM tv_channels WHERE present=1 AND sample=0 ORDER BY name')
    .map((c) => c.id)
  assert.equal((await handleRequest(store, request(`tv/stream/${ids[0]}`))).status, 200)
  assert.equal((await handleRequest(store, request(`tv/playback/${ids[0]}`, 'POST'))).status, 200)
  assert.equal((await handleRequest(store, request(`tv/playback/${ids[1]}`, 'POST'))).status, 409)
  for (const s of [...liveManager(store).sessions.values()])
    await handleRequest(store, request(`tv/session/${s.id}`, 'DELETE'))
  assert.equal((await handleRequest(store, request(`tv/playback/${ids[1]}`, 'POST'))).status, 200)
})
test('a live session cannot cross devices/profiles, outlive permissions or be revived after lease expiry', async (t) => {
  const f = await tvFixture(t),
    { store, request, channel, device, owner, child } = f
  store.options.iptvGuide = undefined
  await refreshTv(store, true)
  const opened = await (
    await handleRequest(store, request(`tv/playback/${channel.id}`, 'POST'))
  ).json()
  const forged = new Request(request(`tv/session/${opened.id}`, 'POST'), {
    headers: {
      'X-Lantern-Request': '1',
      'Content-Type': 'application/json',
      Origin: 'http://lantern.local',
      Cookie: 'lantern_device=unrecognised',
    },
  })
  assert.equal((await handleRequest(store, forged)).status, 401)
  await selectProfile(store, device, child.id)
  assert.equal((await handleRequest(store, request(`tv/session/${opened.id}`, 'POST'))).status, 403)
  assert.equal((await handleRequest(store, request(apiPath(opened.streamUrl)))).status, 409)
  liveManager(store).sweep()
  await selectProfile(store, device, owner.id)
  const raw = id() + id(),
    foreignDevice = digest(raw)
  store.run(
    'INSERT INTO devices (token,expires_at) VALUES (?,?)',
    foreignDevice,
    Date.now() + 86400000,
  )
  attachAccount(store, foreignDevice, owner.accountId)
  await selectProfile(store, foreignDevice, owner.id)
  const active = await (
    await handleRequest(store, request(`tv/playback/${channel.id}`, 'POST'))
  ).json()
  const foreignHeaders = new Headers(request(apiPath(active.streamUrl)).headers)
  foreignHeaders.set('Cookie', `lantern_device=${raw}`)
  const copied = new Request(request(apiPath(active.streamUrl)), { headers: foreignHeaders })
  assert.equal((await handleRequest(store, copied)).status, 403)
  liveManager(store).sessions.get(active.id)!.last = Date.now() - 46000
  assert.equal((await handleRequest(store, request(`tv/session/${active.id}`, 'POST'))).status, 410)
  assert.equal(liveManager(store).stats().used, 0)
})
test('native resources reject path escapes and budget failures stop ingest without touching source files', async (t) => {
  const f = await rawFixture(t),
    { store, request, channel } = f
  store.options.iptvCacheBytes = 8 * 1048576
  const opened = await (
    await handleRequest(store, request(`tv/playback/${channel.id}`, 'POST'))
  ).json()
  assert.equal(
    (await handleRequest(store, request(apiPath(opened.streamUrl) + '&native=..%2F..%2Fsecret')))
      .status,
    404,
  )
  assert.equal(f.state.rawRequests, 0)
  const r = await handleRequest(store, request(apiPath(opened.streamUrl)))
  assert.equal(r.status, 503)
  assert.match((await r.json()).error, /cache/)
  await handleRequest(store, request(`tv/session/${opened.id}`, 'DELETE'))
  await wait(() => f.state.rawActive === 0)
  assert.equal(liveManager(store).stats().used, 0)
  assert.deepEqual((await readdir(store.options.iptvCacheRoot!)).sort(), ['.lock', '.owner'])
  assert.equal((await readFile(join(root, 'fixture.ts'))).length, transport.length)
})
test('live cache refuses source overlap, foreign files, symlinks and a second process owner', async (t) => {
  const f = await tvFixture(t),
    { store } = f
  const media = join(f.root, 'media')
  await mkdir(media)
  await writeFile(join(media, 'keep'), 'source media')
  store.options.mediaRoot = media
  store.options.iptvCacheRoot = media
  assert.throws(() => new LiveCache(store), /separate/)
  assert.equal(await readFile(join(media, 'keep'), 'utf8'), 'source media')
  store.options.iptvCacheRoot = join(f.root, 'foreign')
  await mkdir(store.options.iptvCacheRoot)
  await writeFile(join(store.options.iptvCacheRoot, 'keep'), 'foreign file')
  assert.throws(() => new LiveCache(store), /empty/)
  const link = join(f.root, 'link')
  await symlink(media, link)
  store.options.iptvCacheRoot = link
  assert.throws(() => new LiveCache(store), /symlink/)
  store.options.iptvCacheRoot = join(f.root, 'safe')
  const cache = new LiveCache(store)
  try {
    assert.throws(() => new LiveCache(store), /Another server/)
  } finally {
    cache.close()
  }
  const reopened = new LiveCache(store)
  reopened.close()
})

test('provider HLS resolves child playlists against the final redirected manifest address', async (t) => {
  const f = await tvFixture(t)
  f.state.root = '/redirect.m3u8'
  await refreshTv(f.store, true)
  const root = await handleRequest(f.store, f.request(`tv/stream/${f.channel.id}`))
  assert.equal(root.status, 200)
  const variant = (await root.text()).split('\n').find((l) => l.startsWith('/api/'))!
  const response = await handleRequest(f.store, f.request(apiPath(variant)))
  assert.equal(response.status, 200)
  assert.ok(f.state.requests.includes('/nested/media.m3u8'))
})

test('live quality caps survive reordered ladders and reject unknown or larger resolutions', async () => {
  const { liveQualityCap } = await import('../src/lib/live-playback.ts')
  assert.equal(
    liveQualityCap(
      [
        { height: 180, bitrate: 400000 },
        { height: 360, bitrate: 900000 },
        { height: 720, bitrate: 3500000 },
      ],
      { height: 360, bitrate: 900000 },
    ),
    1,
  )
  assert.equal(
    liveQualityCap(
      [
        { height: 720, bitrate: 3500000 },
        { height: 360, bitrate: 900000 },
        { height: 180, bitrate: 400000 },
      ],
      { height: 360, bitrate: 900000 },
    ),
    1,
  )
  assert.equal(
    liveQualityCap(
      [
        { height: 360, bitrate: 300000 },
        { height: 0, bitrate: 100000 },
      ],
      { height: 180, bitrate: 400000 },
    ),
    -2,
  )
  assert.equal(
    liveQualityCap(
      [
        { height: 0, bitrate: 100000 },
        { height: 0, bitrate: 300000 },
      ],
      { height: 0, bitrate: 150000 },
    ),
    0,
  )
  assert.equal(liveQualityCap([{ height: 720, bitrate: 3500000 }], null), -1)
})

test('generic Portuguese live tracks retain their language distinction from Portugal Portuguese', async () => {
  const { liveTrackName } = await import('../src/lib/live-playback.ts')
  assert.equal(liveTrackName({ name: 'audio_2', lang: 'pt' }, 0), 'Portuguese')
  assert.notEqual(liveTrackName({ name: 'audio_2', lang: 'pt-PT' }, 0), 'Portuguese')
  assert.equal(
    liveTrackName({ name: 'Provider custom title', lang: 'en' }, 0),
    'Provider custom title',
  )
  assert.equal(liveTrackName({ name: 'audio_2', lang: 'und' }, 0), 'Track 1')
})

test('multi-programme TS is rejected rather than mixing another channel’s audio into a profile', async (t) => {
  const f = await rawFixture(t),
    path = join(f.root, 'multiprogramme.ts')
  await run('ffmpeg', [
    '-v',
    'error',
    '-i',
    join(root, 'fixture.ts'),
    '-map',
    '0:v',
    '-map',
    '0:a:0',
    '-map',
    '0:v',
    '-map',
    '0:a:1',
    '-c',
    'copy',
    '-program',
    'program_num=1:st=0:st=1',
    '-program',
    'program_num=2:st=2:st=3',
    '-f',
    'mpegts',
    path,
  ])
  f.state.raw = await readFile(path)
  const response = await handleRequest(f.store, f.request(`tv/stream/${f.channel.id}`))
  assert.equal(response.status, 502)
  assert.match((await response.json()).error, /multiple TV programmes/)
})
