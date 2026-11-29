import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function lockNodeSchema(database: string) {
  const owner = process.env.LANTERN_SCHEMA_OWNER?.trim() || 'node'
  if (owner === 'lanternd')
    throw new Error('LANTERN_SCHEMA_OWNER=lanternd requires Node to be stopped.')
  if (owner !== 'node') throw new Error('LANTERN_SCHEMA_OWNER must be node or lanternd.')
  if (database === ':memory:') return { path: database, release: () => {} }
  const absolute = resolve(database)
  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 })
  let canonical: string
  try {
    canonical = realpathSync(absolute)
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
      lstatSync(absolute, { throwIfNoEntry: false })
    )
      throw error
    canonical = join(realpathSync(dirname(absolute)), basename(absolute))
  }
  const filename = `${canonical}.schema-lock`
  closeSync(openSync(filename, 'a', 0o600))
  const lock = new DatabaseSync(filename)
  try {
    const mode = lock.prepare('PRAGMA journal_mode').get()?.journal_mode
    if (mode !== 'delete')
      throw new Error('The schema ownership sidecar must use delete journal mode.')
    lock.exec('BEGIN')
    lock.prepare('SELECT count(*) FROM sqlite_master').get()
  } catch (cause) {
    lock.close()
    throw new Error(
      'Could not lock schema ownership; stop the conflicting process and use the same LANTERN_SCHEMA_OWNER setting.',
      { cause },
    )
  }
  return { path: canonical, release: () => lock.close() }
}
