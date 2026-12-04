import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DVD_LIMITS,
  dvdCapability,
  indexDvd,
  readCodecPrivate,
  rgbToYCrCb,
} from '../src/server/dvd-captions.ts'
import { chunkCaptions, chunkHasCaptions } from '../src/server/pgs-captions.ts'
import { playbackResource, playbackStats, startPlayback } from '../src/server/playback.ts'
import { active, selectProfile } from '../src/server/domain.ts'
import {
  DVD_COLOR as K,
  DVD_PALETTE,
  bt601,
  dvdPixel,
  dvdState,
  dvdVideo,
  image,
  probeStreams,
  type DvdCommand,
  type DvdImage,
  type DvdPacket,
  type DvdTrack,
  type Yuv,
} from './helpers/dvd-fixture.ts'
import {
  decodeFrames,
  distinct,
  near,
  referenceSamples,
  sourceFrameTimes,
  streamPackets,
} from './helpers/dvd-frames.ts'
import { dvdHarness } from './helpers/dvd-harness.ts'
import { encodeSup, tone } from './helpers/pgs-fixture.ts'

const sha = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
/** SPU control date (1024/90000 s units) nearest to `seconds` after the packet. */
const d = (seconds: number) => Math.round((seconds * 90000) / 1024)
const area = (x: number, y: number, img: DvdImage): DvdCommand => ({
  type: 'area',
  x1: x,
  x2: x + img.width - 1,
  y1: y,
  y2: y + img.height - 1,
})
const show = (
  img: DvdImage,
  x: number,
  y: number,
  colors: [number, number, number, number],
  alpha: [number, number, number, number],
  start: 'start' | 'forced' = 'start',
): DvdCommand[] => [
  { type: 'color', values: colors },
  { type: 'alpha', values: alpha },
  area(x, y, img),
  { type: 'image', image: 0 },
  { type: start },
]
const NTSC = { width: 720, height: 480 }
const BG: Yuv = [128, 128, 128]

// ------------------------------------------------------------ fixtures

const A = image(160, 64, (x, y) => (y >= 40 ? 3 : x < 80 ? 1 : 2))
const B = image(120, 40, () => 1)
const C = image(100, 40, () => 1)
/**
 * Track 0 (eng), authored truth only. Unit 1: shown on an exact frame tie,
 * erased, re-shown with new colours (same bitmap), moved across a chunk
 * boundary, then partially transparent and held (no STP_DSP) into chunk 2
 * until unit 2 takes over. Unit 2: FSTA_DSP, STA_DSP keeps it forced, STP.
 * Unit 3: STA_DSP then FSTA_DSP (forced from then), STP across chunk 2/3.
 * Unit 4 is superseded by unit 5 before its STP_DSP. Unit 6 is forced but
 * fully transparent.
 */
const T0: DvdPacket[] = [
  {
    at: 2,
    images: [A],
    controls: [
      { date: 0, commands: show(A, 100, 360, [0, K.red, K.green, K.blue], [0, 15, 15, 15]) },
      { date: d(3), commands: [{ type: 'stop' }] },
      {
        date: d(5),
        commands: [{ type: 'color', values: [0, K.yellow, K.cyan, K.magenta] }, { type: 'start' }],
      },
      { date: d(8), commands: [area(400, 100, A), { type: 'image', image: 0 }] },
      { date: d(11), commands: [{ type: 'alpha', values: [0, 8, 15, 15] }] },
    ],
  },
  {
    at: 17.5,
    images: [B],
    controls: [
      { date: 0, commands: show(B, 300, 200, [0, K.white, 0, 0], [0, 15, 0, 0], 'forced') },
      { date: d(1), commands: [{ type: 'start' }] },
      { date: d(2), commands: [{ type: 'stop' }] },
    ],
  },
  {
    at: 21,
    images: [C],
    controls: [
      { date: 0, commands: show(C, 50, 50, [0, K.green, 0, 0], [0, 15, 0, 0]) },
      { date: d(1), commands: [{ type: 'forced' }] },
      { date: d(3), commands: [{ type: 'stop' }] },
    ],
  },
  {
    at: 25,
    images: [A],
    controls: [
      { date: 0, commands: show(A, 100, 360, [0, K.red, K.green, K.blue], [0, 15, 15, 15]) },
      { date: d(5), commands: [{ type: 'stop' }] },
    ],
  },
  {
    at: 26,
    images: [C],
    controls: [
      { date: 0, commands: show(C, 500, 300, [0, K.magenta, 0, 0], [0, 15, 0, 0]) },
      { date: d(2), commands: [{ type: 'stop' }] },
    ],
  },
  {
    at: 28.5,
    images: [B],
    controls: [
      { date: 0, commands: show(B, 300, 200, [0, K.white, 0, 0], [0, 0, 0, 0], 'forced') },
      { date: d(0.5), commands: [{ type: 'stop' }] },
    ],
  },
]
const T0_POINTS: [number, number][] = [
  [140, 384],
  [220, 384],
  [180, 412],
  [440, 124],
  [520, 124],
  [480, 152],
  [360, 220],
  [100, 70],
  [550, 320],
  [680, 250],
]
// Track 1 (por): one start and one stop per unit, times ≥ 5 ms from frames,
// so FFmpeg's decoder is a valid independent pixel and timing reference.
const D = image(120, 48, (x, y) => (y < 24 ? (x < 60 ? 1 : 2) : x < 60 ? 3 : 0))
const E = image(160, 40, (_x, y) => (y % 2 ? 2 : 1))
const T1: DvdPacket[] = [
  {
    at: 3.23,
    images: [D],
    controls: [
      { date: 0, commands: show(D, 60, 380, [0, K.red, K.green, K.blue], [0, 15, 15, 15]) },
      { date: d(1.7), commands: [{ type: 'stop' }] },
    ],
  },
  {
    at: 6.53,
    images: [E],
    controls: [
      {
        date: 0,
        commands: show(E, 420, 60, [0, K.white, K.blue, 0], [0, 15, 15, 0], 'forced'),
      },
      { date: d(2.3), commands: [{ type: 'stop' }] },
    ],
  },
  {
    at: 12.37,
    images: [D],
    controls: [
      { date: 0, commands: show(D, 300, 250, [0, K.yellow, K.cyan, K.magenta], [0, 15, 8, 4]) },
      { date: d(3.4), commands: [{ type: 'stop' }] },
    ],
  },
]
const T1_POINTS: [number, number][] = [
  [90, 392],
  [150, 392],
  [90, 416],
  [150, 416],
  [330, 262],
  [390, 262],
  [330, 286],
  [390, 286],
  [680, 250],
]
const tracks = (size = NTSC): DvdTrack[] => [
  { packets: T0, size, palette: DVD_PALETTE, language: 'eng' },
  { packets: T1, size, palette: DVD_PALETTE, language: 'por' },
]

/** Extracts a source stream exactly as the server does, for direct index checks. */
function extract(path: string, stream: number) {
  return execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-map',
      `0:${stream}`,
      '-c',
      'copy',
      '-avoid_negative_ts',
      'disabled',
      '-f',
      'matroska',
      'pipe:1',
    ],
    { maxBuffer: 256e6 },
  )
}

// ------------------------------------------------------------ parser units

test('DVD units resolve palette, contrast, two fields, control changes, timed erase/reuse, supersession and forced commands', async (t) => {
  const h = await dvdHarness(t)
  const path = await dvdVideo(join(h.media, 'units.mkv'), { seconds: 4, tracks: tracks() })
  const track = indexDvd(extract(path, 3))
  assert.equal(track.width, 720)
  assert.equal(track.height, 480)
  const at = (seconds: number) => Number(seconds.toFixed(9))
  const date = (units: number) => (units * 1024) / 90000
  assert.deepEqual(
    track.screens.map((s) => [
      at(s.at),
      s.objects.map((o) => [o.object, o.x, o.y, !!o.forced]),
      s.palette,
    ]),
    [
      [2, [[0, 100, 360, false]], 0],
      [at(2 + date(d(3))), [], -1],
      [at(2 + date(d(5))), [[0, 100, 360, false]], 1],
      // Same bitmap, new area: a new object definition for that placement.
      [at(2 + date(d(8))), [[1, 400, 100, false]], 1],
      [at(2 + date(d(11))), [[1, 400, 100, false]], 2],
      [17.5, [[2, 300, 200, true]], 3],
      // STA_DSP while forced keeps the forced display (no new screen).
      [at(17.5 + date(d(2))), [], -1],
      [21, [[3, 50, 50, false]], 4],
      [at(21 + date(d(1))), [[3, 50, 50, true]], 4],
      [at(21 + date(d(3))), [], -1],
      [25, [[4, 100, 360, false]], 0],
      // Unit 5 takes over at its first control sequence: unit 4's STP is abandoned.
      [26, [[5, 500, 300, false]], 5],
      [at(26 + date(d(2))), [], -1],
    ],
  )
  // Unit 6 is forced but fully transparent: nothing is drawn, no forced mark counted.
  assert.equal(track.forcedObjects, 2)
  // Palettes: four entries [Y, Cr, Cb, alpha × 17] from the codec-private RGB palette.
  const entry = (serial: number, value: number) => [
    ...track.palettes[serial].subarray(value * 4, value * 4 + 4),
  ]
  const yuv = (n: number, alpha = 255) => [...rgbToYCrCb(DVD_PALETTE[n]), alpha]
  assert.deepEqual(entry(0, 1), yuv(K.red))
  assert.deepEqual(entry(0, 3), yuv(K.blue))
  assert.equal(entry(0, 0)[3], 0, 'background contrast 0 is transparent')
  assert.deepEqual(entry(1, 2), yuv(K.cyan))
  assert.deepEqual(entry(2, 1), yuv(K.yellow, 8 * 17), 'contrast 8 → 136')
  // The BT.601 conversion equals the test's own independent formula.
  for (const c of DVD_PALETTE) {
    const [y, cb, cr] = bt601(c)
    assert.deepEqual(rgbToYCrCb(c), [y, cr, cb])
  }
  // Two-field RLE decodes exactly the authored rows (even rows from field 0).
  for (const [serial, img] of [
    [0, A],
    [2, B],
  ] as const) {
    const pixels = new Uint8Array(img.width * img.height)
    track.objects[serial].decode!(pixels)
    assert.deepEqual(pixels, img.pixels)
  }
  const stripes = indexDvd(extract(path, 4))
  const e = new Uint8Array(E.width * E.height)
  stripes.objects[1].decode!(e)
  assert.deepEqual(e, E.pixels, 'odd rows come from the bottom field')
  assert.equal(stripes.forcedObjects, 1)
  // Atlas pixels: straight alpha, pixel 0 transparent, contrast 8 blended in.
  const chunk = chunkCaptions(track, 13.5, 1)!
  assert.equal(chunk.overlays.length, 1)
  const plane = chunk.width * chunk.height
  const pixel = (x: number, y: number) => {
    const i = y * chunk.width + x
    return [
      chunk.atlas[i],
      chunk.atlas[2 * plane + i],
      chunk.atlas[plane + i],
      chunk.atlas[3 * plane + i],
    ]
  }
  assert.deepEqual(pixel(10, 10), yuv(K.yellow, 136))
  assert.deepEqual(pixel(100, 10), yuv(K.cyan))
  assert.deepEqual(pixel(100, 50), yuv(K.magenta))
  // Forced selection: only units 2 and 3's forced spans exist; chunks 0/1 are empty.
  assert.equal(chunkHasCaptions(track, 0, 16, 'forced-only'), false)
  assert.equal(chunkHasCaptions(track, 16, 8, 'forced-only'), true)
  assert.deepEqual(
    chunkCaptions(track, 16, 8, 'forced-only')!.overlays.map((o) => [
      at(o.from + 16),
      at(o.to + 16),
    ]),
    [
      [17.5, at(17.5 + date(d(2)))],
      [at(21 + date(d(1))), 24],
    ],
  )
})

/** Builds a one-track source and returns the index outcome (track or refusal). */
async function outcome(
  dir: string,
  name: string,
  track: Partial<DvdTrack> & { packets: DvdPacket[] },
  maximumBytes?: number,
) {
  const path = await dvdVideo(join(dir, `${name}.mkv`), {
    seconds: 2,
    size: { width: 320, height: 240 },
    tracks: [{ size: { width: 320, height: 240 }, palette: DVD_PALETTE, ...track }],
  })
  try {
    return indexDvd(extract(path, 3), maximumBytes)
  } catch (error) {
    return (error as Error).message
  }
}

test('malformed, unsupported or unknown DVD structure is refused before allocation, even when nothing is forced', async (t) => {
  const h = await dvdHarness(t)
  const g = image(40, 20, (x) => (x < 20 ? 1 : 2))
  const ok = (controls: DvdPacket['controls'], extra: Partial<DvdPacket> = {}): DvdPacket => ({
    at: 0.5,
    images: [g],
    controls,
    ...extra,
  })
  const base = show(g, 10, 10, [0, K.red, K.green, 0], [0, 15, 15, 0])
  const prefix = "These DVD captions can't be shown: "
  const cases: [string, Partial<DvdTrack> & { packets: DvdPacket[] }, string][] = [
    [
      'no-palette',
      { palette: null, packets: [ok([{ date: 0, commands: base }])] },
      'the caption palette is unknown.',
    ],
    [
      'no-size',
      { size: null, packets: [ok([{ date: 0, commands: base }])] },
      'the caption canvas size is unknown.',
    ],
    [
      'short-palette',
      { palette: DVD_PALETTE.slice(0, 15), packets: [ok([{ date: 0, commands: base }])] },
      'the caption palette is invalid.',
    ],
    [
      'moved',
      { extra: ['org: 10, 0'], packets: [ok([{ date: 0, commands: base }])] },
      'the caption header moves the captions.',
    ],
    [
      'custom',
      {
        extra: ['custom colors: ON, tridx: 1000, colors: 000000, ffffff, 000000, 000000'],
        packets: [ok([{ date: 0, commands: base }])],
      },
      'the caption header replaces the caption colours.',
    ],
    [
      'hd',
      {
        packets: [ok([{ date: 0, commands: base }], { mutate: (b) => (b.writeUInt16BE(0, 0), b) })],
      },
      'this track uses HD subpictures, which cannot be shown yet.',
    ],
    [
      'table',
      {
        packets: [
          ok([{ date: 0, commands: base }], {
            mutate: (b) => (b.writeUInt16BE(b.length - 2, 2), b),
          }),
        ],
      },
      'a caption packet has a malformed control table.',
    ],
    [
      'loop',
      {
        packets: [
          ok(
            [
              { date: 0, commands: base },
              { date: 10, commands: [{ type: 'stop' }] },
            ],
            {
              // The second sequence points back at the first: a loop.
              mutate: (b) => {
                const table = b.readUInt16BE(2)
                const second = b.readUInt16BE(table + 2)
                b.writeUInt16BE(table, second + 2)
                return b
              },
            },
          ),
        ],
      },
      'a caption control chain is malformed.',
    ],
    [
      'colcon',
      {
        packets: [ok([{ date: 0, commands: [...base, { type: 'raw', bytes: [7, 0, 4, 0, 0] }] }])],
      },
      'this track uses colour-change regions, which cannot be shown yet.',
    ],
    [
      'unknown',
      { packets: [ok([{ date: 0, commands: [{ type: 'raw', bytes: [0x42] }, ...base] }])] },
      'a caption packet contains an unknown command.',
    ],
    [
      'unterminated',
      {
        packets: [
          ok([{ date: 0, commands: base }], { mutate: (b) => b.subarray(0, b.length - 1) }),
        ],
      },
      'a caption packet is truncated.',
    ],
    [
      'outside',
      { packets: [ok([{ date: 0, commands: show(g, 300, 10, [0, 1, 2, 0], [0, 15, 15, 0]) }])] },
      'a caption image lies outside its canvas.',
    ],
    [
      'inverted',
      {
        packets: [
          ok([
            {
              date: 0,
              commands: [{ type: 'area', x1: 30, x2: 10, y1: 0, y2: 9 }, ...base.slice(0, 2)],
            },
          ]),
        ],
      },
      'a caption area is malformed.',
    ],
    [
      'offsets',
      {
        packets: [
          ok([
            {
              date: 0,
              commands: [
                ...base.slice(0, 3),
                { type: 'raw', bytes: [6, 0xff, 0xf0, 0, 4] },
                { type: 'start' },
              ],
            },
          ]),
        ],
      },
      'a caption image lies outside its pixel data.',
    ],
    [
      'row',
      // A run longer than the line: the area is narrower than the authored image.
      {
        packets: [
          ok([
            {
              date: 0,
              commands: [
                ...base.slice(0, 2),
                { type: 'area', x1: 10, x2: 24, y1: 10, y2: 29 },
                { type: 'image', image: 0 },
                { type: 'start' },
              ],
            },
          ]),
        ],
      },
      'a caption image has a malformed row.',
    ],
    [
      'truncated-rle',
      // Taller than the authored fields: the pixel data runs out.
      {
        packets: [
          ok([
            {
              date: 0,
              commands: [
                ...base.slice(0, 2),
                { type: 'area', x1: 10, x2: 49, y1: 10, y2: 99 },
                { type: 'image', image: 0 },
                { type: 'start' },
              ],
            },
          ]),
        ],
      },
      'a caption image has truncated pixel data.',
    ],
    [
      'backwards',
      {
        packets: [
          ok([
            { date: 20, commands: base },
            { date: 10, commands: [{ type: 'stop' }] },
          ]),
        ],
      },
      'caption control times go backwards.',
    ],
    [
      'many-controls',
      {
        packets: [
          ok(
            Array.from({ length: DVD_LIMITS.controlsPerPacket + 1 }, (_, i) => ({
              date: i,
              commands: i ? [] : base,
            })),
          ),
        ],
      },
      'a caption packet has too many control sequences.',
    ],
    [
      'uncoloured',
      {
        packets: [
          ok([
            {
              date: 0,
              commands: [area(10, 10, g), { type: 'image', image: 0 }, { type: 'start' }],
            },
          ]),
        ],
      },
      'a caption is shown without its colours, contrast or area.',
    ],
    [
      // A malformed, never-shown, unforced unit after a valid forced one still refuses.
      'hidden-malformed',
      {
        packets: [
          ok([{ date: 0, commands: show(g, 10, 10, [0, 1, 2, 0], [0, 15, 15, 0], 'forced') }]),
          {
            at: 1,
            images: [g],
            controls: [
              {
                date: 0,
                commands: [
                  ...base.slice(0, 2),
                  { type: 'area', x1: 10, x2: 24, y1: 10, y2: 29 },
                  { type: 'image', image: 0 },
                ],
              },
            ],
          },
        ],
      },
      'a caption image has a malformed row.',
    ],
  ]
  for (const [name, track, reason] of cases)
    assert.equal(await outcome(h.media, name, track), prefix + reason, name)
  // Index budget: reserved before allocation, exact boundary.
  const valid = await outcome(h.media, 'budget', { packets: [ok([{ date: 0, commands: base }])] })
  assert.equal(typeof valid, 'object')
  const bytes = (valid as { bytes: number }).bytes
  assert.equal(
    (
      (await outcome(
        h.media,
        'budget-exact',
        { packets: [ok([{ date: 0, commands: base }])] },
        bytes,
      )) as { bytes: number }
    ).bytes,
    bytes,
  )
  assert.equal(
    await outcome(
      h.media,
      'budget-short',
      { packets: [ok([{ date: 0, commands: base }])] },
      bytes - 1,
    ),
    prefix + 'the caption index exceeds its memory budget.',
  )
  // Header facts are exact; a bounding box is never a canvas.
  assert.deepEqual(
    readCodecPrivate(Buffer.from(`size: 720x576\npalette: ${'000000, '.repeat(15)}ffffff\n`)).size,
    {
      width: 720,
      height: 576,
    },
  )
  assert.throws(
    () => readCodecPrivate(Buffer.from('size: 720x576\nsize: 720x480\n')),
    /repeats its canvas size/,
  )
  assert.throws(() => readCodecPrivate(Buffer.from('size: 0x576\n')), /canvas size is invalid/)
  assert.throws(
    () => readCodecPrivate(Buffer.alloc(DVD_LIMITS.codecPrivateBytes + 1, 32)),
    /header is too large/,
  )
})

test('extracted Matroska structure is validated: lacing, other codecs, scales and lengths refuse', async (t) => {
  const h = await dvdHarness(t)
  const g = image(40, 20, () => 1)
  const path = await dvdVideo(join(h.media, 'mkv.mkv'), {
    seconds: 2,
    size: { width: 320, height: 240 },
    tracks: [
      {
        size: { width: 320, height: 240 },
        palette: DVD_PALETTE,
        packets: [
          {
            at: 0.5,
            images: [g],
            controls: [{ date: 0, commands: show(g, 1, 1, [0, 1, 0, 0], [0, 15, 0, 0]) }],
          },
        ],
      },
    ],
  })
  const data = extract(path, 3)
  assert.equal(indexDvd(data).screens.length, 1)
  const mutate = (find: number[], replace: (b: Buffer, at: number) => void) => {
    const copy = Buffer.from(data),
      at = copy.indexOf(Buffer.from(find))
    assert.ok(at > 0)
    replace(copy, at)
    try {
      indexDvd(copy)
      return 'indexed'
    } catch (error) {
      return (error as Error).message
    }
  }
  // S_VOBSUB → S_VOBSUC.
  assert.match(
    mutate([...Buffer.from('S_VOBSUB')], (b, at) => (b[at + 7] = 0x43)),
    /not a DVD caption track/,
  )
  // TimestampScale 1 ms → 1.000001 ms (any rounding would hide exact times).
  assert.match(
    mutate([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40], (b, at) => (b[at + 6] = 0x41)),
    /exact milliseconds/,
  )
  // SimpleBlock flags: Xiph lacing.
  assert.match(
    mutate([0x1f, 0x43, 0xb6, 0x75], (b, at) => {
      // Cluster ID, its size, the cluster Timestamp element, then the first SimpleBlock.
      const vint = (byte: number) => Math.clz32(byte) - 23
      let p = at + 4
      p += vint(b[p])
      // FFmpeg starts each cluster with a CRC-32 element (0xBF, size 4).
      if (b[p] === 0xbf) p += 6
      assert.equal(b[p], 0xe7)
      p += 2 + (b[p + 1] & 0x7f)
      assert.equal(b[p], 0xa3)
      b[p + 1 + vint(b[p + 1]) + 3] |= 0x02
    }),
    /malformed/,
  )
  // A truncated file and a child overrunning its parent refuse visibly.
  assert.match(
    (() => {
      try {
        indexDvd(data.subarray(0, data.length - 3))
        return ''
      } catch (e) {
        return (e as Error).message
      }
    })(),
    /malformed|truncated/,
  )
  assert.match(
    (() => {
      try {
        indexDvd(Buffer.from('not matroska'))
        return ''
      } catch (e) {
        return (e as Error).message
      }
    })(),
    /malformed/,
  )
})

test('a tiny visible area never dodges the full decoded-image budget; chunk screen and atlas bounds hold', async (t) => {
  const h = await dvdHarness(t)
  // 2400x1800 bitmaps are 4.1 Mi decoded pixels each, though only one pixel is opaque.
  const big = image(2400, 1800, (x, y) => (x === 0 && y === 0 ? 1 : 0))
  const result = await outcome(h.media, 'huge', {
    size: { width: 2400, height: 1800 },
    packets: [
      {
        at: 0.2,
        images: [big],
        controls: [{ date: 0, commands: show(big, 0, 0, [0, 1, 0, 0], [0, 15, 0, 0]) }],
      },
    ],
  })
  assert.equal(typeof result, 'object', String(result))
  assert.throws(() => chunkCaptions(result as never, 0, 1), /decoded image memory budget/)
  // More than 48 distinct screens in one chunk is a visible 503, never dropped cues.
  const g = image(20, 10, () => 1)
  const dense = await outcome(h.media, 'dense', {
    packets: Array.from({ length: 60 }, (_, i) => ({
      at: 0.1 + i * 0.02,
      images: [g],
      controls: [
        { date: 0, commands: show(g, (i % 10) * 25, 10, [0, 1 + (i % 3), 0, 0], [0, 15, 0, 0]) },
      ],
    })),
  })
  assert.throws(() => chunkCaptions(dense as never, 0, 2), /change too often/)
  // Full-canvas areas: 6 × 720x576 screens exceed the 4 Mi atlas bound in one chunk.
  const full = image(720, 576, (x) => (x < 4 ? 1 : 0))
  const wide = await outcome(h.media, 'wide', {
    size: { width: 720, height: 576 },
    packets: Array.from({ length: 12 }, (_, i) => ({
      at: 0.1 + i * 0.1,
      images: [full],
      controls: [{ date: 0, commands: show(full, 0, 0, [0, 1 + (i % 2), 0, 0], [0, 15, 0, 0]) }],
    })),
  })
  assert.throws(
    () => chunkCaptions(wide as never, 0, 2),
    /too large for the bounded renderer|decoded image memory budget/,
  )
})

test('DVD capability: anamorphic and PAL/NTSC shapes are offered; HDR, rotation, inexact clocks and canvas mismatches are honest refusals', () => {
  const video = { width: 720, height: 480, sample_aspect_ratio: '32:27' }
  const stream = { codec_name: 'dvd_subtitle', time_base: '1/1000', width: 720, height: 480 }
  const ok = { available: true, reason: null }
  for (const sar of ['8:9', '32:27', '16:15', '64:45', '1:1', undefined])
    assert.deepEqual(dvdCapability(stream, { ...video, sample_aspect_ratio: sar }, 60, '1.5'), ok)
  assert.match(
    dvdCapability(stream, { ...video, color_transfer: 'smpte2084' }, 60, 0).reason!,
    /HDR/,
  )
  assert.match(
    dvdCapability(stream, { ...video, tags: { rotate: '90' } }, 60, 0).reason!,
    /rotated/,
  )
  assert.match(
    dvdCapability({ ...stream, time_base: '1/90000' }, video, 60, 0).reason!,
    /timing cannot be kept exact/,
  )
  assert.match(dvdCapability(stream, video, 60, '0.0005').reason!, /timing cannot be kept exact/)
  assert.match(
    dvdCapability(stream, { ...video, width: 704 }, 60, 0).reason!,
    /canvas does not match/,
  )
  assert.match(
    dvdCapability(stream, { ...video, sample_aspect_ratio: '-1:2' }, 60, 0).reason!,
    /pixel shape/,
  )
  assert.match(dvdCapability(stream, video, 14 * 3600, 0).reason!, /too long/)
  // An unknown probed canvas is decided authoritatively when the track is chosen.
  assert.deepEqual(
    dvdCapability({ codec_name: 'dvd_subtitle', time_base: '1/1000' }, video, 60, 0),
    ok,
  )
})

// ------------------------------------------------------------ handler

type Harness = Awaited<ReturnType<typeof dvdHarness>>
/** Every frame of `chunk` against the authored truth (and the FFmpeg reference when given). */
function checkChunk(
  body: Buffer,
  level: { width: number; videoHeight: number },
  coded: { width: number; height: number },
  first: number,
  count: number,
  times: number[],
  packets: DvdPacket[],
  points: [number, number][],
  forcedOnly: boolean,
  what: string,
  reference?: Map<number, (x: number, y: number) => Yuv>,
) {
  const frames = decodeFrames(body, level.width, level.videoHeight, coded.height)
  assert.deepEqual(
    frames.map((f) => f.index),
    Array.from({ length: count }, (_, i) => first + i),
    `${what}: exactly source frames ${first}–${first + count - 1}`,
  )
  const sx = level.width / coded.width,
    sy = level.videoHeight / coded.height
  let drawn = 0
  for (const frame of frames) {
    const state = dvdState(packets, times[frame.index], forcedOnly)
    for (const [x, y] of points) {
      const want = dvdPixel(state, DVD_PALETTE, x, y, BG)
      const got = frame.at((x + 0.5) * sx - 0.5, (y + 0.5) * sy - 0.5)
      const where = `${what} frame ${frame.index} (${times[frame.index].toFixed(3)} s) at ${x},${y}: got ${got} want ${want}`
      assert.ok(near(got, want), where)
      if (distinct(want, BG)) drawn++
      if (reference) {
        const ref = reference.get(frame.index)!(x, y)
        assert.ok(near(ref, want, 4), `reference ${where}: FFmpeg ${ref}`)
      }
    }
  }
  return drawn
}

async function source(
  h: Harness,
  name: string,
  extra: Partial<Parameters<typeof dvdVideo>[1]> = {},
) {
  const path = await dvdVideo(join(h.media, 'film', `${name}.mkv`), {
    seconds: 30,
    sar: '32:27',
    strip: true,
    tracks: tracks(),
    text: true,
    ...extra,
  })
  h.file(name, path)
  return path
}

test('the original DVD fixture holds the last picture only when its AAC packets extend past video', async (t) => {
  const h = await dvdHarness(t),
    path = await source(h, 'aac-tail', { aacPrimingLead: true })
  const times = sourceFrameTimes(path)
  assert.equal(times.length, 720)
  const probe = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a',
        '-show_entries',
        'packet=pts_time,duration_time:format=start_time',
        '-of',
        'json',
        path,
      ],
      { encoding: 'utf8' },
    ),
  )
  const audioEnd =
    Math.max(
      ...probe.packets.map(
        (packet: { pts_time: string; duration_time: string }) =>
          Number(packet.pts_time) + Number(packet.duration_time),
      ),
    ) - Number(probe.format.start_time)
  const tail = Math.round((audioEnd - times[0] - 720 / 24) * 90000)
  assert.ok(tail >= 0 && tail < 90000 / 24)
  const session = await h.open('aac-tail', { mode: 'auto', burnInSubtitleTrack: 3 })
  const level = session.levels.find((candidate) => candidate.id === '240')!
  const last = await h.segment(session, 240, 3)
  assert.deepEqual(
    decodeFrames(last.body, level.width, level.videoHeight, NTSC.height).map(
      (frame) => frame.index,
    ),
    [...Array.from({ length: 144 }, (_, i) => 576 + i), ...(tail > 0 ? [719] : [])],
  )
  await h.call(`playback/${session.id}/stop`, 'POST', {})
})

test('both routes burn All, Forced and Off from DVD tracks frame-exactly on 16:9 NTSC, against authored truth and FFmpeg', async (t) => {
  const h = await dvdHarness(t)
  // A PGS track on the same anamorphic file keeps its non-square refusal.
  const pgs = encodeSup(
    [
      {
        at: 1,
        state: 'epoch',
        palette: [[1, 63, 240, 102, 255]],
        define: [{ id: 1, width: 40, height: 20, color: 1 }],
        show: [{ id: 1, x: 10, y: 400 }],
      },
    ],
    NTSC,
  )
  const path = await source(h, 'wide', { pgs })
  const hash = await sha(path)
  const times = sourceFrameTimes(path)
  assert.equal(times.length, 720)
  // Coded points of track 1, plus two adjacent rows of its two-field image.
  const fields: [number, number][] = [
    [500, 80],
    [500, 81],
  ]
  const reference = {
    all: await referenceSamples(path, 4, 720, 480, [...T1_POINTS, ...fields]),
    forced: await referenceSamples(path, 4, 720, 480, [...T1_POINTS, ...fields], true),
  }
  // FFmpeg's decode agrees with the authored truth on palette, contrast and
  // field order on every frame (exact coded pixels, no encoder in between).
  for (const [forcedOnly, samples] of [
    [false, reference.all],
    [true, reference.forced],
  ] as const)
    for (const [k, at] of samples)
      for (const [x, y] of [...T1_POINTS, ...fields]) {
        const want = dvdPixel(dvdState(T1, times[k], forcedOnly), DVD_PALETTE, x, y, BG)
        const got = at(x, y)
        // The reference overlays onto 4:2:0 video, so alternating rows share chroma.
        const ok = fields.some(([fx, fy]) => fx === x && fy === y)
          ? Math.abs(got[0] - want[0]) <= 4
          : near(got, want, 4)
        assert.ok(ok, `FFmpeg frame ${k} ${x},${y}: ${got} vs ${want}`)
      }
  const offer = await h.open('wide', { mode: 'auto' })
  assert.equal(offer.burnInSubtitleTrack, null, 'nothing is chosen by preference')
  assert.equal(offer.width, 853)
  assert.equal(offer.height, 480)
  assert.deepEqual(
    offer.levels.map((l) => [l.id, l.width, l.videoHeight]),
    [
      ['144', 254, 144],
      ['240', 426, 240],
      ['360', 638, 360],
      ['480', 852, 480],
    ],
  )
  assert.deepEqual(
    offer.subtitles.map((s) => [s.index, s.codec, s.supported, s.url, s.burnIn]),
    [
      [3, 'dvd_subtitle', false, null, { available: true, reason: null }],
      [4, 'dvd_subtitle', false, null, { available: true, reason: null }],
      [
        5,
        'hdmv_pgs_subtitle',
        false,
        null,
        {
          available: false,
          reason: 'Burned-in captions are not available for non-square pixels yet.',
        },
      ],
      [6, 'subrip', true, `/api/playback/${offer.id}/subtitle/6.vtt?profile=${h.ownerId}`, null],
    ],
  )
  const level = offer.levels.find((l) => l.id === '240')!
  const plan = [
    [0, 192],
    [192, 192],
    [384, 192],
    [576, 144],
  ]
  const off = await h.open('wide', { mode: 'auto' })
  const offChunks = new Map<number, Buffer>()
  for (const i of [3, 2, 1, 0]) offChunks.set(i, (await h.segment(off, 240, i)).body)
  const scratch = join(h.root, 'packets.ts')
  for (const route of ['versions', 'legacy'] as const) {
    const all = await h.open('wide', { mode: 'auto', burnInSubtitleTrack: 3 }, route)
    assert.equal(all.burnInSubtitleTrack, 3)
    assert.equal(all.burnInSubtitleMode, 'all')
    const forced = await h.open(
      'wide',
      { mode: 'auto', burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced-only' },
      route,
    )
    assert.equal(forced.burnInSubtitleMode, 'forced-only')
    // Out of order: no chunk depends on an earlier render.
    for (const i of [3, 2, 1, 0]) {
      const [first, count] = plan[i]
      const chunk = (await h.segment(all, 240, i)).body
      const drawn = checkChunk(
        chunk,
        level,
        NTSC,
        first,
        count,
        times,
        T0,
        T0_POINTS,
        false,
        `${route} T0 all chunk ${i}`,
      )
      assert.ok(drawn > 0, `chunk ${i} draws captions`)
      const plain = offChunks.get(i)!
      assert.ok(!chunk.equals(plain))
      // Source pictures, timestamps and audio stay exactly the Off rendition's.
      const a = streamPackets(chunk, 'v:0', scratch),
        b = streamPackets(plain, 'v:0', scratch)
      assert.deepEqual(a.times, b.times, 'video timestamps unchanged')
      assert.ok(
        streamPackets(chunk, 'a:0', scratch).payload.equals(
          streamPackets(plain, 'a:0', scratch).payload,
        ),
        'audio unchanged',
      )
      const f = (await h.segment(forced, 240, i)).body
      if (i < 2)
        assert.ok(f.equals(plain), `Forced chunk ${i} with nothing forced is the Off rendition`)
      else
        checkChunk(
          f,
          level,
          NTSC,
          first,
          count,
          times,
          T0,
          T0_POINTS,
          true,
          `${route} T0 forced chunk ${i}`,
        )
    }
    if (route === 'legacy') continue
    // Track 1 is simple enough for FFmpeg's decoder to be an independent reference.
    const simple = await h.open('wide', { mode: 'auto', burnInSubtitleTrack: 4 })
    const simpleForced = await h.open('wide', {
      mode: 'auto',
      burnInSubtitleTrack: 4,
      burnInSubtitleMode: 'forced-only',
    })
    for (const i of [0, 1, 2, 3]) {
      const [first, count] = plan[i]
      checkChunk(
        (await h.segment(simple, 240, i)).body,
        level,
        NTSC,
        first,
        count,
        times,
        T1,
        T1_POINTS,
        false,
        `T1 all ${i}`,
        reference.all,
      )
      const f = (await h.segment(simpleForced, 240, i)).body
      if (i === 0 || i === 1)
        checkChunk(
          f,
          level,
          NTSC,
          first,
          count,
          times,
          T1,
          T1_POINTS,
          true,
          `T1 forced ${i}`,
          reference.forced,
        )
      else assert.ok(f.equals(offChunks.get(i)!), `T1 forced chunk ${i} is Off`)
    }
    // Field order on the full-height rung: even coded rows white, odd rows blue.
    const tall = offer.levels.find((l) => l.id === '480')!
    const frames = decodeFrames(
      (await h.segment(simple, 480, 0)).body,
      tall.width,
      tall.videoHeight,
      480,
    )
    const k = frames.findIndex((f) => f.index === 168)
    const x = 500 * (tall.width / 720)
    assert.ok(
      frames[k].at(x, 80)[0] > 180 && frames[k].at(x, 81)[0] < 110,
      `rows 80/81: ${frames[k].at(x, 80)} ${frames[k].at(x, 81)}`,
    )
  }
  // The selected audio track and a cap keep the captions.
  const por = await h.open('wide', {
    mode: 'auto',
    burnInSubtitleTrack: 3,
    audioTrack: 2,
    cap: 144,
  })
  assert.deepEqual(
    por.levels.map((l) => l.id),
    ['144'],
  )
  assert.equal(por.selectedAudio, 2)
  const small = (await h.segment(por, 144, 1)).body
  assert.ok(Math.abs((await tone(small)) - 1320) < 60)
  checkChunk(small, por.levels[0], NTSC, 192, 192, times, T0, T0_POINTS, false, 'por 144p')
  assert.equal(await sha(path), hash, 'source unchanged')
  const stats = playbackStats(h.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})

test('PAL and NTSC coded canvases with 4:3 and 16:9 sample aspects compose in coded coordinates and display square-pixel output', async (t) => {
  const h = await dvdHarness(t)
  const box = image(200, 60, () => 1)
  for (const [name, size, sar, display] of [
    ['ntsc43', { width: 720, height: 480 }, '8:9', [640, 480]],
    ['ntsc169', { width: 720, height: 480 }, '32:27', [853, 480]],
    ['pal43', { width: 720, height: 576 }, '16:15', [768, 576]],
    ['pal169', { width: 720, height: 576 }, '64:45', [1024, 576]],
  ] as const) {
    const path = await dvdVideo(join(h.media, 'film', `${name}.mkv`), {
      seconds: 4,
      size,
      sar,
      strip: true,
      tracks: [
        {
          size,
          palette: DVD_PALETTE,
          packets: [
            {
              at: 0,
              images: [box],
              controls: [
                { date: 0, commands: show(box, 200, 300, [0, K.white, 0, 0], [0, 15, 0, 0]) },
              ],
            },
          ],
        },
      ],
    })
    h.file(name, path)
    const session = await h.open(name, { mode: 'auto', burnInSubtitleTrack: 3 })
    assert.deepEqual([session.width, session.height], display, `${name} display size`)
    const master = await (await h.resource(session, 'master.m3u8')).text()
    for (const l of session.levels) {
      assert.match(master, new RegExp(`RESOLUTION=${l.width}x${l.videoHeight}`))
      // Square output pixels at the display aspect (rounded to even sizes).
      assert.ok(
        Math.abs(l.width / l.videoHeight - display[0] / display[1]) < 0.02,
        `${name} ${l.id} aspect`,
      )
    }
    for (const level of [session.levels[0], session.levels.at(-1)!]) {
      const frames = decodeFrames(
        (await h.segment(session, Number(level.id), 0)).body,
        level.width,
        level.videoHeight,
        size.height,
      )
      const frame = frames[12]
      const sx = level.width / size.width,
        sy = level.videoHeight / size.height
      const row = Math.round(330 * sy),
        column = Math.round(300 * sx)
      const lit = (x: number, y: number) => frame.at(x, y)[0] > 180
      // Edges of the coded box [200, 400) × [300, 360) after the display transform.
      const left = Array.from({ length: level.width }, (_, x) => x).find((x) => lit(x, row))!
      const right = Array.from({ length: level.width }, (_, x) => level.width - 1 - x).find((x) =>
        lit(x, row),
      )!
      const top = Array.from({ length: level.videoHeight }, (_, y) => y).find((y) =>
        lit(column, y),
      )!
      const bottom = Array.from(
        { length: level.videoHeight },
        (_, y) => level.videoHeight - 1 - y,
      ).find((y) => lit(column, y))!
      const edge = (got: number, want: number, label: string) =>
        assert.ok(Math.abs(got - want) <= 1.5, `${name} ${level.id} ${label}: ${got} vs ${want}`)
      edge(left, 200 * sx, 'left')
      edge(right + 1, 400 * sx, 'right')
      edge(top, 300 * sy, 'top')
      edge(bottom + 1, 360 * sy, 'bottom')
    }
  }
})

test('a DVD track in an MP4 container renders too; unknown canvases and unsupported shapes are refused before output', async (t) => {
  const h = await dvdHarness(t)
  const box = image(100, 40, () => 1)
  const packets: DvdPacket[] = [
    {
      at: 1,
      images: [box],
      controls: [{ date: 0, commands: show(box, 100, 100, [0, K.green, 0, 0], [0, 15, 0, 0]) }],
    },
  ]
  const mkv = await dvdVideo(join(h.media, 'film', 'mp4-source.mkv'), {
    seconds: 4,
    size: { width: 320, height: 240 },
    tracks: [{ size: { width: 320, height: 240 }, palette: DVD_PALETTE, packets }],
    aacPrimingLead: true,
  })
  const mp4 = join(h.media, 'film', 'dvd.mp4')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    mkv,
    '-map',
    '0',
    '-c',
    'copy',
    '-f',
    'mp4',
    '-y',
    mp4,
  ])
  h.file('mp4', mp4)
  const session = await h.open('mp4', { mode: 'auto', burnInSubtitleTrack: 3 })
  const level = session.levels.find((l) => l.id === '240')!
  const [frame] = decodeFrames(
    (await h.segment(session, 240, 0)).body,
    level.width,
    level.videoHeight,
    240,
  ).slice(40, 41)
  // The MP4 palette is a YUV round trip of the RGB one: within a few levels.
  const [y, cb, cr] = bt601(DVD_PALETTE[K.green])
  assert.ok(near(frame.at(150, 120), [y, cb, cr], 12), String(frame.at(150, 120)))
  assert.ok(near(frame.at(20, 200), [126, 128, 128], 6))
  // 704-wide NTSC video with the usual 720x480 canvas: offered unavailable, refused.
  const narrow = await dvdVideo(join(h.media, 'film', 'narrow.mkv'), {
    seconds: 3,
    size: { width: 704, height: 480 },
    sar: '10:11',
    tracks: [{ size: NTSC, palette: DVD_PALETTE, packets }],
  })
  h.file('narrow', narrow)
  const offered = await h.open('narrow', { mode: 'auto' })
  assert.deepEqual(offered.subtitles[0].burnIn, {
    available: false,
    reason: 'The DVD caption canvas does not match the video picture.',
  })
  assert.deepEqual(await h.status('narrow', { mode: 'auto', burnInSubtitleTrack: 3 }), {
    status: 409,
    message: 'The DVD caption canvas does not match the video picture.',
  })
  // Unknown canvas or palette: the probe cannot tell; choosing it refuses with the exact reason.
  for (const [name, track, reason] of [
    [
      'nosize',
      { size: null, palette: DVD_PALETTE },
      "These DVD captions can't be shown: the caption canvas size is unknown.",
    ],
    [
      'nopalette',
      { size: { width: 320, height: 240 }, palette: null },
      "These DVD captions can't be shown: the caption palette is unknown.",
    ],
  ] as const) {
    const path = await dvdVideo(join(h.media, 'film', `${name}.mkv`), {
      seconds: 3,
      size: { width: 320, height: 240 },
      tracks: [{ ...track, packets }],
    })
    h.file(name, path)
    for (const route of ['versions', 'legacy'] as const)
      assert.deepEqual(await h.status(name, { mode: 'auto', burnInSubtitleTrack: 3 }, route), {
        status: 409,
        message: reason,
      })
  }
  // HDR and rotation stay honest refusals.
  const sdr = await dvdVideo(join(h.media, 'film', 'sdr.mkv'), {
    seconds: 3,
    size: { width: 320, height: 240 },
    tracks: [{ size: { width: 320, height: 240 }, palette: DVD_PALETTE, packets }],
  })
  const hdr = join(h.media, 'film', 'hdr.mkv')
  // PQ transfer signalled in the H.264 stream itself, as the PGS suite does.
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    sdr,
    '-map',
    '0',
    '-c',
    'copy',
    '-bsf:v',
    'h264_metadata=transfer_characteristics=16:colour_primaries=9:matrix_coefficients=9',
    '-y',
    hdr,
  ])
  h.file('hdr', hdr)
  assert.deepEqual(await h.status('hdr', { mode: 'auto', burnInSubtitleTrack: 3 }), {
    status: 409,
    message: 'Burned-in captions are not available for HDR video yet.',
  })
  assert.equal(playbackStats(h.store).active, 0)
})

test('Forced captions only needs real FSTA_DSP marks; a forced disposition or language is never evidence', async (t) => {
  const h = await dvdHarness(t)
  const box = image(100, 40, () => 1)
  const path = await dvdVideo(join(h.media, 'film', 'disposition.mkv'), {
    seconds: 4,
    size: { width: 320, height: 240 },
    tracks: [
      {
        size: { width: 320, height: 240 },
        palette: DVD_PALETTE,
        language: 'eng',
        packets: [
          {
            at: 1,
            images: [box],
            controls: [{ date: 0, commands: show(box, 10, 10, [0, 1, 0, 0], [0, 15, 0, 0]) }],
          },
        ],
      },
    ],
    disposition: ['-disposition:s:0', 'forced'],
  })
  h.file('disposition', path)
  assert.match(JSON.stringify(probeStreams(path).streams[3]), /dvd_subtitle/)
  const message =
    'This caption track marks none of its captions as forced, so Forced captions only has nothing to show. Choose All captions or turn captions off.'
  for (const route of ['versions', 'legacy'] as const)
    assert.deepEqual(
      await h.status(
        'disposition',
        { mode: 'auto', burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced-only' },
        route,
      ),
      { status: 409, message },
    )
  assert.equal(playbackStats(h.store).active, 0, 'refused before any session')
  const all = await h.open('disposition', { mode: 'auto', burnInSubtitleTrack: 3 })
  assert.equal(all.burnInSubtitleMode, 'all')
})

test('cache identity separates Off, All, Forced, tracks and formats for concurrent viewers; caption-free chunks reuse Off', async (t) => {
  const h = await dvdHarness(t)
  await source(h, 'cache', {
    seconds: 24,
    sar: undefined,
    size: NTSC,
    pgs: encodeSup(
      [
        {
          at: 1,
          state: 'epoch',
          palette: [[1, 63, 240, 102, 255]],
          define: [{ id: 1, width: 40, height: 20, color: 1 }],
          show: [{ id: 1, x: 100, y: 360 }],
        },
      ],
      NTSC,
    ),
  })
  const second = await h.device()
  const sessions = {
    off: await h.open('cache', { mode: 'auto' }),
    dvd: await h.open('cache', { mode: 'auto', burnInSubtitleTrack: 3 }, 'versions', second),
    forced: await h.open('cache', {
      mode: 'auto',
      burnInSubtitleTrack: 3,
      burnInSubtitleMode: 'forced-only',
    }),
    other: await h.open('cache', { mode: 'auto', burnInSubtitleTrack: 4 }, 'versions', second),
    pgs: await h.open('cache', { mode: 'auto', burnInSubtitleTrack: 5 }),
  }
  // Each capability binding is output-scoped: DVD All/Forced, other stream and PGS differ.
  const bindings = Object.values(sessions).map(
    (s) => (s.capabilities as { binding: string }).binding,
  )
  assert.equal(new Set(bindings).size, 5)
  const before = playbackStats(h.store).renders
  const [off, dvd, forced, other, pgs] = await Promise.all([
    h.segment(sessions.off, 144, 0),
    h.segment(sessions.dvd, 144, 0, second),
    h.segment(sessions.forced, 144, 0),
    h.segment(sessions.other, 144, 0, second),
    h.segment(sessions.pgs, 144, 0),
  ])
  // Forced chunk 0 shows nothing: it is the Off render itself (one render, shared).
  assert.ok(forced.body.equals(off.body))
  assert.equal(playbackStats(h.store).renders - before, 4)
  const bodies = [off, dvd, other, pgs].map((x) => x.body)
  for (let i = 0; i < bodies.length; i++)
    for (let j = i + 1; j < bodies.length; j++)
      assert.ok(!bodies[i].equals(bodies[j]), `${i} ≠ ${j}`)
  // The PGS caption is its own output, drawn where the PGS track places it.
  const level = sessions.pgs.levels[0]
  const frames = decodeFrames(pgs.body, level.width, level.videoHeight, 480)
  assert.ok(distinct(frames[30].at(120 * (level.width / 720), 370 * (level.videoHeight / 480)), BG))
  // Exact hits are reused; nothing re-renders.
  const renders = playbackStats(h.store).renders
  const again = await h.segment(sessions.dvd, 144, 0, second)
  assert.ok(again.body.equals(dvd.body))
  assert.equal(playbackStats(h.store).renders, renders)
  assert.equal((await h.cacheFiles('.sup')).length, 3, 'one extracted stream per bitmap track')
})

test('strict validation, raw denial, profile/age/source changes and late extraction keep DVD sessions honest', async (t) => {
  const h = await dvdHarness(t)
  const path = await source(h, 'strict', { seconds: 20, sar: undefined, size: NTSC })
  for (const [body, status, reason] of [
    [{ mode: 'direct', burnInSubtitleTrack: 3 }, 409, /need Auto/],
    [{ mode: 'remux', burnInSubtitleTrack: 3 }, 409, /need Auto/],
    [{ mode: 'auto', burnInSubtitleTrack: 5 }, 400, /shown as text/],
    [{ mode: 'auto', burnInSubtitleTrack: 1 }, 400, /Choose a caption track/],
    [{ mode: 'auto', burnInSubtitleTrack: 99 }, 400, /Choose a caption track/],
    [
      { mode: 'auto', burnInSubtitleTrack: 3, burnInSubtitleMode: 'forced' },
      400,
      // The strict version route's schema refuses it before the playback check.
      /All captions or Forced|Check the fields/,
    ],
    [{ mode: 'auto', burnInSubtitleMode: 'all' }, 400, /Choose a burned-in caption track/],
  ] as const)
    for (const route of ['versions', 'legacy'] as const) {
      const result = await h.status('strict', body, route)
      assert.equal(result.status, status, JSON.stringify([route, body, result]))
      assert.match(result.message, reason)
    }
  const s = await h.open('strict', { mode: 'auto', burnInSubtitleTrack: 3 })
  for (const resource of ['subtitle/3.vtt', 'original', 'remux.mp4'])
    assert.equal((await h.resource(s, resource)).status, 404, resource)
  // The text track remains a WebVTT track.
  assert.equal((await h.resource(s, 'subtitle/5.vtt')).status, 200)
  // Age rating and title rebinding end the session.
  await h.segment(s, 144, 0)
  h.store.run("UPDATE files SET title_id='show' WHERE id='strict'")
  assert.equal((await h.resource(s, 'segment/144/1.ts')).status, 404)
  h.store.run("UPDATE files SET title_id='film' WHERE id='strict'")
  const teen = await h.device('teen')
  const young = await h.open('strict', { mode: 'auto', burnInSubtitleTrack: 3 }, 'versions', teen)
  assert.equal((await h.resource(young, 'segment/144/0.ts', teen)).status, 200)
  h.store.run("UPDATE titles SET age_rating=16 WHERE id='film'")
  assert.notEqual((await h.resource(young, 'segment/144/1.ts', teen)).status, 200)
  h.store.run("UPDATE titles SET age_rating=12 WHERE id='film'")
  // A real profile switch while the first extraction of track 4 runs fails that start.
  const pending = startPlayback(h.store, h.owner(), h.first.token, {
    fileId: 'strict',
    mode: 'auto',
    burnInSubtitleTrack: 4,
  })
  await selectProfile(h.store, h.first.token, 'teen')
  await assert.rejects(pending, /active profile changed/)
  await selectProfile(h.store, h.first.token, h.ownerId)
  // The shared extraction completed under its own claim and stays cached.
  const extracted = (await h.cacheFiles('.sup')).length
  assert.equal(extracted, 2)
  // Replacing the source ends sessions and extracts again.
  const now = new Date()
  await utimes(path, now, new Date(now.getTime() + 5000))
  assert.equal((await h.resource(s, 'segment/144/1.ts')).status, 409)
  const fresh = await h.open('strict', { mode: 'auto', burnInSubtitleTrack: 3 })
  await h.segment(fresh, 144, 1)
  assert.equal((await h.cacheFiles('.sup')).length, extracted + 1)
  // Direct calls validate exactly like the routes.
  await assert.rejects(
    startPlayback(h.store, active(h.store, h.first.token), h.first.token, {
      fileId: 'strict',
      mode: 'auto',
      burnInSubtitleTrack: 3,
      burnInSubtitleMode: 'x' as never,
    }),
    /All captions or Forced/,
  )
  const direct = await startPlayback(h.store, active(h.store, h.first.token), h.first.token, {
    fileId: 'strict',
    mode: 'auto',
    burnInSubtitleTrack: 3,
  })
  const chunk = await playbackResource(
    h.store,
    active(h.store, h.first.token),
    h.first.token,
    direct.id,
    'segment/144/0.ts',
    new Request('http://lantern.local/'),
  )
  assert.equal(chunk.status, 200)
  await chunk.arrayBuffer()
})

test('a stopped creator never cancels a shared DVD render; cancelled renders are not cached; invalid tracks are normal refusals', async (t) => {
  const h = await dvdHarness(t, { cacheBytes: 64 * 1048576 })
  await source(h, 'shared', { seconds: 20, sar: undefined, size: NTSC })
  const second = await h.device()
  const creator = await h.open('shared', { mode: 'auto', burnInSubtitleTrack: 3 })
  const other = await h.open('shared', { mode: 'auto', burnInSubtitleTrack: 3 }, 'versions', second)
  for (const s of [creator, other])
    assert.equal(
      (await h.call(`playback/${s.id}/ownership`, 'POST', {}, s === other ? second : h.first))
        .status,
      200,
    )
  const renders = playbackStats(h.store).renders
  const mine = h.resource(creator, 'segment/240/1.ts')
  const theirs = h.resource(other, 'segment/240/1.ts', second)
  assert.equal((await h.call(`playback/${creator.id}/stop`, 'POST', {})).status, 200)
  const [, delivered] = await Promise.all([mine.catch(() => null), theirs])
  assert.equal(delivered.status, 200)
  const body = Buffer.from(await delivered.arrayBuffer())
  assert.equal(playbackStats(h.store).renders - renders, 1)
  const frames = decodeFrames(body, other.levels[1].width, other.levels[1].videoHeight, 480)
  assert.equal(frames[0].index, 192)
  assert.equal(
    (await h.resource(creator, 'segment/240/0.ts')).status,
    404,
    'a stopped session serves nothing',
  )
  // A render cancelled by its only consumer is aborted and not cached.
  const controller = new AbortController()
  const before = playbackStats(h.store).renders
  const cancelled = h.call(
    `playback/${other.id}/segment/360/2.ts?profile=${h.ownerId}`,
    'GET',
    undefined,
    second,
    controller.signal,
  )
  setTimeout(() => controller.abort(), 20)
  assert.equal(await cancelled.then((r) => r.status).catch(() => 499), 499)
  // The aborted process and its partial output are owned until they really closed.
  for (let i = 0; i < 500 && playbackStats(h.store).active; i++)
    await new Promise((r) => setTimeout(r, 10))
  assert.equal(playbackStats(h.store).active, 0)
  assert.equal(playbackStats(h.store).renders, before)
  assert.equal(
    (await readdir(join(h.root, 'cache'))).filter((n) => n.startsWith('.part-')).length,
    0,
  )
  // A malformed track through the real handler is an ordinary 409 with no output.
  const g = image(40, 20, () => 1)
  const broken = await dvdVideo(join(h.media, 'film', 'broken.mkv'), {
    seconds: 3,
    size: { width: 320, height: 240 },
    tracks: [
      {
        size: { width: 320, height: 240 },
        palette: DVD_PALETTE,
        packets: [
          {
            at: 1,
            images: [g],
            controls: [{ date: 0, commands: [{ type: 'raw', bytes: [0x42] }] }],
          },
        ],
      },
    ],
  })
  h.file('broken', broken)
  for (const route of ['versions', 'legacy'] as const)
    assert.deepEqual(await h.status('broken', { mode: 'auto', burnInSubtitleTrack: 3 }, route), {
      status: 409,
      message: "These DVD captions can't be shown: a caption packet contains an unknown command.",
    })
  const stats = playbackStats(h.store)
  assert.equal(stats.active, 0)
  assert.equal(stats.queued, 0)
})

test('a track beyond the extraction allowance is refused visibly with no partial output', async (t) => {
  const h = await dvdHarness(t, { cacheBytes: 4 * 65536 })
  const noisy = image(300, 200, (x, y) => (x + y) % 4)
  const path = await dvdVideo(join(h.media, 'film', 'large.mkv'), {
    seconds: 3,
    size: { width: 320, height: 240 },
    tracks: [
      {
        size: { width: 320, height: 240 },
        palette: DVD_PALETTE,
        packets: Array.from({ length: 12 }, (_, i) => ({
          at: 0.1 + i * 0.2,
          images: [noisy],
          controls: [{ date: 0, commands: show(noisy, 0, 0, [0, 1, 2, 3], [0, 15, 15, 15]) }],
        })),
      },
    ],
  })
  h.file('large', path)
  assert.deepEqual(await h.status('large', { mode: 'auto', burnInSubtitleTrack: 3 }), {
    status: 409,
    message: "These DVD captions can't be shown: the caption track is too large.",
  })
  const names = await readdir(join(h.root, 'cache'))
  assert.deepEqual(
    names.filter((n) => n.startsWith('.part-') || n.endsWith('.sup')),
    [],
  )
})

test('burned-in DVD output stays software with VAAPI configured; it never waits for or starts a hardware check', async (t) => {
  const h = await dvdHarness(t, {
    environment: { vodEncoder: 'vaapi', vaapiDevice: '/dev/dri/renderD199' },
  })
  const box = image(100, 40, () => 1)
  const path = await dvdVideo(join(h.media, 'film', 'vaapi.mkv'), {
    seconds: 4,
    size: { width: 320, height: 240 },
    tracks: [
      {
        size: { width: 320, height: 240 },
        palette: DVD_PALETTE,
        packets: [
          {
            at: 1,
            images: [box],
            controls: [
              { date: 0, commands: show(box, 100, 100, [0, K.green, 0, 0], [0, 15, 0, 0]) },
            ],
          },
        ],
      },
    ],
  })
  h.file('vaapi', path)
  const session = await h.open('vaapi', { mode: 'auto', burnInSubtitleTrack: 3 })
  const level = session.levels.find((l) => l.id === '240')!
  const [frame] = decodeFrames(
    (await h.segment(session, 240, 0)).body,
    level.width,
    level.videoHeight,
    240,
  ).slice(36, 37)
  assert.ok(near(frame.at(150, 120), bt601(DVD_PALETTE[K.green]), 12))
  // The plain Auto session of the same file needs the (missing) device and is refused.
  const plain = await h.status('vaapi', { mode: 'auto' })
  assert.equal(plain.status, 503)
})

test('STP_DSP ends the forced state: a later STA_DSP in the same unit is shown only in All', async (t) => {
  const h = await dvdHarness(t)
  const g = image(40, 20, () => 1)
  const track = await outcome(h.media, 'restart', {
    packets: [
      {
        at: 0.5,
        images: [g],
        controls: [
          { date: 0, commands: show(g, 10, 10, [0, K.red, 0, 0], [0, 15, 0, 0], 'forced') },
          { date: d(1), commands: [{ type: 'stop' }] },
          { date: d(2), commands: [{ type: 'start' }] },
          { date: d(3), commands: [{ type: 'stop' }] },
        ],
      },
    ],
  })
  assert.equal(typeof track, 'object', String(track))
  const indexed = track as Exclude<typeof track, string>
  assert.deepEqual(
    indexed.screens.map((s) => [Number(s.at.toFixed(6)), s.objects.map((o) => !!o.forced)]),
    [
      [0.5, [true]],
      [Number((0.5 + (d(1) * 1024) / 90000).toFixed(6)), []],
      [Number((0.5 + (d(2) * 1024) / 90000).toFixed(6)), [false]],
      [Number((0.5 + (d(3) * 1024) / 90000).toFixed(6)), []],
    ],
  )
  assert.equal(chunkHasCaptions(indexed, 2, 1, 'forced-only'), false)
  assert.equal(chunkHasCaptions(indexed, 2, 1, 'all'), true)
})
