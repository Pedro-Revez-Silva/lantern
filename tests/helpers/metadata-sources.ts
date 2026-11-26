/**
 * Fixture for metadata sources tests: real on-disk SQLite, real scanned
 * libraries of synthetic files, the production `handleRequest`, a loopback
 * fake Jellyfin and (optionally) a loopback fake TMDB. No real service,
 * credential or private media is used.
 */
import type { TestContext } from 'node:test'
import { createServer, type IncomingMessage } from 'node:http'
import { deflateSync, crc32 } from 'node:zlib'
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest, type Row } from '../../src/server/store.ts'
import {
  createAccount,
  attachAccount,
  selectProfile,
  saveProgress,
} from '../../src/server/domain.ts'
import { scanLibrary } from '../../src/server/library.ts'
import { handleRequest } from '../../src/server/http.ts'

export const KEY = 'fixtureJellyfinImportKey0123456789'
export const TMDB_TOKEN = 'fixture-tmdb-token-must-not-leak'
export const SERVER_ID = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'
export const MOVIES = '/mnt/media/Torrents/Movies'
export const VIDEOS = '/mnt/media/Torrents/Videos'

/** A small, valid PNG of one colour. */
export function png(width: number, height: number, rgb: [number, number, number]) {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([length, body, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3)])
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3)
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  )
}

const hex = (n: number) => n.toString(16).padStart(32, '0')
export const JF = {
  blade: hex(0xb1),
  arrival: hex(0xa2),
  heatCopy: hex(0xc3),
  uncatalogued: hex(0xd4),
  outside: hex(0xe5),
  noPath: hex(0xf6),
  show: hex(0x17),
  ep1: hex(0x171),
  ep2: hex(0x172),
  ep3: hex(0x173),
}
export type FakeItem = Row & { Id: string; Type: string; Name: string }
export type Logged = { method: string; url: string; authorization: string; host: string }

function catalogue(): FakeItem[] {
  return [
    {
      Id: JF.blade,
      Type: 'Movie',
      Name: 'Blade Runner 2049',
      ProductionYear: 2017,
      Overview:
        'Thirty years after the events of the first film, a new blade runner unearths a secret.',
      Genres: ['Science Fiction', 'Drama'],
      Path: `${MOVIES}/Blade Runner 2049 (2017)/Blade.Runner.2049.2017.1080p.mkv`,
      ProviderIds: { Tmdb: '335984', Imdb: 'tt1856101' },
      ImageTags: { Primary: 'p1' },
      BackdropImageTags: ['b1'],
      ServerId: SERVER_ID.replaceAll('-', ''),
    },
    {
      Id: JF.arrival,
      Type: 'Movie',
      Name: 'Arrival',
      ProductionYear: 2016,
      Overview: 'A linguist works with the military to communicate with alien lifeforms.',
      Genres: ['Drama', 'Science Fiction'],
      Path: `${MOVIES}/Arrival (2016)/Arrival.2016.mkv`,
      ProviderIds: { Tmdb: '329865' },
      ImageTags: { Primary: 'p2' },
    },
    {
      Id: JF.heatCopy,
      Type: 'Movie',
      Name: 'Heat Copy',
      ProductionYear: 1995,
      Overview: 'The hard-linked second copy.',
      Genres: ['Crime'],
      Path: `${MOVIES}/Heat Copy/Heat.Copy.1995.mkv`,
      ImageTags: { Primary: 'p3' },
    },
    {
      Id: JF.uncatalogued,
      Type: 'Movie',
      Name: 'Uncatalogued Link',
      ProductionYear: 2020,
      Path: `${MOVIES}/Uncatalogued (2020)/Uncatalogued.2020.mkv`,
      ImageTags: { Primary: 'p4' },
    },
    {
      Id: JF.outside,
      Type: 'Movie',
      Name: 'Outside Folder',
      Path: '/mnt/elsewhere/Outside.mkv',
      ImageTags: { Primary: 'p5' },
    },
    { Id: JF.noPath, Type: 'Movie', Name: 'No Path Film', ImageTags: { Primary: 'p6' } },
    {
      Id: JF.show,
      Type: 'Series',
      Name: 'Show One',
      ProductionYear: 2019,
      Overview: 'A synthetic series.',
      Genres: ['Animation'],
      Path: `${VIDEOS}/Show One`,
      ImageTags: { Primary: 'p7' },
      BackdropImageTags: ['b7'],
    },
    {
      Id: JF.ep1,
      Type: 'Episode',
      Name: 'Provider order says first',
      SeriesId: JF.show,
      ParentIndexNumber: 3,
      IndexNumber: 9,
      Path: `${VIDEOS}/Show One/Season 1/Show.One.S01E01.mkv`,
    },
    {
      Id: JF.ep2,
      Type: 'Episode',
      Name: 'Second',
      SeriesId: JF.show,
      ParentIndexNumber: 3,
      IndexNumber: 10,
      Path: `${VIDEOS}/Show One/Season 1/Show.One.S01E02.mkv`,
    },
    {
      Id: JF.ep3,
      Type: 'Episode',
      Name: 'Not in Lantern',
      SeriesId: JF.show,
      ParentIndexNumber: 3,
      IndexNumber: 11,
      Path: `${VIDEOS}/Show One/Season 1/Show.One.S01E03.mkv`,
    },
  ]
}

type Image = { type: string; bytes: Uint8Array; status?: number }
export function images() {
  return new Map<string, Image>([
    ['p1', { type: 'image/png', bytes: png(60, 90, [200, 40, 30]) }],
    ['b1', { type: 'image/png', bytes: png(160, 90, [20, 40, 200]) }],
    ['p2', { type: 'image/png', bytes: png(60, 90, [30, 200, 60]) }],
    ['p3', { type: 'image/png', bytes: png(60, 90, [90, 90, 90]) }],
    ['p4', { type: 'image/png', bytes: png(60, 90, [1, 2, 3]) }],
    ['p5', { type: 'image/png', bytes: png(60, 90, [4, 5, 6]) }],
    ['p6', { type: 'image/png', bytes: png(60, 90, [7, 8, 9]) }],
    ['p7', { type: 'image/png', bytes: png(60, 90, [250, 200, 0]) }],
    ['b7', { type: 'image/png', bytes: png(160, 90, [0, 200, 250]) }],
  ])
}

async function serve(
  handler: (
    req: IncomingMessage,
    url: URL,
  ) => Promise<{
    status: number
    type?: string
    headers?: Record<string, string>
    body?: Uint8Array | string
  }>,
  t: TestContext,
) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://fixture')
    const reply = await handler(request, url)
    response.statusCode = reply.status
    if (reply.type) response.setHeader('Content-Type', reply.type)
    for (const [k, v] of Object.entries(reply.headers ?? {})) response.setHeader(k, v)
    response.end(reply.body ?? '')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  return (server.address() as { port: number }).port
}

export async function sourcesFixture(
  t: TestContext,
  options: { tmdb?: boolean; jellyfin?: boolean; jellyfinUrl?: string } = {},
) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'metadata-sources-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const films = join(root, 'films'),
    series = join(root, 'series')
  for (const d of [
    'Blade Runner 2049 (2017)',
    'Arrival (2016)',
    'Heat (1995)',
    'Heat Copy',
    'Uncatalogued (2020)',
  ])
    await mkdir(join(films, d), { recursive: true })
  await mkdir(join(series, 'Show One', 'Season 1'), { recursive: true })
  await writeFile(
    join(films, 'Blade Runner 2049 (2017)', 'Blade.Runner.2049.2017.1080p.mkv'),
    'blade',
  )
  await writeFile(join(films, 'Arrival (2016)', 'Arrival.2016.mkv'), 'arrival')
  await writeFile(join(films, 'Heat (1995)', 'Heat.1995.mkv'), 'heat')
  await link(
    join(films, 'Heat (1995)', 'Heat.1995.mkv'),
    join(films, 'Heat Copy', 'Heat.Copy.1995.mkv'),
  )
  await writeFile(join(series, 'Show One', 'Season 1', 'Show.One.S01E01.mkv'), 'e1')
  await writeFile(join(series, 'Show One', 'Season 1', 'Show.One.S01E02.mkv'), 'e2')

  // ------------------------------------------------------------ fake Jellyfin
  const jellyfin = {
    serverId: SERVER_ID,
    items: catalogue(),
    images: images(),
    log: [] as Logged[],
    hold: null as null | { pattern: RegExp; wait: Promise<void>; reached: () => void },
    redirect: null as null | RegExp,
    malformed: null as null | RegExp,
  }
  let redirectHits = 0
  const elsewhere = await serve(async () => {
    redirectHits++
    return { status: 200, type: 'application/json', body: '{"Items":[],"TotalRecordCount":0}' }
  }, t)
  const jfPort = await serve(async (request, url) => {
    jellyfin.log.push({
      method: request.method!,
      url: request.url!,
      authorization: String(request.headers.authorization ?? ''),
      host: String(request.headers.host),
    })
    const path = `${url.pathname}${url.search}`
    if (jellyfin.hold?.pattern.test(path)) {
      const hold = jellyfin.hold
      jellyfin.hold = null
      hold.reached()
      await hold.wait
    }
    if (request.method !== 'GET') return { status: 405 }
    if (!String(request.headers.authorization).includes(`Token="${KEY}"`)) return { status: 401 }
    if (jellyfin.redirect?.test(path))
      return { status: 302, headers: { Location: `http://127.0.0.1:${elsewhere}/jf/Items` } }
    if (jellyfin.malformed?.test(path))
      return { status: 200, type: 'application/json', body: '{"Items":"nope"}' }
    if (url.pathname === '/jf/System/Info')
      return {
        status: 200,
        type: 'application/json',
        body: JSON.stringify({
          Id: jellyfin.serverId,
          ServerName: 'Fixture Jellyfin',
          Version: '10.10.7',
        }),
      }
    if (url.pathname === '/jf/Items') {
      const type = url.searchParams.get('IncludeItemTypes'),
        parent = url.searchParams.get('ParentId')
      const all = jellyfin.items
        .filter((i) => i.Type === type && (type !== 'Episode' || i.SeriesId === parent))
        .sort((a, b) => (a.Name < b.Name ? -1 : a.Name > b.Name ? 1 : 0))
      const start = Number(url.searchParams.get('StartIndex') ?? 0),
        limit = Number(url.searchParams.get('Limit') ?? 100)
      return {
        status: 200,
        type: 'application/json',
        body: JSON.stringify({
          Items: all.slice(start, start + limit),
          TotalRecordCount: all.length,
        }),
      }
    }
    const image = /^\/jf\/Items\/([a-f0-9]{32})\/Images\/(Primary|Backdrop\/0)$/.exec(url.pathname)
    if (image) {
      const found = jellyfin.images.get(url.searchParams.get('tag') ?? '')
      if (!found) return { status: 404 }
      return { status: found.status ?? 200, type: found.type, body: found.bytes }
    }
    return { status: 404 }
  }, t)

  // --------------------------------------------------------------- fake TMDB
  const tmdb = { calls: [] as { path: string; authorization: string }[] }
  const tmdbPort = options.tmdb
    ? await serve(async (request, url) => {
        tmdb.calls.push({
          path: url.pathname,
          authorization: String(request.headers.authorization),
        })
        const movie = {
          id: 335984,
          title: 'Blade Runner 2049',
          original_title: 'Blade Runner 2049',
          release_date: '2017-10-04',
          runtime: 164,
          adult: false,
          overview: 'TMDB overview.',
          genres: [{ name: 'Science Fiction' }],
          poster_path: '/tmdb-poster.jpg',
          backdrop_path: '/tmdb-backdrop.jpg',
          release_dates: { results: [] },
          external_ids: { imdb_id: 'tt1856101' },
          credits: { cast: [], crew: [] },
        }
        if (url.pathname === '/3/configuration')
          return {
            status: 200,
            type: 'application/json',
            body: JSON.stringify({ images: { base_url: 'x' } }),
          }
        if (url.pathname === '/3/movie/335984')
          return { status: 200, type: 'application/json', body: JSON.stringify(movie) }
        if (url.pathname.startsWith('/3/search/') || url.pathname.startsWith('/3/trending/'))
          return {
            status: 200,
            type: 'application/json',
            body: JSON.stringify({ total_pages: 1, results: [{ ...movie, media_type: 'movie' }] }),
          }
        return { status: 404, type: 'application/json', body: '{}' }
      }, t)
    : 0

  const libraries = JSON.stringify([
    { id: 'films', name: 'Films', path: films, kind: 'movies' },
    { id: 'series', name: 'Series', path: series, kind: 'series' },
  ])
  const store = new Store(join(root, 'lantern.sqlite'), {
    libraries,
    jellyfinUrl: options.jellyfinUrl,
    ...(options.tmdb
      ? { metadataToken: TMDB_TOKEN, metadataBaseUrl: `http://127.0.0.1:${tmdbPort}/3/` }
      : {}),
    ...(options.jellyfin === false
      ? {}
      : {
          metadataSources: {
            jellyfin: {
              url: `http://127.0.0.1:${jfPort}/jf`,
              apiKey: KEY,
              libraries: JSON.stringify([
                { library: 'films', path: MOVIES },
                { library: 'series', path: VIDEOS },
              ]),
            },
          },
        }),
  })
  t.after(() => store.close())
  const accountId = await createAccount(store, 'owner', 'fixture owner password', 'Owner')
  await scanLibrary(store)
  // Created after the scan: same inode as Arrival, never catalogued itself.
  await link(
    join(films, 'Arrival (2016)', 'Arrival.2016.mkv'),
    join(films, 'Uncatalogued (2020)', 'Uncatalogued.2020.mkv'),
  )
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', accountId)!.id as string
  const kid = id()
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES (?,?,'Kid','sage',12,0)",
    kid,
    accountId,
  )
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, accountId)
  await selectProfile(store, device, owner)
  const titleOf = (name: string) => store.one('SELECT * FROM titles WHERE name=?', name)!
  const blade = titleOf('Blade Runner').id as string
  saveProgress(
    store,
    { id: owner, accountId, ageLimit: null } as never,
    blade,
    blade,
    120,
    9840,
    false,
    'fixture-session',
  )

  const request = (
    path: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
        ...headers,
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  const call = async (
    path: string,
    method = 'GET',
    body?: unknown,
    headers?: Record<string, string>,
  ) => {
    const response = await handleRequest(store, request(path, method, body, headers))
    const type = response.headers.get('content-type') ?? ''
    const text = type.includes('json') ? await response.text() : ''
    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
      text,
      response,
    }
  }
  const select = (profileId: string) => selectProfile(store, device, profileId)
  /** Holds the next matching fake-Jellyfin request until `release()`. */
  const hold = (pattern: RegExp) => {
    let reached!: () => void, release!: () => void
    const atHold = new Promise<void>((r) => (reached = r))
    const wait = new Promise<void>((r) => (release = r))
    jellyfin.hold = { pattern, wait, reached }
    return { reached: atHold, release }
  }
  const snapshot = () => ({
    titles: store.all('SELECT id,kind,age_rating,external_ids FROM titles ORDER BY id'),
    episodes: store.all('SELECT * FROM episodes ORDER BY id'),
    files: store.all('SELECT * FROM files ORDER BY id'),
    progress: store.all('SELECT * FROM progress ORDER BY profile_id,item_id'),
    metadata: store.all('SELECT * FROM title_metadata ORDER BY title_id'),
    overrides: store.all('SELECT * FROM title_overrides ORDER BY title_id'),
    accounts: store.all('SELECT id,username,is_admin,external_id FROM accounts ORDER BY id'),
  })
  return {
    root,
    films,
    series,
    store,
    accountId,
    owner,
    kid,
    device,
    raw,
    jellyfin,
    tmdb,
    jfPort,
    redirectHits: () => redirectHits,
    call,
    request,
    select,
    hold,
    snapshot,
    titleOf,
  }
}
export type SourcesFixture = Awaited<ReturnType<typeof sourcesFixture>>
