// Cross-channel programme search, exact review and reviewed recording through the
// production handleRequest, real SQLite and the loopback synthetic M3U/XMLTV
// fixture. See docs/programme-search.md.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { refreshTv, classifyChannel } from '../src/server/tv.ts'
import { setGuideMapping, setRatingRule, tvManagement } from '../src/server/tv-guide.ts'
import { selectProfile } from '../src/server/domain.ts'
import { settleDvr } from '../src/server/dvr.ts'
import type { TvProgrammeReview, TvProgrammeSearch, TvReviewedRecording } from '../src/lib/types.ts'
import { searchFixture, searchGuide, hour, minute } from './helpers/programme-search.ts'
import { xmlTime } from './helpers/tv.ts'

const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>((done) => (release = done))
  return { promise, release }
}
const titles = (search: TvProgrammeSearch) =>
  search.results.map((r) => `${r.channel.name}:${r.programme.title}`)
const q = (text: string, cursor?: string) =>
  `tv/programmes?${new URLSearchParams({ q: text, ...(cursor ? { cursor } : {}) })}`
/** Personal, playback and request state that search/review must never create. */
const protectedState = (store: { one: (sql: string) => any }) =>
  Object.fromEntries(
    [
      'viewing_sessions',
      'progress',
      'tv_favorites',
      'interests',
      'watchlist',
      'favorites',
      'dvr_recordings',
      'dvr_progress',
      'notifications',
      'playback_metrics',
    ].map((table) => [table, store.one(`SELECT COUNT(*) n FROM ${table}`).n]),
  )

test('search finds exact future titles across channels beyond six hours, literally and deterministically', async (t) => {
  const f = await searchFixture(t)
  const before = protectedState(f.store)
  const quiz = await f.call(q('  QUIZ night '))
  assert.equal(quiz.status, 200)
  const body = quiz.body as TvProgrammeSearch
  assert.equal(body.state, 'ok')
  assert.equal(body.query, 'QUIZ night')
  // Same title on distinct channels at the same start: channel order, then the adult channel.
  assert.deepEqual(titles(body), ['Alpha:Quiz Night', 'Beta:Quiz Night', 'Gamma:Quiz Night'])
  const first = body.results[0]
  assert.equal(first.programme.start, new Date(f.base + 7 * hour).toISOString())
  assert.equal(first.programme.end, new Date(f.base + 8 * hour).toISOString())
  assert.equal(first.channel.number, 1)
  assert.equal(first.channel.ageRating, 6)
  assert.equal(body.nextCursor, null)
  assert.ok(Date.parse(body.horizonEnd) - Date.parse(body.serverTime) === 7 * 86400000)
  // Ongoing, ended, too long, unknown end and beyond seven days are not results.
  const broad = (await f.call(q('quiz'))).body as TvProgrammeSearch
  assert.deepEqual(titles(broad), [
    'Alpha:Late Adult Quiz',
    'Alpha:Quiz Night',
    'Beta:Quiz Night',
    'Gamma:Quiz Night',
  ])
  // No provider address, guide identifier or source key is sent.
  for (const leak of [f.origin, 'token=', 'guide-a', 'guide-b', 'source_key', 'guideId'])
    assert.equal(quiz.text.includes(leak), false, leak)

  // Literal %, _ and backslash; canonical Unicode and case.
  assert.deepEqual(titles((await f.call(q('100%'))).body), ['Alpha:100% Wild_Life \\ Docs'])
  assert.deepEqual(titles((await f.call(q('d_l'))).body), ['Alpha:100% Wild_Life \\ Docs'])
  assert.deepEqual(titles((await f.call(q('e \\ d'))).body), ['Alpha:100% Wild_Life \\ Docs'])
  for (const literal of ['d%l', '1_0', '%%', '__', 'Wild%', '\\\\'])
    assert.deepEqual((await f.call(q(literal))).body.results, [], literal)
  assert.deepEqual(titles((await f.call(q('CAFÉ ÜNÏ'))).body), ['Alpha:Café Ünïcode'])
  // A true empty result is distinct from an unavailable guide.
  const none = (await f.call(q('nothing like this'))).body as TvProgrammeSearch
  assert.equal(none.state, 'ok')
  assert.deepEqual(none.results, [])
  assert.deepEqual(protectedState(f.store), before)
})

test('search pages are bounded, deterministic and stable through ties', async (t) => {
  const f = await searchFixture(t)
  const pages: TvProgrammeSearch[] = []
  let cursor: string | undefined
  do {
    const page = (await f.call(q('paging show', cursor))).body as TvProgrammeSearch
    pages.push(page)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  assert.deepEqual(
    pages.map((p) => p.results.length),
    [40, 40, 40],
  )
  const rows = pages.flatMap((p) => p.results)
  // Ties on start order by channel number; every airing appears exactly once.
  const expected: string[] = []
  for (let i = 0; i < 60; i++)
    expected.push(`Alpha:Paging show ${i}${i % 3 === 0 ? ' secret' : ''}`, `Beta:Paging show ${i}`)
  assert.deepEqual(
    rows.map((r) => `${r.channel.name}:${r.programme.title}`),
    expected,
  )
  // Re-reading a page with the same cursor is deterministic.
  const again = (await f.call(q('paging show', pages[0].nextCursor!))).body as TvProgrammeSearch
  assert.deepEqual(titles(again), titles(pages[1]))
  assert.equal(pages[1].horizonEnd, pages[0].horizonEnd, 'the horizon is frozen by the cursor')
})

test('query, parameter and cursor tampering are rejected', async (t) => {
  const f = await searchFixture(t)
  for (const path of [
    'tv/programmes',
    q('a'),
    q(' a '),
    q('x'.repeat(101)),
    q('ok\u0001'),
    `${q('quiz')}&limit=5`,
    `${q('quiz')}&q=night`,
    `${q('quiz')}&cursor=x&cursor=y`,
    q('quiz', '!!!'),
    q('quiz', 'e30'),
    q('quiz', 'x'.repeat(1100)),
  ])
    assert.equal((await f.call(path)).status, 400, path)
  assert.equal((await f.call(q('x'.repeat(100)))).status, 200, '100 characters are accepted')
  assert.equal((await f.call(q('éé'))).status, 200, 'two Unicode characters are accepted')
  const page = (await f.call(q('paging show'))).body as TvProgrammeSearch
  const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString())
  const forge = (change: Record<string, unknown>) =>
    Buffer.from(JSON.stringify({ ...decoded, ...change })).toString('base64url')
  // A cursor from another query, another binding or a moved horizon is stale.
  assert.equal((await f.call(q('paging', page.nextCursor!))).status, 409)
  assert.equal((await f.call(q('paging show', forge({ b: 'f'.repeat(32) })))).status, 409)
  assert.equal((await f.call(q('paging show', forge({ u: decoded.u + 8 * 86400000 })))).status, 409)
  assert.equal((await f.call(q('paging show', forge({ extra: 1 })))).status, 400)
  assert.equal((await f.call(q('paging show', forge({ p: 'tv-x' })))).status, 400)
  // The detail route accepts no parameters except the global profile guard.
  const id = f.programme(f.ids.Alpha, 'Quiz Night')
  assert.equal((await f.call(`tv/programmes/${f.ids.Alpha}/${id}?x=1`)).status, 400)
  assert.equal(
    (await f.call(`tv/programmes/${f.ids.Alpha}/${id}?profile=${f.owner.id}`)).status,
    200,
  )
  assert.equal(
    (await f.call(`tv/programmes/${f.ids.Alpha}/${id}?profile=${f.child.id}`)).status,
    409,
  )
  assert.equal((await f.call(q('quiz'), 'POST', {})).status, 404)
})

test('unconfigured, no current guide, invalid settings and true empty states are distinct', async (t) => {
  const f = await searchFixture(t)
  const playlist = f.store.options.iptvPlaylist,
    guide = f.store.options.iptvGuide
  f.store.options.iptvGuide = undefined
  await refreshTv(f.store, true)
  assert.equal(((await f.call(q('quiz'))).body as TvProgrammeSearch).state, 'no-guide')
  // A different guide source that cannot be read is never trusted, and never falls back.
  f.store.options.iptvGuide = `${f.origin}/guide-other.xml`
  f.state.badGuide = true
  await refreshTv(f.store, true)
  const other = (await f.call(q('quiz'))).body as TvProgrammeSearch
  assert.equal(other.state, 'no-guide')
  assert.match(other.warning ?? '', /programme guide could not be refreshed/)
  assert.deepEqual(other.results, [])
  f.state.badGuide = false
  f.store.options.iptvGuide = guide
  await refreshTv(f.store, true)
  // The same guide source keeps its last good snapshot through a failed refresh.
  f.state.badGuide = true
  await refreshTv(f.store, true)
  const retained = (await f.call(q('quiz night'))).body as TvProgrammeSearch
  assert.equal(retained.state, 'ok')
  assert.equal(retained.results.length, 3)
  assert.match(retained.warning ?? '', /Previous guide data is retained/)
  f.state.badGuide = false
  // Invalid live settings refuse search rather than ignoring them.
  f.store.options.iptvTunerGroups = '{not json'
  const invalid = (await f.call(q('quiz'))).body as TvProgrammeSearch
  assert.equal(invalid.state, 'unavailable')
  assert.deepEqual(invalid.results, [])
  const id = f.programme(f.ids.Alpha, 'Quiz Night')
  assert.equal((await f.call(`tv/programmes/${f.ids.Alpha}/${id}`)).status, 404)
  f.store.options.iptvTunerGroups = undefined
  f.store.options.iptvPlaylist = undefined
  assert.equal(((await f.call(q('quiz'))).body as TvProgrammeSearch).state, 'not-configured')
  assert.equal((await f.call(`tv/programmes/${f.ids.Alpha}/${id}`)).status, 404)
  f.store.options.iptvPlaylist = playlist
  // A child profile with no classified guide channel has no guide, not an empty result.
  for (const c of [f.ids.Alpha, f.ids.Beta, f.ids.Delta]) classifyChannel(f.store, f.owner, c, null)
  await selectProfile(f.store, f.device, f.child.id)
  assert.equal(((await f.call(q('quiz'))).body as TvProgrammeSearch).state, 'no-guide')
})

test('restricted titles, counts and pages never leak, and access changes invalidate cursors', async (t) => {
  const f = await searchFixture(t)
  await selectProfile(f.store, f.device, f.child.id)
  const hidden = await f.call(q('secret'))
  const empty = await f.call(q('nothing like this'))
  assert.deepEqual(hidden.body.results, [])
  assert.equal(hidden.body.nextCursor, null)
  // A hidden match is indistinguishable from a true empty result.
  const shape = (b: TvProgrammeSearch) => ({ ...b, query: '', serverTime: '', horizonEnd: '' })
  assert.deepEqual(shape(hidden.body), shape(empty.body))
  assert.deepEqual((await f.call(q('late adult'))).body.results, [])
  assert.deepEqual(titles((await f.call(q('quiz'))).body), ['Alpha:Quiz Night', 'Beta:Quiz Night'])
  // Restricted rows are excluded before paging: no allowed row is lost behind them.
  const pages: TvProgrammeSearch[] = []
  let cursor: string | undefined
  do {
    const page = await f.call(q('paging show', cursor))
    assert.equal(page.text.includes('secret'), false)
    assert.equal(page.text.includes('Restricted'), false)
    pages.push(page.body)
    cursor = page.body.nextCursor ?? undefined
  } while (cursor)
  assert.deepEqual(
    pages.map((p) => p.results.length),
    [40, 40, 20],
  )
  const expected: string[] = []
  for (let i = 0; i < 60; i++)
    expected.push(...(i % 3 ? [`Alpha:Paging show ${i}`] : []), `Beta:Paging show ${i}`)
  assert.deepEqual(pages.flatMap(titles), expected)
  // Hidden programme IDs are uniformly unavailable.
  const secret = f.programme(f.ids.Alpha, 'Paging show 0 secret')
  const adult = f.programme(f.ids.Gamma, 'Quiz Night')
  const unknown = await f.call(`tv/programmes/${f.ids.Alpha}/${f.ids.Alpha}-${'0'.repeat(32)}`)
  assert.equal(unknown.status, 404)
  for (const path of [
    `tv/programmes/${f.ids.Alpha}/${secret}`,
    `tv/programmes/${f.ids.Gamma}/${adult}`,
    `tv/programmes/${f.ids.Beta}/${secret}`,
    `tv/programmes/${f.ids.Alpha}/${f.programme(f.ids.Alpha, 'Quiz Now')}`,
    `tv/programmes/${f.ids.Alpha}/${f.programme(f.ids.Alpha, 'Quiz Past')}`,
    `tv/programmes/${f.ids.Beta}/${f.programme(f.ids.Beta, 'Quiz Marathon')}`,
    `tv/programmes/${f.ids.Beta}/${f.programme(f.ids.Beta, 'Quiz Open')}`,
    `tv/programmes/${f.ids.Alpha}/${f.programme(f.ids.Alpha, 'Quiz Far')}`,
    `tv/programmes/${f.ids.Alpha}/not-an-id`,
    `tv/programmes/${f.ids.Alpha}/${secret}/extra`,
    `tv/programmes/${f.ids.Alpha}`,
  ]) {
    const response = await f.call(path)
    assert.equal(response.status, 404, path)
    assert.deepEqual(response.body, unknown.body, path)
  }
  // Classification and rating changes invalidate an outstanding cursor.
  const page = (await f.call(q('paging show'))).body as TvProgrammeSearch
  classifyChannel(f.store, f.owner, f.ids.Beta, 18)
  assert.equal((await f.call(q('paging show', page.nextCursor!))).status, 409)
  const fresh = (await f.call(q('paging show'))).body as TvProgrammeSearch
  assert.ok(fresh.results.every((r) => r.channel.name === 'Alpha'))
  classifyChannel(f.store, f.owner, f.ids.Beta, 6)
  const before = (await f.call(q('paging show'))).body as TvProgrammeSearch
  const sourceRevision = tvManagement(f.store, f.owner).sourceRevision
  setRatingRule(f.store, f.owner, {
    system: 'age',
    value: '6+',
    age: 16,
    reason: 'Stricter local review',
    sourceRevision,
  })
  assert.equal((await f.call(q('paging show', before.nextCursor!))).status, 409)
  assert.equal(((await f.call(q('quiz'))).body as TvProgrammeSearch).results.length, 0)
})

test('exact review returns complete airing facts, recording permission and no playback', async (t) => {
  const f = await searchFixture(t, { recordings: false })
  const before = protectedState(f.store)
  const id = f.programme(f.ids.Beta, 'Quiz Night')
  const review = await f.call(`tv/programmes/${f.ids.Beta}/${id}`)
  assert.equal(review.status, 200)
  const body = review.body as TvProgrammeReview
  assert.equal(body.channel.id, f.ids.Beta)
  assert.equal(body.channel.name, 'Beta')
  assert.equal(body.programme.id, id)
  assert.equal(body.programme.title, 'Quiz Night')
  assert.equal(body.programme.description, 'Programme description')
  assert.equal(body.programme.start, new Date(f.base + 7 * hour).toISOString())
  assert.equal(body.programme.end, new Date(f.base + 8 * hour).toISOString())
  assert.equal(body.programme.ageRating, 6)
  assert.match(body.review, /^[a-f0-9]{32}\.[a-f0-9]{64}$/)
  assert.deepEqual(body.recording, {
    allowed: false,
    reason: 'An administrator must configure recording storage first.',
  })
  for (const leak of [f.origin, 'token=', 'guide-b', 'source_key'])
    assert.equal(review.text.includes(leak), false, leak)
  // Each review issues fresh evidence.
  const second = (await f.call(`tv/programmes/${f.ids.Beta}/${id}`)).body as TvProgrammeReview
  assert.notEqual(second.review, body.review)
  f.store.options.recordingsRoot = `${f.root}/archive`
  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.owner.id)
  const denied = (await f.call(`tv/programmes/${f.ids.Beta}/${id}`)).body as TvProgrammeReview
  assert.deepEqual(denied.recording, {
    allowed: false,
    reason: 'Recording is disabled for this profile or household.',
  })
  // Browsing still works; recording is refused by the scheduler.
  const refused = await f.call(`recordings/${f.ids.Beta}/schedule`, 'POST', {
    programmeId: id,
    review: denied.review,
    paddingBeforeSeconds: 0,
    paddingAfterSeconds: 0,
    priority: 50,
  })
  assert.equal(refused.status, 403)
  f.store.run('UPDATE profiles SET can_record=1 WHERE id=?', f.owner.id)
  const allowed = (await f.call(`tv/programmes/${f.ids.Beta}/${id}`)).body as TvProgrammeReview
  assert.deepEqual(allowed.recording, { allowed: true, reason: null })
  assert.deepEqual(protectedState(f.store), before)
  // Only the playlist/guide were fetched: never a channel stream or provider media.
  assert.deepEqual([...new Set(f.state.requests)].sort(), ['/channels.m3u', '/guide.xml'])
})

test('reviewed recording schedules the exact airing once, and retries report the truthful outcome', async (t) => {
  const f = await searchFixture(t)
  t.after(() => settleDvr(f.store))
  const id = f.programme(f.ids.Alpha, 'Quiz Night')
  const review = (await f.call(`tv/programmes/${f.ids.Alpha}/${id}`)).body as TvProgrammeReview
  const confirm = {
    programmeId: id,
    review: review.review,
    paddingBeforeSeconds: 120,
    paddingAfterSeconds: 300,
    priority: 75,
  }
  const path = `recordings/${f.ids.Alpha}/schedule`
  // Incomplete or mixed reviewed requests are rejected before any work.
  for (const body of [
    { ...confirm, priority: undefined },
    { ...confirm, paddingAfterSeconds: undefined },
    { ...confirm, programmeId: undefined },
    { ...confirm, durationSeconds: 600 },
    { ...confirm, review: 'abc' },
    { ...confirm, startsAt: Date.now() },
  ])
    assert.equal((await f.call(path, 'POST', body)).status, 400)
  // A review of another airing or a forged seal is refused.
  const other = f.programme(f.ids.Alpha, '100% Wild_Life \\ Docs')
  assert.equal((await f.call(path, 'POST', { ...confirm, programmeId: other })).status, 409)
  assert.equal(
    (await f.call(`recordings/${f.ids.Beta}/schedule`, 'POST', confirm)).status,
    409,
    'another channel',
  )
  const forged = await f.call(path, 'POST', {
    ...confirm,
    review: review.review.replace(/.$/, (c) => (c === '0' ? '1' : '0')),
  })
  assert.equal(forged.status, 409)
  assert.match(forged.body.error, /Review the programme again/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 0)

  // Duplicate presses: both resolve to one recording.
  const [one, two] = await Promise.all([
    f.call(path, 'POST', confirm),
    f.call(path, 'POST', confirm),
  ])
  assert.deepEqual([one.status, two.status].sort(), [200, 201])
  const created = (one.status === 201 ? one : two).body as TvReviewedRecording
  const replayed = (one.status === 201 ? two : one).body as TvReviewedRecording
  assert.equal(created.reviewOutcome, 'created')
  assert.equal(replayed.reviewOutcome, 'existing')
  assert.equal(replayed.id, created.id)
  assert.equal(created.startsAt, f.base + 7 * hour - 120000)
  assert.equal(created.endsAt, f.base + 8 * hour + 300000)
  assert.equal(created.priority, 75)
  assert.equal(created.title, 'Quiz Night')
  assert.equal(created.state, 'scheduled')
  const stored = f.store.one('SELECT * FROM dvr_recordings')!
  assert.equal(stored.programme_id, id)
  assert.equal(stored.channel_id, f.ids.Alpha)
  // A lost reply retried later returns the same recording, never a second one.
  const lost = await f.call(path, 'POST', confirm)
  assert.equal(lost.status, 200)
  assert.equal(lost.body.id, created.id)
  // Other options for the same airing hit the ordinary duplicate check.
  const changedOptions = await f.call(path, 'POST', { ...confirm, priority: 25 })
  assert.equal(changedOptions.status, 409)
  assert.match(changedOptions.body.error, /already scheduled/)
  // Stopped elsewhere: a retry reports the cancelled recording and does not reinsert it.
  assert.equal(
    (await f.call(`recordings/${created.id}/control`, 'POST', { action: 'stop' })).status,
    200,
  )
  const afterStop = await f.call(path, 'POST', confirm)
  assert.equal(afterStop.status, 200)
  assert.equal(afterStop.body.reviewOutcome, 'existing')
  assert.equal(afterStop.body.state, 'cancelled')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 1)
  // A new explicit review may schedule it again.
  const again = (await f.call(`tv/programmes/${f.ids.Alpha}/${id}`)).body as TvProgrammeReview
  const rescheduled = await f.call(path, 'POST', { ...confirm, review: again.review })
  assert.equal(rescheduled.status, 201)
  assert.notEqual(rescheduled.body.id, created.id)
  // The recording details route shows the exact recording.
  const details = await f.call(`recordings/${rescheduled.body.id}`)
  assert.equal(details.status, 200)
  assert.equal(details.body.title, 'Quiz Night')
  // Ordinary manual and programme schedules keep working without a review.
  const legacy = await f.call(`recordings/${f.ids.Beta}/schedule`, 'POST', {
    programmeId: f.programme(f.ids.Beta, 'Quiz Night'),
  })
  assert.equal(legacy.status, 201)
  assert.equal('reviewOutcome' in legacy.body, false)
  const manual = await f.call(`recordings/${f.ids.Beta}/schedule`, 'POST', {
    durationSeconds: 600,
  })
  assert.equal(manual.status, 201)
})

test('a guide edit, remap, source or classification change after review requires review again', async (t) => {
  const f = await searchFixture(t)
  t.after(() => settleDvr(f.store))
  const id = f.programme(f.ids.Alpha, 'Quiz Night')
  const reviewNow = async () =>
    ((await f.call(`tv/programmes/${f.ids.Alpha}/${id}`)).body as TvProgrammeReview).review
  const schedule = (review: string) =>
    f.call(`recordings/${f.ids.Alpha}/schedule`, 'POST', {
      programmeId: id,
      review,
      paddingBeforeSeconds: 0,
      paddingAfterSeconds: 0,
      priority: 50,
    })
  // Guide edit (same ID: description and end change) arriving during the scheduler's refresh wait.
  const review = await reviewNow()
  const slot = (start: number, end: number, desc: string) =>
    `<programme channel="guide-a" start="${xmlTime(start)}" stop="${xmlTime(end)}"><title>Quiz Night</title><desc>${desc}</desc>`
  f.state.guide = searchGuide(f.base).replace(
    slot(f.base + 7 * hour, f.base + 8 * hour, 'Programme description'),
    slot(f.base + 7 * hour, f.base + 8 * hour + 30 * minute, 'Moved and extended'),
  )
  assert.match(f.state.guide, /Moved and extended/)
  const gate = deferred()
  f.state.beforeGuide = () => gate.promise
  const refresh = refreshTv(f.store, true)
  const pending = schedule(review)
  await new Promise((done) => setTimeout(done, 50))
  gate.release()
  f.state.beforeGuide = null
  await refresh
  const refused = await pending
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /Review the programme again/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 0)
  // The changed airing shows its new facts for review.
  const changed = (await f.call(`tv/programmes/${f.ids.Alpha}/${id}`)).body as TvProgrammeReview
  assert.equal(changed.programme.description, 'Moved and extended')
  assert.equal(changed.programme.end, new Date(f.base + 8 * hour + 30 * minute).toISOString())

  // Remap Alpha to Beta's guide channel (the same title and time exist there).
  const remapped = await reviewNow()
  setGuideMapping(f.store, f.owner, f.ids.Alpha, {
    mode: 'manual',
    guideId: 'guide-b',
    reason: 'Provider swapped the feed',
    sourceRevision: tvManagement(f.store, f.owner).sourceRevision,
  })
  const afterRemap = f.store.one('SELECT id FROM tv_programmes WHERE id=?', id)
  assert.equal(afterRemap, undefined, 'the remapped guide replaced the reviewed programme')
  assert.equal((await schedule(remapped)).status, 409)
  setGuideMapping(f.store, f.owner, f.ids.Alpha, {
    mode: 'auto',
    reason: 'Provider restored the feed',
    sourceRevision: tvManagement(f.store, f.owner).sourceRevision,
  })

  // Channel reclassification after review.
  const classified = await reviewNow()
  classifyChannel(f.store, f.owner, f.ids.Alpha, 8)
  assert.equal((await schedule(classified)).status, 409)

  // Source configuration change after review (allowed origins are part of the binding).
  const sourced = await reviewNow()
  f.store.options.iptvAllowedOrigins = ['https://other.invalid']
  await refreshTv(f.store, true)
  classifyChannel(f.store, f.owner, f.ids.Alpha, 8)
  assert.equal((await schedule(sourced)).status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 0)
  // An unchanged fresh review still schedules.
  assert.equal((await schedule(await reviewNow())).status, 201)
})

test('profile switches, disabled profiles and stricter limits during a refresh wait use fresh authority', async (t) => {
  const f = await searchFixture(t)
  t.after(() => settleDvr(f.store))
  const id = f.programme(f.ids.Alpha, 'Quiz Night')
  const held = async (
    request: () => Promise<{ status: number; body: any }>,
    during: () => unknown,
  ) => {
    const gate = deferred()
    f.state.beforeGuide = () => gate.promise
    const refresh = refreshTv(f.store, true)
    const pending = request()
    await new Promise((done) => setTimeout(done, 50))
    await during()
    gate.release()
    f.state.beforeGuide = null
    await refresh
    return pending
  }
  // Search: the active profile changes while the guide refresh is waiting.
  const switched = await held(
    () => f.call(q('quiz night')),
    () => selectProfile(f.store, f.device, f.child.id),
  )
  assert.equal(switched.status, 409)
  // Detail: the child's limit becomes stricter during the wait.
  const stricter = await held(
    () => f.call(`tv/programmes/${f.ids.Alpha}/${id}`),
    () => f.store.run('UPDATE profiles SET age_limit=4 WHERE id=?', f.child.id),
  )
  assert.equal(stricter.status, 404)
  f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.child.id)
  // Household limit is part of the effective limit.
  const household = await held(
    () => f.call(q('quiz night')),
    () => f.store.run('UPDATE accounts SET age_limit=4 WHERE id=?', f.child.accountId),
  )
  assert.equal(household.status, 200)
  assert.equal(household.body.state, 'no-guide')
  f.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', f.child.accountId)
  // Disabled during the wait.
  const disabled = await held(
    () => f.call(q('quiz night')),
    () => f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id),
  )
  assert.equal(disabled.status, 403)
  f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', f.child.id)
  await selectProfile(f.store, f.device, f.child.id)
  // Reviewed schedule: recording is revoked during the scheduler's refresh wait.
  const review = (await f.call(`tv/programmes/${f.ids.Alpha}/${id}`)).body as TvProgrammeReview
  assert.equal(review.recording.allowed, true)
  const revoked = await held(
    () =>
      f.call(`recordings/${f.ids.Alpha}/schedule`, 'POST', {
        programmeId: id,
        review: review.review,
        paddingBeforeSeconds: 0,
        paddingAfterSeconds: 0,
        priority: 50,
      }),
    () => f.store.run('UPDATE accounts SET can_record=0 WHERE id=?', f.child.accountId),
  )
  assert.equal(revoked.status, 403)
  f.store.run('UPDATE accounts SET can_record=1 WHERE id=?', f.child.accountId)
  // Another profile cannot use this profile's review.
  await selectProfile(f.store, f.device, f.owner.id)
  const borrowed = await f.call(`recordings/${f.ids.Alpha}/schedule`, 'POST', {
    programmeId: id,
    review: review.review,
    paddingBeforeSeconds: 0,
    paddingAfterSeconds: 0,
    priority: 50,
  })
  assert.equal(borrowed.status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 0)
})
