import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const run = promisify(execFile)
const source = fileURLToPath(new URL('../src/native/media-fs.c', import.meta.url))
const flags = [
  '-std=gnu11',
  '-O2',
  '-Wall',
  '-Wextra',
  '-Werror',
  '-fstack-protector-strong',
  '-D_FORTIFY_SOURCE=2',
]

/** Build on disk, never at runtime in a request. The runtime image has no compiler. */
export async function buildMediaFilesystem(directory = resolve('.data/tools/media-fs')) {
  if (process.platform !== 'linux') throw new Error('The media move helper requires Linux.')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const digest = createHash('sha256')
    .update(await readFile(source))
    .update(flags.join('\n'))
    .digest('hex')
  const output = join(directory, `media-fs-${digest}`)
  const scratch = await mkdtemp(join(directory, '.build-'))
  try {
    await run('cc', [...flags, source, '-o', join(scratch, 'media-fs')], {
      timeout: 30000,
      maxBuffer: 65536,
      env: { PATH: process.env.PATH, TMPDIR: scratch, LANG: 'C', LC_ALL: 'C' },
    })
    await chmod(join(scratch, 'media-fs'), 0o700)
    const version = await run(join(scratch, 'media-fs'), ['--version'], { timeout: 5000 })
    if (version.stdout !== 'lantern.media-move 1\n')
      throw new Error('Unexpected media helper version.')
    await rename(join(scratch, 'media-fs'), output)
    return output
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const directory = process.argv[2] ? resolve(process.argv[2]) : undefined
  if (process.argv.length > 3) throw new Error('Pass at most one output directory.')
  console.log(await buildMediaFilesystem(directory))
}
