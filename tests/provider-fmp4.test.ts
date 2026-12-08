/**
 * Fragmented-MP4 provider pause/rewind (docs/provider-fmp4-timeshift.md)
 * through the real Store, production handleRequest, live manager, provider
 * pool and cache, against a loopback rolling provider serving real FFmpeg
 * HLS fMP4. Truth comes from the generator (frame numbers drawn into each
 * picture, beeps aligned to frames) and from FFmpeg's own demux of the
 * provider bytes, never from Lantern's parser alone.
 */
import { test, before, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tvFixture } from './helpers/tv.ts'
import { cacheFiles, frameIds, run } from './helpers/provider-hls-timeshift.ts'
import {
  encodeFmp4,
  fmp4Provider,
  aacUnits,
  syncOffsets,
  withFile,
  type Fmp4Media,
} from './helpers/provider-fmp4.ts'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv, classifyChannel } from '../src/server/tv.ts'
import { liveManager, settleLiveStreams } from '../src/server/tv-sessions.ts'
import { setWatched } from '../src/server/domain.ts'
import { inspectTs, type ProviderTimeshift } from '../src/server/provider-hls-timeshift.ts'

const AAC = 1920
let reordered: Fmp4Media
before(async () => {
  reordered = await encodeFmp4({ seconds: 150, bframes: 2 })
})
const api = (url: string) => (url.startsWith('/api/') ? url.slice(5) : url)
const links = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))
const seqOf = (url: string) => Number(/seg0-(\d+)\.ts/.exec(decodeURIComponent(url))?.[1] ?? NaN)
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
async function wait(check: () => boolean | Promise<boolean>, what: string, timeout = 30000) {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 40))
  }
}
const tmp = async (prefix: string) => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  return mkdtemp(join(resolve('.data/test-tmp'), prefix))
}

export type Setup = Awaited<ReturnType<typeof setup>>
export async function setup(
  t: TestContext,
  options: {
    media?: Fmp4Media
    master?: boolean
    clock?: boolean
    cacheMb?: number
    minutes?: string
    speed?: number
    arrange?: (provider: Awaited<ReturnType<typeof fmp4Provider>>) => void
    start?: boolean
  } = {},
) {
  const f = await tvFixture(t)
  const media = options.media ?? reordered
  const provider = await fmp4Provider(t, {
    media,
    master: options.master,
    speed: options.speed ?? 3,
    paced: true,
  })
  if (options.master)
    provider.state.masterText = `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240,CODECS="avc1.4d400d,mp4a.40.2",FRAME-RATE=25.000\nmedia.m3u8?token=public-variant\n`
  options.arrange?.(provider)
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvCacheBytes = (options.cacheMb ?? 512) * 1048576
  f.store.options.iptvTimeshiftMinutes = options.minutes ?? '1'
  f.store.options.iptvAllowedOrigins = [provider.origin]
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family",Fragmented fixture\n${provider.root()}`
  await refreshTv(f.store, true)
  const channel = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
  classifyChannel(f.store, f.owner, channel, 6)
  // Catalogue and personal state the buffer must never touch.
  f.store.run(
    'INSERT INTO titles(id,name,age_rating) VALUES(?,?,?)',
    'fmp4-film',
    'Fragmented fixture film',
    6,
  )
  setWatched(f.store, f.owner, 'fmp4-film', true)
  const protectedState = () =>
    JSON.stringify(
      [
        'titles',
        'files',
        'progress',
        'viewing_sessions',
        'interests',
        'acquisitions',
        'collections',
        'tv_channels',
        'dvr_recordings',
        'dvr_fragments',
        'watchlist',
        'favorites',
      ].map((table) => f.store.all(`SELECT * FROM ${table} ORDER BY rowid`)),
    )
  const baseline = protectedState()
  const sourceHashes = [media.init, ...media.segments].map(sha)
  const get = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(f.store, f.request(api(path), method, body))
  const json = async (path: string, method = 'GET', body?: unknown) => {
    const response = await get(path, method, body)
    const data = await response.json()
    assert.equal(response.status, 200, data.error)
    return data
  }
  let lease: { id: string; streamUrl: string } = { id: '', streamUrl: '' }
  const play = async () => {
    lease = await json(
      `tv/playback/${channel}${options.clock === false ? '' : '?clock=1'}`,
      'POST',
      {},
    )
    const root = await get(lease.streamUrl)
    assert.equal(root.status, 200)
    await root.text()
    return lease
  }
  if (options.start !== false) await play()
  const status = (id = lease.id) => json(`tv/timeshift/${id}`)
  const archive = () =>
    liveManager(f.store).slots.values().next().value?.archive as ProviderTimeshift | undefined
  /** Stop, then prove nothing outlives the buffer and nothing durable changed. */
  const finish = async (alreadyStopped = false) => {
    assert.equal(protectedState(), baseline, 'no catalogue, channel or personal-state writes')
    assert.deepEqual([media.init, ...media.segments].map(sha), sourceHashes)
    if (!alreadyStopped) await json(`tv/session/${lease.id}`, 'DELETE', {})
    await settleLiveStreams(f.store)
    assert.equal(liveManager(f.store).cache?.reservedBytes ?? 0, 0)
    assert.deepEqual(await cacheFiles(join(f.root, 'live-cache')), [])
  }
  return {
    ...f,
    media,
    provider,
    channel,
    get lease() {
      return lease
    },
    play,
    get,
    json,
    status,
    archive,
    finish,
  }
}

/** Fetch a snapshot's exact playlist and segment URLs and write a local copy. */
export async function fetchView(s: Setup, view: { streamUrl: string }, dir: string, tag: string) {
  let response = await s.get(view.streamUrl)
  assert.equal(response.status, 200)
  let playlist = await response.text()
  if (/#EXT-X-STREAM-INF/.test(playlist)) {
    // Behind a master: the provider's sole variant line, verbatim, then the media playlist.
    assert.equal(links(playlist).length, 1)
    assert.match(links(playlist)[0], /native=stream0\.m3u8$/)
    response = await s.get(links(playlist)[0])
    assert.equal(response.status, 200)
    playlist = await response.text()
  }
  assert.match(
    playlist,
    /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-INDEPENDENT-SEGMENTS[\s\S]*#EXT-X-ENDLIST/,
  )
  assert.doesNotMatch(playlist, /EXT-X-MAP|EXT-X-KEY|127\.0\.0\.1|token|\.m4s|init/)
  const urls = links(playlist)
  const segments: { seq: number; bytes: Buffer }[] = []
  for (const url of urls) {
    const r = await s.get(url)
    assert.equal(r.status, 200, `${url} -> ${r.status}`)
    assert.match(r.headers.get('Content-Type') ?? '', /video\/mp2t/)
    segments.push({ seq: seqOf(url), bytes: Buffer.from(await r.arrayBuffer()) })
  }
  for (const segment of segments)
    await writeFile(join(dir, `${tag}-${segment.seq}.ts`), segment.bytes)
  let k = 0
  await writeFile(
    join(dir, `${tag}.m3u8`),
    playlist
      .split('\n')
      .map((l) => (l.startsWith('/api/') ? `${tag}-${segments[k++].seq}.ts` : l))
      .join('\n'),
  )
  return { playlist, urls, segments, local: join(dir, `${tag}.m3u8`) }
}

/** FFmpeg's own view of the whole provider stream: raw AAC access units in order. */
async function sourceAudio(media: Fmp4Media) {
  return withFile('source.mp4', Buffer.concat([media.init, ...media.segments]), aacUnits)
}

test(
  'a one-variant fMP4 master with B-frames: ready, pause, seek, continuation, oldest, expiry and return to live serve every source picture and AAC unit in sync',
  { timeout: 240000 },
  async (t) => {
    const source = await sourceAudio(reordered)
    const s = await setup(t, { master: true })
    const dir = await tmp('provider-fmp4-')
    t.after(() => rm(dir, { recursive: true, force: true }))
    const fps = 25
    await wait(async () => {
      const status = await s.status()
      if (!status.available) assert.equal(status.reason, 'starting', status.message)
      return status.available && status.window.live - status.window.oldest >= 24
    }, 'an fMP4 buffer')
    const first = s.provider.state.segmentRequests[0]
    const archive = s.archive()!
    // Normalized decode times trail presentation by exactly one frame (the
    // smallest delay valid for this x264 pyramid), on the snapshot clock contract.
    assert.equal(archive.presentationDelay, 0.04)
    assert.equal(archive.lookahead, 1)
    // The map is read afresh for every ingested segment, never trusted from earlier.
    assert.ok(s.provider.fmp4.mapReads.length >= archive.diagnostics.entries + 1)

    const checkView = async (view: Record<string, number>, tag: string) => {
      assert.equal(view.presentationDelay, 0.04)
      const fetched = await fetchView(s, view as never, dir, tag)
      const startSeq = fetched.segments[0].seq
      for (const { bytes } of fetched.segments) {
        const facts = inspectTs(bytes)
        const offset = facts.audio.first - facts.video.first,
          end = offset + facts.audio.frames * AAC - facts.video.frames * 3600
        assert.ok(offset >= 0 && offset < AAC + 2, `audio start ${offset}`)
        assert.ok(end >= -2 && end < AAC + 2, `audio end ${end}`)
        assert.equal(facts.video.first - Math.min(facts.audio.first, facts.video.firstDts), 3600)
      }
      // Every picture decoded through the snapshot is the generator's own, once, in order.
      const ids = await frameIds(fetched.local)
      assert.deepEqual(
        ids,
        Array.from(
          { length: fetched.segments.length * fps },
          (_, i) => fps * (first + startSeq) + i,
        ),
      )
      // Every AAC unit is a contiguous run of FFmpeg's demux of the provider stream.
      const audio = await aacUnits(fetched.local)
      const at = source.indexOf(audio[0])
      assert.ok(at > 0)
      assert.deepEqual(audio, source.slice(at, at + audio.length), 'no dropped or repeated AAC')
      // Audio stays where the generator put it relative to each picture.
      const sync = await syncOffsets(fetched.local, fps)
      assert.ok(sync.length >= fetched.segments.length - 1, 'beeps are decoded')
      for (const o of sync)
        assert.ok(Math.abs(o.offset) < 0.002, `A/V offsets ${JSON.stringify(sync)} (${ids[0]})`)
      const from = fetched.segments.findIndex((x) => x.seq === Math.round(view.position / 1))
      assert.ok(from >= 0)
      return {
        seqs: fetched.segments.slice(from).map((x) => x.seq),
        ids: ids.slice(from * fps),
        audio,
        urls: fetched.urls,
        startAudio: at,
      }
    }

    // Pause at the live edge: the held point is a retained keyframe near live.
    const paused = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { behind: 0 })
    assert.ok(paused.position <= paused.live - 4 + 0.001 && paused.position >= paused.start)
    await checkView(paused, 'paused')
    // Oldest and random seeks.
    const oldest = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
    assert.equal(oldest.position, oldest.start)
    const oldestView = await checkView(oldest, 'oldest')
    let seed = 11
    for (let i = 0; i < 3; i++) {
      seed = (seed * 48271) % 2147483647
      const status = await s.status()
      const at =
        status.window.oldest + (seed / 2147483647) * (status.window.live - status.window.oldest - 6)
      const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { at })
      assert.ok(view.position <= at + 0.001 && view.position > at - 1.001)
      await checkView(view, `seek${i}`)
    }
    // Resume and continue twice from each snapshot's own end.
    const a = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { behind: 14 })
    const played = [await checkView(a, 'a')]
    let previous = a
    for (const tag of ['b', 'c']) {
      await wait(async () => (await s.status()).window.live >= previous.end + 8, 'more media')
      const next = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { at: previous.end })
      assert.equal(next.position, previous.end, 'continuation starts exactly at the previous end')
      played.push(await checkView(next, tag))
      previous = next
    }
    const ids = played.flatMap((v) => v.ids)
    for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, `picture ${i}`)
    assert.equal(played[1].seqs[0], played[0].seqs.at(-1)! + 1)
    assert.equal(played[2].seqs[0], played[1].seqs.at(-1)! + 1)

    // Expiry: pruned media answers 410, its point is refused, oldest recovers.
    await wait(async () => (await s.status()).window.oldest > oldest.position + 2, 'pruning', 90000)
    assert.equal((await s.get(oldestView.urls[0])).status, 410)
    const gone = await s.get(`tv/timeshift/${s.lease.id}`, 'POST', { at: oldest.position })
    assert.equal(gone.status, 410)
    const recovered = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
    await checkView(recovered, 'recovered')
    const window = (await s.status()).window
    assert.ok(window.live - window.oldest <= 60 + 1, 'never more than the configured window')
    const facts = (await s.json('tv/manage')).tuners.channels[0]
    assert.equal(facts.timeshift.state, 'recording')
    assert.equal(facts.mode, 'provider')
    assert.ok(!JSON.stringify(facts).includes(s.provider.origin))
    // Return to live releases the slot, its reservation and every file.
    await s.finish()
    assert.equal(archive.lookahead, 0)
  },
)

// ---------------------------------------------------------------------------
// Rates, roots, epochs and map identity.

/** Decode every segment of one snapshot and compare with the generator's frame numbers. */
async function exactView(s: Setup, dir: string, tag: string, view: { streamUrl: string }) {
  const fetched = await fetchView(s, view, dir, tag)
  const first = s.provider.state.segmentRequests[0]
  const per = Math.round(s.media.fps.num / s.media.fps.den)
  const ids = await frameIds(fetched.local)
  const startSeq = fetched.segments[0].seq
  assert.deepEqual(
    ids,
    Array.from({ length: fetched.segments.length * per }, (_, i) => per * (first + startSeq) + i),
  )
  for (const o of await syncOffsets(fetched.local, s.media.beepFrames))
    assert.ok(Math.abs(o.offset) < 0.002, `A/V offset ${o.offset}`)
  return fetched
}

test(
  'rational 29.97 and 23.976 fps B-frame fMP4 and a direct no-B root keep exact pictures, audio and the clock contract',
  { timeout: 240000 },
  async (t) => {
    for (const [name, options, delay] of [
      ['29.97 fps', { fps: '30000/1001', bframes: 2 }, 1001 / 30000],
      ['23.976 fps', { fps: '24000/1001', bframes: 2 }, 1001 / 24000],
      ['no B-frames, direct root, all clients', { bframes: 0 }, 0],
    ] as const)
      await t.test(name, async (t) => {
        const media = await encodeFmp4({ seconds: 40, ...options })
        const s = await setup(t, { media, clock: delay > 0 })
        const dir = await tmp('provider-fmp4-rate-')
        t.after(() => rm(dir, { recursive: true, force: true }))
        await wait(async () => {
          const status = await s.status()
          if (!status.available) assert.equal(status.reason, 'starting', status.message)
          return status.available && status.window.live - status.window.oldest >= 6
        }, `${name} buffer`)
        const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
        assert.ok(Math.abs((view.presentationDelay ?? 0) - delay) < 1e-9)
        const fetched = await exactView(s, dir, 'oldest', view)
        // A direct media root has no master: the snapshot playlist is top-level.
        if (!delay) assert.doesNotMatch(await (await s.get(view.streamUrl)).text(), /STREAM-INF/)
        // EXTINF is the decoded duration on the rational clock.
        const durations = fetched.playlist
          .split('\n')
          .filter((l) => l.startsWith('#EXTINF:'))
          .map((l) => Number.parseFloat(l.slice(8)))
        for (const d of durations.slice(0, -1))
          assert.ok(
            Math.abs(
              d - (media.fps.den * Math.round(media.fps.num / media.fps.den)) / media.fps.num,
            ) < 1e-6,
          )
        await s.finish()
      })
  },
)

test(
  'an all-P GOP inside B-frame fMP4 keeps the admitted decode clock and every source picture',
  { timeout: 60000 },
  async (t) => {
    const media = await encodeFmp4({
      seconds: 30,
      bframes: 2,
      preset: 'veryfast',
      x264Params: 'b-adapt=1:zones=200,262,b=1.0,b-bias=-100',
    })
    const types = await withFile(
      'adaptive.mp4',
      Buffer.concat([media.init, ...media.segments]),
      async (file) => {
        const { stdout } = await run('ffprobe', [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'frame=pict_type',
          '-of',
          'csv=p=0',
          file,
        ])
        return stdout
          .split('\n')
          .map((s) => s.split(',')[0])
          .filter((s) => /^[IPB]$/.test(s))
      },
    )
    assert.ok(types.slice(0, 25).includes('B'), 'the admitted GOP contains B-frames')
    assert.ok(
      Array.from({ length: 12 }, (_, n) => types.slice(n * 25, (n + 1) * 25)).some(
        (gop) => gop.length === 25 && gop[0] === 'I' && gop.slice(1).every((p) => p === 'P'),
      ),
      'FFmpeg independently confirms a P-only GOP',
    )
    const s = await setup(t, { media, speed: 2 })
    await wait(async () => {
      const status = await s.status()
      if (!status.available) assert.equal(status.reason, 'starting', status.message)
      return (
        status.available &&
        s.provider.state.segmentRequests.includes(14) &&
        status.window.live >= 13
      )
    }, 'buffering beyond the P-only GOP')
    const dir = await tmp('provider-fmp4-adaptive-')
    t.after(() => rm(dir, { recursive: true, force: true }))
    const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
    assert.equal(view.presentationDelay, 0.04)
    const fetched = await fetchView(s, view, dir, 'adaptive')
    const ids = await frameIds(fetched.local)
    const start = (s.provider.state.segmentRequests[0] + fetched.segments[0].seq) * 25
    assert.ok(ids.length >= 325)
    assert.deepEqual(
      ids,
      Array.from({ length: fetched.segments.length * 25 }, (_, i) => start + i),
    )
    const audio = await aacUnits(fetched.local),
      source = await sourceAudio(media)
    assert.ok(
      source.findIndex(
        (unit, i) => unit === audio[0] && audio.every((value, k) => source[i + k] === value),
      ) >= 0,
      'AAC payloads remain a contiguous source run through the P-only GOP',
    )
    const sync = await syncOffsets(fetched.local, 25)
    assert.ok(sync.length >= fetched.segments.length - 1)
    assert.ok(
      sync.every((o) => Math.abs(o.offset) < 0.002),
      'the generator beeps remain aligned to their pictures',
    )
    await s.finish()
  },
)

test(
  'labelled fMP4 epochs continue on one clock; an unlabelled reset interrupts',
  { timeout: 180000 },
  async (t) => {
    // The provider restarts its packager at virtual segment 12: decode times
    // start again from the beginning of the same encode.
    const order = [
      ...Array.from({ length: 12 }, (_, i) => i + 10),
      ...Array.from({ length: 30 }, (_, i) => i),
    ]
    const composite = (media: Fmp4Media): Fmp4Media => ({
      ...media,
      segments: order.map((i) => media.segments[i]),
      durations: order.map((i) => media.durations[i]),
    })
    for (const labelled of [true, false])
      await t.test(labelled ? 'labelled' : 'unlabelled', async (t) => {
        const s = await setup(t, {
          media: composite(reordered),
          arrange: (p) => {
            if (labelled)
              p.fmp4.playlist = (text) => {
                const sequence = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)![1])
                const first = sequence - p.state.sequence
                return text
                  .replace(
                    /(#EXT-X-MEDIA-SEQUENCE:[^\n]+\n)/,
                    `$1#EXT-X-DISCONTINUITY-SEQUENCE:${first > 12 ? 8 : 7}\n`,
                  )
                  .replace(
                    /(#EXT-X-MAP[^\n]*\n)?(#EXTINF:[^\n]+\n\/seg\/12\.ts)/,
                    '#EXT-X-DISCONTINUITY\n$1$2',
                  )
              }
          },
        })
        if (!labelled) {
          await wait(async () => (await s.status()).reason === 'interrupted', 'interruption', 40000)
          assert.match((await s.status()).message, /timeline changed or has a gap/)
          assert.equal((await s.get(s.lease.streamUrl)).status, 200, 'live continues')
          return s.finish()
        }
        await wait(
          async () => {
            const status = await s.status()
            if (!status.available) assert.equal(status.reason, 'starting', status.message)
            return status.available && status.window.live >= 18
          },
          'a buffer across the boundary',
          40000,
        )
        const first = s.provider.state.segmentRequests[0]
        assert.ok(first < 12)
        const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
        const dir = await tmp('provider-fmp4-epoch-')
        t.after(() => rm(dir, { recursive: true, force: true }))
        const fetched = await fetchView(s, view, dir, 'epochs')
        assert.match(fetched.playlist, /#EXT-X-DISCONTINUITY-SEQUENCE:0\n/)
        assert.equal(
          fetched.playlist.split('\n').filter((l) => l === '#EXT-X-DISCONTINUITY').length,
          1,
        )
        for (const { seq, bytes } of fetched.segments) {
          const file = join(dir, `one-${seq}.ts`)
          await writeFile(file, bytes)
          assert.deepEqual(
            await frameIds(file),
            Array.from({ length: 25 }, (_, i) => 25 * order[first + seq] + i),
            `segment ${seq}`,
          )
        }
        await s.finish()
      })
  },
)

test(
  'maps are re-read for every segment: a same-URI configuration change never enters the archive; equivalent maps and new URIs continue',
  { timeout: 180000 },
  async (t) => {
    const other = await encodeFmp4({ seconds: 4, bframes: 2, size: '480x360' })
    const restamped = Buffer.from(reordered.init)
    restamped.writeUInt32BE(987654, restamped.indexOf('mvhd') + 8) // creation time only
    const ready = (s: Setup) =>
      wait(async () => {
        const status = await s.status()
        if (!status.available) assert.equal(status.reason, 'starting', status.message)
        return status.available
      }, 'ready')
    await t.test('replaced bytes at the same URI with another encoding', async (t) => {
      const s = await setup(t)
      await ready(s)
      s.provider.pause()
      const archive = s.archive()!
      await new Promise((r) => setTimeout(r, 1200))
      const entries = archive.diagnostics.entries
      s.provider.fmp4.maps.set('main', other.init)
      s.provider.resume()
      await wait(async () => (await s.status()).reason === 'interrupted', 'interruption')
      assert.match((await s.status()).message, /changed its streams or encoding/)
      assert.ok(archive.diagnostics.entries === 0, 'revoked')
      assert.ok(entries > 0)
      assert.equal((await s.get(s.lease.streamUrl)).status, 200, 'live continues')
      await s.finish()
    })
    await t.test('equivalent bytes and a new map URI for later segments', async (t) => {
      const s = await setup(t)
      await ready(s)
      const from = s.provider.newest() + 2
      s.provider.fmp4.maps.set('alt', restamped)
      s.provider.fmp4.mapName = (n) => (n >= from ? 'alt' : 'main')
      await wait(
        () => s.provider.fmp4.mapReads.filter((n) => n === 'alt').length >= 3,
        'new map reads',
      )
      s.provider.fmp4.maps.set('main', restamped)
      await new Promise((r) => setTimeout(r, 1500))
      assert.equal((await s.status()).available, true, (await s.status()).message)
      const dir = await tmp('provider-fmp4-alt-')
      t.after(() => rm(dir, { recursive: true, force: true }))
      await exactView(
        s,
        dir,
        'alt',
        await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { behind: 6 }),
      )
      await s.finish()
    })
    await t.test('an already-seen segment relabelled with another map', async (t) => {
      const s = await setup(t)
      await ready(s)
      s.provider.fmp4.maps.set('alt', reordered.init)
      s.provider.fmp4.mapName = () => 'alt'
      await wait(async () => (await s.status()).reason === 'interrupted', 'interruption')
      assert.match((await s.status()).message, /renditions or segment addresses/)
      await s.finish()
    })
  },
)

test(
  'source, access and lifecycle changes during a held map read cancel it before anything publishes',
  { timeout: 180000 },
  async (t) => {
    for (const change of ['restriction', 'source', 'stop', 'close'] as const)
      await t.test(change, async (t) => {
        const s = await setup(t, { start: false })
        let armed = true,
          entered = false,
          closed = false
        s.provider.fmp4.mapHook = (_name, _req, res, body) => {
          if (!armed) return false
          entered = true
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(body.length) })
          res.write(body.subarray(0, 100))
          res.once('close', () => (closed = true))
          return true
        }
        const lease = await s.play()
        await wait(() => entered, 'a held map body')
        const archive = s.archive()!
        assert.equal(archive.diagnostics.entries, 0)
        if (change === 'restriction')
          s.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', s.owner.id)
        else if (change === 'source') {
          s.state.playlist = s.state.playlist!.replace('public-root', 'changed-public-root')
          await refreshTv(s.store, true)
        } else if (change === 'stop') await s.json(`tv/session/${lease.id}`, 'DELETE', {})
        else s.store.close()
        if (change !== 'close') liveManager(s.store).sweep()
        await wait(() => closed, 'map read cancelled')
        armed = false
        await settleLiveStreams(s.store)
        assert.equal(archive.diagnostics.entries, 0, 'nothing published')
        assert.equal(archive.diagnostics.timers, 0)
        assert.equal(liveManager(s.store).cache?.reservedBytes ?? 0, 0)
        assert.deepEqual(await cacheFiles(join(s.root, 'live-cache')), [])
        if (change !== 'close') await s.finish(change === 'stop')
      })
  },
)

test(
  'map redirects follow the authorized source path; a disallowed origin never reaches the map',
  { timeout: 120000 },
  async (t) => {
    for (const target of ['allowed', 'disallowed'] as const)
      await t.test(target, async (t) => {
        let elsewhere = 0
        const { createServer } = await import('node:http')
        const foreign = createServer((_req, res) => {
          elsewhere++
          res.writeHead(200, {
            'Content-Type': 'video/mp4',
            'Content-Length': String(reordered.init.length),
          })
          res.end(reordered.init)
        })
        await new Promise<void>((r) => foreign.listen(0, '127.0.0.1', r))
        t.after(() => new Promise<void>((r) => foreign.close(() => r())))
        const foreignOrigin = `http://127.0.0.1:${(foreign.address() as { port: number }).port}`
        const s = await setup(t, {
          arrange: (p) => {
            p.fmp4.mapHook = (name, _req, res) => {
              if (name !== 'main') return false
              res.writeHead(302, {
                Location:
                  target === 'allowed'
                    ? '/init/copy.mp4?token=public-init'
                    : `${foreignOrigin}/init.mp4`,
              })
              res.end()
              return true
            }
            p.fmp4.maps.set('copy', reordered.init)
          },
        })
        if (target === 'allowed') {
          await wait(async () => (await s.status()).available, 'a buffer via redirected maps')
          assert.ok(s.provider.fmp4.mapReads.includes('copy'))
        } else {
          await wait(
            async () => !(await s.status()).available && (await s.status()).reason !== 'starting',
            'refusal',
          )
          assert.equal(elsewhere, 0, 'the foreign origin is never contacted')
          assert.ok(!JSON.stringify(await s.status()).includes('127.0.0.1'))
        }
        assert.equal((await s.get(s.lease.streamUrl)).status, 200)
        await s.finish()
      })
  },
)

test(
  'unsupported fMP4 shapes are refused before buffering with specific reasons; live, catalogue and cache are untouched',
  { timeout: 300000 },
  async (t) => {
    const [twoAudio, wide, perFrame, perHalfSecond] = await Promise.all([
      encodeFmp4({ seconds: 12, audioTracks: 2 }),
      encodeFmp4({ seconds: 4, bframes: 0, size: '4160x64' }),
      encodeFmp4({ seconds: 12, segmentOptions: 'movflags=+frag_every_frame' }),
      encodeFmp4({ seconds: 12, segmentOptions: 'frag_duration=500000' }),
    ])
    /**
     * These FFmpeg modes put their first media into the init file (and leave
     * segment 0 as a bare styp): keep exactly FFmpeg's ftyp+moov bytes and its
     * later segments to test the media shape itself.
     */
    const repaired = (m: Fmp4Media): Fmp4Media => {
      let o = 0
      while (m.init.toString('latin1', o + 4, o + 8) !== 'moov') o += m.init.readUInt32BE(o)
      return {
        ...m,
        init: Buffer.from(m.init.subarray(0, o + m.init.readUInt32BE(o))),
        segments: m.segments.slice(1),
        durations: m.durations.slice(1),
      }
    }
    // Every FFprobe the server runs is logged by a PATH wrapper around the real one.
    const bin = await tmp('provider-fmp4-bin-')
    t.after(() => rm(bin, { recursive: true, force: true }))
    const real = (await run('sh', ['-c', 'command -v ffprobe'])).stdout.trim()
    const log = join(bin, 'ffprobe.log')
    await writeFile(
      join(bin, 'ffprobe'),
      `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`,
      {
        mode: 0o755,
      },
    )
    const path = process.env.PATH
    t.after(() => void (process.env.PATH = path))
    process.env.PATH = `${bin}:${path}`
    const probes = async () =>
      (await import('node:fs/promises')).readFile(log, 'utf8').then(
        (text) => text.split('\n').filter(Boolean).length,
        () => 0,
      )
    type Case = {
      name: string
      media?: Fmp4Media
      detail: RegExp
      arrange?: (p: Awaited<ReturnType<typeof fmp4Provider>>) => void
      noMap?: boolean
      noProbe?: boolean
    }
    const corrupt = Buffer.from(reordered.init)
    corrupt.write('encv', corrupt.indexOf('avc1'), 'latin1')
    const cases: Case[] = [
      {
        name: 'AES-128 encrypted map without an IV',
        detail: /initialization.*explicit.*IV/,
        noMap: true,
        arrange: (p) =>
          (p.fmp4.playlist = (text) =>
            text.replace('#EXT-X-MAP', '#EXT-X-KEY:METHOD=AES-128,URI="/keys/1.bin"\n#EXT-X-MAP')),
      },
      {
        name: 'map byte range',
        detail: /byte-range/,
        noMap: true,
        arrange: (p) =>
          (p.fmp4.playlist = (text) =>
            text.replace(/(#EXT-X-MAP:URI="[^"]+")/g, '$1,BYTERANGE="1346@0"')),
      },
      {
        name: 'map in a version 3 playlist',
        detail: /fragmented MP4 initialization declaration/,
        noMap: true,
        arrange: (p) => (p.fmp4.version = 3),
      },
      {
        name: 'truncated map',
        detail: /initialization section is malformed/,
        noProbe: true,
        arrange: (p) => p.fmp4.maps.set('main', reordered.init.subarray(0, 900)),
      },
      {
        name: 'encrypted sample entry',
        detail: /encrypted/,
        noProbe: true,
        arrange: (p) => p.fmp4.maps.set('main', corrupt),
      },
      {
        name: 'two audio tracks',
        media: twoAudio,
        detail: /one clear H\.264 and one AAC-LC/,
        noProbe: true,
      },
      {
        name: 'coded width beyond 4096 (SPS admission before any decoder)',
        media: wide,
        detail: /8-bit 4:2:0 progressive SDR/,
        noProbe: true,
      },
      {
        name: 'private map response',
        detail: /private, uncacheable/,
        arrange: (p) => (p.fmp4.mapHeaders = { 'Cache-Control': 'private' }),
        noProbe: true,
      },
      {
        name: 'oversized map declaration',
        detail: /initialization section is malformed/,
        noProbe: true,
        arrange: (p) =>
          (p.fmp4.mapHook = (_n, _req, res) => {
            res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(70000) })
            res.write(Buffer.alloc(64))
            return true
          }),
      },
      {
        name: 'FFmpeg frag_every_frame: media inside its init file',
        media: perFrame,
        detail: /initialization section is malformed/,
        noProbe: true,
      },
      {
        name: 'FFmpeg frag_every_frame: misordered composition offsets',
        media: repaired(perFrame),
        detail: /could not be decoded cleanly/,
      },
      {
        name: 'FFmpeg frag_duration: duplicate presentation times',
        media: repaired(perHalfSecond),
        detail: /constant-rate decode and presentation order/,
      },
    ]
    for (const c of cases)
      await t.test(c.name, async (t) => {
        const before = await probes()
        const s = await setup(t, {
          media: c.media,
          arrange: c.arrange,
          master: c.name.includes('AES'),
        })
        await wait(
          async () => (await s.status()).reason === 'provider',
          'a provider refusal',
          40000,
        ).catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await s.status())}`))
        const status = await s.status()
        assert.match(status.message, c.detail)
        assert.match(status.message, /stream type[\s\S]*Live TV still works/)
        assert.ok(!status.message.includes(s.provider.origin) && !status.message.includes('token'))
        if (c.noMap) assert.equal(s.provider.fmp4.mapReads.length, 0, 'the map is never read')
        if (c.noMap) assert.equal(s.provider.state.hits.get('/keys/1.bin') ?? 0, 0)
        if (c.noProbe) assert.equal(await probes(), before, 'no decoder or demuxer was started')
        assert.equal(liveManager(s.store).cache?.reservedBytes ?? 0, 0, 'no reservation is kept')
        assert.equal(s.archive()!.diagnostics.entries, 0)
        assert.equal((await s.get(s.lease.streamUrl)).status, 200, 'live still works')
        const denied = await s.get(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
        assert.equal(denied.status, 409)
        await s.finish()
      })
  },
)

test(
  'capacity, the clock contract and Store close keep live and release every owned byte',
  { timeout: 120000 },
  async (t) => {
    await t.test('insufficient capacity', async (t) => {
      const s = await setup(t, { minutes: '30', cacheMb: 64 })
      await wait(async () => (await s.status()).reason === 'capacity', 'capacity')
      assert.equal(s.provider.state.segmentRequests.length, 0)
      assert.equal(s.provider.fmp4.mapReads.length, 0)
      await s.finish()
    })
    await t.test(
      'a lease without the clock contract is told to update; live is unchanged',
      async (t) => {
        const s = await setup(t, { clock: false })
        await wait(async () => (await s.status()).reason === 'update', 'update reason', 20000)
        assert.equal((await s.get(s.lease.streamUrl)).status, 200)
        assert.equal(
          (await s.get(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })).status,
          409,
        )
        await s.finish()
      },
    )
    await t.test('Store close while recording', async (t) => {
      const s = await setup(t)
      await wait(async () => (await s.status()).available, 'ready')
      const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
      const urls = links(await (await s.get(view.streamUrl)).text())
      const reading = (await s.get(urls[0])).body!.getReader()
      await reading.read()
      const archive = s.archive()!
      s.store.close()
      await settleLiveStreams(s.store)
      await reading.cancel().catch(() => {})
      assert.deepEqual(
        [
          archive.diagnostics.readers,
          archive.diagnostics.timers,
          archive.diagnostics.reserved,
          archive.lookahead,
        ],
        [0, 0, 0, 0],
      )
      assert.deepEqual(await cacheFiles(join(s.root, 'live-cache')), [])
    })
  },
)

test(
  'a source or access change while the FFmpeg cross-check is pending publishes nothing and settles the validator',
  { timeout: 120000 },
  async (t) => {
    const bin = await tmp('provider-fmp4-hold-')
    t.after(() => rm(bin, { recursive: true, force: true }))
    const real = (await run('sh', ['-c', 'command -v ffprobe'])).stdout.trim()
    const marker = join(bin, 'hold'),
      entered = join(bin, 'entered')
    // Demux runs (`-f mp4`) wait while the marker exists; TS decodes never wait.
    await writeFile(
      join(bin, 'ffprobe'),
      `#!/bin/sh\ncase "$*" in *"-f mp4"*) while [ -e '${marker}' ]; do touch '${entered}'; sleep 0.05; done;; esac\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    )
    const path = process.env.PATH
    t.after(() => void (process.env.PATH = path))
    process.env.PATH = `${bin}:${path}`
    const { access, unlink } = await import('node:fs/promises')
    for (const change of ['restriction', 'source'] as const)
      await t.test(change, async (t) => {
        const s = await setup(t)
        await wait(async () => (await s.status()).available, 'ready')
        const archive = s.archive()!
        await writeFile(marker, '')
        await unlink(entered).catch(() => {})
        await wait(
          () =>
            access(entered).then(
              () => true,
              () => false,
            ),
          'a held cross-check',
        )
        const entries = archive.diagnostics.entries
        if (change === 'restriction')
          s.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', s.owner.id)
        else {
          s.state.playlist = s.state.playlist!.replace('public-root', 'changed-public-root')
          await refreshTv(s.store, true)
        }
        liveManager(s.store).sweep()
        await wait(() => !archive.active, 'the buffer stops')
        assert.ok(archive.diagnostics.entries <= entries, 'no publication after the change')
        await unlink(marker)
        // Restriction keeps the slot (live continues): the archive's own close
        // kills the held FFprobe and frees its validator slot asynchronously.
        const { providerValidatorsActive } = await import('../src/server/provider-hls-timeshift.ts')
        await wait(
          () => providerValidatorsActive(s.store) === 0 && archive.diagnostics.timers === 0,
          'the validator gate and archive timers drain',
          5000,
        )
        await s.finish()
      })
  },
)
