import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { id } from '../src/server/store.ts'
import { plays } from '../src/server/jellyfin-compat/playback.ts'
import { CompatIds } from '../src/server/jellyfin-compat/ids.ts'
import { compatConfig } from '../src/server/jellyfin-compat/config.ts'
import { compatFixture, passwords, type Fixture } from './helpers/jellyfin-compat-fixture.ts'
import { h264Movie, hevcEpisodeWithCaptions, sidecarVtt } from './helpers/jellyfin-compat-media.ts'

const WEB_PROFILE = {
  DirectPlayProfiles: [
    { Container: 'mp4,m4v', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac' },
  ],
  TranscodingProfiles: [
    {
      Container: 'ts',
      Type: 'Video',
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      Protocol: 'hls',
      Context: 'Streaming',
    },
  ],
}

async function media(f: Fixture) {
  const movie = f.addTitle({ name: 'Clip', kind: 'movie', year: 2024 })
  const moviePath = join(f.movies, 'clip.mp4')
  h264Movie(moviePath)
  const movieFile = await f.addFile({
    titleId: movie,
    library: 'movies',
    name: 'clip.mp4',
    path: moviePath,
    duration: 12,
    resolution: '240p',
  })
  const vtt = join(f.movies, 'clip.en.vtt')
  sidecarVtt(vtt)
  f.store.run(
    "INSERT INTO subtitles (id,file_id,path,language,label) VALUES (?,?,?,'en','English sidecar')",
    id(),
    movieFile.fileId,
    vtt,
  )
  const show = f.addTitle({ name: 'Series', kind: 'series', year: 2024 })
  const episode = f.addEpisode(show, 1, 1, 'Pilot')
  const episodePath = join(f.shows, 's01e01.mkv')
  hevcEpisodeWithCaptions(episodePath, join(f.root, 'captions.srt'))
  await f.addFile({
    titleId: show,
    episodeId: episode,
    library: 'shows',
    name: 's01e01.mkv',
    path: episodePath,
    mime: 'video/x-matroska',
    duration: 12,
    resolution: '240p',
  })
  return { movie, movieFile }
}

async function itemId(f: Fixture, token: string, name: string) {
  return (
    await f.json('GET', `/Items?Recursive=true&SearchTerm=${encodeURIComponent(name)}`, { token })
  ).body.Items[0].Id as string
}

const report = (
  f: Fixture,
  token: string,
  phase: string,
  body: Record<string, unknown>,
  deviceId?: string,
) => f.request('POST', `/Sessions/Playing${phase}`, { token, body, deviceId })

test('direct-play reports without a PlaySessionId name the reporting device’s own play of that item', async (t) => {
  const f = await compatFixture(t)
  const m = await media(f)
  const alice = await f.login('alice', passwords.alice)
  const token = alice.AccessToken
  const movieId = await itemId(f, token, 'Clip')
  const info = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
    token,
    body: { UserId: alice.User.Id, DeviceProfile: WEB_PROFILE },
  })
  assert.equal(info.status, 200, info.text)
  assert.equal(info.body.MediaSources[0].Id, movieId)
  const web = {
    PlaySessionId: '',
    ItemId: movieId,
    MediaSourceId: movieId,
    PlayMethod: 'DirectPlay',
  }

  assert.equal((await report(f, token, '', { ...web, PositionTicks: 0 })).status, 204)
  assert.equal(
    (await report(f, token, '/Progress', { ...web, PositionTicks: 50_000_000 })).status,
    204,
  )
  const saved = () =>
    f.store.one(
      'SELECT position,completed FROM progress WHERE profile_id=? AND item_id=?',
      f.aliceOwner,
      m.movie,
    )
  assert.deepEqual({ ...saved() }, { position: 5, completed: 0 })

  const bob = await f.login('bob', passwords.bob, 'bob-tv')
  assert.equal(
    (await report(f, bob.AccessToken, '/Progress', { ...web, PositionTicks: 90_000_000 }, 'bob-tv'))
      .status,
    404,
  )
  const second = await f.login('alice', passwords.alice, 'alice-phone')
  assert.equal(
    (
      await report(
        f,
        second.AccessToken,
        '/Progress',
        { ...web, PositionTicks: 90_000_000 },
        'alice-phone',
      )
    ).status,
    404,
  )
  const seriesId = await itemId(f, token, 'Series')
  const [episode] = (await f.json('GET', `/Shows/${seriesId}/Episodes`, { token })).body.Items
  assert.equal(
    (await report(f, token, '/Progress', { ...web, ItemId: episode.Id, PositionTicks: 1 })).status,
    404,
  )
  assert.equal(
    (await report(f, token, '/Progress', { PlaySessionId: '', PositionTicks: 70_000_000 })).status,
    404,
  )
  assert.deepEqual({ ...saved() }, { position: 5, completed: 0 })

  assert.equal(
    (await report(f, token, '/Stopped', { ...web, PositionTicks: 112_000_000 })).status,
    204,
  )
  assert.deepEqual({ ...saved() }, { position: 11.2, completed: 1 })
  assert.equal(plays(f.store).size, 0)
  assert.equal((await report(f, token, '/Progress', { ...web, PositionTicks: 1 })).status, 404)
})

test('captions are served as JSON track events for sidecar and embedded text subtitles', async (t) => {
  const f = await compatFixture(t)
  await media(f)
  const alice = await f.login('alice', passwords.alice)
  const token = alice.AccessToken
  const movieId = await itemId(f, token, 'Clip')
  const info = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
    token,
    body: { DeviceProfile: WEB_PROFILE },
  })
  const sidecar = info.body.MediaSources[0].MediaStreams.find(
    (s: { Type: string; IsExternal: boolean }) => s.Type === 'Subtitle' && s.IsExternal,
  )
  const asJson = sidecar.DeliveryUrl.replace('/Stream.vtt', '/Stream.js')
  const events = await f.json('GET', asJson, { headers: { Authorization: '' } })
  assert.equal(events.status, 200, events.text)
  assert.match(events.headers.get('Content-Type')!, /^application\/json/)
  assert.deepEqual(events.body, {
    TrackEvents: [
      {
        Id: '1',
        Text: 'Sidecar caption',
        StartPositionTicks: 10_000_000,
        EndPositionTicks: 40_000_000,
      },
    ],
  })
  assert.equal(
    (
      await f.request('GET', sidecar.DeliveryUrl.replace('/Stream.vtt', '/Stream.ass'), {
        headers: { Authorization: '' },
      })
    ).status,
    400,
  )

  const seriesId = await itemId(f, token, 'Series')
  const [episode] = (await f.json('GET', `/Shows/${seriesId}/Episodes`, { token })).body.Items
  const hls = await f.json('POST', `/Items/${episode.Id}/PlaybackInfo`, {
    token,
    body: { DeviceProfile: WEB_PROFILE, SubtitleStreamIndex: -1 },
  })
  assert.equal(hls.status, 200, hls.text)
  const source = hls.body.MediaSources[0]
  assert.equal(source.Id, episode.Id)
  assert.equal(
    source.TranscodingUrl,
    `/Videos/${episode.Id}/lantern/${hls.body.PlaySessionId}/master.m3u8?PlaySessionId=${hls.body.PlaySessionId}`,
  )
  const master = await f.request('GET', source.TranscodingUrl, { headers: { Authorization: '' } })
  assert.equal(master.status, 200)
  assert.match(await master.text(), /^#EXTM3U/)
  const embedded = source.MediaStreams.find((s: { Type: string }) => s.Type === 'Subtitle')
  const embeddedEvents = await f.json(
    'GET',
    embedded.DeliveryUrl.replace('/Stream.vtt', '/Stream.js'),
    {
      headers: { Authorization: '' },
    },
  )
  assert.equal(embeddedEvents.status, 200, embeddedEvents.text)
  assert.deepEqual(
    embeddedEvents.body.TrackEvents.map((e: { Text: string }) => e.Text),
    ['Embedded caption one', 'Embedded caption two'],
  )
  const probed = JSON.parse(
    execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=start_time:packet=pts_time,codec_type',
      '-of',
      'json',
      join(f.shows, 's01e01.mkv'),
    ]).toString(),
  )
  const sourceCaption =
    Number(
      probed.packets.find((p: { codec_type: string }) => p.codec_type === 'subtitle').pts_time,
    ) - Number(probed.format.start_time)
  assert.equal(
    embeddedEvents.body.TrackEvents[0].StartPositionTicks,
    Math.round(sourceCaption * 10_000_000),
  )

  const stop = await f.request(
    'DELETE',
    `/Videos/ActiveEncodings?deviceId=device-1&PlaySessionId=${new URL(source.TranscodingUrl, 'http://x').searchParams.get('PlaySessionId')}`,
    { token },
  )
  assert.equal(stop.status, 204)
  assert.equal(plays(f.store).size, 1)
  assert.equal((await f.request('POST', '/Sessions/Logout', { token })).status, 204)
  assert.equal((await f.request('GET', asJson, { headers: { Authorization: '' } })).status, 401)
  assert.equal(plays(f.store).size, 0)
})

test('an empty PlaySessionId binds only the one live play of that item on the reporting device', async (t) => {
  const f = await compatFixture(t)
  const m = await media(f)
  const token = (await f.login('alice', passwords.alice)).AccessToken
  const movieId = await itemId(f, token, 'Clip')
  const open = async (body: Record<string, unknown>) => {
    const info = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
      token,
      body: { DeviceProfile: WEB_PROFILE, ...body },
    })
    assert.equal(info.status, 200, info.text)
    return { id: info.body.PlaySessionId as string, source: info.body.MediaSources[0] }
  }
  const transcode = await open({ EnableDirectPlay: false })
  assert.ok(transcode.source.TranscodingUrl)
  const direct = await open({})
  assert.equal(direct.source.SupportsDirectPlay, true)
  assert.equal(plays(f.store).size, 2)
  const web = { PlaySessionId: '', ItemId: movieId, PositionTicks: 30_000_000 }
  const ambiguous = await report(f, token, '/Progress', web)
  assert.equal(ambiguous.status, 409)
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM progress WHERE profile_id=? AND item_id=?',
      f.aliceOwner,
      m.movie,
    )!.n,
    0,
  )

  const replacement = await open({})
  assert.equal(plays(f.store).has(direct.id), false)
  assert.equal(plays(f.store).has(transcode.id), true)
  assert.equal(
    (
      await f.request('GET', direct.source.DirectStreamUrl, {
        headers: { Authorization: '', Range: 'bytes=0-1' },
      })
    ).status,
    401,
  )
  assert.equal((await report(f, token, '/Progress', web)).status, 409)
  assert.equal(
    (
      await f.request(
        'DELETE',
        `/Videos/ActiveEncodings?deviceId=device-1&PlaySessionId=${transcode.id}`,
        { token },
      )
    ).status,
    204,
  )
  assert.equal((await report(f, token, '/Progress', web)).status, 204)
  assert.equal(
    f.store.one('SELECT session_key FROM viewing_sessions WHERE profile_id=?', f.aliceOwner)!
      .session_key,
    `jellyfin:${replacement.id}`,
  )
  assert.equal(
    (await report(f, token, '/Stopped', { ...web, PlaySessionId: undefined })).status,
    204,
  )
  assert.equal(plays(f.store).size, 0)
  assert.equal((await report(f, token, '/Stopped', web)).status, 404)
})

test('a play whose native session ended does not make an empty PlaySessionId ambiguous', async (t) => {
  const f = await compatFixture(t)
  const m = await media(f)
  const token = (await f.login('alice', passwords.alice)).AccessToken
  const movieId = await itemId(f, token, 'Clip')
  const realNow = Date.now
  t.after(() => {
    Date.now = realNow
  })
  const abandoned = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
    token,
    body: { DeviceProfile: WEB_PROFILE, EnableDirectPlay: false },
  })
  assert.equal(abandoned.status, 200, abandoned.text)
  Date.now = () => realNow() + 31 * 60_000
  const direct = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
    token,
    body: { DeviceProfile: WEB_PROFILE },
  })
  assert.equal(direct.status, 200, direct.text)
  assert.equal(direct.body.MediaSources[0].SupportsDirectPlay, true)
  const web = { PlaySessionId: '', ItemId: movieId, PositionTicks: 40_000_000 }
  assert.equal((await report(f, token, '/Progress', web)).status, 204)
  assert.equal(plays(f.store).has(abandoned.body.PlaySessionId), false)
  assert.equal(
    f.store.one('SELECT session_key FROM viewing_sessions WHERE profile_id=?', f.aliceOwner)!
      .session_key,
    `jellyfin:${direct.body.PlaySessionId}`,
  )
  assert.equal(
    f.store.one(
      'SELECT position FROM progress WHERE profile_id=? AND item_id=?',
      f.aliceOwner,
      m.movie,
    )!.position,
    4,
  )
})

test('the file media-source id accepted by PlaybackInfo also opens its stream and captions', async (t) => {
  const f = await compatFixture(t)
  const m = await media(f)
  const token = (await f.login('alice', passwords.alice)).AccessToken
  const movieId = await itemId(f, token, 'Clip')
  const ids = new CompatIds(f.store, compatConfig(f.store)!)
  const fileSource = ids.id('media-source', m.movieFile.fileId)
  assert.notEqual(fileSource, movieId)
  const info = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
    token,
    body: { DeviceProfile: WEB_PROFILE, MediaSourceId: fileSource },
  })
  assert.equal(info.status, 200, info.text)
  const session = info.body.PlaySessionId
  const stream = (source: string) =>
    f.request(
      'GET',
      `/Videos/${movieId}/stream?Static=true&MediaSourceId=${source}&PlaySessionId=${session}`,
      { headers: { Authorization: '', Range: 'bytes=0-1' } },
    )
  for (const source of [movieId, fileSource]) {
    const response = await stream(source)
    assert.equal(response.status, 206, source)
    await response.arrayBuffer()
  }
  const other = f.addTitle({ name: 'Other', kind: 'movie' })
  const otherFile = await f.addFile({ titleId: other, library: 'movies', name: 'other.mp4' })
  for (const source of [ids.id('media-source', otherFile.fileId), ids.id('movie', other)])
    assert.equal((await stream(source)).status, 404, source)
  const caption = info.body.MediaSources[0].MediaStreams.find(
    (s: { Type: string; IsExternal: boolean }) => s.Type === 'Subtitle' && s.IsExternal,
  )
  for (const source of [movieId, fileSource]) {
    const response = await f.request(
      'GET',
      caption.DeliveryUrl.replace(`/${movieId}/${movieId}/`, `/${movieId}/${source}/`),
      { headers: { Authorization: '' } },
    )
    assert.equal(response.status, 200, source)
    assert.match(await response.text(), /Sidecar caption/)
  }
  assert.equal(
    (
      await f.request(
        'GET',
        caption.DeliveryUrl.replace(
          `/${movieId}/${movieId}/`,
          `/${movieId}/${ids.id('media-source', otherFile.fileId)}/`,
        ),
        { headers: { Authorization: '' } },
      )
    ).status,
    404,
  )
})
