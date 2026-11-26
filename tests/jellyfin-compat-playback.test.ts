import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { digest, id } from '../src/server/store.ts'
import { active } from '../src/server/domain.ts'
import { stopPlayback } from '../src/server/playback.ts'
import { plays } from '../src/server/jellyfin-compat/playback.ts'
import { compatFixture, passwords, type Fixture } from './helpers/jellyfin-compat-fixture.ts'
import { h264Movie, hevcEpisodeWithCaptions, sidecarVtt } from './helpers/jellyfin-compat-media.ts'

const BROWSER_PROFILE = {
  DirectPlayProfiles: [
    { Container: 'mp4,m4v', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac,mp3' },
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

function noUpstream(t: { after: (fn: () => void) => void }) {
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    calls++
    throw new Error('upstream Jellyfin is stopped')
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = original
  })
  return () => calls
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
  return { movie, movieFile, moviePath, show, episode }
}

async function itemId(f: Fixture, token: string, name: string) {
  const items = (
    await f.json('GET', `/Items?Recursive=true&SearchTerm=${encodeURIComponent(name)}`, { token })
  ).body.Items
  return items[0].Id as string
}

test('direct play: browse, ranges, seek, sidecar captions, progress, resume, stop and cleanup', async (t) => {
  const upstream = noUpstream(t)
  const f = await compatFixture(t, { storeOptions: { jellyfinUrl: 'http://127.0.0.1:9' } })
  const m = await media(f)
  const alice = await f.login('alice', passwords.alice)
  const token = alice.AccessToken
  const movieId = await itemId(f, token, 'Clip')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
  const info = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
    token,
    body: { UserId: alice.User.Id, DeviceProfile: BROWSER_PROFILE, StartTimeTicks: 0 },
  })
  assert.equal(info.status, 200, info.text)
  const source = info.body.MediaSources[0]
  assert.equal(source.SupportsDirectPlay, true)
  assert.equal(source.Container, 'mp4')
  assert.equal(source.TranscodingUrl, undefined)
  assert.equal(source.Path, undefined)
  assert.equal(JSON.stringify(info.body).includes(f.root), false)
  const video = source.MediaStreams.find((s: { Type: string }) => s.Type === 'Video')
  assert.deepEqual([video.Codec, video.Width, video.Height], ['h264', 320, 240])
  assert.equal(source.MediaStreams.find((s: { Type: string }) => s.Type === 'Audio').Codec, 'aac')
  const caption = source.MediaStreams.find(
    (s: { Type: string; IsExternal: boolean }) => s.Type === 'Subtitle' && s.IsExternal,
  )
  assert.equal(caption.DeliveryMethod, 'External')
  const playSession = info.body.PlaySessionId
  assert.match(playSession, /^[a-f0-9]{32}$/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)

  const range = await f.request('GET', `${source.DirectStreamUrl}`, {
    headers: { Authorization: '', Range: 'bytes=0-99' },
  })
  assert.equal(range.status, 206)
  assert.match(range.headers.get('Content-Range')!, /^bytes 0-99\/\d+$/)
  assert.equal((await range.arrayBuffer()).byteLength, 100)
  const total = Number(range.headers.get('Content-Range')!.split('/')[1])
  const seek = await f.request('GET', `${source.DirectStreamUrl}`, {
    headers: { Authorization: '', Range: `bytes=${Math.floor(total / 2)}-` },
  })
  assert.equal(seek.status, 206)
  assert.equal((await seek.arrayBuffer()).byteLength, total - Math.floor(total / 2))
  const byToken = await f.request(
    'GET',
    `/Videos/${movieId}/stream.mp4?Static=true&MediaSourceId=${source.Id}&api_key=${token}`,
    {
      headers: { Authorization: '', Range: 'bytes=0-9' },
    },
  )
  assert.equal(byToken.status, 206)
  await byToken.arrayBuffer()

  const vtt = await f.request('GET', caption.DeliveryUrl, { headers: { Authorization: '' } })
  assert.equal(vtt.status, 200)
  assert.match(await vtt.text(), /^WEBVTT[\s\S]*Sidecar caption/)
  assert.equal(
    (
      await f.request('GET', caption.DeliveryUrl.replace('Stream.vtt', 'Stream.srt'), {
        headers: { Authorization: '' },
      })
    ).status,
    400,
  )

  assert.equal(
    (
      await f.request('POST', '/Sessions/Playing', {
        token,
        body: { ItemId: movieId, PlaySessionId: playSession, PositionTicks: 0 },
      })
    ).status,
    204,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
  assert.equal(
    (
      await f.request('POST', '/Sessions/Playing/Progress', {
        token,
        body: { ItemId: movieId, PlaySessionId: playSession, PositionTicks: 50_000_000 },
      })
    ).status,
    204,
  )
  const progress = f.store.one(
    'SELECT position,completed FROM progress WHERE profile_id=? AND item_id=?',
    f.aliceOwner,
    m.movie,
  )!
  assert.deepEqual([progress.position, progress.completed], [5, 0])
  assert.equal(
    f.store.one('SELECT session_key FROM viewing_sessions WHERE profile_id=?', f.aliceOwner)!
      .session_key,
    `jellyfin:${playSession}`,
  )

  const bob = await f.login('bob', passwords.bob, 'bob-tv')
  const wrong = await f.request('POST', '/Sessions/Playing/Progress', {
    token: bob.AccessToken,
    body: { ItemId: movieId, PlaySessionId: playSession, PositionTicks: 90_000_000 },
  })
  assert.equal(wrong.status, 404)
  assert.equal(
    (
      await f.request('GET', `${source.DirectStreamUrl}&api_key=${bob.AccessToken}`, {
        headers: { Authorization: '', Range: 'bytes=0-1' },
      })
    ).status,
    404,
  )
  assert.equal(
    f.store.one(
      'SELECT position FROM progress WHERE profile_id=? AND item_id=?',
      f.aliceOwner,
      m.movie,
    )!.position,
    5,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM progress WHERE profile_id=?', f.bobOwner)!.n, 0)
  const mismatched = await f.request('POST', '/Sessions/Playing/Progress', {
    token,
    body: {
      ItemId: 'ffffffffffffffffffffffffffffffff',
      PlaySessionId: playSession,
      PositionTicks: 70_000_000,
    },
  })
  assert.equal(mismatched.status, 400)

  const resume = await f.json('GET', '/UserItems/Resume', { token })
  assert.equal(resume.body.Items[0].Id, movieId)
  assert.equal(resume.body.Items[0].UserData.PlaybackPositionTicks, 50_000_000)
  assert.equal(
    (await f.request('POST', `/Sessions/Playing/Ping?playSessionId=${playSession}`, { token }))
      .status,
    204,
  )

  assert.equal(
    (
      await f.request('POST', '/Sessions/Playing/Stopped', {
        token,
        body: { ItemId: movieId, PlaySessionId: playSession, PositionTicks: 112_000_000 },
      })
    ).status,
    204,
  )
  const done = f.store.one(
    'SELECT position,completed FROM progress WHERE profile_id=? AND item_id=?',
    f.aliceOwner,
    m.movie,
  )!
  assert.equal(done.completed, 1)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM viewing_sessions WHERE profile_id=?', f.aliceOwner)!.n,
    1,
  )
  assert.equal(plays(f.store).size, 0)
  assert.equal(
    (
      await f.request('GET', source.DirectStreamUrl, {
        headers: { Authorization: '', Range: 'bytes=0-1' },
      })
    ).status,
    401,
  )
  assert.equal(
    (
      await f.request('POST', '/Sessions/Playing/Progress', {
        token,
        body: { ItemId: movieId, PlaySessionId: playSession, PositionTicks: 1 },
      })
    ).status,
    404,
  )
  assert.deepEqual((await f.json('GET', '/UserItems/Resume', { token })).body.Items, [])

  const again = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
    token,
    body: { DeviceProfile: BROWSER_PROFILE },
  })
  const url = again.body.MediaSources[0].DirectStreamUrl
  assert.equal(
    (await f.request('GET', url, { headers: { Authorization: '', Range: 'bytes=0-1' } })).status,
    206,
  )
  assert.equal((await f.request('POST', '/Sessions/Logout', { token })).status, 204)
  assert.equal(
    (await f.request('GET', url, { headers: { Authorization: '', Range: 'bytes=0-1' } })).status,
    401,
  )
  assert.equal(plays(f.store).size, 0)
  assert.equal(upstream(), 0)
})

test('HLS transcode: unsupported source codec, embedded captions, segments, seek and stop', async (t) => {
  const upstream = noUpstream(t)
  const f = await compatFixture(t)
  const m = await media(f)
  const alice = await f.login('alice', passwords.alice)
  const token = alice.AccessToken
  const seriesId = await itemId(f, token, 'Series')
  const [episode] = (await f.json('GET', `/Shows/${seriesId}/Episodes`, { token })).body.Items
  const info = await f.json('POST', `/Items/${episode.Id}/PlaybackInfo`, {
    token,
    body: { DeviceProfile: BROWSER_PROFILE, SubtitleStreamIndex: -1 },
  })
  assert.equal(info.status, 200, info.text)
  const source = info.body.MediaSources[0]
  assert.equal(source.SupportsDirectPlay, false)
  assert.equal(source.TranscodingSubProtocol, 'hls')
  assert.match(source.TranscodingUrl, /\/master\.m3u8\?PlaySessionId=[a-f0-9]{32}$/)
  assert.equal(
    new URL(source.TranscodingUrl, 'http://lantern.invalid').searchParams.get('PlaySessionId'),
    info.body.PlaySessionId,
  )
  const video = source.MediaStreams.find((s: { Type: string }) => s.Type === 'Video')
  assert.equal(video.Codec, 'hevc')
  const embedded = source.MediaStreams.find((s: { Type: string }) => s.Type === 'Subtitle')
  assert.deepEqual(
    [embedded.Codec, embedded.Language, embedded.DeliveryMethod],
    ['subrip', 'pt', 'External'],
  )

  const master = await f.request('GET', source.TranscodingUrl, { headers: { Authorization: '' } })
  assert.equal(master.status, 200)
  const masterText = await master.text()
  const levelPath = masterText.split('\n').find((line: string) => line.startsWith('level/'))!
  const base = source.TranscodingUrl.replace(/master\.m3u8\?.*$/, '')
  const level = await f.request('GET', `${base}${levelPath}`, { headers: { Authorization: '' } })
  assert.equal(level.status, 200)
  const levelText = await level.text()
  const segments = levelText.split('\n').filter((line: string) => line.startsWith('../segment/'))
  assert.ok(segments.length >= 2)
  const levelDir = `${base}${levelPath.split('?')[0].replace(/[^/]+$/, '')}`
  const resolveSegment = (relative: string) =>
    new URL(relative, `http://x${levelDir}`).pathname + '?' + relative.split('?')[1]
  for (const segment of [segments[0], segments.at(-1)!]) {
    const response = await f.request('GET', resolveSegment(segment), {
      headers: { Authorization: '' },
    })
    assert.equal(response.status, 200)
    const bytes = new Uint8Array(await response.arrayBuffer())
    assert.ok(bytes.length > 1000)
    assert.equal(bytes[0], 0x47)
  }
  const captions = await f.request('GET', embedded.DeliveryUrl, { headers: { Authorization: '' } })
  assert.equal(captions.status, 200)
  assert.match(await captions.text(), /Embedded caption one/)

  const kids = await f.login('alice/Kids', passwords.alice, 'kids-tv')
  assert.equal(
    (
      await f.request('GET', `${source.TranscodingUrl}&api_key=${kids.AccessToken}`, {
        headers: { Authorization: '' },
      })
    ).status,
    404,
  )
  await f.request('POST', '/Sessions/Playing', {
    token,
    body: { ItemId: episode.Id, PlaySessionId: info.body.PlaySessionId },
  })
  await f.request('POST', '/Sessions/Playing/Progress', {
    token,
    body: { ItemId: episode.Id, PlaySessionId: info.body.PlaySessionId, PositionTicks: 40_000_000 },
  })
  assert.equal(
    f.store.one(
      'SELECT position FROM progress WHERE profile_id=? AND item_id=?',
      f.aliceOwner,
      m.episode,
    )!.position,
    4,
  )
  const next = await f.json('GET', '/Shows/NextUp', { token })
  assert.equal(next.body.Items[0].Id, episode.Id)
  assert.equal(
    (
      await f.request(
        'DELETE',
        `/Videos/ActiveEncodings?deviceId=device-1&playSessionId=${info.body.PlaySessionId}`,
        { token },
      )
    ).status,
    204,
  )
  assert.equal(
    (await f.request('GET', source.TranscodingUrl, { headers: { Authorization: '' } })).status,
    401,
  )
  assert.equal(plays(f.store).size, 0)
  assert.equal(upstream(), 0)
})

test('device negotiation refuses incompatible clients, bad selections and stale files without leaking sessions', async (t) => {
  const f = await compatFixture(t)
  const m = await media(f)
  const { AccessToken: token } = await f.login('alice', passwords.alice)
  const seriesId = await itemId(f, token, 'Series')
  const [episode] = (await f.json('GET', `/Shows/${seriesId}/Episodes`, { token })).body.Items
  const none = await f.json('POST', `/Items/${episode.Id}/PlaybackInfo`, {
    token,
    body: {
      DeviceProfile: {
        DirectPlayProfiles: BROWSER_PROFILE.DirectPlayProfiles,
        TranscodingProfiles: [],
      },
    },
  })
  assert.deepEqual(
    [none.status, none.body.ErrorCode, none.body.MediaSources],
    [200, 'NoCompatibleStream', []],
  )
  assert.equal(plays(f.store).size, 0)
  const capable = await f.json('POST', `/Items/${episode.Id}/PlaybackInfo`, {
    token,
    body: {
      DeviceProfile: {
        DirectPlayProfiles: [
          { Container: 'mkv', VideoCodec: 'hevc,h264', AudioCodec: 'aac', Type: 'Video' },
        ],
      },
    },
  })
  assert.equal(capable.body.MediaSources[0].SupportsDirectPlay, true)
  const movieId = await itemId(f, token, 'Clip')
  assert.equal(
    (
      await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
        token,
        body: { AudioStreamIndex: 42 },
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
        token,
        body: { MediaSourceId: 'ffffffffffffffffffffffffffffffff' },
      })
    ).status,
    400,
  )
  assert.equal(plays(f.store).size, 1)
  await rm(m.moviePath)
  const stale = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, { token, body: {} })
  assert.ok(stale.status >= 400 && stale.status < 500, stale.text)
  assert.equal(plays(f.store).size, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM devices WHERE token=?', digest(token))!.n, 1)
})

test('ended native sessions refuse sidecars and final writes; malformed device profiles open nothing', async (t) => {
  const f = await compatFixture(t)
  await media(f)
  const { AccessToken: token } = await f.login('alice', passwords.alice)
  const movieId = await itemId(f, token, 'Clip')
  for (const profile of [
    { DirectPlayProfiles: {} },
    { TranscodingProfiles: [{ Container: 5 }] },
    { DirectPlayProfiles: ['mp4'] },
    'mp4',
  ]) {
    const refused = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
      token,
      body: { DeviceProfile: profile },
    })
    assert.equal(refused.status, 400, refused.text)
  }
  assert.equal(
    (
      await f.request('POST', '/Sessions/Capabilities/Full', {
        token,
        body: { DeviceProfile: { DirectPlayProfiles: 1 } },
      })
    ).status,
    400,
  )
  assert.equal(plays(f.store).size, 0)
  const info = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, {
    token,
    body: { DeviceProfile: BROWSER_PROFILE },
  })
  const source = info.body.MediaSources[0]
  const sidecar = source.MediaStreams.find((s: { IsExternal: boolean }) => s.IsExternal)
  assert.equal(
    (await f.request('GET', sidecar.DeliveryUrl, { headers: { Authorization: '' } })).status,
    200,
  )
  await f.request('POST', '/Sessions/Playing/Progress', {
    token,
    body: { ItemId: movieId, PlaySessionId: info.body.PlaySessionId, PositionTicks: 30_000_000 },
  })
  const device = digest(token)
  stopPlayback(f.store, active(f.store, device), device, info.body.PlaySessionId)
  assert.equal(plays(f.store).size, 1)
  assert.equal(
    (await f.request('GET', sidecar.DeliveryUrl, { headers: { Authorization: '' } })).status,
    404,
  )
  assert.equal(plays(f.store).size, 0)
  const again = await f.json('POST', `/Items/${movieId}/PlaybackInfo`, { token, body: {} })
  stopPlayback(f.store, active(f.store, device), device, again.body.PlaySessionId)
  const stale = await f.request('POST', '/Sessions/Playing/Stopped', {
    token,
    body: { ItemId: movieId, PlaySessionId: again.body.PlaySessionId, PositionTicks: 115_000_000 },
  })
  assert.equal(stale.status, 404)
  const progress = f.store.one(
    'SELECT position,completed FROM progress WHERE profile_id=?',
    f.aliceOwner,
  )!
  assert.deepEqual([progress.position, progress.completed], [3, 0])
  assert.equal(plays(f.store).size, 0)
})
