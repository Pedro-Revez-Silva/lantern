import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import { createAccount, attachAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import { hlsParts } from '../src/server/dvr-hls.ts'
import { handleRequest } from '../src/server/http.ts'
import { startDvrEdits, settleDvrEdits } from '../src/server/dvr-edits.ts'

const run = promisify(execFile)

/** An ordinary local archive, including a cue spanning a five-minute boundary. */
async function fixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'trim-review-'))
  const media = join(root, 'media')
  await mkdir(media)
  const store = new Store(':memory:', {
    demo: false,
    recordingsRoot: join(root, 'archive'),
    recordingEditsRoot: join(root, 'work'),
  })
  t.after(async () => {
    startDvrEdits(store).stop()
    await settleDvrEdits(store)
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=64x64:r=1:d=304',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    '-g',
    '4',
    '-sc_threshold',
    '0',
    '-pix_fmt',
    'yuv420p',
    '-f',
    'hls',
    '-hls_time',
    '4',
    '-hls_playlist_type',
    'vod',
    '-hls_segment_filename',
    join(media, 's%03d.ts'),
    join(media, 'v.m3u8'),
  ])
  const account = await createAccount(store, 'trim-review', 'public-fixture-password', 'Review')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices(token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const profile = profiles(store, device).find((p) => p.isManager)!
  await selectProfile(store, device, profile.id)
  const source = id(),
    channel = id(),
    video = id(),
    subtitles = id(),
    now = Date.now()
  store.run(
    'INSERT INTO tv_channels(id,guide_id,name,number,age_rating) VALUES (?,?,?,?,?)',
    channel,
    'fixture',
    'Fixture',
    1,
    18,
  )
  const master = `#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Portuguese",LANGUAGE="pt-PT",URI="track/${subtitles}"\n#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=64x64,CODECS="avc1.64000a",SUBTITLES="subs",CLOSED-CAPTIONS=NONE\ntrack/${video}\n`
  store.run(
    'INSERT INTO dvr_recordings(id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,master,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    source,
    profile.id,
    channel,
    'Private 18 fixture',
    now - 400000,
    now - 1000,
    18,
    'fixture',
    'complete',
    master,
    now,
    now,
  )
  store.run(
    'INSERT INTO dvr_tracks VALUES (?,?,?,?,?)',
    video,
    source,
    0,
    'video',
    JSON.stringify({
      BANDWIDTH: '100000',
      RESOLUTION: '64x64',
      CODECS: 'avc1.64000a',
      SUBTITLES: 'subs',
      'CLOSED-CAPTIONS': 'NONE',
    }),
  )
  store.run(
    'INSERT INTO dvr_tracks VALUES (?,?,?,?,?)',
    subtitles,
    source,
    1,
    'subtitle',
    JSON.stringify({
      TYPE: 'SUBTITLES',
      'GROUP-ID': 'subs',
      NAME: 'Portuguese',
      LANGUAGE: 'pt-PT',
    }),
  )
  const storage = recordingStorage(store)
  const parts = hlsParts(await readFile(join(media, 'v.m3u8'), 'utf8')).parts
  for (const [index, part] of parts.entries())
    store.run(
      'INSERT INTO dvr_fragments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      id(),
      video,
      'fixture',
      String(index),
      await storage.put(await readFile(join(media, part.uri))),
      part.duration,
      null,
      0,
      null,
      null,
      null,
      now,
    )
  const pts = (
    await run('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=start_pts',
      '-of',
      'csv=p=0',
      join(media, parts[0].uri),
    ])
  ).stdout
    .trim()
    .split(/[\s,]+/)[0]
  const vtt = `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:${pts},LOCAL:00:00:00.000\n\nlong-cue\n00:04:59.000 --> 00:05:02.000 line:0\nSpans segment boundary\n\n`
  store.run(
    'INSERT INTO dvr_fragments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    id(),
    subtitles,
    'fixture',
    'subtitle',
    await storage.put(Buffer.from(vtt)),
    304,
    null,
    0,
    null,
    null,
    null,
    now,
  )
  const request = (path: string, data?: unknown) =>
    new Request('http://lantern.local/api/' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: {
        Cookie: `lantern_device=${raw}`,
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
        Origin: 'http://lantern.local',
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    })
  const call = (path: string, data?: unknown) => handleRequest(store, request(path, data))
  const queue = async (start: number, end: number) => {
    const input = { recordingId: source, start, end }
    const response = await call('recording-edits/preview', input)
    assert.equal(response.status, 200, await response.clone().text())
    const preview = await response.json()
    const created = await call('recording-edits', { ...input, confirmation: preview.confirmation })
    assert.equal(created.status, 201, await created.clone().text())
    const job = await created.json()
    const deadline = Date.now() + 60000
    while (
      ['queued', 'running', 'retry'].includes(
        store.one('SELECT state FROM dvr_edit_jobs WHERE id=?', job.id)!.state,
      )
    ) {
      assert.ok(Date.now() < deadline, 'trim finishes within the fixture deadline')
      await new Promise((done) => setTimeout(done, 25))
    }
    await settleDvrEdits(store)
    return store.one('SELECT * FROM dvr_edit_jobs WHERE id=?', job.id)!
  }
  const worker = startDvrEdits(store)
  return { store, storage, profile, source, request, call, queue, worker }
}

test(
  'delayed trim previews recheck content access after media and storage awaits',
  { timeout: 90000 },
  async (t) => {
    const f = await fixture(t)
    for (const stage of ['get', 'usage'] as const) {
      let release!: () => void, reached!: () => void
      const gate = new Promise<void>((done) => (release = done))
      const arrived = new Promise<void>((done) => (reached = done))
      const get = f.storage.get.bind(f.storage)
      const usage = f.storage.usage.bind(f.storage)
      let held = false
      const delay = async () => {
        if (!held) {
          held = true
          reached()
          await gate
        }
      }
      if (stage === 'get')
        f.storage.get = async (hash) => {
          await delay()
          return get(hash)
        }
      else
        f.storage.usage = async () => {
          await delay()
          return usage()
        }
      try {
        const pending = f.call('recording-edits/preview', {
          recordingId: f.source,
          start: 1,
          end: 4,
        })
        await arrived
        f.store.run('UPDATE profiles SET age_limit=6 WHERE id=?', f.profile.id)
        release()
        const response = await pending
        assert.equal(response.status, 403)
        assert.doesNotMatch(
          await response.text(),
          /Private 18 fixture|pt-PT|copyTitle|confirmation/,
        )
        assert.equal((await f.call(`recordings/${f.source}/master.m3u8`)).status, 404)
      } finally {
        release()
        f.storage.get = get
        f.storage.usage = usage
        f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.profile.id)
      }
    }
  },
)

test(
  'published subtitle segments each contain a cue overlapping their time window',
  { timeout: 90000 },
  async (t) => {
    const f = await fixture(t)
    const job = await f.queue(0, 304)
    assert.equal(job.state, 'complete', job.message)
    const track = f.store.one(
      "SELECT id FROM dvr_tracks WHERE recording_id=? AND kind='subtitle'",
      job.copy_id,
    )!
    const parts = f.store.all(
      'SELECT * FROM dvr_fragments WHERE track_id=? ORDER BY rowid',
      track.id,
    )
    assert.deepEqual(
      parts.map((part) => part.duration),
      [300, 4],
    )
    for (const part of parts) {
      const response = await f.call(`recordings/${job.copy_id}/asset/${part.asset}`)
      assert.equal(response.status, 200)
      const text = await response.text()
      assert.match(text, /long-cue\n00:04:59\.000 --> 00:05:02\.000 line:0\nSpans segment boundary/)
    }
  },
)

test(
  'retry admission enforces the requester and server active queue limits',
  { timeout: 90000 },
  async (t) => {
    const f = await fixture(t)
    f.storage.maximum = 1
    const failed = await f.queue(1, 4)
    assert.equal(failed.state, 'failed')
    assert.equal(failed.retryable, 1)
    f.worker.stop()
    f.storage.maximum = 20 * 1024 ** 3
    const seed = (requester: string, count: number) => {
      for (let index = 0; index < count; index++)
        f.store.run(
          "INSERT INTO dvr_edit_jobs(id,source_id,requester_id,requested_start,requested_end,start_time,end_time,source_revision,confirmation,copy_title,state,next_at,created_at,updated_at) SELECT ?,source_id,?,0,5,0,5,source_revision,?,'Fixture queued trim','queued',?,created_at,updated_at FROM dvr_edit_jobs WHERE id=?",
          id(),
          requester,
          id(),
          Date.now() + 3600000,
          failed.id,
        )
    }
    seed(f.profile.id, 3)
    assert.equal((await f.call(`recording-edits/${failed.id}/retry`, {})).status, 429)
    assert.equal(
      f.store.one('SELECT state FROM dvr_edit_jobs WHERE id=?', failed.id)!.state,
      'failed',
    )
    f.store.run("DELETE FROM dvr_edit_jobs WHERE state='queued'")
    const other = id()
    f.store.run(
      "INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES (?,?,'Other manager','blue',1)",
      other,
      f.profile.accountId,
    )
    seed(other, 20)
    assert.equal((await f.call(`recording-edits/${failed.id}/retry`, {})).status, 429)
    assert.equal(f.store.one("SELECT COUNT(*) n FROM dvr_edit_jobs WHERE state='queued'")!.n, 20)
    assert.equal(
      f.store.one('SELECT state FROM dvr_edit_jobs WHERE id=?', failed.id)!.state,
      'failed',
    )
  },
)
