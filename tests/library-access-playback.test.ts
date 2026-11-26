import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrationFixture } from './helpers/jellyfin-migration.ts'
import { h264Movie } from './helpers/jellyfin-compat-media.ts'

test('a library scope change cuts existing direct and adaptive playback sessions and hidden versions of a visible title', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'library-access-media-'))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const sample = join(scratch, 'sample.mkv')
  h264Movie(sample, 6)
  const f = await migrationFixture(t, { media: (path) => copyFile(sample, path), extras: true })
  const fileLike = (pattern: string) =>
    f.store.one('SELECT id FROM files WHERE path LIKE ?', pattern)!.id as string
  const blade = fileLike('%Blade.Runner%')
  let revision = 0
  const scope = async (libraries: string[]) => {
    const reply = await f.call('manage/library-access', 'POST', {
      subject: 'profile',
      subjectId: f.familyOwner,
      libraries,
      revision,
    })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    revision++
  }
  await scope(['films'])
  const raw = await f.session(f.family, f.familyOwner)
  const call = (path: string, method = 'GET', body?: unknown) =>
    f.callAs(raw, f.familyOwner, path, method, body)
  const fetchMedia = async (url: string) => {
    const reply = await call(url.replace(/^\/api\//, ''))
    if (reply.body === null) await reply.response.body?.cancel()
    return reply.status
  }

  const direct = await call('playback', 'POST', { fileId: blade, mode: 'direct' })
  assert.equal(direct.status, 200, JSON.stringify(direct.body))
  assert.equal(await fetchMedia(direct.body.url), 200)
  const adaptive = await call('playback', 'POST', { fileId: blade, mode: 'auto', cap: 144 })
  assert.equal(adaptive.status, 200, JSON.stringify(adaptive.body))
  assert.match(adaptive.body.url, /master\.m3u8/)
  const master = await call(adaptive.body.url.replace(/^\/api\//, ''))
  assert.equal(master.status, 200)
  const variant = (await master.response.text())
    .split('\n')
    .find((line) => line && !line.startsWith('#'))!
  const playlistUrl = new URL(variant, `http://lantern.local${adaptive.body.url}`)
  const playlist = await call(
    `${playlistUrl.pathname.replace(/^\/api\//, '')}${playlistUrl.search}`,
  )
  assert.equal(playlist.status, 200)
  const segment = (await playlist.response.text())
    .split('\n')
    .find((line) => line && !line.startsWith('#'))!
  const segmentUrl = new URL(segment, playlistUrl)
  const segmentPath = `${segmentUrl.pathname.replace(/^\/api\//, '')}${segmentUrl.search}`

  await scope(['series'])
  assert.equal(await fetchMedia(direct.body.url), 404)
  assert.notEqual(await fetchMedia(`/api/${segmentPath}`), 200)
  assert.equal((await call('playback', 'POST', { fileId: blade, mode: 'direct' })).status, 404)
  assert.equal((await call(`titles/${f.titles.blade}`)).status, 404)

  await scope(['extras'])
  const permitted = await call('playback', 'POST', {
    fileId: fileLike('%Arrival.2016.1080p.mkv'),
    mode: 'direct',
  })
  assert.equal(permitted.status, 200, JSON.stringify(permitted.body))
  const hidden = await call('playback', 'POST', {
    fileId: fileLike('%Arrival.2016.mkv'),
    mode: 'direct',
  })
  assert.equal(hidden.status, 404, JSON.stringify(hidden.body))
})
