import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import {
  JELLYFIN_POLICY_FLAGS,
  SOURCE_LIBRARIES,
  USERS,
  migrationFixture,
  protectedTables,
} from './helpers/jellyfin-migration.ts'
import { Store, id } from '../src/server/store.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { allowedLibraryIds } from '../src/server/library-access.ts'
import { active, titleRow } from '../src/server/domain.ts'
import { digest } from '../src/server/store.ts'
import {
  optInNotificationDelivery,
  runNotificationDeliveryPass,
} from '../src/server/notification-delivery.ts'
import type { Profile } from '../src/lib/types.ts'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>
const MIA = '00000000000000000000000000000506'

function addSourceUser(f: Fixture, idValue: string, name: string, policy: Record<string, unknown>) {
  f.jellyfin.users.push({
    Id: idValue,
    Name: name,
    HasPassword: true,
    Policy: { IsAdministrator: false, IsDisabled: false, ...JELLYFIN_POLICY_FLAGS, ...policy },
    Configuration: {},
  })
}

async function migrate(f: Fixture, decisions: Record<string, unknown>) {
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  let view = await f.drive(started.body.id)
  for (const [name, decision] of Object.entries(decisions)) {
    const ref = view.users.find((u: any) => u.name === name).ref
    const reply = await f.call(`${f.base}/migrations/${view.id}/users/${ref}`, 'POST', { decision })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    view = reply.body
  }
  return view
}
async function apply(f: Fixture, view: any) {
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  return f.drive(view.id)
}
const profileOf = (f: Fixture, sourceUser: string) =>
  f.store.one(
    "SELECT native_id FROM external_identities WHERE source='jellyfin' AND kind='user' AND external_id=?",
    sourceUser,
  )!.native_id as string
const accountOf = (f: Fixture, profileId: string) =>
  f.store.one('SELECT account_id FROM profiles WHERE id=?', profileId)!.account_id as string
const fileIn = (f: Fixture, fragment: string) =>
  f.store.one('SELECT id FROM files WHERE path LIKE ?', `%${fragment}%`)!.id as string

async function as(f: Fixture, profileId: string) {
  const raw = await f.session(accountOf(f, profileId), profileId)
  const call = (path: string, method = 'GET', body?: unknown) =>
    f.callAs(raw, profileId, path, method, body)
  return {
    call,
    catalogue: async () =>
      ((await call('catalogue/page?limit=60')).body.items as { name: string }[])
        .map((i) => i.name)
        .sort(),
  }
}

async function twoPeople(f: Fixture) {
  addSourceUser(f, MIA, 'mia', {
    EnableAllFolders: false,
    EnabledFolders: [SOURCE_LIBRARIES.shows],
  })
  const view = await migrate(f, {
    pedro: { kind: 'profile', profileId: f.owner },
    sofia: { kind: 'new-household', username: 'sofia', name: 'Sofia' },
    mia: { kind: 'new-profile', accountId: f.family, name: 'Mia' },
  })
  const scopes = Object.fromEntries(
    view.users.map((u: any) => [u.name, [u.libraryScope?.outcome, u.libraryScope?.libraries]]),
  )
  assert.deepEqual(scopes.sofia, ['preserved', ['films']])
  assert.deepEqual(scopes.mia, ['preserved', ['series']])
  assert.deepEqual(
    view.libraryAssociations.map((a: any) => [
      a.sourceName,
      a.nativeLibraries.map((n: any) => n.id),
    ]),
    [
      ['Movies', ['films']],
      ['Music', []],
      ['Shows', ['series']],
    ],
  )
  const done = await apply(f, view)
  assert.equal(done.state, 'completed')
  return { sofia: profileOf(f, USERS.sofia), mia: profileOf(f, MIA) }
}

const FILMS = ['Adult Film', 'Arrival', 'Blade Runner 2049', 'Edited Film', 'Heat', 'Kids Film']
const SERIES = ['Show One', 'Split A', 'Split B']

test('two people keep their own Jellyfin library scopes across native catalogue, title and media routes', async (t) => {
  const f = await migrationFixture(t)
  const before = protectedTables(f.store)
  const { sofia, mia } = await twoPeople(f)
  assert.deepEqual(
    f.store
      .all('SELECT subject,libraries,origin FROM library_access_scopes ORDER BY subject')
      .map((r) => [r.subject, r.libraries, r.origin]),
    [
      ['account', '["films"]', 'jellyfin-migration'],
      ['profile', '["series"]', 'jellyfin-migration'],
    ],
  )
  const sofiaApi = await as(f, sofia)
  const miaApi = await as(f, mia)
  const familyApi = await as(f, f.familyOwner)
  const ownerApi = await as(f, f.owner)
  const sofiaNames = await sofiaApi.catalogue()
  assert.deepEqual(
    sofiaNames.filter((n) => FILMS.includes(n) || SERIES.includes(n)),
    FILMS,
  )
  const miaNames = await miaApi.catalogue()
  assert.deepEqual(
    miaNames.filter((n) => FILMS.includes(n) || SERIES.includes(n)),
    SERIES,
  )
  const familyNames = await familyApi.catalogue()
  assert.ok(familyNames.includes('Show One') && familyNames.includes('Blade Runner 2049'))
  const ownerNames = await ownerApi.catalogue()
  assert.ok(ownerNames.includes('Show One') && ownerNames.includes('Blade Runner 2049'))

  assert.equal((await sofiaApi.call(`titles/${f.titles.show}`)).status, 404)
  assert.equal((await miaApi.call(`titles/${f.titles.blade}`)).status, 404)
  assert.equal((await sofiaApi.call(`titles/${f.titles.blade}`)).status, 200)
  assert.deepEqual(
    (await sofiaApi.call('catalogue/facets')).body.libraries.map((l: any) => l.id),
    ['films'],
  )
  assert.deepEqual(
    (await miaApi.call('catalogue/facets')).body.libraries.map((l: any) => l.id),
    ['series'],
  )
  assert.equal(
    (await sofiaApi.call('catalogue/page?limit=60&sourceLibrary=series')).body.items.length,
    0,
  )
  const feed = (await sofiaApi.call('feed')).body
  assert.ok(!JSON.stringify(feed).includes(f.titles.show))
  assert.equal((await sofiaApi.call(`stream/${fileIn(f, 'Show.One.S01E01')}`)).status, 404)
  assert.equal((await miaApi.call(`stream/${fileIn(f, 'Blade.Runner')}`)).status, 404)
  assert.equal((await sofiaApi.call(`stream/${fileIn(f, 'Blade.Runner')}`)).status, 200)
  const nativeSubtitle = f.store.one("SELECT id FROM subtitles WHERE language='pt-PT'")!.id
  assert.equal((await sofiaApi.call(`subtitles/${nativeSubtitle}`)).status, 200)
  assert.equal((await miaApi.call(`subtitles/${nativeSubtitle}`)).status, 404)
  const poster = f.store.one('SELECT poster FROM titles WHERE id=?', f.titles.blade)!.poster
  assert.equal((await miaApi.call(poster.replace('/api/', ''))).status, 404)
  assert.equal((await sofiaApi.call(poster.replace('/api/', ''))).status, 200)

  const extra = id()
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,'Later','sage',0)",
    extra,
    accountOf(f, sofia),
  )
  assert.deepEqual(
    (await (await as(f, extra)).catalogue()).filter((n) => SERIES.includes(n)),
    [],
  )
  const after = protectedTables(f.store)
  assert.deepEqual(after.files, before.files)
  assert.deepEqual(after.subtitles, before.subtitles)
  assert.deepEqual(after.ages, before.ages)
})

test('an administrator change revokes existing title, stream, subtitle and artwork access at once', async (t) => {
  const f = await migrationFixture(t)
  const { sofia } = await twoPeople(f)
  const sofiaApi = await as(f, sofia)
  const blade = fileIn(f, 'Blade.Runner')
  const nativeSubtitle = f.store.one("SELECT id FROM subtitles WHERE language='pt-PT'")!.id
  const poster = f.store.one('SELECT poster FROM titles WHERE id=?', f.titles.blade)!.poster
  assert.equal((await sofiaApi.call(`stream/${blade}`)).status, 200)
  const status = (await f.call('manage/library-access')).body
  const scope = status.scopes.find((s: any) => s.subject === 'account')
  const changed = await f.call('manage/library-access', 'POST', {
    subject: 'account',
    subjectId: scope.subjectId,
    libraries: ['series'],
    revision: scope.revision,
  })
  assert.equal(changed.status, 200, JSON.stringify(changed.body))
  for (const path of [
    `titles/${f.titles.blade}`,
    `stream/${blade}`,
    `subtitles/${nativeSubtitle}`,
    poster.replace('/api/', ''),
  ])
    assert.equal((await sofiaApi.call(path)).status, 404, path)
  assert.equal((await sofiaApi.call(`titles/${f.titles.show}`)).status, 200)
  const detached = { id: sofia, ageLimit: null } as Profile
  assert.throws(() => titleRow(f.store, detached, f.titles.blade), { status: 404 })
  assert.equal(titleRow(f.store, detached, f.titles.show).id, f.titles.show)
  const stale = await f.call('manage/library-access', 'POST', {
    subject: 'account',
    subjectId: scope.subjectId,
    libraries: null,
    revision: scope.revision,
  })
  assert.equal(stale.status, 409)
  const events = f.store
    .all('SELECT action,origin,before,after FROM library_access_events ORDER BY at,rowid')
    .map((e) => [e.action, e.origin, e.before, e.after])
  assert.deepEqual(events.slice(-1), [['set', 'native', '["films"]', '["series"]']])

  const again = await migrate(f, {})
  const view = again.users.find((u: any) => u.name === 'sofia')
  assert.equal(view.decision.kind, 'profile')
  await apply(f, again)
  assert.equal(
    f.store.one("SELECT libraries FROM library_access_scopes WHERE subject='account'")!.libraries,
    '["series"]',
  )
})

test('a title with files in two libraries exposes only the permitted files and versions', async (t) => {
  const f = await migrationFixture(t, { extras: true })
  const films = fileIn(f, 'Arrival.2016.mkv')
  const extras = fileIn(f, 'Arrival.2016.1080p.mkv')
  assert.equal(
    f.store.one('SELECT COUNT(DISTINCT title_id) n FROM files WHERE id IN (?,?)', films, extras)!.n,
    1,
  )
  const viewer = id()
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,'Viewer','sage',0)",
    viewer,
    f.family,
  )
  const set = await f.call('manage/library-access', 'POST', {
    subject: 'profile',
    subjectId: viewer,
    libraries: ['extras'],
    revision: 0,
  })
  assert.equal(set.status, 200, JSON.stringify(set.body))
  const api = await as(f, viewer)
  assert.deepEqual(await api.catalogue(), ['Arrival'])
  const title = (await api.call(`titles/${f.titles.arrival}`)).body
  assert.equal(title.fileId, extras)
  assert.deepEqual(
    (await api.call(`media-versions/${f.titles.arrival}`)).body.versions.map((v: any) => v.fileId),
    [extras],
  )
  assert.equal((await api.call(`stream/${films}`)).status, 404)
  assert.equal((await api.call(`stream/${extras}`)).status, 200)
  const familyOwner = await as(f, f.familyOwner)
  assert.deepEqual(
    (await familyOwner.call(`media-versions/${f.titles.arrival}`)).body.versions
      .map((v: any) => v.fileId)
      .sort(),
    [films, extras].sort(),
  )
})

test('rating limits translate only when the Jellyfin level is an age, otherwise they are refused or stricter', async (t) => {
  const f = await migrationFixture(t)
  const people: [string, string, Record<string, unknown>][] = [
    [
      '00000000000000000000000000000601',
      'adult',
      { EnableAllFolders: true, MaxParentalRating: 1000 },
    ],
    [
      '00000000000000000000000000000602',
      'banned',
      { EnableAllFolders: true, MaxParentalRating: 1001 },
    ],
    [
      '00000000000000000000000000000603',
      'split',
      { EnableAllFolders: true, MaxParentalRating: 17, MaxParentalSubRating: 0 },
    ],
    [
      '00000000000000000000000000000604',
      'unrated',
      { EnableAllFolders: true, BlockUnratedItems: ['Movie', 'Series'] },
    ],
    [
      '00000000000000000000000000000605',
      'garbled',
      { EnableAllFolders: true, MaxParentalRating: 'twelve' },
    ],
    ['00000000000000000000000000000606', 'gbpg', { EnableAllFolders: true, MaxParentalRating: 8 }],
  ]
  for (const [idValue, name, policy] of people) addSourceUser(f, idValue, name, policy)
  const view = await migrate(
    f,
    Object.fromEntries(
      people.map(([, name]) => [name, { kind: 'new-household', username: `${name}-person`, name }]),
    ),
  )
  const by = (name: string) => view.users.find((u: any) => u.name === name)
  assert.deepEqual(
    people.map(([, name]) => [name, by(name).ageTranslation.kind, by(name).ageLimit]),
    [
      ['adult', 'untranslatable', null],
      ['banned', 'untranslatable', null],
      ['split', 'stricter', 16],
      ['unrated', 'age', 21],
      ['garbled', 'untranslatable', null],
      ['gbpg', 'age', 8],
    ],
  )
  for (const name of ['adult', 'banned', 'garbled'])
    assert.match(by(name).problem, /existing Lantern profile/)
  assert.deepEqual(by('split').warnings, ['stricter-age'])
  assert.equal(view.canConfirm, false)
  let next = view
  for (const name of ['adult', 'banned', 'garbled']) {
    const reply = await f.call(`${f.base}/migrations/${view.id}/users/${by(name).ref}`, 'POST', {
      decision: { kind: 'skip' },
    })
    next = reply.body
  }
  assert.equal(next.canConfirm, true, JSON.stringify(next.blockers))
  await apply(f, next)
  const age = (username: string) =>
    f.store.one('SELECT age_limit FROM accounts WHERE username=?', username)!.age_limit
  assert.deepEqual(['split-person', 'unrated-person', 'gbpg-person'].map(age), [16, 21, 8])
  const kidChoice = await migrate(f, {
    adult: { kind: 'profile', profileId: f.familyOwner },
  })
  assert.match(
    kidChoice.users.find((u: any) => u.name === 'adult').problem,
    /existing Lantern profile that has an age limit/,
  )
})

test('deny-all, unknown and unreadable folder policies stay closed, and administrators are never scoped', async (t) => {
  const f = await migrationFixture(t)
  addSourceUser(f, '00000000000000000000000000000701', 'nobody', {
    EnableAllFolders: false,
    EnabledFolders: [],
  })
  addSourceUser(f, '00000000000000000000000000000702', 'ghost', {
    EnableAllFolders: false,
    EnabledFolders: ['ffffffffffffffffffffffffffffffff'],
  })
  addSourceUser(f, '00000000000000000000000000000703', 'odd', {})
  addSourceUser(f, '00000000000000000000000000000704', 'tagged', {
    EnableAllFolders: true,
    BlockedTags: ['horror'],
    AccessSchedules: [{ DayOfWeek: 'Sunday', StartHour: 8, EndHour: 20 }],
  })
  f.jellyfin.users.find((u) => u.Name === 'odd')!.Policy = {
    IsDisabled: false,
    ...JELLYFIN_POLICY_FLAGS,
  }
  const view = await migrate(f, {
    nobody: { kind: 'new-household', username: 'nobody-person', name: 'Nobody' },
    ghost: { kind: 'new-household', username: 'ghost-person', name: 'Ghost' },
    odd: { kind: 'new-household', username: 'odd-person', name: 'Odd' },
    tagged: { kind: 'new-household', username: 'tagged-person', name: 'Tagged' },
    sofia: { kind: 'profile', profileId: f.owner },
  })
  const by = (name: string) => view.users.find((u: any) => u.name === name)
  assert.deepEqual(
    ['nobody', 'ghost', 'odd'].map((n) => [
      n,
      by(n).libraryScope.outcome,
      by(n).libraryScope.libraries,
    ]),
    [
      ['nobody', 'deny-all', []],
      ['ghost', 'deny-all', []],
      ['odd', 'unknown-policy', []],
    ],
  )
  assert.equal(by('ghost').libraryScope.unknownSources, 1)
  assert.deepEqual(by('tagged').warnings, ['tags-schedule-not-kept'])
  assert.match(by('tagged').problem, /accept the warnings/)
  const tagged = await f.call(`${f.base}/migrations/${view.id}/users/${by('tagged').ref}`, 'POST', {
    decision: {
      kind: 'new-household',
      username: 'tagged-person',
      name: 'Tagged',
      acknowledge: true,
    },
  })
  assert.equal(tagged.body.users.find((u: any) => u.name === 'tagged').problem, null)
  assert.match(by('sofia').problem, /administrators always see every library/)
  const broadened = await f.call(
    `${f.base}/migrations/${view.id}/users/${by('sofia').ref}`,
    'POST',
    {
      decision: { kind: 'profile', profileId: f.owner, libraries: 'broaden', acknowledge: true },
    },
  )
  assert.equal(broadened.body.users.find((u: any) => u.name === 'sofia').problem, null)
  await apply(f, broadened.body)
  const nobody = f.store.one("SELECT id FROM accounts WHERE username='nobody-person'")!.id
  const profile = f.store.one('SELECT id FROM profiles WHERE account_id=?', nobody)!.id
  assert.deepEqual(await (await as(f, profile)).catalogue(), [])
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM library_access_scopes WHERE subject_id=?', f.owner)!.n,
    0,
  )
  const refused = await f.call('manage/library-access', 'POST', {
    subject: 'account',
    subjectId: f.accountId,
    libraries: ['films'],
    revision: 0,
  })
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /administrators always see every library/)
})

test('a Lantern library holding several Jellyfin libraries is withheld unless the person could see all of them', async (t) => {
  const f = await migrationFixture(t)
  f.jellyfin.libraries.push({
    ItemId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    Name: 'Family Movies',
    Locations: ['/media/Movies/Kids Film (2010)'],
  })
  const view = await migrate(f, {
    sofia: { kind: 'new-household', username: 'sofia', name: 'Sofia' },
  })
  const sofia = view.users.find((u: any) => u.name === 'sofia')
  assert.deepEqual(sofia.libraryScope, {
    mode: 'scoped',
    outcome: 'narrowed',
    libraries: [],
    narrowed: [{ id: 'films', name: 'Films', sharedWith: ['Family Movies'] }],
    unknownSources: 0,
  })
  assert.deepEqual(sofia.warnings, ['narrowed-libraries'])
})

test('library scopes survive a restart and a backup restore', async (t) => {
  const f = await migrationFixture(t)
  const { sofia } = await twoPeople(f)
  f.store.db.exec('PRAGMA wal_checkpoint(FULL)')
  const reopened = new Store(join(f.root, 'lantern.sqlite'), f.store.options)
  t.after(() => reopened.close())
  assert.deepEqual([...allowedLibraryIds(reopened, { id: sofia } as never)!], ['films'])
  const backup = join(f.root, 'backup'),
    restored = join(f.root, 'restored')
  await createBackup({ database: join(f.root, 'lantern.sqlite'), destination: backup })
  const result = await restoreBackup({ source: backup, destination: restored })
  const db = new DatabaseSync(result.database)
  try {
    assert.deepEqual(
      db
        .prepare('SELECT subject,libraries FROM library_access_scopes ORDER BY subject')
        .all()
        .map((r: any) => [r.subject, r.libraries]),
      [
        ['account', '["films"]'],
        ['profile', '["series"]'],
      ],
    )
  } finally {
    db.close()
  }
})

test('clearing a scope is kept as a native choice: repeat imports respect it and stale forms are refused', async (t) => {
  const f = await migrationFixture(t)
  await apply(f, await migrate(f, { sofia: { kind: 'profile', profileId: f.familyOwner } }))
  const owner = await as(f, f.familyOwner)
  assert.deepEqual(await owner.catalogue(), FILMS)
  const set = (libraries: string[] | null, revision: number) =>
    f.call('manage/library-access', 'POST', {
      subject: 'profile',
      subjectId: f.familyOwner,
      libraries,
      revision,
    })
  const cleared = await set(null, 1)
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
  assert.deepEqual(
    cleared.body.scopes.map((s: any) => [s.subjectId, s.libraries, s.origin, s.revision]),
    [[f.familyOwner, null, 'native', 2]],
  )
  assert.ok((await owner.catalogue()).includes('Show One'))
  assert.equal(allowedLibraryIds(f.store, { id: f.familyOwner } as Profile), null)

  const again = await migrate(f, {})
  const sofia = again.users.find((u: any) => u.name === 'sofia')
  assert.deepEqual(
    [sofia.libraryScope.outcome, sofia.libraryScope.mode, sofia.libraryScope.libraries],
    ['kept-native', 'unrestricted', []],
  )
  assert.ok(!sofia.warnings.includes('broader-libraries'))
  await apply(f, again)
  assert.deepEqual(
    {
      ...f.store.one(
        "SELECT libraries,origin,revision FROM library_access_scopes WHERE subject='profile' AND subject_id=?",
        f.familyOwner,
      )!,
    },
    { libraries: null, origin: 'native', revision: 2 },
  )
  assert.ok((await owner.catalogue()).includes('Show One'))

  assert.equal((await set(['series'], 2)).status, 200)
  assert.equal((await set(['films'], 1)).status, 409)
  assert.equal((await set(['films'], 0)).status, 409)
  assert.deepEqual(
    f.store
      .all(
        "SELECT action,before,after,origin FROM library_access_events WHERE subject='profile' AND subject_id=? ORDER BY at,rowid",
        f.familyOwner,
      )
      .map((e) => [e.action, e.before, e.after, e.origin]),
    [
      ['set', null, '["films"]', 'jellyfin-migration'],
      ['cleared', '["films"]', null, 'native'],
      ['set', null, '["series"]', 'native'],
    ],
  )
})

test('broadening an already linked person on a repeat import needs fresh acceptance', async (t) => {
  const f = await migrationFixture(t)
  await apply(f, await migrate(f, { sofia: { kind: 'profile', profileId: f.familyOwner } }))
  const broaden = { kind: 'profile', profileId: f.familyOwner, libraries: 'broaden' }
  const unaccepted = await migrate(f, { sofia: broaden })
  const sofia = unaccepted.users.find((u: any) => u.name === 'sofia')
  assert.ok(sofia.warnings.includes('broader-libraries'))
  assert.match(sofia.problem, /accept the warnings/)
  assert.equal(unaccepted.canConfirm, false)
  const refused = await f.call(`${f.base}/migrations/${unaccepted.id}/confirm`, 'POST', {
    digest: unaccepted.digest,
    acknowledge: true,
  })
  assert.notEqual(refused.status, 200)
  assert.equal(
    f.store.one(
      "SELECT libraries FROM library_access_scopes WHERE subject='profile' AND subject_id=?",
      f.familyOwner,
    )!.libraries,
    '["films"]',
  )
  assert.equal(
    (await f.call(`${f.base}/migrations/${unaccepted.id}/cancel`, 'POST', {})).status,
    200,
  )

  const accepted = await migrate(f, { sofia: { ...broaden, acknowledge: true } })
  assert.equal(accepted.users.find((u: any) => u.name === 'sofia').problem, null)
  await apply(f, accepted)
  assert.deepEqual(
    {
      ...f.store.one(
        "SELECT libraries,origin FROM library_access_scopes WHERE subject='profile' AND subject_id=?",
        f.familyOwner,
      )!,
    },
    { libraries: null, origin: 'jellyfin-migration' },
  )
  assert.ok((await (await as(f, f.familyOwner)).catalogue()).includes('Show One'))
})

test('a hidden title leaves the inbox, activity pages, reports, playback metrics and outbound alerts', async (t) => {
  const f = await migrationFixture(t, {
    storeOptions: {
      notificationWebhook: {
        enabled: true,
        url: 'http://127.0.0.1:9/hook',
        secret: 'fixture-shared-secret-0123456789abcdef',
        allowLoopbackHttp: true,
      },
    },
  })
  const raw = await f.session(f.family, f.familyOwner)
  optInNotificationDelivery(f.store, active(f.store, digest(raw))!)
  const fileOf = (titleId: string) =>
    f.store.one('SELECT id FROM files WHERE title_id=? LIMIT 1', titleId)!.id as string
  for (const [key, titleId] of [
    ['films', f.titles.blade],
    ['series', f.titles.show],
  ]) {
    f.store.run(
      "INSERT INTO notifications (id,profile_id,title_id,event_key,kind,message) VALUES (?,?,?,?,'issue','Update')",
      `n-${key}`,
      f.familyOwner,
      titleId,
      `event-${key}`,
    )
    f.store.run(
      "INSERT INTO issues (id,profile_id,title_id,category,description) VALUES (?,?,?,'video','Report')",
      `i-${key}`,
      f.familyOwner,
      titleId,
    )
    f.store.run(
      "INSERT INTO playback_metrics (session_id,profile_id,title_id,file_id,mode,stalls,bandwidth,buffer_seconds,quality,dropped_frames,position) VALUES (?,?,?,?,'direct',0,1,1,1,0,1)",
      `m-${key}`,
      f.familyOwner,
      titleId,
      fileOf(titleId),
    )
    f.store.run(
      "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES (?,?,?,?,?,'manual',1,10,0)",
      `v-${key}`,
      f.familyOwner,
      titleId,
      titleId,
      `s-${key}`,
    )
  }
  const call = (path: string, method = 'GET', body?: unknown) =>
    f.callAs(raw, f.familyOwner, path, method, body)
  const seen = async () => ({
    inbox: (await call('notifications')).body.items.map((n: any) => n.id).sort(),
    unread: (await call('notifications')).body.unread,
    inboxPage: (await call('activity/notifications')).body.items.map((n: any) => n.id).sort(),
    pageUnread: (await call('activity/notifications')).body.unread,
    history: (await call('activity/history')).body.items.map((v: any) => v.id).sort(),
    issues: (await call('issues')).body.map((i: any) => i.id).sort(),
    issuePage: (await call('activity/issues')).body.items.map((i: any) => i.id).sort(),
    metrics: (await call('playback/metrics')).body.map((m: any) => m.id).sort(),
  })
  assert.deepEqual(await seen(), {
    inbox: ['n-films', 'n-series'],
    unread: 2,
    inboxPage: ['n-films', 'n-series'],
    pageUnread: 2,
    history: ['v-films', 'v-series'],
    issues: ['i-films', 'i-series'],
    issuePage: ['i-films', 'i-series'],
    metrics: ['m-films', 'm-series'],
  })

  const original = globalThis.fetch
  let failing = true
  const sent: string[] = []
  globalThis.fetch = async (_url, init) => {
    sent.push(String(init?.body ?? ''))
    return new Response(null, { status: failing ? 503 : 204 })
  }
  t.after(() => {
    globalThis.fetch = original
  })
  await runNotificationDeliveryPass(f.store)
  const queued = () =>
    Object.fromEntries(
      f.store
        .all('SELECT notification_id,state FROM notification_deliveries ORDER BY notification_id')
        .map((d) => [d.notification_id, d.state]),
    )
  assert.deepEqual(Object.keys(queued()), ['n-films', 'n-series'])

  const scoped = await f.call('manage/library-access', 'POST', {
    subject: 'profile',
    subjectId: f.familyOwner,
    libraries: ['series'],
    revision: 0,
  })
  assert.equal(scoped.status, 200, JSON.stringify(scoped.body))
  assert.deepEqual(await seen(), {
    inbox: ['n-series'],
    unread: 1,
    inboxPage: ['n-series'],
    pageUnread: 1,
    history: ['v-series'],
    issues: ['i-series'],
    issuePage: ['i-series'],
    metrics: ['m-series'],
  })
  assert.equal((await call('notifications/read', 'POST', { all: true })).status, 200)
  assert.deepEqual(
    f.store
      .all('SELECT id,read_at IS NOT NULL done FROM notifications ORDER BY id')
      .map((n) => [n.id, n.done]),
    [
      ['n-films', 0],
      ['n-series', 1],
    ],
  )

  f.store.run("UPDATE notifications SET read_at=NULL WHERE id='n-series'")
  f.store.run('UPDATE notification_deliveries SET next_at=0')
  failing = false
  sent.length = 0
  await runNotificationDeliveryPass(f.store)
  assert.deepEqual(queued(), { 'n-films': 'cancelled', 'n-series': 'delivered' })
  assert.equal(sent.length, 1)
})
