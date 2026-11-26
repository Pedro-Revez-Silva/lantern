import type { Store } from './store.ts'

const ensured = new WeakSet<Store>()

const columnsOf = (store: Store, table: string) =>
  new Set(store.all(`PRAGMA table_info(${table})`).map((c) => c.name as string))

export function ensureSeerrMigrationSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS seerr_migrations (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK(state IN ('reading','review','applying','completed','cancelled','stale')),
      active INTEGER UNIQUE CHECK(active=1),
      instance_id TEXT NOT NULL,
      config_revision TEXT NOT NULL,
      server_name TEXT NOT NULL,
      step INTEGER NOT NULL DEFAULT 0,
      cursor TEXT NOT NULL DEFAULT '{}',
      problem TEXT,
      reviewed_digest TEXT,
      read_limits TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL REFERENCES profiles(id),
      confirmed_by TEXT REFERENCES profiles(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS seerr_migration_steps (
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      step INTEGER NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(migration_id,step)
    );
    CREATE TABLE IF NOT EXISTS seerr_migration_users (
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      source_user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      username TEXT,
      kind TEXT NOT NULL,
      jellyfin_user_id TEXT,
      fingerprint TEXT NOT NULL,
      proof TEXT,
      proposed_profile_id TEXT,
      decision TEXT NOT NULL DEFAULT '{"kind":"skip"}',
      PRIMARY KEY(migration_id,source_user_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_migration_reviewed_people (
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      source_user_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      access TEXT NOT NULL CHECK(access IN ('requests','history-only')),
      jellyfin_basis TEXT NOT NULL,
      seerr_basis TEXT,
      PRIMARY KEY(migration_id,source_user_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_migration_reviewed_targets (
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      source_user_id TEXT NOT NULL,
      target_basis TEXT NOT NULL,
      PRIMARY KEY(migration_id,source_user_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_migration_created (
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      source_user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('new-household','new-profile')),
      account_id TEXT NOT NULL REFERENCES accounts(id),
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      created_at INTEGER NOT NULL,
      PRIMARY KEY(migration_id,source_user_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_migration_activations (
      account_id TEXT PRIMARY KEY REFERENCES accounts(id),
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      instance_id TEXT NOT NULL,
      source_user_id TEXT NOT NULL,
      source_name TEXT NOT NULL,
      sentinel TEXT NOT NULL UNIQUE,
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      created_at INTEGER NOT NULL,
      UNIQUE(instance_id,source_user_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_migration_requests (
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      source_request_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      data TEXT NOT NULL,
      outcome TEXT,
      detail TEXT,
      group_key TEXT,
      reviewed_plan TEXT,
      interest_id TEXT,
      applied_at INTEGER,
      PRIMARY KEY(migration_id,source_request_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_migration_titles (
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('wanted','described','native','unavailable')),
      provider TEXT,
      fingerprint TEXT,
      title_id TEXT,
      PRIMARY KEY(migration_id,kind,tmdb_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_migration_read_failures (
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      title_kind TEXT NOT NULL CHECK(title_kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      step INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('failing','recovered','excluded')),
      last_kind TEXT NOT NULL,
      last_status INTEGER,
      server_errors INTEGER NOT NULL,
      attempts INTEGER NOT NULL,
      revision TEXT NOT NULL,
      first_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL,
      decided_by TEXT REFERENCES profiles(id),
      decided_at INTEGER,
      PRIMARY KEY(migration_id,title_kind,tmdb_id)
    );
    CREATE TABLE IF NOT EXISTS seerr_request_imports (
      instance_id TEXT NOT NULL,
      source_request_id TEXT NOT NULL,
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      interest_id TEXT REFERENCES interests(id),
      title_id TEXT NOT NULL REFERENCES titles(id),
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      outcome TEXT NOT NULL CHECK(outcome IN ('imported','already-in-lantern')),
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      quality TEXT NOT NULL CHECK(quality IN ('standard','4k')),
      source_status TEXT NOT NULL,
      source_availability TEXT NOT NULL,
      seasons TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      source_updated_at TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      modified_by TEXT,
      modified_by_profile TEXT REFERENCES profiles(id),
      fingerprint TEXT NOT NULL,
      imported_at INTEGER NOT NULL,
      PRIMARY KEY(instance_id,source_request_id)
    );
    CREATE INDEX IF NOT EXISTS seerr_request_imports_interest ON seerr_request_imports(interest_id);
    CREATE TABLE IF NOT EXISTS seerr_imported_titles (
      instance_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      tmdb_id INTEGER NOT NULL,
      title_id TEXT NOT NULL REFERENCES titles(id),
      migration_id TEXT NOT NULL REFERENCES seerr_migrations(id),
      created_at INTEGER NOT NULL,
      PRIMARY KEY(instance_id,kind,tmdb_id)
    );
  `)
  const titleColumns = new Set(
    store.all('PRAGMA table_info(seerr_migration_titles)').map((c) => c.name as string),
  )
  if (!titleColumns.has('tvdb_id'))
    store.db.exec('ALTER TABLE seerr_migration_titles ADD COLUMN tvdb_id INTEGER')
  if (!titleColumns.has('imdb_id'))
    store.db.exec('ALTER TABLE seerr_migration_titles ADD COLUMN imdb_id TEXT')
  if (!titleColumns.has('tvdb_state'))
    store.db.exec(
      "ALTER TABLE seerr_migration_titles ADD COLUMN tvdb_state TEXT CHECK(tvdb_state IN ('validated','disputed'))",
    )
  const requestColumns = columnsOf(store, 'seerr_migration_requests')
  if (!requestColumns.has('route'))
    store.db.exec('ALTER TABLE seerr_migration_requests ADD COLUMN route TEXT')
  if (!requestColumns.has('route_digest'))
    store.db.exec('ALTER TABLE seerr_migration_requests ADD COLUMN route_digest TEXT')
  const importColumns = columnsOf(store, 'seerr_request_imports')
  if (!importColumns.has('route'))
    store.db.exec('ALTER TABLE seerr_request_imports ADD COLUMN route TEXT')
  if (!importColumns.has('route_state'))
    store.db.exec(
      "ALTER TABLE seerr_request_imports ADD COLUMN route_state TEXT CHECK(route_state IN ('recorded','malformed','incomplete','no-choice'))",
    )
  if (!importColumns.has('route_version'))
    store.db.exec('ALTER TABLE seerr_request_imports ADD COLUMN route_version INTEGER')
  if (!importColumns.has('route_digest'))
    store.db.exec('ALTER TABLE seerr_request_imports ADD COLUMN route_digest TEXT')
  ensured.add(store)
}

export function seerrMigrationSchemaPresent(store: Store) {
  return !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='seerr_migrations'")
}
