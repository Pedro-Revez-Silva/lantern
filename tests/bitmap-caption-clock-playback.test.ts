/** DVD review P2: exact 7/24 s transitions through the production routes. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dvdHarness } from './helpers/dvd-harness.ts'
import { dvdVideo, image, DVD_COLOR, DVD_PALETTE, type DvdControl } from './helpers/dvd-fixture.ts'
import { decodeFrames } from './helpers/dvd-frames.ts'

for (const origin of [0, 1.5])
  test(`whole-file DVD start and stop ties match output frames at origin ${origin}`, async (t) => {
    const h = await dvdHarness(t, { database: 'file', concurrency: 1 }),
      size = { width: 320, height: 240 },
      setup: DvdControl['commands'] = [
        { type: 'color', values: [0, DVD_COLOR.white, 0, 0] },
        { type: 'alpha', values: [0, 15, 0, 0] },
        { type: 'area', x1: 80, x2: 159, y1: 100, y2: 139 },
        { type: 'image', image: 0 },
        { type: 'forced' },
      ],
      cases = [false, true].flatMap((stop) =>
        [0.12, 0.121, 0.122].map((at) => ({
          stop,
          at,
          track: {
            size,
            palette: DVD_PALETTE,
            packets: [
              {
                at,
                images: [image(80, 40, () => 1)],
                controls: stop
                  ? [
                      { date: 0, commands: setup },
                      { date: 15, commands: [{ type: 'stop' as const }] },
                    ]
                  : [{ date: 15, commands: setup }],
              },
            ],
          },
        })),
      ),
      path = await dvdVideo(join(h.media, 'ties.mkv'), {
        seconds: 2,
        offset: origin,
        size,
        rate: '24',
        strip: true,
        tracks: cases.map((c) => c.track),
      }),
      before = createHash('sha256')
        .update(await readFile(path))
        .digest('hex')
    h.file('ties', path)
    const off = await h.open('ties', { mode: 'auto' }),
      l = off.levels[0],
      reference = decodeFrames(
        (await h.segment(off, l.height, 0)).body,
        l.width,
        l.videoHeight,
        240,
      )
    assert.equal(reference.length, 48)
    for (const [i, c] of cases.entries())
      for (const mode of ['all', 'forced-only'] as const) {
        const s = await h.open('ties', {
            mode: 'auto',
            burnInSubtitleTrack: i + 3,
            burnInSubtitleMode: mode,
          }),
          level = s.levels[0],
          frames = decodeFrames(
            (await h.segment(s, level.height, 0)).body,
            level.width,
            level.videoHeight,
            240,
          ),
          transition = Math.round(c.at * 90000) + 15 * 1024,
          initial = Math.round(c.at * 90000)
        assert.deepEqual(
          frames.map((f) => f.index),
          reference.map((f) => f.index),
        )
        for (const f of frames) {
          const pts = f.index * 3750,
            visible = c.stop ? pts >= initial && pts < transition : pts >= transition
          assert.equal(
            f.at((110 * level.width) / 320, (120 * level.videoHeight) / 240)[0] > 200,
            visible,
            `${c.stop ? 'stop' : 'start'} ${c.at}+15×1024/90000, ${mode}, source frame ${f.index}`,
          )
        }
      }
    assert.equal(
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
      before,
    )
  })
