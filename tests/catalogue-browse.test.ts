import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { active, selectProfile, titleDto, titleRow, catalogue } from '../src/server/domain.ts'
import type { CataloguePage, Title } from '../src/lib/types.ts'
import { catalogueFixture } from './helpers/catalogue-browse.ts'

function expansionCounter(store: Parameters<typeof catalogue>[0]) {
  let count = 0
  const all = store.all.bind(store)
  store.all = ((sql: string, ...args: unknown[]) => {
    const rows = all(
      sql,
      ...(args as Parameters<typeof all> extends [string, ...infer V] ? V : never),
    )
    if (sql.startsWith('SELECT * FROM episodes WHERE title_id=')) count += rows.length
    return rows
  }) as typeof store.all
  return () => count
}

test('facets and an empty watchlist do not expand any of the 4000 episodes', async (t) => {
  const f = await catalogueFixture(t)
  const expanded = expansionCounter(f.store)
  const facets = await f.get('catalogue/facets')
  assert.deepEqual(facets.years, [2030, 2010])
  assert.equal(facets.libraries[0].id, 'fixture')
  assert.equal(expanded(), 0, 'facet metadata must not read episode DTOs')
  assert.deepEqual(await f.get('list'), [])
  assert.equal(expanded(), 0, 'an empty watchlist must not read unrelated episodes')
  f.store.run("INSERT INTO watchlist VALUES (?, 'title-020')", f.owner)
  const list = (await f.get('list')) as Title[]
  assert.equal(list.length, 1)
  assert.equal(list[0].episodes.length, 40)
  assert.equal(expanded(), 40)
})

test('paged cards are bounded, complete across pages and match full legacy title identity and availability', async (t) => {
  const f = await catalogueFixture(t)
  const expanded = expansionCounter(f.store)
  const ids: string[] = []
  for (const offset of [0, 48, 96]) {
    const page = (await f.get(`catalogue/page?offset=${offset}&limit=48`)) as CataloguePage
    assert.equal(page.total, 120)
    assert.equal(page.offset, offset)
    assert.equal(page.items.length, offset === 96 ? 24 : 48)
    assert.ok(JSON.stringify(page).length < 30000)
    assert.ok(page.items.every((item) => !('episodes' in item) && !('subtitles' in item)))
    ids.push(...page.items.map((item) => item.id))
  }
  assert.equal(new Set(ids).size, 120)
  assert.equal(expanded(), 0)
  const legacy = catalogue(f.store, active(f.store, f.device))
  assert.deepEqual(
    ids,
    legacy.map((title) => title.id),
  )
  const page = (await f.get('catalogue/page')) as CataloguePage
  assert.deepEqual(
    page.items,
    legacy.slice(0, 48).map((title) => ({
      id: title.id,
      name: title.name,
      kind: title.kind,
      year: title.year,
      genres: title.genres,
      poster: title.poster,
      backdrop: title.backdrop,
      available: title.available,
      requested: title.requested,
      resumeProgress: title.playbackAction === 'resume' ? title.progress : null,
      library: title.library,
    })),
  )
})

test('browse filters, progress and filesystem facts are fresh and remain profile-scoped', async (t) => {
  const f = await catalogueFixture(t)
  f.store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?, 'title-000', 'title-000', 10,100,0)",
    f.owner,
  )
  f.store.run("INSERT INTO favorites VALUES (?, 'title-000')", f.owner)
  const page = (await f.get('catalogue/page?watched=progress&favorite=true')) as CataloguePage
  assert.equal(page.total, 1)
  assert.equal(page.items[0].resumeProgress, 0.1)
  assert.equal((await f.get('catalogue/page?kind=series&year=2030')).total, 0)
  assert.equal((await f.get('catalogue/page?q=title-01&sort=name')).total, 10)
  await rm(join(f.media, 'title-000-file-0.mp4'))
  assert.equal((await f.get('catalogue/page?favorite=true')).items[0].available, false)
  assert.equal((await f.get('catalogue/page?favorite=true&available=true')).total, 0)
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('browse-child',?,'Child','sage',8)",
    f.account,
  )
  await selectProfile(f.store, f.device, 'browse-child')
  assert.equal((await f.get()).total, 0)
  assert.deepEqual((await f.get('catalogue/facets')).years, [])
  f.store.run("UPDATE titles SET age_rating=6 WHERE id='title-001'")
  const child = (await f.get()) as CataloguePage
  assert.equal(child.total, 1)
  assert.equal(child.items[0].resumeProgress, null)
  await selectProfile(f.store, f.device, f.owner)
  await rename(f.media, f.media + '-offline')
  assert.equal((await f.get('catalogue/page?available=true')).total, 0)
  assert.deepEqual((await f.get('catalogue/page?offset=1000000')).items, [])
})

test('page bounds and duplicate or unknown parameters are refused without reading media', async (t) => {
  const f = await catalogueFixture(t)
  const expanded = expansionCounter(f.store)
  for (const query of [
    'limit=0',
    'limit=61',
    'limit=1e1',
    'offset=-1',
    'offset=1000001',
    'offset=01',
    'limit=4&limit=5',
    'path=/outside',
  ])
    assert.equal((await f.request('catalogue/page?' + query)).status, 400, query)
  assert.equal(expanded(), 0)
  const profile = active(f.store, f.device)
  const expected = titleDto(f.store, profile, titleRow(f.store, profile, 'title-000'))
  assert.deepEqual(await f.get('catalogue?q=title-000'), [JSON.parse(JSON.stringify(expected))])
})

test('oldest-first pages use Lantern name order between titles from the same year', async (t) => {
  const f = await catalogueFixture(t)
  f.store.run(
    "INSERT INTO titles(id,name,kind,age_rating,year) VALUES ('eclair','Éclair','movie',7,2000),('zulu','Zulu','movie',7,2000),('earlier','Earlier','movie',7,1999)",
  )
  for (const [offset, id] of ['earlier', 'eclair', 'zulu'].entries()) {
    const page = (await f.get(
      `catalogue/page?limit=1&sort=oldest&offset=${offset}`,
    )) as CataloguePage
    assert.deepEqual(
      page.items.map((item) => item.id),
      [id],
    )
  }
})
