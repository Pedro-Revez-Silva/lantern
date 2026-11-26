/**
 * Writes real production-handler replies for DVB (dvb_subtitle) burn-in
 * (docs/dvb-bitmap-captions.md) into `app/src/test/resources/contract/dvb-*.json`
 * and `range-dvb-*.json` for the Android JVM tests. Generated media only: a
 * 16:9 PAL whole file and a reviewed range registered through browse →
 * review → confirm. Ids, URLs and grants are real values from a throwaway
 * store. No device token, cookie, password or PIN is written (asserted).
 *
 *   cd <owned scratch> && node --experimental-strip-types <repo>/clients/android/fixtures/dvb-samples.mts
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..', '..', '..')
const { dvdHarness } = await import(join(repo, 'tests/helpers/dvd-harness.ts'))
const { dvbClientMedia } = await import(join(repo, 'tests/helpers/dvb-clients.ts'))
const { dvbRangeSource } = await import(join(repo, 'tests/helpers/dvb-media.ts'))
const { combinedFixture } = await import(join(repo, 'tests/helpers/combined-episodes.ts'))
const { INTEGER, registerRanges } = await import(join(repo, 'tests/helpers/range-pgs.ts'))

const cleanups: (() => Promise<void> | void)[] = []
const context = { after: (fn: () => Promise<void> | void) => cleanups.push(fn) } as never
const samples: Record<string, unknown> = {}
const secrets: string[] = []
try {
  // Whole file: 3 DVB (English), 4 DVB (por), 5 SubRip.
  const h = await dvdHarness(context)
  secrets.push(h.first.raw)
  const { a } = await dvbClientMedia(join(h.media, 'film'))
  h.file('film-dvb', a, 'film', null, '576p')
  const reply = async (r: Response) => ({ status: r.status, data: await r.json() })
  const stop = (s: { id: string }) => h.call(`playback/${s.id}/stop`, 'POST', {})
  samples['dvb-versions'] = (await reply(await h.call('media-versions/film'))).data
  const open = async (extra: Record<string, unknown>) =>
    reply(await h.start('film-dvb', { mode: 'auto', cap: null, startTime: 3, ...extra }))
  const offer = (await open({})).data
  samples['dvb-offer'] = offer
  await stop(offer)
  const all = (await open({ burnInSubtitleTrack: 3 })).data
  samples['dvb-all'] = all
  samples['dvb-all-owned'] = (
    await reply(await h.call(`playback/${all.id}/ownership`, 'POST', {}))
  ).data
  await stop(all)
  const forced = await open({ burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced-only' })
  if (forced.status !== 409) throw new Error(`expected a refusal, got ${forced.status}`)
  samples['dvb-refused-forced'] = { status: forced.status, body: forced.data }

  // Reviewed range with one DVB track.
  const f = await combinedFixture(context)
  secrets.push(f.raw)
  const box = { region: 1, x: 20, y: 80, width: 60, height: 20, color: 'red' }
  const source = await dvbRangeSource(join(f.media, 'Show'), INTEGER, [
    [
      { frame: 30, boxes: [box] },
      { frame: 60, boxes: [] },
      { frame: 230, boxes: [box] },
      { frame: 250, boxes: [] },
    ],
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
  const [track] = source.pgs
  samples['range-dvb-versions'] = await f.json('GET', 'media-versions/show?episode=show-e1')
  const rangeOffer = (await range('show-e1')).data
  samples['range-dvb-offer'] = rangeOffer
  await f.json('POST', `playback/${rangeOffer.id}/stop`, {})
  const rangeAll = (await range('show-e1', { burnInSubtitleTrack: track })).data
  samples['range-dvb-all'] = rangeAll
  await f.json('POST', `playback/${rangeAll.id}/stop`, {})
  const rangeForced = await range('show-e2', {
    burnInSubtitleTrack: track,
    burnInSubtitleMode: 'forced-only',
  })
  if (rangeForced.status !== 409) throw new Error(`expected a refusal, got ${rangeForced.status}`)
  samples['range-dvb-refused-forced'] = { status: rangeForced.status, body: rangeForced.data }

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
