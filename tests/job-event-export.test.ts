/**
 * Structured background-job event timeline export on real SQLite (see
 * docs/job-event-export.md). Production `handleRequest` for routing, headers,
 * authority and limits; the adapter directly where a test needs to change the
 * database at an exact point of the read. Assertions compare small strings,
 * numbers and digests only.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, digest, HttpError, id, seedDemo } from '../src/server/store.ts'
import { active, attachAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { automationStatus } from '../src/server/jobs.ts'
import {
  buildJobEventExport,
  routeJobEventExport,
  type JobEventExportLimits,
} from '../src/server/job-event-export.ts'
import {
  confirmJobEventRetention,
  ensureJobEventRetentionSchema,
  previewJobEventRetention,
  runJobEventRetentionPass,
} from '../src/server/job-retention.ts'
import {
  JOB_EVENT_EXPORT_FILENAME,
  JOB_EVENT_EXPORT_FORMAT,
  JOB_EVENT_EXPORT_KINDS,
  JOB_EVENT_EXPORT_MAX_EVENTS,
  JOB_EVENT_EXPORT_STATES,
  isJobEventExport,
  jobEventExportPath,
  type JobEventExport,
} from '../src/lib/job-event-export.ts'
import type { Profile } from '../src/lib/types.ts'
import {
  COUNTS,
  FORBIDDEN,
  T,
  TOTAL,
  caller,
  checked,
  device,
  schemaDigest,
  seeded,
  tableDigests,
} from './helpers/job-event-export.ts'

const PATH = 'manage/job-event-export'

/** Adapter call with an explicit `fresh` (the HTTP adapter passes checkedProfile). */
function exportWith(
  store: Store,
  current: Profile,
  fresh: () => Profile,
  query = '',
  limits?: Partial<JobEventExportLimits>,
) {
  return routeJobEventExport({
    store,
    current,
    fresh,
    method: 'GET',
    path: PATH,
    query: new URLSearchParams(query),
    limits,
  })!
}
async function parsed(response: Response) {
  const text = await response.text()
  return { text, document: JSON.parse(text) as JobEventExport }
}
function refusal(run: () => unknown) {
  try {
    run()
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, message: error.message }
    throw error
  }
  return assert.fail('expected a refusal')
}
/** Everything except the export time, as one digest. */
const body = (document: JobEventExport) => digest(JSON.stringify({ ...document, exportedAt: null }))
const leaks = (text: string, extra: string[] = []) =>
  [...FORBIDDEN, ...extra].filter((marker) => text.includes(marker))

/** Job ids the dashboard shows for these filters, across every page. */
function dashboardJobs(store: Store, profile: Profile, kind: string, state: string) {
  const ids: string[] = []
  let cursor = ''
  for (;;) {
    const page = automationStatus(store, profile, {
      kind,
      state,
      limit: '100',
      ...(cursor ? { cursor } : {}),
    })
    ids.push(...page.jobs.map((j) => j.id))
    if (!page.nextCursor) return ids
    cursor = page.nextCursor
  }
}

test('a native administrator downloads every stored event in order with private headers', async (t) => {
  const { store, ids, admin, adminId, accountId, otherAccount } = await seeded(t)
  const call = caller(store, admin.raw)
  const response = await call(PATH)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'application/json; charset=utf-8')
  assert.equal(
    response.headers.get('Content-Disposition'),
    `attachment; filename="${JOB_EVENT_EXPORT_FILENAME}"`,
  )
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
  const { text, document } = await parsed(response)
  assert.equal(response.headers.get('Content-Length'), String(Buffer.byteLength(text, 'utf8')))
  assert.ok(isJobEventExport(document))
  assert.equal(document.format, JOB_EVENT_EXPORT_FORMAT)
  assert.equal(document.schemaVersion, 1)
  assert.equal(document.complete, true)
  assert.equal(document.backup, false)
  assert.equal(document.scope.filters.kind, null)
  assert.equal(document.scope.filters.currentState, null)
  assert.equal(document.scope.ageLimit, null)
  assert.equal(document.units.timestamps, 'UTC ISO 8601')
  assert.equal(document.order.events, 'at ASC, id ASC')
  assert.match(document.scope.excluded.join(' '), /removed by job event retention/)
  assert.match(document.scope.excluded.join(' '), /not a backup/)
  assert.equal(document.counts.jobs, 6)
  assert.equal(document.counts.events, TOTAL)
  assert.equal(document.events.length, TOTAL)

  // Complete and ordered: every stored event, oldest first, ties by event id.
  const stored = store
    .all('SELECT id,job_id,kind,at FROM background_events')
    .map((r) => ({ id: String(r.id), jobId: String(r.job_id), kind: String(r.kind), at: r.at }))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  assert.equal(
    digest(JSON.stringify(document.events.map((e) => [e.id, e.jobId, e.eventKind, e.at]))),
    digest(
      JSON.stringify(stored.map((e) => [e.id, e.jobId, e.kind, new Date(e.at).toISOString()])),
    ),
  )
  const tied = document.events.filter((e) => e.at === new Date(T).toISOString())
  assert.equal(tied.length, COUNTS.family + 2, 'the equal-time block is complete')
  assert.ok(new Set(tied.map((e) => e.jobId)).size === 2)
  // Jobs, newest current state first, with their own counts and current state.
  assert.equal(
    document.jobs.map((j) => j.id).join(','),
    [ids.family, ids.adult, ids.unrated, ids.library, ids.iptv, ids.old].join(','),
  )
  const family = document.jobs[0]
  assert.equal(family.kind, 'acquire')
  assert.equal(family.titleId, 'family')
  assert.equal(family.currentState, 'review')
  assert.equal(family.attempts, 4)
  assert.equal(family.eventCount, COUNTS.family)
  assert.equal(family.nextCheckAt, null, 'review jobs have no scheduled check')
  assert.equal(family.currentStateUpdatedAt, new Date(T + 500).toISOString())
  const library = document.jobs.find((j) => j.id === ids.library)!
  assert.equal(library.titleId, null)
  assert.equal(library.currentState, 'waiting')
  assert.equal(library.nextCheckAt, new Date(T + 3 * 86400000).toISOString())
  assert.equal(
    document.jobs.map((j) => j.eventCount).join(','),
    [COUNTS.family, COUNTS.adult, COUNTS.unrated, COUNTS.library, COUNTS.iptv, COUNTS.old].join(
      ',',
    ),
  )
  // Exact keys only.
  assert.equal(
    Object.keys(family).sort().join(','),
    'attempts,currentState,currentStateUpdatedAt,eventCount,id,kind,nextCheckAt,titleId',
  )
  assert.equal(Object.keys(document.events[0]).sort().join(','), 'at,eventKind,id,jobId')
  // Nothing private: messages, targets, payloads, leases, people, devices.
  assert.deepEqual(leaks(text, [adminId, accountId, otherAccount, admin.raw, admin.token]), [])
})

test('job type and current-status filters select exactly the dashboard’s jobs', async (t) => {
  const { store, admin, adminId, accountId } = await seeded(t)
  const limited = device(store, accountId, 'limited-admin')
  for (const who of [admin, limited]) {
    const profile = who.profile()
    for (const kind of ['', ...JOB_EVENT_EXPORT_KINDS])
      for (const state of ['', ...JOB_EVENT_EXPORT_STATES]) {
        const query = new URLSearchParams({ kind, state }).toString()
        const { document } = await parsed(
          exportWith(store, profile, checked(store, who.token, profile), query),
        )
        const expected = dashboardJobs(store, profile, kind, state)
        assert.equal(
          document.jobs.map((j) => j.id).join(','),
          expected.join(','),
          `${profile.name} ${kind}/${state}`,
        )
        assert.equal(document.scope.filters.kind, kind || null)
        assert.equal(document.scope.filters.currentState, state || null)
        const stored = expected.length
          ? Number(
              store.one(
                `SELECT COUNT(*) n FROM background_events WHERE job_id IN (${expected.map(() => '?').join(',')})`,
                ...expected,
              )!.n,
            )
          : 0
        assert.equal(document.counts.events, stored)
        assert.ok(document.events.every((e) => expected.includes(e.jobId)))
        assert.ok(
          document.jobs.every((j) => (state ? j.currentState === state : true)),
          'state filters the CURRENT state',
        )
      }
  }
  // Age limit: the limited administrator never sees adult or unrated title jobs.
  const profile = limited.profile()
  const { text, document } = await parsed(
    exportWith(store, profile, checked(store, limited.token, profile)),
  )
  assert.equal(document.scope.ageLimit, 12)
  assert.equal(
    document.jobs
      .map((j) => j.titleId)
      .filter(Boolean)
      .join(','),
    'family',
  )
  assert.equal(document.counts.events, TOTAL - COUNTS.adult - COUNTS.unrated)
  assert.equal(text.includes('adult') || text.includes('unrated'), false)
  // An account-level limit applies to the household administrator too.
  store.run('UPDATE accounts SET age_limit=5 WHERE id=?', accountId)
  const owner = admin.profile()
  assert.equal(owner.id, adminId)
  const strict = await parsed(exportWith(store, owner, checked(store, admin.token, owner)))
  assert.equal(strict.document.scope.ageLimit, 5)
  assert.equal(strict.document.jobs.filter((j) => j.titleId).length, 0)
  assert.equal(strict.document.counts.jobs, 3, 'unbound system jobs remain')
  assert.match(strict.document.scope.excluded.join(' '), /rated above 5/)
  // A title-bound job whose title is gone is hidden, as on the dashboard.
  store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', accountId)
  store.db.exec('PRAGMA foreign_keys=OFF')
  store.run("UPDATE background_jobs SET title_id='deleted-title' WHERE title_id='unrated'")
  store.db.exec('PRAGMA foreign_keys=ON')
  // The earlier profile object is stale now that the age limit changed.
  assert.equal(
    refusal(() => exportWith(store, owner, checked(store, admin.token, owner))).status,
    409,
  )
  const unlimited = admin.profile()
  const gone = await parsed(exportWith(store, unlimited, checked(store, admin.token, unlimited)))
  assert.equal(gone.document.counts.jobs, 5)
  assert.equal(gone.document.counts.events, TOTAL - COUNTS.unrated)
  assert.equal(dashboardJobs(store, unlimited, '', '').length, 5)
})

test('the query is strict and no profile can be chosen through it', async (t) => {
  const { store, admin, accountId } = await seeded(t)
  const profile = admin.profile()
  for (const query of [
    'cursor=abc',
    'limit=10',
    'since=2026-01-01',
    'kind=acquire&kind=library',
    'state=review&state=review',
    'kind=ACQUIRE',
    'kind=other',
    'state=running ',
    'state=Needs%20review',
    `profile=${profile.id}`,
    'format=csv',
  ]) {
    const result = refusal(() => exportWith(store, profile, () => profile, query))
    assert.equal(result.status, 400, query)
    assert.match(result.message, /only those two filters/)
  }
  // Empty values mean "all", like the dashboard.
  const all = await parsed(exportWith(store, profile, () => profile, 'kind=&state='))
  assert.equal(all.document.counts.events, TOTAL)
  assert.equal(jobEventExportPath({ kind: '', state: '' }), PATH)
  assert.equal(
    jobEventExportPath({ kind: 'iptv', state: 'review' }),
    `${PATH}?kind=iptv&state=review`,
  )
  // Through HTTP: another profile cannot be named by query or header.
  const call = caller(store, admin.raw)
  const child = store.one("SELECT id FROM profiles WHERE id='child'")!.id
  assert.equal((await call(`${PATH}?profile=${child}`)).status, 409)
  assert.equal((await call(PATH, { 'X-Lantern-Profile': child })).status, 409)
  assert.equal((await call(`${PATH}?profile=${profile.id}`)).status, 400)
  assert.equal((await call(PATH, {}, 'POST')).status, 404)
  assert.equal((await call(`${PATH}/extra`)).status, 404)
  const fresh = device(store, accountId, profile.id)
  assert.equal((await caller(store, fresh.raw)(`${PATH}?kind=iptv`)).status, 200)
})

test('only fresh native administrators may export; demo and other households are refused', async (t) => {
  const { store, accountId, otherAccount } = await seeded(t)
  const child = device(store, accountId, 'child')
  let response = await caller(store, child.raw)(PATH)
  assert.equal(response.status, 403)
  // A household manager who is not a server administrator.
  const otherProfile = store.one('SELECT id FROM profiles WHERE account_id=?', otherAccount)!.id
  const other = device(store, otherAccount, otherProfile)
  response = await caller(store, other.raw)(PATH)
  assert.equal(response.status, 403)
  // No device, no profile.
  response = await handleAnonymous(store)
  assert.equal(response.status, 401)
  const noProfile = device(store, accountId)
  assert.equal((await caller(store, noProfile.raw)(PATH)).status, 401)
  // Demo households are refused even where demo administration is allowed.
  const demo = new Store(':memory:', {
    demo: true,
    allowDemoAdministration: true,
    allowDemoAcquisition: true,
  })
  t.after(() => demo.close())
  await seedDemo(demo)
  const raw = id() + id(),
    token = digest(raw)
  demo.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', token, Date.now() + 86400000)
  attachAccount(demo, token, 'demo-household')
  const manager = profiles(demo, token).find((p) => p.isManager && !p.locked)!
  await selectProfile(demo, token, manager.id)
  const demoProfile = active(demo, token)
  assert.equal(demoProfile.accountId, 'demo-household')
  assert.equal((await caller(demo, raw)(PATH)).status, 403)
  const refused = refusal(() => exportWith(demo, demoProfile, () => demoProfile))
  assert.equal(refused.status, 403)
  assert.match(refused.message, /Demo profiles cannot export job events/)
  // A demo profile cannot be smuggled in as the fresh profile either.
  const { store: native, admin } = await seeded(t)
  const owner = admin.profile()
  assert.equal(refusal(() => exportWith(native, owner, () => demoProfile)).status, 409)
})

async function handleAnonymous(store: Store) {
  const { handleRequest } = await import('../src/server/http.ts')
  return handleRequest(
    store,
    new Request(`http://lantern.local/api/${PATH}`, {
      headers: { Origin: 'http://lantern.local', 'X-Lantern-Request': '1' },
    }),
  )
}

test('authority is re-read inside the snapshot: switches, demotion, disabling and age changes refuse', async (t) => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp', 'job-event-export-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'lantern.db')
  const { store, admin, accountId, adminId } = await seeded(t, file)
  const other = new Store(file, { demo: false })
  t.after(() => other.close())
  const current = admin.profile()
  const restore = () =>
    other.transaction(() => {
      other.run('UPDATE accounts SET is_admin=1,disabled=0,age_limit=NULL WHERE id=?', accountId)
      other.run('UPDATE profiles SET is_manager=1,disabled=0,age_limit=NULL WHERE id=?', adminId)
      other.run('UPDATE devices SET active_profile_id=? WHERE token=?', adminId, admin.token)
    })
  const cases: [string, string, number][] = [
    ['switched profile', "UPDATE devices SET active_profile_id='child' WHERE token=?", 409],
    ['demoted account', 'UPDATE accounts SET is_admin=0 WHERE id=?', 403],
    ['demoted profile', 'UPDATE profiles SET is_manager=0 WHERE id=?', 403],
    ['disabled profile', 'UPDATE profiles SET disabled=1 WHERE id=?', 403],
    ['disabled account', 'UPDATE accounts SET disabled=1 WHERE id=?', 403],
    ['profile age limit', 'UPDATE profiles SET age_limit=12 WHERE id=?', 409],
    ['account age limit', 'UPDATE accounts SET age_limit=12 WHERE id=?', 409],
  ]
  const before = tableDigests(store)
  for (const [name, sql, status] of cases) {
    const target = sql.includes('devices')
      ? admin.token
      : sql.includes('accounts')
        ? accountId
        : adminId
    // Another connection commits the change after authorization, before the snapshot.
    const fresh = () => {
      other.run(sql, target)
      return checked(store, admin.token, current)()
    }
    const result = refusal(() => exportWith(store, current, fresh))
    assert.equal(result.status, status, name)
    assert.equal(store.db.isTransaction, false, 'the read snapshot is always released')
    restore()
  }
  assert.equal(tableDigests(store), before, 'refusals change nothing')
  // A stale `current` (already demoted) is refused before any read.
  other.run('UPDATE accounts SET is_admin=0 WHERE id=?', accountId)
  assert.equal(refusal(() => exportWith(store, current, () => current)).status, 403)
  restore()
  assert.equal(
    (await parsed(exportWith(store, current, checked(store, admin.token, current)))).document.counts
      .events,
    TOTAL,
  )
})

test('competing inserts, deletes and a retention pass never produce a mixed snapshot', async (t) => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp', 'job-event-export-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'lantern.db')
  const { store, admin, ids } = await seeded(t, file)
  const other = new Store(file, { demo: false })
  t.after(() => other.close())
  // Retention tables exist before the read; the export itself never creates them.
  ensureJobEventRetentionSchema(other)
  const current = admin.profile()
  const baseline = await parsed(exportWith(store, current, checked(store, admin.token, current)))
  assert.equal(baseline.document.counts.events, TOTAL)
  let deleted = 0
  const fresh = () => {
    // The snapshot starts with this read...
    const profile = checked(store, admin.token, current)()
    // ...then another connection commits changes the export must not see.
    other.transaction(() => {
      for (let i = 0; i < 7; i++)
        other.run(
          "INSERT INTO background_events VALUES (?,?,NULL,'retry','new',?)",
          id(),
          ids.family,
          T,
        )
      other.run(
        'DELETE FROM background_events WHERE rowid IN (SELECT rowid FROM background_events WHERE job_id=? LIMIT 3)',
        ids.library,
      )
      other.run(
        "UPDATE background_jobs SET state='failed',updated_at=? WHERE id=?",
        T + 900,
        ids.iptv,
      )
    })
    const preview = previewJobEventRetention(other, current, {
      retentionDays: 7,
      keepPerJob: 10,
      expectedRevision: 0,
    })
    confirmJobEventRetention(other, () => current, preview.id, {
      digest: preview.digest,
      acknowledge: true,
    })
    deleted = runJobEventRetentionPass(other).deleted
    return profile
  }
  const during = await parsed(exportWith(store, current, fresh))
  assert.equal(deleted, COUNTS.old - 10, 'the competing retention pass really deleted events')
  assert.equal(body(during.document), body(baseline.document), 'exactly the earlier snapshot')
  const after = await parsed(exportWith(store, current, checked(store, admin.token, current)))
  assert.equal(after.document.counts.events, TOTAL + 7 - 3 - deleted)
  assert.equal(after.document.jobs.find((j) => j.id === ids.iptv)!.currentState, 'failed')
  assert.equal(after.document.jobs.find((j) => j.id === ids.family)!.eventCount, COUNTS.family + 7)
  assert.equal(after.document.jobs.find((j) => j.id === ids.old)!.eventCount, 10)
})

test('the export writes nothing, creates no schema and leaves every row unchanged', async (t) => {
  const { store, admin } = await seeded(t)
  const call = caller(store, admin.raw)
  await call(PATH) // first request may record the session's last-seen time
  const schema = schemaDigest(store)
  const tables = tableDigests(store)
  const current = admin.profile()
  const changes = Number(store.one('SELECT total_changes() n')!.n)
  for (const query of ['', 'kind=acquire', 'state=completed', 'kind=library&state=waiting'])
    assert.equal(
      exportWith(store, current, checked(store, admin.token, current), query).status,
      200,
    )
  assert.equal(Number(store.one('SELECT total_changes() n')!.n), changes, 'no row was written')
  assert.equal((await call(`${PATH}?kind=iptv`)).status, 200)
  assert.equal(schemaDigest(store), schema)
  assert.equal(tableDigests(store), tables)
  assert.equal(
    store.one("SELECT name FROM sqlite_master WHERE name LIKE 'job_event_retention%'"),
    undefined,
    'no retention tables or other schema appear',
  )
})

test('count, job and size limits fail the whole export with guidance', async (t) => {
  const { store, admin, ids } = await seeded(t)
  const current = admin.profile()
  const fresh = checked(store, admin.token, current)
  assert.equal(exportWith(store, current, fresh, '', { events: TOTAL }).status, 200)
  let result = refusal(() => exportWith(store, current, fresh, '', { events: TOTAL - 1 }))
  assert.equal(result.status, 413)
  assert.match(
    result.message,
    new RegExp(
      `match ${TOTAL} events, more than the ${TOTAL - 1}.*Nothing was downloaded\\. Choose a job type or status`,
    ),
  )
  // Narrower filters fit under the same limit.
  const narrow = await parsed(exportWith(store, current, fresh, 'kind=iptv', { events: TOTAL - 1 }))
  assert.equal(narrow.document.counts.events, COUNTS.iptv)
  result = refusal(() => exportWith(store, current, fresh, '', { jobs: 5 }))
  assert.equal(result.status, 413)
  assert.match(result.message, /match 6 jobs, more than the 5/)
  result = refusal(() => exportWith(store, current, fresh, '', { bytes: 4096 }))
  assert.equal(result.status, 413)
  assert.match(result.message, /MB, more than the 0 MB.*Nothing was downloaded/)
  // The real default, through HTTP.
  store.transaction(() => {
    for (let i = TOTAL; i <= JOB_EVENT_EXPORT_MAX_EVENTS; i++)
      store.run(
        "INSERT INTO background_events VALUES (?,?,NULL,'waiting','m',?)",
        id(),
        ids.library,
        T + i,
      )
  })
  const response = await caller(store, admin.raw)(PATH)
  assert.equal(response.status, 413)
  assert.equal(response.headers.get('Content-Disposition'), null)
  assert.match(
    ((await response.json()) as { error: string }).error,
    /match 50,001 events, more than the 50,000/,
  )
})

test('malformed or legacy rows fail generically and are never echoed', async (t) => {
  const { store, admin, ids } = await seeded(t)
  const current = admin.profile()
  const fresh = checked(store, admin.token, current)
  const job = (
    jobId: string,
    kind: string,
    state: string,
    attempts = 0,
    titleId: string | null = null,
  ) =>
    store.run(
      'INSERT INTO background_jobs (id,kind,target,title_id,state,attempts,updated_at) VALUES (?,?,?,?,?,?,?)',
      jobId,
      kind,
      `leaky-${id()}`,
      titleId,
      state,
      attempts,
      T,
    )
  const cases: [string, () => void, string?][] = [
    ['job id', () => job('LEAKY-JOB-ID', 'library', 'completed')],
    ['job kind', () => job(id(), 'LEAKY-KIND', 'completed')],
    ['job state', () => job(id(), 'library', 'LEAKY-STATE'), 'state=completed'],
    ['attempts', () => job(id(), 'library', 'completed', -1)],
    [
      'title id',
      () => {
        store.run("INSERT INTO titles (id,name,age_rating) VALUES ('Leaky Title/Path','x',6)")
        job(id(), 'acquire', 'review', 0, 'Leaky Title/Path')
      },
      'kind=library',
    ],
    [
      'event kind',
      () =>
        store.run(
          "INSERT INTO background_events VALUES (?,?,NULL,'LEAKY-EVENT-KIND','m',1)",
          id(),
          ids.iptv,
        ),
      'kind=acquire',
    ],
    [
      'event id',
      () =>
        store.run(
          "INSERT INTO background_events VALUES ('LEAKY-EVENT-ID',?,NULL,'retry','m',1)",
          ids.iptv,
        ),
    ],
    [
      'event time (text)',
      () =>
        store.run(
          "INSERT INTO background_events VALUES (?,?,NULL,'retry','m','LEAKY-AT')",
          id(),
          ids.iptv,
        ),
    ],
    [
      'event time (fraction)',
      () =>
        store.run(
          "INSERT INTO background_events VALUES (?,?,NULL,'retry','m',1.5)",
          id(),
          ids.iptv,
        ),
    ],
  ]
  const clean = tableDigests(store)
  for (const [name, insert, unaffected] of cases) {
    store.db.exec('SAVEPOINT malformed')
    insert()
    const result = refusal(() => exportWith(store, current, fresh))
    assert.equal(result.status, 500, name)
    assert.match(result.message, /could not be read safely, so nothing was downloaded/)
    assert.equal(/leaky/i.test(result.message), false, name)
    // A filter that leaves the row out still exports.
    if (unaffected) {
      const ok = exportWith(store, current, () => current, unaffected)
      assert.equal(ok.status, 200, `${name} filtered out`)
      assert.equal(/leaky/i.test(await ok.text()), false)
    }
    store.db.exec('ROLLBACK TO malformed; RELEASE malformed')
  }
  assert.equal(tableDigests(store), clean)
  // HTTP returns the same generic error without a download.
  store.run(
    "INSERT INTO background_events VALUES (?,?,NULL,'LEAKY-EVENT-KIND','m',1)",
    id(),
    ids.iptv,
  )
  const response = await caller(store, admin.raw)(PATH)
  assert.equal(response.status, 500)
  assert.equal(response.headers.get('Content-Disposition'), null)
  assert.equal(/leaky/i.test(await response.text()), false)
})

test('the export is rate limited per device', async (t) => {
  const { store, admin } = await seeded(t)
  const call = caller(store, admin.raw)
  for (let i = 0; i < 6; i++) assert.equal((await call(`${PATH}?kind=iptv`)).status, 200)
  assert.equal((await call(`${PATH}?kind=iptv`)).status, 429)
})
