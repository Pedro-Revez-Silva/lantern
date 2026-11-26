/**
 * Library-quarantine schema and its backup-restore contract
 * (docs/library-quarantine.md). Operation, audit and policy-event evidence is
 * immutable; availability, operation state and per-library journal witnesses
 * are the only mutable projections. Restore never moves bytes.
 */
import type { DatabaseSync } from 'node:sqlite'
import { Store, fail, id } from './store.ts'
import { ensureCatalogueIdentitySchema } from './catalogue-identities.ts'
import { ensureLibrarySchema } from './library-sources.ts'
import { ensureMediaClaimSchema } from './media-claims.ts'
import { ensureMediaKeepSchema } from './media-keep.ts'

const ready = new WeakSet<Store>()
/** operations.ts repeats these exact statements inline for the import-free CLI. */
export const QUARANTINE_RESTORE_SQL = [
  'DELETE FROM media_quarantine_previews WHERE confirmed_at IS NULL',
  "UPDATE media_quarantine_operations SET state='interrupted',message='Restored database requires a new filesystem reconciliation review.' WHERE state IN ('claimed','moving')",
  "UPDATE media_file_availability SET state='unknown' WHERE state='pending'",
  "INSERT INTO settings(key,value) VALUES ('media_lifecycle_restored',lower(hex(randomblob(16)))) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
] as const
/** A restored database turns the policy off and forgets unconfirmed decisions; audit stays. */
export const LIFECYCLE_POLICY_RESTORE_SQL = [
  'DELETE FROM media_lifecycle_policy_previews WHERE confirmed_at IS NULL',
  "INSERT INTO media_lifecycle_policy_events(id,revision,action,profile_id,account_id,state,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off','restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM media_lifecycle_policy WHERE state<>'off'",
  "UPDATE media_lifecycle_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
] as const
/**
 * Reviewed purge (docs/library-purge.md): a restored database turns purge off
 * and forgets unconfirmed purge-setting reviews. Tombstones, receipts and the
 * policy audit stay; nothing is rematerialized and no byte action happens.
 */
export const PURGE_POLICY_RESTORE_SQL = [
  'DELETE FROM media_purge_policy_previews WHERE confirmed_at IS NULL',
  "INSERT INTO media_purge_policy_events(id,revision,action,profile_id,account_id,state,dwell_ms,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off',dwell_ms,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM media_purge_policy WHERE state<>'off'",
  "UPDATE media_purge_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
] as const
const table = (db: DatabaseSync, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
export function restoreQuarantineState(db: DatabaseSync) {
  if (table(db, 'media_quarantine_operations'))
    for (const sql of QUARANTINE_RESTORE_SQL) db.exec(sql)
  if (table(db, 'media_lifecycle_policy'))
    for (const sql of LIFECYCLE_POLICY_RESTORE_SQL) db.exec(sql)
  if (table(db, 'media_purge_policy')) for (const sql of PURGE_POLICY_RESTORE_SQL) db.exec(sql)
}
export function quarantineSchemaExists(store: Store) {
  return !!store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_lifecycle_policy'",
  )
}
export function ensureQuarantineSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Initialize library quarantine protection before a transaction.')
  ensureLibrarySchema(store)
  ensureCatalogueIdentitySchema(store)
  ensureMediaClaimSchema(store)
  ensureMediaKeepSchema(store)
  store.transaction(() => {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS media_quarantine_previews(
      id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,account_id TEXT NOT NULL,action TEXT NOT NULL,
      snapshot TEXT NOT NULL,digest TEXT NOT NULL,note TEXT NOT NULL,
      created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,confirmed_at INTEGER,operation_id TEXT
    );
    CREATE INDEX IF NOT EXISTS media_quarantine_previews_actor ON media_quarantine_previews(profile_id,expires_at);
    CREATE TABLE IF NOT EXISTS media_quarantine_operations(
      id TEXT PRIMARY KEY,preview_id TEXT UNIQUE,profile_id TEXT NOT NULL,account_id TEXT NOT NULL,
      library_id TEXT NOT NULL,action TEXT NOT NULL,epoch INTEGER NOT NULL,snapshot TEXT NOT NULL,
      state TEXT NOT NULL,message TEXT NOT NULL,claim_id TEXT,claim_owner TEXT,
      created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,result TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS media_quarantine_operations_library ON media_quarantine_operations(library_id,created_at);
    CREATE TRIGGER IF NOT EXISTS media_quarantine_operations_evidence BEFORE UPDATE OF
      id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,claim_id,claim_owner,created_at
      ON media_quarantine_operations BEGIN SELECT RAISE(ABORT,'Quarantine evidence is immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS media_quarantine_operations_no_delete BEFORE DELETE ON media_quarantine_operations
      BEGIN SELECT RAISE(ABORT,'Quarantine evidence is immutable.'); END;
    CREATE TABLE IF NOT EXISTS media_file_availability(
      file_id TEXT PRIMARY KEY REFERENCES files(id),state TEXT NOT NULL,operation_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media_quarantine_audit(
      id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,profile_id TEXT NOT NULL,kind TEXT NOT NULL,
      details TEXT NOT NULL,at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS media_quarantine_audit_operation ON media_quarantine_audit(operation_id,at);
    CREATE TRIGGER IF NOT EXISTS media_quarantine_audit_no_update BEFORE UPDATE ON media_quarantine_audit
      BEGIN SELECT RAISE(ABORT,'Quarantine evidence is immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS media_quarantine_audit_no_delete BEFORE DELETE ON media_quarantine_audit
      BEGIN SELECT RAISE(ABORT,'Quarantine evidence is immutable.'); END;
    CREATE TABLE IF NOT EXISTS media_quarantine_journals(
      library_id TEXT PRIMARY KEY,configuration TEXT NOT NULL,sequence INTEGER NOT NULL,hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL,restore_token TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media_lifecycle_policy(
      id TEXT PRIMARY KEY CHECK(id='library'),state TEXT NOT NULL CHECK(state IN ('off','draining','active','paused')),
      revision INTEGER NOT NULL,profile_id TEXT,account_id TEXT,reason TEXT,updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS media_lifecycle_policy_previews(
      id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')),revision INTEGER NOT NULL,digest TEXT NOT NULL,
      created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,confirmed_at INTEGER,applied_revision INTEGER
    );
    CREATE TABLE IF NOT EXISTS media_lifecycle_policy_events(
      id TEXT PRIMARY KEY,revision INTEGER NOT NULL,action TEXT NOT NULL,profile_id TEXT,account_id TEXT,
      state TEXT NOT NULL,reason TEXT,at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS media_lifecycle_policy_events_no_update BEFORE UPDATE ON media_lifecycle_policy_events
      BEGIN SELECT RAISE(ABORT,'Lifecycle policy evidence is immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS media_lifecycle_policy_events_no_delete BEFORE DELETE ON media_lifecycle_policy_events
      BEGIN SELECT RAISE(ABORT,'Lifecycle policy evidence is immutable.'); END;
    CREATE TABLE IF NOT EXISTS media_purge_policy(
      id TEXT PRIMARY KEY CHECK(id='library'),state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL,dwell_ms INTEGER NOT NULL,profile_id TEXT,account_id TEXT,reason TEXT,updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS media_purge_policy_previews(
      id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')),revision INTEGER NOT NULL,dwell_ms INTEGER NOT NULL,
      digest TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,confirmed_at INTEGER,applied_revision INTEGER
    );
    CREATE TABLE IF NOT EXISTS media_purge_policy_events(
      id TEXT PRIMARY KEY,revision INTEGER NOT NULL,action TEXT NOT NULL,profile_id TEXT,account_id TEXT,
      state TEXT NOT NULL,dwell_ms INTEGER NOT NULL,reason TEXT,at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS media_purge_policy_events_no_update BEFORE UPDATE ON media_purge_policy_events
      BEGIN SELECT RAISE(ABORT,'Purge policy evidence is immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS media_purge_policy_events_no_delete BEFORE DELETE ON media_purge_policy_events
      BEGIN SELECT RAISE(ABORT,'Purge policy evidence is immutable.'); END;
    CREATE TABLE IF NOT EXISTS media_purge_tombstones(
      operation_id TEXT NOT NULL,slot TEXT NOT NULL,file_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('media','alias','caption')),at INTEGER NOT NULL,
      PRIMARY KEY(operation_id,slot)
    );
    CREATE INDEX IF NOT EXISTS media_purge_tombstones_file ON media_purge_tombstones(file_id);
    CREATE TRIGGER IF NOT EXISTS media_purge_tombstones_no_update BEFORE UPDATE ON media_purge_tombstones
      BEGIN SELECT RAISE(ABORT,'Purge receipts are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS media_purge_tombstones_no_delete BEFORE DELETE ON media_purge_tombstones
      BEGIN SELECT RAISE(ABORT,'Purge receipts are immutable.'); END;
  `)
    // Prototype-era databases (never mounted) lack the mutable result column.
    if (
      !store
        .all('PRAGMA table_info(media_quarantine_operations)')
        .some((column) => column.name === 'result')
    )
      store.db.exec(
        "ALTER TABLE media_quarantine_operations ADD COLUMN result TEXT NOT NULL DEFAULT '{}'",
      )
    store.run(
      "INSERT OR IGNORE INTO media_lifecycle_policy(id,state,revision) VALUES ('library','off',0)",
    )
    // Off by default with the documented seven-day recovery window.
    store.run(
      "INSERT OR IGNORE INTO media_purge_policy(id,state,revision,dwell_ms) VALUES ('library','off',0,604800000)",
    )
    store.run(
      "INSERT OR IGNORE INTO settings(key,value) VALUES ('media_lifecycle_instance',?)",
      id(),
    )
    store.run("INSERT OR IGNORE INTO settings(key,value) VALUES ('media_lifecycle_epoch','0')")
    store.run("INSERT OR IGNORE INTO settings(key,value) VALUES ('media_lifecycle_restored','0')")
  })
  ready.add(store)
}
