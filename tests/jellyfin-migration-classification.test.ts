import test from 'node:test'
import assert from 'node:assert/strict'
import { JF, USERS, migrationFixture } from './helpers/jellyfin-migration.ts'
import { sourceClassification } from '../src/server/jellyfin-migration-classification.ts'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>

const rate = (f: Fixture, itemId: string, rating: string | null) => {
  const item = f.jellyfin.items.find((i) => i.Id === itemId)!
  if (rating === null) delete item.OfficialRating
  else item.OfficialRating = rating
}

const ageOf = (f: Fixture, titleId: string) =>
  f.store.one('SELECT age_rating FROM titles WHERE id=?', titleId)!.age_rating as number | null

const ages = (f: Fixture) =>
  Object.fromEntries(Object.entries(f.titles).map(([key, id]) => [key, ageOf(f, id)]))

async function review(f: Fixture, start: Record<string, unknown> = { classification: true }) {
  const started = await f.call(`${f.base}/migrations`, 'POST', {
    libraries: ['films', 'series'],
    ...start,
  })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  return f.drive(started.body.id)
}

async function confirmAndApply(f: Fixture, view: any) {
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  const done = await f.drive(view.id, (state) => state !== 'applying')
  assert.equal(done.state, 'completed', JSON.stringify(done.problem))
  return done
}

async function kidSees(f: Fixture) {
  const profile = f.store.one(
    "SELECT native_id FROM external_identities WHERE source='jellyfin' AND kind='user' AND external_id=?",
    USERS.kid,
  )!.native_id as string
  const raw = await f.session(f.family, profile)
  const page = await f.callAs(raw, profile, 'catalogue/page?limit=60')
  return (page.body.items as { name: string }[]).map((i) => i.name).sort()
}

test('the rating rule accepts only explicit ages for Lantern’s country', () => {
  const cases: [string, string, number | null, string | null][] = [
    ['PT-M/12', 'PT', 12, null],
    ['PT-12', 'PT', 12, null],
    ['PT-M/3', 'PT', 3, null],
    ['PT-12AP', 'PT', null, 'not-an-age'],
    ['PT-Públicos', 'PT', null, 'not-an-age'],
    ['PT-NR/T', 'PT', null, 'not-an-age'],
    ['M/12', 'PT', null, 'other-country'],
    ['14', 'PT', null, 'other-country'],
    ['US-PG', 'PT', null, 'other-country'],
    ['FSK-12', 'PT', null, 'other-country'],
    ['14', 'US', null, 'other-country'],
    ['M/6', 'US', null, 'other-country'],
    ['6+', 'US', null, 'other-country'],
    ['US-14', 'US', 14, null],
    ['TV-14', 'US', 14, null],
    ['PG-13', 'US', null, 'not-an-age'],
    ['R', 'US', null, 'not-an-age'],
    ['PT-M/12', 'US', null, 'other-country'],
  ]
  assert.deepEqual(
    cases.map(([rating, country]) => {
      const result = sourceClassification(rating, country)
      return [rating, country, result.age, result.reason]
    }),
    cases,
  )
})

test('an age-limited person can see a title Jellyfin rated with an explicit age for Lantern’s country', async (t) => {
  const f = await migrationFixture(t)
  rate(f, JF.arrival, 'PT-M/6')
  rate(f, JF.heat, 'R')
  rate(f, JF.edited, 'PT-12AP')
  rate(f, JF.show, 'PT-6')
  rate(f, JF.blade, 'M/16')
  rate(f, JF.kids, 'PT-M/16')
  rate(f, JF.adult, 'US-PG')
  const before = ages(f)
  let view = await review(f)
  const ref = view.users.find((u: any) => u.name === 'kid').ref
  view = (
    await f.call(`${f.base}/migrations/${view.id}/users/${ref}`, 'POST', {
      decision: { kind: 'new-profile', accountId: f.family, name: 'Kid' },
    })
  ).body
  assert.equal(view.options.classification, true)
  assert.equal(view.summary.classificationCountry, 'PT')
  assert.equal(view.summary.planned.classified, 2)
  assert.deepEqual(
    [...view.summary.unclassifiedRatings].sort((a: any, b: any) => a.label.localeCompare(b.label)),
    [
      { label: 'M/16', reason: 'other-country', titles: 1 },
      { label: 'PT-12AP', reason: 'not-an-age', titles: 1 },
    ],
  )
  assert.deepEqual(before, {
    blade: null,
    arrival: null,
    edited: null,
    kids: 6,
    adult: 18,
    show: null,
  })
  await confirmAndApply(f, view)
  assert.deepEqual(ages(f), { blade: null, arrival: 6, edited: null, kids: 6, adult: 18, show: 6 })
  assert.deepEqual(
    f.store
      .all(
        "SELECT title_id FROM jellyfin_migration_fields WHERE field='age_rating' ORDER BY title_id",
      )
      .map((r) => r.title_id),
    [f.titles.arrival, f.titles.show].sort(),
  )
  assert.deepEqual(await kidSees(f), ['Arrival', 'Kids Film', 'Show One'])
})

test('old-shape requests and older stored or applying migrations never write classifications', async (t) => {
  const f = await migrationFixture(t)
  rate(f, JF.arrival, 'PT-M/6')
  rate(f, JF.show, 'PT-M/6')
  const legacy = await review(f, {})
  assert.equal(legacy.options.classification, false)
  assert.equal(legacy.summary.classificationCountry, undefined)
  assert.equal(legacy.summary.planned.classified, 0)
  await confirmAndApply(f, legacy)
  assert.deepEqual([ageOf(f, f.titles.arrival), ageOf(f, f.titles.show)], [null, null])

  const chosen = await review(f)
  assert.equal(chosen.summary.planned.classified, 2)
  const { classification: _omitted, ...oldShape } = chosen.options
  const resent = await f.call(`${f.base}/migrations/${chosen.id}/options`, 'POST', {
    options: oldShape,
  })
  assert.equal(resent.status, 200, JSON.stringify(resent.body))
  assert.equal(resent.body.options.classification, false)
  assert.equal(resent.body.summary.planned.classified, 0)
  const enabled = await f.call(`${f.base}/migrations/${chosen.id}/options`, 'POST', {
    options: { ...oldShape, classification: true },
  })
  assert.equal(enabled.body.summary.planned.classified, 2)
  const confirmed = await f.call(`${f.base}/migrations/${chosen.id}/confirm`, 'POST', {
    digest: enabled.body.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  const stored = JSON.parse(
    f.store.one('SELECT options FROM jellyfin_migrations WHERE id=?', chosen.id)!.options,
  )
  delete stored.classification
  f.store.run(
    'UPDATE jellyfin_migrations SET options=? WHERE id=?',
    JSON.stringify(stored),
    chosen.id,
  )
  const done = await f.drive(chosen.id, (state) => state !== 'applying')
  assert.equal(done.state, 'completed')
  assert.deepEqual([ageOf(f, f.titles.arrival), ageOf(f, f.titles.show)], [null, null])
})

test('a classification the migration gave is removed, after review, when Jellyfin’s evidence is withdrawn; Lantern’s own stay', async (t) => {
  const f = await migrationFixture(t)
  rate(f, JF.arrival, 'PT-M/6')
  rate(f, JF.show, 'PT-M/6')
  rate(f, JF.edited, 'PT-M/12')
  rate(f, JF.blade, 'PT-M/16')
  await confirmAndApply(f, await review(f))
  assert.deepEqual(
    [ageOf(f, f.titles.arrival), ageOf(f, f.titles.show), ageOf(f, f.titles.edited)],
    [6, 6, 12],
  )
  assert.equal(ageOf(f, f.titles.blade), 16)
  f.store.run('INSERT INTO title_overrides (title_id,age_locked) VALUES (?,1)', f.titles.blade)
  rate(f, JF.blade, null)
  f.store.run('UPDATE titles SET age_rating=9 WHERE id=?', f.titles.show)
  f.store.run('UPDATE titles SET age_rating=NULL WHERE id=?', f.titles.edited)
  rate(f, JF.arrival, 'R')
  rate(f, JF.show, null)
  rate(f, JF.edited, 'PT-M/12')
  const second = await review(f)
  assert.equal(second.summary.planned.declassified, 1)
  assert.equal(second.summary.planned.classified, 0)
  assert.deepEqual(second.summary.withdrawnRatings, [
    { label: 'R', reason: 'other-country', titles: 1 },
  ])
  await confirmAndApply(f, second)
  assert.deepEqual(
    [ageOf(f, f.titles.arrival), ageOf(f, f.titles.show), ageOf(f, f.titles.edited)],
    [null, 9, null],
  )
  assert.equal(ageOf(f, f.titles.blade), 16)
  rate(f, JF.arrival, 'PT-M/6')
  const third = await review(f)
  assert.equal(third.summary.planned.classified, 1)
  await confirmAndApply(f, third)
  assert.equal(ageOf(f, f.titles.arrival), 6)
})

test('a changed country or source rating after the review changes nothing', async (t) => {
  const f = await migrationFixture(t)
  rate(f, JF.arrival, 'PT-M/6')
  const country = await review(f)
  f.store.options.metadataCountry = 'US'
  const refused = await f.call(`${f.base}/migrations/${country.id}/confirm`, 'POST', {
    digest: country.digest,
    acknowledge: true,
  })
  assert.equal(refused.status, 409)
  f.store.options.metadataCountry = 'PT'
  assert.equal((await f.call(`${f.base}/migrations/${country.id}/cancel`, 'POST', {})).status, 200)

  const source = await review(f)
  rate(f, JF.arrival, 'PT-M/16')
  const done = await confirmAndApply(f, source)
  assert.equal(ageOf(f, f.titles.arrival), null)
  assert.ok(done.summary.outcomes['source-changed'] >= 1)
})

test('a country changed after confirmation stops the migration before any classification is written', async (t) => {
  const f = await migrationFixture(t)
  rate(f, JF.arrival, 'US-6')
  rate(f, JF.show, 'PT-M/6')
  const view = await review(f)
  assert.equal(view.summary.planned.classified, 1)
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  f.store.options.metadataCountry = 'US'
  await assert.rejects(
    f.drive(view.id, (state) => state !== 'applying'),
    /409.*metadata country is US, but this migration was confirmed with PT/,
  )
  assert.deepEqual([ageOf(f, f.titles.arrival), ageOf(f, f.titles.show)], [null, null])
  f.store.options.metadataCountry = 'PT'
  const done = await f.drive(view.id, (state) => state !== 'applying')
  assert.equal(done.state, 'completed')
  assert.deepEqual([ageOf(f, f.titles.arrival), ageOf(f, f.titles.show)], [null, 6])
})
