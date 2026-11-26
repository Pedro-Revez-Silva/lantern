import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  combinedFixture,
  register,
  seg,
  open,
  chunks,
  fetchChunk,
  decodeFrames,
} from './helpers/combined-episodes.ts'

test('range chunks have no decoder reordering lead on the episode clock', async (t) => {
  const f = await combinedFixture(t),
    { receipt } = await register(f)
  for (const [episode, first, last] of [
    ['show-e1', 21, 179],
    ['show-e2', 210, 330],
  ] as const) {
    const session = await open(f, episode, seg(receipt, episode))
    assert.equal(session.mediaTimeOffset, 1024 / 48000)
    const list = await chunks(f, session, String(session.levels[0].height))
    for (const [i, uri] of list.uris.entries()) {
      const { path } = await fetchChunk(f, session, uri)
      const rows = JSON.parse(
        execFileSync(
          'ffprobe',
          [
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-show_packets',
            '-show_entries',
            'packet=pts_time,dts_time',
            '-of',
            'json',
            path,
          ],
          { encoding: 'utf8', maxBuffer: 1e6 },
        ),
      ).packets
      assert.ok(rows.length > 0)
      const audio = JSON.parse(
        execFileSync(
          'ffprobe',
          [
            '-v',
            'error',
            '-select_streams',
            'a:0',
            '-show_packets',
            '-show_entries',
            'packet=pts_time',
            '-of',
            'json',
            path,
          ],
          { encoding: 'utf8', maxBuffer: 1e6 },
        ),
      ).packets
      assert.ok(
        Math.abs(Number(rows[0].pts_time) - Number(audio[0].pts_time) - session.mediaTimeOffset!) <
          0.00001,
        'the declared priming offset matches the actual shared media clock',
      )
      assert.ok(
        rows.every(
          (p: { pts_time: string; dts_time: string }) =>
            Math.abs(Number(p.pts_time) - Number(p.dts_time)) < 1e-6,
        ),
        'B-frame DTS lead must not move reviewed pictures later on HLS.js’s common media clock',
      )
      const frames = decodeFrames(path)
      assert.equal(frames[0].index, first + i * 96)
      assert.equal(frames.at(-1)!.index, i === 0 ? first + 95 : last)
    }
  }
})
