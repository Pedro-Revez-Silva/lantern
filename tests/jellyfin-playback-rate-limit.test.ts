import assert from 'node:assert/strict'
import { test } from 'node:test'
import { limitAttempts } from '../src/server/jellyfin-compat/auth.ts'
import { handleJellyfinRequest } from '../src/server/jellyfin-compat/router.ts'
import { digest } from '../src/server/store.ts'
import { compatFixture, passwords } from './helpers/jellyfin-compat-fixture.ts'

test('a Jellyfin playback request counted by lanternd does not hit Node’s own bucket', async (t) => {
  const fixture = await compatFixture(t)
  const titleId = fixture.addTitle({ name: 'Counted film', kind: 'movie' })
  await fixture.addFile({ titleId, library: 'movies', name: 'counted.mp4' })
  const { AccessToken } = await fixture.login('alice', passwords.alice)
  const collection = await fixture.json('GET', '/Items?Recursive=true', { token: AccessToken })
  const movie = collection.body.Items[0].Id
  for (let attempt = 0; attempt < 30; attempt++)
    limitAttempts(fixture.store, `jellyfin-playback:${digest(AccessToken)}`, 30)

  const request = () =>
    new Request(`http://lantern.test/Items/${movie}/PlaybackInfo?MaxStreamingBitrate=invalid`, {
      headers: { 'X-Emby-Token': AccessToken },
    })
  assert.equal((await handleJellyfinRequest(fixture.store, request())).status, 429)
  assert.equal(
    (await handleJellyfinRequest(fixture.store, request(), '', 'jellyfin-playback')).status,
    400,
  )
  assert.equal((await handleJellyfinRequest(fixture.store, request(), '', 'playback')).status, 429)
})

test('compat startup ping prepares display preferences and image signing for lanternd', async (t) => {
  const fixture = await compatFixture(t)
  assert.equal((await fixture.request('GET', '/System/Ping')).status, 200)
  assert.equal(
    fixture.store.one('SELECT COUNT(*) AS count FROM jellyfin_compat_display_preferences')?.count,
    0,
  )
  const setting = fixture.store.one(
    "SELECT value FROM settings WHERE key='jellyfin-compat:signing-key'",
  )
  assert.match(String(setting?.value), /^[a-f0-9]{64}$/)
})
