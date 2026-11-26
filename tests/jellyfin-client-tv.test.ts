import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { handleJellyfinRequest } from '../src/server/jellyfin-compat/router.ts'
import { compatFixture, passwords } from './helpers/jellyfin-compat-fixture.ts'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { h264Movie } from './helpers/jellyfin-compat-media.ts'
import { organisationFixture, migrateEveryone } from './helpers/jellyfin-organisation.ts'
import { JF, SERVER_ID as SOURCE_SERVER_ID } from './helpers/jellyfin-migration.ts'
import {
  DIRECT_AND_HLS_PROFILE,
  HLS_ONLY_PROFILE,
  compatClient,
  playbackInfo,
} from './helpers/jellyfin-client-versions.ts'
import { sdkContractProblems } from './helpers/jellyfin-client-sdk-contract.ts'

const BASE_DEVICE = '0f3c7d2a9b1e4c5d'
const forUser = (user: string) => createHash('sha1').update(`${BASE_DEVICE}+${user}`).digest('hex')

function androidTv(f: Awaited<ReturnType<typeof compatFixture>>) {
  return async (
    method: string,
    path: string,
    options: { deviceId: string; token?: string; body?: unknown },
  ) => {
    const headers = new Headers({
      Authorization: `MediaBrowser Client="Jellyfin+Android+TV", Device="AOSP+TV+on+x86", DeviceId="${options.deviceId}", Version="0.19.10"${options.token ? `, Token="${options.token}"` : ''}`,
    })
    if (options.body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await handleJellyfinRequest(
      f.store,
      new Request(`http://lantern.test${path}`, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      }),
      '',
    )
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null, text }
  }
}

test('Android TV 0.19.10 Quick Connect: initiated under a per-request device id, exchanged by the app', async (t) => {
  const f = await compatFixture(t)
  const tv = androidTv(f)
  const initiated = await tv('POST', '/QuickConnect/Initiate', { deviceId: forUser(randomUUID()) })
  assert.equal(initiated.status, 200, initiated.text)
  const { Secret: secret, Code: code } = initiated.body
  const early = await tv('POST', '/Users/AuthenticateWithQuickConnect', {
    deviceId: BASE_DEVICE,
    body: { Secret: secret },
  })
  assert.equal(early.status, 401, 'an unapproved request signs nobody in')
  const phone = await f.login('alice', passwords.alice, 'phone')
  const approved = await f.json('POST', `/QuickConnect/Authorize?code=${code}`, {
    token: phone.AccessToken,
    deviceId: 'phone',
  })
  assert.equal(approved.status, 200, approved.text)
  assert.equal(
    (await tv('GET', `/QuickConnect/Connect?secret=${secret}`, { deviceId: forUser(randomUUID()) }))
      .body.Authenticated,
    true,
  )
  const exchanged = await tv('POST', '/Users/AuthenticateWithQuickConnect', {
    deviceId: BASE_DEVICE,
    body: { Secret: secret },
  })
  assert.equal(exchanged.status, 200, exchanged.text)
  assert.equal(exchanged.body.User.Name, 'alice')
  const token = exchanged.body.AccessToken as string
  assert.equal((await tv('GET', '/Users/Me', { deviceId: BASE_DEVICE, token })).status, 200)
  assert.deepEqual(
    f.store
      .all(
        "SELECT client,device_name,device_id FROM jellyfin_compat_devices WHERE device_id<>'phone'",
      )
      .map((row) => ({ ...row })),
    [{ client: 'Jellyfin Android TV', device_name: 'AOSP TV on x86', device_id: BASE_DEVICE }],
  )
  const replay = await tv('POST', '/Users/AuthenticateWithQuickConnect', {
    deviceId: BASE_DEVICE,
    body: { Secret: secret },
  })
  assert.equal(replay.status, 404, 'a secret signs in once')
  const second = await tv('POST', '/QuickConnect/Initiate', { deviceId: forUser(randomUUID()) })
  await f.json('POST', `/QuickConnect/Authorize?code=${second.body.Code}`, {
    token: phone.AccessToken,
    deviceId: 'phone',
  })
  const missingDevice = await tv('POST', '/Users/AuthenticateWithQuickConnect', {
    deviceId: '',
    body: { Secret: second.body.Secret },
  })
  assert.equal(missingDevice.status, 400, missingDevice.text)
  assert.equal(
    (
      await tv('POST', '/Users/AuthenticateWithQuickConnect', {
        deviceId: BASE_DEVICE,
        body: { Secret: second.body.Secret },
      })
    ).status,
    200,
    'a refused exchange without a device does not spend the secret',
  )
  const password = await tv('POST', '/Users/AuthenticateByName', {
    deviceId: BASE_DEVICE,
    body: { Username: 'alice', Pw: passwords.alice },
  })
  assert.equal(password.status, 200, password.text)
  assert.equal(
    (await tv('GET', '/Users/Me', { deviceId: BASE_DEVICE, token })).status,
    401,
    'a new sign-in on the same device replaces the Quick Connect token',
  )
})

test('every DTO the Android TV client reads satisfies the @jellyfin/sdk-kotlin 1.7.1 and 1.8.12 contract', async (t) => {
  const sample = join(resolve('.data/test-tmp'), `tv-contract-${process.pid}.mkv`)
  await mkdir(dirname(sample), { recursive: true })
  h264Movie(sample, 6)
  t.after(() => rm(sample, { force: true }))
  const f = await organisationFixture(t, { media: (path: string) => copyFile(sample, path) })
  await migrateEveryone(f)
  const view = await f.start()
  await f.choose(view.id, 'Family night', 'sofia', 'import')
  await f.confirm(await f.view(view.id))
  const client = compatClient(f.store, 'contract-tv', { legacyServerId: SOURCE_SERVER_ID })
  const problems: string[] = []
  for (const handle of ['owner', 'owner/Kid']) {
    const signedIn = await client.json('POST', '/Users/AuthenticateByName', {
      body: { Username: handle, Pw: 'fixture owner password' },
    })
    assert.equal(signedIn.status, 200, signedIn.text)
    problems.push(...sdkContractProblems('AuthenticationResult', signedIn.body, handle))
    const self = await client.json('GET', '/Users/Me', { token: signedIn.body.AccessToken })
    problems.push(...sdkContractProblems('UserDto', self.body, `${handle} /Users/Me`))
  }
  const info = await client.json('GET', '/System/Info/Public')
  assert.deepEqual([info.body.ProductName, info.body.Version], ['Jellyfin Server', '10.11.11'])
  const branding = await client.json('GET', '/Branding/Configuration')
  assert.equal(
    typeof branding.body.SplashscreenEnabled,
    'boolean',
    'required by BrandingOptionsDto',
  )
  const token = await client.login('owner', 'fixture owner password')
  const me = (await client.json('GET', '/Users/Me', { token })).body.Id as string
  const page = async (path: string) => {
    const reply = await client.json('GET', path, { token })
    assert.equal(reply.status, 200, `${path}: ${reply.text}`)
    problems.push(...sdkContractProblems('BaseItemDtoQueryResult', reply.body, path))
    return reply.body.Items as any[]
  }
  const item = async (path: string) => {
    const reply = await client.json('GET', path, { token })
    assert.equal(reply.status, 200, `${path}: ${reply.text}`)
    problems.push(...sdkContractProblems('BaseItemDto', reply.body, path))
    return reply.body
  }
  const views = await page(`/Users/${me}/Views`)
  for (const v of views) await page(`/Items?ParentId=${v.Id}&Fields=MediaSources,People,Studios`)
  const latest = await client.json('GET', `/Users/${me}/Items/Latest?Fields=MediaSources`, {
    token,
  })
  for (const [i, entry] of latest.body.entries())
    problems.push(...sdkContractProblems('BaseItemDto', entry, `/Items/Latest[${i}]`))
  await page(`/Users/${me}/Items/Resume?Fields=MediaSources`)
  await page('/Shows/NextUp?Fields=MediaSources')
  await item(`/Users/${me}/Items/${JF.blade}`)
  await page(`/Shows/${JF.show}/Seasons`)
  const episodes = await page(`/Shows/${JF.show}/Episodes?Fields=MediaSources`)
  await item(`/Users/${me}/Items/${episodes[0].Id}`)
  const playlists = views.find((v) => v.CollectionType === 'playlists')
  const lists = await page(`/Items?ParentId=${playlists.Id}`)
  for (const path of [
    `/Playlists/${lists[0].Id}/Items?Fields=MediaSources`,
    `/Items?ParentId=${lists[0].Id}&Fields=MediaSources`,
  ])
    for (const entry of await page(path))
      assert.ok(entry.MediaSources?.length, `${path}: ${entry.Name} has no media sources`)
  await item(`/Users/${me}/Items/${lists[0].Id}`)
  const collections = views.find((v) => v.CollectionType === 'boxsets')
  const sets = await page(`/Items?ParentId=${collections.Id}`)
  await item(`/Users/${me}/Items/${sets[0].Id}`)
  for (const member of await page(`/Items?ParentId=${sets[0].Id}&Fields=MediaSources`))
    if (member.Type === 'Movie')
      assert.ok(member.MediaSources?.length, `${member.Name} has no media sources`)
  await page('/Items?Recursive=true&IncludeItemTypes=BoxSet')
  for (const profile of [DIRECT_AND_HLS_PROFILE, HLS_ONLY_PROFILE]) {
    const info = await playbackInfo(client, token, JF.blade, { DeviceProfile: profile })
    assert.equal(info.status, 200, info.text)
    problems.push(...sdkContractProblems('PlaybackInfoResponse', info.body, 'PlaybackInfo'))
    const chosen =
      info.body.MediaSources.find((s: any) => s.Id === JF.blade) ?? info.body.MediaSources[0]
    assert.equal(chosen.Id, JF.blade, 'the client prefers the source whose id is the item id')
  }
  assert.deepEqual(problems, [])
})

test('Android TV direct play: the stream URL the app builds from the media source tag opens only its own play', async (t) => {
  const f = await compatFixture(t)
  const movie = f.addTitle({ name: 'Direct Clip', kind: 'movie', year: 2024 })
  const path = join(f.movies, 'direct-clip.mkv')
  h264Movie(path, 6)
  await f.addFile({
    titleId: movie,
    library: 'movies',
    name: 'direct-clip.mkv',
    path,
    mime: 'video/x-matroska',
    duration: 6,
  })
  const tv = compatClient(f.store, 'direct-tv')
  const token = await tv.login('alice', passwords.alice)
  const itemId = (await tv.json('GET', '/Items?Recursive=true&SearchTerm=Direct%20Clip', { token }))
    .body.Items[0].Id as string
  const info = await playbackInfo(tv, token, itemId, { DeviceProfile: DIRECT_AND_HLS_PROFILE })
  assert.equal(info.status, 200, info.text)
  const source = info.body.MediaSources[0]
  assert.equal(source.SupportsDirectPlay, true)
  assert.equal(source.ETag, info.body.PlaySessionId)
  const url = (tag: string, mediaSourceId = source.Id) =>
    `/Videos/${itemId}/stream?container=mkv&static=true&tag=${tag}&mediaSourceId=${mediaSourceId}&streamOptions=%7B%7D`
  const direct = await tv.bytes(url(source.ETag), undefined, 'bytes=0-99')
  assert.equal(direct.status, 206)
  assert.equal(direct.bytes.length, 100)
  assert.equal((await tv.bytes(url('0'.repeat(32)))).status, 401, 'an unknown tag is no capability')
  assert.equal(
    (await tv.bytes(url(source.ETag, '1'.repeat(32)))).status,
    404,
    'the tag names its own media source only',
  )
  const other = compatClient(f.store, 'other-tv')
  const otherToken = await other.login('bob', passwords.bob)
  assert.equal(
    (await other.bytes(url(source.ETag), otherToken)).status,
    404,
    'another sign-in cannot use this play',
  )
  assert.equal((await tv.json('POST', '/Sessions/Logout', { token })).status, 204)
  assert.equal((await tv.bytes(url(source.ETag))).status, 401, 'revoked with its sign-in')
})

test('Android TV queues episodes from the chosen one and asks for its neighbours', async (t) => {
  const f = await compatFixture(t)
  const show = f.addTitle({ name: 'Queue Show', kind: 'series', year: 2024 })
  const episodes = [1, 2, 3, 4].map((n) => f.addEpisode(show, 1, n, `Part ${n}`))
  for (const [n, episodeId] of episodes.entries())
    await f.addFile({
      titleId: show,
      episodeId,
      library: 'shows',
      name: `queue-s01e0${n + 1}.mkv`,
      mime: 'video/x-matroska',
      duration: 30,
    })
  const tv = compatClient(f.store, 'queue-tv')
  const token = await tv.login('alice', passwords.alice)
  const seriesId = (
    await tv.json('GET', '/Items?Recursive=true&IncludeItemTypes=Series&SearchTerm=Queue', {
      token,
    })
  ).body.Items[0].Id as string
  const all = (await tv.json('GET', `/Shows/${seriesId}/Episodes`, { token })).body.Items as any[]
  assert.deepEqual(
    all.map((e) => e.Name),
    ['Part 1', 'Part 2', 'Part 3', 'Part 4'],
  )
  const dashed = (id: string) =>
    `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`
  const queue = await tv.json(
    'GET',
    `/Shows/${seriesId}/Episodes?isMissing=false&startItemId=${dashed(all[1].Id)}&limit=150`,
    { token },
  )
  assert.deepEqual(
    queue.body.Items.map((e: any) => e.Name),
    ['Part 2', 'Part 3', 'Part 4'],
  )
  const around = await tv.json('GET', `/Shows/${seriesId}/Episodes?adjacentTo=${all[2].Id}`, {
    token,
  })
  assert.deepEqual(
    around.body.Items.map((e: any) => e.Name),
    ['Part 2', 'Part 3', 'Part 4'],
  )
  const first = await tv.json('GET', `/Shows/${seriesId}/Episodes?adjacentTo=${all[0].Id}`, {
    token,
  })
  assert.deepEqual(
    first.body.Items.map((e: any) => e.Name),
    ['Part 1', 'Part 2'],
  )
  const unknown = await tv.json(
    'GET',
    `/Shows/${seriesId}/Episodes?startItemId=${'e'.repeat(32)}`,
    { token },
  )
  assert.deepEqual(unknown.body.Items, [])
})

test('Android TV version choice: the chosen version is fetched and played as its own item', async (t) => {
  const f = await compatFixture(t)
  const movie = f.addTitle({ name: 'Choice Cut', kind: 'movie', year: 2024 })
  const short = join(f.movies, 'Choice Cut (2024) - Short.mkv')
  const long = join(f.movies, 'Choice Cut (2024) - Long.mkv')
  h264Movie(short, 4)
  h264Movie(long, 8)
  await f.addFile({
    titleId: movie,
    library: 'movies',
    name: 's',
    path: short,
    mime: 'video/x-matroska',
    duration: 4,
  })
  const longFile = await f.addFile({
    titleId: movie,
    library: 'movies',
    name: 'l',
    path: long,
    mime: 'video/x-matroska',
    duration: 8,
  })
  const tv = compatClient(f.store, 'choice-tv')
  const token = await tv.login('alice', passwords.alice)
  const itemId = (await tv.json('GET', '/Items?Recursive=true&SearchTerm=Choice', { token })).body
    .Items[0].Id as string
  const detail = await tv.json('GET', `/Items/${itemId}`, { token })
  const longId = detail.body.MediaSources.find((s: any) => Math.round(s.RunTimeTicks / 1e7) === 8)
    .Id as string
  assert.notEqual(longId, itemId)
  const chosen = await tv.json('GET', `/Items/${longId}`, { token })
  assert.equal(chosen.body.Id, longId)
  const preferred =
    chosen.body.MediaSources.find((s: any) => s.Id === chosen.body.Id) ??
    chosen.body.MediaSources[0]
  assert.equal(Math.round(preferred.RunTimeTicks / 1e7), 8)
  const info = await playbackInfo(tv, token, longId, {
    MediaSourceId: preferred.Id,
    DeviceProfile: DIRECT_AND_HLS_PROFILE,
  })
  assert.equal(info.status, 200, info.text)
  const source = info.body.MediaSources[0]
  assert.equal(Math.round(source.RunTimeTicks / 1e7), 8)
  const stream = await tv.bytes(
    `/Videos/${longId}/stream?container=mkv&static=true&tag=${source.ETag}&mediaSourceId=${source.Id}`,
    undefined,
    'bytes=0-15',
  )
  assert.equal(stream.status, 206)
  assert.equal(
    (
      await tv.json('POST', '/Sessions/Playing/Stopped', {
        token,
        body: {
          ItemId: longId,
          PlaySessionId: info.body.PlaySessionId,
          MediaSourceId: source.Id,
          PositionTicks: 3 * 1e7,
        },
      })
    ).status,
    204,
  )
  assert.deepEqual(
    f.store.all('SELECT file_id,position FROM media_version_progress').map((row) => ({ ...row })),
    [{ file_id: longFile.fileId, position: 3 }],
  )
  const plain = await playbackInfo(tv, token, itemId, { DeviceProfile: DIRECT_AND_HLS_PROFILE })
  assert.equal(
    Math.round(plain.body.MediaSources[0].RunTimeTicks / 1e7),
    8,
    'the version watched last is now the item’s selected version',
  )
})
