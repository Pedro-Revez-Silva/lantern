import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JF, SERVER_ID, sourcesFixture, type SourcesFixture } from './helpers/metadata-sources.ts'

const PATH = 'manage/metadata-sources'
const identityOnly = { artwork: false, details: false, identity: true }
const review = (fx: SourcesFixture, fields: Record<string, boolean>) =>
  fx.call(`${PATH}/reviews`, 'POST', { library: 'films', kind: 'movie', start: 0, fields })
const confirm = (fx: SourcesFixture, r: { id: string; digest: string }) =>
  fx.call(`${PATH}/reviews/${r.id}/confirm`, 'POST', { digest: r.digest, acknowledge: true })
const item = (r: { items: { sourceName: string }[] }, name: string) =>
  r.items.find((i) => i.sourceName === name) as Record<string, any>
const identities = (fx: SourcesFixture) =>
  fx.store.one("SELECT COUNT(*) n FROM sqlite_master WHERE name='metadata_source_identities'")!.n
    ? fx.store
        .all(
          'SELECT source,server_id,item_id,kind,provider,provider_id,title_id,review_id FROM metadata_source_identities ORDER BY provider_id',
        )
        .map((row) => ({ ...row }))
    : []
const details = (fx: SourcesFixture) =>
  fx.store.all('SELECT id,name,year,overview,genres,poster,backdrop FROM titles ORDER BY id')
const serverId = SERVER_ID.replaceAll('-', '')

test('an identity-only review records exact TMDB provenance and changes no title field', async (t) => {
  const fx = await sourcesFixture(t)
  const before = fx.snapshot()
  const titlesBefore = details(fx)
  const blade = fx.titleOf('Blade Runner').id
  const arrival = fx.titleOf('Arrival').id

  const created = await review(fx, identityOnly)
  assert.equal(created.status, 201, created.text)
  const r = created.body
  assert.deepEqual(r.fields, identityOnly)
  assert.deepEqual(item(r, 'Blade Runner 2049').identity, {
    kind: 'movie',
    provider: 'tmdb',
    providerId: 335984,
    state: 'new',
  })
  assert.equal(item(r, 'Blade Runner 2049').state, 'ready')
  assert.deepEqual(item(r, 'Blade Runner 2049').changes, [])
  assert.deepEqual(
    [item(r, 'Blade Runner 2049').artwork.poster.state, item(r, 'Arrival').identity.state],
    ['skipped', 'new'],
  )
  assert.deepEqual(item(r, 'Heat Copy').identity, {
    kind: 'movie',
    provider: 'tmdb',
    providerId: null,
    state: 'missing',
  })
  assert.equal(item(r, 'Heat Copy').state, 'current')
  assert.equal(r.counts.ready, 2)
  assert.equal(
    fx.jellyfin.log.some((entry) => entry.url.includes('/Images/')),
    false,
  )

  const done = await confirm(fx, r)
  assert.equal(done.status, 200, done.text)
  assert.deepEqual(
    [
      done.body.titles,
      done.body.posters,
      done.body.backdrops,
      done.body.details,
      done.body.identities,
    ],
    [2, 0, 0, 0, 2],
  )
  assert.deepEqual(identities(fx), [
    {
      source: 'jellyfin',
      server_id: serverId,
      item_id: JF.arrival,
      kind: 'movie',
      provider: 'tmdb',
      provider_id: 329865,
      title_id: arrival,
      review_id: r.id,
    },
    {
      source: 'jellyfin',
      server_id: serverId,
      item_id: JF.blade,
      kind: 'movie',
      provider: 'tmdb',
      provider_id: 335984,
      title_id: blade,
      review_id: r.id,
    },
  ])
  assert.deepEqual(details(fx), titlesBefore)
  assert.deepEqual(fx.snapshot(), before)
  const audit = fx.store.all(
    'SELECT fields,before,after FROM metadata_source_changes ORDER BY title_id',
  )
  for (const row of audit) {
    assert.equal(row.fields, '["identity"]')
    assert.equal(row.before, row.after)
  }

  const again = await confirm(fx, r)
  assert.deepEqual([again.status, again.body.duplicate, again.body.identities], [200, true, 2])
  assert.equal(identities(fx).length, 2)
  assert.throws(() =>
    fx.store.run('UPDATE metadata_source_identities SET provider_id=1 WHERE title_id=?', blade),
  )
  assert.throws(() =>
    fx.store.run('DELETE FROM metadata_source_identities WHERE title_id=?', blade),
  )

  const second = await review(fx, identityOnly)
  assert.equal(second.status, 201, second.text)
  assert.equal(item(second.body, 'Blade Runner 2049').identity.state, 'recorded')
  assert.equal(item(second.body, 'Blade Runner 2049').state, 'current')
  assert.equal(second.body.canConfirm, false)
})

test('old review requests keep their exact shape and effects; identity stays opt-in', async (t) => {
  const fx = await sourcesFixture(t)
  const old = await review(fx, { artwork: true, details: true })
  assert.equal(old.status, 201, old.text)
  assert.equal(
    fx.store.one('SELECT fields FROM metadata_source_reviews WHERE id=?', old.body.id)!.fields,
    '{"artwork":true,"details":true}',
  )
  assert.deepEqual(old.body.fields, { artwork: true, details: true, identity: false })
  for (const entry of old.body.items) assert.equal(entry.identity, null)
  const done = await confirm(fx, old.body)
  assert.equal(done.status, 200, done.text)
  assert.equal('identities' in done.body, false)
  assert.deepEqual(identities(fx), [])
  assert.equal((await review(fx, { artwork: false, details: false })).status, 400)
  assert.equal((await review(fx, { artwork: false, details: false, identity: false })).status, 400)
  assert.equal(
    (await review(fx, { artwork: false, details: false, identity: true, extra: true })).status,
    400,
  )
})

test('identity conflicts are refused, never merged, and rechecked at confirmation', async (t) => {
  const fx = await sourcesFixture(t)
  const blade = fx.titleOf('Blade Runner').id
  const arrival = fx.titleOf('Arrival').id
  const heatCopy = fx.titleOf('Heat Copy').id
  fx.store.run(
    "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,329865,'movie','{}')",
    arrival,
  )
  fx.store.run(
    `UPDATE titles SET external_ids='{"tmdb":335984}' WHERE kind='series' AND id IN (SELECT id FROM titles WHERE kind='series' LIMIT 1)`,
  )
  const linked = await review(fx, identityOnly)
  assert.equal(linked.status, 201, linked.text)
  assert.equal(item(linked.body, 'Arrival').identity.state, 'linked')
  assert.equal(item(linked.body, 'Arrival').state, 'current')
  assert.equal(item(linked.body, 'Blade Runner 2049').identity.state, 'new')

  fx.store.run(`UPDATE titles SET external_ids='{"tmdb":335984}' WHERE id=?`, heatCopy)
  const taken = await review(fx, identityOnly)
  assert.equal(item(taken.body, 'Blade Runner 2049').state, 'conflict')
  assert.match(
    item(taken.body, 'Blade Runner 2049').reason,
    /Another Lantern title is already matched/,
  )
  fx.store.run(`UPDATE titles SET external_ids='{}' WHERE id=?`, heatCopy)

  const pending = await review(fx, identityOnly)
  assert.equal(item(pending.body, 'Blade Runner 2049').identity.state, 'new')
  fx.store.run(
    "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,335984,'movie','{}')",
    heatCopy,
  )
  const raced = await confirm(fx, pending.body)
  assert.equal(raced.status, 409)
  assert.match(raced.body.error, /matched this TMDB title since the review/)
  assert.deepEqual(identities(fx), [])
  fx.store.run('DELETE FROM title_metadata WHERE title_id=?', heatCopy)

  fx.jellyfin.items.find((i) => i.Id === JF.heatCopy)!.ProviderIds = { Tmdb: '335984' }
  const duplicate = await review(fx, identityOnly)
  for (const name of ['Blade Runner 2049', 'Heat Copy']) {
    assert.equal(item(duplicate.body, name).state, 'conflict')
    assert.match(item(duplicate.body, name).reason, /report the same TMDB title/)
  }
  fx.jellyfin.items.find((i) => i.Id === JF.heatCopy)!.ProviderIds = {}

  const accepted = await confirm(fx, (await review(fx, identityOnly)).body)
  assert.equal(accepted.status, 200, accepted.text)
  assert.equal(accepted.body.identities, 1)
  fx.jellyfin.items.find((i) => i.Id === JF.blade)!.ProviderIds = { Tmdb: '111' }
  const changed = await review(fx, identityOnly)
  assert.equal(item(changed.body, 'Blade Runner 2049').state, 'conflict')
  assert.match(item(changed.body, 'Blade Runner 2049').reason, /recorded with another TMDB title/)
  assert.deepEqual(
    identities(fx).map((row) => [row.title_id, row.provider_id]),
    [[blade, 335984]],
  )
})
