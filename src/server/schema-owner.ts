import { closeSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { canonicalDatabasePath, lockDatabaseDirectory } from './database-owner.ts'

export function lockNodeSchema(database: string) {
  const owner = process.env.LANTERN_SCHEMA_OWNER?.trim() || 'node'
  if (owner === 'lanternd')
    throw new Error('LANTERN_SCHEMA_OWNER=lanternd requires Node to be stopped.')
  if (owner !== 'node') throw new Error('LANTERN_SCHEMA_OWNER must be node or lanternd.')
  if (database === ':memory:') return { path: database, release: () => {} }
  const canonical = canonicalDatabasePath(database)
  const scope = '.schema-lock'
  let release: (() => void) | undefined
  let lock: DatabaseSync | undefined
  try {
    release = lockDatabaseDirectory(canonical, scope, true)
    const filename = canonical + scope
    closeSync(openSync(filename, 'a', 0o600))
    lock = new DatabaseSync(filename)
    const mode = lock.prepare('PRAGMA journal_mode').get()?.journal_mode
    if (mode !== 'delete')
      throw new Error('The schema ownership sidecar must use delete journal mode.')
    lock.exec('BEGIN')
    lock.prepare('SELECT count(*) FROM sqlite_master').get()
  } catch (cause) {
    lock?.close()
    release?.()
    throw new Error(
      'Could not lock schema ownership; stop the conflicting process and use the same LANTERN_SCHEMA_OWNER setting.',
      { cause },
    )
  }
  return {
    path: canonical,
    release: () => {
      try {
        lock?.close()
        lock = undefined
      } finally {
        release?.()
      }
    },
  }
}
