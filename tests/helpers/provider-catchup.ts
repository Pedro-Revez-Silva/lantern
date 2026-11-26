/**
 * Provider catch-up fixture (docs/provider-catchup.md): production handler,
 * file-backed SQLite, a loopback synthetic provider with a rolling live root
 * and finite archive playlists, and generated H.264/AAC MPEG-TS whose every
 * picture carries its own frame number. Live serves frames 0–49; archives
 * serve other, distinct frames, so decoded bytes prove which media played.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { handleRequest } from '../../src/server/http.ts'
import { refreshTv, classifyChannel } from '../../src/server/tv.ts'
import { liveManager } from '../../src/server/tv-sessions.ts'
import { tvFixture, guideXml, listing } from './tv.ts'
import { encodeRamp } from './provider-hls-timeshift.ts'

/** Frame numbers drawn by encodeRamp({ frameIds: true }), decoded from MPEG-TS bytes. */
export function videoIds(body: Buffer) {
  const raw = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'mpegts',
      '-i',
      'pipe:0',
      '-map',
      '0:v:0',
      '-an',
      '-vf',
      'scale=16:4:flags=neighbor,format=gray',
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { input: body, maxBuffer: 8e6 },
  )
  const ids: number[] = []
  for (let n = 0; n < raw.length / 64; n++) {
    let value = 0
    for (let bit = 0; bit < 16; bit++)
      if (raw[n * 64 + Math.floor(bit / 8) * 32 + Math.floor((bit % 8) * 2) + 1] > 170)
        value |= 1 << bit
    ids.push(value)
  }
  return ids
}
/** Decoded AAC frame count of an MPEG-TS body (audio really present). */
export function audioFrames(body: Buffer) {
  const out = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-f',
      'mpegts',
      '-i',
      'pipe:0',
      '-select_streams',
      'a:0',
      '-count_frames',
      '-show_entries',
      'stream=codec_name,nb_read_frames',
      '-of',
      'json',
    ],
    { input: body, maxBuffer: 8e6 },
  ).toString()
  const stream = JSON.parse(out).streams[0] ?? {}
  return {
    codec: stream.codec_name as string | undefined,
    frames: Number(stream.nb_read_frames ?? 0),
  }
}
export const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => from + i)

type Hold = {
  gate: Promise<void>
  release: () => void
  opened: Promise<void>
  markOpened: () => void
  closed: Promise<void>
  markClosed: () => void
}
function makeHold(): Hold {
  let release!: () => void, markOpened!: () => void, markClosed!: () => void
  const gate = new Promise<void>((r) => (release = r)),
    opened = new Promise<void>((r) => (markOpened = r)),
    closed = new Promise<void>((r) => (markClosed = r))
  return { gate, release, opened, markOpened, closed, markClosed }
}
export async function catchupFixture(
  t: TestContext,
  options: {
    tuners?: number
    seconds?: number
    programmes?: (now: number) => string
    /** Extra M3U entries appended after the catch-up channel (tvFixture origin URLs allowed). */
    extraChannels?: (fixtureOrigin: string) => string
  } = {},
) {
  const f = await tvFixture(t, true)
  const media = await encodeRamp({ seconds: options.seconds ?? 12, frameIds: true })
  const provider = {
    archives: new Map<string, string>(),
    segments: new Map<string, Buffer>(),
    types: new Map<string, string>(),
    redirects: new Map<string, string>(),
    holds: new Map<string, Hold>(),
    headerHolds: new Map<string, Promise<void>>(),
    requests: [] as string[],
  }
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url!, 'http://provider')
    provider.requests.push(u.pathname)
    const redirect = provider.redirects.get(u.pathname)
    if (redirect) {
      res.writeHead(302, { Location: redirect })
      res.end()
      return
    }
    await provider.headerHolds.get(u.pathname)
    if (u.pathname === '/live.m3u8') {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
      res.end(
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1,\n/live-0.ts\n#EXTINF:1,\n/live-1.ts\n',
      )
      return
    }
    const archive = provider.archives.get(u.pathname)
    if (archive !== undefined) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
      res.end(archive)
      return
    }
    const body = /^\/live-(\d+)\.ts$/.test(u.pathname)
      ? media.segments[Number(/(\d+)/.exec(u.pathname)![1])]
      : provider.segments.get(u.pathname)
    if (!body) {
      res.statusCode = 404
      res.end()
      return
    }
    res.setHeader('Content-Type', provider.types.get(u.pathname) ?? 'video/mp2t')
    res.setHeader('Content-Length', String(body.length))
    const hold = provider.holds.get(u.pathname)
    if (!hold) {
      res.end(body)
      return
    }
    // Send part of the body, then hold the response open until released.
    res.once('close', hold.markClosed)
    res.write(body.subarray(0, Math.floor(body.length / 2)))
    hold.markOpened()
    await hold.gate
    if (!res.destroyed) res.end(body.subarray(Math.floor(body.length / 2)))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  t.after(async () => {
    for (const h of provider.holds.values()) h.release()
    const manager = liveManager(f.store)
    for (const s of [...manager.sessions.values()]) manager.release(s.id)
    await Promise.allSettled([...manager.slots.values()].map((s) => s.closing))
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  })
  const now = Math.floor(Date.now() / 1000) * 1000
  const at = (seconds: number) => now + seconds * 1000
  const programmes =
    options.programmes?.(now) ??
    listing(at(-60), at(3600), 'Family now') +
      listing(at(-600), at(-300), 'Family past') +
      listing(
        at(-900),
        at(-600),
        'Adult past',
        '<rating system="age"><value>18+</value></rating>',
      ) +
      listing(at(-1200), at(-900), 'Unrated past', '') +
      listing(
        at(-1500),
        at(-1200),
        'Custom label past',
        '<rating system="provider"><value>FAMILY</value></rating>',
      ) +
      listing(at(-2100), at(-1800), 'Overlap A') +
      listing(at(-2000), at(-1900), 'Overlap B') +
      listing(at(-2400), at(-2100), 'Misaligned past') +
      listing(at(-2700), at(-2400), 'Encrypted past') +
      listing(at(-7200), at(-6900), 'Old past')
  f.state.guide = guideXml(programmes)
  f.store.options.iptvAllowedOrigins = [origin]
  f.store.options.iptvTuners = options.tuners ?? 2
  const declaration = `catchup="default" catchup-days="2" catchup-source="${origin}/archive/{utc}-{duration}.m3u8?token=public-archive-secret"`
  const playlist = (extra = declaration, live = `${origin}/live.m3u8?token=public-live-secret`) =>
    `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family" group-title="Family" ${extra},Family fixture\n${live}${options.extraChannels?.(f.origin) ?? ''}`
  f.state.playlist = playlist()
  await refreshTv(f.store, true)
  const channel = String(
    f.store.one(
      "SELECT id FROM tv_channels WHERE present=1 AND sample=0 AND name='Family fixture'",
    )!.id,
  )
  classifyChannel(f.store, f.owner, channel, 6)
  f.store.options.iptvCatchup = 'reviewed'
  const programme = (title: string) =>
    f.store.one('SELECT * FROM tv_programmes WHERE channel_id=? AND title=?', channel, title)!
  const archivePath = (title: string) => {
    const p = programme(title)
    const start = Date.parse(p.starts_at),
      end = Date.parse(p.ends_at)
    return `/archive/${start / 1000}-${(end - start) / 1000}.m3u8`
  }
  /** Register an archive for a guide airing: segment indices from the encoded media. */
  const archive = (
    title: string,
    segments: number[],
    shape: { pdt?: number | null; head?: string; endlist?: boolean; perSegment?: string } = {},
  ) => {
    const p = programme(title),
      start = Date.parse(p.starts_at)
    const pdt = shape.pdt === undefined ? start : shape.pdt
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:1',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:VOD',
    ]
    if (shape.head) lines.push(shape.head)
    segments.forEach((n, i) => {
      const path = `/a/${title.replace(/\W+/g, '-').toLowerCase()}-${n}.ts`
      provider.segments.set(path, media.segments[n])
      if (i === 0 && pdt != null)
        lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(pdt).toISOString()}`)
      if (shape.perSegment) lines.push(shape.perSegment)
      lines.push(`#EXTINF:${media.durations[n].toFixed(6)},`, `${path}?sig=public-segment-secret`)
    })
    if (shape.endlist !== false) lines.push('#EXT-X-ENDLIST')
    provider.archives.set(archivePath(title), lines.join('\n') + '\n')
    return archivePath(title)
  }
  const api = (path: string, method = 'GET', body?: unknown, profile?: string) =>
    handleRequest(f.store, f.request(path.replace(/^\/api\//, ''), method, body, profile))
  const json = async (path: string, method = 'GET', body?: unknown, profile?: string) => {
    const r = await api(path, method, body, profile)
    return { status: r.status, body: (await r.json()) as any }
  }
  /** Confirm catch-up for the channel exactly as an administrator would. */
  const enable = async (windowHours = 1) => {
    const status = await json('manage/tv-catchup')
    assert.equal(status.status, 200, JSON.stringify(status.body))
    const row = status.body.channels.find((c: any) => c.channelId === channel)
    assert.ok(row?.revision, JSON.stringify(status.body))
    const review = await json('manage/tv-catchup/reviews', 'POST', {
      channelId: channel,
      revision: row.revision,
      windowHours,
    })
    assert.equal(review.status, 201, JSON.stringify(review.body))
    const confirmed = await json(`manage/tv-catchup/reviews/${review.body.id}/confirm`, 'POST', {})
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
    return confirmed.body
  }
  const lines = (text: string) => text.split('\n').filter((l) => l && !l.startsWith('#'))
  /** Fetch every media URL a client would load from a lease, return the bytes. */
  const play = async (streamUrl: string, profile?: string) => {
    const root = await api(streamUrl, 'GET', undefined, profile)
    assert.equal(root.status, 200)
    let text = await root.text()
    if (text.includes('#EXT-X-STREAM-INF')) {
      const variant = await api(lines(text)[0], 'GET', undefined, profile)
      assert.equal(variant.status, 200)
      text = await variant.text()
    }
    assert.match(text, /#EXT-X-PLAYLIST-TYPE:VOD[\s\S]*#EXT-X-ENDLIST/)
    const parts: Buffer[] = []
    for (const url of lines(text)) {
      assert.ok(url.startsWith('/api/tv/catchup/stream/'), url)
      const r = await api(url, 'GET', undefined, profile)
      assert.equal(r.status, 200, await r.clone().text())
      assert.equal(r.headers.get('Content-Type'), 'video/mp2t')
      parts.push(Buffer.from(await r.arrayBuffer()))
    }
    return { playlist: text, bytes: Buffer.concat(parts), urls: lines(text) }
  }
  const hold = (path: string) => {
    const h = makeHold()
    provider.holds.set(path, h)
    return h
  }
  /** Rows the catch-up feature must never write. */
  const protectedRows = () =>
    JSON.stringify(
      [
        'titles',
        'episodes',
        'files',
        'progress',
        'viewing_sessions',
        'requests',
        'dvr_recordings',
        'dvr_episode_rules',
      ].map((table) => [
        table,
        f.store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)
          ? f.store.all(`SELECT * FROM ${table} ORDER BY rowid`)
          : // An absent table has no rows; other features may create theirs lazily.
            [],
      ]),
    )
  return {
    ...f,
    media,
    provider,
    providerOrigin: origin,
    now,
    at,
    channel,
    playlist,
    declaration,
    programme,
    archive,
    archivePath,
    api,
    json,
    enable,
    play,
    lines,
    hold,
    protectedRows,
    archiveRequests: () =>
      provider.requests.filter((p) => p.startsWith('/archive') || p.startsWith('/a/')).length,
  }
}
