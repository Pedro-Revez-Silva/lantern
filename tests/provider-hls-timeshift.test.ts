/**
 * Provider-HLS pause/rewind (docs/provider-hls-timeshift.md) through the real
 * Store, production handleRequest, live manager, provider pool and DVR,
 * against a loopback synthetic rolling provider built from real FFmpeg media
 * whose luma encodes each source second. No real provider is contacted.
 */
import { test, before, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readdir } from 'node:fs/promises'
import { tvFixture } from './helpers/tv.ts'
import {
  encodeRamp,
  rollingProvider,
  decode,
  second,
  cacheFiles,
  type Encoded,
} from './helpers/provider-hls-timeshift.ts'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv, classifyChannel } from '../src/server/tv.ts'
import { liveManager, settleLiveStreams } from '../src/server/tv-sessions.ts'
import { peekProviderHlsPool } from '../src/server/provider-hls-pool.ts'
import {
  parseProviderMedia,
  parseProviderMaster,
  isMasterPlaylist,
  checkDeclared,
  inspectTs,
  probeSegment,
  checkProbe,
  ProviderTimeline,
  ArchiveRefusal,
  providerReservation,
  providerValidatorsActive,
  type ProviderTimeshift,
} from '../src/server/provider-hls-timeshift.ts'
import { id, digest } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { recordingDetails } from '../src/server/dvr.ts'

const MiB = 1048576
let media: Encoded, bframes: Encoded, unaligned: Encoded, twoAudio: Encoded, larger: Encoded
before(async () => {
  ;[media, bframes, unaligned, twoAudio, larger] = await Promise.all([
    encodeRamp({ seconds: 150 }),
    // Bounded B-frame reordering is supported (tests/provider-bframes.test.ts);
    // 16 B-frames reorder pictures beyond the supported 16-frame span.
    encodeRamp({ seconds: 12, bframes: 16 }),
    encodeRamp({ seconds: 12, gop: 50, breakKeyframes: true }),
    encodeRamp({ seconds: 12, audioTracks: 2 }),
    encodeRamp({ seconds: 12, size: '480x360' }),
  ])
})

const apiPath = (path: string) => (path.startsWith('/api/') ? path.slice(5) : path)
const links = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))
const nativeName = (url: string) => new URL(url, 'http://x').searchParams.get('native')
async function wait(check: () => boolean | Promise<boolean>, what: string, timeout = 30000) {
  const until = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > until) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
const refusal = (detail: RegExp) => ({ detail })

type Setup = {
  window?: number
  master?: boolean
  minutes?: string
  speed?: number
  paced?: boolean
  cacheMB?: number
  media?: Encoded
}
async function setup(t: TestContext, options: Setup = {}) {
  const f = await tvFixture(t)
  const provider = await rollingProvider(t, {
    media: options.media ?? media,
    speed: options.speed ?? 4,
    paced: options.paced,
    master: options.master,
    window: options.window,
  })
  const { store } = f
  store.options.iptvCacheRoot = join(f.root, 'live-cache')
  store.options.iptvTuners = 2
  store.options.iptvCacheBytes = (options.cacheMB ?? 1024) * MiB
  store.options.iptvTimeshiftMinutes = options.minutes ?? '1'
  store.options.iptvAllowedOrigins = [provider.origin]
  store.options.recordingsRoot = join(f.root, 'archive')
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family" group-title="Family",Family fixture\n${provider.root()}`
  await refreshTv(store, true)
  const channel = String(
    store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number')!.id,
  )
  classifyChannel(store, f.owner, channel, 6)
  // A second household device (owner profile unless switched).
  const raw2 = id() + id(),
    device2 = digest(raw2)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device2, Date.now() + 86400000)
  attachAccount(store, device2, f.owner.accountId)
  await selectProfile(store, device2, f.owner.id)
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
  const json = async (r: Response) => {
    const text = await r.text()
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  const call = async (request: Request, status = 200) => {
    const r = await handleRequest(store, request)
    const body = await json(r)
    assert.equal(r.status, status, typeof body === 'string' ? body.slice(0, 300) : body.error)
    return body
  }
  const get = (request: Request) => handleRequest(store, request)
  const manager = liveManager(store)
  const archive = () =>
    [...manager.slots.values()].find((s) => s.channel === channel)?.archive as
      ProviderTimeshift | undefined
  const status = (lease: string, who = f.request) => call(who(`tv/timeshift/${lease}`))
  const ready = (lease: string, who = f.request, seconds = 6) =>
    wait(async () => {
      const s = await status(lease, who)
      return s.available && s.window.live - s.window.oldest >= seconds
    }, `${seconds} s of provider buffer`)
  const reason = (lease: string, expected: string, who = f.request) =>
    wait(async () => (await status(lease, who)).reason === expected, `reason ${expected}`)
  const settle = async () => {
    // Implicit legacy leases have no stop call; they would otherwise idle out.
    for (const [token, session] of manager.sessions) if (session.implicit) manager.release(token)
    await wait(() => manager.slots.size === 0, 'slot release', 15000)
    await settleLiveStreams(store)
  }
  return {
    ...f,
    provider,
    channel,
    device2,
    second,
    call,
    get,
    manager,
    archive,
    status,
    ready,
    reason,
    settle,
  }
}
async function play(s: Awaited<ReturnType<typeof setup>>, who = s.request) {
  const lease = await s.call(who(`tv/playback/${s.channel}`, 'POST'))
  const root = await s.get(who(apiPath(lease.streamUrl)))
  assert.equal(root.status, 200)
  return { lease, root: await root.text() }
}
async function body(response: Response) {
  if (response.status !== 200) assert.fail(`${response.status}: ${await response.text()}`)
  return Buffer.from(await response.arrayBuffer())
}

// ---------------------------------------------------------------------------
// Pure strict parsing, inspection and clock rules.

test('strict media and master parsing admits only the supported rolling clear shape', () => {
  const base = 'http://provider.invalid/live/index.m3u8?token=public'
  const media = (extra = '', segments = '#EXTINF:1.000,\nseg/1.ts?x=1\n#EXTINF:1.0,\nseg/2.ts\n') =>
    `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:900\n${extra}${segments}`
  const ok = parseProviderMedia(
    media('#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n#EXT-X-KEY:METHOD=NONE\n# comment\n'),
    base,
  )
  assert.deepEqual(
    ok.segments.map((s) => [s.seq, s.uri, s.duration]),
    [
      [900, 'http://provider.invalid/live/seg/1.ts?x=1', 1],
      [901, 'http://provider.invalid/live/seg/2.ts', 1],
    ],
  )
  const refused: [string, RegExp][] = [
    ['#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"\n', /encryption method/],
    ['#EXT-X-KEY:METHOD=NONE,URI="key.bin"\n', /encryption declaration/],
    ['#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="k"\n', /encrypted/],
    ['#EXT-X-MAP:URI="init.mp4"\n', /fragmented MP4/],
    ['#EXT-X-BYTERANGE:100@0\n', /byte-range/],
    ['#EXT-X-PART-INF:PART-TARGET=0.5\n', /low-latency/],
    ['#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=6\n', /low-latency/],
    ['#EXT-X-PRELOAD-HINT:TYPE=PART,URI="p.ts"\n', /low-latency/],
    ['#EXT-X-SKIP:SKIPPED-SEGMENTS=3\n', /low-latency/],
    ['#EXT-X-DISCONTINUITY:unexpected\n', /malformed/],
    ['#EXT-X-GAP\n', /missing media segments/],
    ['#EXT-X-PLAYLIST-TYPE:VOD\n', /not a rolling live/],
    [
      '#EXT-X-DATERANGE:ID="ad",START-DATE="2026-11-08T00:00:00Z"\n',
      /features Lantern does not buffer/,
    ],
    ['#EXT-X-CUE-OUT:30\n', /features Lantern does not buffer/],
  ]
  for (const [extra, why] of refused)
    assert.throws(() => parseProviderMedia(media(extra), base), why, extra)
  assert.throws(() => parseProviderMedia(media() + '#EXT-X-ENDLIST\n', base), /not a rolling live/)
  assert.throws(
    () => parseProviderMedia(media().replace('TARGETDURATION:1', 'TARGETDURATION:8'), base),
    /outside 1 to 6 seconds/,
  )
  // Strict integers, bounded entries, URIs and metadata; no partial entries.
  for (const bad of [
    media().replace('SEQUENCE:900', 'SEQUENCE:99999999999999999'),
    media().replace('SEQUENCE:900', 'SEQUENCE:-1'),
    media().replace('SEQUENCE:900', 'SEQUENCE:9e3'),
    media() + '#EXTINF:1,\n',
    media('', `#EXTINF:1,\n${'a'.repeat(12001)}\n`),
    media('', Array.from({ length: 65 }, (_, i) => `#EXTINF:1,\ns${i}.ts\n`).join('')),
    media('#EXT-X-PROGRAM-DATE-TIME:' + 'x'.repeat(80) + '\n'),
    media('', '#EXTINF:1,\nftp://elsewhere/x.ts\n'),
    'not a playlist',
  ])
    assert.throws(() => parseProviderMedia(bad, base), ArchiveRefusal)
  assert.throws(
    () =>
      parseProviderMedia(
        media(
          Array.from(
            { length: 6000 },
            () => '#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00.000Z\n',
          ).join(''),
        ),
        base,
      ),
    /malformed or too large/,
  )

  const master = (variants: string) => `#EXTM3U\n#EXT-X-VERSION:3\n${variants}`
  const one = parseProviderMaster(
    master(
      '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240,CODECS="avc1.42c00d,mp4a.40.2"\nmedia.m3u8?token=v\n',
    ),
    base,
  )
  assert.equal(one.variant, 'http://provider.invalid/live/media.m3u8?token=v')
  assert.ok(isMasterPlaylist(master('#EXT-X-STREAM-INF:BANDWIDTH=1\nm.m3u8\n')))
  const ladder = master(
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720\nhigh.m3u8\n',
  )
  // A ladder is never "one variant", whatever a viewer cap would leave.
  assert.throws(() => parseProviderMaster(ladder, base), /several versions/)
  for (const [text, why] of [
    [
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8\n',
      /several versions or alternate renditions/,
    ],
    ['#EXT-X-STREAM-INF:BANDWIDTH=1,SUBTITLES="s"\nv.m3u8\n', /alternate renditions/],
    ['#EXT-X-STREAM-INF:BANDWIDTH=1,CLOSED-CAPTIONS="cc"\nv.m3u8\n', /alternate renditions/],
    [
      '#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI="i.m3u8"\n',
      /alternate renditions/,
    ],
    [
      '#EXT-X-SESSION-KEY:METHOD=AES-128,URI="k"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n',
      /encrypted/,
    ],
    ['#EXT-X-STREAM-INF:BANDWIDTH=1,VIDEO-RANGE=PQ\nv.m3u8\n', /SDR/],
    [
      '#EXT-X-SESSION-DATA:DATA-ID="x",VALUE="y"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n',
      /features/,
    ],
  ] as const)
    assert.throws(() => parseProviderMaster(master(text), base), why, text)
  const plan = {
    width: 320,
    height: 240,
    fps: 25,
    frameRate: '25.000',
    videoCodec: 'avc1.42c00d',
    audios: [],
  }
  checkDeclared(one, plan)
  for (const lie of [
    'RESOLUTION=640x360',
    'CODECS="avc1.640028,mp4a.40.2"',
    'CODECS="avc1.42c00d"',
    'FRAME-RATE=50',
  ])
    assert.throws(
      () =>
        checkDeclared(
          parseProviderMaster(master(`#EXT-X-STREAM-INF:BANDWIDTH=1,${lie}\nv.m3u8\n`), base),
          plan,
        ),
      /does not describe its stream/,
      lie,
    )
})

test('segment inspection and the decoded clock prove independent, continuous, untouched media', async () => {
  const signal = new AbortController().signal
  const admitted = async (timeline: ProviderTimeline, data: Buffer, extinf = 1) => {
    const facts = inspectTs(data)
    return timeline.admit(
      facts,
      checkProbe(facts, await probeSegment(data, signal)),
      extinf,
      data.length,
    )
  }
  const timeline = new ProviderTimeline()
  for (let n = 10; n < 16; n++) {
    const clock = await admitted(timeline, media.segments[n], media.durations[n])
    assert.deepEqual(clock, { start: n - 10, duration: 1 })
  }
  const facts = inspectTs(media.segments[12])
  assert.equal(facts.video.frames, 25)
  assert.equal(facts.audio.language, 'en')
  assert.equal(facts.audio.sampleRate, 48000)
  // AAC frames need not land on video edges, but stay within one AAC frame.
  assert.ok(Math.abs(facts.audio.first - facts.video.first) < 1920 + 2)

  // A gap, a repeat (timestamp reset), a changed configuration or a lying
  // EXTINF is refused rather than bridged or repaired.
  await assert.rejects(admitted(timeline, media.segments[17]), /timeline changed or has a gap/)
  await assert.rejects(admitted(timeline, media.segments[3]), /timeline changed or has a gap/)
  await assert.rejects(admitted(timeline, larger.segments[5]), /changed its streams or encoding/)
  await assert.rejects(admitted(timeline, media.segments[16], 1.2), /does not describe its stream/)
  assert.deepEqual(await admitted(timeline, media.segments[16]), { start: 6, duration: 1 })

  // Strict structure: over-deep B-frames, cuts without a keyframe and extra audio tracks.
  await assert.rejects(admitted(new ProviderTimeline(), bframes.segments[3]), /reordered/)
  assert.throws(() => inspectTs(unaligned.segments[3]), /start with an independent keyframe/)
  assert.throws(() => inspectTs(twoAudio.segments[3]), /clear single-programme/)
  const segment = media.segments[20]
  const mutate = (change: (b: Buffer) => void) => {
    const copy = Buffer.from(segment)
    change(copy)
    return copy
  }
  // Scrambling bits, a CA table, a lost packet, a truncated tail and missing PSI.
  assert.throws(() => inspectTs(mutate((b) => (b[188 * 5 + 3] |= 0x80))), /encrypted/)
  assert.throws(
    () => inspectTs(mutate((b) => ((b[188 * 4 + 1] = 0x40), (b[188 * 4 + 2] = 0x01)))),
    /encrypted/,
  )
  const packets = segment.length / 188
  const without = (k: number) =>
    Buffer.concat([segment.subarray(0, 188 * k), segment.subarray(188 * (k + 1))])
  assert.throws(() => inspectTs(without(Math.floor(packets / 2))), ArchiveRefusal)
  assert.throws(() => inspectTs(segment.subarray(0, 188 * (packets - 3))), ArchiveRefusal)
  assert.throws(() => inspectTs(segment.subarray(188 * 3)), /independent keyframe/)
  assert.throws(() => inspectTs(segment.subarray(0, segment.length - 7)), ArchiveRefusal)
  // Corrupt video payload bytes: the local decode refuses instead of repairing.
  // Structure intact (the inspector accepts it), slice data damaged in the
  // seventh picture: the bounded local decode refuses instead of repairing.
  const corrupt = mutate((b) => {
    let n = 0
    for (let o = 0; o < b.length; o += 188) {
      if ((((b[o + 1] & 0x1f) << 8) | b[o + 2]) !== 0x100 || !(b[o + 1] & 0x40)) continue
      const at = o + 4 + (b[o + 3] & 0x20 ? 1 + b[o + 4] : 0)
      if (n++ === 6) b.fill(0x5a, at + 30, o + 188)
    }
  })
  inspectTs(corrupt)
  await assert.rejects(admitted(new ProviderTimeline(), corrupt), /could not be decoded cleanly/)
  // Bounded, cancellable validator.
  const abort = new AbortController()
  const pending = probeSegment(media.segments[30], abort.signal)
  abort.abort(new Error('cancelled'))
  await assert.rejects(pending, /cancelled/)
  assert.ok(providerReservation(60) > 1.5 * 1_000_000 * 100)
  assert.ok(providerReservation(1800) > 2.7e9, '30 minutes needs gigabytes')
})

// ---------------------------------------------------------------------------
// Real owner lifecycle through the production handler.

test('one slot-owned sampler: explicit unrestricted GET only, decoded snapshots, caps, peers and DVR at the live head', async (t) => {
  const s = await setup(t, { master: true, speed: 2 })
  const { store, request, provider } = s
  const owner = await s.call(request(`tv/playback/${s.channel}`, 'POST'))
  assert.equal(owner.timeshift.reason, 'starting')
  // Status, HEAD, admin status and an implicit legacy GET never start a sampler.
  await s.status(owner.id)
  assert.equal((await s.get(request(apiPath(owner.streamUrl), 'HEAD'))).status, 200)
  await s.call(request('tv/manage'))
  assert.equal(s.archive(), undefined)
  const implicit = await s.get(request(`tv/stream/${s.channel}?profile=${s.owner.id}`))
  assert.equal(implicit.status, 200)
  await implicit.text()
  assert.equal(s.archive(), undefined)
  assert.equal(provider.state.segmentRequests.length, 0)
  assert.equal(provider.state.hits.get('/live/media.m3u8') ?? 0, 0)

  const live = await s.get(request(apiPath(owner.streamUrl)))
  const ordinary = await live.text()
  assert.match(ordinary, /#EXT-X-STREAM-INF/)
  assert.ok(!ordinary.includes('view=') && !ordinary.includes(provider.origin))
  const archive = s.archive()!
  assert.ok(archive, 'the explicit unrestricted GET starts one sampler')
  assert.equal(store.options.iptvCacheBytes, 1024 * MiB)
  assert.equal(s.manager.cache!.reservedBytes, providerReservation(60))
  await s.ready(owner.id)
  const status = await s.status(owner.id)
  assert.equal(status.window.oldest, 0)
  assert.equal(status.maximumSeconds, 60)

  // A second unrestricted device shares the slot, sampler and reservation.
  const peer = await play(s, s.second)
  assert.equal(s.manager.slots.size, 1)
  assert.equal(s.archive(), archive)
  assert.equal(s.manager.cache!.reservedBytes, providerReservation(60))
  await s.ready(peer.lease.id, s.second)

  // Oldest: the master is the provider's sole declared variant, unchanged.
  const oldest = await s.call(request(`tv/timeshift/${owner.id}`, 'POST', { oldest: true }))
  assert.equal(oldest.position, 0)
  assert.equal(oldest.start, 0)
  const master = await (await s.get(request(apiPath(oldest.streamUrl)))).text()
  assert.match(
    master,
    /#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240,CODECS="avc1\.42c00d,mp4a\.40\.2",FRAME-RATE=25\.000\n\/api\/[^\n]*native=stream0\.m3u8/,
  )
  assert.equal(links(master).length, 1)
  assert.ok(!master.includes(provider.origin) && !master.includes('token='))
  const variant = await (await s.get(request(apiPath(links(master)[0])))).text()
  assert.match(
    variant,
    /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-INDEPENDENT-SEGMENTS[\s\S]*#EXT-X-ENDLIST/,
  )
  assert.match(variant, /#EXT-X-MEDIA-SEQUENCE:0\n/)
  const entries = links(variant)
  assert.ok(entries.length >= 6)
  assert.equal(nativeName(entries[0]), 'seg0-000000000.ts')
  const first = await decode(await body(await s.get(request(apiPath(entries[0])))))
  const zero = second(first.luma)
  assert.equal(first.video!.width, 320)
  assert.equal(first.audio.length, 1)
  assert.equal(first.audio[0].codec_name, 'aac')
  assert.equal(first.audio[0].profile, 'LC')
  assert.deepEqual(first.audio[0].tags, { language: 'eng' })
  assert.ok(Math.abs(Number(first.audio[0].nb_read_frames) - 47) <= 1, 'complete AAC frames')
  // Middle and tail decode to exactly the source second the clock names.
  for (const k of [Math.floor(entries.length / 2), entries.length - 1]) {
    const decoded = await decode(await body(await s.get(request(apiPath(entries[k])))))
    assert.equal(second(decoded.luma), (zero + k) % 100, `local second ${k}`)
  }
  const behind = await s.call(request(`tv/timeshift/${owner.id}`, 'POST', { behind: 5 }))
  assert.ok(behind.position <= behind.live - 5 && behind.position > behind.live - 6.001)
  assert.equal(behind.position % 1, 0, 'snapshots start on the 1 s provider keyframes')
  const at = links(
    await (
      await s.get(
        request(apiPath(links(await (await s.get(request(apiPath(behind.streamUrl)))).text())[0])),
      )
    ).text(),
  )[behind.position]
  assert.equal(
    second((await decode(await body(await s.get(request(apiPath(at)))))).luma),
    (zero + behind.position) % 100,
  )
  // HEAD and GET share authorization; responses are private and nosniff.
  const head = await s.get(request(apiPath(at), 'HEAD'))
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(head.headers.get('X-Content-Type-Options'), 'nosniff')
  const edge = await s.call(request(`tv/timeshift/${owner.id}`, 'POST', { behind: 0 }))
  assert.equal(edge.clamped, true)
  assert.ok(edge.position <= edge.live - 4)
  // One view per lease: the replaced view's resources are gone.
  assert.equal((await s.get(request(apiPath(at), 'HEAD'))).status, 410)

  // Caps apply to the frozen master and to every child resource.
  const view = await s.call(request(`tv/timeshift/${owner.id}`, 'POST', { oldest: true }))
  assert.equal((await s.get(request(apiPath(view.streamUrl) + '&cap=240'))).status, 200)
  assert.equal((await s.get(request(apiPath(view.streamUrl) + '&cap=120'))).status, 422)
  const viewVariant = links(await (await s.get(request(apiPath(view.streamUrl)))).text())[0]
  const viewSegment = links(await (await s.get(request(apiPath(viewVariant)))).text())[0]
  assert.equal((await s.get(request(apiPath(viewSegment) + '&cap=120'))).status, 422)
  assert.equal((await s.get(request(apiPath(viewSegment) + '&cap=240'))).status, 200)
  // Foreign leases, guessed names, removed view flags and guessed native names.
  assert.equal(
    (
      await s.get(
        s.second(apiPath(viewSegment).replace(`session=${owner.id}`, `session=${peer.lease.id}`)),
      )
    ).status,
    410,
  )
  assert.equal(
    (await s.get(request(apiPath(viewSegment).replace(/native=seg0-\d+/, 'native=seg0-000009999'))))
      .status,
    404,
  )
  for (const method of ['GET', 'HEAD'])
    assert.equal(
      (await s.get(request(apiPath(viewSegment).replace(/&view=[^&]+/, ''), method))).status,
      404,
    )
  assert.equal(s.manager.sessions.get(owner.id)!.slot.transport, undefined, 'no raw FFmpeg on HLS')

  // DVR joins the same slot and records the current provider head.
  await s.ready(owner.id, request, 16)
  const before = (await s.status(owner.id)).window.live
  const scheduled = await s.call(
    request(`recordings/${s.channel}/schedule`, 'POST', { durationSeconds: 10 }),
    201,
  )
  await wait(
    () =>
      ['recording', 'complete', 'partial', 'failed', 'blocked'].includes(
        recordingDetails(store, s.owner, scheduled.id).state,
      ),
    'recording to start',
  )
  assert.equal(s.manager.slots.size, 1)
  assert.equal(s.archive(), archive)

  // The creator leaves: the eligible peer keeps the sampler.
  await s.call(request(`tv/session/${owner.id}`, 'DELETE'))
  s.manager.sweep()
  assert.equal(archive.state, 'recording')
  assert.equal((await s.status(peer.lease.id, s.second)).available, true)
  // The last eligible viewer becomes restricted while DVR keeps the slot.
  await selectProfile(store, s.device2, s.child.id)
  await wait(() => archive.state === 'stopped', 'sampler stop')
  await wait(
    async () => (await cacheFiles(store.options.iptvCacheRoot!)).length === 0,
    'file removal',
  )
  assert.equal(s.manager.cache!.reservedBytes, 0)
  assert.equal(s.manager.slots.size, 1, 'DVR keeps ordinary live running')
  // No heartbeat or new GET revives the stopped generation.
  await selectProfile(store, s.device2, s.owner.id)
  const again = await play(s, s.second)
  assert.equal((await s.status(again.lease.id, s.second)).reason, 'restart')
  assert.equal(s.archive(), archive)

  await wait(
    () =>
      ['complete', 'partial', 'failed'].includes(
        recordingDetails(store, s.owner, scheduled.id).state,
      ),
    'recording',
    40000,
  )
  const saved = recordingDetails(store, s.owner, scheduled.id)
  assert.ok(['complete', 'partial'].includes(saved.state), saved.message)
  // Walk the recording's own playlists down to its first media segment.
  let data = await body(await s.get(request(`recordings/${saved.id}/master.m3u8`)))
  while (data.subarray(0, 7).toString() === '#EXTM3U')
    data = await body(await s.get(request(apiPath(links(data.toString())[0]))))
  const recordedSecond = second((await decode(data)).luma)
  // The capture began inside the provider's own current playlist window when
  // it was scheduled (DVR's unchanged semantics), never at the older buffered
  // range, and fetched that segment from the provider itself.
  const lead = (recordedSecond - ((zero + before) % 100) + 100) % 100
  assert.ok(
    lead >= 100 - 8 || lead < 20,
    `DVR began at source second ${recordedSecond}, live was ${(zero + before) % 100}`,
  )
  assert.ok((recordedSecond - zero + 100) % 100 > 8, 'not the buffered oldest point')
  assert.ok(
    provider.state.segmentRequests.filter((n) => n % 100 === recordedSecond).length >= 1,
    'DVR read the provider head directly',
  )
  await s.call(s.second(`tv/session/${again.lease.id}`, 'DELETE'))
  await s.call(s.second(`tv/session/${peer.lease.id}`, 'DELETE'), 200)
  await s.settle()
  assert.equal(s.manager.cache?.reservedBytes ?? 0, 0)
  assert.deepEqual(await cacheFiles(store.options.iptvCacheRoot!), [])
  assert.equal(providerValidatorsActive(store), 0)
  assert.deepEqual(archive.diagnostics, {
    state: 'stopped',
    entries: 0,
    readers: 0,
    timers: 0,
    reserved: 0,
    scratch: 0,
    deferred: 0,
  })
})

test('a held point expires honestly, pruned files never reopen, readers defer only their own unlink, and continuation keeps the same clock', async (t) => {
  const s = await setup(t, { speed: 5, window: 12, paced: true })
  const { request, store } = s
  const { lease } = await play(s)
  await s.ready(lease.id)
  const held = await s.call(request(`tv/timeshift/${lease.id}`, 'POST', { oldest: true }))
  const playlist = await (await s.get(request(apiPath(held.streamUrl)))).text()
  // Direct media root: the snapshot playlist itself is top-level; no master is invented.
  assert.doesNotMatch(playlist, /EXT-X-STREAM-INF/)
  assert.match(playlist, /#EXT-X-ENDLIST/)
  const names = links(playlist)
  // Without a declared resolution a cap cannot be honoured, exactly as for live.
  assert.equal((await s.get(request(apiPath(held.streamUrl) + '&cap=1080'))).status, 422)
  assert.equal((await s.get(request(apiPath(names[1]) + '&cap=1080'))).status, 422)
  // A bounded reader holds the oldest file open while it is pruned.
  const reading = await s.get(request(apiPath(names[0])))
  assert.equal(reading.status, 200)
  const stream = reading.body!.getReader()
  const chunk = await stream.read()
  assert.ok(chunk.value?.length)
  const archive = s.archive()!
  await wait(
    async () =>
      (await s.status(lease.id)).window?.oldest > held.position + 2 ||
      archive.state !== 'recording',
    'the held point to leave the window',
    40000,
  )
  assert.equal(archive.state, 'recording', archive.message ?? '')
  // The open view is revoked only for pruned media: honest 410, never a substitute.
  assert.equal((await s.get(request(apiPath(names[1])))).status, 410)
  assert.equal((await s.get(request(apiPath(names[1]), 'HEAD'))).status, 410)
  assert.equal(archive.diagnostics.deferred > 0, true, 'the read file is unlinked later')
  const dir = join(
    store.options.iptvCacheRoot!,
    (await readdir(store.options.iptvCacheRoot!)).find((n) => /^[a-f0-9]{32}$/.test(n))!,
  )
  assert.ok((await readdir(dir)).includes('seg0-000000000.ts'), 'deferred while read')
  // Logically pruned: a fresh open of the same name is refused.
  assert.equal((await s.get(request(apiPath(names[0])))).status, 410)
  await stream.cancel()
  await wait(async () => !(await readdir(dir)).includes('seg0-000000000.ts'), 'deferred unlink')
  assert.equal(archive.diagnostics.deferred, 0)
  const expired = await s.get(request(`tv/timeshift/${lease.id}`, 'POST', { at: held.position }))
  assert.equal(expired.status, 410)
  assert.match((await expired.json()).error, /no longer in the pause buffer/)
  const window = (await s.status(lease.id)).window
  assert.ok(window.live - window.oldest <= 60 + 1, 'never more than the configured window')
  assert.ok((await readdir(dir)).filter((n) => n.endsWith('.ts')).length <= 64)
  const stats = await s.call(request('tv/manage'))
  const facts = stats.tuners.channels[0].timeshift
  assert.equal(facts.state, 'recording')
  assert.equal(facts.reservedSeconds, 60)
  assert.ok(facts.retainedSeconds <= 61 && facts.retainedBytes > 0)
  assert.equal(stats.tuners.channels[0].mode, 'provider')
  assert.equal(stats.tuners.channels[0].videoMode, null)
  // Explicit oldest, then continuation from a snapshot's end on the same clock.
  const oldest = await s.call(request(`tv/timeshift/${lease.id}`, 'POST', { oldest: true }))
  assert.equal(oldest.position, window.oldest >= oldest.oldest ? oldest.oldest : oldest.position)
  const next = await s.call(request(`tv/timeshift/${lease.id}`, 'POST', { at: oldest.end - 6 }))
  assert.ok(next.position <= oldest.end - 6 && next.position > oldest.end - 7.001)
  const tail = links(await (await s.get(request(apiPath(next.streamUrl)))).text())
  const k = next.position - next.start
  const a = second((await decode(await body(await s.get(request(apiPath(tail[k])))))).luma)
  const b = second((await decode(await body(await s.get(request(apiPath(tail[k + 1])))))).luma)
  assert.equal((b - a + 100) % 100, 1, 'consecutive local seconds are consecutive source seconds')
  const live = await s.call(request(`tv/timeshift/${lease.id}`, 'POST', { at: next.live + 100 }))
  assert.equal(live.clamped, true)
  await s.call(request(`tv/session/${lease.id}`, 'DELETE'))
  await s.settle()
  assert.equal(s.manager.cache?.reservedBytes ?? 0, 0)
  assert.deepEqual(await cacheFiles(store.options.iptvCacheRoot!), [])
})

test('unsupported provider shapes are refused before any key, init or extra rendition is opened; ordinary live is unchanged', async (t) => {
  type Case = {
    name: string
    master?: boolean
    media?: Encoded
    detail: RegExp
    arrange: (p: Awaited<ReturnType<typeof setup>>['provider']) => void
    never?: string[]
  }
  const insert = (tag: string) => (text: string) =>
    text.replace('#EXT-X-MEDIA-SEQUENCE', `${tag}\n#EXT-X-MEDIA-SEQUENCE`)
  const cases: Case[] = [
    {
      name: 'SAMPLE-AES',
      detail: /encryption method/,
      arrange: (p) => (p.state.playlist = insert('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="/key.bin"')),
      never: ['/key.bin'],
    },
    {
      name: 'fMP4 map',
      detail: /fragmented MP4/,
      arrange: (p) => (p.state.playlist = insert('#EXT-X-MAP:URI="/init.mp4"')),
      never: ['/init.mp4'],
    },
    {
      name: 'byte ranges',
      detail: /byte-range/,
      arrange: (p) =>
        (p.state.playlist = (text) => text.replace('#EXTINF', '#EXT-X-BYTERANGE:1000@0\n#EXTINF')),
    },
    {
      name: 'LL-HLS',
      detail: /low-latency/,
      arrange: (p) => (p.state.playlist = insert('#EXT-X-PART-INF:PART-TARGET=0.33334')),
    },
    {
      name: 'malformed discontinuity',
      detail: /malformed/,
      arrange: (p) =>
        (p.state.playlist = (text) =>
          text.replace(/(#EXTINF[^\n]*\n[^\n]*\n)$/, '#EXT-X-DISCONTINUITY:unexpected\n$1')),
    },
    {
      name: 'ended',
      detail: /not a rolling live/,
      arrange: (p) => (p.state.playlist = (text) => `${text}#EXT-X-ENDLIST\n`),
    },
    {
      name: 'oversized ladder',
      master: true,
      detail: /several versions/,
      arrange: (p) =>
        (p.state.masterText =
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240\nmedia.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nhigh.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nfull.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=7000000,RESOLUTION=2560x1440\nlarge.m3u8\n'),
      never: ['/live/high.m3u8'],
    },
    {
      name: 'external audio',
      master: true,
      detail: /alternate renditions/,
      arrange: (p) =>
        (p.state.masterText =
          '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240,AUDIO="a"\nmedia.m3u8\n'),
      never: ['/live/audio.m3u8'],
    },
    {
      name: 'untruthful master',
      master: true,
      detail: /does not describe its stream/,
      arrange: (p) =>
        (p.state.masterText =
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\nmedia.m3u8\n'),
    },
    { name: 'deep B-frame reordering', media: bframes, detail: /reordered/, arrange: () => {} },
    {
      name: 'no keyframe start',
      media: unaligned,
      detail: /independent keyframe/,
      arrange: () => {},
    },
    {
      name: 'two audio tracks',
      media: twoAudio,
      detail: /clear single-programme/,
      arrange: () => {},
    },
    {
      name: 'private segments',
      detail: /private, uncacheable/,
      arrange: (p) => (p.state.headers = { 'Cache-Control': 'private, max-age=10' }),
    },
    {
      name: 'cookie segments',
      detail: /cookie-bearing/,
      arrange: (p) => (p.state.headers = { 'Set-Cookie': 'session=public-fixture' }),
    },
    {
      name: 'oversize',
      detail: /exceed 8 MiB/,
      arrange: (p) =>
        (p.state.segment = (_n, _req, res) => {
          res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(9 * MiB) })
          res.write(Buffer.alloc(188, 0x47))
          return true
        }),
    },
  ]
  for (const c of cases)
    await t.test(c.name, async (t) => {
      const s = await setup(t, { master: c.master, media: c.media })
      c.arrange(s.provider)
      const { lease, root } = await play(s)
      assert.match(root, /^#EXTM3U/)
      await s.reason(lease.id, 'provider').catch(async (e) => {
        throw new Error(`${e.message}: ${JSON.stringify(await s.status(lease.id))}`)
      })
      const status = await s.status(lease.id)
      assert.match(status.message, c.detail)
      assert.match(status.message, /stream type[\s\S]*Live TV still works/)
      assert.ok(!status.message.includes(s.provider.origin) && !status.message.includes('token'))
      for (const path of c.never ?? []) assert.equal(s.provider.state.hits.get(path) ?? 0, 0, path)
      assert.equal(s.manager.cache!.reservedBytes, 0, 'no reservation is kept')
      // The refusal is sticky for the slot: repeated root polls never retry it.
      const requests = s.provider.state.segmentRequests.length
      assert.equal((await s.get(s.request(apiPath(lease.streamUrl)))).status, 200)
      await new Promise((r) => setTimeout(r, 600))
      assert.equal(s.provider.state.segmentRequests.length, requests)
      const denied = await s.get(s.request(`tv/timeshift/${lease.id}`, 'POST', { behind: 4 }))
      assert.equal(denied.status, 409)
      await s.call(s.request(`tv/session/${lease.id}`, 'DELETE'))
      await s.settle()
      assert.deepEqual(await cacheFiles(s.store.options.iptvCacheRoot!), [])
    })
})

test('admission is explicit, unrestricted and bounded: restricted, capacity, invalid settings and Store close', async (t) => {
  await t.test('restricted viewers never start a sampler', async (t) => {
    const s = await setup(t)
    await selectProfile(s.store, s.device2, s.child.id)
    const child = await s.call(s.second(`tv/playback/${s.channel}`, 'POST'))
    assert.equal(child.timeshift.reason, 'restricted')
    const root = await s.get(s.second(apiPath(child.streamUrl)))
    assert.equal(root.status, 200)
    await root.text()
    assert.equal(s.archive(), undefined)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(s.provider.state.segmentRequests.length, 0)
    await s.call(s.second(`tv/session/${child.id}`, 'DELETE'))
    await s.settle()
  })
  await t.test('insufficient capacity keeps live and says why', async (t) => {
    const s = await setup(t, { minutes: '30', cacheMB: 64 })
    const { lease } = await play(s)
    await s.reason(lease.id, 'capacity')
    assert.match((await s.status(lease.id)).message, /too full[\s\S]*Live TV still works/)
    assert.equal(s.provider.state.segmentRequests.length, 0)
    assert.equal(s.manager.cache!.reservedBytes, 0)
    assert.equal(
      (await s.call(s.request('tv/manage'))).tuners.channels[0].timeshift.state,
      'capacity',
    )
    await s.call(s.request(`tv/session/${lease.id}`, 'DELETE'))
    await s.settle()
  })
  await t.test(
    'an invalid or disabled setting stops the sampler and frees its reservation',
    async (t) => {
      const s = await setup(t)
      const { lease } = await play(s)
      await s.ready(lease.id, s.request, 5)
      s.store.options.iptvTimeshiftMinutes = '45'
      assert.equal((await s.status(lease.id)).reason, 'invalid')
      s.manager.sweep()
      await wait(() => s.archive()!.state === 'stopped', 'stop')
      await wait(() => (s.manager.cache?.reservedBytes ?? 0) === 0, 'release')
      s.store.options.iptvTimeshiftMinutes = '1'
      assert.equal((await s.status(lease.id)).reason, 'restart')
      await s.call(s.request(`tv/session/${lease.id}`, 'DELETE'))
      await s.settle()
    },
  )
  await t.test(
    'Store close aborts sampling, readers and validation and settles every owned byte',
    async (t) => {
      const s = await setup(t)
      const { lease } = await play(s)
      await s.ready(lease.id, s.request, 5)
      const view = await s.call(s.request(`tv/timeshift/${lease.id}`, 'POST', { oldest: true }))
      const first = links(await (await s.get(s.request(apiPath(view.streamUrl)))).text())[0]
      const reading = (await s.get(s.request(apiPath(first)))).body!.getReader()
      await reading.read()
      const archive = s.archive()!
      s.store.close()
      await settleLiveStreams(s.store)
      await reading.cancel().catch(() => {})
      assert.equal(archive.diagnostics.readers, 0)
      assert.equal(archive.diagnostics.timers, 0)
      assert.equal(archive.diagnostics.reserved, 0)
      assert.equal(providerValidatorsActive(s.store), 0)
      assert.equal(s.manager.cache!.reservedBytes, 0)
      assert.deepEqual(await cacheFiles(s.store.options.iptvCacheRoot!), [])
    },
  )
})

test('mid-stream changes interrupt only the buffer: addresses, sequence, gaps, stalls, clocks, encoding, truncation and decode failures', async (t) => {
  type Case = {
    name: string
    detail: RegExp
    arrange: (s: Awaited<ReturnType<typeof setup>>) => void
    slow?: boolean
  }
  const cases: Case[] = [
    {
      name: 'old segment address changes',
      detail: /changed its renditions or segment addresses/,
      arrange: (s) =>
        (s.provider.state.playlist = (text) =>
          text.replace(/token=public-\d+/, 'token=public-rotated')),
    },
    {
      name: 'sequence reset',
      detail: /timeline changed/,
      arrange: (s) => (s.provider.state.shift = -500),
    },
    {
      name: 'missed segments',
      detail: /part of the stream was missed/,
      arrange: (s) => {
        s.provider.state.frozen = s.provider.newest() + 14
      },
    },
    {
      name: 'stalled playlist',
      detail: /stopped advancing/,
      arrange: (s) => {
        s.provider.pause()
      },
    },
    {
      name: 'timestamp reset',
      detail: /timeline changed/,
      arrange: (s) => {
        const from = s.provider.newest() + 1
        s.provider.state.content = (n) => media.segments[n >= from ? n - from : n]
      },
    },
    {
      name: 'encoding change',
      detail: /changed its streams or encoding/,
      arrange: (s) => {
        const from = s.provider.newest() + 1
        s.provider.state.content = (n) =>
          n >= from ? larger.segments[(n % 10) + 1] : media.segments[n]
      },
    },
    {
      name: 'truncated body',
      detail: /could not be read in time/,
      arrange: (s) => {
        const from = s.provider.newest() + 1
        s.provider.state.segment = (n, _req, res, body) => {
          if (n < from) return false
          res.writeHead(200, {
            'Content-Type': 'video/mp2t',
            'Content-Length': String(body.length + 4096),
          })
          res.end(body)
          return true
        }
      },
    },
    {
      name: 'expired upstream segment',
      detail: /could not be read in time/,
      arrange: (s) => {
        const from = s.provider.newest() + 1
        s.provider.state.segment = (n, _req, res) => {
          if (n < from) return false
          res.statusCode = 403
          res.end()
          return true
        }
      },
    },
    {
      name: 'decoder failure',
      detail: /could not be decoded cleanly/,
      arrange: (s) => {
        const from = s.provider.newest() + 1
        s.provider.state.content = (n) => {
          const b = Buffer.from(media.segments[n])
          if (n < from) return b
          let k = 0
          for (let o = 0; o < b.length; o += 188) {
            if ((((b[o + 1] & 0x1f) << 8) | b[o + 2]) !== 0x100 || !(b[o + 1] & 0x40)) continue
            const at = o + 4 + (b[o + 3] & 0x20 ? 1 + b[o + 4] : 0)
            if (k++ === 6) b.fill(0x5a, at + 30, o + 188)
          }
          return b
        }
      },
    },
    {
      name: 'stalled body',
      detail: /could not be read in time/,
      slow: true,
      arrange: (s) => {
        const from = s.provider.newest() + 1
        s.provider.state.segment = (n, _req, res, body) => {
          if (n < from) return false
          res.writeHead(200, {
            'Content-Type': 'video/mp2t',
            'Content-Length': String(body.length),
          })
          res.write(body.subarray(0, 188 * 4))
          return true
        }
      },
    },
  ]
  for (const c of cases)
    await t.test(c.name, async (t) => {
      const s = await setup(t, { speed: 2 })
      const { lease } = await play(s)
      await s.ready(lease.id, s.request, 5)
      const view = await s.call(s.request(`tv/timeshift/${lease.id}`, 'POST', { oldest: true }))
      const first = links(await (await s.get(s.request(apiPath(view.streamUrl)))).text())[0]
      assert.equal((await s.get(s.request(apiPath(first), 'HEAD'))).status, 200)
      c.arrange(s)
      await wait(
        async () => (await s.status(lease.id)).reason === 'interrupted',
        'interruption',
        c.slow ? 40000 : 15000,
      )
      const status = await s.status(lease.id)
      assert.match(status.message, c.detail)
      assert.match(status.message, /Live TV continues/)
      assert.ok(!status.message.includes(s.provider.origin) && !status.message.includes('token'))
      // The held view is revoked; ordinary live keeps reading the provider.
      assert.equal((await s.get(s.request(apiPath(first)))).status, 409)
      s.provider.state.playlist = null
      s.provider.state.shift = 0
      const root = await s.get(s.request(apiPath(lease.streamUrl)))
      assert.equal(root.status, 200)
      await root.text()
      await wait(() => (s.manager.cache?.reservedBytes ?? 0) === 0, 'reservation release')
      assert.deepEqual(await cacheFiles(s.store.options.iptvCacheRoot!), [])
      assert.equal(s.archive()!.diagnostics.timers, 0)
      // Never revived by heartbeats or further root reads in the same slot.
      await s.call(s.request(`tv/session/${lease.id}`, 'POST'))
      assert.equal((await s.status(lease.id)).reason, 'interrupted')
      await s.call(s.request(`tv/session/${lease.id}`, 'DELETE'))
      await s.settle()
    })
})

test('entitlement and source changes during reads, validation, publication and local reads revoke at once; peers and pooled reads keep their own checks', async (t) => {
  await t.test(
    'the only eligible viewer becomes restricted mid-body: nothing is published',
    async (t) => {
      const s = await setup(t, { speed: 2, paced: true })
      const { lease } = await play(s)
      await s.ready(lease.id, s.request, 5)
      const archive = s.archive()!
      const committed = archive.diagnostics.entries
      let release!: () => void
      const held = new Promise<void>((r) => (release = r))
      let reached = false
      const from = s.provider.newest() + 1
      s.provider.state.segment = async (n, _req, res, body) => {
        if (n < from) return false
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(body.length) })
        res.write(body.subarray(0, 188 * 8))
        reached = true
        await held
        res.end(body.subarray(188 * 8))
        return true
      }
      try {
        await wait(() => reached, 'a held segment body')
        const before = archive.diagnostics.entries
        await selectProfile(s.store, s.device, s.child.id)
        release()
        await wait(() => archive.state === 'stopped', 'stop on lost eligibility')
        assert.ok(archive.diagnostics.entries <= Math.max(before, committed))
      } finally {
        release()
      }
      await wait(() => (s.manager.cache?.reservedBytes ?? 0) === 0, 'release')
      assert.deepEqual(await cacheFiles(s.store.options.iptvCacheRoot!), [])
      await s.settle().catch(() => {})
    },
  )
  await t.test(
    'household limits, source changes and other leases are refused for GET and HEAD',
    async (t) => {
      const s = await setup(t, { speed: 2 })
      const { lease } = await play(s)
      const peer = await play(s, s.second)
      await s.ready(lease.id, s.request, 5)
      const view = await s.call(s.request(`tv/timeshift/${lease.id}`, 'POST', { oldest: true }))
      const segment = links(await (await s.get(s.request(apiPath(view.streamUrl)))).text())[0]
      // A peer cannot use another lease's view, even on the same profile.
      const foreign = apiPath(segment).replace(`session=${lease.id}`, `session=${peer.lease.id}`)
      for (const method of ['GET', 'HEAD'])
        assert.equal((await s.get(s.second(foreign, method))).status, 410)
      // A streamed read is re-authorized on every pull.
      const reading = await s.get(s.request(apiPath(segment)))
      s.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', s.owner.accountId)
      await assert.rejects(new Response(reading.body).arrayBuffer())
      for (const method of ['GET', 'HEAD'])
        assert.equal((await s.get(s.request(apiPath(segment), method))).status, 403)
      assert.equal((await s.status(lease.id)).reason, 'restricted')
      s.manager.sweep()
      await wait(() => s.archive()!.state === 'stopped', 'household restriction stops the sampler')
      s.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', s.owner.accountId)
      assert.equal((await s.status(lease.id)).reason, 'restart')
      await s.call(s.request(`tv/session/${lease.id}`, 'DELETE'))
      await s.call(s.second(`tv/session/${peer.lease.id}`, 'DELETE'))
      await s.settle()

      // A source binding change ends the sampler, its views and the lease itself.
      const again = await play(s)
      await s.ready(again.lease.id, s.request, 5)
      const archive = s.archive()!
      const held = await s.call(
        s.request(`tv/timeshift/${again.lease.id}`, 'POST', { oldest: true }),
      )
      clearInterval(s.manager.timer)
      s.store.options.iptvAllowedOrigins = [s.provider.origin, 'http://public-fixture.invalid']
      const pausedResource = apiPath(held.streamUrl)
      const refused = await s.get(s.request(pausedResource))
      assert.ok([403, 409].includes(refused.status), `status ${refused.status}`)
      s.manager.sweep()
      assert.equal((await s.get(s.request(pausedResource))).status, 410)
      await wait(
        () => archive.state !== 'recording' && archive.state !== 'starting',
        'source change',
      )
      await wait(() => (s.manager.cache?.reservedBytes ?? 0) === 0, 'release')
      assert.equal((await s.get(s.request(`tv/session/${again.lease.id}`, 'POST'))).status, 410)
      assert.deepEqual(await cacheFiles(s.store.options.iptvCacheRoot!), [])
    },
  )
  await t.test(
    'overlapping identical reads share through the pool; sequential reads are fresh',
    async (t) => {
      const s = await setup(t, { master: true, speed: 1 })
      const { lease, root } = await play(s)
      await wait(
        () => (s.provider.state.hits.get('/live/media.m3u8') ?? 0) >= 1,
        'first sampler poll',
      )
      let release!: () => void
      let held = false
      s.provider.state.beforePlaylist = async (path) => {
        if (path !== '/live/media.m3u8' || held) return
        held = true
        await new Promise<void>((r) => (release = r))
      }
      await wait(() => held, 'a held sampler media poll')
      const hits = s.provider.state.hits.get('/live/media.m3u8')!
      const viewer = s.get(s.request(apiPath(links(root)[0])))
      await wait(() => (peekProviderHlsPool(s.store)?.waiting ?? 0) >= 1, 'the viewer to join')
      release()
      const response = await viewer
      assert.equal(response.status, 200)
      assert.match(await response.text(), /#EXT-X-MEDIA-SEQUENCE/)
      assert.equal(
        s.provider.state.hits.get('/live/media.m3u8'),
        hits,
        'one upstream read for both',
      )
      assert.ok(peekProviderHlsPool(s.store)!.shared >= 1)
      s.provider.state.beforePlaylist = null
      const later = await s.get(s.request(apiPath(links(root)[0])))
      await later.text()
      assert.ok(s.provider.state.hits.get('/live/media.m3u8')! > hits, 'a later read is fresh')
      await s.call(s.request(`tv/session/${lease.id}`, 'DELETE'))
      await s.settle()
    },
  )
})

test('a DVR-first slot gains a buffer only from a later qualifying viewer GET; search and status never start one', async (t) => {
  const s = await setup(t, { speed: 2 })
  const { request, store } = s
  const scheduled = await s.call(
    request(`recordings/${s.channel}/schedule`, 'POST', { durationSeconds: 10 }),
    201,
  )
  await wait(
    () => recordingDetails(store, s.owner, scheduled.id).state === 'recording',
    'DVR-first slot',
  )
  assert.equal(s.manager.slots.size, 1)
  assert.equal(s.archive(), undefined, 'DVR alone never samples')
  const search = await s.get(request('tv/programmes?q=Family'))
  assert.ok(search.status < 500)
  await search.text()
  const lease = await s.call(request(`tv/playback/${s.channel}`, 'POST'))
  assert.equal(lease.timeshift.reason, 'starting')
  await s.status(lease.id)
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(s.archive(), undefined, 'status and search never start one')
  const root = await s.get(request(apiPath(lease.streamUrl)))
  assert.equal(root.status, 200)
  await root.text()
  assert.equal(s.manager.slots.size, 1, 'one logical slot for DVR and the viewer')
  const archive = s.archive()!
  await s.ready(lease.id, request, 5)
  // The viewer leaves; the DVR capture keeps live and the buffer stops.
  await s.call(request(`tv/session/${lease.id}`, 'DELETE'))
  await wait(() => archive.state === 'stopped', 'stop when the last eligible viewer leaves')
  assert.equal(s.manager.slots.size, 1)
  await wait(
    () =>
      ['complete', 'partial', 'failed'].includes(
        recordingDetails(store, s.owner, scheduled.id).state,
      ),
    'recording end',
    40000,
  )
  assert.ok(['complete', 'partial'].includes(recordingDetails(store, s.owner, scheduled.id).state))
  await s.settle()
  assert.equal(s.manager.cache?.reservedBytes ?? 0, 0)
})

test('mixed native and provider owners: whole-window admission against one cache, no eviction, truthful capacity', async (t) => {
  const s = await setup(t, { speed: 2 })
  const { store, request } = s
  // A second channel served as raw MPEG-TS for Lantern's own native pipeline.
  s.state.raw = Buffer.concat(media.segments)
  s.state.playlist =
    `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family" group-title="Family",Family fixture\n${s.provider.root()}\n` +
    `#EXTINF:-1 tvg-id="native-fixture" group-title="Family",Native fixture\n${s.origin}/raw.ts?token=public-native`
  // Room for the native window and a little more, but not the provider window too.
  store.options.iptvCacheBytes = 180 * MiB
  await refreshTv(store, true)
  const ids = store
    .all('SELECT id FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number')
    .map((r) => String(r.id))
  assert.equal(ids[0], s.channel)
  const native = await s.call(request(`tv/playback/${ids[1]}`, 'POST'))
  assert.equal((await s.get(request(apiPath(native.streamUrl)))).status, 200)
  await wait(async () => (await s.status(native.id)).available, 'native buffer', 40000)
  const nativeReserved = s.manager.cache!.reservedBytes
  assert.ok(nativeReserved > 0 && nativeReserved + providerReservation(60) > 180 * MiB)
  const { lease } = await play(s)
  await s.reason(lease.id, 'capacity')
  assert.equal(
    s.manager.cache!.reservedBytes,
    nativeReserved,
    'the native owner keeps its reservation',
  )
  assert.equal((await s.status(native.id)).available, true, 'nothing was evicted')
  assert.equal(s.provider.state.segmentRequests.length, 0, 'no media sampled without a reservation')
  const tuners = (await s.call(request('tv/manage'))).tuners
  const byId = new Map(tuners.channels.map((c: { id: string }) => [c.id, c]))
  assert.equal(
    (byId.get(s.channel) as { timeshift: { state: string } }).timeshift.state,
    'capacity',
  )
  assert.equal((byId.get(ids[1]) as { mode: string; timeshift: { state: string } }).mode, 'native')
  assert.equal((byId.get(ids[1]) as { timeshift: { state: string } }).timeshift.state, 'recording')
  await s.call(request(`tv/session/${lease.id}`, 'DELETE'))
  await s.call(request(`tv/session/${native.id}`, 'DELETE'))
  await s.settle()
  assert.equal(s.manager.cache!.reservedBytes, 0)
})
