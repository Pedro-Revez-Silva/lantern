import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { compatFixture, passwords } from './helpers/jellyfin-compat-fixture.ts'
import { versionVideo } from './helpers/media-versions.ts'
import { combinedFixture, register, RANGE_A, seg } from './helpers/combined-episodes.ts'
import { partsFixture, type PartsFixture } from './helpers/episode-parts.ts'
import { partsVideo } from './helpers/episode-parts.ts'
import { upgradeFixture, reviewAndConfirm, work } from './helpers/acquisition-upgrades.ts'
import { writeScope } from '../src/server/library-access.ts'
import { plays } from '../src/server/jellyfin-compat/playback.ts'
import { active, saveProgress } from '../src/server/domain.ts'
import { saveVersionProgress } from '../src/server/media-versions.ts'
import { digest } from '../src/server/store.ts'
import {
  DIRECT_AND_HLS_PROFILE,
  DIRECT_ONLY_PROFILE,
  HLS_ONLY_PROFILE,
  TICKS,
  compatClient,
  extinfTotal,
  levelPlaylist,
  playbackInfo,
  report,
  sha256Bytes,
  sha256File,
} from './helpers/jellyfin-client-versions.ts'

const seconds = (ticks: number) => ticks / TICKS
const rows = (store: { all: (sql: string) => object[] }, sql: string) =>
  store.all(sql).map((row) => ({ ...row }))

async function seriesEpisodes(
  client: ReturnType<typeof compatClient>,
  token: string,
  name: string,
) {
  const series = await client.json(
    'GET',
    `/Items?Recursive=true&IncludeItemTypes=Series&SearchTerm=${encodeURIComponent(name)}`,
    { token },
  )
  assert.equal(series.status, 200, series.text)
  const seriesId = series.body.Items[0].Id as string
  const episodes = await client.json('GET', `/Shows/${seriesId}/Episodes?Fields=MediaSources`, {
    token,
  })
  assert.equal(episodes.status, 200, episodes.text)
  return episodes.body.Items as any[]
}

test('a movie with two versions lists both, opens the chosen MediaSourceId and keeps each version’s progress', async (t) => {
  const f = await compatFixture(t)
  const movie = f.addTitle({ name: 'Two Cuts', kind: 'movie', year: 2024 })
  const theatrical = await versionVideo(join(f.movies, 'Two Cuts (2024) - Theatrical.mp4'), {
    seconds: 8,
  })
  const extended = await versionVideo(join(f.movies, 'Two Cuts (2024) - Extended.mp4'), {
    seconds: 12,
    size: '320x180',
  })
  const first = await f.addFile({
    titleId: movie,
    library: 'movies',
    name: 'theatrical',
    path: theatrical,
    duration: 8,
    resolution: '90p',
  })
  const second = await f.addFile({
    titleId: movie,
    library: 'movies',
    name: 'extended',
    path: extended,
    duration: 12,
    resolution: '180p',
  })
  const missing = await f.addFile({
    titleId: movie,
    library: 'movies',
    name: 'gone.mp4',
    duration: 30,
  })
  f.store.run('UPDATE files SET present=0 WHERE id=?', missing.fileId)
  const client = compatClient(f.store)
  const token = await client.login('alice', passwords.alice)
  const listed = await client.json('GET', `/Items?Recursive=true&SearchTerm=Two%20Cuts`, { token })
  const itemId = listed.body.Items[0].Id as string
  const detail = await client.json('GET', `/Items/${itemId}?Fields=MediaSources`, { token })
  assert.equal(detail.status, 200, detail.text)
  const sources = detail.body.MediaSources as any[]
  assert.equal(sources.length, 2, JSON.stringify(sources))
  assert.equal(sources[0].Id, itemId)
  assert.deepEqual(
    sources.map((s) => Math.round(seconds(s.RunTimeTicks))),
    [8, 12],
  )
  const extendedId = sources[1].Id as string
  assert.notEqual(extendedId, itemId)
  assert.equal(
    (
      await playbackInfo(client, token, itemId, {
        MediaSourceId: '0'.repeat(32),
        DeviceProfile: DIRECT_AND_HLS_PROFILE,
      })
    ).status,
    400,
  )
  const opened = await playbackInfo(client, token, itemId, {
    MediaSourceId: extendedId,
    DeviceProfile: DIRECT_AND_HLS_PROFILE,
  })
  assert.equal(opened.status, 200, opened.text)
  const source = opened.body.MediaSources[0]
  assert.equal(source.Id, extendedId)
  assert.equal(Math.round(seconds(source.RunTimeTicks)), 12)
  assert.equal(source.SupportsDirectPlay, true)
  const stream = await client.bytes(source.DirectStreamUrl, token)
  assert.equal(stream.status, 200)
  assert.equal(sha256Bytes(stream.bytes), await sha256File(extended))
  const session = opened.body.PlaySessionId as string
  assert.equal(
    (
      await report(client, token, '', {
        ItemId: itemId,
        PlaySessionId: session,
        MediaSourceId: extendedId,
        PositionTicks: 0,
      })
    ).status,
    204,
  )
  assert.equal(
    (
      await report(client, token, '/Progress', {
        ItemId: itemId,
        PlaySessionId: session,
        MediaSourceId: extendedId,
        PositionTicks: 3 * TICKS,
      })
    ).status,
    204,
  )
  assert.equal(
    (
      await report(client, token, '/Stopped', {
        ItemId: itemId,
        PlaySessionId: session,
        MediaSourceId: extendedId,
        PositionTicks: 5 * TICKS,
      })
    ).status,
    204,
  )
  assert.deepEqual(
    rows(
      f.store,
      'SELECT file_id,position,duration,completed FROM media_version_progress ORDER BY file_id',
    ),
    [{ file_id: second.fileId, position: 5, duration: 12, completed: 0 }],
  )
  assert.equal(
    Number(f.store.one('SELECT position FROM progress WHERE item_id=?', movie)!.position),
    5,
  )
  const after = await client.json('GET', `/Items/${itemId}?Fields=MediaSources`, { token })
  assert.equal(after.body.UserData.PlaybackPositionTicks, 5 * TICKS)
  assert.deepEqual(
    after.body.MediaSources.map((s: any) => [s.Id, Math.round(seconds(s.RunTimeTicks))]),
    [
      [itemId, 12],
      [sources[0].Id === itemId ? after.body.MediaSources[1].Id : sources[0].Id, 8],
    ],
  )
  const theatricalId = after.body.MediaSources[1].Id as string
  const resumed = await playbackInfo(client, token, itemId, {
    DeviceProfile: DIRECT_AND_HLS_PROFILE,
  })
  assert.equal(resumed.status, 200, resumed.text)
  assert.equal(Math.round(seconds(resumed.body.MediaSources[0].RunTimeTicks)), 12)
  const other = await playbackInfo(client, token, itemId, {
    MediaSourceId: theatricalId,
    DeviceProfile: DIRECT_AND_HLS_PROFILE,
  })
  assert.equal(other.status, 200, other.text)
  const otherStream = await client.bytes(other.body.MediaSources[0].DirectStreamUrl, token)
  assert.equal(sha256Bytes(otherStream.bytes), await sha256File(theatrical))
  assert.equal(
    (
      await report(client, token, '/Stopped', {
        ItemId: itemId,
        PlaySessionId: other.body.PlaySessionId,
        MediaSourceId: theatricalId,
        PositionTicks: 2 * TICKS,
      })
    ).status,
    204,
  )
  assert.deepEqual(
    rows(f.store, 'SELECT file_id,position FROM media_version_progress ORDER BY position'),
    [
      { file_id: first.fileId, position: 2 },
      { file_id: second.fileId, position: 5 },
    ],
  )
  const missingId = (
    await client.json('GET', `/Items/${itemId}?Fields=MediaSources`, { token })
  ).body.MediaSources.map((s: any) => s.Id)
  assert.equal(missingId.length, 2)
})

test('an episode played from a reviewed range opens only that range in Auto and saves episode-relative progress', async (t) => {
  const f = await combinedFixture(t)
  const { receipt } = await register(f)
  const segmentId = seg(receipt, 'show-e1')
  saveProgress(f.store, f.owner(), 'show', 'show-e1', 7, 30, false)
  const client = compatClient(f.store)
  const token = await client.login('combined-admin', 'public-combined-fixture')
  const episodes = await seriesEpisodes(client, token, 'Show')
  assert.equal(
    episodes.find((e) => e.Name === 'Pilot').UserData.PlaybackPositionTicks,
    0,
    'a version-unaware position is never adopted as the range’s resume',
  )
  assert.equal(
    (await f.json<any>('GET', 'media-versions/show?episode=show-e1')).versions[0].resume.basis,
    'none',
  )
  const pilot = episodes.find((e) => e.Name === 'Pilot')
  assert.ok(pilot, JSON.stringify(episodes.map((e) => e.Name)))
  const rangeLength = RANGE_A.end - RANGE_A.start
  assert.ok(Math.abs(seconds(pilot.RunTimeTicks) - rangeLength) < 0.5, String(pilot.RunTimeTicks))
  assert.equal(pilot.MediaSources.length, 1, JSON.stringify(pilot.MediaSources))
  assert.equal(pilot.MediaSources[0].SupportsDirectPlay, false)
  assert.equal(pilot.MediaSources[0].SupportsTranscoding, true)
  const before = f.count('media_claims')
  const direct = await playbackInfo(client, token, pilot.Id, { DeviceProfile: DIRECT_ONLY_PROFILE })
  assert.equal(direct.status, 200, direct.text)
  assert.equal(direct.body.ErrorCode, 'NoCompatibleStream')
  assert.equal(f.count('media_claims'), before)
  const opened = await playbackInfo(client, token, pilot.Id, { DeviceProfile: HLS_ONLY_PROFILE })
  assert.equal(opened.status, 200, opened.text)
  const source = opened.body.MediaSources[0]
  assert.equal(source.SupportsDirectPlay, false)
  assert.ok(Math.abs(seconds(source.RunTimeTicks) - rangeLength) < 0.5)
  const { level } = await levelPlaylist(client, token, source.TranscodingUrl)
  assert.ok(Math.abs(extinfTotal(level) - rangeLength) < 0.6, level)
  const sidecars = source.MediaStreams.filter((m: any) => m.Type === 'Subtitle' && m.IsExternal)
  assert.ok(sidecars.length >= 1, JSON.stringify(source.MediaStreams))
  const captions = await client.bytes(
    sidecars[0].DeliveryUrl.replace('Stream.vtt', 'Stream.js'),
    token,
  )
  assert.equal(captions.status, 200, captions.bytes.toString())
  const events = JSON.parse(captions.bytes.toString()).TrackEvents as any[]
  assert.ok(events.length >= 1, captions.bytes.toString())
  for (const event of events) {
    assert.ok(event.StartPositionTicks >= 0, JSON.stringify(event))
    assert.ok(seconds(event.EndPositionTicks) <= rangeLength + 0.5, JSON.stringify(event))
  }
  const session = opened.body.PlaySessionId as string
  assert.equal(
    (
      await report(client, token, '/Progress', {
        ItemId: pilot.Id,
        PlaySessionId: session,
        PositionTicks: 5 * TICKS,
      })
    ).status,
    204,
  )
  assert.deepEqual(
    rows(f.store, 'SELECT segment_id,position,completed FROM episode_segment_progress'),
    [{ segment_id: segmentId, position: 5, completed: 0 }],
  )
  assert.equal(f.count('media_version_progress'), 0)
  assert.equal(
    (
      await report(client, token, '/Stopped', {
        ItemId: pilot.Id,
        PlaySessionId: session,
        PositionTicks: Math.round(rangeLength * TICKS),
      })
    ).status,
    204,
  )
  const ordinary = f.store.one(
    "SELECT position,duration,completed FROM progress WHERE item_id='show-e1'",
  )!
  assert.equal(ordinary.completed, 1)
  assert.ok(Math.abs(Number(ordinary.duration) - rangeLength) < 0.5)
  const versions = await f.json<any>('GET', 'media-versions/show?episode=show-e1')
  assert.equal(versions.versions[0].resume.basis, 'version')
  assert.equal(versions.versions[0].resume.completed, true)
})

async function joined(f: PartsFixture) {
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames: 48,
    rate: '24',
    base: 0,
    size: '320x240',
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 48,
    rate: '24',
    base: 2000,
    size: '320x240',
  })
  await f.rescan()
  const rows = [a, b].map((v) => f.episodeOf(v.path))
  await f.register(
    rows[0].title_id,
    rows[0].episode_id,
    rows.map((r) => r.id),
    { audio: [{ members: [1, 1] }] },
  )
  const version = (await f.versions(rows[0].title_id, rows[0].episode_id)).versions[0]
  return { rows, version, titleId: rows[0].title_id, episodeId: rows[0].episode_id }
}

test('a joined episode plays as one Auto source and saves its progress against the joined version', async (t) => {
  const f = await partsFixture(t)
  const j = await joined(f)
  const client = compatClient(f.store)
  const token = await client.login('binding-owner/Owner', 'public-binding-fixture')
  const episodes = await seriesEpisodes(client, token, 'Gamma')
  const episode = episodes.find((e) => e.IndexNumber === 3)
  assert.ok(episode, JSON.stringify(episodes.map((e) => [e.Name, e.IndexNumber])))
  assert.ok(Math.abs(seconds(episode.RunTimeTicks) - j.version.duration) < 0.5)
  assert.equal(episode.MediaSources.length, 1, JSON.stringify(episode.MediaSources))
  assert.equal(episode.MediaSources[0].SupportsDirectPlay, false)
  const opened = await playbackInfo(client, token, episode.Id, {
    DeviceProfile: DIRECT_AND_HLS_PROFILE,
  })
  assert.equal(opened.status, 200, opened.text)
  const source = opened.body.MediaSources[0]
  assert.equal(source.SupportsDirectPlay, false)
  assert.ok(source.TranscodingUrl, opened.text)
  const { level } = await levelPlaylist(client, token, source.TranscodingUrl)
  assert.ok(Math.abs(extinfTotal(level) - j.version.duration) < 0.6, level)
  const session = opened.body.PlaySessionId as string
  assert.equal(
    (
      await report(client, token, '/Progress', {
        ItemId: episode.Id,
        PlaySessionId: session,
        PositionTicks: 2.5 * TICKS,
      })
    ).status,
    204,
  )
  assert.deepEqual(rows(f.store, 'SELECT set_id,position,completed FROM episode_part_progress'), [
    { set_id: j.version.partsId, position: 2.5, completed: 0 },
  ])
  assert.equal(rows(f.store, 'SELECT * FROM media_version_progress').length, 0)
  assert.equal(
    (
      await report(client, token, '/Stopped', {
        ItemId: episode.Id,
        PlaySessionId: session,
        PositionTicks: 3 * TICKS,
      })
    ).status,
    204,
  )
  const versions = await f.versions(j.titleId, j.episodeId)
  assert.equal(versions.versions[0].resume.position, 3)
  assert.equal(versions.versions[0].resume.basis, 'version')
})

test('after a reviewed upgrade the former and new defaults are separate sources with separate progress', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('alpha', 'Alpha', 2026, { size: '1280x720', seconds: 2 })
  const username = f.store.one('SELECT username FROM accounts WHERE id=?', f.account)!
    .username as string
  const client = compatClient(f.store)
  const token = await client.login(username, 'fixture-upgrade-pass')
  const listed = await client.json('GET', '/Items?Recursive=true&SearchTerm=Alpha', { token })
  const itemId = listed.body.Items[0].Id as string
  const first = await playbackInfo(client, token, itemId, { DeviceProfile: DIRECT_AND_HLS_PROFILE })
  assert.equal(first.status, 200, first.text)
  assert.equal(
    (
      await report(client, token, '/Stopped', {
        ItemId: itemId,
        PlaySessionId: first.body.PlaySessionId,
        PositionTicks: 1 * TICKS,
      })
    ).status,
    204,
  )
  f.offer('Alpha 2026 English 1080p')
  await reviewAndConfirm(f, 'alpha')
  f.enableAutomation()
  await work(f.store, 3)
  await f.finish(f.state.torrents.at(-1)!, { size: '1920x1080', seconds: 4, color: 'blue' })
  await work(f.store, 3)
  assert.equal(rows(f.store, 'SELECT * FROM media_default_promotions').length, 1)
  const detail = await client.json('GET', `/Items/${itemId}?Fields=MediaSources`, { token })
  assert.equal(detail.status, 200, detail.text)
  assert.deepEqual(
    detail.body.MediaSources.map((s: any) => Math.round(seconds(s.RunTimeTicks))),
    [2, 4],
  )
  assert.equal(detail.body.MediaSources[0].Id, itemId)
  assert.equal(detail.body.UserData.PlaybackPositionTicks, 1 * TICKS)
  const upgradedId = detail.body.MediaSources[1].Id as string
  const resumed = await playbackInfo(client, token, itemId, {
    DeviceProfile: DIRECT_AND_HLS_PROFILE,
  })
  assert.equal(resumed.status, 200, resumed.text)
  assert.equal(Math.round(seconds(resumed.body.MediaSources[0].RunTimeTicks)), 2)
  const upgraded = await playbackInfo(client, token, itemId, {
    MediaSourceId: upgradedId,
    DeviceProfile: DIRECT_AND_HLS_PROFILE,
  })
  assert.equal(upgraded.status, 200, upgraded.text)
  assert.equal(Math.round(seconds(upgraded.body.MediaSources[0].RunTimeTicks)), 4)
  assert.equal(
    (
      await report(client, token, '/Progress', {
        ItemId: itemId,
        PlaySessionId: upgraded.body.PlaySessionId,
        MediaSourceId: upgradedId,
        PositionTicks: 3 * TICKS,
      })
    ).status,
    204,
  )
  const versions = (await f.call('media-versions/alpha')).json as any
  const byDuration = new Map(versions.versions.map((v: any) => [Math.round(v.duration), v.resume]))
  assert.equal((byDuration.get(2) as any).position, 1)
  assert.equal((byDuration.get(4) as any).position, 3)
  assert.equal((byDuration.get(4) as any).basis, 'version')
})

test('a version outside the profile’s libraries is never listed, resolved or opened', async (t) => {
  const f = await compatFixture(t)
  const movie = f.addTitle({ name: 'Scoped Cut', kind: 'movie', year: 2024 })
  const visible = await versionVideo(join(f.movies, 'Scoped Cut (2024).mp4'), { seconds: 6 })
  const hidden = await versionVideo(join(f.shows, 'Scoped Cut (2024) - Other.mp4'), {
    seconds: 9,
  })
  await f.addFile({ titleId: movie, library: 'movies', name: 'a', path: visible, duration: 6 })
  await f.addFile({
    titleId: movie,
    library: 'shows',
    name: 'b',
    path: hidden,
    duration: 9,
  })
  writeScope(f.store, {
    subject: 'profile',
    subjectId: f.bobOwner,
    libraries: ['movies'],
    origin: 'native',
    sourceRef: null,
    actorId: null,
    at: Date.now(),
  })
  const admin = compatClient(f.store, 'admin-tv')
  const adminToken = await admin.login('alice', passwords.alice)
  const listed = await admin.json('GET', '/Items?Recursive=true&SearchTerm=Scoped', {
    token: adminToken,
  })
  const itemId = listed.body.Items[0].Id as string
  const all = await admin.json('GET', `/Items/${itemId}?Fields=MediaSources`, { token: adminToken })
  assert.equal(all.body.MediaSources.length, 2)
  const hiddenId = all.body.MediaSources.find((s: any) => Math.round(seconds(s.RunTimeTicks)) === 9)
    .Id as string
  const asVersion = await admin.json('GET', `/Items/${hiddenId}`, { token: adminToken })
  assert.deepEqual(
    [asVersion.body.Id, asVersion.body.Name, asVersion.body.MediaSources[0].Id],
    [hiddenId, 'Scoped Cut', hiddenId],
  )
  const scoped = compatClient(f.store, 'scoped-tv')
  const token = await scoped.login('bob', passwords.bob)
  const seen = await scoped.json('GET', `/Items/${itemId}?Fields=MediaSources`, { token })
  assert.deepEqual(
    seen.body.MediaSources.map((s: any) => Math.round(seconds(s.RunTimeTicks))),
    [6],
  )
  assert.equal((await scoped.json('GET', `/Items/${hiddenId}`, { token })).status, 404)
  const refused = await playbackInfo(scoped, token, itemId, {
    MediaSourceId: hiddenId,
    DeviceProfile: DIRECT_AND_HLS_PROFILE,
  })
  assert.equal(refused.status, 400, refused.text)
  assert.equal(plays(f.store).size, 0)
})

test('reports bind only to the play that opened the version; foreign or stale sources write nothing', async (t) => {
  const f = await compatFixture(t)
  const movie = f.addTitle({ name: 'Report Cuts', kind: 'movie', year: 2024 })
  const a = await versionVideo(join(f.movies, 'Report Cuts (2024) - A.mp4'), { seconds: 6 })
  const b = await versionVideo(join(f.movies, 'Report Cuts (2024) - B.mp4'), { seconds: 9 })
  await f.addFile({ titleId: movie, library: 'movies', name: 'a', path: a, duration: 6 })
  await f.addFile({ titleId: movie, library: 'movies', name: 'b', path: b, duration: 9 })
  const client = compatClient(f.store)
  const token = await client.login('alice', passwords.alice)
  const listed = await client.json('GET', '/Items?Recursive=true&SearchTerm=Report', { token })
  const itemId = listed.body.Items[0].Id as string
  const detail = await client.json('GET', `/Items/${itemId}?Fields=MediaSources`, { token })
  const [firstId, secondId] = detail.body.MediaSources.map((s: any) => s.Id as string)
  const hls = await playbackInfo(client, token, itemId, {
    MediaSourceId: secondId,
    DeviceProfile: HLS_ONLY_PROFILE,
  })
  const direct = await playbackInfo(client, token, itemId, {
    MediaSourceId: firstId,
    DeviceProfile: DIRECT_AND_HLS_PROFILE,
  })
  assert.equal(direct.status, 200, direct.text)
  assert.equal(hls.status, 200, hls.text)
  assert.ok(hls.body.MediaSources[0].TranscodingUrl)
  const ambiguous = await report(client, token, '/Progress', {
    ItemId: itemId,
    PlaySessionId: '',
    PositionTicks: 2 * TICKS,
  })
  assert.equal(ambiguous.status, 409, ambiguous.text)
  const mismatched = await report(client, token, '/Progress', {
    ItemId: itemId,
    PlaySessionId: direct.body.PlaySessionId,
    MediaSourceId: secondId,
    PositionTicks: 2 * TICKS,
  })
  assert.equal(mismatched.status, 400, mismatched.text)
  assert.equal(rows(f.store, 'SELECT * FROM progress').length, 0)
  const named = await report(client, token, '/Progress', {
    ItemId: itemId,
    PlaySessionId: '',
    MediaSourceId: secondId,
    PositionTicks: 4 * TICKS,
  })
  assert.equal(named.status, 204, named.text)
  assert.deepEqual(rows(f.store, 'SELECT duration,position FROM media_version_progress'), [
    { duration: 9, position: 4 },
  ])
  const stream = await client.bytes(
    `/Videos/${itemId}/stream?Static=true&mediaSourceId=${firstId}`,
    token,
  )
  assert.equal(stream.status, 200)
  assert.equal(sha256Bytes(stream.bytes), await sha256File(a))
  const otherDevice = compatClient(f.store, 'other-tv')
  const otherToken = await otherDevice.login('alice', passwords.alice)
  const foreign = await report(otherDevice, otherToken, '/Stopped', {
    ItemId: itemId,
    PlaySessionId: hls.body.PlaySessionId,
    PositionTicks: 8 * TICKS,
  })
  assert.equal(foreign.status, 404, foreign.text)
  assert.equal(
    (
      await report(client, token, '/Stopped', {
        ItemId: itemId,
        PlaySessionId: hls.body.PlaySessionId,
        PositionTicks: 5 * TICKS,
      })
    ).status,
    204,
  )
  const stale = await report(client, token, '/Stopped', {
    ItemId: itemId,
    PlaySessionId: hls.body.PlaySessionId,
    PositionTicks: 8 * TICKS,
  })
  assert.equal(stale.status, 404, stale.text)
  assert.deepEqual(rows(f.store, 'SELECT duration,position FROM media_version_progress'), [
    { duration: 9, position: 5 },
  ])
})

test('a version item reports that version’s own runtime and resume point, not the selected one’s', async (t) => {
  const f = await compatFixture(t)
  const movie = f.addTitle({ name: 'Different Cuts', kind: 'movie' })
  f.store.run('UPDATE titles SET duration=100 WHERE id=?', movie)
  const files = {
    short: await f.addFile({ titleId: movie, library: 'movies', name: 'short.mp4', duration: 100 }),
    long: await f.addFile({ titleId: movie, library: 'movies', name: 'long.mp4', duration: 200 }),
    unknown: await f.addFile({
      titleId: movie,
      library: 'movies',
      name: 'unknown.mp4',
      duration: 0,
    }),
  }
  const token = (await f.login('alice', passwords.alice)).AccessToken
  const profile = active(f.store, digest(token))
  const save = (file: keyof typeof files, position: number, duration: number, completed = false) =>
    saveVersionProgress(f.store, profile, movie, {
      itemId: movie,
      fileId: files[file].fileId,
      position,
      duration,
      completed,
    })
  save('long', 80, 200)
  save('unknown', 50, 120)
  save('short', 20, 100)
  const itemId = (await f.json('GET', '/Items?Recursive=true&IncludeItemTypes=Movie', { token }))
    .body.Items[0].Id as string
  const detail = await f.json('GET', `/Items/${itemId}?Fields=MediaSources`, { token })
  assert.equal(seconds(detail.body.UserData.PlaybackPositionTicks), 20)
  const sourceId = (runtime: number | undefined) =>
    detail.body.MediaSources.find((s: any) =>
      runtime === undefined ? s.RunTimeTicks === undefined : seconds(s.RunTimeTicks) === runtime,
    ).Id as string
  const longId = sourceId(200)
  const unknownId = sourceId(undefined)
  const read = async (id: string) => {
    const version = await f.json('GET', `/Items/${id}`, { token })
    assert.equal(version.status, 200, version.text)
    return {
      id: version.body.Id,
      runtime: version.body.RunTimeTicks,
      position: seconds(version.body.UserData.PlaybackPositionTicks),
      percentage: version.body.UserData.PlayedPercentage,
      userDataItem: version.body.UserData.ItemId,
      firstSource: [version.body.MediaSources[0].Id, version.body.MediaSources[0].RunTimeTicks],
    }
  }
  assert.deepEqual(await read(longId), {
    id: longId,
    runtime: 200 * TICKS,
    position: 80,
    percentage: 40,
    userDataItem: longId,
    firstSource: [longId, 200 * TICKS],
  })
  assert.deepEqual(await read(unknownId), {
    id: unknownId,
    runtime: undefined,
    position: 50,
    percentage: undefined,
    userDataItem: unknownId,
    firstSource: [unknownId, undefined],
  })
  save('long', 200, 200, true)
  save('short', 20, 100)
  assert.deepEqual(await read(longId), {
    id: longId,
    runtime: 200 * TICKS,
    position: 0,
    percentage: undefined,
    userDataItem: longId,
    firstSource: [longId, 200 * TICKS],
  })
})
