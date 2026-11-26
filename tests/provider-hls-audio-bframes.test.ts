import { test } from 'node:test'
import assert from 'node:assert/strict'
import { audioFixture, encodeAudioRenditions } from './helpers/provider-hls-audio.ts'
import { aacUnits, withFile } from './helpers/provider-fmp4.ts'
import { frameIds, run } from './helpers/provider-hls-timeshift.ts'

const urls = (text: string) => text.split('\n').filter((line) => line.startsWith('/api/'))
async function stamps(bytes: Buffer, stream: string): Promise<number[]> {
  return withFile('timestamps.ts', bytes, async (file) => {
    const { stdout, stderr } = await run('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      stream,
      '-show_packets',
      '-show_entries',
      'packet=pts',
      '-of',
      'json',
      file,
    ])
    assert.equal(stderr, '')
    return JSON.parse(stdout).packets.map((p: { pts: number }) => p.pts)
  })
}
test('reordered provider pictures and both external audio tracks share the exact presentation interval', async (t) => {
  const media = await encodeAudioRenditions(14, { bframes: 2 })
  const f = await audioFixture(t, media, { lookahead: true })
  for (let n = 0; n <= 8; n++) await f.advance(n)
  const view = await f.json(`tv/timeshift/${f.lease.id}`, 'POST', { oldest: true })
  assert.equal(view.presentationDelay, 0.08)
  const master = await (await f.get(view.streamUrl)).text()
  const audio = [...master.matchAll(/URI="([^"\n]+)"/g)].map((m) => m[1])
  const captured: Buffer[][] = []
  for (const path of [urls(master)[0], ...audio]) {
    const list = urls(await (await f.get(path)).text()),
      chunks: Buffer[] = []
    assert.equal(list.length, 8)
    for (const path of list) {
      const response = await f.get(path)
      assert.equal(response.status, 200)
      chunks.push(Buffer.from(await response.arrayBuffer()))
    }
    captured.push(chunks)
  }
  await f.finish()
  const first = Math.min(...(await stamps(media.video.segments[0], 'v')))
  const end = first + view.end * 90000
  for (const [n, bytes] of captured[0].entries())
    await withFile('pictures.ts', bytes, async (file) => {
      assert.deepEqual(
        await frameIds(file),
        Array.from({ length: 25 }, (_, k) => n * 25 + k),
      )
    })
  for (let track = 0; track < 2; track++) {
    const expected: { pts: number; hash: string }[] = []
    for (const bytes of media.audio[track].segments.slice(0, 10)) {
      const times = await stamps(bytes, 'a'),
        hashes = await withFile('source.ts', bytes, aacUnits)
      assert.equal(times.length, hashes.length)
      expected.push(
        ...times
          .map((pts, i) => ({ pts, hash: hashes[i] }))
          .filter((p) => p.pts >= first && p.pts < end),
      )
    }
    const actual: { pts: number; hash: string }[] = []
    for (const bytes of captured[track + 1]) {
      assert.deepEqual(await stamps(bytes, 'v'), [])
      const times = await stamps(bytes, 'a'),
        hashes = await withFile('served.ts', bytes, aacUnits)
      assert.equal(times.length, hashes.length)
      actual.push(...times.map((pts, i) => ({ pts, hash: hashes[i] })))
    }
    assert.deepEqual(actual, expected, 'every presentation-aligned AAC frame appears exactly once')
  }
})
