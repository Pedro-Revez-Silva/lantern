import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, id, digest, type Row } from '../../src/server/store.ts'
import { attachAccount, createAccount, selectProfile } from '../../src/server/domain.ts'
import { scanLibrary } from '../../src/server/library.ts'
import { handleRequest } from '../../src/server/http.ts'
import {
  bindExternalIdentity,
  ensureExternalIdentitiesSchema,
} from '../../src/server/external-identities.ts'
import { torrent, hash } from './acquisition.ts'

export const SEERR_KEY = 'MTczMTU3NjAwMDAwMGZpeHR1cmUtc2VlcnIta2V5LTAwMDE='
export const INSTANCE = '7c0f3a52-1b9e-4d6a-9f21-5e8d2c4b6a10'
export const OTHER_INSTANCE = '11111111-2222-4333-8444-555555555555'
export const JELLYFIN_SERVER = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
export const JELLYFIN_USERS = {
  pedro: '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
  sofia: '1f1e2d3c4b5a69788796a5b4c3d2e1f0',
  kid: '2f1e2d3c4b5a69788796a5b4c3d2e1f0',
}
export const TMDB = {
  arrival: 329865,
  blade: 335984,
  dune: 693134,
  expanse: 63639,
  fight: 550,
  unrated: 900001,
  severance: 95396,
  sintel: 45745,
  heat: 949,
}

const seerrUser = (overrides: Row) => ({
  permissions: 32,
  warnings: [],
  email: `${overrides.username ?? overrides.jellyfinUsername ?? 'person'}@example.invalid`,
  plexUsername: null,
  username: null,
  jellyfinUsername: null,
  jellyfinUserId: null,
  userType: 2,
  plexId: null,
  avatar: '/avatarproxy/abc',
  avatarETag: null,
  avatarVersion: null,
  movieQuotaLimit: null,
  movieQuotaDays: null,
  tvQuotaLimit: null,
  tvQuotaDays: null,
  createdAt: '2023-01-02T10:00:00.000Z',
  updatedAt: '2024-02-03T10:00:00.000Z',
  requestCount: 0,
  ...overrides,
})

export function seerrUsers() {
  return [
    seerrUser({
      id: 1,
      displayName: 'Pedro J',
      jellyfinUsername: 'pedro',
      jellyfinUserId: JELLYFIN_USERS.pedro,
      userType: 3,
      permissions: 2,
      jellyfinAuthToken: 'leaked-jellyfin-token-never-store',
      jellyfinDeviceId: 'leaked-device-never-store',
    }),
    seerrUser({
      id: 2,
      displayName: 'Sofia S',
      jellyfinUsername: 'sofia-jf',
      jellyfinUserId: JELLYFIN_USERS.sofia,
      userType: 3,
    }),
    seerrUser({
      id: 3,
      displayName: 'sofia',
      username: 'sofia',
      userType: 2,
      password: 'never-store-hash',
    }),
    seerrUser({
      id: 4,
      displayName: 'Kid',
      jellyfinUsername: 'kid',
      jellyfinUserId: JELLYFIN_USERS.kid,
      userType: 3,
    }),
    seerrUser({
      id: 5,
      displayName: 'Old friend',
      plexUsername: 'oldfriend',
      userType: 1,
      plexToken: 'plex-token-never-store',
    }),
    seerrUser({
      id: 6,
      displayName: 'guest@example.invalid',
      email: 'guest@example.invalid',
      userType: 2,
    }),
  ]
}

const SERIES_TVDB: Record<number, number> = { [TMDB.expanse]: 280619 }

const media = (
  mediaId: number,
  kind: 'movie' | 'tv',
  tmdbId: number,
  status = 1,
  status4k = 1,
  extra: Row = {},
) => ({
  downloadStatus: [],
  downloadStatus4k: [],
  id: mediaId,
  mediaType: kind,
  tmdbId,
  tvdbId: kind === 'tv' ? (SERIES_TVDB[tmdbId] ?? tmdbId + 100000) : null,
  imdbId: kind === 'movie' ? `tt${String(tmdbId).padStart(7, '0')}` : null,
  status,
  status4k,
  createdAt: '2024-01-01T09:00:00.000Z',
  updatedAt: '2024-03-01T09:00:00.000Z',
  lastSeasonChange: '2024-01-01T09:00:00.000Z',
  mediaAddedAt: null,
  serviceId: 0,
  serviceId4k: null,
  externalServiceId: 77,
  externalServiceId4k: null,
  externalServiceSlug: 'slug',
  externalServiceSlug4k: null,
  ratingKey: null,
  ratingKey4k: null,
  jellyfinMediaId: 'abcdef0123456789abcdef0123456789',
  jellyfinMediaId4k: null,
  serviceUrl: 'http://radarr.internal/movie/slug',
  ...extra,
})

type RequestInput = {
  id: number
  status: number
  kind: 'movie' | 'tv'
  tmdbId: number
  mediaId: number
  by: number
  modifiedBy?: number | null
  is4k?: boolean
  seasons?: [number, number][]
  createdAt: string
  updatedAt: string
  mediaStatus?: number
  mediaStatus4k?: number
  route?: Row
  omitRoute?: string[]
}

export function seerrRequests(): RequestInput[] {
  return [
    {
      id: 11,
      status: 5,
      kind: 'movie',
      tmdbId: TMDB.arrival,
      mediaId: 2,
      by: 1,
      modifiedBy: 1,
      createdAt: '2024-01-10T08:30:00.000Z',
      updatedAt: '2024-01-12T20:00:00.000Z',
      mediaStatus: 5,
    },
    {
      id: 12,
      status: 2,
      kind: 'movie',
      tmdbId: TMDB.arrival,
      mediaId: 2,
      by: 1,
      modifiedBy: 1,
      is4k: true,
      createdAt: '2024-02-01T08:30:00.000Z',
      updatedAt: '2024-02-01T09:00:00.000Z',
      mediaStatus: 5,
      mediaStatus4k: 3,
    },
    {
      id: 13,
      status: 1,
      kind: 'tv',
      tmdbId: TMDB.severance,
      mediaId: 3,
      by: 2,
      seasons: [
        [1, 1],
        [2, 1],
        [3, 1],
      ],
      createdAt: '2024-03-05T18:00:00.000Z',
      updatedAt: '2024-03-05T18:00:00.000Z',
      mediaStatus: 5,
    },
    {
      id: 14,
      status: 2,
      kind: 'movie',
      tmdbId: TMDB.blade,
      mediaId: 4,
      by: 1,
      modifiedBy: 1,
      createdAt: '2024-03-06T18:00:00.000Z',
      updatedAt: '2024-03-06T19:00:00.000Z',
    },
    {
      id: 15,
      status: 2,
      kind: 'movie',
      tmdbId: TMDB.dune,
      mediaId: 5,
      by: 2,
      modifiedBy: 1,
      createdAt: '2024-04-01T10:00:00.000Z',
      updatedAt: '2024-04-02T11:00:00.000Z',
    },
    {
      id: 16,
      status: 3,
      kind: 'tv',
      tmdbId: TMDB.expanse,
      mediaId: 6,
      by: 1,
      modifiedBy: 1,
      seasons: [
        [1, 3],
        [2, 3],
      ],
      createdAt: '2024-04-03T10:00:00.000Z',
      updatedAt: '2024-04-04T12:00:00.000Z',
    },
    {
      id: 17,
      status: 2,
      kind: 'movie',
      tmdbId: TMDB.unrated,
      mediaId: 7,
      by: 4,
      modifiedBy: 1,
      createdAt: '2024-04-05T10:00:00.000Z',
      updatedAt: '2024-04-05T11:00:00.000Z',
    },
    {
      id: 18,
      status: 2,
      kind: 'movie',
      tmdbId: TMDB.fight,
      mediaId: 8,
      by: 2,
      modifiedBy: 1,
      createdAt: '2024-04-06T10:00:00.000Z',
      updatedAt: '2024-04-06T11:00:00.000Z',
    },
    {
      id: 19,
      status: 4,
      kind: 'movie',
      tmdbId: TMDB.heat,
      mediaId: 9,
      by: 2,
      modifiedBy: 1,
      createdAt: '2024-04-07T10:00:00.000Z',
      updatedAt: '2024-04-07T11:00:00.000Z',
    },
    {
      id: 20,
      status: 2,
      kind: 'movie',
      tmdbId: TMDB.sintel,
      mediaId: 10,
      by: 3,
      modifiedBy: 1,
      createdAt: '2024-04-08T10:00:00.000Z',
      updatedAt: '2024-04-08T11:00:00.000Z',
    },
    {
      id: 21,
      status: 2,
      kind: 'movie',
      tmdbId: TMDB.heat,
      mediaId: 9,
      by: 5,
      modifiedBy: 1,
      createdAt: '2024-04-09T10:00:00.000Z',
      updatedAt: '2024-04-09T11:00:00.000Z',
    },
    {
      id: 22,
      status: 2,
      kind: 'movie',
      tmdbId: TMDB.blade,
      mediaId: 4,
      by: 2,
      modifiedBy: 1,
      is4k: true,
      createdAt: '2024-04-10T10:00:00.000Z',
      updatedAt: '2024-04-10T11:00:00.000Z',
      mediaStatus: 5,
      mediaStatus4k: 5,
    },
  ]
}

export function requestJson(r: RequestInput, users: Row[]) {
  const user = (userId: number | null | undefined) =>
    userId == null ? null : { ...users.find((u) => u.id === userId)!, settings: { locale: 'pt' } }
  const route: Row = {
    serverId: null,
    profileId: null,
    rootFolder: null,
    languageProfileId: null,
    tags: null,
    ...r.route,
  }
  for (const key of r.omitRoute ?? []) delete route[key]
  return {
    id: r.id,
    status: r.status,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    type: r.kind,
    is4k: r.is4k ?? false,
    ...route,
    profileName: 'HD-1080p',
    isAutoRequest: false,
    ignoreQuota: false,
    seasonCount: r.seasons?.length ?? 0,
    canRemove: true,
    media: media(r.mediaId, r.kind, r.tmdbId, r.mediaStatus ?? 1, r.mediaStatus4k ?? 1),
    seasons: (r.seasons ?? []).map(([seasonNumber, status], index) => ({
      id: r.id * 100 + index,
      seasonNumber,
      status,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })),
    requestedBy: user(r.by),
    modifiedBy: user(r.modifiedBy),
  }
}

export function seerrTitles(): Map<string, Row> {
  const movie = (
    tmdbId: number,
    title: string,
    releaseDate: string,
    certification: string | null,
    extra: Row = {},
  ) => ({
    id: tmdbId,
    adult: false,
    title,
    originalTitle: title,
    originalLanguage: 'en',
    overview: `${title} overview from Seerr.`,
    tagline: `${title} tagline`,
    status: 'Released',
    releaseDate,
    runtime: 166,
    posterPath: `/poster${tmdbId}.jpg`,
    backdropPath: `/backdrop${tmdbId}.jpg`,
    genres: [{ id: 878, name: 'Science Fiction' }],
    releases: {
      results: certification
        ? [
            {
              iso_3166_1: 'PT',
              release_dates: [
                { certification, iso_639_1: '', note: '', release_date: releaseDate, type: 3 },
              ],
            },
          ]
        : [],
    },
    credits: { cast: [{ id: 1, name: 'Cast Member', character: 'Lead' }], crew: [] },
    externalIds: { imdbId: `tt${String(tmdbId).padStart(7, '0')}`, facebookId: 'x' },
    mediaInfo: {
      id: 5,
      status: 1,
      requests: [{ id: 999, requestedBy: { email: 'leak@example.invalid' } }],
    },
    watchProviders: [],
    keywords: [],
    ...extra,
  })
  return new Map<string, Row>([
    [`movie:${TMDB.dune}`, movie(TMDB.dune, 'Dune: Part Two', '2024-02-27', 'M/12')],
    [`movie:${TMDB.unrated}`, movie(TMDB.unrated, 'Unrated Discovery', '2024-05-01', null)],
    [
      `tv:${TMDB.expanse}`,
      {
        id: TMDB.expanse,
        name: 'The Expanse',
        originalName: 'The Expanse',
        originalLanguage: 'en',
        overview: 'Expanse overview from Seerr.',
        firstAirDate: '2015-12-14',
        posterPath: '/expanse.jpg',
        backdropPath: '/expanse-b.jpg',
        genres: [{ id: 10765, name: 'Sci-Fi & Fantasy' }],
        contentRatings: { results: [{ iso_3166_1: 'PT', rating: '16' }] },
        seasons: [
          { id: 1, seasonNumber: 1, episodeCount: 10, name: 'Season 1', airDate: '2015-12-14' },
          { id: 2, seasonNumber: 2, episodeCount: 13, name: 'Season 2', airDate: '2017-02-01' },
        ],
        externalIds: { imdbId: 'tt3230854', tvdbId: 280619 },
        credits: { cast: [], crew: [] },
      },
    ],
  ])
}

export type SourceOverride = {
  status: number
  body?: string
  type?: string
  headers?: Record<string, string>
}

export type Logged = { method: string; path: string; key: string }

async function serve(
  t: Pick<TestContext, 'after'>,
  handler: (
    req: import('node:http').IncomingMessage,
    url: URL,
    body: string,
  ) => Promise<{
    status: number
    body?: string | Buffer
    type?: string
    headers?: Record<string, string>
  }>,
) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    const result = await handler(
      req,
      new URL(req.url!, 'http://fixture'),
      Buffer.concat(chunks).toString(),
    )
    if (result.status === 0) {
      req.socket.destroy()
      return
    }
    res.statusCode = result.status
    if (result.type) res.setHeader('Content-Type', result.type)
    for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value)
    res.end(result.body ?? '')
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

export async function seerrFixture(
  t: Pick<TestContext, 'after'>,
  options: { jellyfinLinks?: boolean } = {},
) {
  const scratch = join(tmpdir(), 'lantern-seerr-migration')
  await mkdir(scratch, { recursive: true })
  const root = await mkdtemp(join(scratch, 'run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const films = join(root, 'films')
  const write = async (path: string, content: string) => {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, content)
  }
  await write(join(films, 'Arrival (2016)', 'Arrival.2016.mkv'), 'arrival-bytes')
  await write(join(films, 'Blade Runner 2049 (2017)', 'Blade.Runner.2049.2017.mkv'), 'blade-bytes')

  const seerr = {
    instance: INSTANCE,
    users: seerrUsers(),
    requests: seerrRequests(),
    titles: seerrTitles(),
    log: [] as Logged[],
    failNext: null as RegExp | null,
    override: null as
      null | ((path: string, url: URL) => Promise<SourceOverride | null> | SourceOverride | null),
    hiddenRequests: new Set<number>(),
    redirect: false,
  }
  const page = (all: Row[], url: URL) => {
    const take = Number(url.searchParams.get('take') ?? 10)
    const skip = Number(url.searchParams.get('skip') ?? 0)
    return JSON.stringify({
      pageInfo: {
        pages: Math.ceil(all.length / take),
        pageSize: take,
        results: all.length,
        page: Math.ceil(skip / take) + 1,
      },
      results: all.slice(skip, skip + take),
      serviceErrors: { radarr: [], sonarr: [] },
    })
  }
  const seerrPort = await serve(t, async (req, url) => {
    seerr.log.push({
      method: req.method!,
      path: `${url.pathname}${url.search}`,
      key: String(req.headers['x-api-key'] ?? ''),
    })
    const override = await seerr.override?.(url.pathname, url)
    if (override) return override
    if (seerr.failNext?.test(url.pathname)) {
      seerr.failNext = null
      return { status: 503, body: `upstream failure ${SEERR_KEY}` }
    }
    if (seerr.redirect) return { status: 302, body: '' }
    if (req.method !== 'GET') return { status: 405 }
    const json = (value: string) => ({ status: 200, type: 'application/json', body: value })
    if (url.pathname === '/api/v1/settings/public')
      return json(
        JSON.stringify({
          applicationTitle: 'Household Seerr',
          plexClientIdentifier: seerr.instance,
          mediaServerType: 2,
          localLogin: true,
          vapidPublic: 'x',
        }),
      )
    if (req.headers['x-api-key'] !== SEERR_KEY)
      return { status: 403, body: '{"message":"bad key"}' }
    if (url.pathname === '/api/v1/user') return json(page(seerr.users, url))
    const visible = seerr.requests
      .filter((r) => !seerr.hiddenRequests.has(r.id))
      .sort((a, b) => a.id - b.id)
    if (url.pathname === '/api/v1/request') {
      return json(
        page(
          visible.map((r) => requestJson(r, seerr.users)),
          url,
        ),
      )
    }
    const single = /^\/api\/v1\/request\/(\d+)$/.exec(url.pathname)
    if (single) {
      const r = visible.find((x) => x.id === Number(single[1]))
      return r
        ? json(JSON.stringify(requestJson(r, seerr.users)))
        : { status: 404, body: '{"message":"Request not found."}' }
    }
    const detail = /^\/api\/v1\/(movie|tv)\/(\d+)$/.exec(url.pathname)
    if (detail) {
      const title = seerr.titles.get(`${detail[1]}:${detail[2]}`)
      return title
        ? json(JSON.stringify(title))
        : { status: 500, body: '{"message":"Unable to retrieve movie."}' }
    }
    return { status: 404, body: '{}' }
  })

  const effects = {
    acquisition: [] as string[],
    downloads: 0,
    notifications: [] as string[],
    searchResult: null as Row | null,
    torrent: null as Row | null,
  }
  const effectsPort = await serve(t, async (req, url, body) => {
    effects.acquisition.push(`${req.method} ${url.pathname}`)
    if (url.pathname === '/hook') {
      effects.notifications.push(body)
      return { status: 204 }
    }
    if (
      url.pathname.startsWith('/prowlarr/') &&
      req.headers['x-api-key'] !== 'fixture-prowlarr-key'
    )
      return { status: 401 }
    const json = (value: unknown) => ({
      status: 200,
      type: 'application/json',
      body: JSON.stringify(value),
    })
    if (url.pathname === '/prowlarr/api/v1/indexer')
      return json([
        {
          id: 7,
          name: 'RegionalDub',
          definitionName: 'RegionalDub',
          enable: true,
          protocol: 'torrent',
        },
      ])
    if (url.pathname === '/prowlarr/api/v1/search')
      return json([
        {
          guid: 'private-guid',
          title: 'Sintel 2010 English 720p',
          indexerId: 7,
          tmdbId: 0,
          size: 1000000,
          seeders: 5,
          protocol: 'torrent',
          infoHash: hash,
          downloadUrl: `http://127.0.0.1:${effectsPort}/prowlarr/7/download?apikey=fixture-prowlarr-key&link=private`,
        },
      ])
    if (/^\/prowlarr\/\d+\/download$/.test(url.pathname))
      return { status: 200, type: 'application/x-bittorrent', body: torrent }
    if (url.pathname === '/qb/api/v2/auth/login')
      return {
        status: 200,
        body: 'Ok.',
        headers: { 'Set-Cookie': 'SID=fixture-session; HttpOnly; Path=/' },
      }
    if (url.pathname === '/qb/api/v2/torrents/info')
      return json(effects.torrent ? [effects.torrent] : [])
    if (url.pathname === '/qb/api/v2/torrents/files') return json([])
    if (url.pathname === '/qb/api/v2/torrents/add') {
      effects.downloads++
      effects.torrent = {
        hash,
        progress: 0.1,
        amount_left: 900000,
        state: 'downloading',
        save_path: '/downloads',
      }
      return { status: 200, body: 'Ok.' }
    }
    return { status: 404, body: '{}' }
  })

  await mkdir(join(root, 'downloads'), { recursive: true })
  const dbPath = join(root, 'lantern.sqlite')
  const storeOptions = {
    libraries: JSON.stringify([{ id: 'films', name: 'Films', path: films, kind: 'movies' }]),
    prowlarrUrl: `http://127.0.0.1:${effectsPort}/prowlarr/`,
    prowlarrKey: 'fixture-prowlarr-key',
    ptPtIndexerId: 7,
    qbittorrentUrl: `http://127.0.0.1:${effectsPort}/qb/`,
    qbittorrentUsername: 'fixture-user',
    qbittorrentPassword: 'fixture-password',
    downloadRoot: join(root, 'downloads'),
    downloadClientPath: '/downloads',
    notificationWebhook: {
      enabled: true,
      url: `http://127.0.0.1:${effectsPort}/hook`,
      secret: 'fixture-notification-secret-0123456789abcdef',
      allowLoopbackHttp: true,
      intervalMs: 60000,
    },
    seerrMigration: {
      url: `http://127.0.0.1:${seerrPort}/`,
      apiKey: SEERR_KEY,
      instance: INSTANCE,
      ...(options.jellyfinLinks === false ? {} : { jellyfinServer: JELLYFIN_SERVER }),
    },
  }
  const open = () => new Store(dbPath, storeOptions as never)
  let store = open()
  const stores: Store[] = [store]
  t.after(() => {
    for (const s of stores) if (!s.closed) s.close()
  })
  const ownerAccount = await createAccount(store, 'owner', 'fixture owner password', 'Pedro')
  const familyAccount = await createAccount(store, 'family', 'fixture family password', 'Sofia')
  await scanLibrary(store)
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', ownerAccount)!.id as string
  const sofia = store.one('SELECT id FROM profiles WHERE account_id=?', familyAccount)!.id as string
  const kid = id()
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES (?,?,'Kid','blue',6,0)",
    kid,
    familyAccount,
  )
  const member = id()
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES (?,?,'Member','sage',NULL,0)",
    member,
    ownerAccount,
  )
  const titleByFile = (fragment: string) =>
    store.one(
      'SELECT t.* FROM titles t JOIN files f ON f.title_id=t.id WHERE f.path LIKE ?',
      `%${fragment}%`,
    )!.id as string
  const titles = {
    arrival: titleByFile('Arrival'),
    blade: titleByFile('Blade.Runner'),
    severance: id(),
    fightA: id(),
    fightB: id(),
    heat: id(),
    sintel: id(),
  }
  store.run("UPDATE files SET resolution='720p'")
  store.run(
    'UPDATE titles SET external_ids=?,age_rating=12 WHERE id=?',
    JSON.stringify({ tmdb: TMDB.arrival }),
    titles.arrival,
  )
  store.run(
    'UPDATE titles SET external_ids=?,age_rating=16 WHERE id=?',
    JSON.stringify({ tmdb: TMDB.blade }),
    titles.blade,
  )
  const insertTitle = (
    titleId: string,
    name: string,
    kind: string,
    yearValue: number,
    tmdb: number,
    age: number | null,
  ) =>
    store.run(
      'INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,?,?,?,?,?)',
      titleId,
      name,
      kind,
      yearValue,
      age,
      JSON.stringify({ tmdb }),
    )
  insertTitle(titles.severance, 'Severance', 'series', 2022, TMDB.severance, 16)
  for (const [n, count] of [
    [1, 9],
    [2, 10],
  ])
    store.run(
      'INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES (?,?,?,?,1)',
      titles.severance,
      n,
      `Season ${n}`,
      count,
    )
  insertTitle(titles.fightA, 'Fight Club', 'movie', 1999, TMDB.fight, 18)
  insertTitle(titles.fightB, 'Fight Club (copy)', 'movie', 1999, TMDB.fight, 18)
  insertTitle(titles.heat, 'Heat', 'movie', 1995, TMDB.heat, 16)
  insertTitle(titles.sintel, 'Sintel', 'movie', 2010, TMDB.sintel, 12)

  ensureExternalIdentitiesSchema(store)
  if (options.jellyfinLinks !== false)
    bindExternalIdentity(store, {
      source: 'jellyfin',
      serverId: JELLYFIN_SERVER,
      kind: 'user',
      externalId: JELLYFIN_USERS.pedro,
      nativeId: owner,
    })

  const session = async (accountIdValue: string, profileId: string) => {
    const raw = id() + id(),
      device = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
    attachAccount(store, device, accountIdValue)
    await selectProfile(store, device, profileId)
    return raw
  }
  const ownerRaw = await session(ownerAccount, owner)
  const sofiaRaw = await session(familyAccount, sofia)

  const request = (raw: string, profileId: string, path: string, method = 'GET', body?: unknown) =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'X-Lantern-Profile': profileId,
        'Content-Type': 'application/json',
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  const callAs = async (
    raw: string,
    profileId: string,
    path: string,
    method = 'GET',
    body?: unknown,
  ) => {
    const response = await handleRequest(store, request(raw, profileId, path, method, body))
    const type = response.headers.get('content-type') ?? ''
    const text = type.includes('json') ? await response.text() : await response.text()
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = text
    }
    return { status: response.status, body: parsed as any, text }
  }
  const base = 'manage/seerr-migration'
  const call = (path: string, method = 'GET', body?: unknown) =>
    callAs(ownerRaw, owner, path, method, body)
  const drive = async (
    migrationId: string,
    until: (state: string) => boolean = (s) => s !== 'reading' && s !== 'applying',
  ) => {
    let view = (await call(`${base}/migrations/${migrationId}`)).body
    for (let guard = 0; guard < 500 && !until(view.state); guard++) {
      const result = await call(`${base}/migrations/${migrationId}/steps`, 'POST', {
        step: view.step + 1,
      })
      if (result.status !== 200)
        throw new Error(`step failed ${result.status} ${JSON.stringify(result.body)}`)
      view = result.body.migration
    }
    return view
  }
  const reopen = () => {
    store.close()
    store = open()
    stores.push(store)
    return store
  }
  return {
    root,
    films,
    dbPath,
    get store() {
      return store
    },
    reopen,
    open,
    storeOptions,
    seerr,
    effects,
    owner,
    sofia,
    kid,
    member,
    ownerAccount,
    familyAccount,
    ownerRaw,
    sofiaRaw,
    titles,
    call,
    callAs,
    drive,
    base,
  }
}

export function protectedState(store: Store) {
  return {
    files: store.all('SELECT * FROM files ORDER BY id'),
    episodes: store.all('SELECT * FROM episodes ORDER BY id'),
    subtitles: store.all('SELECT * FROM subtitles ORDER BY id'),
    viewing: store.all('SELECT * FROM viewing_sessions ORDER BY id'),
    progress: store.all('SELECT * FROM progress ORDER BY profile_id,title_id'),
    accounts: store.all(
      'SELECT id,username,password,is_admin,disabled,age_limit,can_request FROM accounts ORDER BY id',
    ),
    profiles: store.all('SELECT * FROM profiles ORDER BY id'),
    existingTitles: store.all('SELECT * FROM titles ORDER BY id'),
    jellyfinIdentities: store.all(
      "SELECT * FROM external_identities WHERE source='jellyfin' ORDER BY external_id",
    ),
    downloads: store.all('SELECT * FROM download_jobs ORDER BY id'),
    policies: store.all('SELECT * FROM acquisition_policies ORDER BY title_id'),
  }
}
