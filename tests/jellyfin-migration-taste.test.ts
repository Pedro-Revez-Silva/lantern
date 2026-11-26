import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Store, type Row } from '../src/server/store.ts'
import { JELLYFIN_MIGRATION_LIMITS } from '../src/lib/jellyfin-migration.ts'
import { JF, USERS, migrationFixture } from './helpers/jellyfin-migration.ts'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>

const LEGACY_PLANNED_KEYS = [
  'artwork',
  'classified',
  'conflictsState',
  'details',
  'favourites',
  'keptNative',
  'people',
  'providerIds',
  'stills',
  'subtitlesCopy',
  'subtitlesLocal',
  'subtitlesNative',
  'subtitlesUnsupported',
  'viewing',
]

const userRef = (view: Row, name: string) => view.users.find((u: Row) => u.name === name).ref

async function decide(f: Fixture, view: Row, name: string, decision: unknown) {
  const reply = await f.call(
    `${f.base}/migrations/${view.id}/users/${userRef(view, name)}`,
    'POST',
    {
      decision,
    },
  )
  assert.equal(reply.status, 200, JSON.stringify(reply.body))
  return reply.body
}

async function reviewed(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  const view = await f.drive(started.body.id)
  assert.equal(view.state, 'review')
  return view
}

async function mapPeople(f: Fixture, view: Row) {
  let v = await decide(f, view, 'pedro', { kind: 'profile', profileId: f.owner })
  v = await decide(f, v, 'sofia', {
    kind: 'new-household',
    username: 'sofia',
    name: 'Sofia',
    acknowledge: true,
  })
  return decide(f, v, 'kid', { kind: 'new-profile', accountId: f.accountId, name: 'Kid' })
}

const chooseLikes = async (f: Fixture, view: Row, likes: boolean | undefined) => {
  const { likes: _likes, ...rest } = view.options
  const reply = await f.call(`${f.base}/migrations/${view.id}/options`, 'POST', {
    options: likes === undefined ? rest : { ...rest, likes },
  })
  return reply
}

async function confirm(f: Fixture, view: Row) {
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  return confirmed.body.migration
}

async function stepUntil(f: Fixture, migrationId: string, stop: (view: Row) => boolean) {
  let view = (await f.call(`${f.base}/migrations/${migrationId}`)).body
  const phases: string[] = []
  for (let guard = 0; guard < 500 && !stop(view) && view.state !== 'completed'; guard++) {
    const result = await f.step(migrationId, view.step + 1)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    phases.push(view.phase)
    view = result.body.migration
  }
  return { view, phases }
}

function setLikes(f: Fixture, user: string, item: string, likes: unknown) {
  const data = f.jellyfin.userData.get(user) ?? new Map()
  f.jellyfin.userData.set(user, data)
  const { Likes: _previous, ...rest } = data.get(item) ?? { Played: false }
  data.set(item, likes === undefined ? rest : { ...rest, Likes: likes })
}

function sourceTaste(f: Fixture) {
  setLikes(f, USERS.pedro, JF.edited, false)
  setLikes(f, USERS.pedro, JF.blade, true)
  setLikes(f, USERS.pedro, JF.arrival, false)
  setLikes(f, USERS.pedro, JF.kids, false)
  setLikes(f, USERS.pedro, JF.adult, true)
  setLikes(f, USERS.pedro, JF.show, 'yes')
  setLikes(f, USERS.pedro, JF.ep1, true)
  setLikes(f, USERS.pedro, JF.split, true)
  setLikes(f, USERS.pedro, JF.heat, true)
  setLikes(f, USERS.sofia, JF.edited, true)
  setLikes(f, USERS.sofia, JF.arrival, false)
  setLikes(f, USERS.sofia, JF.show, true)
  setLikes(f, USERS.sofia, JF.blade, null)
  setLikes(f, USERS.kid, JF.kids, true)
  setLikes(f, USERS.kid, JF.adult, true)
  setLikes(f, USERS.guest, JF.edited, true)
  setLikes(f, USERS.old, JF.edited, false)
}

function nativeTaste(f: Fixture) {
  const now = Date.now()
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,?,'dislike',?)",
    f.owner,
    f.titles.blade,
    now,
  )
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,?,'hide',?)",
    f.owner,
    f.titles.adult,
    now,
  )
  f.store.run('INSERT INTO favorites VALUES (?,?)', f.owner, f.titles.kids)
}

const signals = (f: Fixture | { store: Store }) =>
  f.store
    .all(
      `SELECT p.name profile,t.name title,r.signal FROM recommendation_feedback r
       JOIN profiles p ON p.id=r.profile_id JOIN titles t ON t.id=r.title_id ORDER BY p.name,t.name`,
    )
    .map((r) => `${r.profile}|${r.title}|${r.signal}`)

const favourites = (f: Fixture) =>
  f.store
    .all(
      `SELECT p.name profile,t.name title FROM favorites v JOIN profiles p ON p.id=v.profile_id
       JOIN titles t ON t.id=v.title_id ORDER BY p.name,t.name`,
    )
    .map((r) => `${r.profile}|${r.title}`)

const owned = (f: Fixture) =>
  f.store
    .all(
      `SELECT p.name profile,t.name title,o.signal FROM jellyfin_migration_feedback o
       JOIN profiles p ON p.id=o.profile_id JOIN titles t ON t.id=o.title_id
       WHERE o.state='owned' ORDER BY p.name,t.name`,
    )
    .map((r) => `${r.profile}|${r.title}|${r.signal}`)

function sideEffects(f: Fixture) {
  const tables = new Set(
    f.store.all("SELECT name FROM sqlite_master WHERE type='table'").map((t) => t.name as string),
  )
  return Object.fromEntries(
    [
      'interests',
      'request_decisions',
      'request_events',
      'request_import_holds',
      'jobs',
      'acquisitions',
      'download_jobs',
      'notifications',
      'notification_deliveries',
      'watchlist',
      'progress',
    ]
      .filter((table) => tables.has(table))
      .map((table) => [table, f.store.all(`SELECT * FROM ${table} ORDER BY rowid`)]),
  )
}

async function profileOf(f: Fixture, name: string) {
  return f.store.one('SELECT id,account_id FROM profiles WHERE name=?', name)!
}

async function recommendations(f: Fixture, name: string) {
  const profile = await profileOf(f, name)
  const raw = await f.session(profile.account_id, profile.id)
  const reply = await f.callAs(raw, profile.id, 'feed')
  assert.equal(reply.status, 200, JSON.stringify(reply.body))
  return Object.fromEntries(reply.body.recommended.map((t: Row) => [t.name, t.reason]))
}

test('explicit Jellyfin likes become native taste only where Lantern has none', async (t) => {
  const f = await migrationFixture(t)
  sourceTaste(f)
  nativeTaste(f)
  let view = await mapPeople(f, await reviewed(f))
  assert.equal(view.likesAvailable, true)
  assert.equal('likes' in view.options, false)
  assert.deepEqual(Object.keys(view.summary.planned).sort(), LEGACY_PLANNED_KEYS)

  const chosen = await chooseLikes(f, view, true)
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body))
  view = chosen.body
  assert.equal(view.options.likes, true)
  assert.deepEqual(view.summary.planned.taste, {
    like: 4,
    dislike: 2,
    withdraw: 0,
    kept: 3,
    contradictions: 1,
    unsupported: 2,
  })
  const before = sideEffects(f)
  const confirmed = await confirm(f, view)
  const { view: done, phases } = await stepUntil(f, confirmed.id, () => false)
  assert.equal(done.state, 'completed')
  assert.ok(phases.includes('taste'))
  assert.deepEqual(done.summary.taste, {
    pending: 0,
    applied: 4,
    already: 0,
    kept: 3,
    conflict: 1,
    skipped: 6,
    withdrawn: 0,
  })
  assert.deepEqual(signals(f), [
    'Kid|Kids Film|like',
    'Owner household|Adult Film|hide',
    'Owner household|Blade Runner 2049|dislike',
    'Owner household|Edited Film|dislike',
    'Sofia|Arrival|dislike',
    'Sofia|Edited Film|like',
  ])
  assert.deepEqual(owned(f), [
    'Kid|Kids Film|like',
    'Owner household|Edited Film|dislike',
    'Sofia|Arrival|dislike',
    'Sofia|Edited Film|like',
  ])
  assert.deepEqual(favourites(f), ['Owner household|Kids Film'])
  assert.match(
    f.store.one(
      'SELECT outcome_reason FROM jellyfin_migration_user_items WHERE migration_id=? AND source_user_id=? AND item_id=?',
      done.id,
      USERS.pedro,
      JF.arrival,
    )!.outcome_reason,
    /Jellyfin marks this title as a favourite and as disliked, so neither is brought across\.$/,
  )
  const outcomes = Object.fromEntries(
    f.store
      .all(
        `SELECT f.source_user_id,f.item_id,f.outcome,f.outcome_reason FROM jellyfin_migration_user_feedback f
         WHERE f.migration_id=?`,
        done.id,
      )
      .map((r) => [`${r.source_user_id}|${r.item_id}`, [r.outcome, r.outcome_reason]]),
  )
  assert.deepEqual(outcomes, {
    [`${USERS.pedro}|${JF.edited}`]: ['applied', 'Added from Jellyfin.'],
    [`${USERS.pedro}|${JF.blade}`]: [
      'kept',
      'Lantern has a different choice for this profile. It is kept.',
    ],
    [`${USERS.pedro}|${JF.arrival}`]: [
      'conflict',
      'Jellyfin marks this title as a favourite and as disliked, so neither is brought across.',
    ],
    [`${USERS.pedro}|${JF.kids}`]: [
      'kept',
      'This profile has the title as a favourite, so the dislike is not added.',
    ],
    [`${USERS.pedro}|${JF.adult}`]: [
      'kept',
      'Lantern has a different choice for this profile. It is kept.',
    ],
    [`${USERS.pedro}|${JF.ep1}`]: [
      'skipped',
      'Lantern keeps likes per title, so episode likes are not imported.',
    ],
    [`${USERS.pedro}|${JF.split}`]: ['skipped', 'This item was not matched to a Lantern file.'],
    [`${USERS.sofia}|${JF.edited}`]: ['applied', 'Added from Jellyfin.'],
    [`${USERS.sofia}|${JF.arrival}`]: ['applied', 'Added from Jellyfin.'],
    [`${USERS.sofia}|${JF.show}`]: [
      'skipped',
      'This person cannot see the library this title is in.',
    ],
    [`${USERS.kid}|${JF.kids}`]: ['applied', 'Added from Jellyfin.'],
    [`${USERS.kid}|${JF.adult}`]: ['skipped', 'The profile’s age limit hides this title.'],
    [`${USERS.guest}|${JF.edited}`]: ['skipped', 'This person was not imported.'],
    [`${USERS.old}|${JF.edited}`]: ['skipped', 'This person was not imported.'],
  })
  const after = sideEffects(f)
  for (const table of Object.keys(before))
    if (table !== 'progress') assert.deepEqual(after[table], before[table], table)
  assert.deepEqual(
    f.store
      .all(
        'SELECT item_id FROM jellyfin_migration_user_items WHERE migration_id=? AND source_user_id=? ORDER BY item_id',
        done.id,
        USERS.pedro,
      )
      .map((r) => r.item_id),
    [JF.blade, JF.arrival, JF.ep1].sort(),
  )
})

test('an omitted or false option keeps the legacy review, digest and apply unchanged', async (t) => {
  const f = await migrationFixture(t)
  sourceTaste(f)
  const view = await mapPeople(f, await reviewed(f))
  const legacy = await chooseLikes(f, view, undefined)
  assert.equal(legacy.status, 200)
  assert.equal(legacy.body.digest, view.digest)
  const off = await chooseLikes(f, view, false)
  assert.equal(off.body.digest, view.digest)
  assert.equal(
    f.store
      .one('SELECT options FROM jellyfin_migrations WHERE id=?', view.id)!
      .options.includes('likes'),
    false,
  )
  assert.equal('taste' in off.body.summary.planned, false)
  const confirmed = await confirm(f, off.body)
  const { view: done, phases } = await stepUntil(f, confirmed.id, () => false)
  assert.equal(done.state, 'completed')
  assert.equal(phases.includes('taste'), false)
  assert.equal('taste' in done.summary, false)
  assert.deepEqual(signals(f), [])
  assert.deepEqual(owned(f), [])
  assert.deepEqual(favourites(f), ['Owner household|Arrival'])
})

test('migrations started before likes were read cannot opt in and run as before', async (t) => {
  const f = await migrationFixture(t)
  sourceTaste(f)
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  f.store.run('UPDATE jellyfin_migrations SET likes_read=NULL WHERE id=?', started.body.id)
  const view = await mapPeople(f, await f.drive(started.body.id))
  assert.equal(view.likesAvailable, false)
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM jellyfin_migration_user_feedback WHERE migration_id=?',
      view.id,
    )!.n,
    0,
  )
  const refused = await chooseLikes(f, view, true)
  assert.deepEqual(
    [refused.status, refused.body.error],
    [
      409,
      'This migration did not read likes from Jellyfin. Start a new migration to bring them across.',
    ],
  )
  assert.equal(
    f.store
      .one('SELECT options FROM jellyfin_migrations WHERE id=?', view.id)!
      .options.includes('likes'),
    false,
  )
  const { view: done, phases } = await stepUntil(f, (await confirm(f, view)).id, () => false)
  assert.equal(done.state, 'completed')
  assert.equal(phases.includes('taste'), false)
  assert.deepEqual(signals(f), [])
})

test('repeat moves follow Jellyfin only while Lantern still holds what an import wrote', async (t) => {
  const f = await migrationFixture(t)
  sourceTaste(f)
  nativeTaste(f)
  const first = await chooseLikes(f, await mapPeople(f, await reviewed(f)), true)
  await stepUntil(f, (await confirm(f, first.body)).id, () => false)
  const sofia = await profileOf(f, 'Sofia')
  const kid = await profileOf(f, 'Kid')

  setLikes(f, USERS.pedro, JF.edited, true)
  f.store.run(
    "UPDATE recommendation_feedback SET signal='hide' WHERE profile_id=? AND title_id=?",
    sofia.id,
    f.titles.edited,
  )
  f.store.run(
    'DELETE FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
    sofia.id,
    f.titles.arrival,
  )
  setLikes(f, USERS.kid, JF.kids, undefined)
  setLikes(f, USERS.sofia, JF.edited, undefined)
  setLikes(f, USERS.pedro, JF.blade, true)

  const again = async () => {
    const view = await reviewed(f)
    for (const name of ['pedro', 'sofia', 'kid'])
      assert.equal(view.users.find((u: Row) => u.name === name).decision.kind, 'profile')
    const chosen = await chooseLikes(f, view, true)
    assert.equal(chosen.status, 200, JSON.stringify(chosen.body))
    return chosen.body
  }
  const second = await again()
  assert.deepEqual(second.summary.planned.taste, {
    like: 1,
    dislike: 0,
    withdraw: 1,
    kept: 5,
    contradictions: 1,
    unsupported: 4,
  })
  const secondDone = (await stepUntil(f, (await confirm(f, second)).id, () => false)).view
  assert.equal(secondDone.state, 'completed')
  const expected = [
    'Owner household|Adult Film|hide',
    'Owner household|Blade Runner 2049|dislike',
    'Owner household|Edited Film|like',
    'Sofia|Edited Film|hide',
  ]
  assert.deepEqual(signals(f), expected)
  assert.deepEqual(owned(f), [
    'Owner household|Edited Film|like',
    'Sofia|Arrival|dislike',
    'Sofia|Edited Film|like',
  ])
  assert.equal(
    f.store.one(
      'SELECT outcome FROM jellyfin_migration_user_feedback WHERE migration_id=? AND source_user_id=? AND item_id=?',
      secondDone.id,
      USERS.kid,
      JF.kids,
    )!.outcome,
    'withdrawn',
  )
  assert.equal(
    f.store.one(
      'SELECT 1 FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
      kid.id,
      f.titles.kids,
    ),
    undefined,
  )

  const third = await again()
  assert.deepEqual(third.summary.planned.taste, {
    like: 0,
    dislike: 0,
    withdraw: 0,
    kept: 6,
    contradictions: 1,
    unsupported: 4,
  })
  await stepUntil(f, (await confirm(f, third)).id, () => false)
  assert.deepEqual(signals(f), expected)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM recommendation_feedback')!.n, expected.length)
})

test('a native change after review moves the digest, and apply rechecks each person', async (t) => {
  const f = await migrationFixture(t)
  sourceTaste(f)
  const view = (await chooseLikes(f, await mapPeople(f, await reviewed(f)), true)).body
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,?,'like',?)",
    f.owner,
    f.titles.edited,
    Date.now(),
  )
  const stale = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(stale.status, 409)
  const fresh = (await f.call(`${f.base}/migrations/${view.id}`)).body
  assert.notEqual(fresh.digest, view.digest)
  const confirmed = await confirm(f, fresh)
  const { view: atTaste } = await stepUntil(f, confirmed.id, (v) => v.phase === 'taste')
  assert.equal(atTaste.phase, 'taste')
  const kid = await profileOf(f, 'Kid')
  const sofia = await profileOf(f, 'Sofia')
  f.store.run('UPDATE profiles SET age_limit=4 WHERE id=?', kid.id)
  f.store.run('UPDATE accounts SET disabled=1 WHERE id=?', sofia.account_id)
  const { view: done } = await stepUntil(f, confirmed.id, () => false)
  assert.equal(done.state, 'completed')
  assert.deepEqual(signals(f), [
    'Owner household|Adult Film|like',
    'Owner household|Blade Runner 2049|like',
    'Owner household|Edited Film|like',
    'Owner household|Kids Film|dislike',
  ])
  const reasons = f.store
    .all(
      'SELECT source_user_id,outcome,outcome_reason FROM jellyfin_migration_user_feedback WHERE migration_id=? AND source_user_id IN (?,?) ORDER BY source_user_id,item_id',
      done.id,
      USERS.kid,
      USERS.sofia,
    )
    .map((r) => [r.outcome, r.outcome_reason])
  assert.ok(reasons.length > 0)
  for (const [outcome, reason] of reasons) {
    assert.equal(outcome, 'skipped')
    assert.match(
      reason,
      /^(The Lantern profile for this person is no longer available\.|The profile’s age limit hides this title\.|This person cannot see the library this title is in\.)$/,
    )
  }
})

test('imported taste shapes only its own profile’s feed, from stored rows, after a restart', async (t) => {
  const f = await migrationFixture(t)
  sourceTaste(f)
  nativeTaste(f)
  const view = (await chooseLikes(f, await mapPeople(f, await reviewed(f)), true)).body
  await stepUntil(f, (await confirm(f, view)).id, () => false)
  delete (f.store.options as { metadataSources?: unknown }).metadataSources
  const calls = f.jellyfin.log.length
  const sofia = await recommendations(f, 'Sofia')
  const owner = await recommendations(f, 'Owner household')
  assert.equal(sofia['Edited Film'], 'Because you liked this title')
  assert.equal(sofia.Arrival, undefined)
  assert.equal(owner['Edited Film'], undefined)
  assert.equal(f.jellyfin.log.length, calls)

  const path = join(f.root, 'lantern.sqlite')
  const reopened = new Store(path, { libraries: f.store.options.libraries })
  t.after(() => reopened.close())
  assert.deepEqual(signals({ store: reopened }), signals(f))
})

const ownership = (f: Fixture) =>
  f.store
    .all(
      `SELECT p.name profile,t.name title,o.signal,o.state FROM jellyfin_migration_feedback o
       JOIN profiles p ON p.id=o.profile_id JOIN titles t ON t.id=o.title_id ORDER BY p.name,t.name`,
    )
    .map((r) => `${r.profile}|${r.title}|${r.signal}|${r.state}`)

async function personSession(f: Fixture, name: string) {
  const profile = await profileOf(f, name)
  const raw = await f.session(profile.account_id, profile.id)
  return (path: string, body: unknown) => f.callAs(raw, profile.id, path, 'POST', body)
}

test('a person’s own like or dislike, even the same value at the same millisecond, ends import ownership for good', async (t) => {
  const f = await migrationFixture(t)
  sourceTaste(f)
  nativeTaste(f)
  const first = (await chooseLikes(f, await mapPeople(f, await reviewed(f)), true)).body
  await stepUntil(f, (await confirm(f, first)).id, () => false)
  assert.deepEqual(ownership(f), [
    'Kid|Kids Film|like|owned',
    'Owner household|Edited Film|dislike|owned',
    'Sofia|Arrival|dislike|owned',
    'Sofia|Edited Film|like|owned',
  ])

  const kid = await personSession(f, 'Kid')
  const cleared = await kid(`recommendations/${f.titles.kids}/feedback`, { signal: null })
  assert.deepEqual([cleared.status, cleared.body], [200, { signal: null }])
  const reselected = await kid(`recommendations/${f.titles.kids}/feedback`, { signal: 'like' })
  assert.deepEqual([reselected.status, reselected.body], [200, { signal: 'like' }])

  const sofia = await personSession(f, 'Sofia')
  const reasserted = await sofia(`recommendations/${f.titles.edited}/feedback`, {
    signal: 'like',
  })
  assert.deepEqual([reasserted.status, reasserted.body], [200, { signal: 'like' }])

  const owner = await personSession(f, 'Owner household')
  const tasted = await owner(`titles/${f.titles.edited}/taste`, { taste: 'dislike' })
  assert.deepEqual(
    [tasted.status, tasted.body],
    [200, { liked: false, recommendationSignal: 'dislike' }],
  )

  const appliedAt = f.store.one(
    'SELECT applied_at FROM jellyfin_migration_feedback o JOIN profiles p ON p.id=o.profile_id WHERE p.name=? AND o.title_id=?',
    'Sofia',
    f.titles.arrival,
  )!.applied_at as number
  t.mock.timers.enable({ apis: ['Date'], now: appliedAt })
  const sameInstant = await sofia(`recommendations/${f.titles.arrival}/feedback`, {
    signal: 'dislike',
  })
  t.mock.timers.reset()
  assert.deepEqual([sameInstant.status, sameInstant.body], [200, { signal: 'dislike' }])

  assert.deepEqual(ownership(f), [
    'Kid|Kids Film|like|released',
    'Owner household|Edited Film|dislike|released',
    'Sofia|Arrival|dislike|released',
    'Sofia|Edited Film|like|released',
  ])
  const nativeBefore = signals(f)

  setLikes(f, USERS.kid, JF.kids, undefined)
  setLikes(f, USERS.sofia, JF.edited, false)
  setLikes(f, USERS.pedro, JF.edited, true)
  setLikes(f, USERS.sofia, JF.arrival, true)
  const second = (await chooseLikes(f, await reviewed(f), true)).body
  assert.deepEqual(second.summary.planned.taste, {
    like: 0,
    dislike: 0,
    withdraw: 0,
    kept: 6,
    contradictions: 1,
    unsupported: 4,
  })
  await stepUntil(f, (await confirm(f, second)).id, () => false)
  assert.deepEqual(signals(f), nativeBefore)

  const removed = await sofia(`recommendations/${f.titles.arrival}/feedback`, { signal: null })
  assert.deepEqual([removed.status, removed.body], [200, { signal: null }])
  const third = (await chooseLikes(f, await reviewed(f), true)).body
  await stepUntil(f, (await confirm(f, third)).id, () => false)
  assert.equal(
    f.store.one(
      'SELECT 1 FROM recommendation_feedback r JOIN profiles p ON p.id=r.profile_id WHERE p.name=? AND r.title_id=?',
      'Sofia',
      f.titles.arrival,
    ),
    undefined,
  )
  assert.deepEqual(ownership(f), [
    'Kid|Kids Film|like|released',
    'Owner household|Edited Film|dislike|released',
    'Sofia|Arrival|dislike|released',
    'Sofia|Edited Film|like|released',
  ])
})

test('native likes never create migration tables when no move has run', async (t) => {
  const f = await migrationFixture(t)
  const present = () =>
    !!f.store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migration_feedback'",
    )
  assert.equal(present(), false)
  const owner = await personSession(f, 'Owner household')
  const liked = await owner(`recommendations/${f.titles.edited}/feedback`, { signal: 'like' })
  assert.deepEqual([liked.status, liked.body], [200, { signal: 'like' }])
  const tasted = await owner(`titles/${f.titles.blade}/taste`, { taste: 'hide' })
  assert.deepEqual(
    [tasted.status, tasted.body],
    [200, { liked: false, recommendationSignal: 'hide' }],
  )
  assert.equal(present(), false)
})

test('a cleared like stays cleared after its series is consolidated into another title', async (t) => {
  const f = await migrationFixture(t, { fragmented: true })
  setLikes(f, USERS.pedro, JF.show, true)
  const first = await chooseLikes(
    f,
    await decide(f, await reviewed(f), 'pedro', { kind: 'profile', profileId: f.owner }),
    true,
  )
  await stepUntil(f, (await confirm(f, first.body)).id, () => false)
  assert.deepEqual(ownership(f), ['Owner household|Show One|like|owned'])

  const owner = await personSession(f, 'Owner household')
  const cleared = await owner(`recommendations/${f.titles.show}/feedback`, { signal: null })
  assert.deepEqual([cleared.status, cleared.body], [200, { signal: null }])
  assert.deepEqual(ownership(f), ['Owner household|Show One|like|released'])

  const survivor = f.store.one(
    'SELECT title_id FROM files WHERE path LIKE ?',
    '%Fragmented - S03E01.mkv',
  )!.title_id as string
  const plan = await f.call('manage/title-consolidations/preview', 'POST', {
    survivorId: survivor,
    absorbedIds: [f.titles.show],
  })
  assert.equal(plan.status, 200, JSON.stringify(plan.body))
  assert.deepEqual(plan.body.conflicts, [])
  const consolidated = await f.call('manage/title-consolidations', 'POST', {
    survivorId: survivor,
    absorbedIds: [f.titles.show],
    digest: plan.body.digest,
    acknowledge: true,
  })
  assert.equal(consolidated.status, 200, JSON.stringify(consolidated.body))

  const second = (await chooseLikes(f, await reviewed(f), true)).body
  assert.deepEqual(
    {
      ...f.store.one(
        'SELECT match,title_id FROM jellyfin_migration_items WHERE migration_id=? AND item_id=?',
        second.id,
        JF.show,
      )!,
    },
    { match: 'exact', title_id: survivor },
  )
  assert.deepEqual(second.summary.planned.taste, {
    like: 0,
    dislike: 0,
    withdraw: 0,
    kept: 1,
    contradictions: 0,
    unsupported: 0,
  })
  const done = (await stepUntil(f, (await confirm(f, second)).id, () => false)).view
  assert.equal(done.state, 'completed')
  assert.deepEqual(
    f.store.all('SELECT title_id,signal FROM recommendation_feedback WHERE profile_id=?', f.owner),
    [],
  )
  assert.deepEqual(
    {
      ...f.store.one(
        'SELECT outcome,outcome_reason FROM jellyfin_migration_user_feedback WHERE migration_id=? AND item_id=?',
        done.id,
        JF.show,
      )!,
    },
    {
      outcome: 'kept',
      outcome_reason: 'This was removed in Lantern after an earlier move. It stays removed.',
    },
  )
})

const outcomeOf = (f: Fixture, migrationId: string, user: string, item: string) => ({
  ...f.store.one(
    'SELECT outcome,outcome_reason FROM jellyfin_migration_user_feedback WHERE migration_id=? AND source_user_id=? AND item_id=?',
    migrationId,
    user,
    item,
  )!,
})

test('a native choice the import never owned still ends imports for that title, even mid-apply', async (t) => {
  const f = await migrationFixture(t)
  sourceTaste(f)
  const now = Date.now()
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,?,'dislike',?)",
    f.owner,
    f.titles.edited,
    now,
  )
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,?,'like',?)",
    f.owner,
    f.titles.blade,
    now,
  )
  const first = (await chooseLikes(f, await mapPeople(f, await reviewed(f)), true)).body
  const firstDone = (await stepUntil(f, (await confirm(f, first)).id, () => false)).view
  assert.deepEqual(outcomeOf(f, firstDone.id, USERS.pedro, JF.edited), {
    outcome: 'already',
    outcome_reason: 'Lantern already has this.',
  })
  assert.deepEqual(outcomeOf(f, firstDone.id, USERS.pedro, JF.blade), {
    outcome: 'already',
    outcome_reason: 'Lantern already has this.',
  })
  assert.equal(
    ownership(f).some(
      (row) =>
        row.startsWith('Owner household|Edited Film|') ||
        row.startsWith('Owner household|Blade Runner 2049|'),
    ),
    false,
  )

  const owner = await personSession(f, 'Owner household')
  const cleared = await owner(`recommendations/${f.titles.edited}/feedback`, { signal: null })
  assert.deepEqual([cleared.status, cleared.body], [200, { signal: null }])

  const second = (await chooseLikes(f, await reviewed(f), true)).body
  const confirmed = await confirm(f, second)
  const { view: atTaste } = await stepUntil(f, confirmed.id, (v) => v.phase === 'taste')
  assert.equal(atTaste.phase, 'taste')
  const midApply = await owner(`titles/${f.titles.blade}/taste`, { taste: 'none' })
  assert.deepEqual(
    [midApply.status, midApply.body],
    [200, { liked: false, recommendationSignal: null }],
  )
  const secondDone = (await stepUntil(f, confirmed.id, () => false)).view
  assert.equal(secondDone.state, 'completed')
  const removed = 'This was removed in Lantern after an earlier move. It stays removed.'
  assert.deepEqual(outcomeOf(f, secondDone.id, USERS.pedro, JF.edited), {
    outcome: 'kept',
    outcome_reason: removed,
  })
  assert.deepEqual(outcomeOf(f, secondDone.id, USERS.pedro, JF.blade), {
    outcome: 'kept',
    outcome_reason: removed,
  })
  assert.deepEqual(
    f.store.all(
      'SELECT title_id FROM recommendation_feedback WHERE profile_id=? AND title_id IN (?,?)',
      f.owner,
      f.titles.edited,
      f.titles.blade,
    ),
    [],
  )
})

test('a native choice on a series still blocks imports after that series is consolidated', async (t) => {
  const f = await migrationFixture(t, { fragmented: true })
  setLikes(f, USERS.pedro, JF.show, true)
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,?,'like',?)",
    f.owner,
    f.titles.show,
    Date.now(),
  )
  const first = await chooseLikes(
    f,
    await decide(f, await reviewed(f), 'pedro', { kind: 'profile', profileId: f.owner }),
    true,
  )
  const firstDone = (await stepUntil(f, (await confirm(f, first.body)).id, () => false)).view
  assert.equal(outcomeOf(f, firstDone.id, USERS.pedro, JF.show).outcome, 'already')
  assert.deepEqual(ownership(f), [])
  const owner = await personSession(f, 'Owner household')
  const cleared = await owner(`recommendations/${f.titles.show}/feedback`, { signal: null })
  assert.deepEqual([cleared.status, cleared.body], [200, { signal: null }])

  const survivor = f.store.one(
    'SELECT title_id FROM files WHERE path LIKE ?',
    '%Fragmented - S03E01.mkv',
  )!.title_id as string
  const plan = await f.call('manage/title-consolidations/preview', 'POST', {
    survivorId: survivor,
    absorbedIds: [f.titles.show],
  })
  assert.deepEqual(plan.body.conflicts, [])
  const consolidated = await f.call('manage/title-consolidations', 'POST', {
    survivorId: survivor,
    absorbedIds: [f.titles.show],
    digest: plan.body.digest,
    acknowledge: true,
  })
  assert.equal(consolidated.status, 200, JSON.stringify(consolidated.body))

  const second = (await chooseLikes(f, await reviewed(f), true)).body
  const done = (await stepUntil(f, (await confirm(f, second)).id, () => false)).view
  assert.deepEqual(outcomeOf(f, done.id, USERS.pedro, JF.show), {
    outcome: 'kept',
    outcome_reason: 'This was removed in Lantern after an earlier move. It stays removed.',
  })
  assert.deepEqual(
    f.store.all('SELECT title_id,signal FROM recommendation_feedback WHERE profile_id=?', f.owner),
    [],
  )
})

test('a malformed Jellyfin like never withdraws an earlier import, while a real clear still does', async (t) => {
  const f = await migrationFixture(t)
  sourceTaste(f)
  const first = (await chooseLikes(f, await mapPeople(f, await reviewed(f)), true)).body
  await stepUntil(f, (await confirm(f, first)).id, () => false)
  assert.deepEqual(ownership(f), [
    'Kid|Kids Film|like|owned',
    'Owner household|Adult Film|like|owned',
    'Owner household|Blade Runner 2049|like|owned',
    'Owner household|Edited Film|dislike|owned',
    'Owner household|Kids Film|dislike|owned',
    'Sofia|Arrival|dislike|owned',
    'Sofia|Edited Film|like|owned',
  ])

  setLikes(f, USERS.sofia, JF.edited, 'yes')
  setLikes(f, USERS.sofia, JF.arrival, 1)
  setLikes(f, USERS.kid, JF.kids, null)
  const second = (await chooseLikes(f, await reviewed(f), true)).body
  const done = (await stepUntil(f, (await confirm(f, second)).id, () => false)).view
  assert.equal(done.state, 'completed')
  assert.deepEqual(
    f.store
      .all(
        'SELECT item_id FROM jellyfin_migration_user_feedback WHERE migration_id=? AND source_user_id=? ORDER BY item_id',
        done.id,
        USERS.sofia,
      )
      .map((r) => r.item_id),
    [JF.show],
  )
  assert.deepEqual(ownership(f), [
    'Kid|Kids Film|like|withdrawn',
    'Owner household|Adult Film|like|owned',
    'Owner household|Blade Runner 2049|like|owned',
    'Owner household|Edited Film|dislike|owned',
    'Owner household|Kids Film|dislike|owned',
    'Sofia|Arrival|dislike|owned',
    'Sofia|Edited Film|like|owned',
  ])
  assert.deepEqual(
    signals(f).filter((row) => row.startsWith('Sofia|') || row.startsWith('Kid|')),
    ['Sofia|Arrival|dislike', 'Sofia|Edited Film|like'],
  )
})

test('a native choice on a title consolidated into an import-owned survivor stops later changes and clears', async (t) => {
  const f = await migrationFixture(t, { fragmented: true })
  setLikes(f, USERS.pedro, JF.show, true)
  const first = await chooseLikes(
    f,
    await decide(f, await reviewed(f), 'pedro', { kind: 'profile', profileId: f.owner }),
    true,
  )
  await stepUntil(f, (await confirm(f, first.body)).id, () => false)
  assert.deepEqual(ownership(f), ['Owner household|Show One|like|owned'])

  const fragment = f.store.one(
    'SELECT title_id FROM files WHERE path LIKE ?',
    '%Fragmented - S03E01.mkv',
  )!.title_id as string
  const owner = await personSession(f, 'Owner household')
  const liked = await owner(`recommendations/${fragment}/feedback`, { signal: 'like' })
  assert.deepEqual([liked.status, liked.body], [200, { signal: 'like' }])
  const plan = await f.call('manage/title-consolidations/preview', 'POST', {
    survivorId: f.titles.show,
    absorbedIds: [fragment],
  })
  assert.deepEqual(plan.body.conflicts, [])
  const consolidated = await f.call('manage/title-consolidations', 'POST', {
    survivorId: f.titles.show,
    absorbedIds: [fragment],
    digest: plan.body.digest,
    acknowledge: true,
  })
  assert.equal(consolidated.status, 200, JSON.stringify(consolidated.body))
  assert.deepEqual(ownership(f), ['Owner household|Show One|like|owned'])
  const survivorTaste = () =>
    f.store
      .all('SELECT title_id,signal FROM recommendation_feedback WHERE profile_id=?', f.owner)
      .map((r) => `${r.title_id}|${r.signal}`)
  assert.deepEqual(survivorTaste(), [`${f.titles.show}|like`])

  setLikes(f, USERS.pedro, JF.show, false)
  const changed = (await chooseLikes(f, await reviewed(f), true)).body
  const changedDone = (await stepUntil(f, (await confirm(f, changed)).id, () => false)).view
  assert.deepEqual(outcomeOf(f, changedDone.id, USERS.pedro, JF.show), {
    outcome: 'kept',
    outcome_reason: 'Lantern has a different choice for this profile. It is kept.',
  })
  assert.deepEqual(survivorTaste(), [`${f.titles.show}|like`])

  setLikes(f, USERS.pedro, JF.show, undefined)
  const cleared = (await chooseLikes(f, await reviewed(f), true)).body
  const clearedDone = (await stepUntil(f, (await confirm(f, cleared)).id, () => false)).view
  assert.deepEqual(outcomeOf(f, clearedDone.id, USERS.pedro, JF.show), {
    outcome: 'kept',
    outcome_reason:
      'Jellyfin no longer has this like or dislike, but it was changed in Lantern, so it is kept.',
  })
  assert.deepEqual(survivorTaste(), [`${f.titles.show}|like`])
})

test('likes read by an abandoned inventory pass are dropped when the pass restarts', async (t) => {
  const limits = JELLYFIN_MIGRATION_LIMITS as { userStatePage: number }
  const pageSize = limits.userStatePage
  t.after(() => {
    limits.userStatePage = pageSize
  })
  limits.userStatePage = 4
  const f = await migrationFixture(t)
  setLikes(f, USERS.pedro, JF.blade, true)
  setLikes(f, USERS.sofia, JF.edited, true)
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  const cursor = () =>
    JSON.parse(
      f.store.one('SELECT cursor FROM jellyfin_migrations WHERE id=?', started.body.id)!.cursor,
    )
  const staged = () =>
    f.store
      .all(
        'SELECT source_user_id,item_id FROM jellyfin_migration_user_feedback WHERE migration_id=? ORDER BY source_user_id,item_id',
        started.body.id,
      )
      .map((r) => `${r.source_user_id}|${r.item_id}`)
  let view = (await f.call(`${f.base}/migrations/${started.body.id}`)).body
  for (
    let guard = 0;
    guard < 200 && !(view.phase === 'state' && cursor().u === 0 && cursor().start > 0);
    guard++
  )
    view = (await f.step(started.body.id, view.step + 1)).body.migration
  assert.equal(cursor().u, 0)
  assert.ok(cursor().start > 0)
  assert.deepEqual(staged(), [`${USERS.pedro}|${JF.blade}`])

  f.jellyfin.hiddenFromUsers.set(USERS.pedro, new Set([JF.blade]))
  view = await f.drive(started.body.id)
  assert.equal(view.state, 'review')
  assert.deepEqual(staged(), [`${USERS.sofia}|${JF.edited}`])
  assert.ok(
    f.store.one(
      'SELECT 1 FROM jellyfin_migration_user_items WHERE migration_id=? AND source_user_id=? AND item_id=?',
      started.body.id,
      USERS.pedro,
      JF.blade,
    ),
  )
  const chosen = (await chooseLikes(f, await mapPeople(f, view), true)).body
  assert.deepEqual(chosen.summary.planned.taste, {
    like: 1,
    dislike: 0,
    withdraw: 0,
    kept: 0,
    contradictions: 0,
    unsupported: 0,
  })
  const done = (await stepUntil(f, (await confirm(f, chosen)).id, () => false)).view
  assert.equal(done.state, 'completed')
  assert.deepEqual(done.summary.taste, {
    pending: 0,
    applied: 1,
    already: 0,
    kept: 0,
    conflict: 0,
    skipped: 0,
    withdrawn: 0,
  })
  assert.deepEqual(signals(f), ['Sofia|Edited Film|like'])
})
