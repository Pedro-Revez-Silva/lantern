/**
 * Real generated MPEG-TS multiplexes for programme-selection tests.
 *
 * Programme 7 ("A") paints luma 40 + 2·floor(t) at 320×240 with a 440 Hz
 * English tone at 48 kHz. Programme 3 ("B") paints luma 230 − floor(t) at
 * 640×360 with a 1000 Hz Portuguese tone at 44.1 kHz. B paints 230 − floor(t). The PAT lists B first,
 * global stream order interleaves the programmes (A is streams 0 and 3) and
 * PIDs are noncontiguous, so neither array order nor index can stand in for
 * the programme_number.
 */
import { mkdtemp, mkdir, readFile, writeFile, unlink, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { id } from '../../src/server/store.ts'
export const run = promisify(execFile)

export const A = { programme: 7, video: 0x1a0, audio: 0x111 }
export const B = { programme: 3, video: 0x105, audio: 0x1f0 }
/** Legal PSI layout: prior PMT tail, pointer stuffing, then a new PMT prefix. */
export function pointerStuffedPmt(raw: Buffer, stuffing = 3, pid = 0x1001) {
  const result: Buffer[] = []
  let previous: Buffer | undefined,
    cc = 0
  for (let i = 0; i < raw.length; i += 188) {
    const p = raw.subarray(i, i + 188)
    if ((((p[1] & 31) << 8) | p[2]) !== pid) {
      result.push(p)
      continue
    }
    if (!(p[1] & 64)) throw new Error('Fixture PMT must fit one original packet')
    let at = 4
    if (p[3] & 32) at += 1 + p[4]
    at += 1 + p[at]
    const section = p.subarray(at, at + 3 + (((p[at + 1] & 15) << 8) | p[at + 2]))
    const tail = previous?.subarray(10) ?? Buffer.alloc(0)
    const payload = Buffer.concat([
      Buffer.from([tail.length + stuffing]),
      tail,
      Buffer.alloc(stuffing, 255),
      section.subarray(0, 10),
    ])
    const packed = Buffer.alloc(188, 255)
    packed[0] = 0x47
    packed[1] = 0x40 | (pid >> 8)
    packed[2] = pid & 255
    packed[3] = 0x30 | (cc++ & 15)
    packed[4] = 183 - payload.length
    packed[5] = 0
    payload.copy(packed, 5 + packed[4])
    result.push(packed)
    previous = Buffer.from(section)
  }
  return Buffer.concat(result)
}
const lumA = '40+2*floor(T)',
  lumB = '230-floor(T)'
const video = (lum: string, size: string, d: number) => [
  '-f',
  'lavfi',
  '-i',
  `color=c=gray:s=${size}:r=25:d=${d},format=yuv420p,geq=lum='${lum}':cb=128:cr=128`,
]
const tone = (f: number, rate: number, d: number) => [
  '-f',
  'lavfi',
  '-i',
  `sine=frequency=${f}:sample_rate=${rate}:duration=${d}`,
]
const h264 = [
  '-c:v',
  'libx264',
  '-preset',
  'ultrafast',
  '-profile:v',
  'main',
  '-pix_fmt',
  'yuv420p',
  '-threads',
  '1',
  '-g',
  '25',
  '-keyint_min',
  '25',
  '-sc_threshold',
  '0',
]
const ids = (pids: number[]) => pids.flatMap((pid, i) => ['-streamid', `${i}:${pid}`])

export async function mediaRoot(name: string) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  return mkdtemp(join(base, `${name}-`))
}
async function encode(root: string, name: string, args: string[]) {
  const path = join(root, `${name}.ts`)
  await run('ffmpeg', ['-v', 'error', '-y', ...args, '-f', 'mpegts', path], {
    maxBuffer: 1 << 20,
  })
  return readFile(path)
}
/**
 * Two H.264/AAC programmes, B listed first, interleaved global order. `heavy`
 * adds an unselected ~3 Mbit/s noise programme 11 so the startup probe prefix
 * (1 MiB or 1.2 s) ends seconds before the end of a short first half.
 */
export function multiplex(root: string, d: number, name = `mpts-${d}`, version = 0, heavy = false) {
  return encode(root, name, [
    ...video(lumA, '320x240', d),
    ...video(lumB, '640x360', d),
    ...tone(1000, 44100, d),
    ...tone(440, 48000, d),
    ...(heavy ? ['-f', 'lavfi', '-i', `testsrc2=s=640x360:r=25:d=${d},noise=alls=60:allf=t`] : []),
    ...['-map', '0:v', '-map', '1:v', '-map', '2:a', '-map', '3:a'],
    ...(heavy ? ['-map', '4:v'] : []),
    ...h264,
    ...(heavy ? ['-b:v:2', '3000k', '-maxrate:v:2', '3000k', '-bufsize:v:2', '3000k'] : []),
    ...['-c:a', 'aac', '-b:a', '64k'],
    ...['-metadata:s:a:0', 'language=por', '-metadata:s:a:1', 'language=eng'],
    ...ids([A.video, B.video, B.audio, A.audio, ...(heavy ? [0x300] : [])]),
    ...['-program', `program_num=${B.programme}:title=Beta:st=1:st=2`],
    ...['-program', `program_num=${A.programme}:title=Alpha:st=0:st=3`],
    ...(heavy ? ['-program', 'program_num=11:title=Noise:st=4'] : []),
    ...['-tables_version', String(version)],
  ])
}
/** A single-programme H.264/AAC source (FFmpeg's default programme_number 1). */
export function single(root: string, d: number) {
  return encode(root, `spts-${d}`, [
    ...video(lumA, '320x240', d),
    ...tone(440, 48000, d),
    ...['-map', '0:v', '-map', '1:a'],
    ...h264,
    ...['-c:a', 'aac', '-b:a', '64k', '-metadata:s:a:0', 'language=eng'],
  ])
}
/** Programme 7 is H.264/AAC A; programme 5 is HEVC video with MP2 audio. */
export function mixedCodecs(root: string, d: number) {
  return encode(root, `mixed-${d}`, [
    ...video(lumB, '640x360', d),
    ...video(lumA, '320x240', d),
    ...tone(1000, 48000, d),
    ...tone(440, 48000, d),
    ...['-map', '0:v', '-map', '1:v', '-map', '2:a', '-map', '3:a'],
    ...['-c:v:0', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error'],
    ...['-c:v:1', 'libx264', '-profile:v:1', 'main', '-pix_fmt', 'yuv420p', '-threads', '1'],
    ...['-g', '25', '-keyint_min', '25', '-sc_threshold', '0'],
    ...['-c:a:0', 'mp2', '-c:a:1', 'aac', '-b:a', '64k'],
    ...['-metadata:s:a:1', 'language=eng'],
    ...ids([0x150, A.video, 0x151, A.audio]),
    ...['-program', 'program_num=5:title=Hevc:st=0:st=2'],
    ...['-program', `program_num=${A.programme}:title=Alpha:st=1:st=3`],
  ])
}
/**
 * The second half of a table-change stream (tables_version 1). In every case a
 * selector that kept forwarding A's startup PIDs would now emit B-like media:
 * - remap: programme 7 keeps its PMT PID but its PMT moves it to new PIDs;
 *   programme 3 now uses A's old PIDs.
 * - type: programme 7 keeps its PMT PID and ES PIDs; its audio becomes MP2.
 * - removed: the PAT drops programme 7; programme 9 uses A's old PIDs.
 */
export function changed(root: string, d: number, kind: 'remap' | 'type' | 'removed') {
  const common = [...h264, '-tables_version', '1']
  if (kind === 'remap')
    return encode(root, `remap-${d}`, [
      ...video('128', '320x240', d),
      ...video(lumB, '640x360', d),
      ...tone(660, 48000, d),
      ...tone(1000, 48000, d),
      ...['-map', '0:v', '-map', '1:v', '-map', '2:a', '-map', '3:a'],
      ...common,
      ...['-c:a', 'aac', '-b:a', '64k'],
      ...ids([0x1b0, A.video, 0x121, A.audio]),
      // Same PAT layout as the first half: only programme 7's PMT content changes.
      ...['-program', `program_num=${B.programme}:st=1:st=3`],
      ...['-program', `program_num=${A.programme}:st=0:st=2`],
    ])
  if (kind === 'type')
    return encode(root, `type-${d}`, [
      ...video(lumB, '320x240', d),
      ...tone(1000, 48000, d),
      ...['-map', '0:v', '-map', '1:a'],
      ...common,
      ...['-c:a', 'mp2', '-b:a', '128k'],
      ...ids([A.video, A.audio]),
      // Programme 7 keeps its PMT PID: only its PMT stream_type changes.
      ...['-mpegts_pmt_start_pid', '4097'],
      ...['-program', `program_num=${A.programme}:st=0:st=1`],
    ])
  return encode(root, `removed-${d}`, [
    ...video(lumB, '320x240', d),
    ...tone(1000, 48000, d),
    ...['-map', '0:v', '-map', '1:a'],
    ...common,
    ...['-c:a', 'aac', '-b:a', '64k'],
    ...ids([A.video, A.audio]),
    ...['-program', 'program_num=9:st=0:st=1'],
  ])
}

/** Per-frame mean luma of every decoded frame of a TS segment. */
export async function lumas(dir: string, bytes: Buffer) {
  const file = join(dir, `probe-${id()}.ts`)
  await writeFile(file, bytes)
  try {
    const { stdout } = await run(
      'ffprobe',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `movie=${file},signalstats`,
        '-show_entries',
        'frame_tags=lavfi.signalstats.YAVG',
        '-of',
        'csv=p=0',
      ],
      { maxBuffer: 1 << 22 },
    )
    return stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((v) => Number.parseFloat(v))
  } finally {
    await unlink(file)
  }
}
/** Dominant tone (Hz) of the first audio stream, by zero crossings of 16 kHz mono PCM. */
export async function toneOf(dir: string, bytes: Buffer) {
  const file = join(dir, `tone-${id()}.ts`)
  await writeFile(file, bytes)
  try {
    const { stdout } = await run(
      'ffmpeg',
      ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'],
      { encoding: 'buffer', maxBuffer: 1 << 24 },
    )
    const pcm = stdout as unknown as Buffer
    const samples = Math.floor(pcm.length / 2)
    // Skip codec priming at the start of a segment.
    let crossings = 0,
      previous = 0
    const from = Math.min(800, Math.floor(samples / 4))
    for (let i = from; i < samples; i++) {
      const value = pcm.readInt16LE(i * 2)
      if (i > from && previous < 0 !== value < 0) crossings++
      previous = value
    }
    return (crossings / 2) * (16000 / Math.max(1, samples - from))
  } finally {
    await unlink(file)
  }
}
/** ffprobe streams of a TS segment. */
export async function streamsOf(dir: string, bytes: Buffer) {
  const file = join(dir, `streams-${id()}.ts`)
  await writeFile(file, bytes)
  try {
    const { stdout } = await run('ffprobe', [
      '-v',
      'error',
      '-show_streams',
      '-show_programs',
      '-of',
      'json',
      file,
    ])
    return JSON.parse(stdout) as {
      streams: Record<string, any>[]
      programs: Record<string, any>[]
    }
  } finally {
    await unlink(file)
  }
}
export const cleanup = (root: string) => rm(root, { recursive: true, force: true })
