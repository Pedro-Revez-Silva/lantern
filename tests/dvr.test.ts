import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile, readdir, rm, symlink } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tvFixture, listing, guideXml } from './helpers/tv.ts'
import { Store, seedDemo } from '../src/server/store.ts'
import { createAccount, attachAccount, selectProfile, profiles } from '../src/server/domain.ts'
import { refreshTv } from '../src/server/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  recordings,
  scheduleRecording,
  recordingDetails,
  changeRecording,
  DvrWorker,
  saveRecordingProgress,
} from '../src/server/dvr.ts'
import { RecordingStorage } from '../src/server/dvr-storage.ts'
import { hlsParts, hlsTracks } from '../src/server/dvr-hls.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
const run = promisify(execFile)
let root: string, media: Buffer
before(async () => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  root = await mkdtemp(join(base, 'dvr-source-'))
  const path = join(root, 'source.ts')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=640x360:r=24:d=30',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=30',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=880:sample_rate=48000:duration=30',
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-map',
    '2:a',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-g',
    '48',
    '-c:a',
    'aac',
    '-metadata:s:a:0',
    'language=eng',
    '-metadata:s:a:1',
    'language=por',
    '-f',
    'mpegts',
    path,
  ])
  media = await readFile(path)
})
after(() => rm(root, { recursive: true, force: true }))
async function fixture(t: Parameters<typeof tvFixture>[0], persistent = false) {
  const f = await tvFixture(t, persistent)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvGuide = undefined
  f.state.root = '/raw.ts'
  f.state.raw = media
  await refreshTv(f.store, true)
  return f
}
const wait = async (check: () => boolean | Promise<boolean>, timeout = 35000) => {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > end) assert.fail('DVR did not reach the expected state')
    await new Promise((r) => setTimeout(r, 100))
  }
}
test('HLS capture preserves sequence IVs, byte ranges, dates and discontinuities without permitting unsupported key methods', () => {
  const result = hlsParts(
    '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXT-X-PROGRAM-DATE-TIME:2026-10-26T12:00:00Z\n#EXTINF:2,\n#EXT-X-BYTERANGE:10@5\npart.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:3,\n#EXT-X-BYTERANGE:10\npart.ts\n#EXT-X-ENDLIST',
  )
  assert.equal(result.ended, true)
  assert.equal(result.parts[0].key?.iv, '0x00000000000000000000000000000007')
  assert.deepEqual(result.parts[1].range, { length: 10, offset: 15 })
  assert.equal(result.parts[1].at, Date.parse('2026-10-26T12:00:02Z'))
  assert.equal(result.parts[1].discontinuity, true)
  assert.throws(
    () => hlsParts('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"'),
    /unsupported encryption/,
  )
  assert.throws(
    () => hlsParts('#EXTM3U\n#EXTINF:1,\n#EXT-X-BYTERANGE:10\na.ts'),
    /previous resource/,
  )
  assert.equal(
    hlsTracks(
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS="avc1.64001f,mp4a.40.2"\nvideo.m3u8',
    ).length,
    1,
  )
})
test('scheduled native TS capture survives browser absence and yields a shared playable archive with private progress', async (t) => {
  const f = await fixture(t, true),
    { store, request, owner, channel } = f
  const response = await handleRequest(
    store,
    request(`recordings/${channel.id}/schedule`, 'POST', { durationSeconds: 12 }),
  )
  assert.equal(response.status, 201, await response.clone().text())
  const scheduled = await response.json()
  await wait(() =>
    ['complete', 'partial', 'failed', 'blocked'].includes(
      recordingDetails(store, owner, scheduled.id).state,
    ),
  )
  const saved = recordingDetails(store, owner, scheduled.id)
  assert.ok(['complete', 'partial'].includes(saved.state), saved.message)
  assert.ok(saved.available, saved.message)
  assert.ok(saved.duration >= 4)
  assert.equal(f.state.rawRequests, 1)
  await wait(() => liveManager(store).stats().used === 0)
  const master = await handleRequest(store, request(`recordings/${saved.id}/master.m3u8`))
  assert.equal(master.status, 200)
  const text = await master.text()
  assert.match(text, /LANGUAGE="en"/)
  assert.match(text, /LANGUAGE="pt"/)
  assert.ok(!text.includes(f.origin))
  const track = text.split('\n').find((l) => l.startsWith('/api/'))!
  const playlist = await (await handleRequest(store, request(track.slice(5)))).text()
  assert.match(playlist, /#EXT-X-ENDLIST/)
  const fragment = playlist.split('\n').find((l) => l.startsWith('/api/'))!
  const bytes = await handleRequest(store, request(fragment.slice(5)))
  assert.equal(bytes.status, 200)
  const file = join(f.root, 'recorded.ts')
  await writeFile(file, Buffer.from(await bytes.arrayBuffer()))
  await run('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'null', '-'])
  assert.equal((await handleRequest(store, request(fragment.slice(5), 'HEAD'))).status, 200)
  const assetNames = await readdir(join(store.options.recordingsRoot!, 'assets'))
  saveRecordingProgress(store, owner, saved.id, { position: 2, completed: false })
  const bob = await createAccount(store, 'dvr-friend', 'public-dvr-fixture', 'Friend')
  attachAccount(store, f.device, bob)
  const friend = profiles(store, f.device).find((p) => p.accountId === bob)!
  await selectProfile(store, f.device, friend.id)
  assert.equal((await handleRequest(store, request(`recordings/${saved.id}`))).status, 200)
  assert.equal((await handleRequest(store, request(fragment.slice(5).split('?')[0]))).status, 200)
  assert.equal(recordingDetails(store, friend, saved.id).position, 0)
  assert.equal(
    (
      await handleRequest(
        store,
        request(`recordings/${saved.id}/control`, 'POST', { action: 'stop' }),
      )
    ).status,
    403,
  )
  store.run('UPDATE profiles SET age_limit=0 WHERE id=?', friend.id)
  assert.equal((await handleRequest(store, request(`recordings/${saved.id}`))).status, 404)
  assert.equal((await handleRequest(store, request(fragment.slice(5).split('?')[0]))).status, 404)
  await selectProfile(store, f.device, owner.id)
  const options = { ...store.options }
  store.close()
  const reopened = new Store(f.path, options)
  try {
    const r = recordingDetails(reopened, owner, saved.id)
    assert.equal(r.position, 2)
    assert.ok(r.available)
    assert.deepEqual(
      (await readdir(join(options.recordingsRoot!, 'assets'))).sort(),
      assetNames.sort(),
    )
  } finally {
    reopened.close()
  }
})
test('expired recording leases retain the schedule and report an unrecorded window honestly', async (t) => {
  const f = await fixture(t),
    { store, owner, channel } = f
  const scheduled = await scheduleRecording(store, owner, channel.id, { durationSeconds: 60 })
  store.run(
    "UPDATE dvr_recordings SET state='recording',lease_owner='dead-worker',lease_until=?,starts_at=?,ends_at=? WHERE id=?",
    Date.now() - 1000,
    Date.now() - 60000,
    Date.now() - 10000,
    scheduled.id,
  )
  const worker = new DvrWorker(store)
  await worker.tick()
  assert.equal(recordingDetails(store, owner, scheduled.id).state, 'failed')
  assert.ok(store.one('SELECT id FROM dvr_recordings WHERE id=?', scheduled.id))
  assert.match(recordingDetails(store, owner, scheduled.id).message, /window ended/)
})
test('recording archive deduplicates physical assets, rejects foreign ownership/overlap and enforces capacity without deleting existing media', async (t) => {
  const f = await fixture(t),
    { store } = f
  store.options.recordingsBytes = 8192
  const storage = new RecordingStorage(store),
    data = Buffer.from('public immutable media')
  const hash = await storage.put(data),
    usage = await storage.usage()
  assert.ok(usage.used > 0)
  assert.equal(await storage.put(data), hash)
  assert.deepEqual(await storage.usage(), usage)
  await assert.rejects(() => storage.put(Buffer.alloc(9000)), /full/)
  assert.equal((await storage.get(hash)).toString(), data.toString())
  const other = new Store(':memory:', { recordingsRoot: store.options.recordingsRoot })
  try {
    await assert.rejects(() => new RecordingStorage(other).usage(), /ownership|another database/)
  } finally {
    other.close()
  }
  const foreign = join(f.root, 'foreign')
  await mkdir(foreign)
  await writeFile(join(foreign, 'keep'), 'foreign media')
  store.options.recordingsRoot = foreign
  await assert.rejects(() => new RecordingStorage(store).usage(), /empty/)
  assert.equal(await readFile(join(foreign, 'keep'), 'utf8'), 'foreign media')
  store.options.recordingsRoot = store.options.iptvCacheRoot
  await assert.rejects(() => new RecordingStorage(store).usage(), /separate/)
})
test('record scheduling validates profile authority, known programme ends, and changing sources without copying credentials into history', async (t) => {
  const f = await fixture(t),
    { store, owner, channel, request } = f
  store.run('UPDATE profiles SET can_request=0 WHERE id=?', owner.id)
  assert.equal(
    (
      await handleRequest(
        store,
        request(`recordings/${channel.id}/schedule`, 'POST', { durationSeconds: 20 }),
      )
    ).status,
    403,
  )
  store.run('UPDATE profiles SET can_request=1 WHERE id=?', owner.id)
  assert.equal(
    (
      await handleRequest(
        store,
        request(`recordings/${channel.id}/schedule`, 'POST', { durationSeconds: 2 }),
      )
    ).status,
    400,
  )
  const scheduled = await scheduleRecording(store, owner, channel.id, { durationSeconds: 20 })
  store.options.iptvPlaylist = f.origin + '/channels-changed.m3u'
  await refreshTv(store, true)
  const worker = new DvrWorker(store)
  await worker.tick()
  await worker.settled()
  assert.equal(recordingDetails(store, owner, scheduled.id).state, 'failed')
  assert.match(recordingDetails(store, owner, scheduled.id).message, /source changed/)
  assert.ok(!JSON.stringify(recordings(store, owner)).includes('public-provider-fixture'))
  assert.ok(!JSON.stringify(recordings(store, owner)).includes(f.origin))
})

test('stopping a recording preserves captured assets, progress and shared catalogue history', async (t) => {
  const f = await fixture(t),
    { store, owner, channel } = f
  const scheduled = await scheduleRecording(store, owner, channel.id, { durationSeconds: 60 }),
    storage = new RecordingStorage(store),
    asset = await storage.put(media),
    track = scheduled.id + '-0'
  store.run('INSERT INTO dvr_tracks VALUES (?,?,?,?,?)', track, scheduled.id, 0, 'video', '{}')
  store.run(
    'INSERT INTO dvr_fragments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    'captured',
    track,
    'run',
    'source',
    asset,
    30,
    null,
    0,
    null,
    null,
    null,
    Date.now(),
  )
  store.run(
    "UPDATE dvr_recordings SET state='recording',master=? WHERE id=?",
    `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\ntrack/${track}`,
    scheduled.id,
  )
  saveRecordingProgress(store, owner, scheduled.id, { position: 10 })
  const stopped = changeRecording(store, owner, scheduled.id, 'stop')
  assert.equal(stopped.state, 'cancelled')
  assert.ok(stopped.available)
  assert.equal(stopped.position, 10)
  assert.deepEqual(await storage.get(asset), media)
  assert.ok(store.one('SELECT id FROM dvr_fragments WHERE id=?', 'captured'))
  assert.throws(() => changeRecording(store, owner, scheduled.id, 'stop'), /no longer running/)
})

test('provider AES-128 HLS is archived with explicit sequence IVs and decodes without the provider address', async (t) => {
  const f = await fixture(t),
    { store, owner, channel, state } = f
  const dir = join(f.root, 'vod')
  await mkdir(dir)
  const key = Buffer.from('0123456789abcdef'),
    keyPath = join(dir, 'key.bin'),
    info = join(dir, 'keyinfo')
  await writeFile(keyPath, key)
  await writeFile(info, `${f.origin}/key.bin?token=public-media-key\n${keyPath}\n`)
  await run('ffmpeg', [
    '-v',
    'error',
    '-i',
    join(root, 'source.ts'),
    '-map',
    '0:v',
    '-map',
    '0:a:0',
    '-c',
    'copy',
    '-f',
    'hls',
    '-hls_time',
    '2',
    '-hls_playlist_type',
    'vod',
    '-hls_key_info_file',
    info,
    '-start_number',
    '7',
    '-hls_segment_filename',
    join(dir, 'part-%03d.ts'),
    join(dir, 'vod.m3u8'),
  ])
  for (const name of await readdir(dir))
    if (name.endsWith('.ts') || name === 'vod.m3u8' || name === 'key.bin')
      state.resources.set('/' + name, await readFile(join(dir, name)))
  state.root = '/vod.m3u8'
  await refreshTv(store, true)
  const scheduled = await scheduleRecording(store, owner, channel.id, { durationSeconds: 60 }),
    worker = new DvrWorker(store)
  await worker.tick()
  await worker.settled()
  const saved = recordingDetails(store, owner, scheduled.id)
  assert.equal(saved.state, 'partial', saved.message)
  assert.ok(saved.available)
  assert.ok(saved.duration >= 20)
  const piece = store.one(
    'SELECT f.* FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? ORDER BY f.created_at,f.rowid LIMIT 1',
    saved.id,
  )!
  const storage = new RecordingStorage(store),
    encrypted = await storage.get(piece.asset),
    storedKey = await storage.get(piece.key_asset)
  const { createDecipheriv } = await import('node:crypto'),
    decipher = createDecipheriv(
      'aes-128-cbc',
      storedKey,
      Buffer.from(piece.iv.slice(2).padStart(32, '0'), 'hex'),
    )
  const decoded = Buffer.concat([decipher.update(encrypted), decipher.final()])
  assert.equal(decoded[0], 0x47)
  const path = join(f.root, 'decrypted.ts')
  await writeFile(path, decoded)
  await run('ffmpeg', ['-v', 'error', '-i', path, '-frames:v', '1', '-f', 'null', '-'])
  assert.ok(!JSON.stringify(store.all('SELECT * FROM dvr_recordings')).includes('public-media-key'))
  assert.ok(!JSON.stringify(store.all('SELECT * FROM dvr_tracks')).includes(f.origin))
})

test('public demo profiles cannot enumerate, play or alter configured native recordings', async (t) => {
  const f = await fixture(t),
    r = await scheduleRecording(f.store, f.owner, f.channel.id, { durationSeconds: 60 })
  await seedDemo(f.store)
  f.store.options.demo = true
  attachAccount(f.store, f.device, 'demo-household')
  await selectProfile(f.store, f.device, 'pedro')
  const list = await (await handleRequest(f.store, f.request('recordings'))).json()
  assert.deepEqual(list.items, [])
  assert.equal((await handleRequest(f.store, f.request(`recordings/${r.id}`))).status, 404)
  assert.equal(
    (await handleRequest(f.store, f.request(`recordings/${r.id}/master.m3u8`))).status,
    404,
  )
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.request(`recordings/${r.id}/progress`, 'POST', { position: 0 }),
      )
    ).status,
    404,
  )
})

test('an expired running lease resumes the remaining window without overwriting captured progress or media', async (t) => {
  const f = await fixture(t),
    { store, owner, channel, state } = f,
    path = join(f.root, 'recovery.ts')
  await run('ffmpeg', [
    '-v',
    'error',
    '-i',
    join(root, 'source.ts'),
    '-t',
    '2',
    '-map',
    '0:v',
    '-map',
    '0:a:0',
    '-c',
    'copy',
    '-f',
    'mpegts',
    path,
  ])
  const bytes = await readFile(path)
  state.resources.set(
    '/resume.m3u8',
    '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:2,\n/recovery.ts\n#EXT-X-ENDLIST',
  )
  state.resources.set('/recovery.ts', bytes)
  state.root = '/resume.m3u8'
  await refreshTv(store, true)
  const scheduled = await scheduleRecording(store, owner, channel.id, { durationSeconds: 60 }),
    storage = new RecordingStorage(store),
    asset = await storage.put(bytes),
    track = scheduled.id + '-0'
  store.run('INSERT INTO dvr_tracks VALUES (?,?,?,?,?)', track, scheduled.id, 0, 'video', '{}')
  store.run(
    'INSERT INTO dvr_fragments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    'old-fragment',
    track,
    'old-process',
    'old-source',
    asset,
    2,
    null,
    0,
    null,
    null,
    null,
    Date.now() - 10000,
  )
  store.run(
    "UPDATE dvr_recordings SET state='recording',lease_owner='dead-process',lease_until=? WHERE id=?",
    Date.now() - 1000,
    scheduled.id,
  )
  saveRecordingProgress(store, owner, scheduled.id, { position: 1, completed: false })
  const worker = new DvrWorker(store)
  await worker.tick()
  await worker.settled()
  const details = recordingDetails(store, owner, scheduled.id)
  assert.equal(details.state, 'partial')
  assert.equal(details.position, 1)
  assert.equal(details.duration, 4)
  assert.ok(details.events.some((e) => e.message.includes('expired recording lease')))
  const playlist = await (
    await handleRequest(store, f.request(`recordings/${scheduled.id}/track/${track}`))
  ).text()
  assert.match(playlist, /#EXT-X-DISCONTINUITY/)
  assert.equal(
    (await readdir(join(store.options.recordingsRoot!, 'assets'))).length,
    1,
    'Repeated payload is physically deduplicated',
  )
})

test('stricter channel policy raises existing archive classifications and preserves that restriction after guide data expires', async (t) => {
  const f = await fixture(t),
    { store, owner, child, channel } = f
  const r = await scheduleRecording(store, owner, channel.id, { durationSeconds: 60 })
  store.run("UPDATE dvr_recordings SET state='complete' WHERE id=?", r.id)
  assert.equal(recordingDetails(store, child, r.id).restricted, false)
  const { classifyChannel } = await import('../src/server/tv.ts')
  classifyChannel(store, owner, channel.id, 18)
  assert.equal(store.one('SELECT age_rating FROM dvr_recordings WHERE id=?', r.id)!.age_rating, 18)
  assert.throws(() => recordingDetails(store, child, r.id), /unavailable/)
  assert.deepEqual(recordings(store, child).items, [])
  store.run('DELETE FROM tv_programmes')
  assert.throws(() => recordingDetails(store, child, r.id), /unavailable/)
  assert.ok(store.one('SELECT id FROM dvr_recordings WHERE id=?', r.id))
})
