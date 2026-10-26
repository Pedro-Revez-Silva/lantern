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
test('media issue threads are private to their reporter and administrators, including within a household', async (t) => {
  const { store, pedro, sofia, kids } = await fixture(t)
  const report = reportIssue(
    store,
    kids,
    'wing-it',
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
  requestTitle(store, sofia, 'tears-of-steel')
  const request = requestDetails(store, sofia, 'tears-of-steel')
  reviewRequest(store, pedro, request.id, 'declined', 'Need a suitable release.')
  assert.equal(inbox(store, sofia).items.filter((n) => n.titleId === 'tears-of-steel').length, 1)
  assert.equal(inbox(store, pedro).items.filter((n) => n.titleId === 'tears-of-steel').length, 0)
  reviewRequest(store, pedro, request.id, 'declined', 'Need a suitable release.')
  assert.equal(inbox(store, sofia).unread, 1)
  readNotifications(store, sofia, null)
  assert.equal(inbox(store, sofia).unread, 0)
  reviewRequest(store, pedro, request.id, 'approved', 'Suitable policy is now available.')
  assert.equal(inbox(store, sofia).items.length, 2)
  assert.equal(inbox(store, sofia).unread, 1)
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
  const report = reportIssue(store, kids, 'wing-it', 'subtitles', 'The subtitles are late.')
  commentIssue(store, pedro, report.id, 'Working on this.', 'in-progress')
  assert.equal(inbox(store, kids).unread, 1)
  store.run('UPDATE titles SET age_rating=NULL WHERE id=?', 'wing-it')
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
