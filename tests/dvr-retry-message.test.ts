// Status recovery through the actual worker/API; provider bytes are synthetic,
// because this regression tests status and retained history, not decoding.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tvFixture } from './helpers/tv.ts'
import { refreshTv } from '../src/server/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { DvrWorker, scheduleRecording } from '../src/server/dvr.ts'

test('a recording retry clears the old busy status while retaining its capture history', async (t) => {
  const f = await tvFixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.store.options.iptvGuide = undefined
  f.store.options.iptvTunerGroups = JSON.stringify([
    { id: 'provider', name: 'Fixture provider', origins: [f.origin], tuners: 1 },
  ])
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="${f.state.playlistId}",Family fixture\n${f.origin}/capture.m3u8\n#EXTINF:-1 tvg-id="blocker",Blocker\n${f.origin}/other.m3u8`
  f.state.resources.set(
    '/capture.m3u8',
    '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n/fragment.ts\n',
  )
  f.state.resources.set('/fragment.ts', Buffer.from('Synthetic recording status fixture'))
  await refreshTv(f.store, true)
  const blocker = f.store.one("SELECT id FROM tv_channels WHERE name='Blocker'")!.id
  const api = (path: string, method = 'GET') => handleRequest(f.store, f.request(path, method))
  const live = await (await api(`tv/playback/${blocker}`, 'POST')).json()
  const recording = await scheduleRecording(f.store, f.owner, f.channel.id, {
    durationSeconds: 120,
  })
  const worker = new DvrWorker(f.store)
  try {
    await worker.tick()
    await worker.settled()
    const before = await (await api(`recordings/${recording.id}`)).json()
    assert.equal(before.state, 'scheduled')
    assert.match(before.message, /provider are busy/)
    const originalEvents = f.store
      .all('SELECT id FROM dvr_events WHERE recording_id=?', recording.id)
      .map((r) => r.id)
    await api(`tv/session/${live.id}`, 'DELETE')
    // Advance eligibility only; the original busy message and event stay stored.
    f.store.run('UPDATE dvr_recordings SET retry_at=0 WHERE id=?', recording.id)
    await worker.tick()
    const deadline = Date.now() + 5000
    while (
      !f.store.one(
        'SELECT id FROM dvr_fragments WHERE track_id IN (SELECT id FROM dvr_tracks WHERE recording_id=?)',
        recording.id,
      )
    ) {
      assert.ok(Date.now() < deadline, 'retry must publish a captured fragment')
      await new Promise((r) => setTimeout(r, 10))
    }
    const active = await (await api(`recordings/${recording.id}`)).json()
    assert.equal(active.state, 'recording')
    assert.equal(active.available, true)
    assert.equal(active.message, '', 'old provider-busy status is no longer current')
    const history = f.store.all(
      'SELECT id,message FROM dvr_events WHERE recording_id=?',
      recording.id,
    )
    assert.ok(originalEvents.every((id) => history.some((r) => r.id === id)))
    assert.ok(
      history.some((r) => /provider are busy/.test(r.message)),
      'failure evidence retained',
    )
    const list = await (await api('recordings')).json()
    assert.equal(list.items.find((r: { id: string }) => r.id === recording.id).message, '')
  } finally {
    worker.stop()
    await worker.settled()
  }
})
