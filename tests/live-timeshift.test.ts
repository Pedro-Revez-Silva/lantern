/**
 * Opt-in indexed live pause/rewind over real FFmpeg/FFprobe pipelines.
 * The loopback source paints luma 16 + 2 * floor(seconds), so a decoded frame
 * proves which retained second a snapshot actually serves.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, symlink, unlink } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { TimeshiftIndex, timeshiftSetting } from '../src/server/tv-timeshift.ts'
import { id, digest } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { recordingDetails } from '../src/server/dvr.ts'
const run = promisify(execFile)
let root: string, ramp: Buffer
before(async () => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  root = await mkdtemp(join(base, 'live-timeshift-source-'))
  const path = join(root, 'ramp.ts')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    "color=c=gray:s=320x240:r=25:d=100,format=yuv420p,geq=lum='16+2*floor(T)':cb=128:cr=128",
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=100',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=880:sample_rate=48000:duration=100',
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
    '50',
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    '-metadata:s:a:0',
    'language=eng',
    '-metadata:s:a:1',
    'language=por',
    '-f',
    'mpegts',
    path,
  ])
  ramp = await readFile(path)
})
after(() => rm(root, { recursive: true, force: true }))

const apiPath = (path: string) => (path.startsWith('/api/') ? path.slice(5) : path)
const wait = async (check: () => boolean | Promise<boolean>, timeout = 40000, what = 'state') => {
  const until = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > until) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
async function fixture(t: Parameters<typeof tvFixture>[0], minutes: string | undefined = '1') {
  const f = await tvFixture(t)
  f.store.options.iptvGuide = undefined
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvTuners = 1
  f.store.options.iptvCacheBytes = 1024 * 1048576
  f.store.options.iptvTimeshiftMinutes = minutes
  f.state.root = '/raw.ts'
  f.state.raw = ramp
  await refreshTv(f.store, true)
  // A second signed-in device on the same household, for a concurrent viewer.
  const raw2 = id() + id(),
    device2 = digest(raw2)
  f.store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device2, Date.now() + 86400000)
  attachAccount(f.store, device2, f.owner.accountId)
  const as =
    (raw: string) =>
    (path: string, method = 'GET', body?: unknown) =>
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          Origin: 'http://lantern.local',
        },
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
      })
  const json = async (r: Response) => {
    const text = await r.text()
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  const call = async (request: Request, status = 200) => {
    const r = await handleRequest(f.store, request)
    const body = await json(r)
    assert.equal(r.status, status, typeof body === 'string' ? body.slice(0, 200) : body.error)
    return body
  }
  return { ...f, device2, second: as(raw2), call }
}
/** Mean luma of the first decoded frame of a TS segment. */
async function luma(dir: string, bytes: Buffer) {
  const file = join(dir, `probe-${id()}.ts`)
  await writeFile(file, bytes)
  const { stdout } = await run('ffprobe', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `movie=${file},signalstats`,
    '-read_intervals',
    '%+#1',
    '-show_entries',
    'frame_tags=lavfi.signalstats.YAVG',
    '-of',
    'csv=p=0',
  ])
  await unlink(file)
  return Number.parseFloat(stdout.trim().split('\n')[0])
}
const mediaLines = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))
/** Every Lantern URI in a playlist, including alternate-rendition URI attributes. */
const uris = (text: string) => [
  ...mediaLines(text),
  ...[...text.matchAll(/URI="([^"]+)"/g)].map((m) => m[1]),
]
const nativeName = (url: string) => new URL(url, 'http://x').searchParams.get('native')

test('the setting is strict: unset/0 off, 1-30 whole minutes, anything else stays off with an error', () => {
  const store = { options: {} } as Parameters<typeof timeshiftSetting>[0]
  const at = (v: string | undefined) => {
    store.options.iptvTimeshiftMinutes = v
    return timeshiftSetting(store)
  }
  assert.deepEqual(at(undefined), { minutes: 0, error: null })
  assert.deepEqual(at(''), { minutes: 0, error: null })
  assert.deepEqual(at('0'), { minutes: 0, error: null })
  assert.deepEqual(at(' 30 '), { minutes: 30, error: null })
  for (const bad of ['31', '1.5', '-1', '05', '1e1', 'ten', '0x5', '1 0'])
    (assert.equal(at(bad).minutes, 0, bad), assert.match(at(bad).error!, /0 \(off\) to 30/))
})

test('the index refuses gaps, discontinuities and foreign names, and prunes only outside the live set', () => {
  const playlist = (first: number, durations: number[], extra = '') =>
    `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${first}\n${extra}` +
    durations
      .map((d, k) => `#EXTINF:${d},\nseg0-${String(first + k).padStart(9, '0')}.ts`)
      .join('\n')
  const index = new TimeshiftIndex(1, 60, true),
    size = () => 1000
  for (let n = 0; n < 40; n++)
    index.observe(0, playlist(Math.max(0, n - 5), Array(Math.min(n + 1, 6)).fill(2)), size)
  assert.deepEqual(index.bounds(), { oldest: 0, live: 80 })
  const deleted: string[] = []
  index.prune(20, Infinity, (n) => deleted.push(n))
  // 20 s window behind an 80 s tail keeps segments ending after 60 s.
  assert.deepEqual(index.bounds(), { oldest: 60, live: 80 })
  assert.equal(deleted.length, 30)
  assert.equal(deleted[0], 'seg0-000000000.ts')
  // Byte budget: never deletes FFmpeg's own short live set (floor 34 minus slack 2).
  index.prune(20, 0, (n) => deleted.push(n))
  assert.equal(index.bounds()!.oldest, 64)
  assert.ok(index.live('seg0-000000032.ts'))
  assert.ok(!index.live('seg0-000000031.ts'))
  // A snapshot starts on a segment boundary at or before the request.
  const snap = index.snapshot(70.9)
  assert.equal(snap.position, 70)
  assert.equal(snap.start, 64)
  assert.match(snap.playlists[0], /#EXT-X-PLAYLIST-TYPE:VOD/)
  assert.match(snap.playlists[0], /#EXT-X-MEDIA-SEQUENCE:32\n/)
  assert.match(snap.playlists[0], /#EXT-X-ENDLIST/)
  // Near the live edge the start is clamped back and says so.
  const edge = index.snapshot(79.5)
  assert.ok(edge.clamped && edge.position <= 76)
  assert.throws(() => index.snapshot(10), /no longer in the pause buffer/)
  // A missed sequence or timeline change ends the window instead of misaligning it.
  const gap = new TimeshiftIndex(1, 60, true)
  gap.observe(0, playlist(0, [2, 2]), size)
  gap.observe(0, playlist(5, [2]), size)
  assert.equal(gap.state, 'interrupted')
  assert.equal(gap.bounds(), null)
  // Interrupted: retention falls back to FFmpeg's own short set (floor 5 - slack 2),
  // and names the index never saw (2, 3, 4) are still deleted when they leave it.
  const missedNames: string[] = []
  gap.prune(60, Infinity, (n) => missedNames.push(n))
  assert.deepEqual(missedNames, ['seg0-000000000.ts', 'seg0-000000001.ts', 'seg0-000000002.ts'])
  gap.observe(0, playlist(9, [2, 2]), size)
  gap.prune(60, Infinity, (n) => missedNames.push(n))
  assert.ok(missedNames.includes('seg0-000000004.ts'), 'missed files are still deleted')
  assert.ok(!missedNames.includes('seg0-000000007.ts'), 'the live set stays')
  const jump = new TimeshiftIndex(1, 60, true)
  jump.observe(0, playlist(0, [2]), size)
  jump.observe(
    0,
    playlist(0, [2, 2], '').replace(
      '#EXTINF:2,\nseg0-000000001',
      '#EXT-X-DISCONTINUITY\n#EXTINF:2,\nseg0-000000001',
    ),
    size,
  )
  assert.equal(jump.state, 'interrupted')
  const foreign = new TimeshiftIndex(2, 60, true)
  foreign.observe(1, playlist(0, [2]), size)
  assert.equal(foreign.state, 'interrupted', 'rendition 1 cannot index rendition 0 names')
  const late = new TimeshiftIndex(1, 60, true)
  late.observe(0, playlist(3, [2]), size)
  assert.equal(late.state, 'interrupted', 'a window never starts without its first segment')
})

test('adaptive: an entitled viewer rewinds into real earlier media with every rendition, sharing one ingest with a second viewer and DVR; ordinary/limited paths stay short', async (t) => {
  const f = await fixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const { store, request, channel, call } = f
  const owner = await call(request(`tv/playback/${channel.id}`, 'POST'))
  assert.equal(owner.timeshift.available, false)
  assert.equal(owner.timeshift.reason, 'starting')
  assert.equal(owner.timeshift.maximumSeconds, 60)
  // Status reads never start a pipeline.
  await call(request(`tv/timeshift/${owner.id}`))
  assert.equal(f.state.rawRequests, 0)
  assert.equal(liveManager(store).slots.values().next().value!.transport, undefined)
  const master = await (await handleRequest(store, request(apiPath(owner.streamUrl)))).text()
  assert.match(master, /#EXT-X-STREAM-INF/)
  assert.equal(f.state.rawRequests, 1)
  await wait(
    async () => (await call(request(`tv/timeshift/${owner.id}`))).window?.live >= 20,
    40000,
    '20 s of buffer',
  )
  const status = await call(request(`tv/timeshift/${owner.id}`))
  assert.equal(status.available, true)
  assert.equal(status.window.oldest, 0)

  // A limited profile on another device shares the slot but never the buffer.
  await selectProfile(store, f.device2, f.child.id)
  const child = await call(f.second(`tv/playback/${channel.id}`, 'POST'))
  assert.equal(liveManager(store).stats().used, 1)
  assert.equal(child.timeshift.available, false)
  assert.equal(child.timeshift.reason, 'restricted')
  assert.match(child.timeshift.message, /without content limits/)
  const refused = await handleRequest(
    store,
    f.second(`tv/timeshift/${child.id}`, 'POST', { at: 2 }),
  )
  assert.equal(refused.status, 403)
  // Ordinary live for everyone is FFmpeg's short six-entry playlist.
  const childMaster = await (await handleRequest(store, f.second(apiPath(child.streamUrl)))).text()
  const childVariant = mediaLines(childMaster).find((l) => nativeName(l) === 'stream0.m3u8')!
  const childPlaylist = await (await handleRequest(store, f.second(apiPath(childVariant)))).text()
  assert.ok(mediaLines(childPlaylist).length <= 6)
  const childFirst = Number(/MEDIA-SEQUENCE:(\d+)/.exec(childPlaylist)![1])
  assert.ok(childFirst >= 3, 'the live playlist has already slid past the buffer start')
  assert.ok(!childPlaylist.includes('view='))
  // Guessed retained names: ordinary path refuses as if FFmpeg had deleted them.
  // Anything older than FFmpeg's own short set (playlist start minus its 2-segment slack).
  const guessed = `seg0-${String(childFirst - 3).padStart(9, '0')}.ts`
  const oldSegment = (url: string) =>
    url.replace(/native=[^&]+/, `native=${guessed}`).replace(/&view=[^&]+/, '')
  const cacheDir = join(
    store.options.iptvCacheRoot!,
    (await readdir(store.options.iptvCacheRoot!)).find((n) => /^[a-f0-9]{32}$/.test(n))!,
  )
  assert.ok((await readdir(cacheDir)).includes(guessed), 'the guessed segment is retained on disk')
  for (const method of ['GET', 'HEAD'])
    assert.equal(
      (await handleRequest(store, f.second(apiPath(oldSegment(childVariant)), method))).status,
      410,
    )

  // The owner rewinds 12 s: decoded luma proves the earlier second is served.
  const view = await call(request(`tv/timeshift/${owner.id}`, 'POST', { behind: 12 }))
  assert.equal(view.clamped, false)
  assert.equal(view.start, 0)
  assert.equal(view.position % 2, 0, 'adaptive snapshots start on 2 s keyframe boundaries')
  assert.ok(view.position <= view.live - 12 && view.position > view.live - 14.5)
  const viewMaster = await (await handleRequest(store, request(apiPath(view.streamUrl)))).text()
  assert.match(viewMaster, /LANGUAGE="en"[\s\S]*LANGUAGE="pt"/)
  for (const line of uris(viewMaster)) assert.ok(line.includes(`view=${view.id}`))
  const renditions = [...viewMaster.matchAll(/native=(stream\d+\.m3u8)/g)].map((m) => m[1])
  assert.deepEqual([...new Set(renditions)].sort(), [
    'stream0.m3u8',
    'stream1.m3u8',
    'stream2.m3u8',
    'stream3.m3u8',
  ])
  const top = mediaLines(viewMaster).find((l) => nativeName(l) === 'stream0.m3u8')!
  const snapshot = await (await handleRequest(store, request(apiPath(top)))).text()
  assert.match(snapshot, /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-ENDLIST/)
  assert.match(snapshot, /#EXT-X-MEDIA-SEQUENCE:0\n/)
  assert.ok(mediaLines(snapshot).length > 6, 'the snapshot reaches further back than live')
  const at = mediaLines(snapshot)[view.position / 2]
  assert.equal(nativeName(at), `seg0-${String(view.position / 2).padStart(9, '0')}.ts`)
  const earlier = await handleRequest(store, request(apiPath(at)))
  assert.equal(earlier.status, 200)
  assert.equal(earlier.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(earlier.headers.get('X-Content-Type-Options'), 'nosniff')
  const y = await luma(f.root, Buffer.from(await earlier.arrayBuffer()))
  assert.ok(Math.abs(y - (16 + 2 * view.position)) <= 3, `luma ${y} for clock ${view.position}`)
  const first = await handleRequest(store, request(apiPath(mediaLines(snapshot)[0])))
  const y0 = await luma(f.root, Buffer.from(await first.arrayBuffer()))
  assert.ok(Math.abs(y0 - 16) <= 3, `first retained segment luma ${y0}`)
  // Both audio languages are retained across the same range, in order.
  for (const [n, lang] of [
    [2, 'en'],
    [3, 'pt'],
  ] as const) {
    assert.match(viewMaster, new RegExp(`LANGUAGE="${lang}"[^\\n]*native=stream${n}\\.m3u8`))
    const audio = await (
      await handleRequest(
        store,
        request(apiPath(uris(viewMaster).find((l) => nativeName(l) === `stream${n}.m3u8`)!)),
      )
    ).text()
    const part = await handleRequest(store, request(apiPath(mediaLines(audio)[1])))
    assert.equal(part.status, 200)
    const file = join(f.root, `audio-${n}.ts`)
    await writeFile(file, Buffer.from(await part.arrayBuffer()))
    const probe = JSON.parse(
      (await run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file])).stdout,
    )
    assert.equal(probe.streams[0].codec_type, 'audio')
  }
  // The snapshot is the owner's own: other leases, flags and names are refused.
  const viewSegment = new URL(at, 'http://x')
  assert.equal((await handleRequest(store, request(apiPath(at), 'HEAD'))).status, 200)
  const crossed = apiPath(at).replace(`session=${owner.id}`, `session=${child.id}`)
  for (const method of ['GET', 'HEAD']) {
    // The URL's profile binding refuses first; with the child's own profile the
    // buffer gate refuses the limited viewer.
    assert.equal((await handleRequest(store, f.second(crossed, method))).status, 409)
    const own = crossed.replace(`profile=${f.owner.id}`, `profile=${f.child.id}`)
    assert.equal((await handleRequest(store, f.second(own, method))).status, 403)
  }
  // Flags on the oldest retained segment, which is outside the ordinary live set.
  const oldest = apiPath(mediaLines(snapshot)[0])
  assert.equal((await handleRequest(store, request(oldest))).status, 200)
  assert.equal((await handleRequest(store, request(oldest + `&view=${view.id}`))).status, 403)
  assert.equal((await handleRequest(store, request(oldest.replace(view.id, id())))).status, 410)
  for (const method of ['GET', 'HEAD'])
    assert.equal(
      (await handleRequest(store, request(oldest.replace(/&view=[^&]+/, ''), method))).status,
      410,
    )
  assert.equal(
    (await handleRequest(store, request(oldest.replace(/&session=[^&]+/, '')))).status,
    403,
  )
  const notListed = apiPath(at).replace(/native=seg0-\d+/, 'native=seg0-000009999')
  assert.equal((await handleRequest(store, request(notListed))).status, 404)
  assert.equal(viewSegment.searchParams.get('view'), view.id)

  // DVR on the same channel joins the same pipeline and records the live head.
  const live = (await call(request(`tv/timeshift/${owner.id}`))).window.live
  const scheduled = await call(
    request(`recordings/${channel.id}/schedule`, 'POST', { durationSeconds: 10 }),
    201,
  )
  await wait(
    () =>
      ['complete', 'partial', 'failed', 'blocked'].includes(
        recordingDetails(store, f.owner, scheduled.id).state,
      ),
    40000,
    'recording',
  )
  const saved = recordingDetails(store, f.owner, scheduled.id)
  assert.ok(['complete', 'partial'].includes(saved.state), saved.message)
  assert.equal(f.state.rawRequests, 1, 'two viewers and DVR share one provider ingest')
  const recorded = await (
    await handleRequest(store, request(`recordings/${saved.id}/master.m3u8`))
  ).text()
  const recordedTrack = await (
    await handleRequest(store, request(apiPath(mediaLines(recorded)[0])))
  ).text()
  const recordedFirst = await handleRequest(store, request(apiPath(mediaLines(recordedTrack)[0])))
  const recordedLuma = await luma(f.root, Buffer.from(await recordedFirst.arrayBuffer()))
  const recordedClock = (recordedLuma - 16) / 2
  assert.ok(recordedClock >= live - 6, `DVR began at clock ${recordedClock}, live was ${live}`)
  assert.ok(recordedClock > view.position + 4, 'DVR did not capture the rewound range')
  assert.ok(
    !store.one('SELECT id FROM dvr_recordings WHERE id<>? LIMIT 1', saved.id),
    'no recording row for the buffer',
  )

  // Mid-request restriction change: the read completes, the bytes are refused.
  const transport = liveManager(store).sessions.get(owner.id)!.slot.transport!
  const read = transport.retainedSegment.bind(transport)
  transport.retainedSegment = async (...args) => {
    const bytes = await read(...args)
    store.run('UPDATE accounts SET age_limit=12 WHERE id=?', f.owner.accountId)
    return bytes
  }
  const raced = await handleRequest(store, request(apiPath(at)))
  assert.equal(raced.status, 403)
  transport.retainedSegment = read
  const revoked = await call(request(`tv/session/${owner.id}`, 'POST'))
  assert.equal(revoked.timeshift.reason, 'restricted')
  assert.equal(revoked.timeshift.view, null)
  assert.equal((await handleRequest(store, request(apiPath(at)))).status, 403)
  // Ordinary live continues for the now-limited owner and the child.
  assert.equal((await handleRequest(store, request(apiPath(owner.streamUrl)))).status, 200)
  store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', f.owner.accountId)
  // Restored entitlement needs a fresh snapshot: the revoked one stays gone.
  assert.equal((await handleRequest(store, request(apiPath(at)))).status, 410)

  // Admin facts: configured maximum and actual buffer, no names or paths.
  const stats = liveManager(store).stats()
  assert.deepEqual(stats.timeshift, { maximumSeconds: 60, error: null })
  const facts = stats.channels[0].timeshift!
  assert.equal(facts.state, 'recording')
  assert.equal(facts.reservedSeconds, 60)
  assert.ok(facts.retainedSeconds >= 16 && facts.retainedBytes > 0)
  assert.ok(!JSON.stringify(stats).includes(store.options.iptvCacheRoot!))
  assert.ok(!JSON.stringify(stats).includes('seg0-'))

  // Last lease releases the pipeline and every retained file exactly once.
  await call(f.second(`tv/session/${child.id}`, 'DELETE'))
  await call(request(`tv/session/${owner.id}`, 'DELETE'))
  await wait(() => liveManager(store).stats().used === 0, 10000, 'slot release')
  await wait(() => f.state.rawActive === 0, 10000, 'ingest release')
  assert.deepEqual((await readdir(store.options.iptvCacheRoot!)).sort(), ['.lock', '.owner'])
})

test('copy mode keeps source frames and both audio tracks in the retained window; quality caps apply to snapshots', async (t) => {
  const f = await fixture(t)
  f.store.options.iptvVideoMode = 'copy'
  const { store, request, channel, call } = f
  const owner = await call(request(`tv/playback/${channel.id}`, 'POST'))
  assert.equal((await handleRequest(store, request(apiPath(owner.streamUrl)))).status, 200)
  await wait(
    async () => (await call(request(`tv/timeshift/${owner.id}`))).window?.live >= 12,
    40000,
    'copy buffer',
  )
  const view = await call(request(`tv/timeshift/${owner.id}`, 'POST', { oldest: true }))
  assert.equal(view.position, view.start)
  const master = await (await handleRequest(store, request(apiPath(view.streamUrl)))).text()
  assert.match(master, /LANGUAGE="en"[\s\S]*LANGUAGE="pt"/)
  const video = mediaLines(master).find((l) => nativeName(l) === 'stream0.m3u8')!
  const playlist = await (await handleRequest(store, request(apiPath(video)))).text()
  assert.ok(!playlist.includes('INDEPENDENT-SEGMENTS'), 'copy mode does not claim independence')
  const segment = await handleRequest(store, request(apiPath(mediaLines(playlist)[1])))
  const bytes = Buffer.from(await segment.arrayBuffer())
  const file = join(f.root, 'copy.ts')
  await writeFile(file, bytes)
  const probe = JSON.parse(
    (await run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file])).stdout,
  )
  const stream = probe.streams.find((s: { codec_type: string }) => s.codec_type === 'video')
  assert.equal(stream.height, 240, 'source dimensions, not a transcode rung')
  assert.ok(
    Math.abs(
      (await luma(f.root, bytes)) - 16 - 2 * Number(/#EXTINF:([\d.]+)/.exec(playlist)![1]),
    ) <= 3,
  )
  // Capped viewers cannot reach the uncapped source rung through a snapshot.
  const capped = await handleRequest(store, request(apiPath(view.streamUrl) + '&cap=180'))
  assert.equal(capped.status, 422)
  await call(request(`tv/session/${owner.id}`, 'DELETE'))
  await wait(() => f.state.rawActive === 0, 10000, 'ingest release')
})

test(
  'the window advances: old points expire with an explicit refusal, files are deleted, and the shared live head never moves backward',
  { timeout: 150000 },
  async (t) => {
    const f = await fixture(t)
    const { store, request, channel, call } = f
    const owner = await call(request(`tv/playback/${channel.id}`, 'POST'))
    assert.equal((await handleRequest(store, request(apiPath(owner.streamUrl)))).status, 200)
    await wait(
      async () => (await call(request(`tv/timeshift/${owner.id}`))).window?.live >= 6,
      40000,
      'buffer',
    )
    const early = await call(request(`tv/timeshift/${owner.id}`, 'POST', { oldest: true }))
    const master = await (await handleRequest(store, request(apiPath(early.streamUrl)))).text()
    const variant = mediaLines(master).find((l) => nativeName(l) === 'stream0.m3u8')!
    const firstSegment = mediaLines(
      await (await handleRequest(store, request(apiPath(variant)))).text(),
    )[0]
    assert.equal((await handleRequest(store, request(apiPath(firstSegment)))).status, 200)
    const dir = join(
      store.options.iptvCacheRoot!,
      (await readdir(store.options.iptvCacheRoot!)).find((n) => /^[a-f0-9]{32}$/.test(n))!,
    )
    let previous = 0
    await wait(
      async () => {
        const s = await call(request(`tv/timeshift/${owner.id}`))
        assert.ok(s.window.live >= previous, 'the live head never moves backward')
        previous = s.window.live
        // Renditions prune independently; past 4 s every rendition has moved on.
        return s.window.oldest >= 4
      },
      110000,
      'window eviction',
    )
    const status = await call(request(`tv/timeshift/${owner.id}`))
    assert.ok(
      status.window.live - status.window.oldest <= 62 &&
        status.window.live - status.window.oldest >= 56,
    )
    assert.ok(!(await readdir(dir)).includes('seg0-000000000.ts'), 'evicted files are deleted')
    // The early snapshot still exists, but its pruned media is refused, not substituted.
    const gone = await handleRequest(store, request(apiPath(firstSegment)))
    assert.equal(gone.status, 410)
    assert.match((await gone.json()).error, /expired/)
    const stale = await handleRequest(store, request(`tv/timeshift/${owner.id}`, 'POST', { at: 0 }))
    assert.equal(stale.status, 410)
    assert.match((await stale.json()).error, /oldest available point or return to live/)
    const oldest = await call(request(`tv/timeshift/${owner.id}`, 'POST', { oldest: true }))
    assert.equal(oldest.position, status.window.oldest >= oldest.oldest ? oldest.position : -1)
    assert.ok(oldest.position >= status.window.oldest)
    // Return to live: dropping the snapshot leaves the ordinary lease playing.
    await call(request(`tv/timeshift/${owner.id}`, 'DELETE'))
    assert.equal((await call(request(`tv/timeshift/${owner.id}`))).view, null)
    assert.equal((await handleRequest(store, request(apiPath(owner.streamUrl)))).status, 200)
    assert.equal(f.state.rawRequests, 1)
    await call(request(`tv/session/${owner.id}`, 'DELETE'))
    await wait(() => liveManager(store).stats().used === 0, 10000, 'slot release')
    await wait(() => f.state.rawActive === 0, 10000, 'ingest release')
    assert.deepEqual((await readdir(store.options.iptvCacheRoot!)).sort(), ['.lock', '.owner'])
  },
)

test('off, invalid, full-cache and provider-HLS channels keep ordinary live and refuse the feature truthfully without provider calls', async (t) => {
  const f = await fixture(t, '')
  const { store, request, channel, call } = f
  delete store.options.iptvTimeshiftMinutes
  // Off (default): FFmpeg deletes its own segments exactly as before.
  let lease = await call(request(`tv/playback/${channel.id}`, 'POST'))
  assert.equal(lease.timeshift.reason, 'off')
  assert.equal((await handleRequest(store, request(apiPath(lease.streamUrl)))).status, 200)
  const dir = join(
    store.options.iptvCacheRoot!,
    (await readdir(store.options.iptvCacheRoot!)).find((n) => /^[a-f0-9]{32}$/.test(n))!,
  )
  await wait(
    async () => (await readdir(dir)).some((n) => n === 'seg0-000000010.ts'),
    40000,
    'off pipeline',
  )
  await wait(
    async () => !(await readdir(dir)).includes('seg0-000000000.ts'),
    10000,
    'FFmpeg deletion',
  )
  assert.equal(liveManager(store).sessions.get(lease.id)!.slot.transport!.timeshift, null)
  const off = await handleRequest(store, request(`tv/timeshift/${lease.id}`, 'POST', { behind: 4 }))
  assert.equal(off.status, 409)
  assert.match((await off.json()).error, /not turned on/)
  // Enabling while it runs: the pipeline is not restarted or preempted.
  store.options.iptvTimeshiftMinutes = '5'
  assert.equal((await call(request(`tv/timeshift/${lease.id}`))).reason, 'restart')
  // Invalid: refused explicitly, never quietly enabled.
  store.options.iptvTimeshiftMinutes = '45'
  assert.equal((await call(request(`tv/timeshift/${lease.id}`))).reason, 'invalid')
  assert.match(liveManager(store).stats().timeshift!.error!, /0 \(off\) to 30/)
  await call(request(`tv/session/${lease.id}`, 'DELETE'))
  await wait(
    () => liveManager(store).stats().used === 0 && f.state.rawActive === 0,
    10000,
    'release',
  )
  lease = await call(request(`tv/playback/${channel.id}`, 'POST'))
  assert.equal((await handleRequest(store, request(apiPath(lease.streamUrl)))).status, 200)
  assert.equal(liveManager(store).sessions.get(lease.id)!.slot.transport!.timeshift, null)
  await call(request(`tv/session/${lease.id}`, 'DELETE'))
  await wait(
    () => liveManager(store).stats().used === 0 && f.state.rawActive === 0,
    10000,
    'release',
  )
  // Full cache: the extended reservation does not fit, ordinary live still plays.
  store.options.iptvTimeshiftMinutes = '30'
  store.options.iptvCacheBytes = 64 * 1048576
  liveManager(store).cache?.close()
  liveManager(store).cache = null
  lease = await call(request(`tv/playback/${channel.id}`, 'POST'))
  const master = await handleRequest(store, request(apiPath(lease.streamUrl)))
  assert.equal(master.status, 200, await master.clone().text())
  const capacity = await call(request(`tv/timeshift/${lease.id}`))
  assert.equal(capacity.reason, 'capacity')
  assert.match(capacity.message, /Live TV still works/)
  assert.equal(liveManager(store).stats().channels[0].timeshift!.state, 'capacity')
  await call(request(`tv/session/${lease.id}`, 'DELETE'))
  await wait(
    () => liveManager(store).stats().used === 0 && f.state.rawActive === 0,
    10000,
    'release',
  )
  // Provider HLS: ordinary live. This fixture is an ended (VOD) playlist, so the
  // provider buffer (docs/provider-hls-timeshift.md) refuses its shape; once
  // refused, the feature makes no further provider call.
  store.options.iptvTimeshiftMinutes = '5'
  store.options.iptvCacheBytes = 1024 * 1048576
  liveManager(store).cache?.close()
  liveManager(store).cache = null
  f.state.root = '/master.m3u8'
  await refreshTv(store, true)
  const hlsChannel = store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id
  lease = await call(request(`tv/playback/${hlsChannel}`, 'POST'))
  assert.equal(lease.timeshift.reason, 'starting')
  assert.match(
    await (await handleRequest(store, request(apiPath(lease.streamUrl)))).text(),
    /#EXT-X-STREAM-INF/,
  )
  await wait(
    async () => (await call(request(`tv/timeshift/${lease.id}`))).reason === 'provider',
    10000,
    'provider shape refusal',
  )
  const provider = await call(request(`tv/timeshift/${lease.id}`))
  assert.equal(provider.reason, 'provider')
  assert.match(provider.message, /stream type: it is not a rolling live stream/)
  const before = f.state.requests.length
  const denied = await handleRequest(
    store,
    request(`tv/timeshift/${lease.id}`, 'POST', { behind: 10 }),
  )
  assert.equal(denied.status, 409)
  assert.equal(f.state.requests.length, before, 'no provider request for a denied feature request')
  const guessed = await handleRequest(store, request(apiPath(lease.streamUrl) + `&view=${id()}`))
  assert.equal(guessed.status, 409)
  assert.equal(f.state.requests.length, before)
  // Strict bounded inputs.
  for (const bad of [
    {},
    { at: 1, behind: 1 },
    { behind: -1 },
    { behind: 4000 },
    { at: 'x' },
    { oldest: false },
    { behind: 1, extra: 1 },
  ])
    assert.equal(
      (await handleRequest(store, request(`tv/timeshift/${lease.id}`, 'POST', bad))).status,
      400,
      JSON.stringify(bad),
    )
  // Another viewer's lease cannot be inspected or used.
  await selectProfile(store, f.device2, f.owner.id)
  assert.equal((await handleRequest(store, f.second(`tv/timeshift/${lease.id}`))).status, 403)
  assert.equal(
    (await handleRequest(store, f.second(`tv/timeshift/${lease.id}`, 'POST', { behind: 1 })))
      .status,
    403,
  )
})
