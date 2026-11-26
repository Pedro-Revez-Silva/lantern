/** A muxed AVI timestamp gap needs a held picture, not a collapsed clock. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dvdHarness } from './helpers/dvd-harness.ts'
import { command, frameIds, frameTimes, partsVideo, sha } from './helpers/episode-parts.ts'
import type { PlaybackSession } from '../src/lib/types.ts'

test('MPEG-4/MP3 AVI preserves its actual picture timestamps across a gap and the audio tail', async (t) => {
  const h = await dvdHarness(t, { database: 'file', concurrency: 1 }),
    seed = join(h.media, 'seed.mkv'),
    path = join(h.media, 'clock.avi')
  await partsVideo(seed, { frames: 20, rate: '10', base: 0, size: '320x240', tail: 10.013 })
  await command('ffmpeg', [
    '-v',
    'error',
    '-i',
    seed,
    '-map',
    '0:v',
    '-map',
    '0:a',
    '-c:v',
    'mpeg4',
    '-q:v',
    '2',
    '-bf',
    '0',
    '-g',
    '12',
    '-c:a',
    'libmp3lame',
    path,
  ])
  const source = JSON.parse(
    await command('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_frames',
      '-show_entries',
      'frame=best_effort_timestamp_time',
      '-of',
      'json',
      path,
    ]),
  ) as { frames: { best_effort_timestamp_time: string }[] }
  const pictures = await frameIds(path),
    times = source.frames.map((f) => Math.round(Number(f.best_effort_timestamp_time) * 90000))
  assert.deepEqual(
    pictures,
    Array.from({ length: 20 }, (_, n) => n),
  )
  assert.deepEqual(times.slice(0, 3), [0, 18000, 27000], 'the muxed source has a real 100 ms hole')
  assert.equal(times.at(-1), 180000)
  h.file('avi-clock', path)
  const hash = sha(await readFile(path)),
    history = JSON.stringify(h.store.all('SELECT * FROM progress')),
    offer = await h.open('avi-clock', { mode: 'auto' }),
    owned = await h.call(`playback/${offer.id}/ownership`, 'POST', {})
  assert.equal(owned.status, 200, await owned.clone().text())
  const session = (await owned.json()) as PlaybackSession,
    manifest = await h.resource(session, 'level/240.m3u8'),
    count = ((await manifest.text()).match(/#EXTINF:/g) ?? []).length,
    decoded = new Map<number, number[]>()
  assert.equal(session.frameRate, 10)
  assert.equal(count, 2)
  for (let index = count - 1; index >= 0; index--) {
    const response = await h.resource(session, `segment/240/${index}.ts`)
    assert.equal(response.status, 200, await response.clone().text())
    const cut = join(h.root, `cut-${index}.ts`)
    await writeFile(cut, Buffer.from(await response.arrayBuffer()))
    const outputTimes = await frameTimes(cut),
      outputPictures = await frameIds(cut)
    const globalTimes = outputTimes.map((at) => at - 126000)
    assert.deepEqual(
      globalTimes,
      Array.from({ length: outputTimes.length }, (_, n) => index * 720000 + n * 9000),
    )
    const expected = globalTimes.map((at) => {
      let last = times.length - 1
      while (last >= 0 && times[last] > at) last--
      assert.ok(last >= 0)
      return pictures[last]
    })
    assert.deepEqual(
      outputPictures,
      expected,
      'every picture follows the source clock, including held frames',
    )
    decoded.set(index, outputPictures)
  }
  const actual = [...decoded.get(0)!, ...decoded.get(1)!]
  assert.deepEqual(
    actual.slice(0, 21),
    [0, ...pictures],
    'the source gap holds frame 0 before frame 1 at 200 ms',
  )
  assert.ok(actual.slice(21).every((id) => id === 19))
  assert.equal(sha(await readFile(path)), hash)
  assert.equal(JSON.stringify(h.store.all('SELECT * FROM progress')), history)
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})
