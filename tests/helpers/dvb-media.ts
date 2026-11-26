/**
 * Generated media with authored DVB tracks (docs/dvb-bitmap-captions.md).
 * Pictures carry their source frame index as a 12-bit strip in the top coded
 * rows; two audio tracks carry one tone each. DVB packets are authored at
 * absolute 90 kHz times and muxed with `-copyts`, so Matroska keeps them in
 * whole milliseconds and MPEG-TS keeps every tick. No personal media.
 */
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { PGS_COLORS } from './pgs-fixture.ts'
import { rangeSource, type Layout } from './range-pgs.ts'
import {
  cds,
  dds,
  eds,
  image,
  pcs,
  rcs,
  transport,
  type ClutEntry,
  type DvbPacket,
} from './dvb-writer.ts'

const run = promisify(execFile)

/** FFprobe JSON has packet rows only; TS CSV also has side-data/blank rows. */
function videoPacketTicks(path: string, transport: boolean) {
  const info = JSON.parse(
    execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts', '-of', 'json', path],
      { encoding: 'utf8' },
    ),
  )
  const times = info.packets.map((p: { pts: number }) => Number(p.pts)) as number[]
  assert.ok(times.length && times.every(Number.isSafeInteger), 'source picture PTS')
  return times.map((pts) => pts * (transport ? 1 : 90)).sort((a, b) => a - b)
}

export type Color = keyof typeof PGS_COLORS
/** [Y, Cr, Cb] → full-range CLUT entry (opaque). */
export const entry = (index: number, depth: 2 | 4 | 8, color: Color): ClutEntry => {
  const [y, cr, cb] = PGS_COLORS[color]
  return { index, depth, y, cr, cb, t: 0 }
}
/** Decoded YUV 4:4:4 [Y, U(Cb), V(Cr)] of a fixture colour. */
export const yuv = (c: Color): [number, number, number] => [
  PGS_COLORS[c][0],
  PGS_COLORS[c][2],
  PGS_COLORS[c][1],
]

/** One visible box: its own region, CLUT family and object, solid or four quadrants. */
export type Box = {
  region: number
  x: number
  y: number
  width: number
  height: number
  /** One colour, or [top-left, top-right, bottom-left, bottom-right]. */
  color: Color | [Color, Color, Color, Color]
  depth?: 2 | 4 | 8
}
/** A page change at a time (ticks relative to the stream's zero): the listed boxes, or an erase. */
export type Cue = {
  ticks: number
  boxes: Box[]
  timeout?: number
  display?: { width: number; height: number }
}

/**
 * Display sets for cues, one epoch per visible cue (mode change: every box's
 * region, CLUT and object are sent) and a normal-case erase for empty cues.
 */
export function cuePackets(cues: Cue[], base = 0) {
  let version = 0
  return cues.map((cue): DvbPacket => {
    const v = (version = (version + 1) & 15)
    const head = cue.display ? [dds(cue.display)] : []
    if (!cue.boxes.length)
      return {
        ticks: base + cue.ticks,
        segments: [
          ...head,
          pcs({ timeout: cue.timeout ?? 60, version: v, state: 'normal', regions: [] }),
          eds(),
        ],
      }
    const segments = [
      ...head,
      pcs({
        timeout: cue.timeout ?? 60,
        version: v,
        state: 'mode',
        regions: cue.boxes.map((b) => ({ id: b.region, x: b.x, y: b.y })),
      }),
    ]
    for (const b of cue.boxes) {
      const depth = b.depth ?? 4
      // Solid boxes use entry 1 (a 2-bit CLUT has only entries 0–3).
      const colors = typeof b.color === 'string' ? [b.color] : b.color
      segments.push(
        rcs({
          id: b.region,
          version: 0,
          width: b.width,
          height: b.height,
          depth,
          clut: b.region,
          objects: [{ id: b.region, x: 0, y: 0 }],
        }),
        cds({ id: b.region, version: 0, entries: colors.map((c, i) => entry(i + 1, depth, c)) }),
      )
    }
    for (const b of cue.boxes) {
      const solid = typeof b.color === 'string'
      const rows = Array.from({ length: b.height }, (_, y) =>
        Array.from({ length: b.width }, (_, x) =>
          solid ? 1 : 1 + (x >= b.width / 2 ? 1 : 0) + (y >= b.height / 2 ? 2 : 0),
        ),
      )
      segments.push(image(b.region, 0, rows, b.depth === 2 ? 2 : b.depth === 8 ? 8 : 4))
    }
    segments.push(eds())
    return { ticks: base + cue.ticks, segments }
  })
}
/** The colour a cue draws at a coded point, or null. */
export function cueColor(cue: Cue | undefined, x: number, y: number): Color | null {
  for (const b of cue?.boxes ?? [])
    if (x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) {
      if (typeof b.color === 'string') return b.color
      return b.color[(x >= b.x + b.width / 2 ? 1 : 0) + (y >= b.y + b.height / 2 ? 2 : 0)]
    }
  return null
}

export type WholeSource = Awaited<ReturnType<typeof dvbWholeSource>>
/**
 * Whole-file source: `size` H.264 at 25 fps with `sar`, a frame strip, flat
 * grey, two tones (440 eng / 1320 por), DVB tracks of cues authored relative
 * to the FIRST VIDEO FRAME (ticks). `origin` is the video start (seconds);
 * Matroska keeps milliseconds, MPEG-TS every tick.
 */
export async function dvbWholeSource(
  path: string,
  o: {
    origin: number
    transport?: boolean
    seconds?: number
    audioSeconds?: number
    sar?: string
    size?: { width: number; height: number }
    tracks: { cues: Cue[]; language?: string; type?: number; title?: string }[]
    /** An English SubRip track after the DVB tracks. */
    text?: boolean
  },
) {
  await mkdir(dirname(path), { recursive: true })
  const seconds = o.seconds ?? 24,
    size = o.size ?? { width: 720, height: 576 }
  const base = `${path}.base.${o.transport ? 'ts' : 'mkv'}`
  await run('ffmpeg', [
    '-v',
    'error',
    '-nostdin',
    '-f',
    'lavfi',
    '-i',
    `color=c=0x808080:s=${size.width}x${size.height}:r=25:d=${seconds},format=gray,geq=lum='if(lt(Y,32),if(mod(floor(N/pow(2,floor(X*12/W))),2),235,16),128)',format=yuv420p${o.sar ? `,setsar=${o.sar}` : ''}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:sample_rate=48000:duration=${o.audioSeconds ?? seconds}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=1320:sample_rate=48000:duration=${o.audioSeconds ?? seconds}`,
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-map',
    '2:a',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-g',
    '25',
    '-c:a',
    o.transport ? 'aac' : 'pcm_s16le',
    '-metadata:s:a:0',
    'language=eng',
    '-metadata:s:a:1',
    'language=por',
    '-output_ts_offset',
    String(o.origin),
    ...(o.transport
      ? ['-mpegts_copyts', '1', '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts']
      : ['-f', 'matroska']),
    '-y',
    base,
  ])
  const videoTicks = videoPacketTicks(base, !!o.transport)[0]
  const tracks = o.tracks.map((t, i) => `${path}.dvb-${i}.ts`)
  await Promise.all(
    o.tracks.map((t, i) =>
      writeFile(
        tracks[i],
        transport(cuePackets(t.cues, videoTicks), {
          language: t.language ?? ['eng', 'por'][i],
          type: t.type,
        }),
      ),
    ),
  )
  const srt = `${path}.text.srt`
  if (o.text) await writeFile(srt, '1\n00:00:01,000 --> 00:00:04,000\nText caption fixture.\n')
  try {
    await run('ffmpeg', [
      '-v',
      'error',
      '-nostdin',
      '-copyts',
      '-i',
      base,
      ...tracks.flatMap((t) => ['-f', 'mpegts', '-i', t]),
      ...(o.text ? ['-itsoffset', String(o.origin), '-i', srt] : []),
      '-map',
      '0',
      ...tracks.flatMap((_, i) => ['-map', `${i + 1}:s`]),
      ...(o.text ? ['-map', `${tracks.length + 1}:s`] : []),
      '-c',
      'copy',
      ...(o.text
        ? [`-c:s:${tracks.length}`, 'srt', `-metadata:s:s:${tracks.length}`, 'language=eng']
        : []),
      ...o.tracks.flatMap((t, i) => (t.title ? [`-metadata:s:s:${i}`, `title=${t.title}`] : [])),
      '-avoid_negative_ts',
      'disabled',
      ...(o.transport
        ? ['-mpegts_copyts', '1', '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts']
        : ['-f', 'matroska']),
      '-y',
      path,
    ])
  } finally {
    await Promise.all([base, srt, ...tracks].map((f) => rm(f, { force: true })))
  }
  const info = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  )
  const origin = Math.round(Number(info.format.start_time) * 90000)
  const frames = videoPacketTicks(path, !!o.transport)
  return {
    path,
    info,
    /** Probed container origin (ticks), which every cue time is relative to. */
    origin,
    /** Absolute ticks of the first video frame (cue times are relative to it). */
    videoTicks: frames[0],
    /** Absolute video frame PTS (ticks) in presentation order. */
    frames,
    dvb: (info.streams as { index: number; codec_name: string }[])
      .filter((s) => s.codec_name === 'dvb_subtitle')
      .map((s) => s.index),
    audio: (info.streams as { index: number; codec_type: string }[])
      .filter((s) => s.codec_type === 'audio')
      .map((s) => s.index),
  }
}
/** The cue shown on a frame at absolute ticks `pts` (start ≤ pts < next start). */
export function cueAt(cues: Cue[], videoTicks: number, pts: number) {
  let shown: Cue | undefined
  for (const c of cues) if (videoTicks + c.ticks <= pts) shown = c
  return shown
}

// ------------------------------------------------------------ ranges

/** A cue authored on a SOURCE frame, `early` seconds before its time. */
export type FrameCue = { frame: number; early?: number; boxes: Box[] }

export type DvbRangeSource = Awaited<ReturnType<typeof dvbRangeSource>>
/**
 * The range layout's source (range-pgs.ts recipe: strip, part luma, part tones,
 * video/audio/caption starts) with DVB tracks in place of PGS. A first empty
 * display set at the layout's caption start keeps a caption-first container
 * zero. Every display set carries a 320x180 display definition.
 */
export async function dvbRangeSource(directory: string, layout: Layout, tracks: FrameCue[][]) {
  // Picture and audio from the PGS recipe; its placeholder caption sets the zero.
  const pgs = await rangeSource(join(directory, 'pgs'), layout, [
    [{ frame: 0, early: 0, state: 'epoch', show: [] }],
  ])
  const path = join(directory, `${layout.name}.mkv`)
  const zero = pgs.zero
  const display = { width: 320, height: 180 }
  const files = tracks.map((_, i) => `${path}.dvb-${i}.ts`)
  await Promise.all(
    tracks.map((cues, i) => {
      // Whole milliseconds: Matroska's clock.
      const ms = (seconds: number) => Math.round(seconds * 1000) * 90
      const list: Cue[] = [
        { ticks: ms(layout.captions), boxes: [], display },
        ...cues.map((c) => ({
          ticks: ms(zero + pgs.clock(c.frame) - (c.early ?? 0)),
          boxes: c.boxes,
          display,
        })),
      ]
      return writeFile(files[i], transport(cuePackets(list), { language: ['eng', 'por'][i] }))
    }),
  )
  try {
    await run('ffmpeg', [
      '-v',
      'error',
      '-nostdin',
      '-copyts',
      '-i',
      pgs.path,
      ...files.flatMap((f) => ['-f', 'mpegts', '-i', f]),
      '-map',
      '0:v',
      '-map',
      '0:a',
      ...files.flatMap((_, i) => ['-map', `${i + 1}:s`]),
      '-c',
      'copy',
      '-avoid_negative_ts',
      'disabled',
      '-metadata:s:a:0',
      'language=eng',
      '-metadata:s:a:1',
      'language=por',
      '-f',
      'matroska',
      '-y',
      path,
    ])
  } finally {
    await Promise.all([pgs.path, ...files].map((f) => rm(f, { force: true })))
  }
  const info = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], {
      encoding: 'utf8',
    }),
  )
  assert.ok(
    Math.abs(Number(info.format.start_time) - zero) < 0.0015,
    `zero ${info.format.start_time} vs ${zero}`,
  )
  const streams = info.streams as { index: number; codec_type: string; codec_name: string }[]
  return {
    path,
    layout,
    zero,
    clock: pgs.clock,
    /** DVB stream indexes in authoring order (named `pgs` for `registerRanges`). */
    pgs: streams.filter((s) => s.codec_name === 'dvb_subtitle').map((s) => s.index),
    audio: streams.filter((s) => s.codec_type === 'audio').map((s) => s.index),
  }
}
