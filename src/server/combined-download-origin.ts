/**
 * Attested download origin of reviewed episode ranges imported from one
 * completed tracked download file (docs/combined-download-review.md).
 *
 * A download payload lives under the configured download root, never inside a
 * configured library, so its immutable range registration
 * (`combined_episode_sets`) cannot be validated against a library. Instead the
 * registration's `library_id` carries the typed origin marker
 * `download-origin:<importId>` (never a valid library id, so a server that
 * predates this contract finds no library and fails closed) and its
 * `library_digest` the digest of the local download-root binding attested at
 * confirmation. The immutable `combined_download_imports` row keeps the full
 * proof: job, file index, torrent identity, downloader endpoint, root mapping
 * and root inode, file name/size and stat identity.
 *
 * Validity at every media access is LOCAL and fresh: the origin record, the
 * same configured root mapping resolving to the same real root directory
 * (device and inode), and the file at its attested path inside that root. The
 * downloader is never contacted, so completed imports play while it is down.
 *
 * Imports only store.ts and node built-ins: episode-segments.ts imports it.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { relative, isAbsolute } from 'node:path'
import { digest, type Row, type Store } from './store.ts'

export const DOWNLOAD_ORIGIN_PREFIX = 'download-origin:'
/** True for a range registration created by a reviewed combined-download import. */
export const isDownloadOrigin = (set: Row) =>
  typeof set.library_id === 'string' && set.library_id.startsWith(DOWNLOAD_ORIGIN_PREFIX)

export const tableReady = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)

/** Idempotent; one additive append-only table. Never changes existing rows. */
export function ensureDownloadOriginSchema(store: Store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS combined_download_imports (
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL UNIQUE REFERENCES combined_episode_sets(id),
      file_id TEXT NOT NULL UNIQUE REFERENCES files(id),
      job_id TEXT NOT NULL, file_index INTEGER NOT NULL,
      preview_id TEXT NOT NULL UNIQUE, review_digest TEXT NOT NULL,
      title_id TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      root_digest TEXT NOT NULL,
      proof TEXT NOT NULL, proof_digest TEXT NOT NULL,
      evidence TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id), actor_account_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      UNIQUE(job_id,file_index)
    );
    CREATE INDEX IF NOT EXISTS combined_download_imports_identity ON combined_download_imports(device,inode);
    CREATE TRIGGER IF NOT EXISTS combined_download_imports_no_update BEFORE UPDATE ON combined_download_imports
      BEGIN SELECT RAISE(ABORT,'Combined download imports are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS combined_download_imports_no_delete BEFORE DELETE ON combined_download_imports
      BEGIN SELECT RAISE(ABORT,'Combined download imports are immutable.'); END;
  `)
}

export type DownloadRoot = {
  /** Configured local download root and downloader-side path, as configured. */
  configured: string
  client: string
  /** Real path and directory identity of the local root. */
  path: string
  device: string
  inode: string
  digest: string
}
/** The current local download-root binding, or null when unconfigured or offline. */
export function downloadRoot(store: Store): DownloadRoot | null {
  const configured = store.options.downloadRoot
  if (!configured) return null
  try {
    const path = realpathSync(configured)
    const info = statSync(path, { bigint: true })
    if (!info.isDirectory()) return null
    const client = (store.options.downloadClientPath || configured)
      .replaceAll('\\', '/')
      .replace(/\/$/, '')
    const device = String(info.dev),
      inode = String(info.ino)
    return {
      configured,
      client,
      path,
      device,
      inode,
      digest: digest(
        JSON.stringify(['combined-download-root-v1', configured, client, path, device, inode]),
      ),
    }
  } catch {
    return null
  }
}
export const insideRoot = (root: string, path: string) => {
  const rel = relative(root, path)
  return !!rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}

/**
 * Origin part of a download-origin registration's validity: the immutable
 * origin record, the same root mapping and root directory, a `download`
 * catalogue row without a library, and a canonical non-symlink path inside
 * that root. The caller still checks presence, readability and stat identity.
 */
export function downloadOriginValid(store: Store, set: Row) {
  if (!tableReady(store, 'combined_download_imports')) return false
  const origin = store.one('SELECT * FROM combined_download_imports WHERE set_id=?', set.id)
  if (
    !origin ||
    `${DOWNLOAD_ORIGIN_PREFIX}${origin.id}` !== set.library_id ||
    origin.file_id !== set.file_id ||
    origin.path !== set.path ||
    origin.root_digest !== set.library_digest ||
    origin.device !== set.device ||
    origin.inode !== set.inode ||
    origin.size !== set.size ||
    origin.mtime !== set.mtime
  )
    return false
  const file = store.one('SELECT source,library_id FROM files WHERE id=?', set.file_id)
  if (!file || file.source !== 'download' || file.library_id != null) return false
  const root = downloadRoot(store)
  if (!root || root.digest !== set.library_digest || !insideRoot(root.path, set.path)) return false
  try {
    return lstatSync(set.path).isFile() && realpathSync(set.path) === set.path
  } catch {
    return false
  }
}
