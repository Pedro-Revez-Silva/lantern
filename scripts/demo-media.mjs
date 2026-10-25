import { mkdir, access, rename, writeFile, rm } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

const root = resolve('.data/demo-media')
await mkdir(root, { recursive: true })
const sources = [
  { name: 'sintel', url: 'https://download.blender.org/durian/trailer/sintel_trailer-720p.mp4' },
  { name: 'big-buck-bunny', url: 'https://download.blender.org/peach/trailer/trailer_iphone.m4v' },
]
const manifest = {}
for (const source of sources) {
  const path = resolve(root, `${source.name}.mp4`)
  if (
    !(await access(path)
      .then(() => true)
      .catch(() => false))
  ) {
    console.log(`Downloading the official ${source.name} trailer…`)
    const response = await fetch(source.url, { signal: AbortSignal.timeout(120000) })
    if (!response.ok || !response.body)
      throw new Error(`Trailer download failed (${response.status})`)
    const part = `${path}.part`
    let bytes = 0
    try {
      await pipeline(
        Readable.fromWeb(response.body),
        new Transform({
          transform(chunk, encoding, callback) {
            bytes += chunk.length
            callback(
              bytes > 32 * 1024 * 1024 ? new Error('Trailer exceeds 32 MB limit') : null,
              chunk,
            )
          },
        }),
        createWriteStream(part),
      )
      execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          part,
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          path,
        ],
        { stdio: 'inherit' },
      )
    } finally {
      await rm(part, { force: true })
    }
  }
  const metadata = JSON.parse(
    execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration:stream=height', '-of', 'json', path],
      { encoding: 'utf8' },
    ),
  )
  manifest[source.name] = {
    duration: Number(metadata.format.duration),
    resolution: `${metadata.streams.find((s) => s.height)?.height ?? 0}p`,
  }
  for (const [language, cue] of [
    ['en', '[Official Blender open-film trailer]'],
    ['pt-PT', '[Trailer oficial de um filme aberto da Blender]'],
  ]) {
    await writeFile(
      `${path}.${language}.vtt`,
      `WEBVTT\n\n00:00:00.500 --> 00:00:04.500\n${cue}\n\n00:00:06.000 --> 00:00:10.000\n${language === 'en' ? '[Sample captions for testing track selection]' : '[Legendas de demonstração para testar a seleção de idioma]'}\n`,
    )
  }
  if (source.name === 'sintel') {
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-ss',
        '25',
        '-i',
        path,
        '-frames:v',
        '1',
        '-vf',
        'crop=iw:ih*0.76:0:ih*0.12,scale=1440:-2',
        '-update',
        '1',
        resolve('public/art/sintel-backdrop.jpg'),
      ],
      { stdio: 'inherit' },
    )
  }
}
await writeFile(resolve(root, 'manifest.json'), JSON.stringify(manifest, null, 2))
console.log(
  'Demo trailers ready. These are trailers, not full films. Credits: docs/attribution.md.',
)
