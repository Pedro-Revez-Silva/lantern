/**
 * Read-only lifecycle serving/scanner fence. Missing schema preserves legacy behaviour.
 * A purged file's id and path stay refused forever (a replacement is never
 * re-attested), but its former inode number no longer fences unrelated files:
 * a full purge verified that no name of that inode remained (docs/library-purge.md).
 */
import type { Store } from './store.ts'

export function lifecycleFileUnavailable(
  store: Store,
  input: { fileId?: string; path?: string; device?: string; inode?: string },
) {
  if (
    !store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_file_availability'")
  )
    return false
  const identities = !!store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalogued_file_identities'",
  )
  if (input.device !== undefined && !identities) return true
  return !!store.one(
    `SELECT 1 FROM media_file_availability a JOIN files f ON f.id=a.file_id
    WHERE a.state<>'available' AND ((? IS NOT NULL AND f.id=?) OR (? IS NOT NULL AND f.path=?) OR (
      ${identities ? "a.state<>'purged' AND ? IS NOT NULL AND EXISTS (SELECT 1 FROM catalogued_file_identities i WHERE i.file_id=f.id AND i.device=? AND i.inode=?)" : '0'}
    )) LIMIT 1`,
    input.fileId ?? null,
    input.fileId ?? null,
    input.path ?? null,
    input.path ?? null,
    ...(identities ? [input.device ?? null, input.device ?? null, input.inode ?? null] : []),
  )
}

export function lifecycleRetainedPaths(store: Store, libraryId: string): string[] {
  if (
    !store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_file_availability'")
  )
    return []
  return store
    .all(
      "SELECT f.path FROM media_file_availability a JOIN files f ON f.id=a.file_id WHERE a.state<>'available' AND f.library_id=?",
      libraryId,
    )
    .map((row) => row.path)
}
