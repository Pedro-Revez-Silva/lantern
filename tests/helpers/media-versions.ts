import { mkdir } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname } from 'node:path'
import { Store } from '../../src/server/store.ts'
import { handleRequest } from '../../src/server/http.ts'

const run = promisify(execFile)

/**
 * Real H.264/AAC MP4 of `seconds` length, optionally with one embedded mov_text
 * caption in `subtitle` language. Small frames keep encoding fast.
 */
export async function versionVideo(
  path: string,
  options: { seconds?: number; size?: string; subtitle?: string; audio?: string[] } = {},
) {
  const seconds = options.seconds ?? 60,
    audio = options.audio ?? ['eng']
  await mkdir(dirname(path), { recursive: true })
  const subtitleFile = options.subtitle ? `${path}.fixture.srt` : null
  if (subtitleFile) {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(subtitleFile, '1\n00:00:01,000 --> 00:00:03,000\nEmbedded version caption.\n')
  }
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=gray:s=${options.size ?? '160x90'}:r=12:d=${seconds}`,
    ...audio.flatMap(() => [
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    ]),
    ...(subtitleFile ? ['-i', subtitleFile] : []),
    '-map',
    '0:v',
    ...audio.flatMap((_, i) => ['-map', `${i + 1}:a`]),
    ...(subtitleFile ? ['-map', `${audio.length + 1}:s`, '-c:s', 'mov_text'] : []),
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-g',
    '24',
    '-c:a',
    'aac',
    ...audio.flatMap((language, i) => [`-metadata:s:a:${i}`, `language=${language}`]),
    ...(subtitleFile ? ['-metadata:s:s:0', `language=${options.subtitle}`] : []),
    '-y',
    path,
  ])
  if (subtitleFile) {
    const { rm } = await import('node:fs/promises')
    await rm(subtitleFile, { force: true })
  }
  return path
}

/** Tests use the production HTTP authentication, parsing and route mount. */
export function versionedHandler(store: Store) {
  return (request: Request) => handleRequest(store, request)
}
