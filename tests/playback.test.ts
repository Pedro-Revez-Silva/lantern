import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, readFile, rm, rename, utimes, symlink } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Store, id, digest, seedDemo } from '../src/server/store.ts'
import {
  active,
  attachAccount,
  selectProfile,
  profiles,
  titleDto,
  titleRow,
} from '../src/server/domain.ts'
import {
  startPlayback,
  playbackResource,
  playbackStats,
  stopPlayback,
  playbackLevels,
  playbackInternals,
  recordPlaybackMetrics,
  recentPlaybackMetrics,
} from '../src/server/playback.ts'
import { PlaybackCache } from '../src/server/playback-cache.ts'
import { handleRequest } from '../src/server/http.ts'
const run = promisify(execFile)
async function fixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'playback-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const media = join(root, 'media')
  await mkdir(media)
  const path = join(media, 'fixture.mp4'),
    sub = join(media, 'subtitle.srt')
  await writeFile(sub, '1\n00:00:01,000 --> 00:00:03,000\nEmbedded caption fixture.\n')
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
    '-i',
    sub,
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-map',
    '2:a',
    '-map',
    '3:s',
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
    '-c:s',
    'mov_text',
    '-metadata:s:a:0',
    'language=eng',
    '-metadata:s:a:1',
    'language=por',
    '-metadata:s:a:1',
    'title=Portugal audio fixture',
    '-metadata:s:s:0',
    'language=eng',
    '-y',
    path,
  ])
  const store = new Store(':memory:', {
    demo: true,
    mediaRoot: media,
    playbackCacheRoot: join(root, 'cache'),
    playbackCacheBytes: 64 * 1048576,
    playbackConcurrency: 2,
  })
  await seedDemo(store)
  t.after(() => store.close())
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  store.run(
    'INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES (?,?,?,?,?,?)',
    'video',
    'sintel',
    path,
    'video/mp4',
    18,
    '720p',
  )
  const pedro = active(store, device),
    kids = profiles(store, device).find((p) => p.id === 'kids')!
  const req = (path: string, method = 'GET', body?: unknown, profile = 'pedro') =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'X-Lantern-Profile': profile,
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  const resource = (session: string, path: string) =>
    playbackResource(store, pedro, device, session, path, req(`playback/${session}/${path}`))
  return { store, pedro, kids, device, path, root, media, req, resource }
}
test('media diagnostics accept exactly 64 KiB and reject one additional byte', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const bin = await mkdtemp(join(base, 'playback-diagnostics-'))
  t.after(() => rm(bin, { recursive: true, force: true }))
  await writeFile(
    join(bin, 'ffmpeg'),
    `#!${process.execPath}
process.stderr.write('x'.repeat(Number(process.argv[4])))
`,
    { mode: 0o700 },
  )
  const originalPath = process.env.PATH
  process.env.PATH = `${bin}:${originalPath ?? ''}`
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
  })

  const received: string[] = []
  const collect = (diagnostics: string) => {
    received.push(diagnostics)
  }
  const runWithDiagnostics = (bytes: number) =>
    playbackInternals.processFile(
      'ffmpeg',
      [String(bytes)],
      undefined,
      5000,
      undefined,
      undefined,
      undefined,
      collect,
    )
  await runWithDiagnostics(65536)
  assert.deepEqual(received, ['x'.repeat(65536)])
  await assert.rejects(runWithDiagnostics(65537), /The media diagnostics response is too large/)
  assert.equal(received.length, 1)
})

test('native playback enumerates tracks, creates real ladders and enforces profile/device/source authorization', async (t) => {
  const { store, pedro, kids, device, req, resource } = await fixture(t)
  const session = await startPlayback(store, pedro, device, {
    fileId: 'video',
    mode: 'auto',
    cap: null,
  })
  assert.equal(session.audio.length, 2)
  assert.equal(session.subtitles[0].language, 'en')
  assert.ok(session.levels.some((l) => l.height === 360))
  assert.ok(session.levels.some((l) => l.height === 720))
  const master = await (await resource(session.id, 'master.m3u8')).text()
  assert.match(master, /RESOLUTION=1280x720/)
  const capped = await playbackResource(
    store,
    pedro,
    device,
    session.id,
    'master.m3u8',
    req(`playback/${session.id}/master.m3u8?cap=360`),
  )
  assert.equal((await capped.text()).includes('1280x720'), false)
  await assert.rejects(
    playbackResource(store, pedro, 'other', session.id, 'master.m3u8', req('x')),
    /no longer available/,
  )
  await assert.rejects(
    playbackResource(store, kids, device, session.id, 'master.m3u8', req('x')),
    /no longer available/,
  )
  store.options.mediaRoot = join(store.options.mediaRoot!, 'unconfigured')
  assert.equal(titleDto(store, pedro, titleRow(store, pedro, 'sintel')).available, false)
  await assert.rejects(resource(session.id, 'master.m3u8'), /outside/)
})
test('generated ABR segments decode independently, align their timelines and cache without modifying the source', async (t) => {
  const { store, pedro, device, path, root, resource } = await fixture(t),
    original = digest((await readFile(path)).toString('base64'))
  const session = await startPlayback(store, pedro, device, {
    fileId: 'video',
    mode: 'auto',
    cap: null,
  })
  const starts: number[] = []
  for (const [quality, index] of [
    [360, 0],
    [720, 0],
    [360, 1],
  ]) {
    const response = await resource(session.id, `segment/${quality}/${index}.ts`)
    assert.equal(response.status, 200)
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.equal(bytes[0], 0x47)
    const segment = join(root, `segment-${quality}-${index}.ts`)
    await writeFile(segment, bytes)
    const result = await run('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height,start_time',
      '-of',
      'json',
      segment,
    ])
    const stream = JSON.parse(result.stdout).streams[0]
    assert.equal(stream.height, quality)
    starts.push(Number(stream.start_time))
    await run('ffmpeg', ['-v', 'error', '-i', segment, '-frames:v', '1', '-f', 'null', '-'])
  }
  assert.ok(Math.abs(starts[0] - starts[1]) < 0.05)
  assert.ok(Math.abs(starts[2] - starts[0] - 8) < 0.1)
  const before = playbackStats(store).renders
  const cached = await resource(session.id, 'segment/360/0.ts')
  await cached.arrayBuffer()
  assert.equal(playbackStats(store).renders, before)
  assert.ok(playbackStats(store).hits > 0)
  assert.equal(digest((await readFile(path)).toString('base64')), original)
})
test('embedded captions, explicit audio selection and progressive remux use the native authenticated contract', async (t) => {
  const { store, pedro, device, resource } = await fixture(t)
  const s = await startPlayback(store, pedro, device, {
    fileId: 'video',
    mode: 'auto',
    cap: 360,
    audioTrack: 2,
  })
  assert.equal(s.selectedAudio, 2)
  const text = await (await resource(s.id, `subtitle/${s.subtitles[0].index}.vtt`)).text()
  assert.match(text, /WEBVTT/)
  assert.match(text, /Embedded caption fixture/)
  const remux = await startPlayback(store, pedro, device, {
    fileId: 'video',
    mode: 'remux',
    cap: null,
    audioTrack: 1,
    startTime: 13.2,
  })
  assert.ok(remux.startTime <= 13.2 && remux.startTime >= 11.8)
  const response = await resource(remux.id, 'remux.mp4')
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.ok(bytes.includes(Buffer.from('moof')))
  stopPlayback(store, pedro, device, s.id)
  await assert.rejects(resource(s.id, 'master.m3u8'), /no longer available/)
})
test('playback and preference endpoints reject stale sessions and preserve independent quality/audio/subtitle choices', async (t) => {
  const { store, req } = await fixture(t)
  const anonymous = await handleRequest(
    store,
    new Request('http://lantern.local/api/playback', {
      method: 'POST',
      headers: { 'X-Lantern-Request': '1' },
      body: JSON.stringify({ fileId: 'video' }),
    }),
  )
  assert.equal(anonymous.status, 401)
  assert.equal(
    (await handleRequest(store, req('playback', 'POST', { fileId: 'video' }, 'sofia'))).status,
    409,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        req('preferences', 'POST', { qualityCap: 360, audioLanguage: 'pt-PT' }),
      )
    ).status,
    200,
  )
  assert.equal(
    (await handleRequest(store, req('preferences', 'POST', { subtitleLanguage: 'en' }))).status,
    200,
  )
  const prefs = await (await handleRequest(store, req('preferences'))).json()
  assert.equal(prefs.qualityCap, 360)
  assert.equal(prefs.audioLanguage, 'pt-PT')
})
test('cache eviction respects quota, active readers, ownership and media-root boundaries', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(':memory:', {
    playbackCacheRoot: join(root, 'cache'),
    playbackCacheBytes: 65536,
  })
  t.after(() => store.close())
  const cache = new PlaybackCache(store),
    build = async (path: string) => {
      await writeFile(path, Buffer.alloc(40000, 1))
    }
  const one = await cache.get(digest('one'), 'ts', 45056, build)
  await assert.rejects(cache.get(digest('two'), 'ts', 45056, build), /cache is busy/)
  cache.releaseEntry(one)
  const two = await cache.get(digest('two'), 'ts', 45056, build)
  cache.releaseEntry(two)
  assert.ok(cache.stats().bytes <= 65536)
  assert.equal(cache.stats().files, 1)
  const other = new Store(':memory:', {
    mediaRoot: root,
    playbackCacheRoot: join(root, 'source-cache'),
  })
  t.after(() => other.close())
  await assert.rejects(
    new PlaybackCache(other).get(digest('blocked'), 'ts', 1000, build),
    /separate/,
  )
})

test('playback telemetry remains profile-owned and independent of viewing completion', async (t) => {
  const { store, pedro, kids, device } = await fixture(t)
  const s = await startPlayback(store, pedro, device, { fileId: 'video', mode: 'auto', cap: 360 })
  const metrics = {
    firstFrameMs: 900,
    stalls: 1,
    bandwidth: 2500000,
    buffer: 16,
    quality: 360,
    droppedFrames: 2,
    position: 8,
  }
  recordPlaybackMetrics(store, pedro, device, s.id, metrics)
  recordPlaybackMetrics(store, pedro, device, s.id, {
    ...metrics,
    firstFrameMs: null,
    stalls: 0,
    position: 10,
  })
  const mine = recentPlaybackMetrics(store, pedro)
  assert.equal(mine.length, 1)
  assert.equal(mine[0].firstFrameMs, 900)
  assert.equal(mine[0].stalls, 1)
  assert.equal(recentPlaybackMetrics(store, kids).length, 0)
  assert.throws(
    () => recordPlaybackMetrics(store, kids, device, s.id, metrics),
    /no longer available/,
  )
  assert.equal(store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
  store.run("UPDATE playback_metrics SET updated_at=datetime('now','-31 days')")
  assert.equal(recentPlaybackMetrics(store, pedro).length, 0)
})
test('cache reservations, shared renders and queued cancellation preserve bounded resources', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'cache-races-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(':memory:', {
    playbackCacheRoot: root,
    playbackCacheBytes: 65536,
    playbackConcurrency: 1,
  })
  t.after(() => store.close())
  const cache = new PlaybackCache(store)
  let release = () => {},
    started = () => {}
  const begun = new Promise<void>((r) => {
    started = r
  })
  const build = async (path: string) => {
    started()
    await new Promise<void>((r) => {
      release = r
    })
    await writeFile(path, Buffer.alloc(40000))
  }
  const abort = new AbortController(),
    one = cache.get(digest('shared'), 'ts', 45056, build, abort.signal),
    two = cache.get(digest('shared'), 'ts', 45056, build)
  await begun
  await new Promise<void>((r) => setImmediate(r))
  abort.abort()
  await assert.rejects(one)
  const cancel = new AbortController(),
    queued = cache.get(digest('queued'), 'ts', 45056, build, cancel.signal)
  await new Promise<void>((r) => setImmediate(r))
  cancel.abort()
  await assert.rejects(queued)
  assert.equal(cache.stats().queued, 0)
  release()
  const result = await two
  cache.releaseEntry(result)
  assert.equal(cache.stats().renders, 1)
  assert.equal(cache.stats().active, 0)
  assert.ok(cache.stats().bytes <= 65536)
})

test('software conversion makes a local HEVC source decodable as H.264 and preserves its 25fps cadence', async (t) => {
  const { store, pedro, device, media, resource } = await fixture(t)
  const hevc = join(media, 'hevc.mp4')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=320x180:r=25:d=2',
    '-c:v',
    'libx265',
    '-x265-params',
    'log-level=error:pools=1:frame-threads=1',
    '-threads',
    '1',
    '-y',
    hevc,
  ])
  store.run(
    'INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES (?,?,?,?,?,?)',
    'hevc',
    'sintel',
    hevc,
    'video/mp4',
    2,
    '180p',
  )
  const s = await startPlayback(store, pedro, device, { fileId: 'hevc', mode: 'auto', cap: null })
  assert.equal(s.sourceCodec, 'hevc')
  assert.equal(s.frameRate, 25)
  const response = await resource(s.id, 'segment/180/0.ts'),
    bytes = Buffer.from(await response.arrayBuffer()),
    path = join(media, 'converted.ts')
  await writeFile(path, bytes)
  const output = await run('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=codec_name,r_frame_rate',
    '-of',
    'json',
    path,
  ])
  assert.equal(JSON.parse(output.stdout).streams[0].codec_name, 'h264')
  assert.equal(JSON.parse(output.stdout).streams[0].r_frame_rate, '25/1')
})

test('an allowed filename cannot make playback follow a playlist to media outside its authorized root', async (t) => {
  const { store, pedro, device, path, root, media } = await fixture(t)
  const outside = join(root, 'outside.ts'),
    wrapper = join(media, 'wrapper.mp4')
  await run('ffmpeg', [
    '-v',
    'error',
    '-i',
    path,
    '-t',
    '1',
    '-map',
    '0:v:0',
    '-map',
    '0:a:0',
    '-c',
    'copy',
    '-f',
    'mpegts',
    '-y',
    outside,
  ])
  await symlink(outside, join(media, 'link.ts'))
  await writeFile(wrapper, "ffconcat version 1.0\nfile 'link.ts'\nduration 1.0\n")
  const unrestricted = await run('ffprobe', [
    '-v',
    'error',
    '-protocol_whitelist',
    'file,pipe',
    '-show_format',
    '-of',
    'json',
    wrapper,
  ])
  assert.equal(JSON.parse(unrestricted.stdout).format.format_name, 'concat')
  store.run(
    'INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES (?,?,?,?,?,?)',
    'playlist-wrapper',
    'sintel',
    wrapper,
    'video/mp4',
    1,
    '720p',
  )
  await assert.rejects(
    startPlayback(store, pedro, device, { fileId: 'playlist-wrapper', mode: 'auto', cap: null }),
    /could not|media|convert|format/,
  )
})

test('container restrictions still allow real Matroska video, audio and embedded text captions', async (t) => {
  const { store, pedro, device, path, media, resource } = await fixture(t),
    mkv = join(media, 'fixture.mkv')
  await run('ffmpeg', [
    '-v',
    'error',
    '-i',
    path,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0',
    '-map',
    '0:s:0',
    '-c:v',
    'copy',
    '-c:a',
    'copy',
    '-c:s',
    'srt',
    '-y',
    mkv,
  ])
  store.run(
    'INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES (?,?,?,?,?,?)',
    'matroska',
    'sintel',
    mkv,
    'video/x-matroska',
    18,
    '720p',
  )
  const s = await startPlayback(store, pedro, device, {
    fileId: 'matroska',
    mode: 'auto',
    cap: 360,
  })
  assert.equal(s.sourceCodec, 'h264')
  assert.equal(s.audio[0].language, 'en')
  assert.equal(s.subtitles[0].codec, 'subrip')
  const response = await resource(s.id, 'segment/360/0.ts')
  assert.equal(response.status, 200)
  assert.ok((await response.arrayBuffer()).byteLength > 1000)
  assert.match(
    await (await resource(s.id, `subtitle/${s.subtitles[0].index}.vtt`)).text(),
    /Embedded caption fixture/,
  )
})

test('cache recovery counts recent partials, removes abandoned outputs and preserves foreign files', async (t) => {
  const root = await mkdtemp(resolve('.data/test-tmp/cache-recovery-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stale = join(root, `.part-${id()}.ts`),
    recent = join(root, `.part-${id()}.ts`),
    foreign = join(root, 'personal-file.txt')
  await writeFile(join(root, '.lantern-playback-cache-v1'), 'lantern-playback-cache-v1\n')
  await writeFile(stale, Buffer.alloc(40000))
  await utimes(stale, new Date(0), new Date(0))
  await writeFile(recent, Buffer.alloc(40000))
  await writeFile(foreign, 'Keep this file.')
  const store = new Store(':memory:', { playbackCacheRoot: root, playbackCacheBytes: 65536 })
  t.after(() => store.close())
  const cache = new PlaybackCache(store)
  let rendered = false
  await assert.rejects(
    cache.get(digest('blocked'), 'ts', 45056, async () => {
      rendered = true
    }),
    /cache is busy/,
  )
  assert.equal(rendered, false)
  assert.ok(cache.stats().bytes >= 40000)
  await assert.rejects(readFile(stale), { code: 'ENOENT' })
  assert.equal((await readFile(recent)).length, 40000)
  assert.equal(await readFile(foreign, 'utf8'), 'Keep this file.')
  const unowned = join(root, 'unowned')
  await mkdir(unowned)
  await writeFile(join(unowned, 'original'), 'Preserve me.')
  const other = new Store(':memory:', { playbackCacheRoot: unowned })
  t.after(() => other.close())
  await assert.rejects(
    new PlaybackCache(other).get(digest('foreign'), 'ts', 45056, async () => {}),
    /empty playback cache/,
  )
  assert.equal(await readFile(join(unowned, 'original'), 'utf8'), 'Preserve me.')
})

test('concurrent encoders reserve disk allowance before starting a second render', async (t) => {
  const root = await mkdtemp(resolve('.data/test-tmp/cache-allocation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(':memory:', {
    playbackCacheRoot: root,
    playbackCacheBytes: 65536,
    playbackConcurrency: 2,
  })
  t.after(() => store.close())
  const cache = new PlaybackCache(store)
  let began = () => {},
    release = () => {},
    secondRendered = false
  const started = new Promise<void>((r) => {
    began = r
  })
  const one = cache.get(digest('first'), 'ts', 45056, async (path) => {
    began()
    await new Promise<void>((r) => {
      release = r
    })
    await writeFile(path, Buffer.alloc(40000))
  })
  await started
  await assert.rejects(
    cache.get(digest('second'), 'ts', 45056, async () => {
      secondRendered = true
    }),
    /cache is busy/,
  )
  assert.equal(secondRendered, false)
  release()
  const entry = await one
  cache.releaseEntry(entry)
  assert.ok(cache.stats().bytes <= 65536)
})
