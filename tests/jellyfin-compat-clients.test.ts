import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'
import { checkImage, ensureArtworkSchema, publishArtwork } from '../src/server/artwork-store.ts'
import { ensureLibraryAccessSchema } from '../src/server/library-access.ts'
import { ensureCompatSchema } from '../src/server/jellyfin-compat/ids.ts'
import { handleJellyfinRequest } from '../src/server/jellyfin-compat/router.ts'
import { id } from '../src/server/store.ts'
import {
  SERVER_ID,
  compatFixture,
  passwords,
  type Fixture,
} from './helpers/jellyfin-compat-fixture.ts'

const alias = (kind: string, native: string) =>
  createHash('sha256')
    .update(`lantern-jellyfin-compat:v1\0${SERVER_ID}\0${kind}\0${native}`)
    .digest('hex')
    .slice(0, 32)

function png(side: number) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(side, 0)
  header.writeUInt32BE(side, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const rows = Buffer.alloc((side * 3 + 1) * side)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
const PNG = png(64)

type FixtureData = Awaited<ReturnType<typeof limitedCatalogue>>

async function limitedCatalogue(f: Fixture) {
  ensureLibraryAccessSchema(f.store)
  ensureCompatSchema(f.store)
  const persist = (kind: string, native: string) =>
    f.store.run(
      'INSERT OR IGNORE INTO jellyfin_compat_aliases(alias,kind,native_id) VALUES (?,?,?)',
      alias(kind, native),
      kind,
      native,
    )
  persist('library', 'movies')
  persist('library', 'shows')
  const limited = id()
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES (?,?,'Limited','teal',8)",
    limited,
    f.alice,
  )
  f.store.run(
    `INSERT INTO library_access_scopes(subject,subject_id,libraries,origin,revision,updated_at)
     VALUES ('profile',?,'["movies"]','native',1,1)`,
    limited,
  )
  f.store.run(
    `INSERT INTO collections(id,profile_id,name,created_at,updated_at) VALUES
     ('own',?,'Own',1,1),('archived',?,'Archived',1,1),('other',?,'Other',1,1)`,
    limited,
    limited,
    f.aliceOwner,
  )
  f.store.run("UPDATE collections SET archived_at=1 WHERE id='archived'")
  const movie = async (
    name: string,
    age: number | null,
    genres: string[],
    year: number,
    library: 'movies' | 'shows',
  ) => {
    const titleId = f.addTitle({ name, kind: 'movie', age, year })
    f.store.run(
      'UPDATE titles SET genres=?,duration=? WHERE id=?',
      JSON.stringify(genres),
      95,
      titleId,
    )
    await f.addFile({ titleId, library, name: `${titleId}.mp4`, duration: 95 })
    persist('movie', titleId)
    return titleId
  }
  const series = async (
    name: string,
    age: number | null,
    genres: string[],
    year: number,
    library: 'movies' | 'shows',
    episodes: [number, number, string][],
  ) => {
    const titleId = f.addTitle({ name, kind: 'series', age, year })
    f.store.run('UPDATE titles SET genres=? WHERE id=?', JSON.stringify(genres), titleId)
    const episodeIds: string[] = []
    for (const [season, number, episodeName] of episodes) {
      const episodeId = f.addEpisode(titleId, season, number, episodeName)
      episodeIds.push(episodeId)
      await f.addFile({
        titleId,
        episodeId,
        library,
        name: `${episodeId}.mp4`,
        duration: 90,
      })
      persist('episode', episodeId)
    }
    persist('series', titleId)
    return { titleId, episodeIds }
  }
  const safeMovie = await movie('Safe Movie', 7, ['Drama', 'Sci-Fi'], 2020, 'movies')
  const alphaDrama = await movie('Alpha Drama', 7, ['Drama', 'Sci-Fi'], 2022, 'movies')
  const zetaDrama = await movie('Zeta Drama', 7, ['Drama'], 2021, 'movies')
  const unrelated = await movie('Unrelated Film', 7, ['Comedy'], 2018, 'movies')
  const adultMovie = await movie('Adult Film', 18, ['Horror', 'Drama'], 2019, 'movies')
  const outsideMovie = await movie('Outside Film', 7, ['Western', 'Drama'], 2017, 'shows')
  const unratedMovie = await movie('Unrated Film', null, ['Documentary'], 2016, 'movies')
  const safeShow = await series('Safe Show', 7, ['Drama', 'Comedy'], 2021, 'movies', [
    [1, 1, 'Pilot'],
    [1, 2, 'Second'],
  ])
  const zetaShow = await series('Zeta Show', 7, ['Comedy'], 2022, 'movies', [[1, 1, 'Zeta Pilot']])
  const adultShow = await series('Adult Show', 18, ['Horror'], 2019, 'movies', [
    [1, 1, 'Adult Pilot'],
  ])
  const outsideShow = await series('Outside Show', 7, ['Western'], 2018, 'shows', [
    [1, 1, 'Outside Pilot'],
  ])
  f.store.run('CREATE TABLE IF NOT EXISTS jellyfin_migrations (id TEXT PRIMARY KEY)')
  f.store.run(
    'CREATE TABLE IF NOT EXISTS jellyfin_migration_activations (account_id TEXT PRIMARY KEY, state TEXT NOT NULL, sentinel TEXT)',
  )
  f.store.run(
    'CREATE TABLE IF NOT EXISTS jellyfin_migration_title_facts (title_id TEXT PRIMARY KEY, server_id TEXT, item_id TEXT, facts TEXT, migration_id TEXT, at INTEGER)',
  )
  const facts = (title: string, studios: string[]) =>
    f.store.run(
      'INSERT INTO jellyfin_migration_title_facts(title_id,facts) VALUES (?,?)',
      title,
      JSON.stringify({ studios }),
    )
  facts(safeMovie, ['Visible Studio', 'Drama Studio'])
  facts(safeShow.titleId, ['Show Studio'])
  facts(adultMovie, ['Hidden Studio'])
  facts(outsideMovie, ['Outside Studio'])
  return {
    limited,
    safeMovie: alias('movie', safeMovie),
    safeMovieNative: safeMovie,
    alphaDrama: alias('movie', alphaDrama),
    zetaDrama: alias('movie', zetaDrama),
    unrelated: alias('movie', unrelated),
    adultMovie: alias('movie', adultMovie),
    outsideMovie: alias('movie', outsideMovie),
    unratedMovie: alias('movie', unratedMovie),
    safeShow: alias('series', safeShow.titleId),
    safeShowNative: safeShow.titleId,
    zetaShow: alias('series', zetaShow.titleId),
    adultShow: alias('series', adultShow.titleId),
    outsideShow: alias('series', outsideShow.titleId),
    safeEpisode: alias('episode', safeShow.episodeIds[0]),
    moviesLib: alias('library', 'movies'),
  }
}

async function rootJson(f: Fixture, token: string, path: string) {
  const response = await handleJellyfinRequest(
    f.store,
    new Request(`http://lantern.test${path}`, {
      headers: {
        Authorization: `MediaBrowser Client="Fixture", Device="Root", DeviceId="root-device", Version="1.0", Token="${token}"`,
      },
    }),
    '',
  )
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

test('profile-scoped client read endpoints enforce isolation and parity', async (t) => {
  const f = await compatFixture(t)
  const c: FixtureData = await limitedCatalogue(f)
  const limited = await f.login('alice/Limited', passwords.alice, 'limited-device')
  const admin = await f.login('alice', passwords.alice, 'admin-device')
  const token = limited.AccessToken
  const userId = limited.User.Id
  const otherId = admin.User.Id
  const newPaths = [
    '/Search/Hints',
    '/Items/Counts',
    '/Items/Filters',
    '/Items/Filters2',
    '/Genres',
    '/Genres/Drama',
    `/Items/${c.safeMovie}/Similar`,
    `/Items/${c.safeMovie}/ThemeMedia`,
    `/Items/${c.safeMovie}/ThemeSongs`,
    `/Items/${c.safeMovie}/ThemeVideos`,
    `/Users/${userId}/Items/${c.safeMovie}/Similar`,
    `/Users/${userId}/Items/${c.safeMovie}/ThemeMedia`,
    `/Users/${userId}/GroupingOptions`,
    '/UserViews/GroupingOptions',
    '/Localization/Options',
    '/Localization/Countries',
    '/Localization/Cultures',
    '/Localization/ParentalRatings',
  ]
  for (const path of newPaths) {
    assert.equal((await f.request('GET', path)).status, 401, path)
    assert.equal(
      (await f.request('GET', `${path}?userId=${otherId}`, { token })).status,
      403,
      `${path}?userId`,
    )
  }
  for (const path of [
    `/Users/${otherId}/Items/${c.safeMovie}/Similar`,
    `/Users/${otherId}/Items/${c.safeMovie}/ThemeMedia`,
    `/Users/${otherId}/GroupingOptions`,
  ])
    assert.equal((await f.request('GET', path, { token })).status, 403, path)
  assert.equal(
    (await f.request('GET', `/Users/${userId}/Items/${c.safeMovie}/Similar`, { token })).status,
    200,
  )
  assert.equal((await f.request('GET', `/Search/Hints?userId=${userId}`, { token })).status, 200)
  for (const path of [
    '/Search/Hints',
    '/Items/Counts',
    '/Items/Filters',
    '/Genres',
    '/Localization/Options',
    '/UserViews/GroupingOptions',
  ]) {
    const result = await rootJson(f, token, path)
    assert.equal(result.status, 200, `root ${path}`)
  }

  const counts = await f.json('GET', '/Items/Counts', { token })
  assert.deepEqual(counts.body, {
    MovieCount: 4,
    SeriesCount: 2,
    EpisodeCount: 3,
    ArtistCount: 0,
    ProgramCount: 0,
    TrailerCount: 0,
    SongCount: 0,
    AlbumCount: 0,
    MusicVideoCount: 0,
    BoxSetCount: 1,
    BookCount: 0,
    ItemCount: 10,
  })

  const search = await f.json('GET', '/Search/Hints?Limit=50', { token })
  assert.equal(search.status, 200)
  assert.equal(search.body.TotalRecordCount, 9)
  assert.deepEqual(
    search.body.SearchHints.map((hint: { Name: string }) => hint.Name),
    [
      'Alpha Drama',
      'Pilot',
      'Safe Movie',
      'Safe Show',
      'Second',
      'Unrelated Film',
      'Zeta Drama',
      'Zeta Pilot',
      'Zeta Show',
    ],
  )
  for (const hint of search.body.SearchHints) {
    assert.equal(hint.ItemId, hint.Id)
    assert.equal(hint.MediaType, 'Video')
    assert.deepEqual(hint.Artists, [])
    if (hint.Name === 'Pilot') {
      assert.equal(hint.Type, 'Episode')
      assert.equal(hint.Series, 'Safe Show')
      assert.equal(hint.SeriesId, c.safeShow)
      assert.equal(hint.ParentIndexNumber, 1)
      assert.equal(hint.IndexNumber, 1)
      assert.ok(hint.RunTimeTicks > 0)
    }
  }
  assert.equal(
    (await f.json('GET', '/Search/Hints?SearchTerm=Pilot', { token })).body.TotalRecordCount,
    2,
  )
  assert.equal(
    (await f.json('GET', '/Search/Hints?IncludeItemTypes=Movie', { token })).body.TotalRecordCount,
    4,
  )
  assert.equal(
    (await f.json('GET', '/Search/Hints?ExcludeItemTypes=Movie', { token })).body.TotalRecordCount,
    5,
  )
  assert.equal(
    (await f.json('GET', `/Search/Hints?ParentId=${c.safeShow}`, { token })).body.TotalRecordCount,
    3,
  )
  assert.equal(
    (await f.json('GET', `/Search/Hints?ParentId=${c.moviesLib}`, { token })).body.TotalRecordCount,
    9,
  )
  assert.equal((await f.json('GET', '/Search/Hints?ParentId=not-an-id', { token })).status, 404)
  for (const mediaType of ['Audio', 'Book']) {
    const empty = await f.json('GET', `/Search/Hints?MediaTypes=${mediaType}`, { token })
    assert.deepEqual(empty.body, { SearchHints: [], TotalRecordCount: 0 })
  }
  const paged = await f.json('GET', '/Search/Hints?Limit=2&StartIndex=1', { token })
  assert.equal(paged.body.TotalRecordCount, 9)
  assert.deepEqual(
    paged.body.SearchHints.map((hint: { Name: string }) => hint.Name),
    ['Pilot', 'Safe Movie'],
  )
  assert.equal((await f.json('GET', '/Search/Hints?Limit=1001', { token })).status, 400)

  const filters = await f.json('GET', '/Items/Filters', { token })
  assert.deepEqual(filters.body, {
    Genres: ['Comedy', 'Drama', 'Sci-Fi'],
    Tags: [],
    OfficialRatings: ['7'],
    Years: [2018, 2020, 2021, 2022],
  })
  const filters2 = await f.json('GET', '/Items/Filters2', { token })
  assert.deepEqual(
    filters2.body.Genres.map((item: { Name: string }) => item.Name),
    ['Comedy', 'Drama', 'Sci-Fi'],
  )
  assert.equal(filters2.body.Genres[1].Id, alias('genre', 'Drama'))
  assert.deepEqual(
    filters2.body.Studios.map((item: { Name: string }) => item.Name),
    ['Drama Studio', 'Show Studio', 'Visible Studio'],
  )
  assert.equal(filters2.body.Studios[0].Id, alias('studio', 'Drama Studio'))
  assert.deepEqual(filters2.body.Tags, [])
  assert.deepEqual(filters2.body.OfficialRatings, ['7'])
  const seriesFilters = await f.json('GET', '/Items/Filters?IncludeItemTypes=Series', { token })
  assert.deepEqual(seriesFilters.body.Genres, ['Comedy', 'Drama'])
  assert.equal(
    (await f.json('GET', `/Items/Filters?ParentId=${c.moviesLib}&Recursive=true`, { token }))
      .status,
    200,
  )

  const genrePage = await f.json('GET', '/Genres', { token })
  assert.equal(genrePage.body.TotalRecordCount, 3)
  assert.equal(genrePage.body.StartIndex, 0)
  assert.deepEqual(
    genrePage.body.Items.map((item: { Name: string }) => item.Name),
    ['Comedy', 'Drama', 'Sci-Fi'],
  )
  assert.deepEqual(genrePage.body.Items[1], {
    Name: 'Drama',
    ServerId: SERVER_ID,
    Id: alias('genre', 'Drama'),
    Type: 'Genre',
    ChannelId: null,
  })
  const pagedGenres = await f.json('GET', '/Genres?Limit=1&StartIndex=1', { token })
  assert.equal(pagedGenres.body.TotalRecordCount, 3)
  assert.equal(pagedGenres.body.StartIndex, 1)
  assert.deepEqual(
    pagedGenres.body.Items.map((item: { Name: string }) => item.Name),
    ['Drama'],
  )
  const descGenres = await f.json('GET', '/Genres?SortOrder=Descending', { token })
  assert.deepEqual(
    descGenres.body.Items.map((item: { Name: string }) => item.Name),
    ['Sci-Fi', 'Drama', 'Comedy'],
  )
  const searchedGenres = await f.json('GET', '/Genres?SearchTerm=dr&IncludeItemTypes=Series', {
    token,
  })
  assert.deepEqual(
    searchedGenres.body.Items.map((item: { Name: string }) => item.Name),
    ['Drama'],
  )
  const genreDetail = await f.json('GET', '/Genres/dRaMa', { token })
  assert.deepEqual(genreDetail.body, {
    Name: 'Drama',
    ServerId: SERVER_ID,
    Id: alias('genre', 'Drama'),
    Type: 'Genre',
    ChannelId: null,
  })
  for (const name of ['Horror', 'Western', 'Documentary', 'Nope'])
    assert.equal((await f.json('GET', `/Genres/${name}`, { token })).status, 404, name)

  const similar = await f.json('GET', `/Items/${c.safeMovie}/Similar`, { token })
  assert.equal(similar.body.TotalRecordCount, 2)
  assert.deepEqual(
    similar.body.Items.map((item: { Name: string }) => item.Name),
    ['Alpha Drama', 'Zeta Drama'],
  )
  const limitedSimilar = await f.json('GET', `/Items/${c.safeMovie}/Similar?Limit=1&StartIndex=1`, {
    token,
  })
  assert.equal(limitedSimilar.body.TotalRecordCount, 2)
  assert.equal(limitedSimilar.body.StartIndex, 1)
  assert.deepEqual(
    limitedSimilar.body.Items.map((item: { Name: string }) => item.Name),
    ['Zeta Drama'],
  )
  const seriesSimilar = await f.json('GET', `/Items/${c.safeShow}/Similar`, { token })
  assert.deepEqual(
    seriesSimilar.body.Items.map((item: { Name: string }) => item.Name),
    ['Zeta Show'],
  )
  assert.equal(
    (await f.json('GET', `/Items/${c.safeMovie}/Similar?Limit=-1`, { token })).status,
    400,
  )

  for (const itemId of [
    c.adultMovie,
    c.outsideMovie,
    c.unratedMovie,
    c.adultShow,
    c.outsideShow,
    '9'.repeat(32),
  ]) {
    for (const suffix of ['/Similar', '/ThemeMedia', '/ThemeSongs', '/ThemeVideos'])
      assert.equal(
        (await f.json('GET', `/Items/${itemId}${suffix}`, { token })).status,
        404,
        `${itemId}${suffix}`,
      )
  }
  const themeMedia = await f.json('GET', `/Items/${c.safeMovie}/ThemeMedia`, { token })
  assert.deepEqual(themeMedia.body, {
    ThemeVideosResult: { Items: [], TotalRecordCount: 0, StartIndex: 0, OwnerId: userId },
    ThemeSongsResult: { Items: [], TotalRecordCount: 0, StartIndex: 0, OwnerId: userId },
    SoundtrackSongsResult: { Items: [], TotalRecordCount: 0, StartIndex: 0, OwnerId: userId },
  })
  for (const suffix of ['/ThemeSongs', '/ThemeVideos']) {
    const result = await f.json('GET', `/Items/${c.safeShow}${suffix}`, { token })
    assert.deepEqual(result.body, {
      Items: [],
      TotalRecordCount: 0,
      StartIndex: 0,
      OwnerId: userId,
    })
  }
  for (const path of [`/Users/${userId}/GroupingOptions`, '/UserViews/GroupingOptions'])
    assert.deepEqual((await f.json('GET', path, { token })).body, [])

  const options = await f.json('GET', '/Localization/Options', { token })
  assert.deepEqual(options.body, [
    { Name: 'English', Value: 'en-US' },
    { Name: 'Português (Portugal)', Value: 'pt-PT' },
  ])
  const countries = await f.json('GET', '/Localization/Countries', { token })
  assert.equal(countries.body.length > 0, true)
  assert.equal(
    countries.body.some(
      (c: { TwoLetterISORegionName: string }) => c.TwoLetterISORegionName === 'PT',
    ),
    true,
  )
  const cultures = await f.json('GET', '/Localization/Cultures', { token })
  assert.equal(
    cultures.body.some(
      (c: { ThreeLetterISOLanguageName: string }) => c.ThreeLetterISOLanguageName === 'por',
    ),
    true,
  )
  assert.deepEqual(
    cultures.body.map((c: { Name: string; ThreeLetterISOLanguageNames: string[] }) => [
      c.Name,
      c.ThreeLetterISOLanguageNames,
    ]),
    [
      ['en-US', ['eng']],
      ['pt-PT', ['por']],
    ],
  )
  const ratings = await f.json('GET', '/Localization/ParentalRatings', { token })
  assert.equal(
    ratings.body.some((r: { Name: string; Value: number }) => r.Name === 'PG-13' && r.Value === 3),
    true,
  )

  for (const [method, path] of [
    ['GET', '/LiveTv/Channels'],
    ['GET', '/Plugins'],
    ['POST', '/Library/Refresh'],
    ['GET', '/Library/VirtualFolders'],
    ['DELETE', `/Items/${c.safeMovie}`],
    ['POST', '/Users/New'],
    ['GET', '/System/Configuration'],
    ['POST', '/Playlists'],
    ['GET', '/Persons'],
    ['GET', '/Studios'],
  ])
    assert.equal(
      (await f.request(method, path, { token: admin.AccessToken })).status,
      501,
      `${method} ${path}`,
    )
})

test('Items honor genre, studio and rating filters and genre detail', async (t) => {
  const f = await compatFixture(t)
  const c: FixtureData = await limitedCatalogue(f)
  const limited = await f.login('alice/Limited', passwords.alice, 'filters-device')
  const admin = await f.login('alice', passwords.alice, 'filters-admin')
  const token = limited.AccessToken
  f.store.run(
    'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
    c.safeMovieNative,
    903,
    'movie',
    JSON.stringify({ certification: 'PG' }),
  )
  const genres = await f.json('GET', '/Genres', { token })
  const comedy = genres.body.Items.find((item: { Name: string }) => item.Name === 'Comedy').Id
  const drama = genres.body.Items.find((item: { Name: string }) => item.Name === 'Drama').Id
  const comedyMovies = await f.json(
    'GET',
    `/Items?Recursive=true&IncludeItemTypes=Movie&GenreIds=${comedy}`,
    { token },
  )
  assert.equal(comedyMovies.body.TotalRecordCount, 1)
  assert.deepEqual(
    comedyMovies.body.Items.map((item: { Name: string }) => item.Name),
    ['Unrelated Film'],
  )
  const dramaMovies = await f.json(
    'GET',
    `/Items?Recursive=true&IncludeItemTypes=Movie&GenreIds=${drama}`,
    { token },
  )
  assert.deepEqual(
    dramaMovies.body.Items.map((item: { Name: string }) => item.Name),
    ['Alpha Drama', 'Safe Movie', 'Zeta Drama'],
  )
  const unrecursedGenre = await f.json('GET', `/Items?GenreIds=${comedy}`, { token })
  assert.deepEqual(
    unrecursedGenre.body.Items.map((item: { Name: string }) => item.Name),
    ['Safe Show', 'Unrelated Film', 'Zeta Show'],
  )
  const unknownGenre = await f.json('GET', `/Items?Recursive=true&GenreIds=${'f'.repeat(32)}`, {
    token,
  })
  assert.deepEqual(unknownGenre.body.Items, [])
  assert.equal(unknownGenre.body.TotalRecordCount, 0)
  const filters2 = await f.json('GET', '/Items/Filters2', { token })
  const visibleStudio = filters2.body.Studios.find(
    (item: { Name: string }) => item.Name === 'Visible Studio',
  ).Id
  const showStudio = filters2.body.Studios.find(
    (item: { Name: string }) => item.Name === 'Show Studio',
  ).Id
  const visibleStudioItems = await f.json(
    'GET',
    `/Items?Recursive=true&StudioIds=${visibleStudio}`,
    { token },
  )
  assert.deepEqual(
    visibleStudioItems.body.Items.map((item: { Name: string }) => item.Name),
    ['Safe Movie'],
  )
  const showStudioItems = await f.json('GET', `/Items?Recursive=true&StudioIds=${showStudio}`, {
    token,
  })
  assert.deepEqual(
    showStudioItems.body.Items.map((item: { Name: string }) => item.Name),
    ['Safe Show'],
  )
  const unknownStudio = await f.json('GET', `/Items?Recursive=true&StudioIds=${'f'.repeat(32)}`, {
    token,
  })
  assert.deepEqual(unknownStudio.body.Items, [])
  assert.equal(unknownStudio.body.TotalRecordCount, 0)
  const filters = await f.json('GET', '/Items/Filters', { token })
  assert.deepEqual(filters.body.OfficialRatings, ['7', 'PG'])
  const ratedPG = await f.json(
    'GET',
    '/Items?Recursive=true&IncludeItemTypes=Movie&OfficialRatings=PG',
    { token },
  )
  assert.deepEqual(
    ratedPG.body.Items.map((item: { Name: string }) => item.Name),
    ['Safe Movie'],
  )
  const rated7 = await f.json(
    'GET',
    '/Items?Recursive=true&IncludeItemTypes=Movie&OfficialRatings=7',
    { token },
  )
  assert.deepEqual(
    rated7.body.Items.map((item: { Name: string }) => item.Name),
    ['Alpha Drama', 'Unrelated Film', 'Zeta Drama'],
  )
  const unknownRating = await f.json('GET', '/Items?Recursive=true&OfficialRatings=Unrated', {
    token,
  })
  assert.deepEqual(unknownRating.body.Items, [])
  assert.equal(unknownRating.body.TotalRecordCount, 0)
  const genreDetail = await f.json('GET', `/Items/${drama}`, { token })
  assert.equal(genreDetail.status, 200)
  assert.deepEqual(genreDetail.body, {
    Name: 'Drama',
    ServerId: SERVER_ID,
    Id: drama,
    Type: 'Genre',
    ChannelId: null,
  })
  assert.equal(
    (await f.json('GET', `/Users/${limited.User.Id}/Items/${drama}`, { token })).status,
    200,
  )
  const adminGenres = await f.json('GET', '/Genres', { token: admin.AccessToken })
  const horror = adminGenres.body.Items.find((item: { Name: string }) => item.Name === 'Horror').Id
  assert.ok(horror)
  assert.equal((await f.json('GET', `/Items/${horror}`, { token })).status, 404)
  assert.equal((await f.json('GET', `/Items/${'9'.repeat(32)}`, { token })).status, 404)
})

test('search hints page before creating title aliases', async (t) => {
  const f = await compatFixture(t)
  for (const name of ['A Film', 'B Film', 'C Film']) {
    const titleId = f.addTitle({ name, kind: 'movie', age: 7, year: 2020 })
    await f.addFile({ titleId, library: 'movies', name: `${titleId}.mp4` })
  }
  const login = await f.login('alice', passwords.alice)
  const result = await f.json('GET', '/Search/Hints?Limit=1', { token: login.AccessToken })
  assert.equal(result.status, 200)
  assert.equal(result.body.TotalRecordCount, 3)
  assert.deepEqual(
    result.body.SearchHints.map((hint: { Name: string }) => hint.Name),
    ['A Film'],
  )
  const countAliases = () =>
    f.store.one<{ n: number }>("SELECT COUNT(*) n FROM jellyfin_compat_aliases WHERE kind='movie'")!
      .n
  assert.equal(countAliases(), 1)
  const zero = await f.json('GET', '/Search/Hints?Limit=0', { token: login.AccessToken })
  assert.deepEqual(zero.body.SearchHints, [])
  assert.equal(countAliases(), 1)
})

test('filters aggregate certified ratings from title metadata', async (t) => {
  const f = await compatFixture(t)
  const film = f.addTitle({ name: 'Certified Film', kind: 'movie', age: 7, year: 2020 })
  f.store.run(
    'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
    film,
    901,
    'movie',
    JSON.stringify({ certification: 'PG-13' }),
  )
  await f.addFile({ titleId: film, library: 'movies', name: 'certified.mp4' })
  const login = await f.login('alice/Kids', passwords.alice, 'certified-device')
  const filters = await f.json('GET', '/Items/Filters', { token: login.AccessToken })
  assert.deepEqual(filters.body.OfficialRatings, ['PG-13'])
  const filters2 = await f.json('GET', '/Items/Filters2', { token: login.AccessToken })
  assert.deepEqual(filters2.body.OfficialRatings, ['PG-13'])
})

test('search hints expose signed artwork tags', async (t) => {
  const f = await compatFixture(t)
  ensureArtworkSchema(f.store)
  const film = f.addTitle({ name: 'Art Film', kind: 'movie', age: 7, year: 2020 })
  f.store.run('UPDATE titles SET duration=90 WHERE id=?', film)
  await f.addFile({ titleId: film, library: 'movies', name: 'art-film.mp4' })
  const image = checkImage(new Uint8Array(PNG))!
  f.store.transaction(() => {
    const poster = publishArtwork(f.store, {
      titleId: film,
      slot: 'poster',
      image,
      source: 'test',
      server: 'test',
      item: 'test',
      changeId: 'c1',
      at: Date.now(),
    })
    const backdrop = publishArtwork(f.store, {
      titleId: film,
      slot: 'backdrop',
      image,
      source: 'test',
      server: 'test',
      item: 'test',
      changeId: 'c2',
      at: Date.now(),
    })
    f.store.run('UPDATE titles SET poster=?,backdrop=? WHERE id=?', poster, backdrop, film)
  })
  const login = await f.login('alice', passwords.alice)
  const result = await f.json('GET', '/Search/Hints?SearchTerm=Art', { token: login.AccessToken })
  assert.equal(result.status, 200)
  assert.equal(result.body.TotalRecordCount, 1)
  const hint = result.body.SearchHints[0]
  assert.deepEqual(hint.Artists, [])
  assert.match(hint.PrimaryImageTag, /^[a-f0-9]{56}$/)
  assert.match(hint.BackdropImageTag, /^[a-f0-9]{56}$/)
  assert.notEqual(hint.PrimaryImageTag, hint.BackdropImageTag)
})
