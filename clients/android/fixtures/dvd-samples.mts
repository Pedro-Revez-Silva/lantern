/**
 * Writes real production-handler replies for DVD (dvd_subtitle) burn-in
 * (docs/dvd-bitmap-captions.md) into `app/src/test/resources/contract/dvd-*.json`
 * and `range-dvd-*.json` for the Android JVM tests. Generated media only: a
 * 16:9 NTSC whole file and a reviewed range registered through browse →
 * review → confirm. Ids, URLs and grants are real values from a throwaway
 * store. No device token, cookie, password or PIN is written (asserted).
 *
 *   cd <owned scratch> && node --experimental-strip-types <repo>/clients/android/fixtures/dvd-samples.mts
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..', '..', '..')
const { dvdHarness } = await import(join(repo, 'tests/helpers/dvd-harness.ts'))
const { dvdVideo } = await import(join(repo, 'tests/helpers/dvd-fixture.ts'))
const { WEB_DVD_TRACKS } = await import(join(repo, 'tests/helpers/dvd-clients.ts'))
const { encodeSup } = await import(join(repo, 'tests/helpers/pgs-fixture.ts'))
const { combinedFixture } = await import(join(repo, 'tests/helpers/combined-episodes.ts'))
const { INTEGER, registerRanges } = await import(join(repo, 'tests/helpers/range-pgs.ts'))
const { DVD_INTEGER_TRACK, DVD_INTEGER_TRACK_2, dvdRangeSource } = await import(
  join(repo, 'tests/helpers/range-dvd.ts')
)

const cleanups: (() => Promise<void> | void)[] = []
const context = { after: (fn: () => Promise<void> | void) => cleanups.push(fn) } as never
const samples: Record<string, unknown> = {}
const secrets: string[] = []
try {
  // Whole file: 3 DVD (forced units), 4 DVD (none forced), 5 PGS (non-square: unavailable), 6 SubRip.
  const h = await dvdHarness(context)
  secrets.push(h.first.raw)
  const path = await dvdVideo(join(h.media, 'film', 'dvd.mkv'), {
    seconds: 16,
    sar: '32:27',
    text: true,
    tracks: WEB_DVD_TRACKS,
    pgs: encodeSup(
      [
        {
          at: 1,
          state: 'epoch',
          palette: [[1, 63, 240, 102, 255]],
          define: [{ id: 1, width: 40, height: 20, color: 1 }],
          show: [{ id: 1, x: 10, y: 400 }],
        },
      ],
      { width: 720, height: 480 },
    ),
  })
  h.file('film-dvd', path)
  const reply = async (r: Response) => ({ status: r.status, data: await r.json() })
  const stop = (s: { id: string }) => h.call(`playback/${s.id}/stop`, 'POST', {})
  samples['dvd-versions'] = (await reply(await h.call('media-versions/film'))).data
  const open = async (extra: Record<string, unknown>) =>
    reply(await h.start('film-dvd', { mode: 'auto', cap: null, startTime: 3, ...extra }))
  const offer = (await open({})).data
  samples['dvd-offer'] = offer
  await stop(offer)
  const all = (await open({ burnInSubtitleTrack: 3 })).data
  samples['dvd-all'] = all
  samples['dvd-all-owned'] = (
    await reply(await h.call(`playback/${all.id}/ownership`, 'POST', {}))
  ).data
  await stop(all)
  const forced = (await open({ burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced-only' })).data
  samples['dvd-forced'] = forced
  await stop(forced)
  const empty = await open({ burnInSubtitleTrack: 4, burnInSubtitleMode: 'forced-only' })
  if (empty.status !== 409) throw new Error(`expected a refusal, got ${empty.status}`)
  samples['dvd-refused-forced-empty'] = { status: empty.status, body: empty.data }

  // Reviewed range: track 2 marks forced units only outside episode 2.
  const f = await combinedFixture(context)
  secrets.push(f.raw)
  const source = await dvdRangeSource(join(f.media, 'Show'), INTEGER, [
    DVD_INTEGER_TRACK,
    DVD_INTEGER_TRACK_2,
  ])
  const { receipt } = await registerRanges(f, source)
  const segment = (episodeId: string) =>
    receipt.segments.find((s: { episodeId: string }) => s.episodeId === episodeId).segmentId
  const range = (episodeId: string, extra: Record<string, unknown> = {}) =>
    f.request('POST', 'media-versions/show/playback', {
      episodeId,
      fileId: receipt.fileId,
      segmentId: segment(episodeId),
      mode: 'auto',
      cap: null,
      startTime: 4,
      ...extra,
    })
  const [track, track2] = source.pgs
  samples['range-dvd-versions'] = await f.json('GET', 'media-versions/show?episode=show-e1')
  const rangeOffer = (await range('show-e1')).data
  samples['range-dvd-offer'] = rangeOffer
  await f.json('POST', `playback/${rangeOffer.id}/stop`, {})
  const rangeAll = (await range('show-e1', { burnInSubtitleTrack: track })).data
  samples['range-dvd-all'] = rangeAll
  await f.json('POST', `playback/${rangeAll.id}/stop`, {})
  const rangeForced = (
    await range('show-e1', { burnInSubtitleTrack: track, burnInSubtitleMode: 'forced-only' })
  ).data
  samples['range-dvd-forced'] = rangeForced
  await f.json('POST', `playback/${rangeForced.id}/stop`, {})
  const rangeEmpty = await range('show-e2', {
    burnInSubtitleTrack: track2,
    burnInSubtitleMode: 'forced-only',
  })
  if (rangeEmpty.status !== 409) throw new Error(`expected a refusal, got ${rangeEmpty.status}`)
  samples['range-dvd-refused-forced-empty'] = { status: rangeEmpty.status, body: rangeEmpty.data }

  const target = resolve(import.meta.dirname, '..', 'app/src/test/resources/contract')
  await mkdir(target, { recursive: true })
  for (const [name, value] of Object.entries(samples)) {
    const text = JSON.stringify(value, null, 2)
    if (secrets.some((s) => text.includes(s)) || /LanternDevice|LanternPair|password/i.test(text))
      throw new Error(`secret in ${name}`)
    await writeFile(join(target, `${name}.json`), text + '\n')
  }
} finally {
  for (const fn of cleanups.reverse()) await fn()
}
console.log(JSON.stringify({ written: Object.keys(samples), scratchRemoved: true }))
