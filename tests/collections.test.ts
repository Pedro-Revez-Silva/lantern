import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { tvFixture } from './helpers/tv.ts'
import { Store } from '../src/server/store.ts'
import {
  collections,
  collectionDetails,
  createCollection,
  editCollection,
  collectTitle,
  recommendationFeedback,
  saveRecommendationFeedback,
} from '../src/server/collections.ts'
import { feed, titleRow, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'

async function fixture(t: TestContext, persistent = false) {
  const f = await tvFixture(t, persistent)
  f.store.run(
    `INSERT INTO titles (id,name,age_rating,genres) VALUES ('family','Family',6,'["Comedy"]'),('adult','Adult',18,'["Drama"]'),('unknown','Unknown',NULL,'[]'),('other','Other family',6,'["Comedy"]')`,
  )
  return f
}
test('collections are profile-private, bounded and reversible without changing catalogue or viewing state', async (t) => {
  const f = await fixture(t)
  const collection = createCollection(f.store, f.owner, '  Weekend  ', ' Family plans ')
  assert.equal(collection.name, 'Weekend')
  collectTitle(f.store, f.owner, collection.id, 'family', true)
  collectTitle(f.store, f.owner, collection.id, 'adult', true)
  collectTitle(f.store, f.owner, collection.id, 'family', true)
  assert.equal(collectionDetails(f.store, f.owner, collection.id).count, 2)
  assert.equal(collections(f.store, f.owner, false, 'family')[0].included, true)
  assert.deepEqual(collections(f.store, f.child), [])
  assert.throws(() => collectionDetails(f.store, f.child, collection.id), /unavailable/)
  assert.throws(() => collectTitle(f.store, f.child, collection.id, 'family', true), /unavailable/)
  assert.throws(() => createCollection(f.store, f.owner, 'weekend'), /different collection name/)
  f.store.run(
    'INSERT INTO progress (profile_id,title_id,item_id,position,duration) VALUES (?,?,?,?,?)',
    f.owner.id,
    'family',
    'family',
    12,
    90,
  )
  const archived = editCollection(f.store, f.owner, collection.id, {
    name: collection.name,
    description: collection.description,
    archived: true,
  })
  assert.equal(archived.archived, true)
  assert.deepEqual(collections(f.store, f.owner), [])
  assert.equal(collections(f.store, f.owner, true).length, 1)
  assert.throws(() => collectTitle(f.store, f.owner, collection.id, 'family', false), /Restore/)
  const restored = editCollection(f.store, f.owner, collection.id, {
    name: 'Evenings',
    description: '',
    archived: false,
  })
  assert.equal(restored.count, 2)
  assert.equal(
    f.store.one('SELECT position FROM progress WHERE profile_id=?', f.owner.id)!.position,
    12,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM titles')!.n, 4)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
})
test('collection visibility follows current content limits and removing hidden membership never discloses a title', async (t) => {
  const f = await fixture(t)
  const collection = createCollection(f.store, f.child, 'Family collection')
  assert.throws(() => collectTitle(f.store, f.child, collection.id, 'adult', true), /not available/)
  assert.throws(
    () => collectTitle(f.store, f.child, collection.id, 'unknown', true),
    /not available/,
  )
  collectTitle(f.store, f.child, collection.id, 'family', true)
  f.store.run("UPDATE titles SET age_rating=18 WHERE id='family'")
  const restricted = collectionDetails(f.store, f.child, collection.id)
  assert.equal(restricted.count, 0)
  assert.deepEqual(restricted.titles, [])
  assert.equal(collections(f.store, f.child)[0].count, 0)
  assert.equal(collectTitle(f.store, f.child, collection.id, 'family', false).count, 0)
})
test('recommendation feedback stays personal, adjusts recommendations and never manufactures viewing history', async (t) => {
  const f = await fixture(t)
  saveRecommendationFeedback(f.store, f.owner, 'family', 'like')
  const liked = feed(f.store, f.owner).recommended.find((title) => title.id === 'family')!
  assert.equal(liked.reason, 'Because you liked this title')
  assert.equal(recommendationFeedback(f.store, f.child, 'family').signal, null)
  saveRecommendationFeedback(f.store, f.owner, 'family', 'hide')
  assert.ok(!feed(f.store, f.owner).recommended.some((title) => title.id === 'family'))
  assert.ok(feed(f.store, f.child).recommended.some((title) => title.id === 'family'))
  assert.equal(titleRow(f.store, f.owner, 'family').id, 'family')
  saveRecommendationFeedback(f.store, f.owner, 'family', null)
  assert.ok(feed(f.store, f.owner).recommended.some((title) => title.id === 'family'))
  assert.throws(
    () => saveRecommendationFeedback(f.store, f.child, 'adult', 'like'),
    /not available/,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM progress')!.n, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
})
test('collection and feedback APIs validate ownership, input and changed profile permissions during a body read', async (t) => {
  const f = await fixture(t)
  const created = await handleRequest(
    f.store,
    f.request('collections', 'POST', { name: 'API collection' }),
  )
  assert.equal(created.status, 200)
  const collection = await created.json()
  assert.equal(
    (await handleRequest(f.store, f.request('collections', 'POST', { name: '' }))).status,
    400,
  )
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.request('recommendations/family/feedback', 'POST', { signal: 'invalid' }),
      )
    ).status,
    400,
  )
  const template = f.request(`collections/${collection.id}/titles/family`, 'POST')
  let bodyRead = false
  const request = new Request(template.url, {
    method: 'POST',
    headers: template.headers,
    body: new ReadableStream(
      {
        pull(controller) {
          bodyRead = true
          f.store.run('UPDATE profiles SET age_limit=0 WHERE id=?', f.owner.id)
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ included: true })))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    ),
    duplex: 'half',
  } as RequestInit)
  assert.equal((await handleRequest(f.store, request)).status, 404)
  assert.equal(bodyRead, true)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM collection_titles')!.n, 0)
  await selectProfile(f.store, f.device, f.child.id)
  assert.equal(
    (await handleRequest(f.store, f.request(`collections/${collection.id}`))).status,
    404,
  )
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.request(`collections/${collection.id}`, 'POST', {
          name: 'No',
          description: '',
          archived: true,
        }),
      )
    ).status,
    404,
  )
})
test('collections and feedback survive a database restart with stable identities', async (t) => {
  const f = await fixture(t, true)
  const collection = createCollection(f.store, f.owner, 'Retained')
  collectTitle(f.store, f.owner, collection.id, 'family', true)
  saveRecommendationFeedback(f.store, f.owner, 'family', 'dislike')
  const options = { ...f.store.options }
  f.store.close()
  const restarted = new Store(f.path, options)
  try {
    assert.equal(collectionDetails(restarted, f.owner, collection.id).titles[0].id, 'family')
    assert.equal(recommendationFeedback(restarted, f.owner, 'family').signal, 'dislike')
    assert.ok(!feed(restarted, f.owner).recommended.some((title) => title.id === 'family'))
  } finally {
    restarted.close()
  }
})

test('a collection change is committed before its response is built, as a playlist change is', async (t) => {
  const f = await fixture(t)
  f.store.run(`INSERT INTO titles (id,name,age_rating,genres) VALUES ('broken','Broken',6,'{')`)
  const collection = createCollection(f.store, f.owner, 'Weekend')
  f.store.run('INSERT INTO collection_titles VALUES (?,?,1)', collection.id, 'broken')
  assert.throws(() =>
    editCollection(f.store, f.owner, collection.id, {
      name: 'Renamed',
      description: '',
      archived: false,
    }),
  )
  assert.equal(
    f.store.one('SELECT name FROM collections WHERE id=?', collection.id)!.name,
    'Renamed',
  )
  assert.throws(() => collectTitle(f.store, f.owner, collection.id, 'family', true))
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM collection_titles WHERE collection_id=? AND title_id=?',
      collection.id,
      'family',
    )!.n,
    1,
  )
})
