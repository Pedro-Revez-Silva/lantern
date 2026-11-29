import { realpathSync, statSync } from 'node:fs'
import type { Store } from './store.ts'

export type CatalogueIdentity = {
  path: string
  device: string
  inode: string
  size: string
  mtime: string
}

/** The physical identity observed while a catalogue writer owns the file. */
export function catalogueIdentity(path: string): CatalogueIdentity {
  const real = realpathSync(path)
  const info = statSync(real, { bigint: true })
  if (!info.isFile()) throw new Error('A regular catalogue file is required.')
  return {
    path: real,
    device: String(info.dev),
    inode: String(info.ino),
    size: String(info.size),
    mtime: String(info.mtimeNs),
  }
}

const ensured = new WeakSet<Store>()
function insert(store: Store, fileId: string, value: CatalogueIdentity) {
  store.run(
    `INSERT OR IGNORE INTO catalogued_file_identities
     (file_id,path,device,inode,size,mtime) VALUES (?,?,?,?,?,?)`,
    fileId,
    value.path,
    value.device,
    value.inode,
    value.size,
    value.mtime,
  )
}

/** Retain observed identities after imports, renames, replacements and restarts. */
export function ensureCatalogueIdentitySchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS catalogued_file_identities (
      file_id TEXT NOT NULL REFERENCES files(id), path TEXT NOT NULL,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      PRIMARY KEY(file_id,path,device,inode,size,mtime)
    );
    CREATE INDEX IF NOT EXISTS catalogued_file_identities_physical
      ON catalogued_file_identities(device,inode);
    CREATE INDEX IF NOT EXISTS catalogued_file_identities_path
      ON catalogued_file_identities(path);
    CREATE TRIGGER IF NOT EXISTS catalogued_file_identities_no_update
      BEFORE UPDATE ON catalogued_file_identities
      BEGIN SELECT RAISE(ABORT,'Catalogue identity observations are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS catalogued_file_identities_no_delete
      BEFORE DELETE ON catalogued_file_identities
      BEGIN SELECT RAISE(ABORT,'Catalogue identity observations are immutable.'); END;
  `)
  // Older databases can attest files that still exist. A missing historical
  // file has no recoverable inode; never invent evidence for it.
  const existing =
    store.options.fileRecordOwner === 'lanternd' ? [] : store.all('SELECT id,path FROM files')
  for (const file of existing) {
    let identity: CatalogueIdentity
    try {
      identity = catalogueIdentity(file.path)
    } catch {
      // Offline sources remain unavailable and retain earlier observations.
      continue
    }
    insert(store, file.id, identity)
  }
  if (!store.db.isTransaction) ensured.add(store)
}

export function recordCatalogueIdentity(store: Store, fileId: string, value: CatalogueIdentity) {
  ensureCatalogueIdentitySchema(store)
  insert(store, fileId, value)
}

export function wasCatalogued(
  store: Store,
  path: string,
  identity: Pick<CatalogueIdentity, 'device' | 'inode'>,
) {
  ensureCatalogueIdentitySchema(store)
  return !!store.one(
    'SELECT 1 FROM catalogued_file_identities WHERE path=? OR (device=? AND inode=?) LIMIT 1',
    path,
    identity.device,
    identity.inode,
  )
}
