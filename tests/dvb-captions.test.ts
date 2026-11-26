/**
 * DVB page/region/CLUT/object decoding (src/server/dvb-captions.ts) against
 * authored EN 300 743 display sets (tests/helpers/dvb-writer.ts). Expected
 * pixels below are written by hand from the standard's tables (§7.2, §10)
 * and BT.601; they are not produced by the decoder under test.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chunkCaptions, type PgsTrack } from '../src/server/pgs-captions.ts'
import {
  DVB_DEFAULT_CLUTS,
  DVB_LIMITS,
  indexDvb,
  indexDvbTrack,
} from '../src/server/dvb-captions.ts'
import { dvbExtractionArgs, readDvbExtraction } from '../src/server/dvb-caption-stream.ts'
import { dvbVideo } from './helpers/dvb-fixture.ts'
import {
  ANCILLARY,
  PAGE,
  cds,
  dds,
  eds,
  fieldData,
  image,
  ods,
  pcs,
  raw,
  rcs,
  solid,
  streamOf,
  transport,
  type DvbPacket,
} from './helpers/dvb-writer.ts'

await mkdir(resolve('.data/test-tmp'), { recursive: true })

const S = 90000
/** Independent BT.601 limited-range conversion for the normative RGB tables. */
function ycrcb(r: number, g: number, b: number) {
  return [
    16 + (65.481 * r + 128.553 * g + 24.966 * b) / 255,
    128 + (112 * r - 93.786 * g - 18.214 * b) / 255,
    128 + (-37.797 * r - 74.203 * g + 112 * b) / 255,
  ].map(Math.round)
}
type Px = [number, number, number, number]
/** What the renderer draws at `seconds`: canvas pixel → [Y, Cr, Cb, A] (absent = nothing). */
function compose(track: PgsTrack, seconds: number) {
  const out = new Map<string, Px>()
  const c = chunkCaptions(track, seconds, 1 / S / 2)
  if (!c) return out
  const plane = c.width * c.height
  for (const o of c.overlays)
    for (let y = 0; y < o.height; y++)
      for (let x = 0; x < o.width; x++) {
        const at = (o.row + y) * c.width + x,
          a = c.atlas[plane * 3 + at]
        if (a)
          out.set(`${o.x + x},${o.y + y}`, [
            c.atlas[at],
            c.atlas[plane * 2 + at],
            c.atlas[plane + at],
            a,
          ])
      }
  return out
}
/** Expected canvas from regions: rows of palette codes drawn at (x, y); null codes are not drawn. */
function expectCanvas(
  got: Map<string, Px>,
  parts: {
    x: number
    y: number
    rows: (number | null)[][]
    palette: (code: number) => Px | null
  }[],
  label: string,
) {
  const want = new Map<string, Px>()
  for (const p of parts)
    p.rows.forEach((row, dy) =>
      row.forEach((code, dx) => {
        if (code === null) return
        const v = p.palette(code)
        if (v && v[3]) want.set(`${p.x + dx},${p.y + dy}`, v)
      }),
    )
  assert.deepEqual([...got.keys()].sort(), [...want.keys()].sort(), `${label}: drawn pixels`)
  for (const [k, v] of want) assert.deepEqual(got.get(k), v, `${label}: pixel ${k}`)
}
const set = (seconds: number, ...segments: Buffer[]): DvbPacket => ({
  ticks: Math.round(seconds * S),
  segments: [...segments, eds()],
})

test('DVB regions use their own CLUTs, code widths, map tables and fields exactly', () => {
  const clut1 = cds({
    id: 1,
    version: 0,
    entries: [
      { index: 1, depth: 4, y: 81, cr: 240, cb: 90, t: 0 },
      { index: 7, depth: 4, y: 145, cr: 34, cb: 54, t: 0 },
      // Reduced 6/4/4/2-bit form: Y 200, T 128 (most significant bits only).
      { index: 2, depth: 4, y: 200, cr: 128, cb: 128, t: 128, reduced: true },
    ],
  })
  const clut2 = cds({
    id: 2,
    version: 0,
    page: ANCILLARY,
    entries: [{ index: 3, depth: 2, y: 41, cr: 110, cb: 240, t: 64 }],
  })
  // Region 1 object: 4-bit and 2-bit strings (default 2→4 map), then a redefined map.
  const object1 = ods({
    id: 10,
    version: 0,
    top: fieldData([
      { lines: [[1, 1, 2, 2, 1, 1, 2, 2]], bits: 4 },
      { lines: [[1, 1, 1, 1, 0, 0, 0, 0]], bits: 2 },
    ]),
    bottom: fieldData([
      { map: '24', values: [0, 2, 1, 7] },
      { lines: [[1, 3, 1, 3, 0, 0, 0, 0]], bits: 2, style: 'single' },
      { lines: [[7, 7, 7, 7, 7, 7, 7, 7]], bits: 4 },
    ]),
  })
  // Region 2 object (ancillary page): no bottom data, so the top field repeats.
  const object2 = ods({
    id: 20,
    version: 0,
    page: ANCILLARY,
    top: fieldData([{ lines: [[3, 3, 3]], bits: 2 }]),
    bottom: null,
  })
  // Region 3 (8-bit, default CLUT): a 4-bit string through a redefined 4→8 map, then 8-bit codes.
  const map48 = Array.from({ length: 16 }, (_, i) => i * 0x11)
  map48[5] = 0x81
  const object3 = ods({
    id: 30,
    version: 0,
    top: fieldData([
      { map: '48', values: map48 },
      { lines: [[5, 5, 0, 5]], bits: 4 },
    ]),
    bottom: fieldData([{ lines: [[0x01, 0xff, 0x30, 0x02]], bits: 8, style: 'single' }]),
  })
  const track = indexDvb(
    streamOf([
      set(
        2,
        dds({ width: 64, height: 48 }),
        pcs({
          version: 0,
          state: 'mode',
          regions: [
            { id: 1, x: 2, y: 2 },
            { id: 2, x: 20, y: 10 },
            { id: 3, x: 40, y: 30 },
          ],
        }),
        rcs({
          id: 1,
          version: 0,
          fill: true,
          width: 8,
          height: 4,
          depth: 4,
          clut: 1,
          objects: [{ id: 10, x: 0, y: 0 }],
        }),
        rcs({
          id: 2,
          version: 0,
          width: 6,
          height: 2,
          depth: 2,
          clut: 2,
          objects: [{ id: 20, x: 1, y: 0 }],
        }),
        rcs({
          id: 3,
          version: 0,
          width: 4,
          height: 2,
          depth: 8,
          clut: 3,
          objects: [{ id: 30, x: 0, y: 0 }],
        }),
        clut1,
        object1,
        object3,
        clut2,
        object2,
      ),
    ]),
  )
  assert.equal(track.width, 64)
  assert.equal(track.height, 48)
  assert.equal(track.forcedObjects, 0, 'DVB has no forced marks')
  assert.equal(track.screens.length, 2, 'shown, then erased by the 30 s page time-out')
  assert.equal(track.screens[1].at, 32)
  assert.equal(track.screens[1].objects.length, 0)
  // Opacity is the §7.2.4 linear transparency truncated to 8 bits: 255 − T.
  const alpha = (t: number) => 255 - t
  const clutA = (code: number): Px | null =>
    code === 1
      ? [81, 240, 90, 255]
      : code === 7
        ? [145, 34, 54, 255]
        : code === 2
          ? [200, 128, 128, alpha(128)]
          : code === 0
            ? null // default 16-entry entry 0: fully transparent
            : null
  const clutB = (code: number): Px | null => (code === 3 ? [41, 110, 240, alpha(64)] : null)
  const default256 = (code: number): Px | null => {
    // Table 36 by hand (8-bit levels truncated: 50 % = 127, 66.7 % = 170, 25 % opacity = 63):
    // 0x81 → RGB(170,127,127); 0x01 → red, T 75 %; 0xff → grey 50 %;
    // 0x30 → RGB(170,170,0); 0x02 → green, T 75 %; 0x00 → transparent.
    const rgb: Record<number, [number, number, number, number]> = {
      0x81: [170, 127, 127, 255],
      0x01: [255, 0, 0, 63],
      0xff: [127, 127, 127, 255],
      0x30: [170, 170, 0, 255],
      0x02: [0, 255, 0, 63],
    }
    const v = rgb[code]
    return v ? ([...ycrcb(v[0], v[1], v[2]), v[3]] as Px) : null
  }
  expectCanvas(
    compose(track, 2),
    [
      {
        x: 2,
        y: 2,
        rows: [
          [1, 1, 2, 2, 1, 1, 2, 2],
          [2, 7, 2, 7, 0, 0, 0, 0],
          [7, 7, 7, 7, 0, 0, 0, 0],
          [7, 7, 7, 7, 7, 7, 7, 7],
        ],
        palette: clutA,
      },
      // Never-drawn region pixels stay undrawn (null).
      {
        x: 20,
        y: 10,
        rows: [
          [null, 3, 3, 3, null, null],
          [null, 3, 3, 3, null, null],
        ],
        palette: clutB,
      },
      {
        x: 40,
        y: 30,
        rows: [
          [0x81, 0x81, 0, 0x81],
          [0x01, 0xff, 0x30, 0x02],
        ],
        palette: default256,
      },
    ],
    'three regions',
  )
  // Region 2 is cropped to its drawn pixels, which keeps the atlas small.
  const r2 = track.screens[0].objects.find((o) => o.x === 21)!
  assert.deepEqual(r2.crop, { x: 1, y: 0, width: 3, height: 2 })
  assert.equal(
    new Set(track.screens[0].objects.map((o) => o.palette)).size,
    3,
    'one palette per region',
  )
})

test('normative default CLUT entries are the EN 300 743 §10 colours', () => {
  const at = (depth: 2 | 4 | 8, i: number) =>
    Array.from(DVB_DEFAULT_CLUTS[depth].subarray(i * 4, i * 4 + 4))
  assert.deepEqual(at(2, 0)[3], 0)
  assert.deepEqual(at(2, 1), [...ycrcb(255, 255, 255), 255])
  assert.deepEqual(at(2, 2), [...ycrcb(0, 0, 0), 255])
  assert.deepEqual(at(2, 3), [...ycrcb(127, 127, 127), 255])
  assert.equal(at(4, 0)[3], 0)
  assert.deepEqual(at(4, 1), [...ycrcb(255, 0, 0), 255])
  assert.deepEqual(at(4, 6), [...ycrcb(0, 255, 255), 255])
  assert.deepEqual(at(4, 8), [...ycrcb(0, 0, 0), 255])
  assert.deepEqual(at(4, 15), [...ycrcb(127, 127, 127), 255])
  assert.equal(at(8, 0)[3], 0)
  assert.deepEqual(at(8, 0x07), [...ycrcb(255, 255, 255), 63])
  assert.deepEqual(at(8, 0x11), [...ycrcb(255, 0, 0), 255])
  assert.deepEqual(at(8, 0x19), [...ycrcb(255, 0, 0), 127])
  assert.deepEqual(at(8, 0x80), [...ycrcb(127, 127, 127), 255])
  assert.deepEqual(at(8, 0x88), [...ycrcb(0, 0, 0), 255])
  assert.deepEqual(at(8, 0xf7), [...ycrcb(255, 255, 255), 255])
})

test('DVB epochs, persistent regions, retransmissions, erases and page time-outs', () => {
  const white = [235, 128, 128, 255] as Px,
    black = [16, 128, 128, 255] as Px,
    grey = [125, 128, 128, 255] as Px,
    red = [81, 240, 90, 255] as Px
  const r1 = (o: Partial<Parameters<typeof rcs>[0]>) =>
    rcs({ id: 1, version: 0, width: 16, height: 4, depth: 2, clut: 0, objects: [], ...o })
  const packets: DvbPacket[] = [
    // Before acquisition: a normal-case update cannot be decoded and is skipped.
    set(
      0.5,
      pcs({ version: 9, state: 'normal', regions: [{ id: 1, x: 0, y: 0 }] }),
      r1({ fill: true, background: 1 }),
    ),
    set(
      1,
      dds({ width: 64, height: 48 }),
      pcs({ timeout: 5, version: 0, state: 'mode', regions: [{ id: 1, x: 0, y: 0 }] }),
      r1({ fill: true, background: 2, objects: [{ id: 1, x: 0, y: 0 }] }),
      image(1, 0, solid(4, 2, 1), 2),
    ),
    // Move only: pixels persist.
    set(
      2,
      dds({ width: 64, height: 48 }),
      pcs({ timeout: 5, version: 1, state: 'normal', regions: [{ id: 1, x: 10, y: 20 }] }),
    ),
    // Retransmission (same versions): no change, a new page instance.
    set(
      3,
      dds({ width: 64, height: 48 }),
      pcs({ timeout: 5, version: 1, state: 'normal', regions: [{ id: 1, x: 10, y: 20 }] }),
      r1({ fill: true, background: 2, objects: [{ id: 1, x: 0, y: 0 }] }),
    ),
    // Add an image without a fill: the earlier one is kept where it was drawn.
    set(
      4,
      dds({ width: 64, height: 48 }),
      pcs({ timeout: 5, version: 2, state: 'normal', regions: [{ id: 1, x: 10, y: 20 }] }),
      r1({
        version: 1,
        objects: [
          { id: 1, x: 0, y: 0 },
          { id: 2, x: 8, y: 0 },
        ],
      }),
      image(2, 0, solid(2, 2, 3), 2),
    ),
    // Acquisition point retransmitting everything: identical picture, merged.
    set(
      5,
      dds({ width: 64, height: 48 }),
      pcs({ timeout: 5, version: 2, state: 'acquisition', regions: [{ id: 1, x: 10, y: 20 }] }),
      r1({
        version: 1,
        objects: [
          { id: 1, x: 0, y: 0 },
          { id: 2, x: 8, y: 0 },
        ],
      }),
      image(1, 0, solid(4, 2, 1), 2),
      image(2, 0, solid(2, 2, 3), 2),
    ),
    // A fill with transparent background, the image redrawn elsewhere.
    set(
      6,
      dds({ width: 64, height: 48 }),
      pcs({ timeout: 5, version: 3, state: 'normal', regions: [{ id: 1, x: 10, y: 20 }] }),
      r1({ version: 2, fill: true, background: 0, objects: [{ id: 1, x: 4, y: 2 }] }),
      image(1, 1, solid(2, 2, 1), 2),
    ),
    // Palette only (no page composition): a page update with the new colour.
    set(
      7,
      dds({ width: 64, height: 48 }),
      cds({ id: 0, version: 0, entries: [{ index: 1, depth: 2, y: 81, cr: 240, cb: 90, t: 0 }] }),
    ),
    // Explicit erase, then shown again from the persistent region.
    set(
      8,
      dds({ width: 64, height: 48 }),
      pcs({ timeout: 5, version: 4, state: 'normal', regions: [] }),
    ),
    set(
      9,
      dds({ width: 64, height: 48 }),
      pcs({ timeout: 5, version: 5, state: 'normal', regions: [{ id: 1, x: 0, y: 0 }] }),
    ),
    // Mode change: a new epoch has no pixels; the reintroduced region is blank.
    set(
      20,
      dds({ width: 64, height: 48 }),
      pcs({ timeout: 5, version: 0, state: 'mode', regions: [{ id: 1, x: 0, y: 0 }] }),
      r1({}),
    ),
  ]
  const track = indexDvb(streamOf(packets))
  assert.deepEqual(
    track.screens.map((s) => [s.at, s.objects.length]),
    [
      [1, 1],
      [2, 1],
      [4, 1],
      [6, 1],
      [7, 1],
      [8, 0],
      [9, 1],
      // Time-out 5 s after the instance at 9 s; nothing visible at 20 s.
      [14, 0],
    ],
  )
  const base = (x: number, y: number, extra: (number | null)[][]) => ({ x, y, rows: extra })
  const p2 = (code: number) => [null, white, black, grey][code] as Px | null
  const row = (cells: number[]) => cells
  expectCanvas(
    compose(track, 1),
    [
      base(0, 0, [
        row([1, 1, 1, 1, ...Array(12).fill(2)]),
        row([1, 1, 1, 1, ...Array(12).fill(2)]),
        Array(16).fill(2),
        Array(16).fill(2),
      ]),
    ].map((b) => ({ ...b, palette: p2 })),
    'first instance',
  )
  expectCanvas(
    compose(track, 3.5),
    [
      base(10, 20, [
        [1, 1, 1, 1, ...Array(12).fill(2)],
        [1, 1, 1, 1, ...Array(12).fill(2)],
        Array(16).fill(2),
        Array(16).fill(2),
      ]),
    ].map((b) => ({ ...b, palette: p2 })),
    'moved, retransmitted',
  )
  const added = [
    [1, 1, 1, 1, 2, 2, 2, 2, 3, 3, ...Array(6).fill(2)],
    [1, 1, 1, 1, 2, 2, 2, 2, 3, 3, ...Array(6).fill(2)],
    Array(16).fill(2),
    Array(16).fill(2),
  ]
  expectCanvas(compose(track, 4.5), [{ x: 10, y: 20, rows: added, palette: p2 }], 'added image')
  expectCanvas(
    compose(track, 5.5),
    [{ x: 10, y: 20, rows: added, palette: p2 }],
    'acquisition point',
  )
  const redrawn = [
    Array(16).fill(0),
    Array(16).fill(0),
    [0, 0, 0, 0, 1, 1, ...Array(10).fill(0)],
    [0, 0, 0, 0, 1, 1, ...Array(10).fill(0)],
  ]
  expectCanvas(
    compose(track, 6.5),
    [{ x: 10, y: 20, rows: redrawn, palette: p2 }],
    'filled and redrawn',
  )
  const reds = (code: number) => (code === 1 ? red : p2(code))
  expectCanvas(
    compose(track, 7.5),
    [{ x: 10, y: 20, rows: redrawn, palette: reds }],
    'palette update',
  )
  assert.equal(compose(track, 8.5).size, 0, 'erased')
  expectCanvas(compose(track, 13.9), [{ x: 0, y: 0, rows: redrawn, palette: reds }], 'shown again')
  assert.equal(compose(track, 14).size, 0, 'timed out')
  assert.equal(compose(track, 20.5).size, 0, 'a new epoch has no earlier pixels')
})

test('page time-out erases between sets; retransmissions restart it', () => {
  const show = (
    seconds: number,
    version: number,
    state: 'mode' | 'normal' | 'acquisition',
    timeout = 2,
  ) =>
    set(
      seconds,
      pcs({ timeout, version, state, regions: [{ id: 1, x: 0, y: 0 }] }),
      ...(state === 'mode'
        ? [
            rcs({
              id: 1,
              version: 0,
              width: 4,
              height: 2,
              depth: 2,
              clut: 0,
              objects: [{ id: 1, x: 0, y: 0 }],
            }),
            image(1, 0, solid(4, 2, 1), 2),
          ]
        : []),
    )
  const track = indexDvb(
    streamOf([
      show(1, 0, 'mode'),
      show(4, 0, 'normal'),
      show(5.5, 0, 'acquisition'),
      show(7, 0, 'normal'),
    ]),
  )
  // 1 → erased at 3; shown at 4; restarted at 5.5 and 7; erased at 9.
  assert.deepEqual(
    track.screens.map((s) => [s.at, s.objects.length]),
    [
      [1, 1],
      [3, 0],
      [4, 1],
      [9, 0],
    ],
  )
  // No DDS: the §5.1.3 720x576 display.
  assert.deepEqual([track.width, track.height], [720, 576])
})

test('display windows, ancillary pages and foreign services', () => {
  const foreign = 0x0077
  const track = indexDvb(
    streamOf([
      {
        ticks: S,
        segments: [
          dds({ width: 128, height: 96, window: { x0: 30, x1: 89, y0: 40, y1: 79 } }),
          // A different service in the same stream, with clashing ids.
          raw(0x10, foreign, [30, 0x0b, 1, 0xff, 0, 0, 0, 0]),
          pcs({ version: 0, state: 'mode', regions: [{ id: 1, x: 5, y: 6 }] }),
          rcs({
            id: 1,
            version: 0,
            width: 8,
            height: 2,
            depth: 4,
            clut: 4,
            objects: [{ id: 7, x: 0, y: 0 }],
          }),
          rcs({
            id: 1,
            version: 0,
            width: 60,
            height: 40,
            depth: 4,
            clut: 4,
            fill: true,
            background: 1,
            objects: [],
            page: foreign,
          }),
          image(7, 0, solid(8, 2, 9), 4, { page: ANCILLARY }),
          image(7, 0, solid(8, 2, 1), 4, { page: foreign }),
          cds({
            id: 4,
            version: 0,
            page: foreign,
            entries: [{ index: 9, depth: 4, y: 81, cr: 240, cb: 90, t: 0 }],
          }),
          eds(foreign),
          eds(),
        ],
      },
    ]),
  )
  assert.deepEqual([track.width, track.height], [128, 96])
  // Window origin (30,40) plus page address (5,6); default 16-entry colour 9 (1001 = R 50 %).
  const want = [...ycrcb(127, 0, 0), 255] as Px
  expectCanvas(
    compose(track, 1),
    [{ x: 35, y: 46, rows: solid(8, 2, 9), palette: () => want }],
    'window',
  )
})

test('non-modifying colour keeps the region underneath; undrawn pixels stay transparent', () => {
  const holes = [
    [1, 1, 1, 1, 1, 1],
    [2, 1, 2, 1, 2, 1],
  ]
  const track = indexDvb(
    streamOf([
      set(
        1,
        pcs({ version: 0, state: 'mode', regions: [{ id: 1, x: 100, y: 100 }] }),
        rcs({
          id: 1,
          version: 0,
          fill: true,
          background: 3,
          width: 6,
          height: 2,
          depth: 2,
          clut: 0,
          objects: [{ id: 1, x: 0, y: 0 }],
        }),
        image(1, 0, holes, 2, { nonModifying: true }),
      ),
      // Ragged right edge into an unfilled region: the rest stays undrawn.
      set(
        2,
        pcs({ version: 1, state: 'mode', regions: [{ id: 2, x: 100, y: 200 }] }),
        rcs({
          id: 2,
          version: 0,
          width: 6,
          height: 2,
          depth: 2,
          clut: 0,
          objects: [{ id: 2, x: 0, y: 0 }],
        }),
        ods({
          id: 2,
          version: 0,
          top: fieldData([{ lines: [[1, 1, 1]], bits: 2 }]),
          bottom: fieldData([{ lines: [[1]], bits: 2 }]),
        }),
      ),
    ]),
  )
  const p = (code: number) =>
    [null, [235, 128, 128, 255], [16, 128, 128, 255], [125, 128, 128, 255]][code] as Px | null
  expectCanvas(
    compose(track, 1),
    [
      {
        x: 100,
        y: 100,
        rows: [
          [3, 3, 3, 3, 3, 3],
          [2, 3, 2, 3, 2, 3],
        ],
        palette: p,
      },
    ],
    'holes',
  )
  expectCanvas(
    compose(track, 2),
    [
      {
        x: 100,
        y: 200,
        rows: [
          [1, 1, 1, null, null, null],
          [1, null, null, null, null, null],
        ],
        palette: p,
      },
    ],
    'ragged',
  )
})

/** One valid single-region set with the given segments replaced or appended. */
function base(
  extra: Buffer[] = [],
  o: { region?: Partial<Parameters<typeof rcs>[0]>; object?: Buffer } = {},
) {
  return [
    pcs({ version: 0, state: 'mode', regions: [{ id: 1, x: 0, y: 0 }] }),
    rcs({
      id: 1,
      version: 0,
      width: 8,
      height: 2,
      depth: 4,
      clut: 0,
      objects: [{ id: 1, x: 0, y: 0 }],
      ...o.region,
    }),
    o.object ?? image(1, 0, solid(8, 2, 1), 4),
    ...extra,
  ]
}
const refused = (
  packets: DvbPacket[],
  pattern: RegExp,
  label: string,
  o?: Parameters<typeof streamOf>[1],
) =>
  assert.throws(
    () => indexDvb(streamOf(packets, o)),
    (e: Error) => {
      assert.match(e.message, /^These DVB captions can't be shown: /, label)
      assert.match(e.message, pattern, label)
      return true
    },
    label,
  )

test('malformed, ambiguous and unsupported DVB data refuses, visible or not', () => {
  // Valid baseline.
  assert.equal(indexDvb(streamOf([set(1, ...base())])).screens.length, 2)
  const objectWith = (top: Buffer, extra: Partial<Parameters<typeof ods>[0]> = {}) =>
    ods({ id: 1, version: 0, top, bottom: top, ...extra })
  const line4 = fieldData([{ lines: [Array(8).fill(1)], bits: 4 }])
  const cases: [string, Buffer[] | DvbPacket[], RegExp][] = [
    ['sync byte', [Buffer.from([0x0e, 0x80, 0, 0x11, 0, 0])], /packet is malformed/],
    ['truncated segment', [Buffer.from([0x0f, 0x10, 0, 0x11, 0, 9, 1])], /truncated/],
    [
      'reserved page state',
      base([], {}).map((b, i) =>
        i ? b : pcs({ version: 0, state: 'mode', stateCode: 3, regions: [] }),
      ),
      /reserved state/,
    ],
    ['reserved depth', base([], { region: { depthCode: 0 } }), /reserved depth/],
    [
      'character object',
      base([], { region: { objects: [{ id: 1, x: 0, y: 0, type: 1 }] } }),
      /character-coded/,
    ],
    [
      'ROM object',
      base([], { region: { objects: [{ id: 1, x: 0, y: 0, provider: 1 }] } }),
      /stored in the receiver/,
    ],
    [
      'character coding',
      base([], { object: ods({ id: 1, version: 0, method: 1, top: Buffer.from([1, 0, 65]) }) }),
      /character-coded/,
    ],
    [
      'progressive coding',
      base([], {
        object: ods({ id: 1, version: 0, method: 2, top: Buffer.from([0, 1, 0, 1, 0, 0]) }),
      }),
      /progressive/,
    ],
    [
      'object outside region',
      base([], { region: { objects: [{ id: 1, x: 8, y: 0 }] } }),
      /outside its region/,
    ],
    [
      'run past region',
      base([], { object: objectWith(fieldData([{ lines: [Array(9).fill(1)], bits: 4 }])) }),
      /outside its region/,
    ],
    [
      '8-bit run below 3',
      base([], {
        region: { depth: 8 },
        object: objectWith(Buffer.from([0x12, 0, 0x82, 5, 0, 0, 0xf0])),
      }),
      /malformed run/,
    ],
    [
      'unknown data type',
      base([], { object: objectWith(Buffer.from([0x13, 0xf0])) }),
      /unknown data type/,
    ],
    [
      'field overrun',
      base([], { object: objectWith(Buffer.from([0x11, 0x11])) }),
      /truncated pixel data/,
    ],
    [
      'stuffing length',
      base([], { object: objectWith(line4, { stuffing: [0, 0] }) }),
      /field lengths/,
    ],
    [
      'stuffing bits',
      base([], { region: { depth: 2 }, object: objectWith(Buffer.from([0x10, 0x50, 0x01, 0xf0])) }),
      /stuffing/,
    ],
    ['4-bit in 2-bit region', base([], { region: { depth: 2 } }), /more colours than its region/],
    [
      'map ambiguous between fields',
      base([], {
        region: { depth: 4 },
        object: ods({
          id: 1,
          version: 0,
          top: fieldData([
            { map: '24', values: [0, 1, 2, 3] },
            { lines: [Array(8).fill(1)], bits: 2 },
          ]),
          bottom: fieldData([{ lines: [Array(8).fill(1)], bits: 2 }]),
        }),
      }),
      /colour map is ambiguous/,
    ],
    [
      'non-modifying through a map',
      base([], {
        region: { depth: 4 },
        object: objectWith(fieldData([{ lines: [Array(8).fill(1)], bits: 2 }]), {
          nonModifying: true,
        }),
      }),
      /see-through colour is ambiguous/,
    ],
    [
      'palette entry outside table',
      base([
        cds({
          id: 0,
          version: 0,
          entries: [{ index: 4, depth: 2, y: 80, cr: 128, cb: 128, t: 0 }],
        }),
      ]),
      /outside its table/,
    ],
    [
      'undefined region shown',
      [pcs({ version: 0, state: 'mode', regions: [{ id: 9, x: 0, y: 0 }] })],
      /not defined/,
    ],
    [
      'region outside display',
      base().map((b, i) =>
        i ? b : pcs({ version: 0, state: 'mode', regions: [{ id: 1, x: 715, y: 0 }] }),
      ),
      /outside its display/,
    ],
    [
      'overlapping regions',
      [
        pcs({
          version: 0,
          state: 'mode',
          regions: [
            { id: 1, x: 0, y: 0 },
            { id: 2, x: 4, y: 1 },
          ],
        }),
        rcs({ id: 1, version: 0, width: 8, height: 2, depth: 4, clut: 0, objects: [] }),
        rcs({ id: 2, version: 0, width: 8, height: 2, depth: 4, clut: 0, objects: [] }),
      ],
      /overlap/,
    ],
    [
      'segments out of order',
      [
        pcs({ version: 0, state: 'mode', regions: [] }),
        image(1, 0, solid(8, 2, 1), 4),
        rcs({ id: 1, version: 0, width: 8, height: 2, depth: 4, clut: 0, objects: [] }),
      ],
      /out of order/,
    ],
    [
      'two page compositions',
      [
        pcs({ version: 0, state: 'mode', regions: [] }),
        pcs({ version: 1, state: 'mode', regions: [] }),
      ],
      /two page compositions/,
    ],
    [
      'page on ancillary page',
      [pcs({ version: 0, state: 'mode', regions: [], page: ANCILLARY })],
      /shared page/,
    ],
    [
      'region on ancillary page',
      [
        pcs({ version: 0, state: 'mode', regions: [] }),
        rcs({
          id: 1,
          version: 0,
          width: 8,
          height: 2,
          depth: 4,
          clut: 0,
          objects: [],
          page: ANCILLARY,
        }),
      ],
      /shared page/,
    ],
    [
      'no display time',
      base().map((b, i) =>
        i ? b : pcs({ timeout: 0, version: 0, state: 'mode', regions: [{ id: 1, x: 0, y: 0 }] }),
      ),
      /no display time/,
    ],
    [
      'region pixel memory',
      [
        pcs({ version: 0, state: 'mode', regions: [] }),
        rcs({ id: 1, version: 0, width: 720, height: 576, depth: 8, clut: 0, objects: [] }),
      ],
      /pixel memory/,
    ],
    [
      'update relies on an unsent image',
      base().map((b, i) => (i === 2 ? cds({ id: 0, version: 0, entries: [] }) : b)),
      /does not send/,
    ],
    [
      'same image id on both pages',
      base([image(1, 0, solid(8, 2, 1), 4, { page: ANCILLARY })]),
      /same image/,
    ],
    [
      'same palette id on both pages',
      base([
        cds({ id: 0, version: 0, entries: [] }),
        cds({ id: 0, version: 0, entries: [], page: ANCILLARY }),
      ]),
      /same palette/,
    ],
    [
      'two palette depths on one entry',
      base([Buffer.from([0x0f, 0x12, 0, 0x11, 0, 8, 0, 0x0f, 1, 0xc1, 80, 128, 128, 0])]),
      /palette entry is malformed/,
    ],
    [
      'display definition twice',
      [dds({ width: 64, height: 48 }), dds({ width: 64, height: 48 })],
      /display twice/,
    ],
    [
      'display window outside display',
      [dds({ width: 64, height: 48, window: { x0: 0, x1: 64, y0: 0, y1: 10 } })],
      /window is invalid/,
    ],
  ]
  for (const [label, segments, pattern] of cases)
    refused([set(1, ...(segments as Buffer[]))], pattern, label)
  // Multi-set cases.
  refused(
    [set(1, ...base()), set(2, pcs({ version: 0, state: 'normal', regions: [] }))],
    /changes without a new version/,
    'page changes without version',
  )
  refused(
    [
      set(1, ...base()),
      set(
        2,
        pcs({ version: 1, state: 'normal', regions: [{ id: 1, x: 0, y: 0 }] }),
        rcs({
          id: 1,
          version: 0,
          width: 8,
          height: 2,
          depth: 4,
          clut: 0,
          fill: true,
          objects: [{ id: 1, x: 0, y: 0 }],
        }),
      ),
    ],
    /region changes without a new version/,
    'region changes without version',
  )
  refused(
    [
      set(1, ...base()),
      set(
        2,
        pcs({ version: 1, state: 'normal', regions: [] }),
        rcs({ id: 1, version: 1, width: 9, height: 2, depth: 4, clut: 0, objects: [] }),
      ),
    ],
    /changes its size or colours/,
    'region resized in epoch',
  )
  refused(
    [
      set(1, dds({ width: 720, height: 576 }), ...base()),
      set(2, dds({ width: 1920, height: 1080 }), pcs({ version: 1, state: 'normal', regions: [] })),
    ],
    /display size changes/,
    'display size changes',
  )
  refused(
    [
      set(1, ...base()),
      set(2, dds({ width: 720, height: 576 }), pcs({ version: 1, state: 'normal', regions: [] })),
    ],
    /display size is ambiguous/,
    'legacy then DDS',
  )
  // Unselected/invisible data is validated too: an image no region lists,
  // and a malformed image in a set skipped before acquisition.
  refused(
    [set(1, ...base([ods({ id: 99, version: 0, top: Buffer.from([0x13]) })]))],
    /unknown data type/,
    'unlisted image',
  )
  refused(
    [
      set(
        0.5,
        pcs({ version: 3, state: 'normal', regions: [] }),
        ods({ id: 99, version: 0, top: Buffer.from([0x11, 0x11]) }),
      ),
      set(1, ...base()),
    ],
    /truncated pixel data/,
    'pre-acquisition image',
  )
  refused([set(1, ...base())], /stereoscopic/, '3D service', { type: 0x15 })
  refused([set(1, ...base())], /UHD/, 'UHD service', { type: 0x26 })
  refused([set(1, ...base())], /service type/, 'teletext type', { type: 0x01 })
  // Ignored by the standard's forward-compatibility rule: private, reserved,
  // disparity, alternative CLUT and stuffing segments.
  const ignored = [0x15, 0x16, 0x40, 0x81, 0xff].map((type) => raw(type, PAGE, [1, 2, 3]))
  assert.equal(indexDvb(streamOf([set(1, ...base(ignored))])).screens.length, 2)
  // Hearing-impaired service types are ordinary captions, not forced marks.
  assert.equal(indexDvb(streamOf([set(1, ...base())], { type: 0x20 })).forcedObjects, 0)
})

test('index and work budgets are exact and charged before allocation', () => {
  // The smallest budget that indexes; one byte less refuses.
  const attempt = (maximum: number) => {
    try {
      return indexDvb(streamOf([set(1, ...base())]), maximum)
    } catch (error) {
      assert.match((error as Error).message, /memory budget/)
      return null
    }
  }
  let low = 0,
    high = DVB_LIMITS.indexBytes
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (attempt(middle)) high = middle
    else low = middle + 1
  }
  const fits = attempt(low)!
  assert.ok(
    fits && low > streamOf([set(1, ...base())]).bytes + fits.bytes,
    'decoder state is charged too',
  )
  assert.equal(attempt(low - 1), null)
  // Pixel-buffer bound (§5.2.1): exactly 320 KiB of region bits fits, one more pixel does not.
  const pixels = DVB_LIMITS.pixelBufferBits / 8
  const regions = (extra: number) => [
    dds({ width: 1920, height: 1080 }),
    pcs({ version: 0, state: 'mode', regions: [] }),
    rcs({ id: 1, version: 0, width: 1024, height: pixels / 1024, depth: 8, clut: 0, objects: [] }),
    ...(extra
      ? [rcs({ id: 2, version: 0, width: extra, height: 1, depth: 2, clut: 0, objects: [] })]
      : []),
  ]
  assert.ok(indexDvb(streamOf([set(1, ...regions(0))])))
  refused([set(1, ...regions(1))], /pixel memory/, 'one pixel over')
  // Work: fills and draws are charged; a tight limit refuses at the crossing pixel.
  const saved = DVB_LIMITS.workPixels
  try {
    const one = base()
    DVB_LIMITS.workPixels = 8 + 8 + 16 // two 8-pixel field lines drawn, one 8x2 snapshot
    assert.ok(indexDvb(streamOf([set(1, ...one)])))
    DVB_LIMITS.workPixels -= 1
    refused([set(1, ...one)], /too complex/, 'work limit')
  } finally {
    DVB_LIMITS.workPixels = saved
  }
})

test('a long ordinary persistent-region track stays within the index budget', () => {
  // Two hours of 4-second captions on an SD (no DDS, 720x576) service: one
  // epoch, one 600x80 4-bit region filled and redrawn for every cue, an
  // acquisition-point retransmission of the picture between cues, and erases.
  const packets: DvbPacket[] = []
  const text = (n: number) =>
    Array.from({ length: 80 }, (_, y) =>
      Array.from({ length: 600 }, (_, x) =>
        y > 16 && y < 64 && (x + n * 7) % 37 < 18 ? 1 + ((n + y) % 15) : 0,
      ),
    )
  const clut = cds({
    id: 1,
    version: 0,
    entries: Array.from({ length: 15 }, (_, i) => ({
      index: i + 1,
      depth: 4 as const,
      y: 40 + i * 10,
      cr: 128,
      cb: 128,
      t: 0,
    })),
  })
  let version = 0
  for (let n = 0; n < 1800; n++) {
    const at = 1 + n * 4,
      cue = image(1, n & 15, text(n), 4)
    const v = (version = (version + 1) & 15)
    const region = rcs({
      id: 1,
      version: n & 15,
      fill: true,
      width: 600,
      height: 80,
      depth: 4,
      clut: 1,
      objects: [{ id: 1, x: 0, y: 0 }],
    })
    packets.push(
      set(
        at,
        pcs({
          timeout: 10,
          version: v,
          state: n ? 'normal' : 'mode',
          regions: [{ id: 1, x: 60, y: 480 }],
        }),
        region,
        ...(n ? [] : [clut]),
        cue,
      ),
      set(
        at + 1.5,
        pcs({ timeout: 10, version: v, state: 'acquisition', regions: [{ id: 1, x: 60, y: 480 }] }),
        region,
        clut,
        cue,
      ),
    )
    const e = (version = (version + 1) & 15)
    packets.push(set(at + 3, pcs({ timeout: 10, version: e, state: 'normal', regions: [] })))
  }
  const stream = streamOf(packets)
  const started = performance.now()
  const track = indexDvb(stream)
  const ms = performance.now() - started
  assert.equal(track.screens.length, 3600)
  assert.ok(
    stream.bytes + track.bytes < DVB_LIMITS.indexBytes,
    `${stream.bytes} + ${track.bytes} bytes`,
  )
  assert.equal(
    track.objects.length,
    1800,
    'one compressed snapshot per cue, retransmissions reused',
  )
  const n = 1234,
    got = compose(track, 1 + n * 4 + 1)
  const rows = text(n)
  for (const [y, x] of [
    [30, 0],
    [30, 17],
    [30, 18],
    [50, 300],
    [63, 599],
  ]) {
    const code = rows[y][x]
    const want = code ? [40 + (code - 1) * 10, 128, 128, 255] : undefined
    assert.deepEqual(got.get(`${60 + x},${480 + y}`), want, `cue ${n} at ${x},${y}`)
  }
  console.log(
    JSON.stringify({
      longTrack: {
        screens: track.screens.length,
        input: stream.bytes,
        retained: track.bytes,
        ms: Math.round(ms),
      },
    }),
  )
})

test('per-chunk bounds charge whole region snapshots even with tiny visible crops', () => {
  // 11 full-display 720x576 2-bit regions (exactly the pixel memory once each
  // per epoch) with a single visible pixel each, inside one chunk.
  const packets: DvbPacket[] = []
  for (let i = 0; i < 11; i++)
    packets.push(
      set(
        1 + i * 0.5,
        pcs({ version: i & 15, state: 'mode', regions: [{ id: 1, x: 0, y: 0 }] }),
        rcs({
          id: 1,
          version: 0,
          width: 720,
          height: 576,
          depth: 2,
          clut: 0,
          objects: [{ id: 1, x: i * 2, y: 0 }],
        }),
        ods({
          id: 1,
          version: 0,
          top: fieldData([{ lines: [[1]], bits: 2 }]),
          bottom: fieldData([{ lines: [[1]], bits: 2 }]),
        }),
      ),
    )
  const track = indexDvb(streamOf(packets))
  assert.ok(track.screens[0].objects[0].crop, 'cropped to its pixels')
  assert.ok(chunkCaptions(track, 0, 4), 'six full regions fit 4 Mi decoded pixels')
  assert.throws(() => chunkCaptions(track, 0, 8), /decoded image memory budget/)
})

// ------------------------------------------------------------ independent decoders

/** FFmpeg's own `dvbsub` decoder, overlaid by sub2video on black, as YUV 4:4:4 at `times`. */
function ffmpegFrames(ts: string, width: number, height: number, times: number[]) {
  const select = times.map((t) => `between(t\\,${t - 0.001}\\,${t + 0.001})`).join('+')
  const raw = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-copyts',
      '-f',
      'lavfi',
      '-i',
      `color=c=black:s=${width}x${height}:r=10:d=8`,
      // A short authored transport is too small for format probing. FFmpeg's
      // default `compute_clut` replaces an undefined (default) CLUT with a
      // palette guessed from the bitmap; 0 keeps the normative §10 default.
      '-compute_clut',
      '0',
      '-f',
      'mpegts',
      '-i',
      ts,
      '-filter_complex',
      // 4:4:4 throughout: no chroma subsampling around caption edges.
      `[0:v]format=yuv444p[b];[b][1:s]overlay=eof_action=pass:format=yuv444,select='${select}'[v]`,
      '-map',
      '[v]',
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      '-',
    ],
    { maxBuffer: 64e6 },
  )
  const size = width * height * 3
  assert.equal(raw.length, size * times.length, 'every sampled frame decodes')
  return times.map((_, i) => (x: number, y: number) => {
    const at = i * size + y * width + x
    return [raw[at], raw[at + 2 * width * height], raw[at + width * height]] // Y, Cr, Cb
  })
}

test('FFmpeg’s own DVB decoder agrees on authored pixels where its model applies', async (t) => {
  const root = await mkdtemp(join(resolve('.data/test-tmp'), 'dvb-reference-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  // Opaque colours only (FFmpeg converts CLUTs through RGB); every region is
  // completely covered by its object (FFmpeg shows only drawn regions).
  const quad = Array.from({ length: 20 }, (_, y) =>
    Array.from({ length: 40 }, (_, x) => (x < 20 ? 1 : 2) + (y < 10 ? 0 : 2)),
  )
  const packets: DvbPacket[] = [
    set(
      1,
      pcs({
        version: 0,
        state: 'mode',
        regions: [
          { id: 1, x: 100, y: 400 },
          { id: 2, x: 300, y: 450 },
          { id: 3, x: 500, y: 500 },
        ],
      }),
      cds({
        id: 1,
        version: 0,
        entries: [
          { index: 0x11, depth: 8, y: 81, cr: 240, cb: 90, t: 0 },
          { index: 0x22, depth: 8, y: 145, cr: 34, cb: 54, t: 0 },
          { index: 0x33, depth: 8, y: 41, cr: 110, cb: 240, t: 0 },
          { index: 0x44, depth: 8, y: 210, cr: 146, cb: 16, t: 0 },
        ],
      }),
      // FFmpeg skips a final 4-byte (reduced) entry (`while (buf + 4 < buf_end)`),
      // so a full-range entry follows it here; the decoder unit test covers a
      // final reduced entry, which EN 300 743 allows.
      cds({
        id: 3,
        version: 0,
        entries: [
          { index: 5, depth: 4, y: 160, cr: 144, cb: 96, t: 0, reduced: true },
          { index: 6, depth: 4, y: 120, cr: 128, cb: 128, t: 0 },
        ],
      }),
      rcs({
        id: 1,
        version: 0,
        width: 40,
        height: 20,
        depth: 8,
        clut: 1,
        objects: [{ id: 1, x: 0, y: 0 }],
      }),
      rcs({
        id: 2,
        version: 0,
        width: 30,
        height: 10,
        depth: 2,
        clut: 2,
        objects: [{ id: 2, x: 0, y: 0 }],
      }),
      rcs({
        id: 3,
        version: 0,
        width: 24,
        height: 12,
        depth: 4,
        clut: 3,
        objects: [{ id: 3, x: 0, y: 0 }],
      }),
      // 4-bit codes 1..4 through the default 4→8 map: 0x11, 0x22, 0x33, 0x44.
      image(1, 0, quad, 4),
      image(
        2,
        0,
        Array.from({ length: 10 }, (_, y) =>
          Array.from({ length: 30 }, (_, x) => 1 + (((x >> 3) + y) % 3)),
        ),
        2,
      ),
      // Bottom field reuse.
      ods({
        id: 3,
        version: 0,
        top: fieldData([{ lines: Array(6).fill(Array(24).fill(5)), bits: 4 }]),
        bottom: null,
      }),
    ),
    set(
      3,
      pcs({ version: 1, state: 'mode', regions: [{ id: 1, x: 60, y: 100 }] }),
      rcs({
        id: 1,
        version: 0,
        width: 40,
        height: 20,
        depth: 2,
        clut: 0,
        objects: [{ id: 9, x: 0, y: 0 }],
      }),
      image(
        9,
        0,
        quad.map((r) => r.map((c) => c - 1 || 3)),
        2,
      ),
    ),
    set(4, pcs({ version: 2, state: 'mode', regions: [] })),
  ]
  const ts = join(root, 'authored.ts')
  writeFileSync(ts, transport(packets))
  const track = indexDvb(streamOf(packets))
  const times = [2, 3.5, 4.5]
  const reference = ffmpegFrames(ts, 720, 576, times)
  let compared = 0
  times.forEach((time, i) => {
    const ours = compose(track, time)
    for (let y = 0; y < 576; y += 1)
      for (let x = 0; x < 720; x += 1) {
        const want = ours.get(`${x},${y}`),
          got = reference[i](x, y)
        if (!want) {
          assert.ok(
            got[0] <= 17 && Math.abs(got[1] - 128) <= 2 && Math.abs(got[2] - 128) <= 2,
            `${time}s ${x},${y}: FFmpeg drew ${got}`,
          )
          continue
        }
        compared++
        assert.equal(want[3], 255)
        assert.ok(
          want.slice(0, 3).every((v, c) => Math.abs(v - got[c]) <= 3),
          `${time}s ${x},${y}: ours ${want} FFmpeg ${got}`,
        )
      }
  })
  assert.equal(compared, 40 * 20 + 30 * 10 + 24 * 12 + 40 * 20)
})

test('FFmpeg-encoded tracks decode exactly when valid; malformed 8-bit terminators are refused', async (t) => {
  const root = await mkdtemp(join(resolve('.data/test-tmp'), 'dvb-encoded-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [origin, transportStream] of [
    [1.5, false],
    [600, true],
  ] as const) {
    const path = join(root, `encoded-${origin}.${transportStream ? 'ts' : 'mkv'}`)
    await dvbVideo(path, { origin, transport: transportStream })
    const info = JSON.parse(
      execFileSync('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        's:0',
        '-show_streams',
        '-show_packets',
        '-show_format',
        '-of',
        'json',
        path,
      ]).toString(),
    )
    const originTicks = Math.round(Number(info.format.start_time) * S)
    const data = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-nostdin', ...dvbExtractionArgs(path, info.streams[0].index)],
      { maxBuffer: 8e6 },
    )
    // Exactly the packet times (minus the container origin), on the 90 kHz grid.
    const times: number[] = info.packets.map(
      (p: { pts: number }) => (p.pts * (transportStream ? 1 : 90) - originTicks) / S,
    )
    const extracted = readDvbExtraction(data, originTicks)
    assert.deepEqual(
      extracted.packets.map((p) => p.atTicks),
      times.map((at) => Math.round(at * S)),
    )
    // FFmpeg 5.1's 8-bit encoder omits the second zero of the end marker
    // (EN300743 table 26). Identify the EXACT malformed field of this 32x16
    // fixture, never a version number or arbitrary decoder error. Newer
    // encoders emit 00 00 f0; the production decoder must not repair 00 f0.
    const badField = Buffer.from('1200a00100f0'.repeat(8), 'hex')
    const brokenEncoder = extracted.packets.some((packet) => {
      for (let at = 0; at + 6 <= packet.data.length;) {
        const length = packet.data.readUInt16BE(at + 4),
          body = packet.data.subarray(at + 6, at + 6 + length)
        if (
          packet.data[at + 1] === 0x13 &&
          body.length === 7 + badField.length * 2 &&
          body.readUInt16BE(3) === badField.length &&
          body.readUInt16BE(5) === badField.length &&
          body.subarray(7, 7 + badField.length).equals(badField) &&
          body.subarray(7 + badField.length).equals(badField)
        )
          return true
        at += 6 + length
      }
      return false
    })
    if (brokenEncoder) {
      assert.throws(() => indexDvbTrack(data, originTicks), /caption image lies outside its region/)
      console.log(JSON.stringify({ invalidEightBitEncoderRefused: { origin, transportStream } }))
      continue
    }
    const track = indexDvbTrack(data, originTicks)
    assert.deepEqual(
      track.screens.map((s) => s.at),
      times,
    )
    if (transportStream)
      assert.ok(
        times.some((x: number) => Math.round(x * S) % 90),
        'sub-millisecond phase kept',
      )
    // The authored PGS cue: 32x16 at (40,50), Y 100 (FFmpeg's RGB round trip, ±2).
    for (const [at, shown] of [
      [times[0] + 0.5, true],
      [times[1] + 0.5, false],
      [times[2] + 0.5, true],
      [times[3] + 0.5, false],
    ] as const) {
      const got = compose(track, at)
      if (!shown) {
        assert.equal(got.size, 0)
        continue
      }
      assert.equal(got.size, 32 * 16, 'only the cue box is drawn (T=255 is transparent)')
      for (const [k, v] of got) {
        const [x, y] = k.split(',').map(Number)
        assert.ok(x >= 40 && x < 72 && y >= 50 && y < 66, k)
        assert.ok(
          Math.abs(v[0] - 100) <= 2 &&
            Math.abs(v[1] - 128) <= 2 &&
            Math.abs(v[2] - 128) <= 2 &&
            v[3] === 255,
          `${k}: ${v}`,
        )
      }
    }
  }
  // FFmpeg's encoder wraps the 16-bit segment length of an object over 64 KiB;
  // such a segment is malformed and refused (not decoded from wrong offsets).
  const dense = join(root, 'dense.mkv')
  await dvbVideo(dense, { dense: true })
  const info = JSON.parse(
    execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_streams',
      '-show_format',
      '-of',
      'json',
      dense,
    ]).toString(),
  )
  const stream = info.streams.find((s: { codec_name: string }) => s.codec_name === 'dvb_subtitle')
  const data = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-nostdin', ...dvbExtractionArgs(dense, stream.index)],
    { maxBuffer: 8e6 },
  )
  assert.throws(() => indexDvbTrack(data, 0), /malformed field lengths/)
})
