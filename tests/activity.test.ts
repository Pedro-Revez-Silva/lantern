import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Store, seedDemo, id, digest } from '../src/server/store.ts'
import {
  active,
  profiles,
  attachAccount,
  selectProfile,
  requestTitle,
  requestDetails,
  reviewRequest,
  withdrawRequest,
} from '../src/server/domain.ts'
import {
  inbox,
  readNotifications,
  mediaIssues,
  reportIssue,
  commentIssue,
} from '../src/server/activity.ts'
import { handleRequest } from '../src/server/http.ts'

async function fixture(t: TestContext) {
  const store = new Store(':memory:', { demo: true, allowDemoAdministration: true })
  await seedDemo(store)
  t.after(() => store.close())
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  const pedro = active(store, device),
    list = profiles(store, device),
    sofia = list.find((p) => p.id === 'sofia')!,
    kids = list.find((p) => p.id === 'kids')!
  const req = (path: string, method = 'GET', body?: unknown, profile = 'pedro') =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'X-Lantern-Profile': profile,
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  return { store, device, pedro, sofia, kids, req }
}

test('marking explicit notification IDs respects current age visibility and profile ownership', async (t) => {
  const f = await fixture(t)
  f.store.run(
    "INSERT INTO titles(id,name,age_rating) VALUES ('read-family','Family',6),('read-adult','Adult',18),('read-unknown','Unknown',NULL)",
  )
  for (const [notification, title, profile] of [
    ['read-visible', 'read-family', 'pedro'],
    ['read-hidden', 'read-adult', 'pedro'],
    ['read-unclassified', 'read-unknown', 'pedro'],
    ['read-other', 'read-family', 'sofia'],
  ])
    f.store.run(
      'INSERT INTO notifications(id,profile_id,title_id,event_key,kind,message) VALUES (?,?,?,?,?,?)',
      notification,
      profile,
      title,
      notification,
      'request',
      'Synthetic update',
    )
  f.store.run("UPDATE profiles SET age_limit=12 WHERE id='pedro'")
  const response = await handleRequest(
    f.store,
    f.req('notifications/read', 'POST', {
      ids: [
        'read-visible',
        'read-hidden',
        'read-unclassified',
        'read-other',
        'read-visible',
        'not-found',
      ],
    }),
  )
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true })
  assert.ok(f.store.one("SELECT read_at FROM notifications WHERE id='read-visible'")!.read_at)
  for (const id of ['read-hidden', 'read-unclassified', 'read-other'])
    assert.equal(f.store.one('SELECT read_at FROM notifications WHERE id=?', id)!.read_at, null, id)
  assert.deepEqual(
    inbox(f.store, active(f.store, f.device))
      .items.filter((n) => n.id.startsWith('read-'))
      .map((n) => n.id),
    ['read-visible'],
  )
})

test('an individual read cannot mark a notification hidden while its HTTP body is arriving', async (t) => {
  const f = await fixture(t)
  f.store.run("INSERT INTO titles(id,name,age_rating) VALUES ('read-late-title','Adult',18)")
  f.store.run(
    "INSERT INTO notifications(id,profile_id,title_id,event_key,kind,message) VALUES ('read-late','pedro','read-late-title','read-late','request','Synthetic update')",
  )
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const template = f.req('notifications/read', 'POST', {})
  const request = new Request(template.url, {
    method: 'POST',
    headers: template.headers,
    body: new ReadableStream<Uint8Array>({
      start: (value) => {
        controller = value
      },
    }),
    duplex: 'half',
  } as RequestInit & { duplex: 'half' })
  const pending = handleRequest(f.store, request)
  assert.equal(request.body?.locked, true)
  f.store.run("UPDATE profiles SET age_limit=12 WHERE id='pedro'")
  controller.enqueue(new TextEncoder().encode('{"ids":["read-late"]}'))
  controller.close()
  assert.equal((await pending).status, 200)
  assert.equal(f.store.one("SELECT read_at FROM notifications WHERE id='read-late'")!.read_at, null)
})
test('media issue threads are private to their reporter and administrators, including within a household', async (t) => {
  const { store, pedro, sofia, kids } = await fixture(t)
  const report = reportIssue(
    store,
    kids,
    'caminandes',
    'subtitles',
    'Portugal Portuguese captions are out of sync.',
  )
  assert.equal(mediaIssues(store, kids).length, 1)
  assert.equal(mediaIssues(store, sofia).length, 0)
  assert.throws(() => commentIssue(store, sofia, report.id, 'Can I see this?'), /not available/)
  assert.throws(() => mediaIssues(store, sofia, true), /household owner/)
  assert.equal(
    mediaIssues(store, pedro, true).find((i) => i.id === report.id)?.reportedBy,
    'Kids · Demo household',
  )
  assert.equal(inbox(store, pedro).items.filter((i) => i.issueId === report.id).length, 1)
  assert.equal(inbox(store, sofia).items.filter((i) => i.issueId === report.id).length, 0)
})
test('issue status and replies retain an audit trail, notify the reporter and allow explicit reopening', async (t) => {
  const { store, pedro, sofia } = await fixture(t)
  const report = reportIssue(store, sofia, 'sintel', 'audio', 'The audio stops after seeking.')
  assert.throws(
    () => commentIssue(store, sofia, report.id, 'Fixed', 'resolved'),
    /Only administrators/,
  )
  const resolved = commentIssue(
    store,
    pedro,
    report.id,
    'Replaced the damaged version. Please retry.',
    'resolved',
  )
  assert.equal(resolved.state, 'resolved')
  assert.equal(resolved.comments.length, 1)
  let messages = inbox(store, sofia)
  assert.equal(messages.unread, 1)
  assert.equal(messages.items[0].issueId, report.id)
  assert.equal(inbox(store, sofia).unread, 1)
  readNotifications(store, pedro, [messages.items[0].id])
  assert.equal(inbox(store, sofia).unread, 1)
  readNotifications(store, sofia, [messages.items[0].id])
  assert.equal(inbox(store, sofia).unread, 0)
  const reopened = commentIssue(store, sofia, report.id, 'The same problem remains.', 'open')
  assert.equal(reopened.state, 'open')
  assert.equal(reopened.comments.length, 2)
  assert.throws(() => commentIssue(store, sofia, report.id, ''), /Add a comment/)
  assert.equal(inbox(store, pedro).items.filter((i) => i.issueId === report.id).length, 2)
})
test('request decision notifications are personal and idempotent, with independent read state', async (t) => {
  const { store, pedro, sofia } = await fixture(t)
  requestTitle(store, sofia, 'cosmos-laundromat')
  const request = requestDetails(store, sofia, 'cosmos-laundromat')
  reviewRequest(store, pedro, request.id, 'declined', 'Need a suitable release.')
  assert.equal(inbox(store, sofia).items.filter((n) => n.titleId === 'cosmos-laundromat').length, 1)
  assert.equal(inbox(store, pedro).items.filter((n) => n.titleId === 'cosmos-laundromat').length, 0)
  reviewRequest(store, pedro, request.id, 'declined', 'Need a suitable release.')
  assert.equal(inbox(store, sofia).unread, 1)
  readNotifications(store, sofia, null)
  assert.equal(inbox(store, sofia).unread, 0)
  reviewRequest(store, pedro, request.id, 'approved', 'Suitable policy is now available.')
  assert.equal(inbox(store, sofia).items.length, 2)
  assert.equal(inbox(store, sofia).unread, 1)
})
test('restricted event backlogs cannot starve visible inbox decisions and remain available after permission changes', async (t) => {
  const { store, device, kids } = await fixture(t)
  store.run(
    "INSERT INTO titles (id,name,age_rating) VALUES ('backlog-adult','Adult event',18),('backlog-unknown','Unknown event',NULL),('backlog-family','Family event',6)",
  )
  store.transaction(() => {
    for (let i = 0; i < 250; i++)
      store.run(
        "INSERT INTO request_events (id,title_id,profile_id,kind,occurred_at) VALUES (?,?,?,'approved','2020-01-01 00:00:00')",
        `hidden-event-${i}`,
        i % 2 ? 'backlog-adult' : 'backlog-unknown',
        kids.id,
      )
    store.run(
      "INSERT INTO request_events (id,title_id,profile_id,kind,occurred_at) VALUES ('visible-event','backlog-family',?,'approved','2021-01-01 00:00:00')",
      kids.id,
    )
  })
  const first = inbox(store, kids)
  assert.ok(first.items.some((n) => n.titleId === 'backlog-family'))
  assert.ok(first.items.every((n) => !['backlog-adult', 'backlog-unknown'].includes(n.titleId)))
  inbox(store, kids)
  assert.equal(store.one('SELECT COUNT(*) n FROM notifications WHERE profile_id=?', kids.id)!.n, 1)
  assert.equal(
    store.one("SELECT COUNT(*) n FROM request_events WHERE id LIKE 'hidden-event-%'")!.n,
    250,
  )
  store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', kids.id)
  const unrestricted = profiles(store, device).find((p) => p.id === kids.id)!
  inbox(store, unrestricted)
  inbox(store, unrestricted)
  assert.equal(
    store.one('SELECT COUNT(*) n FROM notifications WHERE profile_id=?', kids.id)!.n,
    251,
  )
  assert.equal(
    store.one("SELECT COUNT(*) n FROM notifications WHERE event_key='visible-event'")!.n,
    1,
  )
})
test('availability notifications require real file presence and are deduplicated by request scope and payload', async (t) => {
  const { store, pedro, sofia } = await fixture(t)
  assert.equal(inbox(store, pedro).items.filter((n) => n.kind === 'available').length, 0)
  store.run(
    "INSERT INTO acquisition_previews (title_id,status,progress) VALUES ('sintel','validating',99)",
  )
  assert.equal(inbox(store, pedro).items.filter((n) => n.kind === 'available').length, 0)
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'activity-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  store.options.mediaRoot = dir
  const path = join(dir, 'presence.mp4')
  await writeFile(path, 'file-presence-fixture')
  store.run(
    'INSERT INTO files (id,title_id,path,mime) VALUES (?,?,?,?)',
    'available-sintel',
    'sintel',
    path,
    'video/mp4',
  )
  const initial = inbox(store, pedro)
  assert.equal(initial.items.filter((n) => n.kind === 'available').length, 1)
  assert.match(initial.items[0].message, /not yet been verified/)
  assert.equal(inbox(store, pedro).items.filter((n) => n.kind === 'available').length, 1)
  assert.equal(inbox(store, sofia).items.filter((n) => n.kind === 'available').length, 0)
  withdrawRequest(store, pedro, 'sintel')
  requestTitle(store, pedro, 'sintel')
  assert.equal(inbox(store, pedro).items.filter((n) => n.kind === 'available').length, 2)
})
test('activity endpoints enforce sessions, input validation, stale profiles and current age ceilings', async (t) => {
  const { store, device, pedro, kids, req } = await fixture(t)
  assert.equal(
    (await handleRequest(store, new Request('http://lantern.local/api/notifications'))).status,
    401,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        req('issues', 'POST', {
          titleId: 'sintel',
          category: 'invalid',
          description: 'Invalid category',
        }),
      )
    ).status,
    400,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        req(
          'issues',
          'POST',
          { titleId: 'sintel', category: 'audio', description: 'An audio issue' },
          'sofia',
        ),
      )
    ).status,
    409,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        req('issues', 'POST', {
          titleId: 'sintel',
          category: 'audio',
          description: 'An audio issue',
          episodeId: 'film-club-1',
        }),
      )
    ).status,
    400,
  )
  const report = reportIssue(store, kids, 'caminandes', 'subtitles', 'The subtitles are late.')
  commentIssue(store, pedro, report.id, 'Working on this.', 'in-progress')
  assert.equal(inbox(store, kids).unread, 1)
  store.run('UPDATE titles SET age_rating=NULL WHERE id=?', 'caminandes')
  assert.equal(inbox(store, kids).unread, 0)
  assert.equal(mediaIssues(store, kids).length, 0)
  await selectProfile(store, device, 'kids')
  assert.equal(
    (await handleRequest(store, req('issues?all=true', 'GET', undefined, 'kids'))).status,
    403,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        req(`issues/${report.id}`, 'POST', { message: 'Can I bypass the ceiling?' }, 'kids'),
      )
    ).status,
    404,
  )
})

test('viewing sessions coalesce heartbeats, distinguish replays and stay private to a profile', async (t) => {
  const { store, pedro, sofia } = await fixture(t)
  const { saveProgress } = await import('../src/server/domain.ts')
  const { viewingHistory } = await import('../src/server/history.ts')
  const key = 'native-playback-session-1'
  saveProgress(store, pedro, 'sintel', 'sintel', 0, 90, false, key)
  assert.equal(viewingHistory(store, pedro).length, 0)
  saveProgress(store, pedro, 'sintel', 'sintel', 10, 90, false, key)
  saveProgress(store, pedro, 'sintel', 'sintel', 25, 90, false, key)
  saveProgress(store, pedro, 'sintel', 'sintel', 90, 90, true, key)
  saveProgress(store, pedro, 'sintel', 'sintel', 90, 90, false, key)
  let history = viewingHistory(store, pedro)
  assert.equal(history.length, 1)
  assert.equal(history[0].completed, true)
  assert.equal(history[0].source, 'playback')
  assert.equal(viewingHistory(store, sofia).length, 0)
  saveProgress(store, pedro, 'sintel', 'sintel', 10, 90, false, 'native-playback-session-2')
  history = viewingHistory(store, pedro)
  assert.equal(history.length, 2)
  assert.equal(history[0].completed, false)
  assert.throws(
    () => saveProgress(store, pedro, 'film-club', 'film-club-1', 20, 60, false, key),
    /another media item/,
  )
  assert.equal(
    store.one(
      'SELECT item_id FROM progress WHERE profile_id=? AND item_id=?',
      pedro.id,
      'film-club-1',
    ),
    undefined,
  )
})
test('manual played-state history is explicit, idempotent and preserves native playback reports', async (t) => {
  const { store, pedro, kids } = await fixture(t)
  const { setWatched, saveProgress } = await import('../src/server/domain.ts')
  const { viewingHistory } = await import('../src/server/history.ts')
  saveProgress(store, pedro, 'sintel', 'sintel', 10, 60, false, 'native-playback-session-3')
  setWatched(store, pedro, 'sintel', true)
  setWatched(store, pedro, 'sintel', true)
  setWatched(store, pedro, 'sintel', false)
  const history = viewingHistory(store, pedro)
  assert.equal(history.length, 3)
  assert.deepEqual(
    history.filter((e) => e.source === 'manual').map((e) => e.completed),
    [false, true],
  )
  assert.equal(history.find((e) => e.source === 'playback')!.position, 10)
  assert.equal(viewingHistory(store, kids).length, 0)
  store.run('UPDATE files SET present=0 WHERE title_id=?', 'sintel')
  assert.equal(viewingHistory(store, pedro).length, 3)
})
test('history begins with recorded native events and session input is validated at the API', async (t) => {
  const { store, pedro, req } = await fixture(t)
  const { viewingHistory } = await import('../src/server/history.ts')
  store.run(
    'INSERT OR REPLACE INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,?,?,?,?,?)',
    pedro.id,
    'sintel',
    'sintel',
    30,
    60,
    0,
  )
  assert.equal(viewingHistory(store, pedro).length, 0)
  const invalid = await handleRequest(
    store,
    req('progress/sintel', 'POST', {
      itemId: 'sintel',
      position: 30,
      duration: 60,
      completed: false,
      sessionKey: 'bad',
    }),
  )
  assert.equal(invalid.status, 400)
  const valid = await handleRequest(
    store,
    req('progress/sintel', 'POST', {
      itemId: 'sintel',
      position: 40,
      duration: 60,
      completed: false,
      sessionKey: 'native-playback-session-4',
    }),
  )
  assert.equal(valid.status, 200)
  const result = await handleRequest(store, req('history'))
  assert.equal(result.status, 200)
  assert.equal((await result.json())[0].position, 40)
})
