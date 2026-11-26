import type { Store } from './store.ts'
import { ensureExternalIdentitiesSchema } from './external-identities.ts'
import { ensurePlaylistsSchema } from './playlists.ts'

export const JELLYFIN_ORGANISATION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS jellyfin_organisation_runs (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    config_revision TEXT NOT NULL, server_id TEXT NOT NULL, server_name TEXT NOT NULL, server_version TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('inventory','review','applying','completed','cancelled','stale')),
    active INTEGER CHECK(active IS NULL OR active=1),
    phase TEXT NOT NULL, step INTEGER NOT NULL DEFAULT 0, cursor TEXT NOT NULL DEFAULT '{}',
    last_result TEXT, confirmed_digest TEXT, problem TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, confirmed_at INTEGER, completed_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS jellyfin_organisation_runs_active ON jellyfin_organisation_runs(active) WHERE active=1;
  CREATE TABLE IF NOT EXISTS jellyfin_organisation_people (
    run_id TEXT NOT NULL REFERENCES jellyfin_organisation_runs(id), ref TEXT NOT NULL,
    source_user_id TEXT NOT NULL, name TEXT NOT NULL, disabled INTEGER NOT NULL,
    decision TEXT NOT NULL,
    groups_state TEXT NOT NULL DEFAULT 'pending' CHECK(groups_state IN ('pending','read','too-many','unstable')),
    PRIMARY KEY(run_id,ref), UNIQUE(run_id,source_user_id)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_organisation_groups (
    run_id TEXT NOT NULL REFERENCES jellyfin_organisation_runs(id), ref TEXT NOT NULL,
    source_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('collection','playlist')),
    name TEXT NOT NULL, media_type TEXT NOT NULL,
    PRIMARY KEY(run_id,source_id), UNIQUE(run_id,ref)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_organisation_access (
    run_id TEXT NOT NULL REFERENCES jellyfin_organisation_runs(id), source_id TEXT NOT NULL,
    source_user_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','read','too-large','unstable','gone')),
    members TEXT NOT NULL DEFAULT '[]', members_digest TEXT,
    decision TEXT CHECK(decision IS NULL OR decision IN ('import','skip')),
    reviewed TEXT, applied TEXT, applied_reason TEXT, applied_count INTEGER, native_id TEXT,
    PRIMARY KEY(run_id,source_id,source_user_id)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_organisation_links (
    server_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('collection','playlist')),
    source_id TEXT NOT NULL, profile_id TEXT NOT NULL REFERENCES profiles(id), native_id TEXT NOT NULL,
    source_user_id TEXT NOT NULL, run_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(server_id,kind,source_id,profile_id), UNIQUE(kind,native_id)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_organisation_entries (
    server_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('collection','playlist')),
    source_id TEXT NOT NULL, profile_id TEXT NOT NULL, entry_key TEXT NOT NULL, source_item_id TEXT NOT NULL,
    native_entry TEXT NOT NULL, run_id TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(server_id,kind,source_id,profile_id,entry_key)
  );
`

const ensured = new WeakSet<Store>()

export function ensureJellyfinOrganisationSchema(store: Store) {
  if (ensured.has(store)) return
  ensureExternalIdentitiesSchema(store)
  ensurePlaylistsSchema(store)
  store.db.exec(JELLYFIN_ORGANISATION_SCHEMA)
  if (!store.db.isTransaction) ensured.add(store)
}

export const jellyfinOrganisationSchemaPresent = (store: Store) =>
  ensured.has(store) ||
  !!store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_organisation_runs'",
  )
