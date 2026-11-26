/** Exact cue membership on the real whole-file Auto output grid. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { burnInFilter, type ChunkOverlay } from '../src/server/pgs-captions.ts'
import { wholeVodVideoFilters } from '../src/server/vod-clock.ts'

test('bitmap transitions use the actual 90 kHz output frames, including ties, phases and later cuts', () => {
  for (const [num, den] of [
    [24, 1],
    [24000, 1001],
    [60000, 1001],
  ]) {
    const fps = num / den
    for (const phase of [-1920, 0, 7200])
      for (const start of [0, 8]) {
        const stamp = (k: number) => Math.round((k * 90000 * den) / num) + phase,
          first = Math.max(0, Math.ceil(((start * 90000 - phase - 0.5) * num) / (90000 * den))),
          k = first + 7,
          from = stamp(k),
          to = stamp(k + 11),
          intervals = [-1, 0, 1].map((delta) => [from + delta, to + delta]),
          overlays: ChunkOverlay[] = intervals.map(([a, b], i) => ({
            from: a / 90000 - start,
            to: b / 90000 - start,
            x: 2 + i * 4,
            y: 4,
            width: 2,
            height: 2,
            row: 0,
          })),
          graph = burnInFilter(0, overlays, ['format=gray'], { phase, fps, start }, [
            // Give the generated first picture the source clock's phase.
            'settb=1/90000',
            `setpts=PTS+(${phase})`,
            ...wholeVodVideoFilters({ phase, end: 30 * 90000, slack: 0 }, fps, start, 8, 0),
          ]),
          image = Buffer.from([
            ...Array(4).fill(235),
            ...Array(8).fill(128),
            ...Array(4).fill(255),
          ]),
          result = spawnSync(
            'ffmpeg',
            [
              '-v',
              'error',
              '-filter_complex_threads',
              '1',
              '-f',
              'lavfi',
              '-i',
              `color=black:s=16x16:r=${num}/${den}:d=${start + 9}`,
              '-f',
              'rawvideo',
              '-pixel_format',
              'yuva444p',
              '-video_size',
              '2x2',
              '-framerate',
              '1',
              '-i',
              'pipe:0',
              '-filter_complex',
              graph,
              '-map',
              '[v]',
              '-fps_mode',
              'passthrough',
              '-f',
              'rawvideo',
              'pipe:1',
            ],
            { input: image, maxBuffer: 4 * 1048576 },
          )
        assert.equal(result.status, 0, String(result.stderr))
        const ticks: number[] = []
        for (let n = first; stamp(n) < (start + 8) * 90000; n++) ticks.push(stamp(n))
        assert.equal(
          result.stdout.length,
          ticks.length * 256,
          `${num}/${den}, phase ${phase}, cut ${start}: frame count`,
        )
        for (let f = 0; f < ticks.length; f++)
          intervals.forEach(([a, b], i) =>
            assert.equal(
              result.stdout[f * 256 + 4 * 16 + 2 + i * 4] > 150,
              ticks[f] >= a && ticks[f] < b,
              `${num}/${den}, phase ${phase}, cut ${start}, frame ${f}, delta ${i - 1}: ${ticks[f]} in [${a},${b})`,
            ),
          )
      }
  }
})
