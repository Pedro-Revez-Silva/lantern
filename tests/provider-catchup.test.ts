/**
 * Provider catch-up through the production handler (docs/provider-catchup.md):
 * file-backed SQLite, a loopback synthetic provider and real H.264/AAC media.
 * Every URL a client would receive is fetched and its bytes decoded; live
 * pictures (0–49) and archive pictures (other frame numbers) are distinct.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectProfile } from '../src/server/domain.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { refreshTv } from '../src/server/tv.ts'
import { setGuideMapping, tvManagement } from '../src/server/tv-guide.ts'
import { catchupFixture, videoIds, audioFrames, range } from './helpers/provider-catchup.ts'

const SECRETS = /public-(?:archive|segment|live)-secret|127\.0\.0\.1|\/archive\/|catchup-source/

test('off by default, reviewed by an unrestricted administrator, replay-safe, and never leaking the archive address', async (t) => {
  const f = await catchupFixture(t)
  f.archive('Family past', [2, 3, 4, 5])
  const before = f.protectedRows()
  // Setting off: nothing is offered and the provider archive is never contacted.
  f.store.options.iptvCatchup = undefined
  let page = await f.json(`tv/catchup/${f.channel}`)
  assert.equal(page.status, 200)
  assert.deepEqual(page.body.status, {
    protocol: 1,
    available: false,
    reason: 'off',
    message: 'Catch-up is not turned on for this server.',
    windowHours: 0,
  })
  assert.deepEqual(page.body.programmes, [])
  const family = f.programme('Family past')
  let start = await f.json('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: family.id,
  })
  assert.equal(start.status, 409)
  f.store.options.iptvCatchup = 'maybe'
  page = await f.json(`tv/catchup/${f.channel}`)
  assert.equal(page.body.status.reason, 'invalid')
  f.store.options.iptvCatchup = 'reviewed'
  page = await f.json(`tv/catchup/${f.channel}`)
  assert.equal(page.body.status.reason, 'unreviewed')
  assert.equal(f.archiveRequests(), 0, 'a declaration alone never contacts the archive')

  // Only an unrestricted native administrator sees or changes settings.
  await selectProfile(f.store, f.device, f.child.id)
  const refused = await f.json('manage/tv-catchup', 'GET', undefined, f.child.id)
  assert.equal(refused.status, 403)
  const refusedWrite = await f.json(
    'manage/tv-catchup/reviews',
    'POST',
    { channelId: f.channel, revision: 'f'.repeat(32), windowHours: 1 },
    f.child.id,
  )
  assert.equal(refusedWrite.status, 403)
  await selectProfile(f.store, f.device, f.owner.id)
  const status = await f.json('manage/tv-catchup')
  assert.equal(status.status, 200)
  assert.doesNotMatch(JSON.stringify(status.body), SECRETS)
  const row = status.body.channels.find((c: any) => c.channelId === f.channel)
  assert.deepEqual(row.declaration, {
    state: 'candidate',
    mode: 'default',
    declaredDays: 2,
    substitutions: ['{duration}', '{utc}'],
    originAllowed: true,
  })
  assert.equal(row.decision, null)
  // Stale revision and an over-long window are refused without writing.
  const stale = await f.json('manage/tv-catchup/reviews', 'POST', {
    channelId: f.channel,
    revision: '0'.repeat(32),
    windowHours: 1,
  })
  assert.equal(stale.status, 409)
  const long = await f.json('manage/tv-catchup/reviews', 'POST', {
    channelId: f.channel,
    revision: row.revision,
    windowHours: 49,
  })
  assert.equal(long.status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM tv_catchup_reviews')!.n, 0)
  // Review → Cancel is final; confirming a cancelled review is refused.
  const first = await f.json('manage/tv-catchup/reviews', 'POST', {
    channelId: f.channel,
    revision: row.revision,
    windowHours: 1,
  })
  assert.equal(first.status, 201)
  assert.equal(first.body.state, 'pending')
  assert.ok(Math.abs(first.body.expiresAt - Date.now() - 600000) < 5000)
  assert.ok(first.body.facts.length >= 5)
  assert.doesNotMatch(JSON.stringify(first.body), SECRETS)
  assert.equal(
    (await f.json(`manage/tv-catchup/reviews/${first.body.id}/cancel`, 'POST', {})).body.state,
    'cancelled',
  )
  assert.equal(
    (await f.json(`manage/tv-catchup/reviews/${first.body.id}/confirm`, 'POST', {})).status,
    409,
  )
  // An expired review cannot be confirmed.
  const expired = await f.json('manage/tv-catchup/reviews', 'POST', {
    channelId: f.channel,
    revision: row.revision,
    windowHours: 1,
  })
  f.store.run(
    'UPDATE tv_catchup_reviews SET expires_at=? WHERE id=?',
    Date.now() - 1,
    expired.body.id,
  )
  assert.equal(
    (await f.json(`manage/tv-catchup/reviews/${expired.body.id}/confirm`, 'POST', {})).status,
    409,
  )
  // Confirm, then confirm again: one decision, the same receipt.
  const review = await f.json('manage/tv-catchup/reviews', 'POST', {
    channelId: f.channel,
    revision: row.revision,
    windowHours: 1,
  })
  const confirmed = await f.json(`manage/tv-catchup/reviews/${review.body.id}/confirm`, 'POST', {})
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.body.state, 'confirmed')
  const replay = await f.json(`manage/tv-catchup/reviews/${review.body.id}/confirm`, 'POST', {})
  assert.deepEqual(replay.body, confirmed.body)
  assert.equal(
    (await f.json(`manage/tv-catchup/reviews/${review.body.id}`)).body.state,
    'confirmed',
  )
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM tv_catchup_decisions WHERE state='active'")!.n,
    1,
  )
  assert.equal(f.archiveRequests(), 0, 'review and confirmation never contact the archive')

  // Viewers: status available; the adult sees every finished airing in the window.
  page = await f.json(`tv/catchup/${f.channel}`)
  assert.equal(page.body.status.available, true)
  assert.equal(page.body.status.windowHours, 1)
  const titles = page.body.programmes.map((p: any) => p.title)
  assert.deepEqual(titles, [
    'Family past',
    'Adult past',
    'Unrated past',
    'Custom label past',
    'Overlap B',
    'Overlap A',
    'Misaligned past',
    'Encrypted past',
  ])
  assert.ok(!titles.includes('Family now'), 'the current programme is live, not catch-up')
  assert.ok(!titles.includes('Old past'), 'outside the reviewed window')
  assert.doesNotMatch(JSON.stringify(page.body), SECRETS)
  // Bounded paging with an opaque cursor; tampered or stale cursors are refused.
  const one = await f.json(`tv/catchup/${f.channel}?limit=3`)
  assert.equal(one.body.programmes.length, 3)
  const two = await f.json(`tv/catchup/${f.channel}?limit=3&cursor=${one.body.next}`)
  assert.deepEqual(
    two.body.programmes.map((p: any) => p.title),
    ['Custom label past', 'Overlap B', 'Overlap A'],
  )
  assert.equal((await f.json(`tv/catchup/${f.channel}?cursor=${one.body.next}x`)).status, 400)
  assert.equal(
    (await f.json(`tv/catchup/${f.channel}?limit=3&url=${encodeURIComponent('http://x')}`)).status,
    400,
  )

  // The child (limit 12) may watch the current age-6 programme live…
  await selectProfile(f.store, f.device, f.child.id)
  const childPage = await f.json(`tv/catchup/${f.channel}`, 'GET', undefined, f.child.id)
  const shown = Object.fromEntries(
    childPage.body.programmes.map((p: any) => [Date.parse(p.start), p]),
  )
  const entry = (title: string) => shown[Date.parse(f.programme(title).starts_at)]
  assert.equal(entry('Family past').title, 'Family past')
  assert.equal(entry('Family past').playable, true)
  // …but adult, unrated (floor-inheritance hazard), unknown-label and overlapping
  // airings are masked exactly and refused.
  for (const title of [
    'Adult past',
    'Unrated past',
    'Custom label past',
    'Overlap A',
    'Overlap B',
  ]) {
    const masked = entry(title)
    assert.equal(masked.title, 'Restricted programme', title)
    assert.equal(masked.description, '')
    assert.equal(masked.category, '')
    assert.deepEqual(masked.ratings, [])
    assert.equal(masked.ageRating, null)
    assert.equal(masked.playable, false)
    assert.equal(
      masked.message,
      'This past programme is unavailable on profiles with content limits.',
    )
    const refusal = await f.json(
      'tv/catchup/playback',
      'POST',
      { channelId: f.channel, programmeId: f.programme(title).id },
      f.child.id,
    )
    assert.equal(refusal.status, 403, title)
  }
  for (const title of ['Adult past', 'Unrated past', 'Custom label past', 'Overlap'])
    assert.ok(!JSON.stringify(childPage.body).includes(title), `no ${title} leak`)
  const live = await f.json(`tv/playback/${f.channel}`, 'POST', {}, f.child.id)
  assert.equal(live.status, 200, 'ordinary live policy is unchanged for the child')
  assert.equal((await f.api(`tv/session/${live.body.id}`, 'DELETE', {}, f.child.id)).status, 200)
  assert.equal(f.protectedRows(), before)
  assert.equal(f.archiveRequests(), 0)
  void start
})

test('adult and child play the exact past airing: decoded archive pictures, never live, no writes', async (t) => {
  const f = await catchupFixture(t)
  f.archive('Family past', [2, 3, 4, 5])
  await f.enable(1)
  const before = f.protectedRows()
  const family = f.programme('Family past')
  // Ordinary live keeps its own pictures.
  const live = await f.json(`tv/playback/${f.channel}`, 'POST', {})
  const root = await f.api(live.body.streamUrl)
  const liveBytes: Buffer[] = []
  for (const url of f.lines(await root.text()))
    liveBytes.push(Buffer.from(await (await f.api(url)).arrayBuffer()))
  assert.deepEqual(videoIds(Buffer.concat(liveBytes)), range(0, 50))
  await f.api(`tv/session/${live.body.id}`, 'DELETE', {})

  for (const profile of [f.owner.id, f.child.id]) {
    await selectProfile(f.store, f.device, profile)
    const lease = await f.json(
      'tv/catchup/playback',
      'POST',
      { channelId: f.channel, programmeId: family.id },
      profile,
    )
    assert.equal(lease.status, 200, JSON.stringify(lease.body))
    assert.deepEqual(Object.keys(lease.body).sort(), [
      'alignment',
      'channelId',
      'duration',
      'end',
      'heartbeatSeconds',
      'id',
      'leaseSeconds',
      'profileId',
      'programmeId',
      'protocol',
      'qualityCap',
      'start',
      'streamUrl',
    ])
    assert.equal(lease.body.protocol, 1)
    assert.match(lease.body.id, /^[a-f0-9]{32}$/)
    assert.equal(lease.body.channelId, f.channel)
    assert.equal(lease.body.programmeId, family.id)
    assert.equal(lease.body.profileId, profile)
    assert.equal(lease.body.start, family.starts_at)
    assert.equal(lease.body.end, family.ends_at)
    assert.equal(lease.body.duration, 4)
    assert.equal(lease.body.streamUrl, `/api/tv/catchup/stream/${lease.body.id}?profile=${profile}`)
    assert.equal(lease.body.alignment, 'verified')
    assert.doesNotMatch(JSON.stringify(lease.body), SECRETS)
    const played = await f.play(lease.body.streamUrl, profile)
    assert.doesNotMatch(played.playlist, SECRETS)
    assert.deepEqual(videoIds(played.bytes), range(50, 100), 'archive pictures 50–149, not live')
    const audio = audioFrames(played.bytes)
    assert.equal(audio.codec, 'aac')
    assert.ok(audio.frames > 150)
    // A separate tuner slot from live; renewing works; closing releases it.
    const slot = liveManager(f.store).sessions.get(lease.body.id)!.slot
    assert.match(slot.source, /^catchup:/)
    const renewed = await f.json(`tv/catchup/session/${lease.body.id}`, 'POST', {}, profile)
    assert.deepEqual(renewed.body, lease.body)
    assert.equal(
      (await f.json(`tv/catchup/session/${lease.body.id}`, 'DELETE', undefined, profile)).status,
      200,
    )
    assert.equal(liveManager(f.store).sessions.has(lease.body.id), false)
    assert.equal((await f.api(lease.body.streamUrl, 'GET', undefined, profile)).status, 410)
  }
  assert.equal(
    f.protectedRows(),
    before,
    'no progress, history, request, recording or library writes',
  )
})
