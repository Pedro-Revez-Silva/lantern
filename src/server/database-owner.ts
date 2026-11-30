import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export function canonicalDatabasePath(database: string) {
  const absolute = resolve(database)
  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 })
  try {
    return realpathSync(absolute)
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
      lstatSync(absolute, { throwIfNoEntry: false })
    )
      throw error
    return join(realpathSync(dirname(absolute)), basename(absolute))
  }
}

export function lockDatabaseDirectory(database: string, scope: string, shared = false) {
  const filename = basename(database)
  const hash = createHash('sha256')
    .update(filename + '\x00' + scope)
    .digest()
  const offset = hash.readBigUInt64BE() & 0x3fff_ffff_ffff_fffen
  const fd = openSync(
    dirname(database),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  const installed = '/usr/local/libexec/lantern-media-fs'
  const helper =
    process.env.LANTERN_MEDIA_FILESYSTEM_HELPER ||
    (existsSync(installed) ? installed : 'lantern-media-fs')
  try {
    const acquired = spawnSync(
      helper,
      ['database-owner-v1', offset.toString(), shared ? 'shared' : 'exclusive'],
      { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 3000, windowsHide: true },
    )
    if (acquired.status === 73) throw new Error('Another process holds the database lock.')
    if (acquired.error || acquired.status !== 0)
      throw new Error('Database locking requires the Lantern media filesystem helper.', {
        cause: acquired.error,
      })
  } catch (error) {
    closeSync(fd)
    throw error
  }
  let held = true
  return () => {
    if (!held) return
    held = false
    closeSync(fd)
  }
}
