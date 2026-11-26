/**
 * Writes real Lantern contract replies for the Android JVM tests:
 * `app/src/test/resources/contract/*.json`. Every reply comes from the
 * production `handleRequest` over SQLite with generated media; session ids,
 * URLs and grants are real values from a throwaway store. No device token,
 * cookie, password or PIN is written (asserted before saving).
 *
 *   cd <owned scratch> && node --experimental-strip-types <repo>/clients/android/fixtures/contract-samples.mts
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..', '..', '..')
const { combinedFixture, register } = await import(join(repo, 'tests/helpers/combined-episodes.ts'))
const { versionVideo } = await import(join(repo, 'tests/helpers/media-versions.ts'))
const { pgsVideo, pgsForcedTrack, PGS_TRACK_B } = await import(
  join(repo, 'tests/helpers/pgs-fixture.ts')
)

const cleanups: (() => Promise<void> | void)[] = []
const samples: Record<string, unknown> = {}
try {
  const f = await combinedFixture({
    after: (fn: () => Promise<void> | void) => cleanups.push(fn),
  } as never)
  const { receipt } = await register(f)
  const { store } = f
  const film = await versionVideo(join(f.media, 'Films', 'film.mp4'), {
    seconds: 20,
    size: '640x360',
    audio: ['eng', 'por'],
  })
  const pgs = await pgsVideo(join(f.media, 'Films', 'pgs.mkv'), {
    seconds: 40,
    tracks: [pgsForcedTrack('mixed'), PGS_TRACK_B],
  })
  store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('film','Film','movie',2026,6),('pgs','Pgs','movie',2026,6)",
  )
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-a','film',?,'video/mp4',20,'360p'),('pgs-a','pgs',?,'video/x-matroska',40,'360p')",
    film,
    pgs,
  )
  const offered = await f.json('POST', 'media-versions/film/playback', {
    episodeId: null,
    fileId: 'film-a',
    mode: 'auto',
    cap: null,
    startTime: 3,
  })
  samples['session-offered'] = offered
  const evidence = {
    contract: 'lantern-vod-capabilities-1',
    source: 'not-checked',
    reason: 'no-api',
    levels: offered.capabilities.levels.map((l: { id: string }) => ({
      id: l.id,
      decode: 'unknown',
      smooth: null,
    })),
  }
  samples['evidence-not-checked'] = evidence
  samples['session-negotiated'] = await f.json(
    'POST',
    `playback/${offered.id}/capabilities`,
    evidence,
  )
  // Source ownership (docs/playback-ownership.md): confirm the negotiated session, renew once.
  samples['session-owned'] = await f.json('POST', `playback/${offered.id}/ownership`, {})
  samples['session-owned-repeat'] = await f.json('POST', `playback/${offered.id}/ownership`, {})
  samples['session-heartbeat'] = await f.json('POST', `playback/${offered.id}/heartbeat`, {})
  await f.json('POST', `playback/${offered.id}/stop`, {})
  samples['refused-heartbeat-after-stop'] = await f
    .request('POST', `playback/${offered.id}/heartbeat`, {})
    .then((r: { status: number; data: unknown }) => ({ status: r.status, body: r.data }))
  const capped = await f.json('POST', 'media-versions/film/playback', {
    episodeId: null,
    fileId: 'film-a',
    mode: 'auto',
    cap: 240,
    startTime: 0,
    audioTrack: 1,
  })
  samples['session-capped-audio'] = capped
  await f.json('POST', `playback/${capped.id}/stop`, {})
  const direct = await f.json('POST', 'media-versions/film/playback', {
    episodeId: null,
    fileId: 'film-a',
    mode: 'direct',
    cap: null,
    startTime: 5,
  })
  samples['session-direct'] = direct
  await f.json('POST', `playback/${direct.id}/stop`, {})
  const plain = await f.json('POST', 'media-versions/pgs/playback', {
    episodeId: null,
    fileId: 'pgs-a',
    mode: 'auto',
    cap: null,
    startTime: 0,
  })
  samples['session-bitmap-offer'] = plain
  await f.json('POST', `playback/${plain.id}/stop`, {})
  const bitmap = plain.subtitles.find(
    (t: { burnIn?: { available: boolean } }) => t.burnIn?.available,
  )
  const forced = await f.json('POST', 'media-versions/pgs/playback', {
    episodeId: null,
    fileId: 'pgs-a',
    mode: 'auto',
    cap: null,
    startTime: 0,
    burnInSubtitleTrack: bitmap.index,
    burnInSubtitleMode: 'forced-only',
  })
  samples['session-burn-forced'] = forced
  samples['session-burn-forced-owned'] = await f.json('POST', `playback/${forced.id}/ownership`, {})
  await f.json('POST', `playback/${forced.id}/stop`, {})
  const segment = receipt.segments.find((s: { episodeId: string }) => s.episodeId === 'show-e2')
  const range = await f.json('POST', 'media-versions/show/playback', {
    episodeId: 'show-e2',
    fileId: receipt.fileId,
    segmentId: segment.segmentId,
    mode: 'auto',
    cap: null,
    startTime: 2,
  })
  samples['session-range'] = range
  samples['session-range-owned'] = await f.json('POST', `playback/${range.id}/ownership`, {})
  await f.json('POST', `playback/${range.id}/stop`, {})
  samples['versions-film'] = await f.json('GET', 'media-versions/film')
  samples['versions-range'] = await f.json('GET', 'media-versions/show?episode=show-e1')
  samples['title-series'] = await f.json('GET', 'titles/show')
  samples['title-film'] = await f.json('GET', 'titles/film')
  samples['catalogue'] = await f.json('GET', 'catalogue')
  samples['bootstrap'] = await f.json('GET', 'bootstrap')

  const target = resolve(import.meta.dirname, '..', 'app/src/test/resources/contract')
  await mkdir(target, { recursive: true })
  for (const [name, value] of Object.entries(samples)) {
    const text = JSON.stringify(value, null, 2)
    if (text.includes(f.raw) || /LanternDevice|LanternPair|password/i.test(text))
      throw new Error(`secret in ${name}`)
    await writeFile(join(target, `${name}.json`), text + '\n')
  }
} finally {
  for (const fn of cleanups.reverse()) await fn()
}
console.log(JSON.stringify({ written: Object.keys(samples), scratchRemoved: true }))
