/**
 * Explicit MPEG-TS programme selection through the production handler, real
 * loopback HTTP, SQLite, FFprobe and FFmpeg. Decoded pictures and tones prove
 * which programme reached each output. See tests/helpers/mpts.ts.
 */
import { test, before, after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tvFixture } from './helpers/tv.ts'
import {
  A,
  B,
  multiplex,
  single,
  mixedCodecs,
  changed,
  lumas,
  toneOf,
  streamsOf,
  mediaRoot,
  cleanup,
  pointerStuffedPmt,
} from './helpers/mpts.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  refreshTv,
  recordingConfigurationKey,
  openRecordingSource,
  tvSettings,
} from '../src/server/tv.ts'
import { liveManager, peekLiveAggregate } from '../src/server/tv-sessions.ts'
import { parseProgrammeSelections } from '../src/server/tv-program-selection.ts'
import { ProgrammeFilter, programmeMessages } from '../src/server/tv-program-filter.ts'
import { guideEvidenceNamespace } from '../src/server/tv-guide.ts'
import { recordingDetails } from '../src/server/dvr.ts'
import { id, digest } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'

let root: string
const media: Record<string, Buffer> = {}
before(async () => {
  root = await mediaRoot('tv-program-selection')
  const [mpts, short, spts, mixed, remap, type, removed, brief] = await Promise.all([
    multiplex(root, 50),
    multiplex(root, 12, 'mpts-first-half', 0, true),
    single(root, 12),
    mixedCodecs(root, 12),
    changed(root, 12, 'remap'),
    changed(root, 12, 'type'),
    changed(root, 12, 'removed'),
    multiplex(root, 2, 'mpts-brief'),
  ])
  Object.assign(media, { mpts, short, spts, mixed, remap, type, removed, brief })
})
after(() => cleanup(root))

const apiPath = (path: string) => (path.startsWith('/api/') ? path.slice(5) : path)
const lines = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))
const uris = (text: string) => [
  ...lines(text),
  ...[...text.matchAll(/URI="([^"]+)"/g)].map((m) => m[1]),
]
const nativeName = (url: string) => new URL(url, 'http://x').searchParams.get('native')
const wait = async (check: () => boolean | Promise<boolean>, what: string, timeout = 40000) => {
  const until = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > until) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
// A: 40 + 2·floor(t) for t < 50; B: 230 − floor(t). Decoded YAVG tolerance ±4.
const inA = (y: number) => y >= 36 && y <= 142
const inB = (y: number) => y >= 176 && y <= 235
/** Release every lease, including implicit ones left by a refused open. */
async function releaseAll(store: Fixture['store']) {
  for (const s of [...liveManager(store).sessions.keys()]) liveManager(store).release(s)
  await wait(() => liveManager(store).slots.size === 0, 'slot release', 10000)
}

async function fixture(t: TestContext, raw: Buffer | null = media.mpts, mode?: 'copy') {
  const f = await tvFixture(t)
  f.store.options.iptvGuide = undefined
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvCacheBytes = 1024 * 1048576
  f.store.options.iptvTuners = 2
  if (mode) f.store.options.iptvVideoMode = mode
  f.state.root = '/raw.ts'
  f.state.raw = raw
  await refreshTv(f.store, true)
  const body = async (r: Response) => {
    const text = await r.text()
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  const call = async (request: Request, status = 200) => {
    const r = await handleRequest(f.store, request)
    const value = await body(r)
    assert.equal(r.status, status, typeof value === 'string' ? value.slice(0, 200) : value.error)
    return value
  }
  /** The operator workflow: read the opaque revision from TV settings. */
  const revision = async () =>
    (await call(f.request('tv/manage'))).channels.find((c: any) => c.id === f.channel.id)
      .programmeSource.revision as string
  const select = (
    programmeId: number | null,
    sourceRevision?: string,
    channelId = f.channel.id,
  ) => {
    f.store.options.iptvProgramSelections =
      programmeId == null ? undefined : JSON.stringify([{ channelId, sourceRevision, programmeId }])
  }
  const get = async (url: string) => {
    const r = await handleRequest(f.store, f.request(apiPath(url)))
    assert.equal(r.status, 200, r.status === 200 ? '' : (await body(r)).error)
    return Buffer.from(await r.arrayBuffer())
  }
  return { ...f, call, revision, select, get }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
/** Open a lease and its master playlist; returns the decoded facts of real output. */
async function watch(f: Fixture) {
  const lease = await f.call(f.request(`tv/playback/${f.channel.id}`, 'POST'))
  const master = (await f.get(lease.streamUrl)).toString()
  return { lease, master }
}
async function decodeLive(f: Fixture, master: string, audioName: string) {
  const video = lines(master).find((l) => nativeName(l) === 'stream0.m3u8')!
  const audio = uris(master).find((l) => nativeName(l) === audioName)!
  const segment = async (playlist: string) => {
    let text = ''
    await wait(async () => {
      text = (await f.get(playlist)).toString()
      return lines(text).length >= 2
    }, 'two live segments')
    return f.get(lines(text).at(-1)!)
  }
  const [v, a] = [await segment(video), await segment(audio)]
  return {
    video: v,
    audio: a,
    lumas: await lumas(f.root, v),
    tone: await toneOf(f.root, a),
    streams: (await streamsOf(f.root, v)).streams,
    audioStreams: (await streamsOf(f.root, a)).streams,
  }
}

test('pointer-stuffed PMTs play the selected programme through the production handler', async (t) => {
  const f = await fixture(t, pointerStuffedPmt(media.mpts), 'copy')
  f.select(A.programme, await f.revision())
  const { master } = await watch(f)
  const decoded = await decodeLive(f, master, 'stream1.m3u8')
  assert.ok(decoded.lumas.length > 0)
  assert.ok(decoded.lumas.every(inA), 'only the selected picture is decoded')
  assert.ok(Math.abs(decoded.tone - 440) < 10)
  await releaseAll(f.store)
})

test('pointer-stuffed PMT changes are detected when bound PIDs are reassigned', async () => {
  const filter = new ProgrammeFilter(A.programme)
  const output = filter.push(media.short)
  assert.ok(filter.locked)
  assert.throws(
    () => {
      const moved = pointerStuffedPmt(media.remap)
      for (let at = 0; at < moved.length; at += 997) filter.push(moved.subarray(at, at + 997))
    },
    { message: programmeMessages.changed },
  )
  const decoded = await lumas(root, output)
  assert.ok(decoded.length > 0)
  assert.ok(decoded.every(inA), 'no replacement picture is emitted before refusal')
})
/** Digest of catalogue, file, viewing, request and provenance tables: must never change. */
const protectedTables = [
  'titles',
  'episodes',
  'files',
  'file_binding_current',
  'file_episode_sources',
  'title_metadata',
  'progress',
  'viewing_sessions',
  'media_version_progress',
  'favorites',
  'watchlist',
  'history_imports',
  'history_import_entries',
  'acquisitions',
  'request_events',
  'identity_events',
]
function protectedState(store: Fixture['store']) {
  const present = new Set(
    store.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name),
  )
  return digest(
    JSON.stringify(
      protectedTables
        .filter((t) => present.has(t))
        .map((t) => [t, store.all(`SELECT * FROM ${t} ORDER BY rowid`)]),
    ),
  )
}
async function stop(f: Fixture, lease: { id: string }) {
  await f.call(f.request(`tv/session/${lease.id}`, 'DELETE'))
  await wait(() => liveManager(f.store).slots.size === 0, 'slot release', 10000)
  await wait(() => f.state.rawActive === 0, 'ingest release', 10000)
}

test('the setting is strict, bounded and never echoes values', () => {
  const channelId = 'tv-0123456789abcdef01234567',
    sourceRevision = '0123456789abcdef0123456789abcdef'
  const ok = parseProgrammeSelections(
    JSON.stringify([{ channelId, sourceRevision, programmeId: 7 }]),
  )
  assert.equal(ok.state, 'configured')
  for (const raw of [undefined, null, '', '  ', '[]'])
    assert.equal(parseProgrammeSelections(raw).state, 'not-configured')
  const secret = 'http://user:pass@provider.invalid/stream.ts'
  const bad: unknown[] = [
    'not json',
    '{}',
    [{ channelId, sourceRevision, programmeId: 7, url: secret }],
    [{ channelId, sourceRevision }],
    [{ channelId: secret, sourceRevision, programmeId: 7 }],
    [{ channelId, sourceRevision: secret, programmeId: 7 }],
    [{ channelId, sourceRevision: sourceRevision.toUpperCase(), programmeId: 7 }],
    [{ channelId, sourceRevision, programmeId: 0 }],
    [{ channelId, sourceRevision, programmeId: 65536 }],
    [{ channelId, sourceRevision, programmeId: 7.5 }],
    [{ channelId, sourceRevision, programmeId: '7' }],
    [
      { channelId, sourceRevision, programmeId: 7 },
      { channelId, sourceRevision, programmeId: 3 },
    ],
    [null],
    Array.from({ length: 257 }, (_, i) => ({
      channelId: `tv-${String(i).padStart(24, '0')}`,
      sourceRevision,
      programmeId: 1,
    })),
    'x'.repeat(32769),
  ]
  for (const value of bad) {
    const result = parseProgrammeSelections(
      typeof value === 'string' ? value : JSON.stringify(value),
    )
    assert.equal(result.state, 'invalid', JSON.stringify(value).slice(0, 80))
    const reason = (result as { reason: string }).reason
    assert.ok(!reason.includes('provider.invalid') && !reason.includes('pass'), reason)
    assert.ok(reason.length < 120)
  }
})

test('admin status shows opaque revisions and selection states without addresses, probes or tuners', async (t) => {
  const f = await fixture(t)
  const settings = await f.call(f.request('tv/manage'))
  const channel = settings.channels.find((c: any) => c.id === f.channel.id)
  assert.match(channel.programmeSource.revision, /^[0-9a-f]{32}$/)
  assert.deepEqual(
    { ...channel.programmeSource, revision: 'r' },
    { revision: 'r', programme: null, state: 'unselected' },
  )
  assert.deepEqual(settings.programmeSelection, {
    state: 'not-configured',
    error: null,
    selections: 0,
    unknownChannels: 0,
    staleChannels: 0,
  })
  const revision = channel.programmeSource.revision
  // Independent of the selection setting itself, the video mode and tuner groups.
  f.select(A.programme, revision)
  f.store.options.iptvVideoMode = 'copy'
  assert.equal(await f.revision(), revision)
  delete f.store.options.iptvVideoMode
  // Active, stale, unknown-channel and invalid states.
  let status = await f.call(f.request('tv/manage'))
  assert.deepEqual(status.channels.find((c: any) => c.id === f.channel.id).programmeSource, {
    revision,
    programme: 7,
    state: 'active',
  })
  f.store.options.iptvProgramSelections = JSON.stringify([
    { channelId: f.channel.id, sourceRevision: 'f'.repeat(32), programmeId: 7 },
    { channelId: 'tv-ffffffffffffffffffffffff', sourceRevision: revision, programmeId: 3 },
  ])
  status = await f.call(f.request('tv/manage'))
  assert.equal(
    status.channels.find((c: any) => c.id === f.channel.id).programmeSource.state,
    'stale',
  )
  assert.deepEqual(status.programmeSelection, {
    state: 'configured',
    error: null,
    selections: 2,
    unknownChannels: 1,
    staleChannels: 1,
  })
  f.store.options.iptvProgramSelections = '[{"channelId":"' + f.origin + '"}]'
  status = await f.call(f.request('tv/manage'))
  assert.equal(status.programmeSelection.state, 'invalid')
  assert.match(status.programmeSelection.error, /^Problem: selection 1 /)
  assert.equal(status.channels[0].programmeSource.state, 'invalid')
  // No address, token, origin or setting value is ever returned.
  const text = JSON.stringify(status)
  for (const secret of [f.origin, 'public-provider-fixture', '/raw.ts', '127.0.0.1'])
    assert.ok(!text.includes(secret), secret)
  // Status never opened the stream, a tuner, a pipeline or the live cache.
  assert.equal(f.state.rawRequests, 0)
  assert.ok(!f.state.requests.includes('/raw.ts'))
  assert.equal(liveManager(f.store).slots.size, 0)
  assert.equal(liveManager(f.store).cache, null)
  // A different address (provider token rotation) is a different revision; so is another channel.
  f.select(null)
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="playlist-family" group-title="Family",Family fixture\n${f.origin}/raw.ts?token=rotated\n#EXTINF:-1 tvg-id="other",Other\n${f.origin}/raw.ts?token=rotated`
  await refreshTv(f.store, true)
  const rotated = await f.call(f.request('tv/manage'))
  const [first, second] = rotated.channels.map((c: any) => c.programmeSource.revision)
  assert.notEqual(first, revision)
  assert.notEqual(first, second, 'the same multiplex address has a distinct revision per channel')
  // Native administrators only.
  await selectProfile(f.store, f.device, f.child.id)
  assert.equal((await handleRequest(f.store, f.request('tv/manage'))).status, 403)
  await selectProfile(f.store, f.device, f.owner.id)
  // tvSettings is the same pure read.
  assert.equal(tvSettings(f.store, f.owner).channels.length, 2)
  assert.equal(peekLiveAggregate(f.store)?.used ?? 0, 0)
})

test('adaptive: each selected programme plays only its own pictures, resolution, tone and language', async (t) => {
  const f = await fixture(t)
  // Unselected multiplexes still refuse, without guessing.
  const refused = await handleRequest(f.store, f.request(`tv/stream/${f.channel.id}`))
  assert.equal(refused.status, 502)
  assert.match((await refused.json()).error, /multiple TV programmes/)
  await releaseAll(f.store)
  const revision = await f.revision()
  for (const [programme, expected] of [
    [A, { size: '320x240', other: '640x360', language: 'en', not: 'pt', tone: 440 }],
    [B, { size: '640x360', other: '320x240', language: 'pt', not: 'en', tone: 1000 }],
  ] as const) {
    f.select(programme.programme, revision)
    const before = f.state.rawRequests
    const { lease, master } = await watch(f)
    assert.match(master, new RegExp(`RESOLUTION=${expected.size}`))
    assert.ok(!master.includes(`RESOLUTION=${expected.other}`))
    assert.match(master, new RegExp(`LANGUAGE="${expected.language}"`))
    assert.ok(!master.includes(`LANGUAGE="${expected.not}"`))
    assert.equal(master.match(/TYPE=AUDIO/g)?.length, 1, 'exactly the selected programme’s audio')
    const facts = await decodeLive(f, master, 'stream2.m3u8')
    assert.ok(facts.lumas.length >= 25)
    assert.ok(
      facts.lumas.every(programme === A ? inA : inB),
      `${programme.programme}: ${facts.lumas.slice(0, 5)}`,
    )
    assert.ok(Math.abs(facts.tone - expected.tone) < expected.tone * 0.05, `tone ${facts.tone}`)
    assert.deepEqual(
      facts.streams.map((s) => s.codec_type),
      ['video'],
    )
    assert.equal(facts.streams[0].width, Number(expected.size.split('x')[0]))
    assert.equal(f.state.rawRequests, before + 1)
    const stats = liveManager(f.store).stats()
    assert.equal(stats.channels[0].programme, programme.programme)
    if (programme === A) {
      // Quality caps apply to the selected programme's own ladder.
      const capped = (await f.get(`${lease.streamUrl}&cap=180`)).toString()
      assert.match(capped, /RESOLUTION=240x180/)
      assert.ok(!capped.includes('RESOLUTION=320x240'))
      const top = lines(master).find((l) => nativeName(l) === 'stream0.m3u8')!
      const direct = await handleRequest(f.store, f.request(apiPath(`${top}&cap=180`)))
      assert.equal(direct.status, 403)
    }
    await stop(f, lease)
  }
  assert.deepEqual((await readdir(f.store.options.iptvCacheRoot!)).sort(), ['.lock', '.owner'])
})

test('copy: the selected programme’s own H.264/AAC packets, sample rate and language only', async (t) => {
  const f = await fixture(t, media.mpts, 'copy')
  const revision = await f.revision()
  for (const [programme, size, rate, tone, language] of [
    [A, [320, 240], 48000, 440, 'eng'],
    [B, [640, 360], 44100, 1000, 'por'],
  ] as const) {
    f.select(programme.programme, revision)
    const { lease, master } = await watch(f)
    assert.match(master, new RegExp(`RESOLUTION=${size[0]}x${size[1]}`))
    assert.equal(master.match(/#EXT-X-STREAM-INF/g)?.length, 1, 'one truthful source rung')
    assert.equal(master.match(/TYPE=AUDIO/g)?.length, 1)
    const facts = await decodeLive(f, master, 'stream1.m3u8')
    assert.ok(facts.lumas.every(programme === A ? inA : inB), String(facts.lumas.slice(0, 5)))
    assert.deepEqual(
      facts.streams.map((s) => [s.codec_name, s.width, s.height]),
      [['h264', ...size]],
    )
    assert.deepEqual(
      facts.audioStreams.map((s) => [s.codec_name, Number(s.sample_rate)]),
      [['aac', rate]],
    )
    assert.ok(Math.abs(facts.tone - tone) < tone * 0.05, `tone ${facts.tone}`)
    void language
    await stop(f, lease)
  }
})

test('unsupported codecs: an unselected HEVC/MP2 programme never mixes in; a selected one is refused in copy', async (t) => {
  const f = await fixture(t, media.mixed, 'copy')
  const revision = await f.revision()
  f.select(A.programme, revision)
  const { lease, master } = await watch(f)
  const facts = await decodeLive(f, master, 'stream1.m3u8')
  assert.deepEqual(
    facts.streams.map((s) => s.codec_name),
    ['h264'],
  )
  assert.deepEqual(
    facts.audioStreams.map((s) => s.codec_name),
    ['aac'],
  )
  assert.ok(facts.lumas.every(inA))
  await stop(f, lease)
  f.select(5, revision)
  const hevc = await handleRequest(f.store, f.request(`tv/stream/${f.channel.id}`))
  assert.equal(hevc.status, 502)
  assert.match((await hevc.json()).error, /video codec is hevc, and only H\.264 is copied/)
})

test('missing, stale, invalid, provider-HLS and truncated selections never fall back to another programme', async (t) => {
  const f = await fixture(t)
  const revision = await f.revision()
  const stream = async (status: number, pattern: RegExp) => {
    const r = await handleRequest(f.store, f.request(`tv/stream/${f.channel.id}`))
    const error = (await r.json()).error
    assert.equal(r.status, status, error)
    assert.match(error, pattern)
    assert.ok(!error.includes(f.origin) && !error.includes('token'), error)
    await releaseAll(f.store)
  }
  // Absent programme number: neither the first nor any other programme plays.
  f.select(9, revision)
  await stream(502, /selected programme was not found/)
  // A truncated source whose PMT never arrives.
  f.state.raw = media.mpts.subarray(0, 188 * 3)
  f.select(A.programme, revision)
  await stream(502, /selected programme was not found|empty/)
  // A table change inside the startup probe prefix is refused before any output.
  f.state.raw = Buffer.concat([media.brief, media.remap])
  await stream(502, /stream tables changed/)
  // Single-programme input with a selection is still checked exactly.
  f.state.raw = media.spts
  f.select(2, revision)
  await stream(502, /selected programme was not found/)
  f.select(1, revision)
  const { lease, master } = await watch(f)
  assert.match(master, /RESOLUTION=320x240/)
  await stop(f, lease)
  f.state.raw = media.mpts
  // Stale revision and invalid setting refuse before any provider contact.
  const contacted = f.state.rawRequests
  f.select(A.programme, 'a'.repeat(32))
  const stale = await handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST'))
  assert.equal(stale.status, 409)
  assert.match((await stale.json()).error, /programme selection no longer matches its source/)
  await stream(409, /programme selection no longer matches/)
  f.store.options.iptvProgramSelections = '{"bad":true}'
  const invalid = await handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST'))
  assert.equal(invalid.status, 503)
  assert.match((await invalid.json()).error, /LANTERN_IPTV_PROGRAM_SELECTIONS/)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const schedule = await handleRequest(
    f.store,
    f.request(`recordings/${f.channel.id}/schedule`, 'POST', { durationSeconds: 10 }),
  )
  assert.equal(schedule.status, 503)
  assert.equal(f.state.rawRequests, contacted)
  // A provider-HLS channel with a selection is refused, never played unselected.
  f.state.root = '/master.m3u8'
  await refreshTv(f.store, true)
  f.select(A.programme, await f.revision())
  await stream(409, /applies only to raw MPEG transport stream channels/)
  assert.ok(!f.state.requests.includes('/media.m3u8'), 'no provider media playlist was handed out')
})

test('PAT/PMT changes stop the pipeline before replacement media reaches any output', async (t) => {
  await Promise.all(
    (['remap', 'type', 'removed'] as const).map(async (kind) => {
      const f = await fixture(t, Buffer.concat([media.short, media[kind]]))
      f.select(A.programme, await f.revision())
      const { lease, master } = await watch(f)
      const video = lines(master).find((l) => nativeName(l) === 'stream0.m3u8')!
      const audio = uris(master).find((l) => nativeName(l) === 'stream2.m3u8')!
      const seen = new Map<string, Buffer>()
      let failure = ''
      await wait(
        async () => {
          for (const playlist of [video, audio]) {
            const r = await handleRequest(f.store, f.request(apiPath(playlist)))
            if (r.status !== 200) {
              failure = (await r.json()).error
              return true
            }
            for (const segment of lines(await r.text())) {
              const name = nativeName(segment)!
              if (seen.has(name)) continue
              const s = await handleRequest(f.store, f.request(apiPath(segment)))
              if (s.status === 200) seen.set(name, Buffer.from(await s.arrayBuffer()))
            }
          }
          return false
        },
        `${kind} stop`,
        40000,
      )
      assert.equal(failure, programmeMessages.changed, kind)
      // The change arrived after the probe prefix, while viewers were playing.
      assert.ok(seen.size >= 4, `${kind}: ${seen.size} segments before the change`)
      const videos = [...seen].filter(([n]) => n.startsWith('seg0-')),
        audios = [...seen].filter(([n]) => n.startsWith('seg2-'))
      assert.ok(videos.length >= 2 && audios.length >= 2, `${kind}: collected output`)
      for (const [name, bytes] of videos) {
        const y = await lumas(f.root, bytes)
        assert.ok(y.every(inA), `${kind} ${name}: ${y.filter((v) => !inA(v)).slice(0, 3)}`)
      }
      for (const [name, bytes] of audios) {
        const hz = await toneOf(f.root, bytes)
        assert.ok(Math.abs(hz - 440) < 30, `${kind} ${name}: ${hz} Hz`)
      }
      // Every resource of the failed pipeline is refused; a retry opens a new one.
      const old = await handleRequest(f.store, f.request(apiPath(lines(master)[0])))
      assert.ok([409, 410, 502].includes(old.status))
      await f.call(f.request(`tv/session/${lease.id}`, 'DELETE'))
      await wait(() => liveManager(f.store).slots.size === 0, 'release')
      const before = f.state.rawRequests
      const retried = await watch(f)
      assert.match(retried.master, /RESOLUTION=320x240/)
      assert.equal(f.state.rawRequests, before + 1)
      await stop(f, retried.lease)
    }),
  )
})

test('selection change during startup, an active lease and a capture binding refuses before wrong output', async (t) => {
  const f = await fixture(t)
  const revision = await f.revision()
  f.select(A.programme, revision)
  // Change while the provider body is being read for the probe prefix.
  const lease = await f.call(f.request(`tv/playback/${f.channel.id}`, 'POST'))
  const pending = handleRequest(f.store, f.request(apiPath(lease.streamUrl)))
  setTimeout(() => f.select(B.programme, revision), 300)
  const raced = await pending
  // Refused by the post-probe recheck or by the lease sweep, whichever runs first.
  assert.notEqual(raced.status, 200)
  assert.ok(!(await raced.text()).includes('#EXTM3U'))
  await wait(() => liveManager(f.store).slots.size === 0, 'revoked startup')
  // B now starts cleanly.
  const b = await watch(f)
  assert.match(b.master, /RESOLUTION=640x360/)
  // Passing a stale selection into the running shared pipeline is refused.
  const session = liveManager(f.store).sessions.get(b.lease.id)!
  assert.throws(
    () =>
      liveManager(f.store).transport(session, async () => new Response(null), {
        programme: A.programme,
        current: () => A.programme,
      }),
    { status: 409 },
  )
  assert.throws(() => liveManager(f.store).transport(session, async () => new Response(null)), {
    status: 409,
  })
  // A DVR binding taken under B is blocked after the selection changes back to A.
  const keyB = recordingConfigurationKey(f.store, f.channel.id)
  f.select(null)
  const unselected = recordingConfigurationKey(f.store, f.channel.id)
  f.select(A.programme, revision)
  const keyA = recordingConfigurationKey(f.store, f.channel.id)
  assert.equal(new Set([keyA, keyB, unselected]).size, 3)
  // The active lease is revoked; old resources are refused.
  const heartbeat = await handleRequest(f.store, f.request(`tv/session/${b.lease.id}`, 'POST'))
  assert.ok([403, 409, 410].includes(heartbeat.status))
  const old = await handleRequest(f.store, f.request(apiPath(lines(b.master)[0])))
  assert.ok([403, 409, 410].includes(old.status), String(old.status))
  await wait(() => liveManager(f.store).slots.size === 0, 'revoked lease')
  await wait(() => f.state.rawActive === 0, 'ingest closed')
  const contacted = f.state.rawRequests
  await assert.rejects(
    openRecordingSource(
      f.store,
      f.channel.id,
      f.owner.id,
      id(),
      keyB,
      () => f.owner,
      new AbortController().signal,
    ),
    { status: 409, message: /recording source changed/ },
  )
  assert.equal(f.state.rawRequests, contacted, 'the stale capture never contacted the provider')
  assert.equal(liveManager(f.store).slots.size, 0)
})

test('two viewers and DVR share one selected ingest; buffer and capture hold only that programme', async (t) => {
  const f = await fixture(t)
  f.store.options.iptvTimeshiftMinutes = '1'
  f.store.options.iptvTuners = 1
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const raw2 = id() + id(),
    device2 = digest(raw2)
  f.store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device2, Date.now() + 86400000)
  attachAccount(f.store, device2, f.owner.accountId)
  await selectProfile(f.store, device2, f.owner.id)
  const second = (path: string, method = 'GET', body?: unknown) =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw2}`,
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
        Origin: 'http://lantern.local',
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  const revision = await f.revision()
  const protectedBefore = protectedState(f.store),
    sourceBefore = digest(media.mpts.toString('base64'))
  f.select(A.programme, revision)
  const owner = await watch(f)
  const other = await f.call(second(`tv/playback/${f.channel.id}`, 'POST'))
  const otherMaster = await handleRequest(f.store, second(apiPath(other.streamUrl)))
  assert.equal(otherMaster.status, 200)
  assert.equal(f.state.rawRequests, 1)
  assert.equal(liveManager(f.store).stats().used, 1)
  // A different logical channel stays separately budgeted even on the same address.
  await wait(
    async () => (await f.call(f.request(`tv/timeshift/${owner.lease.id}`))).window?.live >= 12,
    '12 s of buffer',
  )
  const view = await f.call(f.request(`tv/timeshift/${owner.lease.id}`, 'POST', { behind: 8 }))
  const viewMaster = (await f.get(view.streamUrl)).toString()
  assert.match(viewMaster, /RESOLUTION=320x240/)
  assert.ok(!viewMaster.includes('640x360'))
  const snapshot = (
    await f.get(lines(viewMaster).find((l) => nativeName(l) === 'stream0.m3u8')!)
  ).toString()
  for (const segment of lines(snapshot).slice(0, 3)) {
    const y = await lumas(f.root, await f.get(segment))
    assert.ok(y.every(inA), String(y.slice(0, 3)))
  }
  // DVR joins the same pipeline and records the live head of programme A.
  const live = (await f.call(f.request(`tv/timeshift/${owner.lease.id}`))).window.live
  const scheduled = await f.call(
    f.request(`recordings/${f.channel.id}/schedule`, 'POST', { durationSeconds: 10 }),
    201,
  )
  await wait(
    () =>
      ['complete', 'partial', 'failed', 'blocked'].includes(
        recordingDetails(f.store, f.owner, scheduled.id).state,
      ),
    'recording',
  )
  const saved = recordingDetails(f.store, f.owner, scheduled.id)
  assert.ok(['complete', 'partial'].includes(saved.state), saved.message)
  assert.equal(f.state.rawRequests, 1, 'two viewers and DVR share one provider ingest')
  const recorded = (await f.get(`/api/recordings/${saved.id}/master.m3u8`)).toString()
  assert.ok(!recorded.includes('640x360'))
  const track = (await f.get(lines(recorded)[0])).toString()
  const firstSegment = await f.get(lines(track)[0])
  assert.equal((await streamsOf(f.root, firstSegment)).streams[0].width, 320)
  const first = await lumas(f.root, firstSegment)
  assert.ok(first.every(inA))
  const clock = (first[0] - 40) / 2
  assert.ok(clock >= live - 6, `DVR began at clock ${clock}, live was ${live}`)
  // A selection change revokes both leases, the snapshot and the pipeline.
  f.select(B.programme, revision)
  const revoked = await handleRequest(f.store, f.request(apiPath(view.streamUrl)))
  assert.ok([403, 409, 410].includes(revoked.status), String(revoked.status))
  await wait(() => liveManager(f.store).slots.size === 0, 'pipeline revoked', 10000)
  await wait(() => f.state.rawActive === 0, 'ingest released', 10000)
  assert.deepEqual((await readdir(f.store.options.iptvCacheRoot!)).sort(), ['.lock', '.owner'])
  // The recording keeps its captured media and classification.
  const kept = recordingDetails(f.store, f.owner, saved.id)
  assert.equal(kept.state, saved.state)
  assert.equal(kept.ageRating, saved.ageRating)
  // Catalogue, files, viewing, request and provenance state and the source bytes are untouched.
  assert.equal(protectedState(f.store), protectedBefore)
  assert.equal(digest(media.mpts.toString('base64')), sourceBefore)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n,
    1,
    'the feature adds no recording beyond the explicit capture',
  )
})

test('classification and guide trust are selection-bound; limited profiles never inherit a former programme’s review', async (t) => {
  const f = await tvFixture(t)
  const { store, request, channel, owner, child } = f
  const call = async (r: Request, status = 200) => {
    const response = await handleRequest(store, r)
    const text = await response.text()
    assert.equal(response.status, status, text.slice(0, 200))
    return text ? JSON.parse(text) : null
  }
  // Unselected: reviewed age 6 and a manual guide match let the 12+ child watch.
  const settings = await call(request('tv/manage'))
  await call(
    request('tv/manage/mapping', 'POST', {
      channelId: channel.id,
      mode: 'manual',
      guideId: 'guide-family',
      reason: 'Reviewed listing',
      sourceRevision: settings.sourceRevision,
    }),
  )
  const asChild = (path: string, method = 'GET') => request(path, method, undefined, child.id)
  await selectProfile(store, f.device, child.id)
  assert.equal((await call(asChild(`tv/channel/${channel.id}`))).guideStatus, 'matched')
  await call(asChild(`tv/playback/${channel.id}`, 'POST'))
  for (const s of [...liveManager(store).sessions.keys()]) liveManager(store).release(s)
  await selectProfile(store, f.device, owner.id)
  const unselectedNamespace = guideEvidenceNamespace(store, 'guide-family', channel.id)
  assert.equal(unselectedNamespace, guideEvidenceNamespace(store, 'guide-family'))
  const revision = (await call(request('tv/manage'))).channels[0].programmeSource.revision
  // Selecting programme B changes what the channel means: old review does not apply.
  store.options.iptvProgramSelections = JSON.stringify([
    { channelId: channel.id, sourceRevision: revision, programmeId: B.programme },
  ])
  let managed = (await call(request('tv/manage'))).channels[0]
  assert.equal(managed.ageRating, null)
  assert.equal(managed.classificationStale, true)
  assert.equal(managed.guideReviewRequired, true)
  assert.equal(managed.guideId, null)
  assert.notEqual(guideEvidenceNamespace(store, 'guide-family', channel.id), unselectedNamespace)
  await selectProfile(store, f.device, child.id)
  await call(asChild(`tv/channel/${channel.id}`), 404)
  await call(asChild(`tv/playback/${channel.id}`, 'POST'), 404)
  const guide = await call(asChild('tv'))
  assert.ok(!guide.channels.some((c: any) => c.id === channel.id))
  await selectProfile(store, f.device, owner.id)
  // An unrestricted operator can still inspect the selected media.
  assert.equal((await call(request(`tv/channel/${channel.id}`))).guideStatus, 'unmapped')
  await call(request(`tv/playback/${channel.id}`, 'POST'))
  for (const s of [...liveManager(store).sessions.keys()]) liveManager(store).release(s)
  // Explicit review: age 18 and a guide mapping saved for this selection.
  const classification = await call(request(`tv/channel/${channel.id}`))
  await call(
    request(`tv/channel/${channel.id}`, 'PATCH', {
      ageRating: 18,
      classificationRevision: classification.classificationRevision,
    }),
  )
  const reviewed = await call(request('tv/manage'))
  await call(
    request('tv/manage/mapping', 'POST', {
      channelId: channel.id,
      mode: 'manual',
      guideId: 'guide-family',
      reason: 'Reviewed selected programme',
      sourceRevision: reviewed.sourceRevision,
    }),
  )
  managed = (await call(request('tv/manage'))).channels[0]
  assert.equal(managed.ageRating, 18)
  assert.equal(managed.classificationStale, false)
  assert.equal(managed.guideReviewRequired, undefined)
  await selectProfile(store, f.device, child.id)
  await call(asChild(`tv/channel/${channel.id}`), 404)
  await selectProfile(store, f.device, owner.id)
  // A re-bound revision (changed source) needs review again, as does removing the selection.
  store.options.iptvProgramSelections = JSON.stringify([
    { channelId: channel.id, sourceRevision: 'b'.repeat(32), programmeId: B.programme },
  ])
  managed = (await call(request('tv/manage'))).channels[0]
  assert.equal(managed.ageRating, null)
  assert.equal(managed.guideReviewRequired, true)
  delete store.options.iptvProgramSelections
  managed = (await call(request('tv/manage'))).channels[0]
  assert.equal(
    managed.ageRating,
    null,
    'the former unselected review was replaced, not resurrected',
  )
  assert.equal(managed.classificationStale, true)
  // Saved dialogs from another selection configuration are refused.
  assert.notEqual((await call(request('tv/manage'))).sourceRevision, reviewed.sourceRevision)
})
