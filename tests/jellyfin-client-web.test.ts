import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crc32, deflateSync } from 'node:zlib'
import { checkImage, ensureArtworkSchema, publishArtwork } from '../src/server/artwork-store.ts'
import { bindExternalIdentity } from '../src/server/external-identities.ts'
import { HttpError } from '../src/server/store.ts'
import { boundedText, trackEventsFromWebVtt } from '../src/server/jellyfin-compat/playback.ts'
import { handleJellyfinRequest } from '../src/server/jellyfin-compat/router.ts'
import {
  SERVER_ID,
  compatFixture,
  passwords,
  type Fixture,
} from './helpers/jellyfin-compat-fixture.ts'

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
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((side * 3 + 1) * side))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const LEGACY_SERVER = 'abcdefabcdefabcdefabcdefabcdef00'
const LEGACY_MOVIE = '000000000000000000000000000000a2'
const LEGACY_EPISODE = '00000000000000000000000000000171'

async function catalogue(f: Fixture) {
  const movie = f.addTitle({ name: 'Arrival', kind: 'movie', year: 2016 })
  const movieFile = await f.addFile({ titleId: movie, library: 'movies', name: 'arrival.mp4' })
  const show = f.addTitle({ name: 'Show One', kind: 'series', year: 2019 })
  const episode = f.addEpisode(show, 1, 1, 'Pilot')
  const episodeFile = await f.addFile({
    titleId: show,
    episodeId: episode,
    library: 'shows',
    name: 's01e01.mkv',
    mime: 'video/x-matroska',
  })
  f.store.run(
    'INSERT INTO progress (profile_id,item_id,title_id,position,duration) VALUES (?,?,?,120,600)',
    f.aliceOwner,
    movie,
    movie,
  )
  return { movie, movieFile, show, episode, episodeFile }
}

function bindLegacy(f: Fixture, kind: string, externalId: string, nativeId: string) {
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: LEGACY_SERVER,
    kind: kind as 'movie',
    externalId,
    nativeId,
  })
}

test('System/Info reports the address the client connected to, including the base path', async (t) => {
  const f = await compatFixture(t)
  const base = await f.json('GET', '/System/Info/Public')
  assert.equal(base.body.LocalAddress, 'http://lantern.test/jellyfin')
  const login = await f.login('alice', passwords.alice)
  const full = await f.json('GET', '/System/Info', { token: login.AccessToken })
  assert.equal(full.body.LocalAddress, 'http://lantern.test/jellyfin')
  const root = await handleJellyfinRequest(
    f.store,
    new Request('http://lantern.test/System/Info/Public'),
  )
  assert.equal((await root.json()).LocalAddress, 'http://lantern.test')
})

test('lists asked only for audio, books or photos are empty; video lists are unchanged', async (t) => {
  const f = await compatFixture(t)
  await catalogue(f)
  const token = (await f.login('alice', passwords.alice)).AccessToken
  const names = (body: { Items?: { Name: string }[] } | { Name: string }[]) =>
    (Array.isArray(body) ? body : body.Items!).map((item) => item.Name)
  const resume = (types: string) =>
    f.json('GET', `/UserItems/Resume?Limit=12&Recursive=true&MediaTypes=${types}`, { token })
  assert.deepEqual(names((await resume('Video')).body), ['Arrival'])
  assert.deepEqual(names((await f.json('GET', '/UserItems/Resume', { token })).body), ['Arrival'])
  for (const types of ['Audio', 'Book', 'Photo', 'Audio,Book']) {
    const page = await resume(types)
    assert.equal(page.status, 200)
    assert.deepEqual(page.body, { Items: [], TotalRecordCount: 0, StartIndex: 0 })
  }
  assert.deepEqual(names((await resume('Audio,Video')).body), ['Arrival'])
  const items = (types: string) =>
    f.json('GET', `/Items?Recursive=true&IncludeItemTypes=Movie&MediaTypes=${types}`, { token })
  assert.deepEqual(names((await items('Video')).body), ['Arrival'])
  assert.deepEqual((await items('Audio')).body.Items, [])
  const latest = (types: string) => f.json('GET', `/Items/Latest?MediaTypes=${types}`, { token })
  assert.ok(names((await latest('Video')).body).includes('Arrival'))
  assert.deepEqual((await latest('Book')).body, [])
})

test('a migrated id shared by an item and its own media source resolves to the item', async (t) => {
  const f = await compatFixture(t, {
    compat: { enabled: true, serverId: SERVER_ID, legacyServerId: LEGACY_SERVER },
  })
  const c = await catalogue(f)
  bindLegacy(f, 'movie', LEGACY_MOVIE, c.movie)
  bindLegacy(f, 'media-source', LEGACY_MOVIE, c.movieFile.fileId)
  bindLegacy(f, 'episode', LEGACY_EPISODE, c.episode)
  bindLegacy(f, 'media-source', LEGACY_EPISODE, c.episodeFile.fileId)
  const token = (await f.login('alice', passwords.alice)).AccessToken

  const movie = await f.json('GET', `/Items/${LEGACY_MOVIE}`, { token })
  assert.equal(movie.status, 200, movie.text)
  assert.equal(movie.body.Name, 'Arrival')
  assert.deepEqual(
    movie.body.MediaSources.map((s: { Id: string }) => s.Id),
    [LEGACY_MOVIE],
  )
  const episode = await f.json('GET', `/Items/${LEGACY_EPISODE}`, { token })
  assert.equal(episode.status, 200, episode.text)
  assert.equal(episode.body.Type, 'Episode')
  const byIds = await f.json('GET', `/Items?Ids=${LEGACY_MOVIE},${LEGACY_EPISODE}`, { token })
  assert.deepEqual(
    byIds.body.Items.map((i: { Id: string; Type: string }) => [i.Id, i.Type]),
    [
      [LEGACY_MOVIE, 'Movie'],
      [LEGACY_EPISODE, 'Episode'],
    ],
  )
  assert.equal(
    (await f.json('GET', `/Items/${LEGACY_MOVIE}/Images/Primary`, { token })).status,
    404,
  )
  const resume = await f.json('GET', '/UserItems/Resume?MediaTypes=Video', { token })
  assert.equal(resume.body.Items[0].Id, LEGACY_MOVIE)
  assert.equal((await f.json('POST', `/UserFavoriteItems/${LEGACY_MOVIE}`, { token })).status, 200)

  const unrelated = f.addTitle({ name: 'Unrelated', kind: 'movie' })
  await f.addFile({ titleId: unrelated, library: 'movies', name: 'unrelated.mp4' })
  const third = f.addTitle({ name: 'Third', kind: 'movie' })
  const thirdFile = await f.addFile({ titleId: third, library: 'movies', name: 'third.mp4' })
  const foreign = 'cccccccccccccccccccccccccccccccc'
  bindLegacy(f, 'movie', foreign, unrelated)
  bindLegacy(f, 'media-source', foreign, thirdFile.fileId)
  const crossed = 'dddddddddddddddddddddddddddddddd'
  bindLegacy(f, 'series', crossed, c.show)
  bindLegacy(f, 'media-source', crossed, c.episodeFile.fileId)
  const person = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
  bindLegacy(f, 'user', person, f.aliceOwner)
  bindLegacy(f, 'episode', person, c.episode)
  for (const id of [foreign, crossed, person])
    assert.equal((await f.json('GET', `/Items/${id}`, { token })).status, 409, id)

  const other = f.addTitle({ name: 'Other', kind: 'movie' })
  await f.addFile({ titleId: other, library: 'movies', name: 'other.mp4' })
  const shared = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  bindLegacy(f, 'movie', shared, other)
  bindLegacy(f, 'episode', shared, f.addEpisode(c.show, 1, 2, 'Second'))
  assert.equal((await f.json('GET', `/Items/${shared}`, { token })).status, 409)
})

test('a default media source carries its item id, so a client can fetch the version it plays', async (t) => {
  const f = await compatFixture(t)
  const c = await catalogue(f)
  const login = await f.login('alice', passwords.alice)
  const token = login.AccessToken
  const list = await f.json(
    'GET',
    '/Items?Recursive=true&IncludeItemTypes=Movie&Fields=MediaSources',
    {
      token,
    },
  )
  const movie = list.body.Items.find((i: { Name: string }) => i.Name === 'Arrival')
  assert.deepEqual(
    movie.MediaSources.map((s: { Id: string }) => s.Id),
    [movie.Id],
  )
  const version = await f.json('GET', `/Users/${login.User.Id}/Items/${movie.MediaSources[0].Id}`, {
    token,
  })
  assert.equal(version.status, 200, version.text)
  assert.equal(version.body.Name, 'Arrival')

  const second = await f.addFile({ titleId: c.movie, library: 'movies', name: 'arrival-2.mkv' })
  const detail = await f.json('GET', `/Items/${movie.Id}`, { token })
  const sourceIds = detail.body.MediaSources.map((s: { Id: string }) => s.Id)
  assert.equal(sourceIds.length, 2)
  assert.equal(new Set(sourceIds).size, 2)
  assert.equal(sourceIds.filter((id: string) => id === movie.Id).length, 1)
  assert.ok(f.store.one('SELECT 1 FROM files WHERE id=?', second.fileId))

  const shows = await f.json('GET', '/Items?Recursive=true&IncludeItemTypes=Series', { token })
  const showId = shows.body.Items[0].Id
  const episodes = await f.json('GET', `/Shows/${showId}/Episodes?Fields=MediaSources`, { token })
  const pilot = episodes.body.Items[0]
  assert.deepEqual(
    pilot.MediaSources.map((s: { Id: string }) => s.Id),
    [pilot.Id],
  )
})

test('signed artwork can be embedded by a client served from another origin', async (t) => {
  const f = await compatFixture(t)
  const c = await catalogue(f)
  ensureArtworkSchema(f.store)
  const image = checkImage(new Uint8Array(png(64)))!
  f.store.transaction(() => {
    const url = publishArtwork(f.store, {
      titleId: c.movie,
      slot: 'poster',
      image,
      source: 'test',
      server: 'test',
      item: 'test',
      changeId: 'c1',
      at: Date.now(),
    })
    f.store.run('UPDATE titles SET poster=? WHERE id=?', url, c.movie)
  })
  const login = await f.login('alice', passwords.alice)
  const movie = (
    await f.json('GET', '/Items?Recursive=true&IncludeItemTypes=Movie', {
      token: login.AccessToken,
    })
  ).body.Items[0]
  const served = await f.request(
    'GET',
    `/Items/${movie.Id}/Images/Primary?tag=${movie.ImageTags.Primary}&fillWidth=396`,
    { headers: { Authorization: '', Origin: 'http://web.client.test' } },
  )
  assert.equal(served.status, 200)
  assert.equal(served.headers.get('Content-Type'), 'image/png')
  assert.equal(served.headers.get('Cross-Origin-Resource-Policy'), 'cross-origin')
  assert.equal(served.headers.get('Access-Control-Allow-Origin'), '*')
  assert.equal(served.headers.get('X-Content-Type-Options'), 'nosniff')
  await served.arrayBuffer()
  const unsigned = await f.request('GET', `/Items/${movie.Id}/Images/Primary`, {
    headers: { Authorization: '' },
  })
  assert.equal(unsigned.status, 401)
})

test('the bitrate probe is preflight-allowed, authenticated and bounded', async (t) => {
  const f = await compatFixture(t)
  const preflight = await f.request('OPTIONS', '/Playback/BitrateTest?Size=500000', {
    headers: {
      Origin: 'http://web.client.test',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization,cache-control',
    },
  })
  const allowed = preflight.headers.get('Access-Control-Allow-Headers')!.toLowerCase().split(',')
  assert.ok(allowed.includes('cache-control'))
  assert.ok(allowed.includes('authorization'))
  assert.equal(
    (await f.request('GET', '/Playback/BitrateTest?Size=1000', { headers: { Authorization: '' } }))
      .status,
    401,
  )
  const token = (await f.login('alice', passwords.alice)).AccessToken
  const probe = await f.request('GET', '/Playback/BitrateTest?Size=500000', {
    token,
    headers: { 'Cache-Control': 'no-cache, no-store' },
  })
  assert.equal(probe.status, 200)
  assert.equal(probe.headers.get('Cache-Control'), 'no-store')
  assert.equal((await probe.arrayBuffer()).byteLength, 500000)
  for (const size of ['0', '-1', '10485761', '1.5', 'many'])
    assert.equal(
      (await f.request('GET', `/Playback/BitrateTest?Size=${size}`, { token })).status,
      400,
      size,
    )
})

test('WebVTT captions convert to Jellyfin JSON track events', () => {
  assert.deepEqual(
    trackEventsFromWebVtt(
      'WEBVTT\r\n\r\nNOTE ignored\r\n\r\ncue-1\r\n00:00:01.000 --> 00:00:04.500 line:90%\r\nFirst line\r\n<i>second</i>\r\n\r\n01:02.250 --> 01:03.000\r\nShort hours\r\n\r\n1:00:00,5 --> 1:00:01.000\nHour cue\n',
    ),
    [
      {
        Id: '1',
        Text: 'First line\n<i>second</i>',
        StartPositionTicks: 10000000,
        EndPositionTicks: 45000000,
      },
      { Id: '2', Text: 'Short hours', StartPositionTicks: 622500000, EndPositionTicks: 630000000 },
      { Id: '3', Text: 'Hour cue', StartPositionTicks: 36005000000, EndPositionTicks: 36010000000 },
    ],
  )
  assert.deepEqual(trackEventsFromWebVtt('WEBVTT\n\n'), [])
})

test('caption text keeps only italic, bold and underline markup and stays escaped', () => {
  const [event] = trackEventsFromWebVtt(
    'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<img src=x onerror=alert(1)><B>Bold</B> &lt;script&gt; &amp; <c.yellow>col</c> <v Ann>hi</v> <00:00:01.500>t &lrm;x\n',
  )
  assert.equal(event.Text, '<b>Bold</b> &lt;script&gt; &amp; col hi t \u200ex')
})

test('caption text with unmatched angle brackets converts in linear time', () => {
  for (const cue of ['<'.repeat(262_144), '<'.repeat(262_144) + '>', 'a<'.repeat(131_072)]) {
    const started = performance.now()
    const [event] = trackEventsFromWebVtt(`WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${cue}\n`)
    assert.ok(performance.now() - started < 1000, `took ${performance.now() - started} ms`)
    assert.ok(!/<(?!\/?[ibu]>)/.test(event.Text))
  }
  const [mixed] = trackEventsFromWebVtt(
    'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<<i>a</i> b > c <b\n',
  )
  assert.equal(mixed.Text, '&lt;<i>a</i> b &gt; c &lt;b')
})

test('caption bodies are read within a fixed bound', async () => {
  const limit = 4_194_304
  const body = (bytes: number, declared?: number) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes).fill(65))
          controller.close()
        },
      }),
      { headers: declared ? { 'Content-Length': String(declared) } : {} },
    )
  assert.equal((await boundedText(body(limit), limit)).length, limit)
  for (const response of [body(limit + 1), body(10, limit + 1)])
    await assert.rejects(
      () => boundedText(response, limit),
      (error: unknown) => error instanceof HttpError && error.status === 413,
    )
})
