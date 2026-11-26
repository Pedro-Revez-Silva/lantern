import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

function ffmpeg(args: string[]) {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8',
    timeout: 120000,
  })
  if (result.status !== 0) throw new Error(`ffmpeg failed: ${result.stderr}`)
}

export function h264Movie(path: string, seconds = 12) {
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=320x240:rate=24:duration=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:duration=${seconds}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '24',
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    '-movflags',
    '+faststart',
    '-shortest',
    path,
  ])
}

export function hevcEpisodeWithCaptions(path: string, srtPath: string, seconds = 12) {
  writeFileSync(
    srtPath,
    '1\n00:00:01,000 --> 00:00:03,000\nEmbedded caption one\n\n2\n00:00:06,000 --> 00:00:08,000\nEmbedded caption two\n',
  )
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=320x240:rate=24:duration=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=660:duration=${seconds}`,
    '-i',
    srtPath,
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-map',
    '2:s',
    '-c:v',
    'libx265',
    '-preset',
    'ultrafast',
    '-x265-params',
    'log-level=error',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    '-c:s',
    'srt',
    '-metadata:s:s:0',
    'language=por',
    '-t',
    String(seconds),
    path,
  ])
}

export function sidecarVtt(path: string) {
  writeFileSync(path, 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nSidecar caption\n')
}
