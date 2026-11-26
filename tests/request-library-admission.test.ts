import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { id } from '../src/server/store.ts'
import { approvedScope } from '../src/server/acquisition.ts'
import { updateAcquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { BackgroundWorker, configureAutomation } from '../src/server/jobs.ts'
import { profileDto } from '../src/server/domain.ts'
import { titleLibraryHidden, withLibraryScope } from '../src/server/library-access.ts'
import { ensureTitleConsolidationSchema } from '../src/server/title-consolidation.ts'
import { bindExternalIdentity } from '../src/server/external-identities.ts'
import { JELLYFIN_SERVER, JELLYFIN_USERS, seerrFixture } from './helpers/seerr-migration.ts'

type Fixture = Awaited<ReturnType<typeof seerrFixture>>

const OUTSIDE = 'This title is outside the libraries this person can use.'
const AGE = 'This title is not classified for this person’s age limit.'
const FAMILY_PASSWORD = 'fixture family password'

async function twoLibraries(t: TestContext) {
  const f = await seerrFixture(t)
  const archive = join(f.root, 'archive')
  await mkdir(archive, { recursive: true })
  const libraries = JSON.parse((f.storeOptions as any).libraries)
  Object.assign(f.storeOptions, {
    libraries: JSON.stringify([
      ...libraries,
      { id: 'archive', name: 'Archive', path: archive, kind: 'movies' },
    ]),
  })
  f.reopen()
  assert.equal(
    f.store.one('SELECT library_id FROM files WHERE title_id=?', f.titles.arrival)!.library_id,
    'films',
  )
  return f
}

async function limit(
  f: Fixture,
  subject: 'account' | 'profile',
  subjectId: string,
  libraries: string[] | null,
) {
  const status = (await f.call('manage/library-access')).body
  const current = status.scopes.find((s: any) => s.subject === subject && s.subjectId === subjectId)
  return f.call('manage/library-access', 'POST', {
    subject,
    subjectId,
    libraries,
    revision: current?.revision ?? 0,
  })
}

async function narrow(
  f: Fixture,
  subject: 'account' | 'profile',
  subjectId: string,
  libraries: string[] | null,
) {
  const changed = await limit(f, subject, subjectId, libraries)
  assert.equal(changed.status, 200, changed.text)
}

const tableNames = (f: Fixture) =>
  new Set(
    f.store.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name as string),
  )

const HISTORY_TABLES = [
  'interests',
  'request_decisions',
  'request_events',
  'request_import_holds',
  'seerr_request_imports',
  'files',
  'download_jobs',
  'background_jobs',
  'arr_submissions',
  'arr_series_submissions',
]

const history = (f: Fixture) => {
  const present = tableNames(f)
  return Object.fromEntries(
    HISTORY_TABLES.filter((name) => present.has(name)).map((name) => [
      name,
      f.store.all(`SELECT * FROM ${name} ORDER BY rowid`),
    ]),
  )
}

async function untouched(f: Fixture, edit: () => Promise<void>) {
  const before = history(f)
  await edit()
  assert.deepEqual(history(f), before)
}

const profileRow = (f: Fixture, profileId: string) =>
  f.store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
     FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
    profileId,
  )!

const nativelyHidden = (f: Fixture, profileId: string, titleId: string) =>
  titleLibraryHidden(
    f.store,
    withLibraryScope(f.store, profileDto(profileRow(f, profileId))),
    titleId,
  )

const catalogue = (
  f: Fixture,
  titleId: string,
  libraryId: string | null,
  options: { present?: number; source?: string } = {},
) =>
  f.store.run(
    'INSERT INTO files (id,title_id,path,mime,present,source,library_id) VALUES (?,?,?,?,?,?,?)',
    id(),
    titleId,
    join(f.root, libraryId ?? 'downloads', `${id()}.mkv`),
    'video/x-matroska',
    options.present ?? 1,
    options.source ?? 'library',
    libraryId,
  )

const newTitle = (f: Fixture, name: string, kind: 'movie' | 'series', seasons: number[] = []) => {
  const titleId = id()
  f.store.run(
    'INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,?,?,?,?,?)',
    titleId,
    name,
    kind,
    2020,
    0,
    '{}',
  )
  for (const season of seasons)
    f.store.run(
      'INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES (?,?,?,?,1)',
      titleId,
      season,
      `Season ${season}`,
      8,
    )
  return titleId
}

async function select(f: Fixture, profileId: string) {
  const selected = await f.callAs(f.sofiaRaw, profileId, 'profiles/select', 'POST', { profileId })
  assert.equal(selected.status, 200, selected.text)
}

async function requestAs(
  f: Fixture,
  profileId: string,
  titleId: string,
  seasons: number[] | null = null,
) {
  await select(f, profileId)
  const made = await f.callAs(
    f.sofiaRaw,
    profileId,
    `requests/${titleId}`,
    'POST',
    seasons ? { seasons } : {},
  )
  assert.equal(made.status, 201, made.text)
}

const acquisitionCalls = (f: Fixture) =>
  f.effects.acquisition.filter((c) => /\/(prowlarr|qb)\//.test(c))

async function migrated(f: Fixture) {
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: JELLYFIN_SERVER,
    kind: 'user',
    externalId: JELLYFIN_USERS.sofia,
    nativeId: f.sofia,
  })
  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(started.status, 201, started.text)
  const review = await f.drive(started.body.id)
  assert.equal(review.state, 'review', JSON.stringify(review))
  const confirmed = await f.call(`${f.base}/migrations/${review.id}/confirm`, 'POST', {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, confirmed.text)
  assert.equal((await f.drive(review.id)).state, 'completed')
  const interestOf = (titleId: string) =>
    f.store.one('SELECT id FROM interests WHERE profile_id=? AND title_id=?', f.sofia, titleId)!
      .id as string
  return {
    blade: interestOf(f.titles.blade),
    severance: interestOf(f.titles.severance),
    heat: interestOf(f.titles.heat),
  }
}

const heldList = async (f: Fixture) => {
  const page = await f.call(`${f.base}/holds?offset=0`)
  assert.equal(page.status, 200, page.text)
  return new Map<string, any>(page.body.items.map((h: any) => [h.interestId, h]))
}

const allowedAt = (f: Fixture, interestId: string) =>
  f.store.one('SELECT allowed_at FROM request_import_holds WHERE interest_id=?', interestId)!
    .allowed_at

test('a native approved request stops counting for acquisition while its requester cannot see the title and counts again when the limit is widened, without writing request history', async (t) => {
  const f = await twoLibraries(t)
  await requestAs(f, f.sofia, f.titles.arrival)
  assert.deepEqual(approvedScope(f.store, f.titles.arrival), { approved: true, seasons: null })
  assert.equal((await f.call(`acquisition/${f.titles.arrival}`)).body.approvedInterest, true)

  await untouched(f, () => narrow(f, 'account', f.familyAccount, ['archive']))
  assert.deepEqual(approvedScope(f.store, f.titles.arrival), { approved: false, seasons: [] })
  assert.equal((await f.call(`acquisition/${f.titles.arrival}`)).body.approvedInterest, false)
  await select(f, f.sofia)
  const own = (await f.callAs(f.sofiaRaw, f.sofia, 'requests')).body
  assert.equal(
    own.some((r: any) => r.title.id === f.titles.arrival),
    false,
  )
  const again = await f.callAs(f.sofiaRaw, f.sofia, `requests/${f.titles.arrival}`, 'POST', {})
  assert.equal(again.status, 404)

  await untouched(f, () => narrow(f, 'account', f.familyAccount, null))
  assert.deepEqual(approvedScope(f.store, f.titles.arrival), { approved: true, seasons: null })
  assert.equal((await f.call(`acquisition/${f.titles.arrival}`)).body.approvedInterest, true)
  assert.deepEqual(acquisitionCalls(f), [])
})

test('a held imported request cannot be released or approved out of hold while its requester cannot see the title, and widening still needs an explicit allow', async (t) => {
  const f = await twoLibraries(t)
  catalogue(f, f.titles.severance, 'films')
  const held = await migrated(f)
  const before = await heldList(f)
  assert.equal(before.get(held.blade).canAllow, true)
  assert.match(before.get(held.blade).allowBlocked, /asked for in 4K/)
  assert.match(before.get(held.severance).allowBlocked, /waiting for approval/)

  await untouched(f, () => narrow(f, 'account', f.familyAccount, ['archive']))
  const refused = await f.call(`${f.base}/holds/${held.blade}/allow`, 'POST', {
    acknowledgeQuality: true,
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error, OUTSIDE)
  assert.equal(allowedAt(f, held.blade), null)
  const narrowed = await heldList(f)
  assert.equal(narrowed.get(held.blade).allowBlocked, OUTSIDE)
  assert.equal(narrowed.get(held.blade).canAllow, false)
  const approved = await f.call(`manage/review/${held.severance}`, 'POST', {
    state: 'approved',
    note: '',
  })
  assert.equal(approved.status, 200, approved.text)
  assert.equal(
    f.store.one('SELECT state FROM request_decisions WHERE interest_id=?', held.severance)!.state,
    'approved',
  )
  assert.equal(allowedAt(f, held.severance), null)
  assert.equal(approvedScope(f.store, f.titles.severance).approved, false)
  assert.equal(approvedScope(f.store, f.titles.blade).approved, false)

  await untouched(f, () => narrow(f, 'account', f.familyAccount, null))
  const widened = await heldList(f)
  assert.equal(widened.get(held.severance).canAllow, true)
  assert.equal(widened.get(held.severance).allowBlocked, null)
  assert.equal(allowedAt(f, held.severance), null)
  assert.equal(approvedScope(f.store, f.titles.severance).approved, false)
  const allowed = await f.call(`${f.base}/holds/${held.severance}/allow`, 'POST', {})
  assert.equal(allowed.status, 200, allowed.text)
  const released = allowedAt(f, held.severance)
  assert.notEqual(released, null)
  assert.deepEqual(approvedScope(f.store, f.titles.severance), { approved: true, seasons: [1, 2] })

  await untouched(f, () => narrow(f, 'account', f.familyAccount, ['archive']))
  assert.equal(approvedScope(f.store, f.titles.severance).approved, false)
  await untouched(f, () => narrow(f, 'account', f.familyAccount, null))
  assert.deepEqual(approvedScope(f.store, f.titles.severance), { approved: true, seasons: [1, 2] })
  assert.equal(allowedAt(f, held.severance), released)
  assert.equal(allowedAt(f, held.blade), null)
  assert.deepEqual(acquisitionCalls(f), [])
})

test('one requester losing visibility removes only that requester’s seasons, and a hidden whole-series request does not widen another requester’s seasons', async (t) => {
  const f = await twoLibraries(t)
  const partial = newTitle(f, 'Partial Series', 'series', [1, 2, 3])
  const whole = newTitle(f, 'Whole Series', 'series', [1, 2, 3])
  catalogue(f, partial, 'films')
  catalogue(f, whole, 'films')
  await requestAs(f, f.sofia, partial, [2])
  await requestAs(f, f.kid, partial, [1])
  await requestAs(f, f.sofia, whole)
  await requestAs(f, f.kid, whole, [1])
  assert.deepEqual(approvedScope(f.store, partial), { approved: true, seasons: [1, 2] })
  assert.deepEqual(approvedScope(f.store, whole), { approved: true, seasons: null })

  await untouched(f, () => narrow(f, 'profile', f.sofia, ['archive']))
  assert.deepEqual(approvedScope(f.store, partial), { approved: true, seasons: [1] })
  assert.deepEqual(approvedScope(f.store, whole), { approved: true, seasons: [1] })

  await untouched(f, () => narrow(f, 'profile', f.kid, ['archive']))
  assert.deepEqual(approvedScope(f.store, partial), { approved: false, seasons: [] })
  assert.deepEqual(approvedScope(f.store, whole), { approved: false, seasons: [] })

  await untouched(f, () => narrow(f, 'profile', f.sofia, null))
  assert.deepEqual(approvedScope(f.store, partial), { approved: true, seasons: [2] })
  assert.deepEqual(approvedScope(f.store, whole), { approved: true, seasons: null })
})

test('admission follows native library visibility exactly for intersected scopes, unknown and missing files, several libraries, request-only titles, absorbed titles, administrators and unlimited people', async (t) => {
  const f = await twoLibraries(t)
  const cases: { name: string; requester: string; files: [string | null, number][] }[] = [
    { name: 'outside-only', requester: f.sofia, files: [['archive', 1]] },
    { name: 'unknown-library', requester: f.sofia, files: [[null, 1]] },
    { name: 'missing-outside', requester: f.sofia, files: [['archive', 0]] },
    { name: 'absorbed', requester: f.sofia, files: [['films', 1]] },
    { name: 'empty-intersection', requester: f.kid, files: [['films', 1]] },
    { name: 'request-only', requester: f.sofia, files: [] },
    { name: 'missing-inside', requester: f.sofia, files: [['films', 0]] },
    {
      name: 'two-libraries',
      requester: f.sofia,
      files: [
        ['films', 1],
        ['archive', 1],
      ],
    },
    { name: 'inside', requester: f.sofia, files: [['films', 1]] },
    { name: 'empty-intersection-request-only', requester: f.kid, files: [] },
    { name: 'administrator', requester: f.owner, files: [['archive', 1]] },
  ]
  const titles = new Map<string, string>()
  for (const c of cases) {
    const titleId = newTitle(f, c.name, 'movie')
    for (const [library, present] of c.files) catalogue(f, titleId, library, { present })
    titles.set(c.name, titleId)
    if (c.requester === f.owner) {
      const made = await f.call(`requests/${titleId}`, 'POST', {})
      assert.equal(made.status, 201, made.text)
    } else await requestAs(f, c.requester, titleId)
  }
  for (const c of cases)
    assert.deepEqual(approvedScope(f.store, titles.get(c.name)!), { approved: true, seasons: null })

  const survivor = newTitle(f, 'survivor', 'movie')
  ensureTitleConsolidationSchema(f.store)
  const consolidation = id()
  f.store.run(
    'INSERT INTO title_consolidations (id,survivor_id,absorbed,digest,receipt,snapshot,actor_id,applied_at) VALUES (?,?,?,?,?,?,?,?)',
    consolidation,
    survivor,
    JSON.stringify([titles.get('absorbed')]),
    id(),
    '{}',
    '{}',
    f.owner,
    Date.now(),
  )
  f.store.run(
    'INSERT INTO title_redirects (old_id,title_id,consolidation_id,created_at) VALUES (?,?,?,?)',
    titles.get('absorbed')!,
    survivor,
    consolidation,
    Date.now(),
  )

  await untouched(f, async () => {
    await narrow(f, 'account', f.familyAccount, ['films'])
    await narrow(f, 'profile', f.sofia, ['films', 'archive'])
    await narrow(f, 'profile', f.kid, ['archive'])
  })
  const scopedAdministrator = await limit(f, 'account', f.ownerAccount, ['films'])
  assert.equal(scopedAdministrator.status, 409)

  const hiddenWhileScoped = new Set([
    'outside-only',
    'unknown-library',
    'missing-outside',
    'absorbed',
    'empty-intersection',
  ])
  for (const c of cases)
    assert.equal(
      nativelyHidden(f, c.requester, titles.get(c.name)!),
      hiddenWhileScoped.has(c.name),
      `native ${c.name}`,
    )
  for (const c of cases)
    assert.equal(
      approvedScope(f.store, titles.get(c.name)!).approved,
      !nativelyHidden(f, c.requester, titles.get(c.name)!),
      `admission ${c.name}`,
    )

  await untouched(f, async () => {
    await narrow(f, 'profile', f.kid, null)
    await narrow(f, 'profile', f.sofia, null)
    await narrow(f, 'account', f.familyAccount, null)
  })
  for (const c of cases) {
    assert.equal(
      nativelyHidden(f, c.requester, titles.get(c.name)!),
      c.name === 'absorbed',
      `native unlimited ${c.name}`,
    )
    assert.equal(
      approvedScope(f.store, titles.get(c.name)!).approved,
      c.name !== 'absorbed',
      `admission unlimited ${c.name}`,
    )
  }
})

test('automatic acquisition makes no search or download-client call for a request whose requester can no longer see the title', async (t) => {
  const f = await twoLibraries(t)
  updateAcquisitionPolicy(
    f.store,
    f.store.one('SELECT * FROM titles WHERE id=?', f.titles.arrival)!,
    {
      audioMode: 'auto',
      originalLanguage: 'en',
      minHeight: 0,
      maxHeight: null,
      note: '',
    },
  )
  await requestAs(f, f.sofia, f.titles.arrival)
  f.store.run('UPDATE files SET present=0 WHERE title_id=?', f.titles.arrival)
  assert.deepEqual(approvedScope(f.store, f.titles.arrival), { approved: true, seasons: null })

  await untouched(f, () => narrow(f, 'account', f.familyAccount, ['archive']))
  configureAutomation(f.store, profileDto(profileRow(f, f.owner)), {
    acquisition: true,
    library: false,
    iptv: false,
    searchMinutes: 30,
    libraryMinutes: 60,
    iptvMinutes: 360,
  })
  const worker = new BackgroundWorker(f.store)
  for (let i = 0; i < 6; i++) await worker.runOnce()
  assert.deepEqual(acquisitionCalls(f), [])
  assert.equal(f.effects.downloads, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  assert.equal(approvedScope(f.store, f.titles.arrival).approved, false)
})

test('library visibility comes after the age limit and leaves request-only and unlimited people’s held requests as they were', async (t) => {
  const f = await twoLibraries(t)
  const held = await migrated(f)
  const owners = new Map(
    f.store
      .all('SELECT id FROM interests WHERE profile_id=?', f.owner)
      .map((r) => [r.id as string, true]),
  )
  const sofia = profileRow(f, f.sofia)
  const aged = await f.callAs(f.sofiaRaw, f.sofia, 'profiles/edit', 'POST', {
    accountId: f.familyAccount,
    profileId: f.sofia,
    password: FAMILY_PASSWORD,
    name: sofia.name,
    avatar: sofia.avatar,
    ageLimit: 12,
    canRequest: true,
    disabled: false,
  })
  assert.equal(aged.status, 200, aged.text)
  const before = await heldList(f)
  const ownerBefore = [...before.values()]
    .filter((h) => owners.has(h.interestId))
    .map((h) => [h.interestId, h.canAllow, h.allowBlocked])
  assert.ok(ownerBefore.length > 0)

  await untouched(f, () => narrow(f, 'account', f.familyAccount, ['archive']))
  const after = await heldList(f)
  assert.equal(after.get(held.blade).allowBlocked, AGE)
  assert.equal(after.get(held.heat).allowBlocked, AGE)
  assert.deepEqual(
    [...after.values()]
      .filter((h) => owners.has(h.interestId))
      .map((h) => [h.interestId, h.canAllow, h.allowBlocked]),
    ownerBefore,
  )
  const dune = [...after.values()].find(
    (h) => !owners.has(h.interestId) && h.titleName === 'Dune: Part Two',
  )
  assert.equal(dune.canAllow, true)
  assert.equal(dune.allowBlocked, null)
})

test('a requester loses admission when the title is catalogued only outside their libraries or without a library, and regains it when a permitted file appears', async (t) => {
  const f = await twoLibraries(t)
  await narrow(f, 'account', f.familyAccount, ['films'])
  await requestAs(f, f.sofia, f.titles.heat)
  assert.deepEqual(approvedScope(f.store, f.titles.heat), { approved: true, seasons: null })

  catalogue(f, f.titles.heat, null, { source: 'download' })
  assert.deepEqual(approvedScope(f.store, f.titles.heat), { approved: false, seasons: [] })
  catalogue(f, f.titles.heat, 'archive')
  assert.deepEqual(approvedScope(f.store, f.titles.heat), { approved: false, seasons: [] })
  catalogue(f, f.titles.heat, 'films')
  assert.deepEqual(approvedScope(f.store, f.titles.heat), { approved: true, seasons: null })
  assert.equal(nativelyHidden(f, f.sofia, f.titles.heat), false)
})
