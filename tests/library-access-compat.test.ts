import test from 'node:test'
import assert from 'node:assert/strict'
import { migrationFixture } from './helpers/jellyfin-migration.ts'
import { handleJellyfinRequest } from '../src/server/jellyfin-compat/router.ts'
import { active, saveProgress } from '../src/server/domain.ts'
import { digest } from '../src/server/store.ts'
import { ensureJellyfinMigrationSchema } from '../src/server/jellyfin-migration-store.ts'

const COMPAT_SERVER = 'abcdefabcdefabcdefabcdefabcdef12'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>

function compatClient(f: Fixture) {
  const compat = async (path: string, token?: string, body?: unknown) => {
    const response = await handleJellyfinRequest(
      f.store,
      new Request(`http://lantern.test/jellyfin${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: `MediaBrowser Client="Fixture", Device="Test", DeviceId="scope-device", Version="1.0"${token ? `, Token="${token}"` : ''}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      '/jellyfin',
    )
    const text = await response.text()
    return {
      status: response.status,
      body: response.headers.get('Content-Type')?.startsWith('image/')
        ? text
        : text
          ? JSON.parse(text)
          : null,
    }
  }
  const login = async (username: string, password: string) => {
    const reply = await compat('/Users/AuthenticateByName', undefined, {
      Username: username,
      Pw: password,
    })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    return reply.body.AccessToken as string
  }
  return { compat, login }
}

test('the Jellyfin-compatible API applies the same native library scope as the native API', async (t) => {
  const f = await migrationFixture(t, {
    storeOptions: { jellyfinCompat: { enabled: true, serverId: COMPAT_SERVER } },
  })
  const { compat, login } = compatClient(f)
  const names = async (token: string) =>
    (
      await compat('/Items?Recursive=true&IncludeItemTypes=Movie,Series&Limit=200', token)
    ).body.Items.map((i: any) => i.Name).sort()
  const folders = async (token: string) =>
    (await compat('/Library/MediaFolders', token)).body.Items.map((i: any) => i.Name).sort()

  const set = async (libraries: string[] | null, revision: number) => {
    const reply = await f.call('manage/library-access', 'POST', {
      subject: 'profile',
      subjectId: f.familyOwner,
      libraries,
      revision,
    })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
  }
  await set(['films'], 0)
  const family = await login('family', 'fixture family password')
  const owner = await login('owner', 'fixture owner password')
  const familyNative = (
    await (async () => {
      const raw = await f.session(f.family, f.familyOwner)
      return (await f.callAs(raw, f.familyOwner, 'catalogue/page?limit=60')).body.items.map(
        (i: any) => i.name,
      )
    })()
  ).sort()
  const familyCompat = await names(family)
  assert.deepEqual(familyCompat, [
    'Adult Film',
    'Arrival',
    'Blade Runner',
    'Edited Film',
    'Heat',
    'Kids Film',
  ])
  assert.deepEqual(familyNative, familyCompat)
  assert.deepEqual(await folders(family), ['Films'])
  assert.deepEqual(await folders(owner), ['Films', 'Series'])
  assert.ok((await names(owner)).includes('Show One'))
  const show = (await compat('/Items?Recursive=true&IncludeItemTypes=Series&Limit=50', owner)).body
    .Items[0].Id
  assert.equal((await compat(`/Items/${show}`, family)).status, 404)
  await set(['series'], 1)
  assert.deepEqual(await names(family), ['Show One', 'Split A', 'Split B'])
  assert.deepEqual(await folders(family), ['Series'])
})

test('Jellyfin episode and still routes check the episode library within a visible series', async (t) => {
  const f = await migrationFixture(t, {
    storeOptions: { jellyfinCompat: { enabled: true, serverId: COMPAT_SERVER } },
  })
  const { compat, login } = compatClient(f)
  const owner = await login('owner', 'fixture owner password')
  const series = (await compat('/Items?IncludeItemTypes=Series&SearchTerm=Show%20One', owner)).body
    .Items[0].Id
  const [shown, hidden] = (await compat(`/Shows/${series}/Episodes`, owner)).body.Items
  const native = f.store.all<{ id: string }>(
    'SELECT id FROM episodes WHERE title_id=? ORDER BY season,number',
    f.titles.show,
  )[1].id
  const still = Buffer.from('fixture still')
  ensureJellyfinMigrationSchema(f.store)
  f.store.run(
    "INSERT INTO jellyfin_migration_episode_art VALUES (?,?,'image/png',1,1,?,?,?,?,?,'fixture',0)",
    native,
    'a'.repeat(64),
    still.length,
    still,
    COMPAT_SERVER,
    'hidden',
    'tag',
  )
  f.store.run("UPDATE files SET library_id='films' WHERE episode_id=?", native)
  const scoped = await f.call('manage/library-access', 'POST', {
    subject: 'profile',
    subjectId: f.familyOwner,
    libraries: ['series'],
    revision: 0,
  })
  assert.equal(scoped.status, 200)
  const family = await login('family', 'fixture family password')
  const image = `/Items/${hidden.Id}/Images/Primary`
  assert.equal((await compat(image, owner)).body, still.toString())
  assert.equal((await compat(`/Items/${shown.Id}`, family)).status, 200)
  for (const path of [
    `/Items/${hidden.Id}`,
    `/Items/${hidden.Id}/Intros`,
    `/MediaSegments/${hidden.Id}`,
    image,
  ])
    assert.equal((await compat(path, family)).status, 404, path)
  const ids = await compat(`/Items?Ids=${shown.Id},${hidden.Id}`, family)
  assert.equal(ids.body.TotalRecordCount, 1)
  assert.deepEqual(
    ids.body.Items.map((item: any) => item.Id),
    [shown.Id],
  )
  const resumable = '/Items?IncludeItemTypes=Series&Filters=IsResumable'
  const played = '/Items?IncludeItemTypes=Series&SortBy=DatePlayed&SortOrder=Descending'
  const before = await compat(played, family)
  f.store.run(
    "INSERT INTO progress(profile_id,item_id,title_id,position,duration,completed,activity_order,updated_at) VALUES (?,?,?,15,100,0,99,'2026-11-26 15:30:00')",
    f.familyOwner,
    native,
    f.titles.show,
  )
  assert.equal((await compat(resumable, family)).body.TotalRecordCount, 0)
  assert.deepEqual((await compat(played, family)).body, before.body)
})

test('Jellyfin played filters judge a series only by the episodes the profile may see', async (t) => {
  const f = await migrationFixture(t, {
    storeOptions: { jellyfinCompat: { enabled: true, serverId: COMPAT_SERVER } },
  })
  const { compat, login } = compatClient(f)
  const raw = await f.session(f.family, f.familyOwner)
  const profile = active(f.store, digest(raw))!
  const permitted = f.store.one(
    'SELECT id FROM episodes WHERE title_id=? ORDER BY season,number LIMIT 1',
    f.titles.show,
  )!.id as string
  f.store.run("UPDATE files SET library_id='films' WHERE title_id=?", f.titles.show)
  f.store.run("UPDATE files SET library_id='series' WHERE episode_id=?", permitted)
  saveProgress(f.store, profile, f.titles.show, permitted, 100, 100, true)
  const scoped = await f.call('manage/library-access', 'POST', {
    subject: 'profile',
    subjectId: f.familyOwner,
    libraries: ['series'],
    revision: 0,
  })
  assert.equal(scoped.status, 200, JSON.stringify(scoped.body))
  const family = await login('family', 'fixture family password')
  const listed = async (played: boolean) =>
    (
      await compat(
        `/Items?Recursive=true&IncludeItemTypes=Series&IsPlayed=${played}&Limit=200`,
        family,
      )
    ).body.Items.map((i: any) => i.Name)
  const before = { played: await listed(true), unplayed: await listed(false) }
  assert.ok(before.played.includes('Show One'))
  assert.ok(!before.unplayed.includes('Show One'))
  f.store.run("UPDATE files SET present=0 WHERE title_id=? AND library_id='films'", f.titles.show)
  assert.deepEqual({ played: await listed(true), unplayed: await listed(false) }, before)
})
