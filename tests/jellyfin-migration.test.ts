import test from 'node:test'
import assert from 'node:assert/strict'
import {
  JF,
  PEOPLE,
  USERS,
  SERVER_ID,
  fileFingerprints,
  migrationFixture,
  protectedTables,
} from './helpers/jellyfin-migration.ts'
import { titlePresentation, seasonPresentation } from '../src/server/title-presentation.ts'
import { titleDto } from '../src/server/domain.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { rm, writeFile } from 'node:fs/promises'
import { Store } from '../src/server/store.ts'
import { migrationStatus } from '../src/server/jellyfin-migration.ts'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>

const userRef = (view: any, name: string) => view.users.find((u: any) => u.name === name).ref
async function decide(f: Fixture, migrationId: string, view: any, name: string, decision: unknown) {
  const reply = await f.call(
    `${f.base}/migrations/${migrationId}/users/${userRef(view, name)}`,
    'POST',
    { decision },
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
async function mapEveryone(f: Fixture, view: any) {
  let v = await decide(f, view.id, view, 'pedro', { kind: 'profile', profileId: f.owner })
  v = await decide(f, view.id, v, 'sofia', {
    kind: 'new-household',
    username: 'sofia',
    name: 'Sofia',
    acknowledge: true,
  })
  v = await decide(f, view.id, v, 'kid', {
    kind: 'new-profile',
    accountId: f.accountId,
    name: 'Kid',
  })
  v = await decide(f, view.id, v, 'guest', {
    kind: 'new-household',
    username: 'guest-user',
    name: 'Guest',
  })
  return v
}
async function confirmAndApply(f: Fixture, view: any) {
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  return f.drive(view.id)
}
const binding = (f: Fixture, kind: string, externalId: string) =>
  f.store.one(
    "SELECT native_id FROM external_identities WHERE source='jellyfin' AND server_id=? AND kind=? AND external_id=?",
    SERVER_ID,
    kind,
    externalId,
  )?.native_id

test('a reviewed migration matches exact files, maps people explicitly and keeps native state', async (t) => {
  const f = await migrationFixture(t)
  const files = await fileFingerprints(f.root)
  const before = protectedTables(f.store)
  const status = await f.call(f.base)
  assert.equal(status.status, 200)
  assert.equal(status.body.configuration.state, 'ready')
  assert.equal(status.body.active, null)

  const view = await reviewed(f)
  assert.equal(view.summary.matches.exact, 10)
  assert.equal(view.summary.matches.review, 1)
  assert.equal(view.summary.matches.conflict, 1)
  assert.equal(view.summary.matches.outside, 1)
  assert.deepEqual(
    view.users.map((u: any) => [u.name, u.decision.kind]),
    [
      ['guest', 'skip'],
      ['kid', 'skip'],
      ['old', 'skip'],
      ['pedro', 'skip'],
      ['sofia', 'skip'],
    ],
  )
  assert.equal(view.summary.planned.subtitlesNative, 1)
  assert.equal(view.summary.planned.subtitlesLocal, 1)
  assert.equal(view.summary.planned.subtitlesCopy, 1)
  assert.equal(view.summary.planned.subtitlesUnsupported, 1)
  const reviewItems = await f.call(`${f.base}/migrations/${view.id}/items?match=review`)
  assert.equal(reviewItems.body.items[0].name, 'Double')
  assert.match(reviewItems.body.items[0].reason, /will not guess/)

  const preserved = await decide(f, view.id, view, 'sofia', {
    kind: 'new-household',
    username: 'sofia',
    name: 'Sofia',
  })
  const sofiaView = preserved.users.find((u: any) => u.name === 'sofia')
  assert.deepEqual(sofiaView.warnings, [])
  assert.deepEqual(sofiaView.libraryScope, {
    mode: 'scoped',
    outcome: 'preserved',
    libraries: ['films'],
    narrowed: [],
    unknownSources: 0,
  })
  assert.equal(preserved.canConfirm, true, JSON.stringify(preserved.blockers))
  const broadened = await decide(f, view.id, preserved, 'sofia', {
    kind: 'new-household',
    username: 'sofia',
    name: 'Sofia',
    libraries: 'broaden',
  })
  assert.equal(broadened.canConfirm, false)
  assert.deepEqual(broadened.users.find((u: any) => u.name === 'sofia').warnings, [
    'broader-libraries',
  ])
  const taken = await decide(f, view.id, broadened, 'sofia', {
    kind: 'new-household',
    username: 'owner',
    name: 'Sofia',
    acknowledge: true,
  })
  assert.match(taken.users.find((u: any) => u.name === 'sofia').problem, /already exists/)
  assert.equal(taken.canConfirm, false)

  const mapped = await mapEveryone(f, view)
  assert.equal(mapped.canConfirm, true, JSON.stringify(mapped.blockers))
  assert.deepEqual(mapped.users.find((u: any) => u.name === 'pedro').warnings, ['source-admin'])
  assert.deepEqual(mapped.users.find((u: any) => u.name === 'guest').warnings, [
    'no-source-password',
  ])

  const done = await confirmAndApply(f, mapped)
  assert.equal(done.state, 'completed')
  assert.equal(done.summary.outcomes.applied, 10)

  assert.equal(binding(f, 'movie', JF.blade), f.titles.blade)
  assert.equal(binding(f, 'series', JF.show), f.titles.show)
  assert.equal(binding(f, 'season', JF.season1), `${f.titles.show}:1`)
  assert.ok(binding(f, 'episode', JF.ep1))
  assert.equal(binding(f, 'episode', JF.ep3), undefined)
  assert.equal(binding(f, 'series', JF.split), undefined)
  assert.equal(binding(f, 'movie', JF.heat), undefined)
  assert.equal(binding(f, 'user', USERS.pedro), f.owner)
  assert.equal(binding(f, 'user', USERS.old), undefined)

  const blade = f.store.one('SELECT * FROM titles WHERE id=?', f.titles.blade)!
  assert.equal(blade.name, 'Blade Runner 2049')
  assert.equal(blade.year, 2017)
  assert.equal(blade.overview, 'A young blade runner discovers a secret.')
  assert.deepEqual(JSON.parse(blade.genres), ['Science Fiction', 'Drama'])
  assert.match(blade.poster, /^\/api\/artwork\//)
  assert.match(blade.backdrop, /^\/api\/artwork\//)
  assert.equal(blade.age_rating, null)
  const edited = f.store.one('SELECT overview FROM titles WHERE id=?', f.titles.edited)!
  assert.equal(edited.overview, 'Edited in Lantern by hand.')
  assert.deepEqual(
    f.store
      .all(
        'SELECT provider,value FROM jellyfin_migration_provider_ids WHERE title_id=? ORDER BY provider',
        f.titles.blade,
      )
      .map((r) => [r.provider, r.value]),
    [
      ['imdb', 'tt1856101'],
      ['tmdb', '335984'],
    ],
  )
  assert.equal(
    f.store.one(
      "SELECT provider_id FROM metadata_source_identities WHERE title_id=? AND provider='tmdb'",
      f.titles.blade,
    )!.provider_id,
    335984,
  )

  const presentation = await titlePresentation(
    f.store,
    () => ({ id: f.owner, accountId: f.accountId, ageLimit: null }) as never,
    f.titles.blade,
  )
  assert.equal(presentation.state, 'ready')
  assert.equal(presentation.facts?.tagline, 'The key to the future is finally unearthed.')
  assert.equal(presentation.source, 'jellyfin')
  assert.deepEqual(
    presentation.cast.map((p) => [
      p.name,
      p.role,
      /^\/api\/jellyfin-migration\/person-art\//.test(p.image),
    ]),
    [
      ['Ryan Gosling', 'K', true],
      ['Shared Actor', 'Pilot', true],
    ],
  )
  assert.deepEqual(presentation.crew, [{ name: 'Denis Villeneuve', role: 'Director', image: '' }])
  const season = await seasonPresentation(
    f.store,
    () => ({ id: f.owner, accountId: f.accountId, ageLimit: null }) as never,
    f.titles.show,
    1,
  )
  assert.equal(season.state, 'ready')
  const pilot = season.episodes.find((e) => e.name === 'Pilot')!
  assert.match(pilot.still, /^\/api\/jellyfin-migration\/episode-art\//)
  const still = await f.call(pilot.still.replace('/api/', ''))
  assert.equal(still.status, 200)
  assert.equal(still.response.headers.get('content-type'), 'image/png')

  const subtitles = f.store.all(
    'SELECT origin,language,label FROM jellyfin_migration_subtitles ORDER BY language',
  )
  assert.deepEqual(
    subtitles.map((s) => [s.origin, s.language]),
    [
      ['copied', 'en'],
      ['local', 'pt-BR'],
    ],
  )
  const dto = titleDto(
    f.store,
    { id: f.owner, accountId: f.accountId, ageLimit: null } as never,
    f.store.one('SELECT * FROM titles WHERE id=?', f.titles.blade)!,
  ) as any
  const languages = (dto.subtitles ?? dto.files?.[0]?.subtitles ?? [])
    .map((s: any) => s.language)
    .sort()
  assert.deepEqual(languages, ['en', 'pt-BR', 'pt-PT'])
  const copied = f.store.one(
    "SELECT id FROM jellyfin_migration_subtitles WHERE origin='copied'",
  )!.id
  const vtt = await f.call(`subtitles/${copied}`)
  assert.equal(vtt.status, 200)
  assert.match(await vtt.response.text(), /^WEBVTT\n\n1\n00:00:01\.000 --> 00:00:03\.000/)

  const sofia = f.store.one("SELECT * FROM accounts WHERE username='sofia'")!
  assert.equal(sofia.is_admin, 0)
  assert.match(sofia.password, /^jellyfin-migration-pending:/)
  const sofiaProfile = binding(f, 'user', USERS.sofia)!
  const kidProfile = f.store.one(
    'SELECT * FROM profiles WHERE id=?',
    binding(f, 'user', USERS.kid)!,
  )!
  assert.equal(kidProfile.account_id, f.accountId)
  assert.equal(kidProfile.age_limit, 10)
  assert.equal(kidProfile.is_manager, 0)
  assert.deepEqual(JSON.parse(kidProfile.preferences), {
    subtitleLanguage: 'pt',
    audioLanguage: 'pt',
  })
  assert.deepEqual(
    f.store
      .all(
        'SELECT v.state,a.username FROM jellyfin_migration_activations v JOIN accounts a ON a.id=v.account_id ORDER BY a.username',
      )
      .map((r) => [r.username, r.state]),
    [
      ['guest-user', 'needs-password'],
      ['sofia', 'pending'],
    ],
  )

  const progress = (profileId: string, itemId: string) =>
    f.store.one('SELECT * FROM progress WHERE profile_id=? AND item_id=?', profileId, itemId)
  assert.equal(progress(f.owner, f.titles.blade)!.position, 120)
  assert.equal(progress(f.owner, f.titles.blade)!.completed, 0)
  const arrival = progress(f.owner, f.titles.arrival)!
  assert.equal(arrival.position, 600)
  assert.equal(arrival.activity_order, 0)
  assert.equal(arrival.updated_at, '2026-11-02 20:00:00')
  assert.ok(
    f.store.one(
      'SELECT 1 FROM favorites WHERE profile_id=? AND title_id=?',
      f.owner,
      f.titles.arrival,
    ),
  )
  assert.equal(progress(sofiaProfile, f.titles.blade)!.position, 3000)
  assert.equal(
    f.store.one(
      'SELECT 1 FROM favorites WHERE profile_id=? AND title_id=?',
      sofiaProfile,
      f.titles.show,
    ),
    undefined,
  )
  assert.match(
    f.store.one(
      'SELECT outcome_reason FROM jellyfin_migration_user_items WHERE source_user_id=? AND item_id=?',
      USERS.sofia,
      JF.show,
    )!.outcome_reason,
    /cannot see the library/,
  )
  assert.equal(progress(kidProfile.id, f.titles.kids)!.completed, 1)
  assert.equal(progress(kidProfile.id, f.titles.adult), undefined)
  assert.equal(f.store.all('SELECT * FROM progress WHERE profile_id=?', f.member).length, 0)

  const report = await f.call(`${f.base}/migrations/${view.id}/report`)
  assert.deepEqual(report.body.dependsOnJellyfin, [
    { accountName: 'Sofia', username: 'sofia', sourceName: 'sofia' },
  ])
  assert.deepEqual(report.body.needsPassword, [
    { accountName: 'Guest', username: 'guest-user', sourceName: 'guest' },
  ])
  assert.ok(report.body.limits.some((l: string) => /Device sign-ins/.test(l)))
  assert.equal(report.body.castPhotos, 2)

  const after = protectedTables(f.store)
  assert.deepEqual(after.files, before.files)
  assert.deepEqual(after.episodes, before.episodes)
  assert.deepEqual(after.subtitles, before.subtitles)
  assert.deepEqual(after.viewing, before.viewing)
  assert.deepEqual(after.ages, before.ages)
  assert.deepEqual(await fileFingerprints(f.root), files)
  const writes = f.jellyfin.log.filter((l) => l.method !== 'GET')
  assert.deepEqual(writes, [])
  assert.ok(f.jellyfin.log.every((l) => l.authorization.includes('Token="')))
})

test('the first sign-in claim is verified by Jellyfin for that exact source user only', async (t) => {
  const f = await migrationFixture(t)
  const view = await mapEveryone(f, await reviewed(f))
  await confirmAndApply(f, view)
  assert.equal((await f.login('sofia', 'wrong password')).status, 401)
  f.jellyfin.claimUserOverride = USERS.pedro
  assert.equal((await f.login('sofia', 'sofia jellyfin password')).status, 401)
  f.jellyfin.claimUserOverride = null
  assert.equal((await f.login('pedro', 'pedro jellyfin password')).status, 401)
  assert.equal((await f.login('guest-user', '')).status, 400)
  assert.equal((await f.login('guest-user', 'anything')).status, 401)
  const claimed = await f.login('sofia', 'sofia jellyfin password')
  assert.equal(claimed.status, 200)
  const activation = f.store.one(
    "SELECT v.* FROM jellyfin_migration_activations v JOIN accounts a ON a.id=v.account_id WHERE a.username='sofia'",
  )!
  assert.equal(activation.state, 'claimed')
  const writes = f.jellyfin.log
    .filter((l) => l.method !== 'GET')
    .map((l) => `${l.method} ${l.path}`)
  assert.ok(
    writes.every((w) => w === 'POST /Users/AuthenticateByName' || w === 'POST /Sessions/Logout'),
  )
  f.jellyfin.passwords.set('sofia', { id: USERS.sofia, password: 'changed upstream' })
  assert.equal((await f.login('sofia', 'sofia jellyfin password')).status, 200)
  const events = f.store
    .all('SELECT kind FROM identity_events WHERE account_id=? ORDER BY at', activation.account_id)
    .map((e) => e.kind)
  assert.deepEqual(
    events.filter((k) => k.startsWith('migration-')),
    ['migration-account-created', 'migration-activation-claimed'],
  )
})

test('a revoked or reset activation never consults Jellyfin', async (t) => {
  const f = await migrationFixture(t)
  const view = await mapEveryone(f, await reviewed(f))
  await confirmAndApply(f, view)
  const account = f.store.one("SELECT id FROM accounts WHERE username='sofia'")!.id
  const revoked = await f.call(`${f.base}/activations/${account}/revoke`, 'POST', {})
  assert.equal(revoked.status, 200)
  const calls = f.jellyfin.log.length
  assert.equal((await f.login('sofia', 'sofia jellyfin password')).status, 401)
  assert.equal(f.jellyfin.log.length, calls)
})

test('repeat migrations keep native edits, take newer source state and never duplicate', async (t) => {
  const f = await migrationFixture(t)
  await confirmAndApply(f, await mapEveryone(f, await reviewed(f)))
  f.store.run("UPDATE titles SET overview='Rewritten in Lantern.' WHERE id=?", f.titles.blade)
  const arrival = f.jellyfin.items.find((i) => i.Id === JF.arrival)!
  arrival.Overview = 'A newer Jellyfin overview.'
  f.jellyfin.userData.get(USERS.pedro)!.set(JF.arrival, {
    PlaybackPositionTicks: 1200 * 10_000_000,
    IsFavorite: true,
    LastPlayedDate: '2026-11-12T20:00:00Z',
  })
  const counts = () => ({
    identities: f.store.one('SELECT COUNT(*) n FROM external_identities')!.n,
    accounts: f.store.one('SELECT COUNT(*) n FROM accounts')!.n,
    profiles: f.store.one('SELECT COUNT(*) n FROM profiles')!.n,
    favourites: f.store.one('SELECT COUNT(*) n FROM favorites')!.n,
    subtitles: f.store.one('SELECT COUNT(*) n FROM jellyfin_migration_subtitles')!.n,
  })
  const first = counts()
  const second = await reviewed(f)
  assert.equal(second.users.find((u: any) => u.name === 'pedro').decision.profileId, f.owner)
  assert.equal(second.users.find((u: any) => u.name === 'sofia').decision.kind, 'profile')
  assert.equal(second.canConfirm, true, JSON.stringify(second.blockers))
  assert.equal(second.summary.planned.subtitlesLocal, 0)
  assert.equal(second.summary.planned.subtitlesCopy, 0)
  assert.equal(second.summary.planned.subtitlesNative, 3)
  assert.equal(second.summary.planned.conflictsState, 1)
  const done = await confirmAndApply(f, second)
  assert.equal(done.state, 'completed')
  assert.deepEqual(counts(), first)
  assert.equal(
    f.store.one('SELECT overview FROM titles WHERE id=?', f.titles.blade)!.overview,
    'Rewritten in Lantern.',
  )
  assert.equal(
    f.store.one('SELECT overview FROM titles WHERE id=?', f.titles.arrival)!.overview,
    'A newer Jellyfin overview.',
  )
  assert.equal(
    f.store.one(
      'SELECT position FROM progress WHERE profile_id=? AND item_id=?',
      f.owner,
      f.titles.arrival,
    )!.position,
    1200,
  )

  f.store.run(
    "UPDATE progress SET position=50,activity_order=9,updated_at='2026-11-13 00:00:00' WHERE profile_id=? AND item_id=?",
    f.owner,
    f.titles.arrival,
  )
  f.jellyfin.userData.get(USERS.pedro)!.set(JF.arrival, {
    PlaybackPositionTicks: 1800 * 10_000_000,
    LastPlayedDate: '2026-11-12T22:00:00Z',
  })
  await confirmAndApply(f, await reviewed(f))
  assert.equal(
    f.store.one(
      'SELECT position FROM progress WHERE profile_id=? AND item_id=?',
      f.owner,
      f.titles.arrival,
    )!.position,
    50,
  )
})

test('steps are durable: lost replies replay, skipped or concurrent steps refuse, failures change nothing', async (t) => {
  const f = await migrationFixture(t)
  const started = (await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] }))
    .body
  const again = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films'] })
  assert.equal(again.status, 409)
  const one = await f.step(started.id, 1)
  assert.equal(one.status, 200)
  assert.equal(one.body.duplicate, false)
  const replay = await f.step(started.id, 1)
  assert.equal(replay.body.duplicate, true)
  assert.equal(replay.body.migration.step, 1)
  assert.equal((await f.step(started.id, 3)).status, 409)
  const [a, b] = await Promise.all([f.step(started.id, 2), f.step(started.id, 2)])
  assert.deepEqual([a.status, b.status].sort(), [200, 409])
  f.jellyfin.failNext = /^\/(Items|System\/Info)$/
  const failed = await f.step(started.id, 3)
  assert.equal(failed.status, 502)
  const afterFailure = (await f.call(`${f.base}/migrations/${started.id}`)).body
  assert.equal(afterFailure.step, 2)
  assert.match(afterFailure.problem, /could not be reached|refused/)
  const view = await f.drive(started.id)
  assert.equal(view.state, 'review')
  assert.equal(view.problem, null)
})

test('source changes after review, a server swap and cancellation leave untracked work undone', async (t) => {
  const f = await migrationFixture(t)
  const view = await mapEveryone(f, await reviewed(f))
  f.jellyfin.items.find((i) => i.Id === JF.blade)!.Overview =
    'Changed in Jellyfin after the review.'
  const done = await confirmAndApply(f, view)
  assert.equal(done.summary.outcomes['source-changed'], 1)
  const blade = f.store.one('SELECT overview FROM titles WHERE id=?', f.titles.blade)!
  assert.match(blade.overview, /^Discovered in your media library/)
  assert.equal(binding(f, 'movie', JF.blade), undefined)

  const second = await mapEveryone(f, await reviewed(f))
  f.jellyfin.serverId = 'ffffffffffffffffffffffffffffffff'
  const refused = await f.call(`${f.base}/migrations/${second.id}/confirm`, 'POST', {
    digest: second.digest,
    acknowledge: true,
  })
  assert.equal(refused.status, 409)
  const stale = (await f.call(`${f.base}/migrations/${second.id}`)).body
  assert.equal(stale.state, 'stale')
  f.jellyfin.serverId = SERVER_ID

  const third = await reviewed(f)
  const confirmed = await f.call(`${f.base}/migrations/${third.id}/confirm`, 'POST', {
    digest: third.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200)
  const repeated = await f.call(`${f.base}/migrations/${third.id}/confirm`, 'POST', {
    digest: third.digest,
    acknowledge: true,
  })
  assert.equal(repeated.body.duplicate, true)
  const accounts = await f.step(third.id, third.step + 1)
  assert.equal(accounts.status, 200)
  const cancelled = await f.call(`${f.base}/migrations/${third.id}/cancel`, 'POST', {})
  assert.equal(cancelled.body.state, 'cancelled')
  assert.equal((await f.step(third.id, accounts.body.migration.step + 1)).status, 409)
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM jellyfin_migration_items WHERE migration_id=? AND outcome='applied'",
      third.id,
    )!.n,
    0,
  )
})

test('a stale review digest, demoted administrator and non-administrators are refused', async (t) => {
  const f = await migrationFixture(t)
  const memberRaw = await f.session(f.accountId, f.member)
  const member = await f.callAs(memberRaw, f.member, f.base)
  assert.equal(member.status, 403)
  const view = await mapEveryone(f, await reviewed(f))
  f.store.run("UPDATE titles SET overview='' WHERE id=?", f.titles.edited)
  const changed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(changed.status, 409)
  const fresh = (await f.call(`${f.base}/migrations/${view.id}`)).body
  assert.equal(
    (
      await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
        digest: fresh.digest,
        acknowledge: true,
      })
    ).status,
    200,
  )
  f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.accountId)
  f.store.run(
    'INSERT INTO accounts (id,username,name,password,is_admin) VALUES (?,?,?,?,1)',
    'spare-admin',
    'spare',
    'Spare',
    'x',
  )
  assert.equal((await f.step(view.id, fresh.step + 1)).status, 403)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM accounts WHERE username='sofia'")!.n, 0)
})

test('identity conflicts, profile collisions and disabled targets are reported instead of rebound', async (t) => {
  const f = await migrationFixture(t)
  f.store.db.exec(
    'CREATE TABLE IF NOT EXISTS external_identities (source TEXT NOT NULL,server_id TEXT NOT NULL,kind TEXT NOT NULL,external_id TEXT NOT NULL,native_id TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(source,server_id,kind,external_id))',
  )
  f.store.run(
    "INSERT INTO external_identities VALUES ('jellyfin',?,'movie',?,?,0)",
    SERVER_ID,
    JF.arrival,
    f.titles.kids,
  )
  const view = await reviewed(f)
  const conflicts = await f.call(`${f.base}/migrations/${view.id}/items?match=conflict&kind=movie`)
  assert.deepEqual(
    conflicts.body.items.map((i: any) => i.name),
    ['Arrival'],
  )
  let v = await decide(f, view.id, view, 'pedro', { kind: 'profile', profileId: f.owner })
  v = await decide(f, view.id, v, 'sofia', {
    kind: 'profile',
    profileId: f.owner,
    acknowledge: true,
  })
  assert.match(v.users.find((u: any) => u.name === 'sofia').problem, /same profile/)
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.member)
  v = await decide(f, view.id, v, 'sofia', {
    kind: 'profile',
    profileId: f.member,
    acknowledge: true,
  })
  assert.match(v.users.find((u: any) => u.name === 'sofia').problem, /disabled/)
  v = await decide(f, view.id, v, 'kid', { kind: 'profile', profileId: f.familyOwner })
  assert.deepEqual(v.users.find((u: any) => u.name === 'kid').warnings, ['less-restrictive-age'])
  assert.match(v.users.find((u: any) => u.name === 'kid').problem, /accept the warnings/)
  assert.equal(v.canConfirm, false)
})

const asProfile = (f: Fixture, id: string, ageLimit: number | null = null) =>
  ({ id, accountId: f.accountId, ageLimit }) as never

test('migrated facts lead for titles without an explicit TMDB link; Suggested reads only recommendations', async (t) => {
  const f = await migrationFixture(t, { tmdb: true })
  await confirmAndApply(f, await mapEveryone(f, await reviewed(f)))
  const owner = () => asProfile(f, f.owner)
  const migrated = await titlePresentation(f.store, owner, f.titles.blade)
  assert.equal(migrated.source, 'jellyfin')
  assert.equal(migrated.identity?.source, 'reviewed')
  assert.equal(migrated.facts?.tagline, 'The key to the future is finally unearthed.')
  assert.deepEqual(
    migrated.related.map((r) => [r.providerId, r.titleId]),
    [[329865, f.titles.arrival]],
  )
  assert.deepEqual(f.tmdb.calls, ['/3/movie/335984/recommendations'])

  const shared = f.jellyfin.log.filter((l) =>
    l.path.startsWith(`/Items/${PEOPLE.shared}/Images/Primary`),
  )
  assert.equal(shared.length, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM jellyfin_migration_person_art')!.n, 2)
  const photo = migrated.cast.find((p) => p.name === 'Shared Actor')!.image
  const ok = await f.call(photo.replace('/api/', ''))
  assert.equal(ok.status, 200)
  assert.equal(ok.response.headers.get('content-type'), 'image/png')
  const viaArrival = (await titlePresentation(f.store, owner, f.titles.arrival)).cast[0].image
  assert.notEqual(viaArrival, photo)
  assert.equal((await f.call(viaArrival.replace('/api/', ''))).status, 200)
  const forged = photo.replace(f.titles.blade, f.titles.kids)
  assert.equal((await f.call(forged.replace('/api/', ''))).status, 404)
  const kidProfile = f.store.one('SELECT id FROM profiles WHERE name=?', 'Kid')!.id
  const kidRaw = await f.session(f.accountId, kidProfile)
  assert.equal((await f.callAs(kidRaw, kidProfile, photo.replace('/api/', ''))).status, 404)

  f.store.run(
    "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,335984,'movie','{}')",
    f.titles.blade,
  )
  const linked = await titlePresentation(f.store, owner, f.titles.blade)
  assert.equal(linked.source ?? 'tmdb', 'tmdb')
  assert.equal(linked.facts?.tagline, 'TMDB tagline.')
  assert.deepEqual(f.tmdb.calls, [
    '/3/movie/335984/recommendations',
    '/3/movie/329865/recommendations',
    '/3/movie/335984',
  ])
  const season = await seasonPresentation(f.store, owner, f.titles.show, 1)
  assert.equal(season.source, 'jellyfin')
  assert.equal(f.tmdb.calls.length, 3)
})

test('a backup restore stales the active migration, drops staged state and keeps migrated results', async (t) => {
  const f = await migrationFixture(t)
  await confirmAndApply(f, await mapEveryone(f, await reviewed(f)))
  const second = await reviewed(f)
  assert.ok(
    Number(
      f.store.one(
        'SELECT COUNT(*) n FROM jellyfin_migration_user_items WHERE migration_id=?',
        second.id,
      )!.n,
    ) > 0,
  )
  const kept = (db: { prepare: (sql: string) => { all: () => unknown[] } }) =>
    JSON.stringify(
      [
        'progress',
        'favorites',
        'accounts',
        'profiles',
        'titles',
        'external_identities',
        'jellyfin_migration_fields',
        'jellyfin_migration_title_facts',
        'jellyfin_migration_subtitles',
        'jellyfin_migration_person_art',
        'jellyfin_migration_episode_art',
        'jellyfin_migration_activations',
        'jellyfin_migration_state',
        'jellyfin_migration_changes',
        'title_artwork',
        'metadata_source_identities',
      ].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()),
    )
  const before = kept(f.store.db)
  const completed = f.store.one("SELECT * FROM jellyfin_migrations WHERE state='completed'")
  f.store.db.exec('PRAGMA wal_checkpoint(FULL)')
  const backup = join(f.root, 'backup'),
    restored = join(f.root, 'restored')
  await createBackup({ database: join(f.root, 'lantern.sqlite'), destination: backup })
  const result = await restoreBackup({ source: backup, destination: restored })
  const db = new DatabaseSync(result.database)
  try {
    const active = db
      .prepare('SELECT state,active,problem FROM jellyfin_migrations WHERE id=?')
      .get(second.id) as Record<string, unknown>
    assert.equal(active.state, 'stale')
    assert.equal(active.active, null)
    assert.match(String(active.problem), /restored from a backup/)
    assert.equal(
      (db.prepare('SELECT COUNT(*) n FROM jellyfin_migration_user_items').get() as { n: number }).n,
      0,
    )
    assert.deepEqual(
      {
        ...(db
          .prepare("SELECT * FROM jellyfin_migrations WHERE state='completed'")
          .get() as object),
      },
      { ...completed },
    )
    assert.equal(kept(db), before)
  } finally {
    db.close()
  }
  const reopened = new Store(result.database, f.store.options)
  t.after(() => reopened.close())
  const status = migrationStatus(reopened, () => asProfile(f, f.owner))
  assert.equal(status.active, null)
  assert.deepEqual(status.recent.map((r) => r.state).sort(), ['completed', 'stale'])
})

test('migrated subtitle reads keep native sidecar authority, size and age rules', async (t) => {
  const f = await migrationFixture(t)
  await confirmAndApply(f, await mapEveryone(f, await reviewed(f)))
  const local = f.store.one(
    "SELECT id,path FROM jellyfin_migration_subtitles WHERE origin='local'",
  )!
  const read = async (id: string) => {
    const reply = await f.call(`subtitles/${id}`)
    return { status: reply.status, text: reply.body ? '' : await reply.response.text() }
  }
  const served = await read(local.id)
  assert.equal(served.status, 200)
  assert.match(served.text, /^WEBVTT\n\n1\n00:00:01\.000 --> 00:00:02\.000\nOi, tudo bem/)
  const native = f.store.one("SELECT id FROM subtitles WHERE language='pt-PT'")!.id
  assert.equal((await read(native)).status, 200)
  const kid = f.store.one("SELECT id FROM profiles WHERE name='Kid'")!.id
  const kidRaw = await f.session(f.accountId, kid)
  assert.equal((await f.callAs(kidRaw, kid, `subtitles/${local.id}`)).status, 404)
  await writeFile(local.path, `1\n00:00:01,000 --> 00:00:02,000\n${'x'.repeat(2_100_000)}\n`)
  assert.equal((await read(local.id)).status, 404)
  await rm(local.path)
  assert.equal((await read(local.id)).status, 404)
  assert.equal((await read('0'.repeat(32))).status, 404)
})

test('a TMDB link made while Suggested is read wins over the migrated facts read before it', async (t) => {
  const f = await migrationFixture(t, { tmdb: true })
  await confirmAndApply(f, await mapEveryone(f, await reviewed(f)))
  const owner = () => asProfile(f, f.owner)
  const held = f.holdTmdb('/3/movie/335984/recommendations')
  const pending = titlePresentation(f.store, owner, f.titles.blade)
  await held.reached
  f.store.run(
    "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,335984,'movie','{}')",
    f.titles.blade,
  )
  held.release()
  const result = await pending
  assert.equal(result.source ?? 'tmdb', 'tmdb')
  assert.equal(result.identity?.source, 'linked')
  assert.equal(result.facts?.tagline, 'TMDB tagline.')

  const again = f.holdTmdb('/3/movie/329865/recommendations')
  const edited = titlePresentation(f.store, owner, f.titles.arrival)
  await again.reached
  f.store.run(
    "UPDATE jellyfin_migration_title_facts SET facts=json_set(facts,'$.tagline','Changed meanwhile.') WHERE title_id=?",
    f.titles.arrival,
  )
  again.release()
  const fresh = await edited
  assert.equal(fresh.source, 'jellyfin')
  assert.equal(fresh.facts?.tagline, 'Changed meanwhile.')
})

test('source people changed after review are refused at confirm and before they are created', async (t) => {
  const f = await migrationFixture(t)
  let view = await reviewed(f)
  view = await decide(f, view.id, view, 'pedro', { kind: 'profile', profileId: f.owner })
  view = await decide(f, view.id, view, 'kid', {
    kind: 'new-profile',
    accountId: f.accountId,
    name: 'Disabled after review',
  })
  const kid = f.jellyfin.users.find((u) => u.Id === USERS.kid)!
  kid.Policy.IsDisabled = true
  const refused = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /^kid changed in Jellyfin after the review/)
  assert.equal((await f.call(`${f.base}/migrations/${view.id}`)).body.state, 'review')
  kid.Policy.IsDisabled = false
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200)
  kid.Policy.MaxParentalRating = 18
  const done = await f.drive(view.id)
  assert.equal(done.state, 'completed')
  const person = done.users.find((u: any) => u.name === 'kid')
  assert.equal(person.outcome, 'refused')
  assert.match(person.problem, /Changed or removed in Jellyfin after the review/)
  assert.equal(f.store.one("SELECT 1 FROM profiles WHERE name='Disabled after review'"), undefined)
  assert.equal(binding(f, 'user', USERS.kid), undefined)
  assert.equal(done.users.find((u: any) => u.name === 'pedro').outcome, 'applied')
})

test('an explicit external TMDB id protects details and a native unfavourite survives repeats', async (t) => {
  const f = await migrationFixture(t)
  f.store.run(
    "UPDATE titles SET external_ids=?,overview='',genres='[]' WHERE id=?",
    JSON.stringify({ tmdb: 329865 }),
    f.titles.arrival,
  )
  const details = () =>
    f.store.one<{ name: string; year: number; overview: string; genres: string }>(
      'SELECT name,year,overview,genres FROM titles WHERE id=?',
      f.titles.arrival,
    )
  const before = details()
  assert.ok(before)
  await confirmAndApply(f, await mapEveryone(f, await reviewed(f)))
  const after = details()
  assert.ok(after)
  assert.deepEqual(after, before)
  const favourite = () =>
    !!f.store.one(
      'SELECT 1 FROM favorites WHERE profile_id=? AND title_id=?',
      f.owner,
      f.titles.arrival,
    )
  assert.equal(favourite(), true)
  const removed = await f.call(`favorites/${f.titles.arrival}`, 'POST', { favorite: false })
  assert.equal(removed.status, 200, JSON.stringify(removed.body))
  assert.equal(favourite(), false)
  await confirmAndApply(f, await reviewed(f))
  assert.equal(favourite(), false)
})
