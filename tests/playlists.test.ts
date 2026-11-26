import test from 'node:test'
import assert from 'node:assert/strict'
import { id } from '../src/server/store.ts'
import { migrationFixture } from './helpers/jellyfin-migration.ts'

async function fixture(t: Parameters<typeof migrationFixture>[0]) {
  const f = await migrationFixture(t)
  const child = id()
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES (?,?,'Child','sage',10,0)",
    child,
    f.accountId,
  )
  const childRaw = await f.session(f.accountId, child)
  const familyRaw = await f.session(f.family, f.familyOwner)
  const episodes = f.store
    .all('SELECT id FROM episodes WHERE title_id=? ORDER BY season,number', f.titles.show)
    .map((r) => r.id as string)
  return {
    ...f,
    child,
    episodes,
    mine: (path: string, method = 'GET', body?: unknown) =>
      f.call(`playlists${path}`, method, body),
    kid: (path: string, method = 'GET', body?: unknown) =>
      f.callAs(childRaw, child, `playlists${path}`, method, body),
    other: (path: string, method = 'GET', body?: unknown) =>
      f.callAs(familyRaw, f.familyOwner, `playlists${path}`, method, body),
  }
}

test('ordered playlists keep repeats, positions and episode identity under revisioned native edits', async (t) => {
  const f = await fixture(t)
  const created = await f.mine('', 'POST', { name: 'Evening', description: 'Two films' })
  assert.equal(created.status, 201)
  let list = created.body
  for (const entry of [
    { titleId: f.titles.blade },
    { titleId: f.titles.show, episodeId: f.episodes[1] },
    { titleId: f.titles.blade },
    { titleId: f.titles.arrival },
  ]) {
    const added = await f.mine(`/${list.id}/entries`, 'POST', { ...entry, revision: list.revision })
    assert.equal(added.status, 200, JSON.stringify(added.body))
    list = added.body
  }
  assert.deepEqual(
    list.entries.map((e: any) => [e.position, e.title.id, e.episode?.id ?? null]),
    [
      [1, f.titles.blade, null],
      [2, f.titles.show, f.episodes[1]],
      [3, f.titles.blade, null],
      [4, f.titles.arrival, null],
    ],
  )
  assert.equal(
    (await f.mine(`/${list.id}/entries`, 'POST', { titleId: f.titles.arrival, revision: 1 }))
      .status,
    409,
    'a stale revision never overwrites a newer edit',
  )
  assert.equal(
    (
      await f.mine(`/${list.id}/entries`, 'POST', {
        titleId: f.titles.show,
        revision: list.revision,
      })
    ).status,
    404,
    'a whole series is never a playlist entry',
  )
  assert.equal(
    (
      await f.mine(`/${list.id}/entries`, 'POST', {
        titleId: f.titles.blade,
        episodeId: f.episodes[0],
        revision: list.revision,
      })
    ).status,
    404,
    'an episode must belong to its title',
  )
  const [first, , third, fourth] = list.entries
  list = (
    await f.mine(`/${list.id}/entries/${fourth.id}/move`, 'POST', {
      before: first.id,
      revision: list.revision,
    })
  ).body
  list = (
    await f.mine(`/${list.id}/entries/${third.id}/remove`, 'POST', { revision: list.revision })
  ).body
  assert.deepEqual(
    list.entries.map((e: any) => e.title.id),
    [f.titles.arrival, f.titles.blade, f.titles.show],
  )
  list = (
    await f.mine(`/${list.id}/entries/${first.id}/move`, 'POST', {
      before: null,
      revision: list.revision,
    })
  ).body
  assert.deepEqual(
    list.entries.map((e: any) => e.title.id),
    [f.titles.arrival, f.titles.show, f.titles.blade],
  )
  const renamed = await f.mine(`/${list.id}`, 'POST', {
    name: 'Late evening',
    description: '',
    revision: list.revision,
  })
  assert.equal(renamed.body.name, 'Late evening')
  assert.equal((await f.mine('')).body[0].count, 3)
  assert.equal(
    (await f.mine(`/${list.id}/delete`, 'POST', { revision: list.revision })).status,
    409,
  )
  assert.equal(
    (await f.mine(`/${list.id}/delete`, 'POST', { revision: renamed.body.revision })).status,
    200,
  )
  assert.equal((await f.mine(`/${list.id}`)).status, 404)
  assert.equal(
    Number(f.store.one('SELECT COUNT(*) n FROM playlist_entries WHERE playlist_id=?', list.id)!.n),
    0,
  )
  assert.equal((await f.mine('', 'PUT', {})).status, 405)
  assert.equal((await f.mine('', 'POST', { name: '' })).status, 400)
})

test('playlists are private to one profile and never reveal entries its limits hide', async (t) => {
  const f = await fixture(t)
  f.store.run('UPDATE titles SET age_rating=6 WHERE id=?', f.titles.show)
  const kidList = (await f.kid('', 'POST', { name: 'Mine' })).body
  let list = (
    await f.kid(`/${kidList.id}/entries`, 'POST', { titleId: f.titles.kids, revision: 1 })
  ).body
  assert.equal(
    (
      await f.kid(`/${list.id}/entries`, 'POST', {
        titleId: f.titles.adult,
        revision: list.revision,
      })
    ).status,
    404,
    'a hidden title is refused like a missing one',
  )
  list = (
    await f.kid(`/${list.id}/entries`, 'POST', {
      titleId: f.titles.show,
      episodeId: f.episodes[0],
      revision: list.revision,
    })
  ).body
  assert.equal(list.count, 2)
  f.store.run(
    'INSERT INTO playlist_entries (id,playlist_id,position,title_id,episode_id,added_at) VALUES (?,?,?,?,NULL,?)',
    id(),
    list.id,
    1,
    f.titles.adult,
    Date.now(),
  )
  const seen = (await f.kid(`/${list.id}`)).body
  assert.deepEqual(
    seen.entries.map((e: any) => [e.position, e.title.id]),
    [
      [1, f.titles.kids],
      [2, f.titles.show],
    ],
  )
  assert.ok(!JSON.stringify(seen).includes(f.titles.adult))
  assert.equal((await f.kid('')).body[0].count, 2)
  const hidden = f.store.one(
    'SELECT id FROM playlist_entries WHERE playlist_id=? AND title_id=?',
    list.id,
    f.titles.adult,
  )!.id
  assert.equal(
    (await f.kid(`/${list.id}/entries/${hidden}/remove`, 'POST', { revision: seen.revision }))
      .status,
    404,
  )
  assert.equal(
    (
      await f.kid(`/${list.id}/entries/${seen.entries[0].id}/move`, 'POST', {
        before: hidden,
        revision: seen.revision,
      })
    ).status,
    404,
  )
  assert.equal((await f.mine(`/${list.id}`)).status, 404)
  assert.equal((await f.other(`/${list.id}`)).status, 404)
  assert.deepEqual((await f.other('')).body, [])
  assert.equal(
    (await f.other(`/${list.id}`, 'POST', { name: 'x', description: '', revision: 1 })).status,
    404,
  )
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.child)
  assert.equal((await f.kid(`/${list.id}`)).body.count, 3)
})

test('a profile is limited to its playlist allowance and the collection API is unchanged', async (t) => {
  const f = await fixture(t)
  assert.deepEqual((await f.mine('')).body, [])
  for (let n = 0; n < 200; n++)
    f.store.run(
      'INSERT INTO playlists (id,profile_id,name,description,revision,created_at,updated_at) VALUES (?,?,?,?,1,?,?)',
      id(),
      f.owner,
      `List ${n}`,
      '',
      n,
      n,
    )
  assert.equal((await f.mine('', 'POST', { name: 'One more' })).status, 409)
  const collection = await f.call('collections', 'POST', { name: 'Kept', description: '' })
  assert.equal(collection.status, 200)
  assert.deepEqual(Object.keys(collection.body).sort(), [
    'archived',
    'count',
    'description',
    'id',
    'name',
    'titles',
    'updatedAt',
  ])
})

test('an episode entry never carries hidden sibling episodes, seasons or next-episode state', async (t) => {
  const f = await fixture(t)
  const episodes = f.store
    .all(
      'SELECT e.id FROM episodes e WHERE e.title_id=? AND EXISTS (SELECT 1 FROM files f WHERE f.episode_id=e.id) ORDER BY season,number',
      f.titles.show,
    )
    .map((r) => r.id as string)
  assert.ok(episodes.length >= 2)
  let list = (await f.other('', 'POST', { name: 'Two episodes' })).body
  for (const episodeId of episodes.slice(0, 2))
    list = (
      await f.other(`/${list.id}/entries`, 'POST', {
        titleId: f.titles.show,
        episodeId,
        revision: list.revision,
      })
    ).body
  f.store.run(
    "UPDATE files SET library_id='films' WHERE episode_id IN (?,?)",
    episodes[1],
    episodes[2] ?? episodes[1],
  )
  const scoped = await f.call('manage/library-access', 'POST', {
    subject: 'profile',
    subjectId: f.familyOwner,
    libraries: ['series'],
    revision: 0,
  })
  assert.equal(scoped.status, 200, JSON.stringify(scoped.body))
  const seen = await f.other(`/${list.id}`)
  assert.equal(seen.body.count, 1)
  assert.deepEqual(
    seen.body.entries.map((e: any) => e.episode.id),
    [episodes[0]],
  )
  for (const hidden of episodes.slice(1))
    assert.ok(!JSON.stringify(seen.body).includes(hidden), 'no hidden episode identifier')
  const renamed = await f.other(`/${list.id}`, 'POST', {
    name: 'Renamed',
    description: '',
    revision: seen.body.revision,
  })
  for (const hidden of episodes.slice(1))
    assert.ok(!JSON.stringify(renamed.body).includes(hidden), 'mutation replies are safe too')
  const listed = await f.other('')
  for (const hidden of episodes.slice(1)) assert.ok(!JSON.stringify(listed.body).includes(hidden))
})
