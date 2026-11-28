import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { checkImage, ensureArtworkSchema, publishArtwork } from '../src/server/artwork-store.ts'
import { bindExternalIdentity } from '../src/server/external-identities.ts'
import { digest } from '../src/server/store.ts'
import { ensureLibraryAccessSchema } from '../src/server/library-access.ts'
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
  const rows = Buffer.alloc((side * 3 + 1) * side)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
const PNG = png(256)

async function catalogue(f: Fixture) {
  const matrix = f.addTitle({
    name: 'The Matrix',
    kind: 'movie',
    year: 1999,
    tmdb: 603,
    externalIds: { imdb: 'tt0133093' },
  })
  await f.addFile({ titleId: matrix, library: 'movies', name: 'matrix.mp4', resolution: '2160p' })
  const adult = f.addTitle({ name: 'Adult Film', kind: 'movie', year: 2001, age: 18 })
  await f.addFile({ titleId: adult, library: 'movies', name: 'adult.mp4' })
  const unowned = f.addTitle({ name: 'Wanted Only', kind: 'movie', year: 2010 })
  const show = f.addTitle({ name: 'Show', kind: 'series', year: 2015, tmdb: 1399 })
  const e11 = f.addEpisode(show, 1, 1, 'Pilot')
  const e12 = f.addEpisode(show, 1, 2, 'Second')
  const e21 = f.addEpisode(show, 2, 1, 'Return')
  const missing = f.addEpisode(show, 2, 2, 'Missing')
  for (const [episode, name] of [
    [e11, 's01e01.mp4'],
    [e12, 's01e02.mp4'],
    [e21, 's02e01.mp4'],
  ])
    await f.addFile({ titleId: show, episodeId: episode, library: 'shows', name })
  return { matrix, adult, unowned, show, e11, e12, e21, missing }
}

test('Seerr library scan contract: views, paged contents, provider ids, seasons and episodes', async (t) => {
  const f = await compatFixture(t)
  const c = await catalogue(f)
  const { AccessToken: token, User } = await f.login('alice', passwords.alice)
  const folders = await f.json('GET', '/Library/MediaFolders', { token })
  assert.deepEqual(
    folders.body.Items.map((i: Record<string, string>) => [i.Name, i.Type, i.CollectionType]),
    [
      ['Movies', 'CollectionFolder', 'movies'],
      ['Shows', 'CollectionFolder', 'tvshows'],
    ],
  )
  const [moviesLib, showsLib] = folders.body.Items.map((i: { Id: string }) => i.Id)
  const views = await f.json('GET', `/Users/${User.Id}/Views`, { token })
  assert.deepEqual(
    views.body.Items.map((i: { Id: string }) => i.Id),
    [moviesLib, showsLib],
  )
  const contents = await f.json(
    'GET',
    `/Items?SortBy=SortName&SortOrder=Ascending&IncludeItemTypes=Series,Movie,Others&Recursive=true&StartIndex=0&ParentId=${moviesLib}&collapseBoxSetItems=false`,
    { token },
  )
  assert.deepEqual(
    contents.body.Items.map((i: { Name: string }) => i.Name),
    ['Adult Film', 'The Matrix'],
  )
  assert.equal(contents.body.TotalRecordCount, 2)
  const matrix = contents.body.Items[1]
  assert.equal(matrix.Type, 'Movie')
  assert.equal(matrix.LocationType, 'FileSystem')
  assert.equal(matrix.ServerId, SERVER_ID)
  const detail = await f.json('GET', '/Items', {
    token,
    headers: {},
  })
  assert.equal(detail.status, 200)
  const data = await f.json(
    'GET',
    `/Items?ids=${matrix.Id}&fields=ProviderIds,MediaSources,Width,Height,IsHD,DateCreated`,
    { token },
  )
  const item = data.body.Items[0]
  assert.deepEqual(item.ProviderIds, { Imdb: 'tt0133093', Tmdb: '603' })
  assert.equal(item.MediaSources.length, 1)
  assert.ok(
    item.MediaSources[0].MediaStreams.some(
      (s: { Type: string; Width: number }) => s.Type === 'Video' && s.Width > 2000,
    ),
  )
  assert.equal(item.MediaSources[0].Path, undefined)
  assert.ok(item.DateCreated)
  const unknown = await f.json(
    'GET',
    '/Items?ids=ffffffffffffffffffffffffffffffff&fields=ProviderIds',
    { token },
  )
  assert.deepEqual(unknown.body.Items, [])
  const shows = await f.json(
    'GET',
    `/Items?SortBy=SortName&SortOrder=Ascending&IncludeItemTypes=Series,Movie,Others&Recursive=true&StartIndex=0&ParentId=${showsLib}`,
    { token },
  )
  assert.deepEqual(
    shows.body.Items.map((i: { Type: string }) => i.Type),
    ['Series'],
  )
  const series = shows.body.Items[0]
  assert.equal(series.ChildCount, 2)
  assert.equal(series.RecursiveItemCount, 3)
  assert.equal(series.UserData.UnplayedItemCount, 3)
  const seasons = await f.json('GET', `/Shows/${series.Id}/Seasons`, { token })
  assert.deepEqual(
    seasons.body.Items.map((s: { IndexNumber: number }) => s.IndexNumber),
    [1, 2],
  )
  const episodes = await f.json(
    'GET',
    `/Shows/${series.Id}/Episodes?seasonId=${seasons.body.Items[1].Id}&fields=MediaSources`,
    { token },
  )
  assert.deepEqual(
    episodes.body.Items.map((e: Record<string, unknown>) => [
      e.Name,
      e.IndexNumber,
      e.ParentIndexNumber,
      e.LocationType,
    ]),
    [['Return', 1, 2, 'FileSystem']],
  )
  assert.equal(episodes.body.Items[0].SeriesId, series.Id)
  assert.equal(episodes.body.Items[0].MediaSources.length, 1)
  const latest = await f.json(
    'GET',
    `/Items/Latest?Limit=12&ParentId=${moviesLib}&userId=${User.Id}`,
    { token },
  )
  assert.ok(Array.isArray(latest.body))
  assert.equal(latest.body.length, 2)
  const children = await f.json('GET', `/Items?ParentId=${series.Id}`, { token })
  assert.deepEqual(
    children.body.Items.map((i: { Type: string }) => i.Type),
    ['Season', 'Season'],
  )
  const leaked = JSON.stringify([
    folders.body,
    contents.body,
    data.body,
    shows.body,
    episodes.body,
    latest.body,
  ])
  assert.equal(leaked.includes(f.root), false)
  assert.equal(leaked.includes('.mp4'), false)
  assert.ok(c.unowned)
})

test('age ceilings apply to lists, details, ids and children', async (t) => {
  const f = await compatFixture(t)
  const c = await catalogue(f)
  const admin = await f.login('alice', passwords.alice)
  const adultId = (
    await f.json('GET', '/Items?Recursive=true&SearchTerm=Adult', { token: admin.AccessToken })
  ).body.Items[0].Id
  const kids = await f.login('alice/Kids', passwords.alice, 'kids-tv')
  const list = await f.json('GET', '/Items?Recursive=true&IncludeItemTypes=Movie', {
    token: kids.AccessToken,
  })
  assert.deepEqual(
    list.body.Items.map((i: { Name: string }) => i.Name),
    ['The Matrix'],
  )
  assert.equal((await f.json('GET', `/Items/${adultId}`, { token: kids.AccessToken })).status, 404)
  for (const path of ['Intros', 'LocalTrailers', 'SpecialFeatures'])
    assert.equal(
      (await f.json('GET', `/Items/${adultId}/${path}`, { token: kids.AccessToken })).status,
      404,
    )
  assert.equal(
    (await f.json('GET', `/MediaSegments/${adultId}`, { token: kids.AccessToken })).status,
    404,
  )
  assert.equal(
    (await f.json('GET', `/Items/${adultId}/Intros`, { token: admin.AccessToken })).status,
    200,
  )
  assert.deepEqual(
    (await f.json('GET', `/Items?ids=${adultId}`, { token: kids.AccessToken })).body.Items,
    [],
  )
  assert.equal(
    (await f.json('POST', `/Items/${adultId}/PlaybackInfo`, { token: kids.AccessToken, body: {} }))
      .status,
    404,
  )
  assert.equal(
    (await f.json('POST', `/UserFavoriteItems/${adultId}`, { token: kids.AccessToken })).status,
    404,
  )
  f.store.run('UPDATE titles SET age_rating=NULL WHERE id=?', c.matrix)
  const unrated = await f.json('GET', '/Items?Recursive=true&IncludeItemTypes=Movie', {
    token: kids.AccessToken,
  })
  assert.deepEqual(unrated.body.Items, [])
})

test('paging, sorting, searching and bounds', async (t) => {
  const f = await compatFixture(t)
  for (let i = 0; i < 30; i++) {
    const title = f.addTitle({
      name: `Film ${String(i).padStart(2, '0')}`,
      kind: 'movie',
      year: 1990 + i,
    })
    await f.addFile({ titleId: title, library: 'movies', name: `film-${i}.mp4` })
  }
  const { AccessToken: token } = await f.login('alice', passwords.alice)
  const page = await f.json(
    'GET',
    '/Items?Recursive=true&IncludeItemTypes=Movie&SortBy=SortName&StartIndex=20&Limit=5',
    { token },
  )
  assert.equal(page.body.TotalRecordCount, 30)
  assert.equal(page.body.StartIndex, 20)
  assert.deepEqual(
    page.body.Items.map((i: { Name: string }) => i.Name),
    ['Film 20', 'Film 21', 'Film 22', 'Film 23', 'Film 24'],
  )
  const last = await f.json(
    'GET',
    '/Items?Recursive=true&IncludeItemTypes=Movie&StartIndex=28&Limit=5',
    { token },
  )
  assert.equal(last.body.Items.length, 2)
  const descending = await f.json(
    'GET',
    '/Items?Recursive=true&IncludeItemTypes=Movie&SortBy=ProductionYear,SortName&SortOrder=Descending&Limit=2',
    { token },
  )
  assert.deepEqual(
    descending.body.Items.map((i: { ProductionYear: number }) => i.ProductionYear),
    [2019, 2018],
  )
  const search = await f.json('GET', '/Items?Recursive=true&SearchTerm=film%2015', { token })
  assert.deepEqual(
    search.body.Items.map((i: { Name: string }) => i.Name),
    ['Film 15'],
  )
  const wildcard = await f.json('GET', '/Items?Recursive=true&SearchTerm=%25', { token })
  assert.equal(wildcard.body.TotalRecordCount, 0)
  assert.equal((await f.json('GET', '/Items?Recursive=true&Limit=1001', { token })).status, 400)
  assert.equal((await f.json('GET', '/Items?Recursive=true&Limit=-1', { token })).status, 400)
  assert.equal((await f.json('GET', '/Items?Recursive=true&Limit=abc', { token })).status, 400)
  const zero = await f.json('GET', '/Items?Recursive=true&Limit=0', { token })
  assert.deepEqual([zero.body.Items.length, zero.body.TotalRecordCount], [0, 30])
  const repeated = await f.json(
    'GET',
    '/Items?Recursive=true&includeItemTypes=Series&includeItemTypes=Movie&Limit=1',
    { token },
  )
  assert.equal(repeated.body.TotalRecordCount, 30)
  const head = await f.request('HEAD', '/Items?Recursive=true&Limit=1', { token })
  assert.deepEqual([head.status, await head.text()], [200, ''])
  const selected = (await f.json('GET', '/Items?Recursive=true&Limit=2', { token })).body.Items.map(
    (i: { Id: string }) => i.Id,
  )
  const countOnly = await f.json('GET', `/Items?Ids=${selected.join(',')}&Limit=0&StartIndex=1`, {
    token,
  })
  assert.deepEqual(
    [countOnly.body.Items, countOnly.body.TotalRecordCount, countOnly.body.StartIndex],
    [[], 2, 1],
  )
  const second = await f.json('GET', `/Items?Ids=${selected.join(',')}&Limit=1&StartIndex=1`, {
    token,
  })
  assert.deepEqual(
    second.body.Items.map((i: { Id: string }) => i.Id),
    [selected[1]],
  )
  assert.equal((await f.json('GET', `/Items?Ids=${selected[0]}&Limit=1001`, { token })).status, 400)
  const ids = Array.from({ length: 201 }, () => 'ffffffffffffffffffffffffffffffff').join(',')
  assert.equal((await f.json('GET', `/Items?ids=${ids}`, { token })).status, 400)
})

test('favourites, played state, resume and next up are per profile and native-backed', async (t) => {
  const f = await compatFixture(t)
  const c = await catalogue(f)
  const alice = await f.login('alice', passwords.alice)
  const bob = await f.login('bob', passwords.bob, 'bob-device')
  const token = alice.AccessToken
  const items = (await f.json('GET', '/Items?Recursive=true', { token })).body.Items
  const matrix = items.find((i: { Name: string }) => i.Name === 'The Matrix')
  const series = items.find((i: { Name: string }) => i.Name === 'Show')
  const favourite = await f.json('POST', `/UserFavoriteItems/${matrix.Id}`, { token })
  assert.equal(favourite.body.IsFavorite, true)
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM favorites WHERE profile_id=? AND title_id=?',
      f.aliceOwner,
      c.matrix,
    )!.n,
    1,
  )
  const favourites = await f.json('GET', '/Items?Recursive=true&Filters=IsFavorite', { token })
  assert.deepEqual(
    favourites.body.Items.map((i: { Name: string }) => i.Name),
    ['The Matrix'],
  )
  const bobFavourites = await f.json('GET', '/Items?Recursive=true&Filters=IsFavorite', {
    token: bob.AccessToken,
  })
  assert.deepEqual(bobFavourites.body.Items, [])
  const episodes = (await f.json('GET', `/Shows/${series.Id}/Episodes`, { token })).body.Items
  assert.equal(
    (await f.json('POST', `/UserFavoriteItems/${episodes[0].Id}`, { token })).status,
    400,
  )
  const played = await f.json('POST', `/UserPlayedItems/${episodes[0].Id}`, { token })
  assert.equal(played.body.Played, true)
  assert.equal(
    f.store.one(
      'SELECT completed FROM progress WHERE profile_id=? AND item_id=?',
      f.aliceOwner,
      c.e11,
    )!.completed,
    1,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM progress WHERE profile_id=?', f.bobOwner)!.n, 0)
  const next = await f.json('GET', '/Shows/NextUp', { token })
  assert.deepEqual(
    next.body.Items.map((i: { Name: string }) => i.Name),
    ['Second'],
  )
  assert.deepEqual(
    (await f.json('GET', '/Shows/NextUp', { token: bob.AccessToken })).body.Items,
    [],
  )
  const updated = (await f.json('GET', `/Items/${series.Id}`, { token })).body
  assert.equal(updated.UserData.UnplayedItemCount, 2)
  const unplayed = await f.json('DELETE', `/UserPlayedItems/${episodes[0].Id}`, { token })
  assert.equal(unplayed.body.Played, false)
  f.store.run(
    'INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,?,?,?,?,0)',
    f.aliceOwner,
    c.matrix,
    c.matrix,
    30,
    60,
  )
  const resume = await f.json('GET', '/UserItems/Resume', { token })
  assert.deepEqual(
    resume.body.Items.map((i: { Name: string }) => i.Name),
    ['The Matrix'],
  )
  assert.equal(resume.body.Items[0].UserData.PlaybackPositionTicks, 300_000_000)
  assert.deepEqual(
    (await f.json('GET', '/UserItems/Resume', { token: bob.AccessToken })).body.Items,
    [],
  )
  assert.equal(
    (await f.json('POST', `/UserPlayedItems/${matrix.Id}?userId=${bob.User.Id}`, { token })).status,
    403,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM progress WHERE profile_id=?', f.bobOwner)!.n, 0)
})

test('legacy GUIDs come only from proven bindings; aliases stay stable across restarts', async (t) => {
  const legacyServer = 'abcdefabcdefabcdefabcdefabcdef00'
  const f = await compatFixture(t, {
    compat: { enabled: true, serverId: SERVER_ID, legacyServerId: legacyServer },
  })
  const c = await catalogue(f)
  const legacyMovie = '11112222333344445555666677778888'
  const legacyUser = '99990000aaaabbbbccccddddeeeeffff'
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: legacyServer,
    kind: 'movie',
    externalId: legacyMovie,
    nativeId: c.matrix,
  })
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: legacyServer,
    kind: 'user',
    externalId: legacyUser,
    nativeId: f.aliceOwner,
  })
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: 'someotherserver',
    kind: 'movie',
    externalId: 'ffff0000ffff0000ffff0000ffff0000',
    nativeId: c.adult,
  })
  const login = await f.login('alice', passwords.alice)
  assert.equal(login.User.Id, legacyUser)
  const list = (
    await f.json('GET', '/Items?Recursive=true&SortBy=SortName', { token: login.AccessToken })
  ).body.Items
  const matrix = list.find((i: { Name: string }) => i.Name === 'The Matrix')
  const adult = list.find((i: { Name: string }) => i.Name === 'Adult Film')
  assert.equal(matrix.Id, legacyMovie)
  assert.notEqual(adult.Id, 'ffff0000ffff0000ffff0000ffff0000')
  const dashed = '11112222-3333-4444-5555-666677778888'
  assert.equal(
    (await f.json('GET', `/Items/${dashed}`, { token: login.AccessToken })).body.Name,
    'The Matrix',
  )
  assert.equal(
    (await f.json('GET', '/Items/ffff0000ffff0000ffff0000ffff0000', { token: login.AccessToken }))
      .status,
    404,
  )
  const before = list.map((i: { Id: string }) => i.Id)
  f.reopen()
  const relogin = await f.login('alice', passwords.alice, 'device-2')
  const after = (
    await f.json('GET', '/Items?Recursive=true&SortBy=SortName', { token: relogin.AccessToken })
  ).body.Items.map((i: { Id: string }) => i.Id)
  assert.deepEqual(after, before)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM titles WHERE id=?', c.matrix)!.n, 1)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM jellyfin_compat_aliases WHERE native_id=?', c.matrix)!.n,
    0,
  )
})

test('owned artwork is served through signed per-device tags and live authorization', async (t) => {
  const f = await compatFixture(t)
  const c = await catalogue(f)
  ensureArtworkSchema(f.store)
  const image = checkImage(new Uint8Array(PNG))!
  f.store.transaction(() => {
    const url = publishArtwork(f.store, {
      titleId: c.matrix,
      slot: 'poster',
      image,
      source: 'test',
      server: 'test',
      item: 'test',
      changeId: 'c1',
      at: Date.now(),
    })
    f.store.run('UPDATE titles SET poster=? WHERE id=?', url, c.matrix)
  })
  const login = await f.login('alice', passwords.alice)
  const matrix = (
    await f.json('GET', '/Items?Recursive=true&SearchTerm=Matrix', { token: login.AccessToken })
  ).body.Items[0]
  const tag = matrix.ImageTags.Primary
  assert.match(tag, /^[a-f0-9]{56}$/)
  assert.deepEqual(matrix.BackdropImageTags, [])
  const served = await f.request(
    'GET',
    `/Items/${matrix.Id}/Images/Primary?tag=${tag}&maxWidth=300`,
    { headers: { Authorization: '' } },
  )
  assert.equal(served.status, 200)
  assert.equal(served.headers.get('Content-Type'), 'image/png')
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG)
  const tampered = tag.slice(0, -1) + (tag.endsWith('0') ? '1' : '0')
  assert.equal(
    (
      await f.request('GET', `/Items/${matrix.Id}/Images/Primary?tag=${tampered}`, {
        headers: { Authorization: '' },
      })
    ).status,
    404,
  )
  assert.equal(
    (
      await f.request('GET', `/Items/${matrix.Id}/Images/Primary`, {
        headers: { Authorization: '' },
      })
    ).status,
    401,
  )
  assert.equal(
    (await f.request('GET', `/Items/${matrix.Id}/Images/Primary`, { token: login.AccessToken }))
      .status,
    200,
  )
  assert.equal(
    (await f.request('GET', `/Items/${matrix.Id}/Images/Backdrop`, { token: login.AccessToken }))
      .status,
    404,
  )
  f.store.run('UPDATE titles SET age_rating=18 WHERE id=?', c.matrix)
  const kids = await f.login('alice/Kids', passwords.alice, 'kids')
  assert.equal(
    (await f.request('GET', `/Items/${matrix.Id}/Images/Primary`, { token: kids.AccessToken }))
      .status,
    404,
  )
  f.store.run('UPDATE titles SET age_rating=0 WHERE id=?', c.matrix)
  f.store.run('DELETE FROM devices WHERE token=?', digest(login.AccessToken))
  assert.equal(
    (
      await f.request('GET', `/Items/${matrix.Id}/Images/Primary?tag=${tag}`, {
        headers: { Authorization: '' },
      })
    ).status,
    401,
  )
})

test('SortName applies Lantern name order before paging and respects other sort keys', async (t) => {
  const f = await compatFixture(t)
  for (const [id, name, year] of [
    ['zulu', 'Zulu', 2000],
    ['accented', 'Éclair', 2000],
    ['later', 'Éclair', 2001],
  ] as const) {
    const titleId = f.addTitle({ id, name, year, kind: 'movie' })
    await f.addFile({ titleId, library: 'movies', name: id + '.mp4' })
  }
  const { AccessToken: token } = await f.login('alice', passwords.alice)
  for (const [query, name, year] of [
    ['', 'Éclair', 2000],
    ['&SortBy=SortName,ProductionYear&SortOrder=Ascending,Descending', 'Éclair', 2001],
    ['&SortBy=ProductionYear,SortName&SortOrder=Ascending,Descending', 'Zulu', 2000],
    ['&SortBy=SortName&SortOrder=Descending&StartIndex=1', 'Éclair', 2000],
  ]) {
    const got = await f.json('GET', '/Items?Recursive=true&Limit=1' + query, { token })
    assert.equal(got.status, 200)
    assert.equal(got.body.TotalRecordCount, 3)
    assert.deepEqual(
      got.body.Items.map((item: { Name: string; ProductionYear: number }) => [
        item.Name,
        item.ProductionYear,
      ]),
      [[name, year]],
    )
  }
})

test('scoped Resume and Next Up page tied activity with stable ordering', async (t) => {
  const f = await compatFixture(t)
  ensureLibraryAccessSchema(f.store)
  f.store.run(
    `INSERT INTO library_access_scopes(subject,subject_id,libraries,origin,revision,updated_at)
     VALUES ('profile',?,'["shows"]','native',1,1)`,
    f.kids,
  )
  f.store.run('DROP INDEX progress_profile')
  f.store.run(
    'CREATE INDEX fixture_progress_order ON progress(profile_id,activity_order DESC,updated_at DESC,item_id ASC)',
  )
  const { AccessToken: token } = await f.login('alice/Kids', passwords.alice)
  for (const [id, age, library] of [
    ['z', 7, 'shows'],
    ['a', 7, 'shows'],
    ['age-excluded', 18, 'shows'],
    ['library-excluded', 7, 'movies'],
  ] as const) {
    const titleId = f.addTitle({ id, name: id, kind: 'series', age })
    const episodeId = 'episode-' + id
    f.store.run('INSERT INTO episodes VALUES (?,?,1,1,?)', episodeId, titleId, episodeId)
    await f.addFile({ titleId, episodeId, library, name: id + '.mp4' })
    f.store.run(
      `INSERT INTO progress(profile_id,item_id,title_id,position,duration,activity_order,updated_at)
       VALUES (?,?,?,15,90,1,'2026-11-26 15:30:00')`,
      f.kids,
      episodeId,
      titleId,
    )
  }
  for (const [route, names] of [
    ['/UserItems/Resume', ['episode-z', 'episode-a']],
    ['/Shows/NextUp', ['episode-a', 'episode-z']],
  ] as const) {
    for (const [offset, name] of names.entries()) {
      const got = await f.json('GET', `${route}?Limit=1&StartIndex=${offset}`, { token })
      assert.equal(got.status, 200)
      assert.equal(got.body.TotalRecordCount, 2)
      assert.deepEqual(
        got.body.Items.map((item: { Name: string }) => item.Name),
        [name],
      )
    }
  }
})

test('Next Up ranks only activity from episodes within the profile libraries', async (t) => {
  const f = await compatFixture(t)
  ensureLibraryAccessSchema(f.store)
  f.store.run(
    `INSERT INTO library_access_scopes(subject,subject_id,libraries,origin,revision,updated_at)
     VALUES ('profile',?,'["shows"]','native',1,1)`,
    f.kids,
  )
  const { AccessToken: token } = await f.login('alice/Kids', passwords.alice)
  const started = f.addTitle({ name: 'Started', kind: 'series', age: 7 })
  const startedEpisode = f.addEpisode(started, 1, 1, 'Continue here')
  await f.addFile({
    titleId: started,
    episodeId: startedEpisode,
    library: 'shows',
    name: 'started.mp4',
  })
  const setProgress = (titleId: string, episodeId: string, order: number) =>
    f.store.run(
      'INSERT INTO progress(profile_id,item_id,title_id,position,duration,activity_order) VALUES (?,?,?,15,90,?)',
      f.kids,
      episodeId,
      titleId,
      order,
    )
  setProgress(started, startedEpisode, 1)
  for (let i = 0; i < 100; i++) {
    const titleId = f.addTitle({ name: 'Mixed ' + i, kind: 'series', age: 7 })
    const allowed = f.addEpisode(titleId, 1, 1, 'Allowed')
    const excluded = f.addEpisode(titleId, 1, 2, 'Excluded')
    await f.addFile({ titleId, episodeId: allowed, library: 'shows', name: i + '-allowed.mp4' })
    await f.addFile({ titleId, episodeId: excluded, library: 'movies', name: i + '-excluded.mp4' })
    setProgress(titleId, excluded, i + 2)
  }
  const got = await f.json('GET', '/Shows/NextUp?Limit=5', { token })
  assert.equal(got.status, 200)
  assert.equal(got.body.TotalRecordCount, 1)
  assert.deepEqual(
    got.body.Items.map((item: { Name: string }) => item.Name),
    ['Continue here'],
  )
})
