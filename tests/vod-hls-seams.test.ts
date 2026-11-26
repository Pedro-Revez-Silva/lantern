import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { PlaybackSession } from '../src/lib/types.ts'
import { dvdHarness } from './helpers/dvd-harness.ts'
import {
  AAC_FRAME,
  FLASH_AT,
  FLASH_PERIOD,
  SEGMENT_PTS_OFFSET,
  audioOnsets,
  dominantFrequency,
  playlistChunks,
  seamSource,
  sourceMarks,
  segmentPackets,
  videoFlashes,
  type SeamSource,
} from './helpers/vod-hls-seams.ts'

const SAMPLE = 1 / 48000
const EPSILON = 0.0005

type Harness = Awaited<ReturnType<typeof dvdHarness>>

async function auto(h: Harness, fileId: string, audioTrack: number) {
  const offer = await h.open(fileId, { mode: 'auto', audioTrack })
  const response = await h.call(`playback/${offer.id}/ownership`, 'POST', {})
  assert.equal(response.status, 200, await response.clone().text())
  return (await response.json()) as PlaybackSession
}

async function seams(
  h: Harness,
  name: string,
  source: SeamSource,
  audioTrack: number,
  order: 'forward' | 'resume' = 'forward',
) {
  const path = seamSource(join(h.media, `${name}.mkv`), source)
  h.file(name, path)
  const session = await auto(h, name, audioTrack)
  const playlist = await (await h.resource(session, 'level/240.m3u8')).text()
  const chunks = playlistChunks(playlist)
  const total = chunks.at(-1)!.end
  assert.ok(Math.abs(total - source.seconds) < 0.1, `advertised ${total}s for ${source.seconds}s`)
  const marks = sourceMarks(path, audioTrack, h.root)
  const indexes = chunks.map((_, i) => i)
  if (order === 'resume') indexes.push(...indexes.splice(0, Math.floor(chunks.length / 2)))
  const bodies = new Map<number, Buffer>()
  for (const index of indexes) bodies.set(index, (await h.segment(session, 240, index)).body)
  const [numerator, denominator = '1'] = source.rate.split('/')
  const fps = Number(numerator) / Number(denominator)
  const flashes: number[] = [],
    onsets: number[] = []
  const tones: number[] = []
  chunks.forEach((chunk, index) => {
    const body = bodies.get(index)!
    const { audio, video } = segmentPackets(body)
    const start = chunk.start + SEGMENT_PTS_OFFSET,
      end = chunk.end + SEGMENT_PTS_OFFSET
    const last = index === chunks.length - 1
    const audioStart = audio[0].pts,
      audioEnd = Math.max(...audio.map((p) => p.pts + p.duration))
    assert.ok(
      audioStart >= start - AAC_FRAME - EPSILON && audioStart <= start + EPSILON,
      `${name} segment ${index}: audio starts at ${audioStart.toFixed(6)} for [${start.toFixed(3)}, ${end.toFixed(3)})`,
    )
    if (!last)
      assert.ok(
        audioEnd <= end + EPSILON && audioEnd >= end - SAMPLE - EPSILON,
        `${name} segment ${index}: audio ends at ${audioEnd.toFixed(6)}, overlapping or short of the next segment at ${end.toFixed(3)}`,
      )
    else
      assert.ok(
        audioEnd >= end - SAMPLE - EPSILON && audioEnd <= end + AAC_FRAME + EPSILON,
        `${name} final segment: audio ends at ${audioEnd.toFixed(6)} for ${end.toFixed(3)}`,
      )
    assert.ok(
      video[0].pts >= start - EPSILON && video[0].pts < start + 1 / fps + EPSILON,
      `${name} segment ${index}: first picture at ${video[0].pts} for ${start}`,
    )
    flashes.push(...videoFlashes(body, h.root))
    onsets.push(...audioOnsets(body, audioStart))
    const tone = dominantFrequency(body)
    if (tone) tones.push(tone)
  })
  assert.equal(marks.flashes.length, Math.ceil((source.seconds - FLASH_AT) / FLASH_PERIOD))
  assert.equal(flashes.length, marks.flashes.length, `${name}: flashes ${flashes.join(',')}`)
  assert.equal(onsets.length, marks.onsets.length, `${name}: onsets ${onsets.join(',')}`)
  marks.flashes.forEach((at, i) => {
    assert.ok(
      Math.abs(flashes[i] - (at + SEGMENT_PTS_OFFSET)) <= 1 / fps / 2,
      `${name}: picture ${i} at ${flashes[i]} for source ${at}`,
    )
    assert.ok(
      Math.abs(onsets[i] - (marks.onsets[i] + SEGMENT_PTS_OFFSET)) <= 0.002,
      `${name}: audio onset ${i} at ${onsets[i]} for source ${marks.onsets[i]}`,
    )
    assert.ok(
      Math.abs(onsets[i] - flashes[i] - (marks.onsets[i] - at)) <= 0.002,
      `${name}: A/V offset ${i} changed`,
    )
  })
  const wanted =
    audioTrack === 1 ? (source.tones ?? [1000, 2000])[0] : (source.tones ?? [1000, 2000])[1]
  for (const tone of tones)
    assert.ok(Math.abs(tone - wanted) < wanted * 0.05, `${name}: tone ${tone}`)
  return { chunks, bodies }
}

test('whole-file Auto audio tiles every 8 s chunk boundary for a 44.1 kHz MPEG-2/MP2 source', async (t) => {
  const h = await dvdHarness(t)
  const { chunks } = await seams(h, 'mp2-44k', { seconds: 40, rate: '24', sampleRate: 44100 }, 1)
  assert.ok(chunks.length >= 5)
})

test('the second audio track, 48 kHz audio, 25 fps and a short tail keep the same seams', async (t) => {
  const h = await dvdHarness(t)
  const { chunks } = await seams(
    h,
    'mp2-48k-tail',
    { seconds: 37, rate: '25', sampleRate: 48000 },
    2,
  )
  assert.equal(chunks.length, 5)
  assert.ok(Math.abs(chunks.at(-1)!.duration - 5) < 0.1)
})

test('29.97 fps at 44.1 kHz requested from the middle first keeps the same seams', async (t) => {
  const h = await dvdHarness(t)
  await seams(h, 'mp2-ntsc', { seconds: 33.5, rate: '30000/1001', sampleRate: 44100 }, 1, 'resume')
})
