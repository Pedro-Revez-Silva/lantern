/**
 * Session lifetime of joined episodes: tracked heartbeats, lost ownership,
 * profile switches, shared cut work surviving its creator, capability
 * negotiation and open players blocking a review.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { selectProfile } from '../src/server/domain.ts'
import { partsPlaybackState } from '../src/server/episode-parts-playback.ts'
import { vodOwnershipState } from '../src/server/vod-ownership.ts'
import { partsFixture, partsVideo, type PartsFixture } from './helpers/episode-parts.ts'

async function joined(f: PartsFixture, frames = 48) {
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames,
    rate: '24',
    base: 0,
    size: '320x240',
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames,
    rate: '24',
    base: 2000,
    size: '320x240',
  })
  await f.rescan()
  const rows = [a, b].map((v) => f.episodeOf(v.path))
  await f.register(
    rows[0].title_id,
    rows[0].episode_id,
    rows.map((r) => r.id),
    { audio: [{ members: [1, 1] }] },
  )
  const version = (await f.versions(rows[0].title_id, rows[0].episode_id)).versions[0]
  return { rows, version, titleId: rows[0].title_id, episodeId: rows[0].episode_id }
}

test('tracked heartbeats, a lost owner, a profile switch and stop all end or refuse the exact session', async (t) => {
  const f = await partsFixture(t)
  const j = await joined(f)
  const start = await f.call(`media-versions/${j.titleId}/playback`, 'POST', {
    episodeId: j.episodeId,
    fileId: j.version.fileId,
    partsId: j.version.partsId,
    partsContract: 1,
    mode: 'auto',
  })
  assert.equal(start.status, 200)
  assert.equal(start.body.mediaOwnership.state, 'offered')
  assert.equal(
    (await f.call(`playback/${start.body.id}/heartbeat`, 'POST', {})).status,
    409,
    'heartbeat before confirmation',
  )
  const owned = await f.call(`playback/${start.body.id}/ownership`, 'POST', {})
  assert.equal(owned.body.mediaOwnership.state, 'tracked')
  assert.equal(
    (await f.call(`playback/${start.body.id}/ownership`, 'POST', {})).status,
    200,
    'repeat is harmless',
  )
  const beat = await f.call(`playback/${start.body.id}/heartbeat`, 'POST', {})
  assert.equal(beat.status, 200)
  assert.equal((await f.call(`playback/${start.body.id}/heartbeat?x=1`, 'POST', {})).status, 400)
  // One owner covers every member file.
  const claim = f.store.one("SELECT c.id FROM media_claims c WHERE c.kind='playback'")!
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM media_claim_resources WHERE claim_id=?', claim.id)!.n,
    2,
  )
  // Capability evidence narrows the ladder once.
  const offer = owned.body.capabilities
  const evidence = {
    contract: offer.contract,
    source: 'media-capabilities',
    levels: offer.levels.map((l: any, i: number) => ({
      id: l.id,
      decode: i === 0 ? 'supported' : 'unsupported',
      smooth: true,
    })),
  }
  const negotiated = await f.call(`playback/${start.body.id}/capabilities`, 'POST', evidence)
  assert.equal(negotiated.status, 200, negotiated.text)
  assert.equal(negotiated.body.capabilities.state, 'negotiated')
  assert.equal(negotiated.body.levels.length, 1)
  assert.equal(
    (await f.call(`playback/${start.body.id}/capabilities`, 'POST', evidence)).status,
    409,
    'once',
  )
  // A profile switch refuses this session's resources; the original profile stops it.
  await selectProfile(f.store, f.device, 'deputy')
  const switched = await f.fetchBytes(
    `/api/playback/${start.body.id}/master.m3u8?profile=${f.ownerId}`,
    { 'X-Lantern-Profile': 'deputy' },
  )
  assert.ok([404, 409].includes(switched.status))
  await selectProfile(f.store, f.device, f.ownerId)
  // Lost ownership (the claim row vanished, e.g. reconciled by another process).
  f.store.run('DELETE FROM media_claims WHERE id=?', claim.id)
  const lost = await f.fetchBytes(`/api/playback/${start.body.id}/master.m3u8?profile=${f.ownerId}`)
  const lost2 = await f.fetchBytes(
    `/api/playback/${start.body.id}/segment/${start.body.levels[0].id}/0.ts?profile=${f.ownerId}`,
  )
  assert.ok(
    [404, 409].includes(lost2.status),
    `lost owner refuses media (${lost.status}/${lost2.status})`,
  )
  // A fresh complete-source session opens normally after the loss.
  const again = await f.open(j.titleId, j.episodeId, j.version)
  // An age-access change refuses the open session's next request.
  f.store.run('UPDATE profiles SET age_limit=8 WHERE id=?', f.ownerId)
  const restricted = await f.fetchBytes(
    `/api/playback/${again.id}/master.m3u8?profile=${f.ownerId}`,
  )
  assert.equal(restricted.status, 404)
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.ownerId)
  assert.equal(again.parts.count, 2)
  assert.equal((await f.call(`playback/${again.id}/stop`, 'POST', {})).status, 200)
  assert.equal((await f.call(`playback/${again.id}/heartbeat`, 'POST', {})).status, 404)
  assert.equal(partsPlaybackState(f.store).sessions, 0)
})

test('shared cut work survives its creator stopping while an authorized peer still needs it', async (t) => {
  const f = await partsFixture(t)
  const j = await joined(f, 190)
  const one = await f.open(j.titleId, j.episodeId, j.version),
    two = await f.open(j.titleId, j.episodeId, j.version)
  const level = one.levels.at(-1).id
  const url = (s: any) => `/api/playback/${s.id}/segment/${level}/0.ts?profile=${f.ownerId}`
  const creator = f.fetchBytes(url(one))
  await new Promise((r) => setTimeout(r, 30))
  const peer = f.fetchBytes(url(two))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal((await f.call(`playback/${one.id}/stop`, 'POST', {})).status, 200)
  const [first, second] = await Promise.all([creator.catch((e) => e), peer])
  assert.equal(second.status, 200, 'the peer receives the verified cut')
  void first
  assert.equal((await f.call(`playback/${two.id}/stop`, 'POST', {})).status, 200)
  // Every admitted read closed before release.
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(vodOwnershipState(f.store).reads, 0)
})

test('an open player of the episode (any of its files) refuses a review', async (t) => {
  const f = await partsFixture(t)
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames: 12,
    rate: '12',
    base: 0,
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 12,
    rate: '12',
    base: 2000,
  })
  const c = await partsVideo(join(f.shows, 'c', 'Gamma S01E03.mp4'), {
    frames: 12,
    rate: '12',
    base: 4000,
  })
  await f.rescan()
  const rows = [a, b, c].map((v) => f.episodeOf(v.path))
  const watching = await f.call(`media-versions/${rows[0].title_id}/playback`, 'POST', {
    episodeId: rows[0].episode_id,
    fileId: rows[2].id,
    mode: 'direct',
  })
  assert.equal(watching.status, 200, watching.text)
  const review = await f.call('manage/episode-parts/reviews', 'POST', {
    titleId: rows[0].title_id,
    episodeId: rows[0].episode_id,
    fileIds: [rows[0].id, rows[1].id],
    audio: [{ members: [1, 1] }],
    captions: [],
  })
  assert.equal(review.status, 409)
  assert.match(review.body.error, /being played now/)
  assert.equal((await f.call(`playback/${watching.body.id}/stop`, 'POST', {})).status, 200)
})
