import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const AAC_FRAME = 1024 / 48000
export const SEGMENT_PTS_OFFSET = 1.4
export const FLASH_PERIOD = 10
export const FLASH_AT = 3.5

export type SeamSource = {
  seconds: number
  rate: string
  sampleRate: number
  tones?: [number, number]
}

export function seamSource(path: string, source: SeamSource) {
  const [first, second] = source.tones ?? [1000, 2000]
  const beep = (frequency: number) =>
    `aevalsrc=exprs='if(between(mod(t\\,${FLASH_PERIOD})\\,${FLASH_AT}\\,${FLASH_AT + 0.05})\\,0.8*sin(2*PI*${frequency}*t)\\,0.05*sin(2*PI*${frequency / 4}*t))':s=${source.sampleRate}:d=${source.seconds}`
  execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-v',
      'error',
      '-y',
      '-threads',
      '2',
      '-f',
      'lavfi',
      '-i',
      `color=c=black:s=320x240:r=${source.rate}:d=${source.seconds},drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(mod(t\\,${FLASH_PERIOD})\\,${FLASH_AT}\\,${FLASH_AT + 0.035})'`,
      '-f',
      'lavfi',
      '-i',
      beep(first),
      '-f',
      'lavfi',
      '-i',
      beep(second),
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '2:a',
      '-c:v',
      'mpeg2video',
      '-q:v',
      '6',
      '-g',
      '12',
      '-c:a',
      'mp2',
      '-b:a',
      '128k',
      '-metadata:s:a:0',
      'language=eng',
      '-metadata:s:a:1',
      'language=por',
      path,
    ],
    { timeout: 120000 },
  )
  return path
}

type Packet = { codec_type: string; pts_time: string; duration_time?: string }

export function segmentPackets(segment: Buffer) {
  const probe = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-f',
        'mpegts',
        '-show_entries',
        'packet=codec_type,pts_time,duration_time',
        '-of',
        'json',
        'pipe:0',
      ],
      { input: segment, maxBuffer: 64 * 1048576 },
    ).toString(),
  ) as { packets: Packet[] }
  const of = (type: string) =>
    probe.packets
      .filter((p) => p.codec_type === type)
      .map((p) => ({ pts: Number(p.pts_time), duration: Number(p.duration_time ?? 0) }))
      .sort((a, b) => a.pts - b.pts)
  return { audio: of('audio'), video: of('video') }
}

function onsetsOf(pcm: Buffer, firstPts: number, threshold = 0.5) {
  const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4)
  const onsets: number[] = []
  let quietSince = Infinity
  for (let i = 0; i < samples.length; i++) {
    const loud = Math.abs(samples[i]) >= threshold
    if (loud && quietSince >= 480) onsets.push(firstPts + i / 48000)
    quietSince = loud ? 0 : quietSince + 1
  }
  return onsets
}

export function audioOnsets(segment: Buffer, firstPts: number) {
  const pcm = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'mpegts',
      '-i',
      'pipe:0',
      '-map',
      '0:a:0',
      '-ac',
      '1',
      '-f',
      'f32le',
      'pipe:1',
    ],
    { input: segment, maxBuffer: 64 * 1048576 },
  )
  return onsetsOf(pcm, firstPts)
}

export function dominantFrequency(segment: Buffer) {
  const pcm = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'mpegts',
      '-i',
      'pipe:0',
      '-map',
      '0:a:0',
      '-ac',
      '1',
      '-f',
      'f32le',
      'pipe:1',
    ],
    { input: segment, maxBuffer: 64 * 1048576 },
  )
  const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4)
  let crossings = 0,
    counted = 0
  for (let i = 1; i < samples.length; i++) {
    if (Math.abs(samples[i]) < 0.3 && Math.abs(samples[i - 1]) < 0.3) continue
    counted++
    if (samples[i - 1] < 0 !== samples[i] < 0) crossings++
  }
  return counted ? (crossings / 2) * (48000 / counted) : 0
}

export function videoFlashes(segment: Buffer, scratch: string) {
  const file = join(scratch, `flash-${process.hrtime.bigint()}.ts`)
  writeFileSync(file, segment)
  const probe = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `movie=${file},signalstats`,
        '-show_entries',
        'frame=best_effort_timestamp_time:frame_tags=lavfi.signalstats.YAVG',
        '-of',
        'json',
      ],
      { maxBuffer: 64 * 1048576 },
    ).toString(),
  ) as { frames: { best_effort_timestamp_time: string; tags?: Record<string, string> }[] }
  return probe.frames
    .filter((f) => Number(f.tags?.['lavfi.signalstats.YAVG'] ?? 0) > 128)
    .map((f) => Number(f.best_effort_timestamp_time))
}

export function playlistChunks(playlist: string) {
  const durations = [...playlist.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1]))
  let start = 0
  return durations.map((duration) => {
    const chunk = { start, end: start + duration, duration }
    start += duration
    return chunk
  })
}

export function sourceMarks(path: string, audioTrack: number, scratch: string) {
  const first = JSON.parse(
    execFileSync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      `a:${audioTrack - 1}`,
      '-read_intervals',
      '%+#1',
      '-show_entries',
      'frame=best_effort_timestamp_time:format=start_time',
      '-of',
      'json',
      path,
    ]).toString(),
  ) as { frames: { best_effort_timestamp_time: string }[]; format: { start_time: string } }
  const pcm = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-map',
      `0:a:${audioTrack - 1}`,
      '-ac',
      '1',
      '-ar',
      '48000',
      '-f',
      'f32le',
      'pipe:1',
    ],
    { maxBuffer: 256 * 1048576 },
  )
  const sourceStart = Number(first.format.start_time)
  return {
    flashes: videoFlashes(readFileSync(path), scratch).map((pts) => pts - sourceStart),
    onsets: onsetsOf(pcm, Number(first.frames[0].best_effort_timestamp_time) - sourceStart),
  }
}
