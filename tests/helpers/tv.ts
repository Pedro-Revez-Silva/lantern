import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Store, id, digest } from '../../src/server/store.ts'
import {
  createAccount,
  attachAccount,
  selectProfile,
  active,
  profiles,
} from '../../src/server/domain.ts'
import { refreshTv, tvGuide, classifyChannel } from '../../src/server/tv.ts'
import { settleLiveStreams } from '../../src/server/tv-sessions.ts'
import { settleDvr } from '../../src/server/dvr.ts'

export const xmlTime = (at: number) =>
  new Date(at)
    .toISOString()
    .replace(/[-:T.Z]/g, '')
    .slice(0, 14) + ' +0000'
export function listing(
  start: number,
  end: number | null,
  title: string,
  ratings = '<rating system="age"><value>6+</value></rating>',
  channel = 'guide-family',
) {
  return `<programme channel="${channel}" start="${xmlTime(start)}"${end == null ? '' : ` stop="${xmlTime(end)}"`}><title>${title}</title><desc>Programme description</desc><category>Fixture</category>${ratings}</programme>`
}
export const guideXml = (programmes: string) =>
  `<tv><channel id="guide-family"><display-name>Family guide</display-name></channel>${programmes}</tv>`
export async function tvFixture(t: TestContext, persistent = false) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'tv-guide-'))
  const path = persistent ? join(root, 'lantern.db') : ':memory:'
  const store = new Store(path, { demo: false })
  t.after(async () => {
    store.close()
    await settleDvr(store)
    await settleLiveStreams(store)
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'guide-admin', 'public-guide-fixture', 'Guide admin')
  const childId = id()
  store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES (?,?,?,?,?)',
    childId,
    account,
    'Child',
    'blue',
    12,
  )
  const raw = id() + id(),
    device = digest(raw)
  store.run(
    'INSERT INTO devices (token,expires_at) VALUES (?,?)',
    device,
    Date.now() + 30 * 86400000,
  )
  attachAccount(store, device, account)
  const owner = profiles(store, device).find((p) => p.isManager)!
  await selectProfile(store, device, owner.id)
  const child = profiles(store, device).find((p) => p.id === childId)!
  const start = Math.floor(Date.now() / 1000) * 1000 - 60000,
    boundary = start + 360000
  const state = {
    playlistId: 'playlist-family',
    root: '/master.m3u8',
    guide: guideXml(
      listing(start, boundary, 'Family now') +
        listing(
          boundary,
          boundary + 3600000,
          'Adult later',
          '<rating system="age"><value>18+</value></rating>',
        ),
    ),
    badPlaylist: false,
    badGuide: false,
    requests: [] as string[],
    beforeManifest: null as null | (() => Promise<void>),
    beforeGuide: null as null | (() => Promise<void>),
    playlist: null as string | null,
    raw: null as Buffer | null,
    rawRequests: 0,
    rawActive: 0,
    rawPeak: 0,
    resources: new Map<string, Buffer | string>(),
  }
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://fixture')
    state.requests.push(u.pathname)
    if (state.resources.has(u.pathname)) {
      const data = Buffer.from(state.resources.get(u.pathname)!)
      res.setHeader(
        'Content-Type',
        u.pathname.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'application/octet-stream',
      )
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
      if (range) {
        res.statusCode = 206
        res.setHeader('Content-Range', `bytes ${range[1]}-${range[2]}/${data.length}`)
        res.end(data.subarray(Number(range[1]), Number(range[2]) + 1))
      } else res.end(data)
    } else if (u.pathname.startsWith('/channels')) {
      res.setHeader('Content-Type', 'text/plain')
      res.end(
        state.badPlaylist
          ? 'bad playlist'
          : (state.playlist ??
              `#EXTM3U\n#EXTINF:-1 tvg-id="${state.playlistId}" group-title="Family",Family fixture\n${origin}${state.root}?token=public-provider-fixture`),
      )
    } else if (['/raw.ts', '/extensionless'].includes(u.pathname) && state.raw) {
      state.rawRequests++
      state.rawActive++
      state.rawPeak = Math.max(state.rawPeak, state.rawActive)
      res.setHeader('Content-Type', 'video/mp2t')
      let offset = 0
      const timer = setInterval(() => {
        if (offset >= state.raw!.length) {
          clearInterval(timer)
          res.end()
          return
        }
        res.write(state.raw!.subarray(offset, offset + 188 * 128))
        offset += 188 * 128
      }, 30)
      res.once('close', () => {
        clearInterval(timer)
        state.rawActive--
      })
    } else if (u.pathname.startsWith('/guide')) {
      await state.beforeGuide?.()
      res.setHeader('Content-Type', 'application/xml')
      res.end(state.badGuide ? 'invalid guide' : state.guide)
    } else if (u.pathname === '/redirect.m3u8') {
      res.writeHead(302, { Location: '/nested/master.m3u8' })
      res.end()
    } else if (u.pathname.includes('master')) {
      await state.beforeManifest?.()
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
      res.end(
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n' +
          (u.pathname.startsWith('/nested/') ? 'media.m3u8' : '/media.m3u8'),
      )
    } else if (['/media.m3u8', '/nested/media.m3u8'].includes(u.pathname)) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n/segment.ts\n#EXT-X-ENDLIST')
    } else if (u.pathname === '/segment.ts') {
      res.setHeader('Content-Type', 'video/mp2t')
      res.end('public-media-fixture')
    } else {
      res.statusCode = 404
      res.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  store.options.iptvPlaylist = `${origin}/channels.m3u`
  store.options.iptvGuide = `${origin}/guide.xml`
  await refreshTv(store, true)
  const channel = (await tvGuide(store, owner)).channels[0]
  classifyChannel(store, owner, channel.id, 6)
  const request = (path: string, method = 'GET', body?: unknown, profile?: string) =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
        Origin: 'http://lantern.local',
        ...(profile ? { 'X-Lantern-Profile': profile } : {}),
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  return {
    store,
    root,
    path,
    device,
    owner,
    child,
    channel,
    state,
    origin,
    start,
    boundary,
    request,
    active: () => active(store, device),
  }
}
