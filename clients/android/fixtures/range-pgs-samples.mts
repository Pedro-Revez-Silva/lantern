/**
 * Writes real production-handler replies for PGS captions on reviewed episode
 * ranges (docs/range-pgs-captions.md) into
 * `app/src/test/resources/contract/range-pgs-*.json` for the Android JVM tests.
 * Generated media only; the range is registered through browse → review →
 * confirm. Session ids, URLs and grants are real values from a throwaway store.
 * No device token, cookie, password or PIN is written (asserted before saving).
 *
 *   cd <owned scratch> && node --experimental-strip-types <repo>/clients/android/fixtures/range-pgs-samples.mts
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..', '..', '..')
const { combinedFixture } = await import(join(repo, 'tests/helpers/combined-episodes.ts'))
const { INTEGER, INTEGER_TRACK, INTEGER_TRACK_2, rangeSource, registerRanges } = await import(
  join(repo, 'tests/helpers/range-pgs.ts')
)

const cleanups: (() => Promise<void> | void)[] = []
const samples: Record<string, unknown> = {}
try {
  const f = await combinedFixture({
    after: (fn: () => Promise<void> | void) => cleanups.push(fn),
  } as never)
  const source = await rangeSource(join(f.media, 'Show'), INTEGER, [INTEGER_TRACK, INTEGER_TRACK_2])
  const { receipt } = await registerRanges(f, source)
  const segment = (episodeId: string) =>
    receipt.segments.find((s: { episodeId: string }) => s.episodeId === episodeId).segmentId
  const open = (episodeId: string, extra: Record<string, unknown> = {}) =>
    f.request('POST', 'media-versions/show/playback', {
      episodeId,
      fileId: receipt.fileId,
      segmentId: segment(episodeId),
      mode: 'auto',
      cap: null,
      startTime: 4,
      ...extra,
    })
  const stop = (session: { id: string }) => f.json('POST', `playback/${session.id}/stop`, {})
  const [track, track2] = source.pgs
  samples['range-pgs-versions'] = await f.json('GET', 'media-versions/show?episode=show-e1')
  const offer = (await open('show-e1')).data
  samples['range-pgs-offer'] = offer
  await stop(offer)
  const all = (await open('show-e1', { burnInSubtitleTrack: track })).data
  samples['range-pgs-all'] = all
  samples['range-pgs-all-owned'] = await f.json('POST', `playback/${all.id}/ownership`, {})
  await stop(all)
  const forced = (
    await open('show-e1', { burnInSubtitleTrack: track, burnInSubtitleMode: 'forced-only' })
  ).data
  samples['range-pgs-forced'] = forced
  await stop(forced)
  // Track 2 marks forced captions only outside episode 2: refused before anything opens.
  const empty = await open('show-e2', {
    burnInSubtitleTrack: track2,
    burnInSubtitleMode: 'forced-only',
  })
  if (empty.status !== 409) throw new Error(`expected a refusal, got ${empty.status}`)
  samples['range-pgs-refused-forced-empty'] = { status: empty.status, body: empty.data }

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
