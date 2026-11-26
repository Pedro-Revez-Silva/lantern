import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  organisationFixture,
  migrateEveryone,
  type OrganisationFixture,
} from './helpers/jellyfin-organisation.ts'
import {
  migrationFixture,
  SERVER_ID as SOURCE_SERVER_ID,
  JF,
} from './helpers/jellyfin-migration.ts'
import { compatClient, type CompatClient } from './helpers/jellyfin-client-versions.ts'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store } from '../src/server/store.ts'
import { migratedTitleRatings } from '../src/server/jellyfin-migration-presentation.ts'
import { writeScope } from '../src/server/library-access.ts'

const OWNER = { username: 'owner', password: 'fixture owner password' }

async function movedHousehold(t: Parameters<typeof organisationFixture>[0]) {
  const f = await organisationFixture(t)
  const profiles = await migrateEveryone(f)
  const view = await f.start()
  assert.equal((await f.choose(view.id, 'Family night', 'sofia', 'import')).status, 200)
  const done = await f.confirm(await f.view(view.id))
  assert.equal(done.state, 'completed')
  return { f, profiles }
}

function sourceTraffic(f: OrganisationFixture) {
  return f.source.log.length + f.jellyfin.log.length
}

async function find(client: CompatClient, token: string, name: string, types = 'Movie,Series') {
  const found = await client.json(
    'GET',
    `/Items?Recursive=true&IncludeItemTypes=${types}&SearchTerm=${encodeURIComponent(name)}`,
    { token },
  )
  assert.equal(found.status, 200, found.text)
  const item = found.body.Items.find((i: any) => i.Name === name)
  assert.ok(item, `${name}: ${found.text}`)
  return item
}

test('stored cast, crew, studios, ratings and photos are served locally after the source stops', async (t) => {
  const { f } = await movedHousehold(t)
  const client = compatClient(f.store, 'credits-tv', { legacyServerId: SOURCE_SERVER_ID })
  const token = await client.login(OWNER.username, OWNER.password)
  const before = sourceTraffic(f)
  const card = await find(client, token, 'Blade Runner 2049')
  assert.equal(card.Id, JF.blade)
  assert.equal(card.CommunityRating, 7.9)
  const detail = await client.json('GET', `/Items/${card.Id}`, { token })
  assert.equal(detail.status, 200, detail.text)
  assert.deepEqual(
    detail.body.Studios.map((studio: any) => [studio.Name, /^[a-f0-9]{32}$/.test(studio.Id)]),
    [['Alcon Entertainment', true]],
  )
  assert.deepEqual(detail.body.Taglines, ['The key to the future is finally unearthed.'])
  assert.deepEqual(
    detail.body.People.map((p: any) => [p.Name, p.Type, p.Role, !!p.PrimaryImageTag]),
    [
      ['Ryan Gosling', 'Actor', 'K', true],
      ['Shared Actor', 'Actor', 'Pilot', true],
      ['Denis Villeneuve', 'Director', '', false],
    ],
  )
  const gosling = detail.body.People[0]
  const photo = await client.bytes(
    `/Items/${gosling.Id}/Images/Primary?tag=${gosling.PrimaryImageTag}`,
  )
  assert.equal(photo.status, 200)
  assert.equal(photo.headers.get('Content-Type'), 'image/png')
  assert.equal(photo.headers.get('Cross-Origin-Resource-Policy'), 'cross-origin')
  const forged = await client.bytes(
    `/Items/${gosling.Id}/Images/Primary?tag=${gosling.PrimaryImageTag.slice(0, -2)}00`,
  )
  assert.equal(forged.status, 404)
  const episodes = await client.json('GET', `/Shows/${JF.show}/Episodes`, { token })
  assert.equal(episodes.status, 200, episodes.text)
  const withStill = episodes.body.Items.find((e: any) => e.ImageTags?.Primary)
  assert.ok(withStill, episodes.text)
  const still = await client.bytes(
    `/Items/${withStill.Id}/Images/Primary?tag=${withStill.ImageTags.Primary}`,
  )
  assert.equal(still.status, 200)
  assert.equal(sourceTraffic(f), before, 'no request reached the old server')
  const kid = compatClient(f.store, 'credits-kid-tv', { legacyServerId: SOURCE_SERVER_ID })
  const kidToken = await kid.login(`${OWNER.username}/Kid`, OWNER.password)
  assert.equal((await kid.json('GET', `/Items/${JF.blade}`, { token: kidToken })).status, 404)
  assert.equal((await kid.bytes(`/Items/${gosling.Id}/Images/Primary`, kidToken)).status, 404)
})

test('favourites follow native taste: older likes read as favourites and unfavouriting clears both', async (t) => {
  const { f, profiles } = await movedHousehold(t)
  const client = compatClient(f.store, 'taste-tv', { legacyServerId: SOURCE_SERVER_ID })
  const token = await client.login(OWNER.username, OWNER.password)
  const arrival = await find(client, token, 'Arrival')
  const titleId = f.store.one(
    "SELECT native_id FROM external_identities WHERE source='jellyfin' AND kind='movie' AND external_id=?",
    JF.arrival,
  )!.native_id as string
  f.store.run('DELETE FROM favorites WHERE title_id=?', titleId)
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,?,'like',?) ON CONFLICT(profile_id,title_id) DO UPDATE SET signal='like'",
    profiles.pedro,
    titleId,
    Date.now(),
  )
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,?,'like',?) ON CONFLICT(profile_id,title_id) DO UPDATE SET signal='like'",
    profiles.kid,
    titleId,
    Date.now(),
  )
  const detail = await client.json('GET', `/Items/${arrival.Id}`, { token })
  assert.equal(detail.body.UserData.IsFavorite, true)
  const favourites = await client.json(
    'GET',
    '/Items?Recursive=true&IncludeItemTypes=Movie&Filters=IsFavorite',
    { token },
  )
  assert.ok(
    favourites.body.Items.some((i: any) => i.Id === arrival.Id),
    favourites.text,
  )
  const cleared = await client.json('DELETE', `/UserFavoriteItems/${arrival.Id}`, { token })
  assert.equal(cleared.status, 200, cleared.text)
  assert.equal(cleared.body.IsFavorite, false)
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
      profiles.pedro,
      titleId,
    )!.n,
    0,
  )
  assert.equal(
    f.store.one(
      'SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
      profiles.kid,
      titleId,
    )!.signal,
    'like',
    'another profile keeps its own taste',
  )
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,?,'hide',?)",
    profiles.pedro,
    titleId,
    Date.now(),
  )
  f.store.run('INSERT OR IGNORE INTO favorites VALUES (?,?)', profiles.pedro, titleId)
  const unhid = await client.json('DELETE', `/UserFavoriteItems/${arrival.Id}`, { token })
  assert.equal(unhid.body.IsFavorite, false)
  assert.equal(
    f.store.one(
      'SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
      profiles.pedro,
      titleId,
    )!.signal,
    'hide',
    'an explicit hide is not turned into a like or cleared by unfavouriting',
  )
  const liked = await client.json('POST', `/UserFavoriteItems/${arrival.Id}`, { token })
  assert.equal(liked.body.IsFavorite, true)
  assert.equal(
    f.store.one(
      'SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
      profiles.pedro,
      titleId,
    )!.signal,
    'like',
  )
})

test('private native playlists and collections are listed per profile with order, repeats and hidden entries left out', async (t) => {
  const { f } = await movedHousehold(t)
  const client = compatClient(f.store, 'organise-tv', { legacyServerId: SOURCE_SERVER_ID })
  const token = await client.login(OWNER.username, OWNER.password)
  const before = sourceTraffic(f)
  const views = await client.json('GET', '/UserViews', { token })
  const kinds = views.body.Items.map((v: any) => v.CollectionType)
  assert.ok(kinds.includes('playlists') && kinds.includes('boxsets'), views.text)
  const folders = await client.json('GET', '/Library/MediaFolders', { token })
  assert.ok(!folders.body.Items.some((v: any) => v.CollectionType === 'playlists'))
  const playlistsView = views.body.Items.find((v: any) => v.CollectionType === 'playlists')
  const lists = await client.json('GET', `/Items?ParentId=${playlistsView.Id}`, { token })
  const mix = lists.body.Items.find((p: any) => p.Name === 'Pedro mix')
  assert.ok(mix, lists.text)
  assert.equal(mix.Type, 'Playlist')
  assert.equal(mix.ChildCount, 4)
  const entries = await client.json('GET', `/Playlists/${mix.Id}/Items`, { token })
  assert.equal(entries.status, 200, entries.text)
  assert.deepEqual(
    entries.body.Items.map((e: any) => e.Name),
    ['Second', 'Blade Runner 2049', 'Second', 'Arrival'],
  )
  const playlistItemIds = entries.body.Items.map((e: any) => e.PlaylistItemId)
  assert.equal(new Set(playlistItemIds).size, 4)
  assert.equal(entries.body.Items[0].Id, entries.body.Items[2].Id)
  assert.ok(entries.body.Items.every((e: any) => e.UserData))
  const byParent = await client.json('GET', `/Items?ParentId=${mix.Id}`, { token })
  assert.deepEqual(
    byParent.body.Items.map((e: any) => e.PlaylistItemId),
    playlistItemIds,
  )
  const boxsets = await client.json('GET', '/Items?Recursive=true&IncludeItemTypes=BoxSet', {
    token,
  })
  const villeneuve = boxsets.body.Items.find((b: any) => b.Name === 'Denis Villeneuve')
  assert.ok(villeneuve, boxsets.text)
  const members = await client.json('GET', `/Items?ParentId=${villeneuve.Id}`, { token })
  assert.deepEqual(
    members.body.Items.map((m: any) => m.Name),
    ['Blade Runner 2049', 'Arrival', 'Show One'],
  )
  assert.equal(
    (await client.json('POST', '/Playlists', { token, body: { Name: 'New' } })).status,
    501,
  )
  const kid = compatClient(f.store, 'organise-kid-tv', { legacyServerId: SOURCE_SERVER_ID })
  const kidToken = await kid.login(`${OWNER.username}/Kid`, OWNER.password)
  const kidViews = await kid.json('GET', '/UserViews', { token: kidToken })
  const kidPlaylists = kidViews.body.Items.find((v: any) => v.CollectionType === 'playlists')
  const kidLists = await kid.json('GET', `/Items?ParentId=${kidPlaylists.Id}`, {
    token: kidToken,
  })
  assert.deepEqual(
    kidLists.body.Items.map((p: any) => [p.Name, p.ChildCount]),
    [['Kid picks', 1]],
  )
  const kidEntries = await kid.json('GET', `/Playlists/${kidLists.body.Items[0].Id}/Items`, {
    token: kidToken,
  })
  assert.deepEqual(
    kidEntries.body.Items.map((e: any) => e.Name),
    ['Kids Film'],
  )
  assert.equal(
    (await kid.json('GET', `/Playlists/${mix.Id}/Items`, { token: kidToken })).status,
    404,
  )
  assert.equal((await kid.json('GET', `/Items/${villeneuve.Id}`, { token: kidToken })).status, 404)
  assert.equal(sourceTraffic(f), before)
})

test('an old series id keeps naming the surviving series after a reviewed consolidation', async (t) => {
  const f = await migrationFixture(t, { fragmented: true })
  const titleOf = (file: string) =>
    f.store.one('SELECT title_id FROM files WHERE path LIKE ?', `%${file}`)!.title_id as string
  const first = titleOf('Fragmented.S01E01.mkv')
  const dated = titleOf('Fragmented.2019.S02E01.mkv')
  assert.notEqual(first, dated)
  const client = compatClient(f.store, 'consolidated-tv')
  const token = await client.login(OWNER.username, OWNER.password)
  const series = await client.json('GET', '/Items?Recursive=true&IncludeItemTypes=Series', {
    token,
  })
  const before = series.body.Items.filter((s: any) => /Fragmented/.test(s.Name))
  assert.ok(before.length >= 2, series.text)
  const ids = new Map<string, string>()
  for (const item of before) {
    const native = f.store.one(
      "SELECT native_id FROM jellyfin_compat_aliases WHERE alias=? AND kind='series'",
      item.Id,
    )!.native_id as string
    ids.set(native, item.Id)
  }
  const oldId = ids.get(dated)!
  const survivorId = ids.get(first)!
  const oldSeasons = await client.json('GET', `/Shows/${oldId}/Seasons`, { token })
  assert.equal(oldSeasons.status, 200, oldSeasons.text)
  const oldSeason = oldSeasons.body.Items[0]
  const oldSeasonEpisodes = (
    await client.json('GET', `/Items?ParentId=${oldSeason.Id}`, { token })
  ).body.Items.map((e: any) => e.Id)
  assert.ok(oldSeasonEpisodes.length >= 1)
  const family = compatClient(f.store, 'consolidated-family-tv')
  const familyToken = await family.login('family', 'fixture family password')
  assert.equal(
    (await family.json('GET', `/Items/${oldSeason.Id}`, { token: familyToken })).status,
    200,
  )
  const plan = await f.call('manage/title-consolidations/preview', 'POST', {
    survivorId: first,
    absorbedIds: [dated],
  })
  assert.equal(plan.status, 200, JSON.stringify(plan.body))
  const confirmed = await f.call('manage/title-consolidations', 'POST', {
    survivorId: first,
    absorbedIds: [dated],
    digest: plan.body.digest,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  const old = await client.json('GET', `/Items/${oldId}`, { token })
  assert.equal(old.status, 200, old.text)
  assert.equal(old.body.Id, survivorId)
  assert.equal(old.body.Type, 'Series')
  const season = await client.json('GET', `/Items/${oldSeason.Id}`, { token })
  assert.equal(season.status, 200, season.text)
  assert.equal(season.body.Type, 'Season')
  assert.equal(season.body.SeriesId, survivorId)
  assert.equal(season.body.IndexNumber, oldSeason.IndexNumber)
  const seasonEpisodes = await client.json('GET', `/Items?ParentId=${oldSeason.Id}`, { token })
  assert.deepEqual(
    seasonEpisodes.body.Items.map((e: any) => e.Id),
    oldSeasonEpisodes,
    'episodes keep their ids under the surviving season',
  )
  assert.equal(
    f.store.one(
      "SELECT native_id FROM jellyfin_compat_aliases WHERE alias=? AND kind='season'",
      oldSeason.Id,
    )!.native_id,
    `${dated}:${oldSeason.IndexNumber}`,
    'the alias row is not rewritten',
  )
  const familyProfile = f.store.one(
    'SELECT id FROM profiles WHERE account_id=? ORDER BY rowid LIMIT 1',
    f.family,
  )!.id as string
  writeScope(f.store, {
    subject: 'profile',
    subjectId: familyProfile,
    libraries: ['films'],
    origin: 'native',
    sourceRef: null,
    actorId: null,
    at: Date.now(),
  })
  assert.equal(
    (await family.json('GET', `/Items/${oldSeason.Id}`, { token: familyToken })).status,
    404,
    'the surviving season is checked against the current profile scope',
  )
  const viaOld = await client.json('GET', `/Shows/${oldId}/Episodes`, { token })
  const viaSurvivor = await client.json('GET', `/Shows/${survivorId}/Episodes`, { token })
  assert.equal(viaOld.status, 200, viaOld.text)
  assert.deepEqual(
    viaOld.body.Items.map((e: any) => e.Id),
    viaSurvivor.body.Items.map((e: any) => e.Id),
  )
  const after = await client.json('GET', '/Items?Recursive=true&IncludeItemTypes=Series', {
    token,
  })
  assert.ok(!after.body.Items.some((s: any) => s.Id === oldId), after.text)
  assert.equal((await client.json('GET', `/Items/${'f'.repeat(32)}`, { token })).status, 404)
})

test('stored ratings are read in batches without creating migration tables', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'ratings-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(join(root, 'lantern.sqlite'), {})
  t.after(() => store.close())
  const tables = () =>
    store.all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map((r) => r.name)
  const before = tables()
  assert.equal(migratedTitleRatings(store, ['missing']).size, 0)
  assert.deepEqual(tables(), before)
  const { f } = await movedHousehold(t)
  const blade = f.store.one(
    "SELECT native_id FROM external_identities WHERE source='jellyfin' AND kind='movie' AND external_id=?",
    JF.blade,
  )!.native_id as string
  const many = [...Array.from({ length: 700 }, (_, i) => `absent-${i}`), blade]
  assert.deepEqual(
    [...migratedTitleRatings(f.store, many)].map(([id, r]) => [id, { ...r }]),
    [[blade, { communityRating: 7.9, criticRating: null }]],
  )
})
