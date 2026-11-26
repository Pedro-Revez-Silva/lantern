import { test } from 'node:test'
import assert from 'node:assert/strict'
import { utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store, id } from '../src/server/store.ts'
import { active, selectProfile } from '../src/server/domain.ts'
import { scanLibrary } from '../src/server/library.ts'
import { confirmCombined } from '../src/server/combined-episodes.ts'
import type { MediaVersionList } from '../src/lib/media-versions.ts'
import type { PlaybackSession, Title } from '../src/lib/types.ts'
import {
  RANGE_A,
  RANGE_B,
  api,
  candidate,
  chunks,
  combinedFixture as fixture,
  decodeAudio,
  decodeFrames,
  fetchChunk,
  open,
  register,
  review,
  seg,
  sha256,
  startTimes,
  tone,
  type Fixture,
} from './helpers/combined-episodes.ts'

test('a deferred combined filename is navigable, reviewed with exact frames and registered through HTTP', async (t) => {
  const f = await fixture(t)
  // The scanner defers the combined file while keeping the ordinary episode.
  const deferredScan = await scanLibrary(f.store)
  assert.equal(deferredScan.files, 1)
  assert.equal(deferredScan.libraries[0].skipped, 1)
  assert.match(deferredScan.libraries[0].message!, /Review each file/)
  assert.equal(f.count('files'), 1)
  const page = await candidate(f)
  const byName = new Map(page.entries.map((e) => [e.name, e]))
  const plain = byName.get('Show.S01E03.mp4')!
  assert.ok(plain.kind === 'video' && plain.status === 'catalogued' && plain.token === null)
  const video = byName.get('Show.S01E01-E02.mov')!
  assert.ok(video.kind === 'video' && video.status === 'candidate' && video.token)
  // Sidecars are not offered as candidates, and no absolute path leaks.
  assert.equal(byName.has('Show.S01E01-E02.en.srt'), false)
  assert.equal(JSON.stringify(page).includes(f.root), false)

  // Candidate facts come from a bounded real probe.
  const facts = await f.json<Record<string, unknown>>(
    'GET',
    `manage/combined-episodes/candidates/${video.token}`,
  )
  assert.equal(facts.frames, 367)
  assert.equal(facts.frameRate, '12 fps')
  assert.equal(facts.textCaptions, 1)
  assert.equal(facts.sidecarCaptions, 2)

  // Strict bodies, exact native targets and ordered nonoverlapping ranges.
  const body = {
    candidateId: video.token,
    titleId: 'show',
    ranges: [
      { episodeId: 'show-e1', ...RANGE_A },
      { episodeId: 'show-e2', ...RANGE_B },
    ],
  }
  for (const [wrong, status] of [
    [{ ...body, path: '/etc/passwd' }, 400],
    [{ ...body, ranges: [body.ranges[0]] }, 400],
    [{ ...body, ranges: [body.ranges[0], { ...body.ranges[1], episodeId: 'show-e1' }] }, 400],
    [{ ...body, ranges: [body.ranges[1], body.ranges[0]] }, 400],
    [{ ...body, ranges: [body.ranges[0], { ...body.ranges[1], start: 15 }] }, 400],
    [{ ...body, ranges: [body.ranges[0], { ...body.ranges[1], end: 40 }] }, 400],
    [{ ...body, ranges: [body.ranges[0], { ...body.ranges[1], episodeId: 'other-e1' }] }, 404],
    [{ ...body, titleId: 'other' }, 404],
    [{ ...body, candidateId: 'f'.repeat(32) }, 404],
  ] as const) {
    const result = await f.request('POST', 'manage/combined-episodes/previews', wrong)
    assert.equal(result.status, status, JSON.stringify([wrong, result.data]))
  }
  assert.equal(f.count("combined_episode_staging WHERE kind='preview'"), 0)

  const preview = await review(f)
  assert.deepEqual(
    preview.ranges.map((r) => [r.episodeId, r.effective.firstFrame, r.effective.endFrame]),
    [
      ['show-e1', 21, 180],
      ['show-e2', 210, 331],
    ],
  )
  assert.equal(preview.ranges[0].duration, 13.25)
  assert.ok(Math.abs(preview.ranges[1].duration - 121 / 12) < 1e-9)
  assert.ok(Math.abs(preview.ranges[1].effective.end - RANGE_B.end) < 1e-3)
  assert.deepEqual(
    preview.excluded.map((x) => [x.start, x.end].map((v) => Math.round(v * 1000) / 1000)),
    [
      [0.25, 2],
      [15.25, 17.75],
      [27.833, 30.833],
    ],
  )
  assert.deepEqual(preview.captions, { text: 1, sidecars: 2, bitmap: 0 })

  // Cancel writes nothing; confirmation needs this exact digest and acknowledgement.
  const before = [f.count('files'), f.count('subtitles'), f.count('episodes')]
  assert.equal(
    (await f.request('POST', `manage/combined-episodes/previews/${preview.id}/cancel`, {})).status,
    200,
  )
  assert.equal(
    (
      await f.request('POST', `manage/combined-episodes/previews/${preview.id}/confirm`, {
        digest: preview.digest,
        acknowledge: true,
      })
    ).status,
    404,
  )
  assert.deepEqual([f.count('files'), f.count('subtitles'), f.count('episodes')], before)
  const second = await review(f)
  for (const [bad, status] of [
    [{ digest: second.digest, acknowledge: false }, 400],
    [{ digest: 'a'.repeat(64), acknowledge: true }, 409],
    [{ digest: second.digest, acknowledge: true, extra: 1 }, 400],
  ] as const)
    assert.equal(
      (await f.request('POST', `manage/combined-episodes/previews/${second.id}/confirm`, bad))
        .status,
      status,
    )
  const receipt = await f.json<{
    setId: string
    fileId: string
    replayed: boolean
    available: boolean
    segments: { segmentId: string; ordinal: number; episodeId: string }[]
  }>('POST', `manage/combined-episodes/previews/${second.id}/confirm`, {
    digest: second.digest,
    acknowledge: true,
  })
  assert.equal(receipt.replayed, false)
  assert.equal(receipt.available, true)
  assert.deepEqual(
    receipt.segments.map((s) => [s.ordinal, s.episodeId]),
    [
      [1, 'show-e1'],
      [2, 'show-e2'],
    ],
  )
  // Lost reply: the same confirmation replays the original outcome.
  const replay = await f.json<typeof receipt>(
    'POST',
    `manage/combined-episodes/previews/${second.id}/confirm`,
    { digest: second.digest, acknowledge: true },
  )
  assert.equal(replay.replayed, true)
  assert.equal(replay.setId, receipt.setId)

  // Exactly one physical row: series title, NO episode; nothing else created.
  const file = f.store.one('SELECT * FROM files WHERE id=?', receipt.fileId)!
  assert.equal(file.title_id, 'show')
  assert.equal(file.episode_id, null)
  assert.equal(f.count('files'), 2)
  assert.equal(f.count('episodes'), 5)
  assert.equal(f.count('combined_episode_sets'), 1)
  assert.equal(f.count('episode_file_segments'), 2)
  assert.equal(f.count(`subtitles WHERE file_id='${receipt.fileId}'`), 2)
  assert.equal(await sha256(f.source.path), f.hashes.source)
  assert.equal(await sha256(f.source.srtPath), f.hashes.srt)
  // The candidate is no longer offered; registrations are listed read-only.
  const after = await candidate(f)
  const listed = after.entries.find((e) => e.name === 'Show.S01E01-E02.mov')!
  assert.ok(listed.kind === 'video' && listed.status === 'registered' && !listed.token)
  const registrations = await f.json<{
    registrations: { available: boolean; segments: unknown[] }[]
  }>('GET', 'manage/combined-episodes/titles/show')
  assert.equal(registrations.registrations.length, 1)
  assert.equal(registrations.registrations[0].available, true)

  // Immutable relations: no update, no delete.
  assert.throws(() => f.store.run('UPDATE episode_file_segments SET first_frame=0'), /immutable/)
  assert.throws(() => f.store.run('DELETE FROM combined_episode_sets'), /immutable/)
  // The scanner now recognises the claim before classification and succeeds.
  const scanned = await scanLibrary(f.store)
  assert.equal(scanned.libraries[0].state, 'ready')
  assert.equal(f.count('files'), 2)
  assert.equal(f.store.one('SELECT present FROM files WHERE id=?', receipt.fileId)!.present, 1)
})

test('registration refuses watched targets in any profile, administrators only, aggregate reasons', async (t) => {
  const f = await fixture(t)
  // A reset (zero) progress row of a disabled profile still counts as history.
  f.store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES ('dormant','show-e4','show',0,0,0)",
  )
  const page = await candidate(f)
  const video = page.entries.find((e) => e.kind === 'video' && e.status === 'candidate')!
  const attempt = await f.request('POST', 'manage/combined-episodes/previews', {
    candidateId: (video as { token: string }).token,
    titleId: 'show',
    ranges: [
      { episodeId: 'show-e1', ...RANGE_A },
      { episodeId: 'show-e4', ...RANGE_B },
    ],
  })
  assert.equal(attempt.status, 409)
  assert.match(String((attempt.data as { error: string }).error), /viewing history/)
  assert.equal(String((attempt.data as { error: string }).error).includes('Dormant'), false)
  // Imported/version evidence also refuses.
  f.store.run(
    "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES ('v1',?,'show','show-e2','manual-key-0000000000','manual',0,0,1)",
    f.guestId,
  )
  const second = await f.request('POST', 'manage/combined-episodes/previews', {
    candidateId: (video as { token: string }).token,
    titleId: 'show',
    ranges: [
      { episodeId: 'show-e1', ...RANGE_A },
      { episodeId: 'show-e2', ...RANGE_B },
    ],
  })
  assert.equal(second.status, 409)
  // A non-administrator profile cannot navigate.
  await selectProfile(f.store, f.device, f.guestId)
  assert.equal((await f.request('GET', 'manage/combined-episodes/libraries')).status, 403)
  assert.equal(f.count('combined_episode_sets'), 0)
})

test('confirmation rechecks source, configuration and races on a separate connection', async (t) => {
  const f = await fixture(t)
  // A target watched between review and confirmation refuses with no writes.
  const watched = await review(f)
  f.store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,'show-e2','show',3,10,0)",
    f.guestId,
  )
  const late = await f.request('POST', `manage/combined-episodes/previews/${watched.id}/confirm`, {
    digest: watched.digest,
    acknowledge: true,
  })
  assert.equal(late.status, 409)
  assert.equal(f.count('combined_episode_sets'), 0)
  f.store.run("DELETE FROM progress WHERE item_id='show-e2'")
  f.store.run("DELETE FROM viewing_sessions WHERE item_id='show-e2'")

  // Changed bytes between review and confirmation refuse.
  const changed = await review(f)
  const later = new Date(Date.now() + 5000)
  await utimes(f.source.path, later, later)
  assert.equal(
    (
      await f.request('POST', `manage/combined-episodes/previews/${changed.id}/confirm`, {
        digest: changed.digest,
        acknowledge: true,
      })
    ).status,
    409,
  )
  // Library configuration change refuses.
  const config = await review(f)
  f.store.options.libraries = [{ id: 'shows', name: 'Shows', path: f.media, kind: 'movies' }]
  assert.equal(
    (
      await f.request('POST', `manage/combined-episodes/previews/${config.id}/confirm`, {
        digest: config.digest,
        acknowledge: true,
      })
    ).status,
    409,
  )
  f.store.options.libraries = [{ id: 'shows', name: 'Shows', path: f.media, kind: 'series' }]

  // Two reviews of the same file confirmed on two connections: exactly one claim.
  const first = await review(f)
  const other = new Store(f.database, f.store.options)
  t.after(() => other.close())
  const fresh = () => active(other, f.device)
  const receipt = confirmCombined(other, fresh, first.id, {
    digest: first.digest,
    acknowledge: true,
  })
  assert.equal(receipt.replayed, false)
  const again = confirmCombined(f.store, () => active(f.store, f.device), first.id, {
    digest: first.digest,
    acknowledge: true,
  })
  assert.equal(again.replayed, true)
  assert.equal(again.setId, receipt.setId)
  assert.equal(f.count('combined_episode_sets'), 1)
  // The unique physical claim is a database invariant too.
  assert.throws(
    () =>
      other.run(
        "INSERT INTO combined_episode_sets SELECT 'dup',file_id,title_id,library_id,library_digest,path,device,inode,size,mtime,timeline,timeline_digest,contract,actor_id,actor_account_id,'other-preview',evidence,eligibility,at FROM combined_episode_sets",
      ),
    /UNIQUE/,
  )
})

/** Decoded frames, audio and timestamps of one chunk, with nothing from outside the range. */
async function assertChunk(
  f: Fixture,
  file: string,
  expected: {
    first: number
    end: number
    luma: number
    tone: number
    forbidden: number[]
    start: number
  },
) {
  const frames = decodeFrames(file)
  assert.deepEqual(
    [frames.length, frames[0].index, frames.at(-1)!.index],
    [expected.end - expected.first, expected.first, expected.end - 1],
    `frames of ${file}`,
  )
  assert.ok(
    frames.every((x, i) => x.index === expected.first + i && Math.abs(x.luma - expected.luma) < 12),
  )
  const times = startTimes(file)
  assert.ok(Math.abs(times.video - (expected.start + 1.4)) < 0.002, `video start ${times.video}`)
  const audio = decodeAudio(file)
  // The encoder's 1024-sample priming precedes the chunk's first real sample.
  const body = audio.subarray(
    1024,
    1024 + Math.round(((expected.end - expected.first) / 12) * 48000),
  )
  assert.ok(
    tone(body, expected.tone) > 0.2,
    `expected tone ${expected.tone}: ${tone(body, expected.tone)}`,
  )
  for (const edge of [body.subarray(0, 1200), body.subarray(body.length - 1200)]) {
    assert.ok(tone(edge, expected.tone) > 0.15, 'tone reaches both chunk edges')
    for (const other of expected.forbidden)
      assert.ok(tone(edge, other) < 0.02, `no ${other} Hz at a chunk edge: ${tone(edge, other)}`)
  }
  for (const other of expected.forbidden) assert.ok(tone(audio, other) < 0.01, `no ${other} Hz`)
}

test(
  'both reviewed ranges serve exactly their own frames, samples and relative timestamps',
  { timeout: 240000 },
  async (t) => {
    const f = await fixture(t)
    const { receipt } = await register(f)
    const a = seg(receipt, 'show-e1'),
      b = seg(receipt, 'show-e2')
    const sa = await open(f, 'show-e1', a)
    assert.equal(sa.segmentId, a)
    assert.equal(sa.versionKey, `segment:${a}`)
    assert.equal(sa.timeline, 'episode-relative')
    assert.deepEqual(sa.allowedModes, ['auto'])
    assert.equal(sa.duration, 13.25)
    assert.equal(sa.startTime, 0)
    assert.match(sa.progressGrant!, /^[a-f0-9]{48}$/)
    assert.deepEqual(
      sa.levels.map((l) => l.height),
      [144, 180],
    )
    const sb = await open(f, 'show-e2', b)
    assert.ok(Math.abs(sb.duration - 121 / 12) < 1e-9)
    // Track 1 tones of every other part (pre, other episode, gap, tail).
    const forbiddenA = [2000, 1000, 660, 1500]
    const forbiddenB = [2000, 440, 1000, 1500]
    for (const level of ['144', '180']) {
      const pa = await chunks(f, sa, level)
      assert.deepEqual(pa.durations, [8, 5.25])
      // Independent renders in reverse (seek) order still partition exactly.
      const second = await fetchChunk(f, sa, pa.uris[1])
      await assertChunk(f, second.path, {
        first: 117,
        end: 180,
        luma: 90,
        tone: 440,
        forbidden: forbiddenA,
        start: 8,
      })
      const first = await fetchChunk(f, sa, pa.uris[0])
      await assertChunk(f, first.path, {
        first: 21,
        end: 117,
        luma: 90,
        tone: 440,
        forbidden: forbiddenA,
        start: 0,
      })
      const pb = await chunks(f, sb, level)
      assert.equal(pb.durations.length, 2)
      assert.equal(pb.durations[0], 8)
      assert.ok(Math.abs(pb.durations[1] - 25 / 12) < 1e-5)
      const b0 = await fetchChunk(f, sb, pb.uris[0])
      await assertChunk(f, b0.path, {
        first: 210,
        end: 306,
        luma: 170,
        tone: 660,
        forbidden: forbiddenB,
        start: 0,
      })
      const b1 = await fetchChunk(f, sb, pb.uris[1])
      await assertChunk(f, b1.path, {
        first: 306,
        end: 331,
        luma: 170,
        tone: 660,
        forbidden: forbiddenB,
        start: 8,
      })
      // Out-of-range or malformed chunk indices never render anything.
      for (const bad of ['2', '-1', '99999999999999999999', '1.5'])
        assert.equal(
          (await f.request('GET', `playback/${sb.id}/segment/${level}/${bad}.ts`)).status,
          404,
        )
    }
    // The second audio track of the same range: its own tones only.
    const sa2 = await open(f, 'show-e1', a, { audioTrack: 2 })
    assert.equal(sa2.selectedAudio, 2)
    const p2 = await chunks(f, sa2, '180')
    const c2 = await fetchChunk(f, sa2, p2.uris[1])
    await assertChunk(f, c2.path, {
      first: 117,
      end: 180,
      luma: 90,
      tone: 550,
      forbidden: [2500, 1200, 770, 1800],
      start: 8,
    })
    // A cached chunk is still authorized on every request.
    const cached = await fetchChunk(f, sa, p2.uris[0])
    assert.equal(cached.headers.get('X-Lantern-Cache'), 'derived')
    await selectProfile(f.store, f.device, f.guestId)
    assert.equal((await f.request('GET', `playback/${sa.id}/${p2.uris[0]}`)).status, 409)
    await selectProfile(f.store, f.device, f.ownerId)
    // Original media bytes and sidecars are untouched.
    assert.equal(await sha256(f.source.path), f.hashes.source)
    assert.equal(await sha256(f.source.vttPath), f.hashes.vtt)
  },
)

test('a naive whole-file seek is caught by the same decoded checks (negative control)', async (t) => {
  const f = await fixture(t)
  const naive = join(f.root, 'naive.ts')
  const { execFileSync } = await import('node:child_process')
  // What an -ss/-t implementation of range A's last chunk would emit: it runs past the end.
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-ss',
    '9.75',
    '-t',
    '5.75',
    '-i',
    f.source.path,
    '-map',
    '0:v',
    '-map',
    '0:a:0',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    '-f',
    'mpegts',
    '-y',
    naive,
  ])
  await assert.rejects(
    assertChunk(f, naive, {
      first: 117,
      end: 180,
      luma: 90,
      tone: 440,
      forbidden: [2000, 1000, 660, 1500],
      start: 8,
    }),
    assert.AssertionError,
  )
})

test('raw, original, remux, guessed and wrong-identity requests never expose the combined file', async (t) => {
  const f = await fixture(t)
  const { receipt } = await register(f)
  const a = seg(receipt, 'show-e1'),
    b = seg(receipt, 'show-e2')
  for (const [method, headers] of [
    ['GET', {}],
    ['HEAD', {}],
    ['GET', { Range: 'bytes=0-99' }],
    ['GET', { Range: 'bytes=-1' }],
  ] as const) {
    const raw = await f.request(method, `stream/${receipt.fileId}`, undefined, headers)
    assert.equal(raw.status, 404)
    assert.equal(raw.headers.get('Content-Range'), null)
    assert.notEqual(
      raw.headers.get('Content-Length'),
      String(f.store.one('SELECT size FROM combined_episode_sets')!.size),
    )
  }
  const sub = f.store.one('SELECT id FROM subtitles WHERE file_id=?', receipt.fileId)!.id
  assert.equal((await f.request('GET', `subtitles/${sub}`)).status, 404)
  // Legacy playback cannot open it, with or without a guessed range.
  assert.equal((await f.request('POST', 'playback', { fileId: receipt.fileId })).status, 404)
  assert.equal(
    (await f.request('POST', 'playback', { fileId: receipt.fileId, segmentId: a })).status,
    400,
  )
  const body = { episodeId: 'show-e1', fileId: receipt.fileId, segmentId: a }
  for (const [wrong, status] of [
    [{ ...body, segmentId: undefined }, 404],
    [{ ...body, segmentId: null }, 404],
    [{ ...body, segmentId: b }, 404],
    [{ ...body, episodeId: 'show-e2' }, 404],
    [{ ...body, episodeId: 'show-e3' }, 404],
    [{ ...body, fileId: 'file-unknown' }, 404],
    [{ ...body, mode: 'direct' }, 409],
    [{ ...body, mode: 'remux' }, 409],
    // Stream 3 is mov_text: a text track is never burned in (range PGS: range-pgs-captions.test.ts).
    [{ ...body, burnInSubtitleTrack: 3 }, 400],
    [{ ...body, start: 0 }, 400],
    [{ ...body, startTime: 5, end: 9 }, 400],
  ] as const) {
    const result = await f.request('POST', 'media-versions/show/playback', wrong)
    assert.equal(result.status, status, JSON.stringify([wrong, result.data]))
  }
  // A range id never opens an ordinary file either.
  const plain = f.store.one("SELECT id FROM files WHERE episode_id='show-e3'")!.id
  assert.equal(
    (
      await f.request('POST', 'media-versions/show/playback', {
        episodeId: 'show-e3',
        fileId: plain,
        segmentId: a,
      })
    ).status,
    404,
  )
  const session = await f.json<PlaybackSession>('POST', 'media-versions/show/playback', body)
  for (const resource of [
    'original',
    'remux.mp4',
    'segment/144/2.ts',
    'segment/9999/0.ts',
    'level/9999.m3u8',
    'subtitle/1.vtt',
    `sidecar/${'x'.repeat(10)}.vtt`,
  ])
    for (const method of ['GET', 'HEAD'])
      assert.equal(
        (await f.request(method, `playback/${session.id}/${resource}`)).status,
        404,
        `${method} ${resource}`,
      )
  // No DTO carries a raw whole-file URL.
  const title = await f.json<Title>('GET', 'titles/show')
  const e1 = title.episodes.find((e) => e.id === 'show-e1')!
  assert.equal(e1.fileId, null)
  assert.equal(e1.subtitles.length, 0)
  assert.equal(e1.playable?.segmentId, a)
  assert.equal(JSON.stringify(title).includes(`stream/${receipt.fileId}`), false)
  assert.equal(JSON.stringify(session).includes('/api/subtitles/'), false)
  // An age-restricted profile sees nothing; a stale profile header is refused.
  await selectProfile(f.store, f.device, 'child')
  assert.equal((await f.request('POST', 'media-versions/show/playback', body)).status, 404)
  assert.equal((await f.request('GET', 'titles/show')).status, 404)
  assert.equal((await f.request('GET', `playback/${session.id}/level/180.m3u8`)).status, 404)
  await selectProfile(f.store, f.device, f.ownerId)
  assert.equal(
    (
      await f.request('POST', 'media-versions/show/playback', body, {
        'X-Lantern-Profile': f.guestId,
      })
    ).status,
    409,
  )
  // The PGS limitation is explicit and refused before any render.
  assert.equal(session.subtitles.find((s) => s.index === 3)?.supported, true)
})

test('captions are clipped to each range and shifted onto its own clock', async (t) => {
  const f = await fixture(t)
  const { receipt } = await register(f)
  const cues = (text: string) =>
    [
      ...text.matchAll(/(\d\d:\d\d:\d\d\.\d{3}) --> (\d\d:\d\d:\d\d\.\d{3})([^\n]*)\n([^\n]+)/g),
    ].map((m) => [m[1], m[2], m[3].trim(), m[4]])
  const get = async (session: PlaybackSession, url: string) => {
    const result = await f.request('GET', api(url))
    assert.equal(result.status, 200)
    return (result.data as Buffer).toString()
  }
  const sa = await open(f, 'show-e1', seg(receipt, 'show-e1'))
  const embedded = sa.subtitles.find((s) => s.index === 3)!
  assert.deepEqual(cues(await get(sa, embedded.url!)), [
    ['00:00:00.000', '00:00:00.500', '', 'PRE-TO-A'],
    ['00:00:03.000', '00:00:04.000', '', 'A-INSIDE'],
    ['00:00:13.000', '00:00:13.250', '', 'A-TO-GAP'],
  ])
  const srt = sa.sidecars!.find((s) => s.language === 'en')!
  assert.deepEqual(cues(await get(sa, srt.url)), [
    ['00:00:00.000', '00:00:00.500', '', 'SIDE-PRE-TO-A'],
    ['00:00:03.000', '00:00:04.000', '', 'SIDE-A-INSIDE'],
    ['00:00:13.000', '00:00:13.250', '', 'SIDE-A-TO-GAP'],
  ])
  const sb = await open(f, 'show-e2', seg(receipt, 'show-e2'))
  const vtt = sb.sidecars!.find((s) => s.language === 'pt-PT')!
  assert.deepEqual(cues(await get(sb, vtt.url)), [
    ['00:00:00.000', '00:00:00.250', 'line:10% align:start', 'VTT-GAP-TO-B'],
    ['00:00:02.250', '00:00:03.250', 'line:10% align:start', 'VTT-B-INSIDE'],
    ['00:00:09.750', '00:00:10.083', 'line:10% align:start', 'VTT-B-TO-TAIL'],
  ])
  const eb = await get(sb, sb.subtitles.find((s) => s.index === 3)!.url!)
  for (const outside of ['PRE-ONLY', 'GAP-ONLY', 'TAIL-ONLY', 'A-INSIDE'])
    assert.equal(eb.includes(outside), false)
  // A sidecar of the other... changed on disk mid-session is re-validated per request.
  await writeFile(f.source.srtPath, '1\n00:00:01,000 -> broken\nX\n')
  assert.equal(
    (await f.request('GET', api(sb.sidecars!.find((s) => s.language === 'en')!.url))).status,
    409,
  )
})

test('range progress is source-bound, relative and independent per episode, profile and version', async (t) => {
  const f = await fixture(t)
  const { receipt } = await register(f)
  const a = seg(receipt, 'show-e1'),
    b = seg(receipt, 'show-e2')
  const sa = await open(f, 'show-e1', a)
  const save = (body: Record<string, unknown>) =>
    f.request('POST', 'media-versions/show/progress', body)
  const entry = {
    itemId: 'show-e1',
    fileId: receipt.fileId,
    segmentId: a,
    grant: sa.progressGrant,
    position: 6.5,
    duration: 13.25,
    completed: false,
    sessionKey: 'seg-a-session-key-0001',
  }
  // Stop the resources first: a final save still succeeds with the grant.
  assert.equal((await f.request('POST', `playback/${sa.id}/stop`, {})).status, 200)
  assert.equal((await save(entry)).status, 200)
  for (const [wrong, status] of [
    [{ ...entry, grant: undefined }, 409],
    [{ ...entry, grant: 'f'.repeat(48) }, 409],
    [{ ...entry, duration: 30.58 }, 400],
    [{ ...entry, completed: true }, 400],
    [{ ...entry, segmentId: b }, 404],
    [{ ...entry, itemId: 'show-e2' }, 404],
    [{ ...entry, sessionKey: undefined }, 400],
    [{ ...entry, extra: true }, 400],
  ] as const)
    assert.equal((await save(wrong)).status, status, JSON.stringify(wrong))
  // Bare legacy progress for a range-managed item is refused; manual watched stays manual.
  assert.equal(
    (
      await f.request('POST', 'progress/show', {
        itemId: 'show-e1',
        position: 3,
        duration: 13.25,
        completed: false,
      })
    ).status,
    409,
  )
  const sb = await open(f, 'show-e2', b)
  // The same history key cannot record another source.
  assert.equal(
    (
      await save({
        ...entry,
        itemId: 'show-e2',
        segmentId: b,
        grant: sb.progressGrant,
        duration: sb.duration,
        position: 1,
      })
    ).status,
    409,
  )
  assert.equal(
    (
      await save({
        ...entry,
        itemId: 'show-e2',
        segmentId: b,
        grant: sb.progressGrant,
        duration: sb.duration,
        position: 2,
        sessionKey: 'seg-b-session-key-0001',
      })
    ).status,
    200,
  )
  // A grant from another device/profile is refused.
  await selectProfile(f.store, f.device, f.guestId)
  assert.equal((await save({ ...entry, position: 7 })).status, 409)
  await selectProfile(f.store, f.device, f.ownerId)
  const list = (episode: string) =>
    f.json<MediaVersionList>('GET', `media-versions/show?episode=${episode}`)
  const v1 = await list('show-e1'),
    v2 = await list('show-e2')
  assert.deepEqual(
    [
      v1.versions.length,
      v1.versions[0].versionKey,
      v1.versions[0].resume.position,
      v1.versions[0].resume.basis,
    ],
    [1, `segment:${a}`, 6.5, 'version'],
  )
  assert.equal(v1.defaultFileId, null)
  assert.equal(v1.selectedVersionKey, `segment:${a}`)
  assert.deepEqual([v2.versions[0].resume.position, v2.versions[0].duration], [2, 121 / 12])
  // Ordinary item progress and history are episode-relative; nothing for the whole file.
  const progress = f.store.all(
    'SELECT item_id,position,duration FROM progress WHERE profile_id=? ORDER BY item_id',
    f.ownerId,
  )
  assert.deepEqual(
    progress.map((r) => [r.item_id, r.position, r.duration]),
    [
      ['show-e1', 6.5, 13.25],
      ['show-e2', 2, 121 / 12],
    ],
  )
  assert.equal(f.count(`media_version_progress WHERE file_id='${receipt.fileId}'`), 0)
  assert.equal(f.count('episode_segment_viewings'), 2)
  assert.throws(() => f.store.run('DELETE FROM episode_segment_viewings'), /immutable/)
  // Completion at the relative end replays from zero; next-up follows native order.
  const end = await open(f, 'show-e1', a)
  assert.equal(
    (
      await save({
        ...entry,
        grant: end.progressGrant,
        position: 13.25,
        completed: true,
        sessionKey: 'seg-a-session-key-0002',
      })
    ).status,
    200,
  )
  const title = await f.json<Title>('GET', 'titles/show')
  assert.equal(title.episodes.find((e) => e.id === 'show-e1')!.completed, true)
  assert.equal(title.playEpisodeId, 'show-e2')
  assert.equal(title.playable?.segmentId, b)
  assert.equal((await list('show-e1')).versions[0].resume.completed, true)
  // Manual watched toggles still work as manual history.
  assert.equal(
    (await f.request('POST', 'watched/show', { watched: false, episodeId: 'show-e1' })).status,
    200,
  )
  const manual = await list('show-e1')
  assert.equal(manual.versions[0].resume.basis, 'none')
})
