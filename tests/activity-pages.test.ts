/**
 * Activity paging through the production `handleRequest` route and real
 * SQLite: inbox, private viewing sessions and media reports. See
 * docs/activity-paging.md.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Store, seedDemo, id, digest } from '../src/server/store.ts'
import { active, attachAccount, selectProfile } from '../src/server/domain.ts'
import { commentIssue } from '../src/server/activity.ts'
import { handleRequest } from '../src/server/http.ts'
import type { HistoryPage, InboxPage, IssuePage } from '../src/lib/activity-pages.ts'
import type { Inbox, MediaIssue, ViewingSession } from '../src/lib/types.ts'

const SAME = '2026-01-01 00:00:00'
const NEWER = '2026-06-01 00:00:00'

async function fixture(t: TestContext) {
  const store = new Store(':memory:', { demo: true, allowDemoAdministration: true })
  await seedDemo(store)
  t.after(() => store.close())
  store.run(
    "INSERT INTO titles (id,name,age_rating) VALUES ('page-family','Family page',6),('page-adult','Adult page',18),('page-unknown','Unknown page',NULL)",
  )
  const devices = new Map<string, string>()
  for (const profile of ['pedro', 'sofia', 'kids']) {
    const raw = id() + id(),
      device = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
    attachAccount(store, device, 'demo-household')
    await selectProfile(store, device, profile)
    devices.set(profile, raw)
  }
  const call = async <T>(profile: string, path: string, method = 'GET', body?: unknown) => {
    const response = await handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${devices.get(profile)}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': profile,
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
      }),
    )
    return { status: response.status, body: (await response.json()) as T }
  }
  const get = async <T>(profile: string, path: string) => {
    const result = await call<T>(profile, path)
    assert.equal(result.status, 200, `${path}: ${JSON.stringify(result.body)}`)
    return result.body
  }
  const profileOf = (name: string) => {
    const raw = devices.get(name)!
    return active(store, digest(raw))
  }
  return { store, call, get, profileOf }
}
function notify(store: Store, profile: string, title: string, at: string, read = false) {
  const rowId = id()
  store.run(
    'INSERT INTO notifications (id,profile_id,title_id,event_key,kind,message,read_at,created_at) VALUES (?,?,?,?,?,?,?,?)',
    rowId,
    profile,
    title,
    `fixture:${rowId}`,
    'request',
    `Fixture ${rowId}`,
    read ? at : null,
    at,
  )
  return rowId
}
function viewing(store: Store, profile: string, title: string, at: string) {
  const rowId = id()
  store.run(
    "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed,started_at,updated_at) VALUES (?,?,?,?,?,'playback',30,600,0,?,?)",
    rowId,
    profile,
    title,
    title,
    `fixture-${rowId}`,
    at,
    at,
  )
  return rowId
}
function issue(store: Store, profile: string, title: string, at: string) {
  const rowId = id()
  store.run(
    "INSERT INTO issues (id,profile_id,title_id,category,description,created_at,updated_at) VALUES (?,?,?,'playback',?,?,?)",
    rowId,
    profile,
    title,
    `Fixture report ${rowId}`,
    at,
    at,
  )
  return rowId
}
async function traverse<
  P extends { items: { id: string }[]; more: boolean; nextCursor: string | null },
>(
  get: (path: string) => Promise<P>,
  base: string,
  between?: (pageIndex: number) => void | Promise<void>,
) {
  const pages: P[] = []
  let cursor: string | null = null
  do {
    const sep = base.includes('?') ? '&' : '?'
    const page: P = await get(cursor ? `${base}${sep}cursor=${cursor}` : base)
    assert.ok(page.items.length <= 100)
    assert.equal(page.more, page.nextCursor !== null)
    pages.push(page)
    cursor = page.nextCursor
    await between?.(pages.length)
  } while (cursor && pages.length < 50)
  return pages
}
const ids = (pages: { items: { id: string }[] }[]) => pages.flatMap((p) => p.items.map((i) => i.id))
const assertUnique = (list: string[]) => assert.equal(new Set(list).size, list.length, 'duplicate')

test('inbox pages traverse >300 equal-timestamp rows with age filters before LIMIT, stable cursors and accurate unread totals', async (t) => {
  const { store, get, call } = await fixture(t)
  const visible = new Set<string>()
  store.transaction(() => {
    for (let i = 0; i < 320; i++) {
      visible.add(notify(store, 'kids', 'page-family', SAME, i % 3 === 0))
      if (i % 8 === 0) notify(store, 'kids', 'page-adult', SAME)
      if (i % 11 === 0) notify(store, 'kids', 'page-unknown', SAME)
      if (i % 5 === 0) notify(store, 'sofia', 'page-family', SAME)
    }
  })
  const unreadVisible = () =>
    store.one(
      "SELECT COUNT(*) n FROM notifications WHERE profile_id='kids' AND title_id='page-family' AND read_at IS NULL",
    )!.n as number
  const before = unreadVisible()
  let inserted = ''
  const pages = await traverse<InboxPage>(
    (path) => get('kids', path),
    'activity/notifications?limit=100',
    (index) => {
      // New rows between pages: one newer, one at the same timestamp.
      if (index === 1) {
        inserted = notify(store, 'kids', 'page-family', NEWER)
        notify(store, 'kids', 'page-family', SAME)
      }
    },
  )
  const seen = ids(pages)
  assertUnique(seen)
  for (const rowId of visible) assert.ok(seen.includes(rowId), 'every original visible row')
  assert.ok(!seen.includes(inserted), 'a newer insert never appears on an older page')
  for (const rowId of seen) {
    const row = store.one('SELECT profile_id,title_id FROM notifications WHERE id=?', rowId)!
    assert.equal(row.profile_id, 'kids')
    assert.equal(row.title_id, 'page-family')
  }
  // Paging never marks anything read; unread counts every visible row, not one page.
  assert.equal(unreadVisible(), before + 2)
  for (const page of pages) assert.equal(page.unread >= before, true)
  const head = await get<InboxPage>('kids', 'activity/notifications?limit=10')
  assert.equal(head.items[0].id, inserted)
  assert.equal(head.unread, unreadVisible())
  // Read state on an older page is reflected by the total and by a re-read of that page.
  const older = pages[2].items.filter((i) => !i.read).slice(0, 4)
  assert.equal(older.length, 4)
  assert.equal(
    (await call('kids', 'notifications/read', 'POST', { ids: older.map((i) => i.id) })).status,
    200,
  )
  const reread = await get<InboxPage>(
    'kids',
    `activity/notifications?limit=100&cursor=${pages[1].nextCursor}`,
  )
  for (const item of older) assert.equal(reread.items.find((i) => i.id === item.id)?.read, true)
  assert.equal(reread.unread, unreadVisible())
  // Legacy contract stays: {unread, items} capped at 100 and no paging fields.
  const legacy = await get<Inbox>('kids', 'notifications')
  assert.deepEqual(Object.keys(legacy).sort(), ['items', 'unread'])
  assert.equal(legacy.items.length, 100)
  assert.equal(legacy.unread, reread.unread)
  // Mark-all applies only to visible messages, only when explicitly requested.
  await call('kids', 'notifications/read', 'POST', { all: true })
  assert.equal(unreadVisible(), 0)
  assert.ok(
    store.one(
      "SELECT COUNT(*) n FROM notifications WHERE profile_id='kids' AND title_id<>'page-family' AND read_at IS NULL",
    )!.n > 0,
  )
})

test('inbox cursors reject tampering, cross-profile reuse and stale age limits; older pages never materialize events', async (t) => {
  const { store, get, call } = await fixture(t)
  store.transaction(() => {
    for (let i = 0; i < 30; i++) {
      notify(store, 'kids', 'page-family', SAME)
      notify(store, 'kids', 'page-adult', SAME)
      notify(store, 'sofia', 'page-family', SAME)
    }
  })
  const first = await get<InboxPage>('kids', 'activity/notifications?limit=10')
  assert.equal(first.more, true)
  const cursor = first.nextCursor!
  // Another profile cannot reuse the cursor.
  assert.equal((await call('sofia', `activity/notifications?cursor=${cursor}`)).status, 409)
  // A different list cannot reuse it either.
  assert.equal((await call('kids', `activity/history?cursor=${cursor}`)).status, 409)
  const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString())
  const forge = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  for (const bad of [
    'not-a-cursor!',
    'x'.repeat(600),
    forge({ ...decoded, extra: 1 }),
    forge({ ...decoded, v: 2 }),
    forge({ ...decoded, at: "x' OR 1=1" }),
    forge({ ...decoded, id: '../../etc' }),
    forge([decoded]),
    '',
  ])
    assert.equal(
      (await call('kids', `activity/notifications?cursor=${encodeURIComponent(bad)}`)).status,
      400,
      bad,
    )
  // A forged position with the right scope only moves the position; filters still apply.
  const moved = await get<InboxPage>(
    'kids',
    `activity/notifications?limit=100&cursor=${forge({ ...decoded, at: '9999-12-31 23:59:59', id: 'f'.repeat(32) })}`,
  )
  for (const item of moved.items) assert.equal(item.titleId, 'page-family')
  // Requests for a page on a seeded approved event: only the head page materializes.
  store.run(
    "INSERT INTO request_events (id,title_id,profile_id,kind,occurred_at) VALUES ('page-event','page-family','kids','approved',?)",
    NEWER,
  )
  const count = () =>
    store.one("SELECT COUNT(*) n FROM notifications WHERE profile_id='kids'")!.n as number
  const total = count()
  await get<InboxPage>('kids', `activity/notifications?limit=10&cursor=${cursor}`)
  assert.equal(count(), total, 'older pages never invent or materialize events')
  const head = await get<InboxPage>('kids', 'activity/notifications?limit=10')
  assert.equal(count(), total + 1)
  assert.equal(head.items[0].message, 'Your request was approved.')
  await get<InboxPage>('kids', 'activity/notifications?limit=10')
  assert.equal(count(), total + 1, 'materialization stays idempotent')
  // Relaxing the age limit invalidates the old context, and a fresh head shows the newly allowed rows.
  store.run("UPDATE profiles SET age_limit=18 WHERE id='kids'")
  assert.equal((await call('kids', `activity/notifications?cursor=${cursor}`)).status, 409)
  const relaxed = await traverse<InboxPage>(
    (path) => get('kids', path),
    'activity/notifications?limit=25',
  )
  assert.equal(
    ids(relaxed).length,
    store.one(
      "SELECT COUNT(*) n FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.profile_id='kids' AND t.age_rating<=18",
    )!.n,
  )
  assertUnique(ids(relaxed))
  assert.ok(relaxed.some((p) => p.items.some((i) => i.titleId === 'page-adult')))
})

test('page limits are strictly bounded integers and unknown activity routes are rejected', async (t) => {
  const { get, call } = await fixture(t)
  for (const limit of ['0', '101', 'abc', '1.5', '-1', '01', '+5', '%205', '', '1e2', '1000'])
    for (const list of ['notifications', 'history', 'issues'])
      assert.equal(
        (await call('kids', `activity/${list}?limit=${limit}`)).status,
        400,
        `${list} ${limit}`,
      )
  for (const limit of ['1', '100'])
    assert.equal((await call('kids', `activity/history?limit=${limit}`)).status, 200)
  assert.equal((await call('kids', 'activity/issues?all=yes')).status, 400)
  assert.equal((await call('kids', 'activity/issues/extra/segment')).status, 404)
  assert.equal((await call('kids', 'activity/unknown')).status, 404)
  assert.equal((await call('kids', 'activity/notifications', 'POST')).status, 404)
  assert.equal((await get<HistoryPage>('kids', 'activity/history')).items.length, 0)
})

test('viewing-session pages are private to the profile, filter before LIMIT and stay truthful for updated rows', async (t) => {
  const { store, get, call } = await fixture(t)
  const own = new Set<string>()
  store.transaction(() => {
    for (let i = 0; i < 310; i++) {
      own.add(viewing(store, 'sofia', 'page-family', SAME))
      if (i % 6 === 0) viewing(store, 'sofia', 'page-adult', SAME)
      if (i % 4 === 0) viewing(store, 'pedro', 'page-family', SAME)
      if (i % 9 === 0) viewing(store, 'kids', 'page-adult', SAME)
      if (i % 9 === 0) viewing(store, 'kids', 'page-family', SAME)
    }
  })
  store.run("UPDATE profiles SET age_limit=12 WHERE id='sofia'")
  const sessions = () => store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n as number
  const total = sessions()
  let moved = ''
  const pages = await traverse<HistoryPage>(
    (path) => get('sofia', path),
    'activity/history?limit=100',
    (index) => {
      if (index === 1) {
        // An older, not-yet-loaded session is updated (moves to the head) between pages.
        const tail = store.one(
          "SELECT id FROM viewing_sessions WHERE profile_id='sofia' AND title_id='page-family' ORDER BY updated_at ASC,id ASC LIMIT 1",
        )!.id
        store.run('UPDATE viewing_sessions SET updated_at=?,position=90 WHERE id=?', NEWER, tail)
        moved = tail
      }
    },
  )
  const seen = ids(pages)
  assertUnique(seen)
  assert.ok(!seen.includes(moved), 'the moved row is not repeated on an older page')
  assert.equal(
    seen.length,
    (store.one(
      "SELECT COUNT(*) n FROM viewing_sessions v JOIN titles t ON t.id=v.title_id WHERE v.profile_id='sofia' AND t.age_rating<=12",
    )!.n as number) - 1,
  )
  for (const rowId of seen) assert.ok(own.has(rowId))
  const head = await get<HistoryPage>('sofia', 'activity/history?limit=5')
  assert.equal(head.items[0].id, moved)
  assert.equal(head.items[0].position, 90)
  assert.equal(sessions(), total, 'paging never creates viewing sessions')
  // Administrators still only see their own sessions; nothing selects another profile.
  const admin = await traverse<HistoryPage>(
    (path) => get('pedro', path),
    'activity/history?limit=100',
  )
  for (const rowId of ids(admin))
    assert.equal(
      store.one('SELECT profile_id FROM viewing_sessions WHERE id=?', rowId)!.profile_id,
      'pedro',
    )
  assert.equal(
    ids(admin).length,
    store.one("SELECT COUNT(*) n FROM viewing_sessions WHERE profile_id='pedro'")!.n,
  )
  // A query-string profile never selects another profile's history.
  const probe = await get<HistoryPage>('pedro', 'activity/history?profile=sofia&limit=100')
  for (const item of probe.items)
    assert.equal(
      store.one('SELECT profile_id FROM viewing_sessions WHERE id=?', item.id)!.profile_id,
      'pedro',
    )
  // Cursor issued before an age change is stale; legacy history keeps its contract.
  store.run("UPDATE profiles SET age_limit=NULL WHERE id='sofia'")
  assert.equal((await call('sofia', `activity/history?cursor=${pages[0].nextCursor}`)).status, 409)
  const legacy = await get<ViewingSession[]>('sofia', 'history')
  assert.ok(Array.isArray(legacy))
  assert.equal(legacy.length, 100)
})

test('report pages keep reporter/admin access, apply filters before LIMIT and expose exact authorized reads', async (t) => {
  const { store, get, call, profileOf } = await fixture(t)
  const kidsReports = new Set<string>()
  let oldest = '',
    hidden = '',
    sofiaReport = ''
  store.transaction(() => {
    oldest = issue(store, 'kids', 'page-family', '2025-01-01 00:00:00')
    kidsReports.add(oldest)
    hidden = issue(store, 'kids', 'page-adult', SAME)
    for (let i = 0; i < 305; i++) {
      kidsReports.add(issue(store, 'kids', 'page-family', SAME))
      if (i % 10 === 0) issue(store, 'kids', 'page-unknown', SAME)
      if (i % 15 === 0) sofiaReport = issue(store, 'sofia', 'page-family', SAME)
    }
    store.run(
      "INSERT INTO issue_comments (id,issue_id,profile_id,message,state,created_at) VALUES (?,?,'pedro','Looking into it','in-progress',?)",
      id(),
      oldest,
      SAME,
    )
  })
  let commented = ''
  const pages = await traverse<IssuePage>(
    (path) => get('kids', path),
    'activity/issues?all=false&limit=100',
    async (index) => {
      if (index === 1) {
        commented = store.one(
          "SELECT id FROM issues WHERE profile_id='kids' AND title_id='page-family' AND updated_at=? ORDER BY id ASC LIMIT 1",
          SAME,
        )!.id
        commentIssue(store, profileOf('kids'), commented, 'Still broken.')
      }
    },
  )
  const seen = ids(pages)
  assertUnique(seen)
  assert.equal(seen.length, 305, 'the commented report moved to the head instead of repeating')
  for (const rowId of seen) assert.ok(kidsReports.has(rowId))
  assert.ok(!seen.includes(hidden))
  const last = pages[pages.length - 1].items.at(-1)!
  assert.equal(last.id, oldest)
  assert.equal(last.comments.length, 1)
  const head = await get<IssuePage>('kids', 'activity/issues?limit=3')
  assert.equal(head.all, false)
  assert.equal(head.items[0].id, commented)
  assert.equal(head.items[0].comments.at(-1)?.message, 'Still broken.')
  // Exact authorized reads: own older report yes; hidden or other profiles no.
  assert.equal((await get<MediaIssue>('kids', `activity/issues/${oldest}`)).id, oldest)
  assert.equal((await call('kids', `activity/issues/${hidden}`)).status, 404)
  assert.equal((await call('kids', `activity/issues/${sofiaReport}`)).status, 404)
  assert.equal((await call('sofia', `activity/issues/${oldest}`)).status, 404)
  assert.equal((await call('kids', 'activity/issues/%27%20OR%201')).status, 404)
  assert.equal((await get<MediaIssue>('pedro', `activity/issues/${oldest}`)).own, false)
  // All-mode stays administrator-only and is re-checked on each page.
  assert.equal((await call('sofia', 'activity/issues?all=true')).status, 403)
  const own = await get<IssuePage>('pedro', 'activity/issues?all=false')
  assert.equal(own.items.length, 0)
  const admin = await traverse<IssuePage>(
    (path) => get('pedro', path),
    'activity/issues?all=true&limit=100',
  )
  const adminSeen = ids(admin)
  assertUnique(adminSeen)
  assert.equal(adminSeen.length, 306 + 1 + 31 + 21)
  // Filter and admin changes invalidate cursors.
  assert.equal(
    (await call('pedro', `activity/issues?all=false&cursor=${admin[0].nextCursor}`)).status,
    409,
  )
  store.run("UPDATE accounts SET is_admin=0 WHERE id='demo-household'")
  assert.equal(
    (await call('pedro', `activity/issues?all=true&cursor=${admin[0].nextCursor}`)).status,
    403,
  )
  assert.equal((await call('pedro', `activity/issues/${oldest}`)).status, 404)
  store.run("UPDATE accounts SET is_admin=1 WHERE id='demo-household'")
  // A lower age limit for the administrator applies before LIMIT too.
  store.run("UPDATE profiles SET age_limit=8 WHERE id='pedro'")
  assert.equal(
    (await call('pedro', `activity/issues?all=true&cursor=${admin[0].nextCursor}`)).status,
    409,
  )
  const limited = await traverse<IssuePage>(
    (path) => get('pedro', path),
    'activity/issues?all=true&limit=100',
  )
  for (const report of limited.flatMap((p) => p.items)) assert.equal(report.titleId, 'page-family')
  assert.equal(ids(limited).length, 306 + 21)
  // Legacy issue list keeps returning a plain array.
  assert.ok(Array.isArray(await get<MediaIssue[]>('kids', 'issues')))
})
