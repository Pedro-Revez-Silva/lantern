/**
 * Reordered (B-frame) provider HLS (docs/provider-bframes.md): real routes,
 * SQLite, provider bytes, FFmpeg/FFprobe and per-frame source identities.
 */
import { test, before, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tvFixture } from './helpers/tv.ts'
import {
  encodeRamp,
  rollingProvider,
  frameIds,
  aacPackets,
  cacheFiles,
  type Encoded,
} from './helpers/provider-hls-timeshift.ts'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv, classifyChannel } from '../src/server/tv.ts'
import { liveManager, settleLiveStreams } from '../src/server/tv-sessions.ts'
import {
  inspectTs,
  checkProbe,
  probeSegment,
  providerValidatorsActive,
  ProviderTimeline,
  type TsFacts,
} from '../src/server/provider-hls-timeshift.ts'

const AAC = 1920
const D = 7200 // x264 -bf 2 (b-pyramid): two 40 ms frames
let bframes: Encoded
before(async () => {
  bframes = await encodeRamp({ seconds: 150, bframes: 2, frameIds: true })
})
const api = (url: string) => (url.startsWith('/api/') ? url.slice(5) : url)
const links = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))
const seqOf = (url: string) => Number(/seg0-(\d+)\.ts/.exec(decodeURIComponent(url))?.[1] ?? NaN)
async function wait(check: () => boolean | Promise<boolean>, what: string, timeout = 30000) {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 40))
  }
}
/** Packets of every PID except `pid`, concatenated in order. */
function without(data: Buffer, pid: number) {
  const out: Buffer[] = []
  for (let o = 0; o < data.length; o += 188)
    if ((((data[o + 1] & 0x1f) << 8) | data[o + 2]) !== pid) out.push(data.subarray(o, o + 188))
  return Buffer.concat(out)
}

type Setup = Awaited<ReturnType<typeof setup>>
async function setup(
  t: TestContext,
  options: {
    media?: Encoded
    clock?: boolean
    cacheMb?: number
    paced?: boolean
    arrange?: (provider: Awaited<ReturnType<typeof rollingProvider>>) => void
  } = {},
) {
  const f = await tvFixture(t)
  const provider = await rollingProvider(t, {
    media: options.media ?? bframes,
    speed: 3,
    paced: options.paced,
  })
  options.arrange?.(provider)
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvCacheBytes = (options.cacheMb ?? 512) * 1048576
  f.store.options.iptvTimeshiftMinutes = '1'
  f.store.options.iptvAllowedOrigins = [provider.origin]
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family",Reordered fixture\n${provider.root()}`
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
  const lease = await json(
    `tv/playback/${channel}${options.clock === false ? '' : '?clock=1'}`,
    'POST',
    {},
  )
  assert.equal((await get(lease.streamUrl)).status, 200)
  const status = (id = lease.id) => json(`tv/timeshift/${id}`)
  const archive = () => liveManager(f.store).slots.values().next().value?.archive
  return { ...f, provider, channel, lease, get, json, status, archive }
}

/** Fetch a snapshot's playlist and every segment, and write a local copy. */
async function fetchView(s: Setup, view: { streamUrl: string }, dir: string, tag: string) {
  const response = await s.get(view.streamUrl)
  assert.equal(response.status, 200)
  const playlist = await response.text()
  assert.match(
    playlist,
    /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-INDEPENDENT-SEGMENTS[\s\S]*#EXT-X-ENDLIST/,
  )
  const urls = links(playlist)
  const segments: { seq: number; bytes: Buffer }[] = []
  for (const url of urls) {
    const r = await s.get(url)
    assert.equal(r.status, 200, `${url} -> ${r.status}`)
    segments.push({ seq: seqOf(url), bytes: Buffer.from(await r.arrayBuffer()) })
  }
  let k = 0
  for (const segment of segments)
    await writeFile(join(dir, `${tag}-${segment.seq}.ts`), segment.bytes)
  await writeFile(
    join(dir, `${tag}.m3u8`),
    playlist
      .split('\n')
      .map((l) => (l.startsWith('/api/') ? `${tag}-${segments[k++].seq}.ts` : l))
      .join('\n'),
  )
  return { playlist, urls, segments, local: join(dir, `${tag}.m3u8`) }
}

test(
  'fractional frame periods keep a stable B-frame delay across independently rounded timestamps',
  { timeout: 120000 },
  async (t) => {
    const signal = new AbortController().signal
    for (const [fps, gop, depth, frames] of [
      [24000 / 1001, 30, 2, 2],
      [60000 / 1001, 61, 1, 1],
    ]) {
      await t.test(`${fps} fps`, async (subtest) => {
        const media = await encodeRamp({ seconds: 20, fps, gop, bframes: depth, frameIds: true })
        const timeline = new ProviderTimeline()
        const configs = new Set<string>(),
          raw = new Set<number>()
        for (let i = 0; i < 6; i++) {
          const facts = inspectTs(media.segments[i])
          const probe = await probeSegment(media.segments[i], signal)
          const checked = checkProbe(facts, probe)
          raw.add(facts.video.delay)
          configs.add(checked.config)
          assert.equal(checked.delay, checked.step * frames)
          assert.ok(Math.abs(facts.video.delay - checked.delay) <= 2)
          timeline.admit(facts, checked, media.durations[i], media.segments[i].length)
          assert.throws(
            () =>
              checkProbe(
                { ...facts, video: { ...facts.video, delay: Math.round(checked.delay) + 3 } },
                probe,
              ),
            /timestamps|timing|reordered|clock/,
          )
        }
        assert.equal(raw.size, 2, 'fixture really alternates its integer-tick delay')
        assert.equal(configs.size, 1, 'rounding is not a format change')
        const s = await setup(subtest, { media, paced: true })
        await wait(async () => {
          const status = await s.status()
          if (!status.available) assert.equal(status.reason, 'starting', status.message)
          return status.available && status.window.live - status.window.oldest >= 3
        }, 'fractional-rate buffer')
        const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
        assert.ok(Math.abs(view.presentationDelay - frames / fps) < 1e-9)
        const root = await s.get(view.streamUrl)
        const urls = links(await root.text())
        assert.ok(urls.length >= 2)
        const first = s.provider.state.segmentRequests[0]
        const received: { servedPath: string; sourcePath: string }[] = []
        for (const url of urls) {
          const response = await s.get(url)
          assert.equal(response.status, 200)
          const bytes = Buffer.from(await response.arrayBuffer())
          const servedPath = join(s.root, `fractional-served-${seqOf(url)}.ts`)
          const sourcePath = join(s.root, `fractional-source-${seqOf(url)}.ts`)
          await writeFile(servedPath, bytes)
          await writeFile(sourcePath, media.segments[first + seqOf(url)])
          received.push({ servedPath, sourcePath })
        }
        await s.json(`tv/session/${s.lease.id}`, 'DELETE', {})
        await settleLiveStreams(s.store)
        for (const { servedPath, sourcePath } of received)
          assert.deepEqual(
            await frameIds(servedPath),
            await frameIds(sourcePath),
            'every served picture decodes as its source picture',
          )
      })
    }
  },
)

test(
  'reordered provider media keeps every source picture and AAC frame across seeks, continuations, pruning and recovery',
  { timeout: 240000 },
  async (t) => {
    const root = resolve('.data/test-tmp')
    await mkdir(root, { recursive: true })
    const dir = await mkdtemp(join(root, 'provider-bframes-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    // Source truth: per-segment picture numbers and every AAC packet's bytes.
    const sourceAudio = new Map<number, string>()
    for (const [n, bytes] of bframes.segments.entries()) {
      const file = join(dir, `source-${n}.ts`)
      await writeFile(file, bytes)
      if (n < 3)
        assert.deepEqual(
          await frameIds(file),
          Array.from({ length: 25 }, (_, i) => 25 * n + i),
        )
      for (const p of await aacPackets(file)) sourceAudio.set(p.pts, p.hash)
      await rm(file)
    }
    const s = await setup(t, { paced: true })
    await wait(async () => {
      const status = await s.status()
      return status.available && status.window.live - status.window.oldest >= 24
    }, 'a reordered buffer')
    const first = s.provider.state.segmentRequests[0]
    const archive = s.archive()!
    assert.equal(archive.presentationDelay, D / 90000)
    assert.ok(archive.diagnostics.scratch <= 8 * 1048576)
    // A legacy client on the same slot is told to update instead of being
    // handed the reordered clock; its ordinary live keeps working.
    const legacy = await s.json(`tv/playback/${s.channel}`, 'POST', {})
    assert.equal((await s.get(legacy.streamUrl)).status, 200)
    const old = await s.status(legacy.id)
    assert.equal(old.available, false)
    assert.equal(old.reason, 'update')
    assert.match(old.message, /updated Lantern app[\s\S]*Live TV still works/)
    const refused = await s.get(`tv/timeshift/${legacy.id}`, 'POST', { oldest: true })
    assert.equal(refused.status, 409)
    assert.match((await refused.json()).error, /updated Lantern app/)
    // The advertisement is explicit: a later echo upgrades that lease only.
    const upgraded = await s.json(`tv/timeshift/${legacy.id}?clock=1`)
    assert.equal(upgraded.available, true)
    await s.json(`tv/session/${legacy.id}`, 'DELETE', {})

    const checkView = async (view: Record<string, number>, tag: string) => {
      assert.equal(view.presentationDelay, D / 90000)
      const fetched = await fetchView(s, view as never, dir, tag)
      const startSeq = fetched.segments[0].seq
      let videoStart = -1,
        videoEnd = -1
      for (const { seq, bytes } of fetched.segments) {
        const source = bframes.segments[first + seq]
        const facts = inspectTs(bytes)
        const raw = inspectTs(source)
        // Video and PSI packets are the provider's own bytes, in order.
        assert.ok(without(bytes, facts.audio.pid).equals(without(source, raw.audio.pid)))
        assert.deepEqual(facts.video, raw.video)
        // Audio covers the segment's own presentation interval within one AAC frame.
        const offset = facts.audio.first - facts.video.first,
          end = offset + facts.audio.frames * AAC - facts.video.frames * 3600
        assert.ok(offset >= 0 && offset < AAC + 2, `audio start ${offset}`)
        assert.ok(end >= -2 && end < AAC + 2, `audio end ${end}`)
        // hls.js anchors at min(first audio, first video DTS): exactly the delay.
        assert.equal(facts.video.first - Math.min(facts.audio.first, facts.video.firstDts), D)
        if (videoStart < 0) videoStart = facts.video.first
        videoEnd = facts.video.first + facts.video.frames * 3600
      }
      // Every picture, decoded through the snapshot playlist, is the source's own.
      const ids = await frameIds(fetched.local)
      assert.deepEqual(
        ids,
        Array.from({ length: fetched.segments.length * 25 }, (_, i) => 25 * (first + startSeq) + i),
      )
      // Every AAC frame presented by the snapshot's video, once, byte-identical.
      const audio = await aacPackets(fetched.local)
      const expected = [...sourceAudio.entries()]
        .filter(([pts]) => pts >= videoStart && pts < videoEnd)
        .sort((a, b) => a[0] - b[0])
      assert.deepEqual(
        audio.map((p) => [p.pts, p.hash]),
        expected,
      )
      for (let i = 1; i < audio.length; i++) assert.equal(audio[i].pts - audio[i - 1].pts, AAC)
      // What a player opened at `position` plays: that segment onwards.
      const from = fetched.segments.findIndex((x) => x.seq === Math.round(view.position))
      assert.ok(from >= 0)
      const fromPts = inspectTs(fetched.segments[from].bytes).video.first
      return {
        seqs: fetched.segments.slice(from).map((x) => x.seq),
        ids: ids.slice(from * 25),
        audio: audio.filter((p) => p.pts >= fromPts),
        urls: fetched.urls,
      }
    }

    // Oldest, random seeks and the newest offered point.
    const oldest = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
    assert.equal(oldest.position, oldest.start)
    const oldestView = await checkView(oldest, 'oldest')
    let seed = 7
    for (let i = 0; i < 3; i++) {
      seed = (seed * 48271) % 2147483647
      const status = await s.status()
      const at =
        status.window.oldest + (seed / 2147483647) * (status.window.live - status.window.oldest - 6)
      const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { at })
      assert.ok(view.position <= at + 0.001 && view.position > at - 1.001)
      await checkView(view, `seek${i}`)
    }

    // Two continuations from each snapshot's own end: no skipped or repeated
    // picture or AAC frame at either boundary.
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
    const ids: number[] = [],
      pts: number[] = []
    for (const view of played) {
      ids.push(...view.ids)
      pts.push(...view.audio.map((p) => p.pts))
    }
    assert.equal(played[1].seqs[0], played[0].seqs.at(-1)! + 1)
    assert.equal(played[2].seqs[0], played[1].seqs.at(-1)! + 1)
    for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, `picture ${i}`)
    for (let i = 1; i < pts.length; i++) assert.equal(pts[i] - pts[i - 1], AAC, `AAC ${i}`)

    // Pruning: an old snapshot's media expires (410), its point is refused
    // explicitly, and the oldest point still recovers.
    await wait(async () => (await s.status()).window.oldest > oldest.position + 2, 'pruning', 60000)
    assert.equal((await s.get(oldestView.urls[0])).status, 410)
    const gone = await s.get(`tv/timeshift/${s.lease.id}`, 'POST', { at: oldest.position })
    assert.equal(gone.status, 410)
    const recovered = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
    await checkView(recovered, 'recovered')

    await s.json(`tv/session/${s.lease.id}`, 'DELETE', {})
    await settleLiveStreams(s.store)
    assert.equal(liveManager(s.store).cache?.reservedBytes ?? 0, 0)
    assert.deepEqual(await cacheFiles(join(s.root, 'live-cache')), [])
    assert.equal(archive.lookahead, 0)
  },
)

/** Rewrite the PTS and/or DTS of the `k`-th (decode-order) PES of `pid`. */
function retime(data: Buffer, pid: number, k: number, change: { pts?: number; dts?: number }) {
  const copy = Buffer.from(data)
  const put = (o: number, value: number, prefix: number) => {
    copy[o] = (prefix << 4) | (Math.floor(value / 2 ** 30) << 1) | 1
    copy[o + 1] = (value >>> 22) & 0xff
    copy[o + 2] = (((value >>> 15) & 0x7f) << 1) | 1
    copy[o + 3] = (value >>> 7) & 0xff
    copy[o + 4] = ((value & 0x7f) << 1) | 1
  }
  let seen = -1
  for (let o = 0; o < copy.length; o += 188) {
    if ((((copy[o + 1] & 0x1f) << 8) | copy[o + 2]) !== pid || !(copy[o + 1] & 0x40)) continue
    if (++seen !== k) continue
    const q = (copy[o + 3] >> 4) & 2 ? o + 5 + copy[o + 4] : o + 4
    const both = copy[q + 7] >> 6 === 3
    if (change.pts != null) put(q + 9, change.pts, both ? 3 : 2)
    if (change.dts != null) {
      assert.ok(both, 'PES carries a DTS')
      put(q + 14, change.dts, 1)
    }
    return copy
  }
  throw new Error('No such PES')
}

test(
  'reordered segments: bounded decode/presentation grids, closed GOPs, decoded pictures and the 33-bit clock',
  { timeout: 120000 },
  async () => {
    const signal = new AbortController().signal
    const [deep, open, wrapping, plain] = await Promise.all([
      encodeRamp({ seconds: 4, bframes: 16 }),
      encodeRamp({ seconds: 4, bframes: 2, openGop: true }),
      // The 33-bit clock wraps during the third second.
      encodeRamp({ seconds: 5, bframes: 2, tsOffset: (2 ** 33 - 133200 - 2.5 * 90000) / 90000 }),
      encodeRamp({ seconds: 6 }),
    ])
    const probed = async (data: Buffer, facts: TsFacts = inspectTs(data)) =>
      checkProbe(facts, await probeSegment(data, signal))
    const timeline = new ProviderTimeline()
    for (let n = 10; n < 16; n++) {
      const facts = inspectTs(bframes.segments[n])
      assert.equal(facts.video.delay, D)
      assert.equal(facts.video.firstDts, facts.video.first - D)
      assert.deepEqual(
        facts.video.pts,
        Array.from({ length: 25 }, (_, i) => facts.video.first + 3600 * i),
        'a complete, unique constant-rate presentation grid',
      )
      // The provider's audio leads the first picture by about the delay.
      assert.ok(facts.audio.first < facts.video.first - D + AAC)
      const p = await probed(bframes.segments[n], facts)
      assert.equal(p.delay, D)
      assert.deepEqual(timeline.admit(facts, p, 1, bframes.segments[n].length), {
        start: n - 10,
        duration: 1,
      })
    }
    // Malformed timing never reaches the decoder, or is refused by it.
    const segment = bframes.segments[20],
      facts = inspectTs(segment),
      pid = facts.video.pid,
      p0 = facts.video.first,
      d0 = facts.video.firstDts
    // Decode order here is I(p0) P(p0+3) b(p0+1) B(p0+2) ... (frames of 3600).
    assert.deepEqual(
      [0, 1, 2, 3].map((k) => inspectTs(retime(segment, pid, k, {})).video.pts.length),
      [25, 25, 25, 25],
    )
    // A leading picture (presented before the keyframe), a duplicate
    // presentation time, and decode times that repeat.
    assert.throws(() => inspectTs(retime(segment, pid, 1, { pts: p0 - 3600 })), /open GOP/)
    assert.throws(
      () => inspectTs(retime(segment, pid, 3, { pts: p0 + 3600 })),
      /constant-rate decode/,
    )
    assert.throws(
      () => inspectTs(retime(segment, pid, 3, { dts: p0 + 7200 })),
      /constant-rate decode/,
    )
    assert.throws(
      () => inspectTs(retime(segment, pid, 2, { dts: d0 + 3600 })),
      /constant-rate decode/,
    )
    // A gap in the presentation grid is found against the decoded frame rate.
    const lastPts = Math.max(...facts.video.pts)
    let latest = -1
    for (let k = 1; k < facts.video.frames; k++) {
      const moved = retime(segment, pid, k, { pts: lastPts + 3600 })
      if (Math.max(...inspectTs(moved).video.pts) === lastPts + 3600) {
        latest = k
        await assert.rejects(probed(moved), /constant-rate decode/)
        break
      }
    }
    assert.ok(latest > 0)
    // Deep reordering, a decoder that claims no reordering, the programme
    // clock on the audio PID, and decoded pictures that differ from the parse.
    await assert.rejects(probed(deep.segments[2]), /reordered \(B-frame\) pictures deeper/)
    const truth = await probeSegment(segment, signal)
    const edit = (change: (probe: Record<string, unknown>) => void) => {
      const copy = structuredClone(truth)
      change(copy)
      return copy
    }
    const video = (probe: Record<string, unknown>) =>
      (probe.streams as Record<string, unknown>[]).find((s) => s.codec_type === 'video')!
    assert.throws(
      () =>
        checkProbe(
          facts,
          edit((p) => (video(p).has_b_frames = 0)),
        ),
      /constant-rate decode/,
    )
    assert.throws(
      () =>
        checkProbe(
          facts,
          edit((p) => (video(p).has_b_frames = 9)),
        ),
      /deeper than Lantern supports/,
    )
    assert.throws(
      () => checkProbe({ ...facts, pcrPid: facts.audio.pid }, truth),
      /programme clock is carried on the audio/,
    )
    const pictures = (p: Record<string, unknown>) =>
      (p.frames as Record<string, unknown>[]).filter(
        (f) => Number(f.stream_index) === Number(video(p).index),
      )
    assert.throws(
      () =>
        checkProbe(
          facts,
          edit((p) => (pictures(p)[3].pts = Number(pictures(p)[3].pts) + 3600)),
        ),
      /could not be decoded cleanly/,
    )
    assert.throws(
      () =>
        checkProbe(
          facts,
          edit((p) => (p.frames = (p.frames as unknown[]).filter((f) => f !== pictures(p)[5]))),
        ),
      /could not be decoded cleanly/,
    )
    // Open GOPs start segments at non-IDR recovery pictures: refused as such.
    assert.throws(() => inspectTs(open.segments[2]), /independent keyframe/)
    // The wrap is named, whether it falls inside a segment...
    inspectTs(wrapping.segments[1])
    assert.throws(() => inspectTs(wrapping.segments[2]), /26\.5-hour/)
    // ...or exactly between two segments.
    const a = inspectTs(plain.segments[2]),
      b = inspectTs(plain.segments[3]),
      pa = await probed(plain.segments[2], a),
      pb = await probed(plain.segments[3], b)
    const shift = (f: TsFacts, by: number): TsFacts => ({
      ...f,
      video: { ...f.video, first: f.video.first + by },
      audio: { ...f.audio, first: f.audio.first + by },
    })
    const by = 2 ** 33 - (a.video.first + 25 * 3600)
    const near = new ProviderTimeline()
    near.admit(shift(a, by), pa, 1, plain.segments[2].length)
    assert.throws(
      () => near.admit(shift(b, by - 2 ** 33), pb, 1, plain.segments[3].length),
      /26\.5-hour/,
    )
    // Without reordering nothing changes: delay 0 and the same strict checks.
    assert.equal(a.video.delay, 0)
    assert.equal(pa.delay, 0)
  },
)

test(
  'reordered buffers keep every lifecycle bound: explicit epochs, validation-time changes, per-pull reads, capacity, timeouts and close',
  { timeout: 200000 },
  async (t) => {
    await t.test('labelled clock epochs realign audio only within each epoch', async (t) => {
      const index = [
        ...Array.from({ length: 10 }, (_, i) => i + 40),
        ...Array.from({ length: 50 }, (_, i) => i + 5),
      ]
      const media: Encoded = {
        segments: index.map((i) => bframes.segments[i]),
        durations: index.map((i) => bframes.durations[i]),
      }
      const s = await setup(t, {
        media,
        arrange: (provider) =>
          (provider.state.playlist = (text, last) => {
            const first = Math.max(0, last - provider.state.window + 1)
            return text
              .replace(
                /(#EXT-X-MEDIA-SEQUENCE:[^\n]+\n)/,
                `$1#EXT-X-DISCONTINUITY-SEQUENCE:${first > 10 ? 4 : 3}\n`,
              )
              .replace(/#EXTINF:[^\n]+\n\/seg\/(\d+)\.ts\?[^\n]+\n/g, (block, n) =>
                Number(n) === 10 ? `#EXT-X-DISCONTINUITY\n${block}` : block,
              )
          }),
      })
      await wait(async () => {
        const status = await s.status()
        return status.available && status.window.live >= 14
      }, 'both epochs')
      const first = s.provider.state.segmentRequests[0]
      assert.ok(first < 10)
      const dir = await mkdtemp(join(resolve('.data/test-tmp'), 'provider-bframes-epochs-'))
      t.after(() => rm(dir, { recursive: true, force: true }))
      const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
      const fetched = await fetchView(s, view, dir, 'epochs')
      assert.equal(
        fetched.playlist.split('\n').filter((l) => l === '#EXT-X-DISCONTINUITY').length,
        1,
      )
      const boundary = fetched.segments.findIndex((x) => first + x.seq === 10)
      assert.ok(boundary > 0)
      for (const [k, { seq, bytes }] of fetched.segments.entries()) {
        const facts = inspectTs(bytes)
        const offset = facts.audio.first - facts.video.first,
          end = offset + facts.audio.frames * AAC - facts.video.frames * 3600
        assert.ok(offset >= 0 && offset < AAC + 2, `start ${seq}`)
        // Only the last segment of the old epoch may end early: its remaining
        // audio was never in the provider's media before the explicit reset.
        if (k === boundary - 1) assert.ok(end >= -(D + AAC + 2) && end < AAC + 2, `end ${seq}`)
        else assert.ok(end >= -2 && end < AAC + 2, `end ${seq}`)
      }
      // Every picture decodes, across the boundary, as the provider's own.
      assert.deepEqual(
        await frameIds(fetched.local),
        fetched.segments.flatMap((x) =>
          Array.from({ length: 25 }, (_, i) => 25 * index[first + x.seq] + i),
        ),
      )
      await s.json(`tv/session/${s.lease.id}`, 'DELETE', {})
      await settleLiveStreams(s.store)
    })

    await t.test(
      'losing eligibility while a held segment is validated publishes nothing more',
      async (t) => {
        const s = await setup(t)
        await wait(async () => (await s.status()).available, 'ready')
        const archive = s.archive()!
        await wait(() => providerValidatorsActive(s.store) > 0, 'a validator', 20000)
        const entries = archive.diagnostics.entries
        s.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', s.owner.accountId)
        liveManager(s.store).sweep()
        await wait(() => archive.state === 'stopped', 'stop')
        assert.ok(archive.diagnostics.entries <= entries + 1)
        await wait(() => (liveManager(s.store).cache?.reservedBytes ?? 0) === 0, 'release')
        assert.deepEqual(await cacheFiles(join(s.root, 'live-cache')), [])
        assert.equal(archive.lookahead, 0)
        assert.equal(providerValidatorsActive(s.store), 0)
        s.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', s.owner.accountId)
      },
    )

    await t.test(
      'streamed realigned reads are re-authorized per pull; a source change ends the buffer',
      async (t) => {
        const s = await setup(t)
        await wait(async () => (await s.status()).available, 'ready')
        const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
        const segment = links(await (await s.get(view.streamUrl)).text())[0]
        const reading = await s.get(segment)
        s.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', s.owner.accountId)
        await assert.rejects(new Response(reading.body).arrayBuffer())
        assert.equal((await s.get(segment)).status, 403)
        s.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', s.owner.accountId)
        const again = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
        const next = links(await (await s.get(again.streamUrl)).text())[0]
        const open = (await s.get(next)).body!.getReader()
        await open.read()
        const archive = s.archive()!
        s.store.options.iptvAllowedOrigins = [s.provider.origin, 'http://public-fixture.invalid']
        await assert.rejects(async () => {
          while (!(await open.read()).done);
        })
        liveManager(s.store).sweep()
        await wait(() => !archive.active, 'source change')
        await wait(() => (liveManager(s.store).cache?.reservedBytes ?? 0) === 0, 'release')
        assert.deepEqual(await cacheFiles(join(s.root, 'live-cache')), [])
      },
    )

    await t.test(
      'capacity refusal keeps live; a stalled segment read interrupts only the buffer',
      async (t) => {
        const small = await setup(t, { cacheMb: 64 })
        await wait(async () => (await small.status()).reason === 'capacity', 'capacity')
        assert.equal((await small.get(small.lease.streamUrl)).status, 200)
        await small.json(`tv/session/${small.lease.id}`, 'DELETE', {})
        await settleLiveStreams(small.store)

        const s = await setup(t)
        await wait(async () => (await s.status()).available, 'ready')
        const from = s.provider.newest() + 1
        s.provider.state.segment = async (n, _req, res, body) => {
          if (n < from) return false
          res.writeHead(200, {
            'Content-Type': 'video/mp2t',
            'Content-Length': String(body.length),
          })
          res.write(body.subarray(0, 188 * 4))
          return true // never ends: the 20 s whole-read bound applies
        }
        const archive = s.archive()!
        await wait(() => archive.state === 'interrupted', 'read timeout', 40000)
        assert.match((await s.status()).message, /could not be read in time/)
        assert.equal((await s.get(s.lease.streamUrl)).status, 200)
        await wait(() => (liveManager(s.store).cache?.reservedBytes ?? 0) === 0, 'release')
        assert.equal(archive.lookahead, 0)
        s.provider.state.segment = null
      },
    )

    await t.test('Store close settles held media, readers and validation', async (t) => {
      const s = await setup(t)
      await wait(async () => (await s.status()).available, 'ready')
      const archive = s.archive()!
      const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
      const reading = (
        await s.get(links(await (await s.get(view.streamUrl)).text())[0])
      ).body!.getReader()
      await reading.read()
      assert.equal(archive.lookahead, 1)
      s.store.close()
      await settleLiveStreams(s.store)
      await reading.cancel().catch(() => {})
      assert.deepEqual(
        { ...archive.diagnostics, state: undefined, lookahead: archive.lookahead },
        {
          state: undefined,
          entries: 0,
          readers: 0,
          timers: 0,
          reserved: 0,
          scratch: 0,
          deferred: 0,
          lookahead: 0,
        },
      )
      assert.equal(providerValidatorsActive(s.store), 0)
      assert.deepEqual(await cacheFiles(join(s.root, 'live-cache')), [])
    })
  },
)
