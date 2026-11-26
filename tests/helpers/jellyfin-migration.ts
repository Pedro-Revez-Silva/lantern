import type { TestContext } from 'node:test'
import { createServer, type IncomingMessage } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, id, digest, type Row } from '../../src/server/store.ts'
import {
  attachAccount,
  createAccount,
  saveProgress,
  selectProfile,
} from '../../src/server/domain.ts'
import { scanLibrary } from '../../src/server/library.ts'
import { handleRequest } from '../../src/server/http.ts'
import { png } from './metadata-sources.ts'

export const KEY = 'fixtureMigrationApiKey0123456789abcdef'
export const SERVER_ID = '5e1f2d3c4b5a69788796a5b4c3d2e1f0'
export const MOVIES = '/media/Movies'
export const SHOWS = '/media/Shows'
const hex = (n: number) => n.toString(16).padStart(32, '0')

export const JF = {
  blade: hex(0xb1),
  arrival: hex(0xa2),
  edited: hex(0xe3),
  kids: hex(0xc4),
  adult: hex(0xd5),
  heat: hex(0xf6),
  show: hex(0x17),
  ep1: hex(0x171),
  ep2: hex(0x172),
  ep3: hex(0x173),
  season1: hex(0x1701),
  split: hex(0x18),
  splitA: hex(0x181),
  splitB: hex(0x182),
  fragmented: hex(0x19),
  loose: hex(0x1a),
}
export const PEOPLE = {
  gosling: hex(0x901),
  shared: hex(0x902),
  villeneuve: hex(0x903),
}
export const FRAGMENTED_EPISODES = [
  { id: hex(0x191), season: 1, number: 1, folder: 'Season 1', file: 'Fragmented.S01E01.mkv' },
  { id: hex(0x192), season: 1, number: 2, folder: 'Season 1', file: 'Fragmented.S01E02.mkv' },
  { id: hex(0x193), season: 2, number: 1, folder: 'Season 2', file: 'Fragmented.2019.S02E01.mkv' },
  { id: hex(0x194), season: 2, number: 2, folder: 'Season 2', file: 'Fragmented.2019.S02E02.mkv' },
  { id: hex(0x195), season: 3, number: 1, folder: 'Season 3', file: 'Fragmented - S03E01.mkv' },
]
export const LOOSE_EPISODES = [
  { id: hex(0x1a1), season: 1, number: 1, end: null, file: 'Loose.S01E01.mkv' },
  { id: hex(0x1a2), season: 1, number: 2, end: null, file: 'Loose - Pilot Part Two.mkv' },
  { id: hex(0x1a3), season: 1, number: 3, end: null, file: 'S01E03 - Loose.mkv' },
  { id: hex(0x1a4), season: 1, number: 4, end: null, file: 'Loose 004.mkv' },
  { id: hex(0x1a5), season: 1, number: 5, end: 6, file: 'Loose - Double Feature.mkv' },
  { id: hex(0x1a7), season: 1, number: null, end: null, file: 'Loose - Unnumbered Extra.mkv' },
] as const
export const SOURCE_LIBRARIES = {
  movies: hex(0x9001),
  shows: hex(0x9002),
  music: hex(0x9003),
}
export const USERS = {
  pedro: hex(0x501),
  sofia: hex(0x502),
  kid: hex(0x503),
  guest: hex(0x504),
  old: hex(0x505),
}
const ticks = (seconds: number) => seconds * 10_000_000
const subtitle = (index: number, codec: string, language: string, path: string | null) => ({
  Type: 'Subtitle',
  Index: index,
  Codec: codec,
  Language: language,
  IsExternal: path !== null,
  ...(path ? { Path: path } : {}),
})

function fragmentedCatalogue(): Row[] {
  return [
    {
      Id: JF.fragmented,
      Type: 'Series',
      Name: 'Fragmented',
      ProductionYear: 2019,
      Overview: 'One Jellyfin series whose files use three naming styles.',
      Path: `${SHOWS}/Fragmented`,
      ServerId: SERVER_ID,
    },
    ...FRAGMENTED_EPISODES.map((e) => ({
      Id: e.id,
      Type: 'Episode',
      Name: `Fragment ${e.season}.${e.number}`,
      SeriesId: JF.fragmented,
      SeriesName: 'Fragmented',
      ParentIndexNumber: e.season,
      IndexNumber: e.number,
      Path: `${SHOWS}/Fragmented/${e.folder}/${e.file}`,
      ServerId: SERVER_ID,
      MediaSources: [{ Id: e.id, MediaStreams: [] }],
    })),
  ]
}

function looseCatalogue(): Row[] {
  return [
    {
      Id: JF.loose,
      Type: 'Series',
      Name: 'Loose',
      Path: `${SHOWS}/Loose`,
      ServerId: SERVER_ID,
    },
    ...LOOSE_EPISODES.map((e) => ({
      Id: e.id,
      Type: 'Episode',
      Name: `Loose part ${e.number ?? 'extra'}`,
      SeriesId: JF.loose,
      SeriesName: 'Loose',
      ParentIndexNumber: e.season,
      ...(e.number === null ? {} : { IndexNumber: e.number }),
      ...(e.end === null ? {} : { IndexNumberEnd: e.end }),
      Path: `${SHOWS}/Loose/Season 1/${e.file}`,
      ServerId: SERVER_ID,
      MediaSources: [{ Id: e.id, MediaStreams: [] }],
    })),
  ]
}

function catalogue(): Row[] {
  const movie = (
    idValue: string,
    name: string,
    year: number,
    folder: string,
    file: string,
    extra: Row = {},
  ) => ({
    Id: idValue,
    Type: 'Movie',
    Name: name,
    ProductionYear: year,
    Path: `${MOVIES}/${folder}/${file}`,
    ServerId: SERVER_ID,
    MediaSources: [{ Id: idValue, MediaStreams: [] }],
    ...extra,
  })
  return [
    movie(
      JF.blade,
      'Blade Runner 2049',
      2017,
      'Blade Runner 2049 (2017)',
      'Blade.Runner.2049.2017.mkv',
      {
        Overview: 'A young blade runner discovers a secret.',
        Genres: ['Science Fiction', 'Drama'],
        Taglines: ['The key to the future is finally unearthed.'],
        OfficialRating: 'M/16',
        CommunityRating: 7.9,
        Studios: [{ Name: 'Alcon Entertainment' }],
        People: [
          {
            Name: 'Ryan Gosling',
            Role: 'K',
            Type: 'Actor',
            Id: PEOPLE.gosling,
            PrimaryImageTag: 'f1',
          },
          {
            Name: 'Shared Actor',
            Role: 'Pilot',
            Type: 'Actor',
            Id: PEOPLE.shared,
            PrimaryImageTag: 'f2',
          },
          {
            Name: 'Denis Villeneuve',
            Type: 'Director',
            Id: PEOPLE.villeneuve,
            PrimaryImageTag: 'f3',
          },
        ],
        ProviderIds: { Tmdb: '335984', Imdb: 'tt1856101' },
        RunTimeTicks: ticks(9840),
        ImageTags: { Primary: 'p1' },
        BackdropImageTags: ['b1'],
        MediaSources: [
          {
            Id: JF.blade,
            MediaStreams: [
              { Type: 'Video', Index: 0 },
              subtitle(
                2,
                'subrip',
                'por',
                `${MOVIES}/Blade Runner 2049 (2017)/Blade.Runner.2049.2017.pt-PT.srt`,
              ),
              subtitle(
                3,
                'subrip',
                'por',
                `${MOVIES}/Blade Runner 2049 (2017)/Blade.Runner.2049.2017.pt-BR.srt`,
              ),
              subtitle(4, 'subrip', 'eng', '/config/data/subtitles/b1/eng.srt'),
              subtitle(5, 'PGSSUB', 'por', '/config/data/subtitles/b1/por.sup'),
              subtitle(6, 'ass', 'jpn', null),
            ],
          },
        ],
      },
    ),
    movie(JF.arrival, 'Arrival', 2016, 'Arrival (2016)', 'Arrival.2016.mkv', {
      Overview: 'A linguist works to communicate with visitors.',
      Genres: ['Drama'],
      People: [
        {
          Name: 'Shared Actor',
          Role: 'Linguist',
          Type: 'Actor',
          Id: PEOPLE.shared,
          PrimaryImageTag: 'f2',
        },
      ],
      ProviderIds: { Tmdb: '329865' },
      RunTimeTicks: ticks(6960),
      ImageTags: { Primary: 'p2' },
    }),
    movie(JF.edited, 'Edited Film', 2001, 'Edited Film (2001)', 'Edited.Film.2001.mkv', {
      Overview: 'Jellyfin overview that must not replace a native edit.',
      Genres: ['Comedy'],
      RunTimeTicks: ticks(5400),
    }),
    movie(JF.kids, 'Kids Film', 2010, 'Kids Film (2010)', 'Kids.Film.2010.mkv', {
      Overview: 'A gentle film.',
      RunTimeTicks: ticks(4800),
    }),
    movie(JF.adult, 'Adult Film', 2012, 'Adult Film (2012)', 'Adult.Film.2012.mkv', {
      Overview: 'Not for children.',
      RunTimeTicks: ticks(6000),
    }),
    {
      Id: JF.heat,
      Type: 'Movie',
      Name: 'Heat',
      ProductionYear: 1995,
      Path: '/old-root/Movies/Heat (1995)/Heat.1995.mkv',
      ServerId: SERVER_ID,
    },
    {
      Id: JF.show,
      Type: 'Series',
      Name: 'Show One',
      ProductionYear: 2019,
      Overview: 'A synthetic series.',
      Genres: ['Animation'],
      Status: 'Continuing',
      Path: `${SHOWS}/Show One`,
      ServerId: SERVER_ID,
      ImageTags: { Primary: 'p7' },
      People: [{ Name: 'Voice Actor', Role: 'Narrator', Type: 'Actor' }],
    },
    ...[
      [JF.ep1, 'Pilot', 1, null, 'Show.One.S01E01.mkv', 's1'],
      [JF.ep2, 'Second', 2, null, 'Show.One.S01E02.mkv', 's2'],
      [JF.ep3, 'Double', 3, 4, 'Show.One.S01E03.mkv', null],
    ].map(([idValue, name, number, end, file, still]) => ({
      Id: idValue,
      Type: 'Episode',
      Name: name,
      SeriesId: JF.show,
      SeriesName: 'Show One',
      SeasonId: JF.season1,
      ParentIndexNumber: 1,
      IndexNumber: number,
      ...(end ? { IndexNumberEnd: end } : {}),
      Overview: `${name} overview.`,
      RunTimeTicks: ticks(1500),
      Path: `${SHOWS}/Show One/Season 1/${file}`,
      ServerId: SERVER_ID,
      ...(still ? { ImageTags: { Primary: still } } : {}),
      MediaSources: [{ Id: idValue, MediaStreams: [] }],
    })),
    {
      Id: JF.split,
      Type: 'Series',
      Name: 'Split Show',
      Path: `${SHOWS}/Split`,
      ServerId: SERVER_ID,
    },
    ...[
      [JF.splitA, 'Split A', `${SHOWS}/Split A/Season 1/Split.A.S01E01.mkv`],
      [JF.splitB, 'Split B', `${SHOWS}/Split B/Season 1/Split.B.S01E01.mkv`],
    ].map(([idValue, name, path]) => ({
      Id: idValue,
      Type: 'Episode',
      Name: name,
      SeriesId: JF.split,
      ParentIndexNumber: 1,
      IndexNumber: 1,
      Path: path,
      ServerId: SERVER_ID,
    })),
  ]
}

function sourceLibraries(): Row[] {
  return [
    {
      ItemId: SOURCE_LIBRARIES.movies,
      Name: 'Movies',
      Locations: [MOVIES],
      CollectionType: 'movies',
    },
    {
      ItemId: SOURCE_LIBRARIES.shows,
      Name: 'Shows',
      Locations: [SHOWS],
      CollectionType: 'tvshows',
    },
    {
      ItemId: SOURCE_LIBRARIES.music,
      Name: 'Music',
      Locations: ['/media/Music'],
      CollectionType: 'music',
    },
  ]
}

export const JELLYFIN_POLICY_FLAGS = {
  EnableMediaPlayback: true,
  EnableLiveTvAccess: true,
  EnableLiveTvManagement: true,
  EnableRemoteAccess: true,
  EnableContentDownloading: true,
  IsHidden: true,
}

function users(): Row[] {
  const user = (idValue: string, name: string, policy: Row = {}, extra: Row = {}) => ({
    Id: idValue,
    Name: name,
    HasPassword: true,
    Policy: {
      IsAdministrator: false,
      IsDisabled: false,
      EnableAllFolders: true,
      ...JELLYFIN_POLICY_FLAGS,
      ...policy,
    },
    Configuration: { AudioLanguagePreference: 'por', SubtitleLanguagePreference: 'por' },
    LastActivityDate: '2026-11-10T10:00:00Z',
    ...extra,
  })
  return [
    user(USERS.pedro, 'pedro', { IsAdministrator: true }),
    user(USERS.sofia, 'sofia', {
      EnableAllFolders: false,
      EnabledFolders: [SOURCE_LIBRARIES.movies],
    }),
    user(USERS.kid, 'kid', { MaxParentalRating: 10 }),
    user(USERS.guest, 'guest', {}, { HasPassword: false }),
    user(USERS.old, 'old', { IsDisabled: true }),
  ]
}

export type UserData = {
  Played?: boolean
  PlaybackPositionTicks?: number
  PlayCount?: number
  IsFavorite?: boolean
  LastPlayedDate?: string
}
function userData(): Map<string, Map<string, UserData>> {
  return new Map([
    [
      USERS.pedro,
      new Map<string, UserData>([
        [JF.blade, { Played: true, PlayCount: 2, LastPlayedDate: '2026-11-01T20:00:00Z' }],
        [
          JF.arrival,
          {
            PlaybackPositionTicks: ticks(600),
            IsFavorite: true,
            LastPlayedDate: '2026-11-02T20:00:00Z',
          },
        ],
        [JF.ep1, { Played: true, LastPlayedDate: '2026-11-03T20:00:00Z' }],
        [JF.ep3, { Played: true, LastPlayedDate: '2026-11-03T21:00:00Z' }],
      ]),
    ],
    [
      USERS.sofia,
      new Map<string, UserData>([
        [JF.blade, { PlaybackPositionTicks: ticks(3000), LastPlayedDate: '2026-11-04T20:00:00Z' }],
        [JF.show, { IsFavorite: true }],
        [JF.ep2, { PlaybackPositionTicks: ticks(300), LastPlayedDate: '2026-11-05T20:00:00Z' }],
      ]),
    ],
    [
      USERS.kid,
      new Map<string, UserData>([
        [JF.kids, { Played: true, LastPlayedDate: '2026-11-06T20:00:00Z' }],
        [JF.adult, { Played: true, LastPlayedDate: '2026-11-06T21:00:00Z' }],
      ]),
    ],
  ])
}

export type Logged = { method: string; path: string; authorization: string }

async function serve(
  handler: (
    request: IncomingMessage,
    url: URL,
    body: string,
  ) => Promise<{ status: number; type?: string; body?: Uint8Array | string }>,
  t: Pick<TestContext, 'after'>,
) {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const url = new URL(request.url!, 'http://fixture')
    const reply = await handler(request, url, Buffer.concat(chunks).toString('utf8'))
    response.statusCode = reply.status
    if (reply.type) response.setHeader('Content-Type', reply.type)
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

const SRT = '1\n00:00:01,000 --> 00:00:03,000\nHello from Jellyfin storage\n'

export async function migrationFixture(
  t: Pick<TestContext, 'after'>,
  options: {
    media?: (path: string) => Promise<void>
    tmdb?: boolean
    extras?: boolean
    fragmented?: boolean
    loose?: boolean
    storeOptions?: Record<string, unknown>
  } = {},
) {
  const scratch = join(tmpdir(), 'lantern-jellyfin-migration')
  await mkdir(scratch, { recursive: true })
  const root = await mkdtemp(join(scratch, 'run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const films = join(root, 'films'),
    series = join(root, 'series')
  const write = async (path: string, content: string) => {
    await mkdir(join(path, '..'), { recursive: true })
    if (options.media && path.endsWith('.mkv')) await options.media(path)
    else await writeFile(path, content)
  }
  await write(join(films, 'Blade Runner 2049 (2017)', 'Blade.Runner.2049.2017.mkv'), 'blade-bytes')
  await write(
    join(films, 'Blade Runner 2049 (2017)', 'Blade.Runner.2049.2017.pt-PT.srt'),
    '1\n00:00:01,000 --> 00:00:02,000\nOlá\n',
  )
  await write(
    join(films, 'Blade Runner 2049 (2017)', 'Blade.Runner.2049.2017.pt-BR.srt'),
    '1\n00:00:01,000 --> 00:00:02,000\nOi, tudo bem\n',
  )
  await write(join(films, 'Arrival (2016)', 'Arrival.2016.mkv'), 'arrival-bytes')
  await write(join(films, 'Edited Film (2001)', 'Edited.Film.2001.mkv'), 'edited-bytes')
  await write(join(films, 'Kids Film (2010)', 'Kids.Film.2010.mkv'), 'kids-bytes')
  await write(join(films, 'Adult Film (2012)', 'Adult.Film.2012.mkv'), 'adult-bytes')
  await write(join(films, 'Heat (1995)', 'Heat.1995.mkv'), 'heat-bytes')
  const extras = join(root, 'extras')
  if (options.extras)
    await write(join(extras, 'Arrival (2016)', 'Arrival.2016.1080p.mkv'), 'arrival-hd')
  for (const e of ['S01E01', 'S01E02', 'S01E03'])
    await write(join(series, 'Show One', 'Season 1', `Show.One.${e}.mkv`), `show-${e}`)
  await write(join(series, 'Split A', 'Season 1', 'Split.A.S01E01.mkv'), 'split-a')
  await write(join(series, 'Split B', 'Season 1', 'Split.B.S01E01.mkv'), 'split-b')
  if (options.loose)
    for (const e of LOOSE_EPISODES)
      await write(join(series, 'Loose', 'Season 1', e.file), `loose-${e.id}`)
  if (options.fragmented)
    for (const e of FRAGMENTED_EPISODES)
      await write(join(series, 'Fragmented', e.folder, e.file), `fragment-${e.id}`)

  const jellyfin = {
    serverId: SERVER_ID,
    items: [
      ...catalogue(),
      ...(options.fragmented ? fragmentedCatalogue() : []),
      ...(options.loose ? looseCatalogue() : []),
    ],
    users: users(),
    libraries: sourceLibraries(),
    userData: userData(),
    passwords: new Map([
      ['sofia', { id: USERS.sofia, password: 'sofia jellyfin password' }],
      ['pedro', { id: USERS.pedro, password: 'pedro jellyfin password' }],
    ]),
    claimUserOverride: null as string | null,
    hiddenFromUsers: new Map<string, Set<string>>(),
    images: new Map<string, Uint8Array>([
      ['p1', png(60, 90, [200, 40, 30])],
      ['b1', png(160, 90, [20, 40, 200])],
      ['p2', png(60, 90, [30, 200, 60])],
      ['p7', png(60, 90, [250, 200, 0])],
      ['s1', png(160, 90, [1, 100, 200])],
      ['s2', png(160, 90, [2, 110, 210])],
      ['f1', png(40, 60, [90, 10, 10])],
      ['f2', png(40, 60, [10, 90, 10])],
      ['f3', png(40, 60, [10, 10, 90])],
    ]),
    log: [] as Logged[],
    failNext: null as RegExp | null,
  }
  const port = await serve(async (request, url, body) => {
    const path = url.pathname.replace(/^\/jf/, '')
    jellyfin.log.push({
      method: request.method!,
      path: `${path}${url.search}`,
      authorization: String(request.headers.authorization ?? ''),
    })
    if (jellyfin.failNext?.test(path)) {
      jellyfin.failNext = null
      return { status: 503 }
    }
    if (request.method === 'POST' && path === '/Users/AuthenticateByName') {
      const input = JSON.parse(body || '{}')
      const user = jellyfin.passwords.get(input.Username)
      if (!user || user.password !== input.Pw) return { status: 401 }
      return {
        status: 200,
        type: 'application/json',
        body: JSON.stringify({
          User: {
            Id: jellyfin.claimUserOverride ?? user.id,
            Name: input.Username,
            Policy: { IsDisabled: false },
          },
          AccessToken: 'claimverificationtoken0001',
          ServerId: jellyfin.serverId,
        }),
      }
    }
    if (request.method === 'POST' && path === '/Sessions/Logout') return { status: 204 }
    if (request.method !== 'GET') return { status: 405 }
    if (!String(request.headers.authorization).includes(`Token="${KEY}"`)) return { status: 401 }
    const json = (value: unknown) => ({
      status: 200,
      type: 'application/json',
      body: JSON.stringify(value),
    })
    if (path === '/System/Info')
      return json({ Id: jellyfin.serverId, ServerName: 'Fixture Jellyfin', Version: '10.10.7' })
    if (path === '/Users') return json(jellyfin.users)
    if (path === '/Library/VirtualFolders') return json(jellyfin.libraries)
    const page = (all: Row[]) => {
      const start = Number(url.searchParams.get('StartIndex') ?? 0),
        limit = Number(url.searchParams.get('Limit') ?? 100)
      return json({ Items: all.slice(start, start + limit), TotalRecordCount: all.length })
    }
    const userItems = /^\/Users\/([a-f0-9]{32})\/Items$/.exec(path)
    if (userItems) {
      const data = jellyfin.userData.get(userItems[1]) ?? new Map()
      return page(
        jellyfin.items
          .filter((i) => ['Movie', 'Series', 'Episode'].includes(i.Type))
          .filter((i) => !jellyfin.hiddenFromUsers.get(userItems[1])?.has(i.Id))
          .map((i) => ({
            Id: i.Id,
            Type: i.Type,
            Name: i.Name,
            UserData: data.get(i.Id) ?? { Played: false },
          })),
      )
    }
    if (path === '/Items') {
      const ids = url.searchParams.get('Ids')
      if (ids) {
        const wanted = ids.split(',')
        return json({
          Items: jellyfin.items.filter((i) => wanted.includes(i.Id)),
          TotalRecordCount: wanted.length,
        })
      }
      const type = url.searchParams.get('IncludeItemTypes')
      return page(
        jellyfin.items
          .filter((i) => i.Type === type)
          .sort((a, b) => (a.Name < b.Name ? -1 : a.Name > b.Name ? 1 : 0)),
      )
    }
    const image = /^\/Items\/([a-f0-9]{32})\/Images\/(Primary|Backdrop\/0)$/.exec(path)
    if (image) {
      const found = jellyfin.images.get(url.searchParams.get('tag') ?? '')
      return found ? { status: 200, type: 'image/png', body: found } : { status: 404 }
    }
    const sub =
      /^\/Videos\/([a-f0-9]{32})\/([a-f0-9]{32})\/Subtitles\/(\d+)\/Stream\.(srt|vtt)$/.exec(path)
    if (sub && sub[1] === JF.blade && sub[3] === '4')
      return { status: 200, type: 'application/x-subrip', body: SRT }
    return { status: 404 }
  }, t)

  const tmdb = {
    calls: [] as string[],
    hold: null as null | { path: string; reached: () => void; wait: Promise<void> },
  }
  const holdTmdb = (path: string) => {
    let reached!: () => void, release!: () => void
    const atHold = new Promise<void>((r) => (reached = r))
    const wait = new Promise<void>((r) => (release = r))
    tmdb.hold = { path, reached, wait }
    return { reached: atHold, release }
  }
  const tmdbPort = options.tmdb
    ? await serve(async (_request, url) => {
        tmdb.calls.push(url.pathname)
        if (tmdb.hold?.path === url.pathname) {
          const held = tmdb.hold
          tmdb.hold = null
          held.reached()
          await held.wait
        }
        const recommendation = {
          id: 329865,
          media_type: 'movie',
          title: 'Arrival',
          release_date: '2016-11-10',
          overview: 'TMDB overview of Arrival.',
          poster_path: null,
          backdrop_path: null,
        }
        if (url.pathname === '/3/movie/335984/recommendations')
          return {
            status: 200,
            type: 'application/json',
            body: JSON.stringify({ results: [recommendation] }),
          }
        if (url.pathname === '/3/movie/335984')
          return {
            status: 200,
            type: 'application/json',
            body: JSON.stringify({
              id: 335984,
              title: 'Blade Runner 2049',
              overview: 'TMDB overview.',
              tagline: 'TMDB tagline.',
              genres: [{ name: 'Science Fiction' }],
              release_date: '2017-10-04',
              runtime: 164,
              release_dates: { results: [] },
              credits: { cast: [{ name: 'TMDB Cast', character: 'K' }], crew: [] },
              recommendations: { results: [recommendation] },
            }),
          }
        return { status: 404, type: 'application/json', body: '{}' }
      }, t)
    : 0

  const store = new Store(join(root, 'lantern.sqlite'), {
    ...(options.tmdb
      ? { metadataToken: 'fixture-tmdb-token', metadataBaseUrl: `http://127.0.0.1:${tmdbPort}/3/` }
      : {}),
    libraries: JSON.stringify([
      { id: 'films', name: 'Films', path: films, kind: 'movies' },
      { id: 'series', name: 'Series', path: series, kind: 'series' },
      ...(options.extras ? [{ id: 'extras', name: 'Extras', path: extras, kind: 'movies' }] : []),
    ]),
    metadataSources: {
      jellyfin: {
        url: `http://127.0.0.1:${port}/jf`,
        apiKey: KEY,
        libraries: JSON.stringify([
          { library: 'films', path: MOVIES },
          { library: 'series', path: SHOWS },
        ]),
      },
    },
    ...options.storeOptions,
  })
  t.after(() => store.close())
  const accountId = await createAccount(store, 'owner', 'fixture owner password', 'Owner household')
  const family = await createAccount(store, 'family', 'fixture family password', 'Family household')
  if (options.fragmented)
    store.run(
      'INSERT INTO titles (id,name,kind,year,duration,overview) VALUES (?,?,?,?,?,?)',
      `library-${digest('fragmented -|0|series').slice(0, 24)}`,
      'Fragmented -',
      'series',
      0,
      0,
      'Discovered in your media library. Metadata and age classification can be added by the administrator.',
    )
  await scanLibrary(store)
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', accountId)!.id as string
  const familyOwner = store.one('SELECT id FROM profiles WHERE account_id=?', family)!.id as string
  const member = id()
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES (?,?,'Member','sage',NULL,0)",
    member,
    accountId,
  )
  const titleByFile = (fragment: string) =>
    store.one(
      'SELECT t.* FROM titles t JOIN files f ON f.title_id=t.id WHERE f.path LIKE ?',
      `%${fragment}%`,
    )!
  const titles = {
    blade: titleByFile('Blade.Runner').id as string,
    arrival: titleByFile('Arrival').id as string,
    edited: titleByFile('Edited.Film').id as string,
    kids: titleByFile('Kids.Film').id as string,
    adult: titleByFile('Adult.Film').id as string,
    show: titleByFile('Show.One').id as string,
  }
  store.run('UPDATE titles SET age_rating=6 WHERE id=?', titles.kids)
  store.run('UPDATE titles SET age_rating=18 WHERE id=?', titles.adult)
  store.run("UPDATE titles SET overview='Edited in Lantern by hand.' WHERE id=?", titles.edited)

  const session = async (accountIdValue: string, profileId: string) => {
    const raw = id() + id(),
      device = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
    attachAccount(store, device, accountIdValue)
    await selectProfile(store, device, profileId)
    return raw
  }
  const ownerRaw = await session(accountId, owner)
  saveProgress(
    store,
    { id: owner, accountId, ageLimit: null } as never,
    titles.blade,
    titles.blade,
    120,
    9840,
    false,
    'fixture-native',
  )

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
    const text = type.includes('json') ? await response.text() : ''
    return { status: response.status, body: text ? JSON.parse(text) : null, response }
  }
  const call = (path: string, method = 'GET', body?: unknown) =>
    callAs(ownerRaw, owner, path, method, body)
  const base = 'manage/jellyfin-migration'
  const step = (migrationId: string, number: number) =>
    call(`${base}/migrations/${migrationId}/steps`, 'POST', { step: number })
  const drive = async (
    migrationId: string,
    until: (state: string) => boolean = (s) => s !== 'inventory' && s !== 'applying',
  ) => {
    let view = (await call(`${base}/migrations/${migrationId}`)).body
    for (let guard = 0; guard < 500 && !until(view.state); guard++) {
      const result = await step(migrationId, view.step + 1)
      if (result.status !== 200)
        throw new Error(`step failed ${result.status} ${JSON.stringify(result.body)}`)
      view = result.body.migration
    }
    return view
  }
  const login = (username: string, password: string) =>
    handleRequest(
      store,
      new Request('http://lantern.local/api/auth/login', {
        method: 'POST',
        headers: {
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ username, password }),
      }),
    )
  return {
    root,
    films,
    extras,
    series,
    store,
    accountId,
    family,
    owner,
    familyOwner,
    member,
    titles,
    jellyfin,
    tmdb,
    holdTmdb,
    port,
    ownerRaw,
    session,
    call,
    callAs,
    step,
    drive,
    login,
    base,
  }
}

export async function fileFingerprints(root: string) {
  const out: Record<string, string> = {}
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (!entry.name.startsWith('lantern.sqlite')) {
        const info = await stat(path, { bigint: true })
        out[path] = `${createHash('sha256')
          .update(await readFile(path))
          .digest('hex')}:${info.mtimeNs}:${info.ino}`
      }
    }
  }
  await walk(root)
  return out
}

export function protectedTables(store: Store) {
  return {
    files: store.all('SELECT * FROM files ORDER BY id'),
    episodes: store.all('SELECT * FROM episodes ORDER BY id'),
    subtitles: store.all('SELECT * FROM subtitles ORDER BY id'),
    viewing: store.all('SELECT * FROM viewing_sessions ORDER BY id'),
    metadata: store.all('SELECT * FROM title_metadata ORDER BY title_id'),
    ages: store.all('SELECT id,age_rating FROM titles ORDER BY id'),
  }
}
