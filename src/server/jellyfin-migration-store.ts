import type { Store } from './store.ts'
import { ensureExternalIdentitiesSchema } from './external-identities.ts'
import { ensureArtworkSchema } from './artwork-store.ts'
import { ensureMetadataSourcesSchema } from './metadata-sources.ts'

const ensured = new WeakSet<Store>()

export const JELLYFIN_MIGRATION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS jellyfin_migrations (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    config_revision TEXT NOT NULL, server_id TEXT NOT NULL, server_name TEXT NOT NULL, server_version TEXT NOT NULL,
    libraries TEXT NOT NULL, options TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('inventory','review','applying','completed','cancelled','stale')),
    active INTEGER CHECK(active IS NULL OR active=1),
    phase TEXT NOT NULL, step INTEGER NOT NULL DEFAULT 0, cursor TEXT NOT NULL DEFAULT '{}',
    last_result TEXT, confirmed_digest TEXT, problem TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, confirmed_at INTEGER, completed_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS jellyfin_migrations_active ON jellyfin_migrations(active) WHERE active=1;
  CREATE TABLE IF NOT EXISTS jellyfin_migration_users (
    migration_id TEXT NOT NULL REFERENCES jellyfin_migrations(id), ref TEXT NOT NULL,
    source_user_id TEXT NOT NULL, name TEXT NOT NULL, administrator INTEGER NOT NULL, disabled INTEGER NOT NULL,
    has_password INTEGER NOT NULL, max_rating INTEGER, all_libraries INTEGER NOT NULL, libraries TEXT NOT NULL,
    audio_language TEXT, subtitle_language TEXT, last_activity_at TEXT,
    decision TEXT NOT NULL DEFAULT '{"kind":"skip"}', outcome TEXT NOT NULL DEFAULT 'pending',
    outcome_reason TEXT, native_profile_id TEXT,
    PRIMARY KEY(migration_id,ref), UNIQUE(migration_id,source_user_id)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_libraries (
    migration_id TEXT NOT NULL REFERENCES jellyfin_migrations(id), library_id TEXT NOT NULL,
    name TEXT NOT NULL, locations TEXT NOT NULL, PRIMARY KEY(migration_id,library_id)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_items (
    migration_id TEXT NOT NULL REFERENCES jellyfin_migrations(id), item_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('movie','series','episode')), library_id TEXT NOT NULL,
    snapshot TEXT NOT NULL, fingerprint TEXT NOT NULL, match TEXT NOT NULL, reason TEXT,
    file_id TEXT, title_id TEXT, episode_id TEXT, identity TEXT,
    outcome TEXT NOT NULL DEFAULT 'pending', outcome_reason TEXT,
    PRIMARY KEY(migration_id,item_id)
  );
  CREATE INDEX IF NOT EXISTS jellyfin_migration_items_kind ON jellyfin_migration_items(migration_id,kind,match);
  CREATE INDEX IF NOT EXISTS jellyfin_migration_items_title ON jellyfin_migration_items(migration_id,title_id);
  CREATE TABLE IF NOT EXISTS jellyfin_migration_user_items (
    migration_id TEXT NOT NULL REFERENCES jellyfin_migrations(id), source_user_id TEXT NOT NULL, item_id TEXT NOT NULL,
    type TEXT NOT NULL, played INTEGER NOT NULL, position_ticks INTEGER NOT NULL, play_count INTEGER NOT NULL,
    favorite INTEGER NOT NULL, last_played_at TEXT, outcome TEXT NOT NULL DEFAULT 'pending', outcome_reason TEXT,
    PRIMARY KEY(migration_id,source_user_id,item_id)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_fields (
    title_id TEXT NOT NULL REFERENCES titles(id), field TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
    value_digest TEXT NOT NULL, migration_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(title_id,field)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_title_facts (
    title_id TEXT PRIMARY KEY REFERENCES titles(id), server_id TEXT NOT NULL, item_id TEXT NOT NULL,
    facts TEXT NOT NULL, migration_id TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_episode_facts (
    episode_id TEXT PRIMARY KEY REFERENCES episodes(id), server_id TEXT NOT NULL, item_id TEXT NOT NULL,
    facts TEXT NOT NULL, migration_id TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_provider_ids (
    title_id TEXT NOT NULL REFERENCES titles(id), provider TEXT NOT NULL CHECK(provider IN ('tmdb','imdb','tvdb')),
    value TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL, migration_id TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(title_id,provider)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_person_art (
    server_id TEXT NOT NULL, person_id TEXT NOT NULL, tag TEXT NOT NULL, sha256 TEXT NOT NULL,
    mime TEXT NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')),
    width INTEGER NOT NULL, height INTEGER NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL,
    migration_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(server_id,person_id)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_episode_art (
    episode_id TEXT PRIMARY KEY REFERENCES episodes(id), sha256 TEXT NOT NULL,
    mime TEXT NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')),
    width INTEGER NOT NULL, height INTEGER NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL,
    server_id TEXT NOT NULL, item_id TEXT NOT NULL, tag TEXT NOT NULL, migration_id TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_subtitles (
    id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES files(id),
    origin TEXT NOT NULL CHECK(origin IN ('local','copied')), path TEXT,
    format TEXT NOT NULL CHECK(format IN ('srt','vtt')), language TEXT NOT NULL, label TEXT NOT NULL,
    forced INTEGER NOT NULL, sha256 TEXT, bytes BLOB, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
    stream_index INTEGER NOT NULL, migration_id TEXT NOT NULL, at INTEGER NOT NULL,
    UNIQUE(file_id,server_id,item_id,stream_index),
    CHECK((origin='local' AND path IS NOT NULL AND bytes IS NULL) OR (origin='copied' AND path IS NULL AND bytes IS NOT NULL))
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_state (
    profile_id TEXT NOT NULL REFERENCES profiles(id), server_id TEXT NOT NULL, source_user_id TEXT NOT NULL,
    item_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('progress','favorite')), title_id TEXT NOT NULL,
    position REAL, duration REAL, completed INTEGER, play_count INTEGER, source_last_played_at TEXT,
    migration_id TEXT NOT NULL, applied_at INTEGER NOT NULL,
    PRIMARY KEY(profile_id,server_id,source_user_id,item_id,kind)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_user_feedback (
    migration_id TEXT NOT NULL REFERENCES jellyfin_migrations(id), source_user_id TEXT NOT NULL, item_id TEXT NOT NULL,
    type TEXT NOT NULL, likes INTEGER CHECK(likes IS NULL OR likes IN (0,1)), favorite INTEGER NOT NULL,
    outcome TEXT NOT NULL DEFAULT 'pending', outcome_reason TEXT,
    PRIMARY KEY(migration_id,source_user_id,item_id)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_feedback (
    profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL,
    server_id TEXT NOT NULL, source_user_id TEXT NOT NULL, item_id TEXT NOT NULL,
    signal TEXT NOT NULL CHECK(signal IN ('like','dislike')), migration_id TEXT NOT NULL, applied_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'owned' CHECK(state IN ('owned','released','withdrawn')),
    PRIMARY KEY(profile_id,title_id)
  );
  CREATE INDEX IF NOT EXISTS jellyfin_migration_feedback_source ON jellyfin_migration_feedback(server_id,source_user_id,item_id);
  CREATE TABLE IF NOT EXISTS jellyfin_migration_activations (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id), profile_id TEXT NOT NULL, server_id TEXT NOT NULL,
    source_user_id TEXT NOT NULL, source_name TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','needs-password','claimed','revoked')),
    sentinel TEXT NOT NULL, migration_id TEXT NOT NULL, created_at INTEGER NOT NULL, claimed_at INTEGER,
    UNIQUE(server_id,source_user_id)
  );
  CREATE TABLE IF NOT EXISTS jellyfin_migration_changes (
    id TEXT PRIMARY KEY, migration_id TEXT NOT NULL, title_id TEXT NOT NULL, item_id TEXT NOT NULL,
    fields TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL
  );
`

const USER_ACCESS_COLUMNS = [
  ['max_sub_rating', 'INTEGER'],
  ['rating_invalid', 'INTEGER NOT NULL DEFAULT 0'],
  ['block_unrated', "TEXT NOT NULL DEFAULT '[]'"],
  ['policy_known', 'INTEGER NOT NULL DEFAULT 0'],
  ['library_outcome', 'TEXT'],
  ['unsupported_policy', "TEXT NOT NULL DEFAULT '[]'"],
  ['policy_flags', 'TEXT'],
  ['consent', 'TEXT'],
  ['reviewed_consent', 'TEXT'],
  ['policy_disposition', 'TEXT'],
] as const

const MIGRATION_COLUMNS = [
  ['classification_country', 'TEXT'],
  ['likes_read', 'INTEGER'],
  ['policy_read', 'INTEGER'],
] as const

export function ensureJellyfinMigrationSchema(store: Store) {
  if (ensured.has(store)) return
  ensureExternalIdentitiesSchema(store)
  ensureArtworkSchema(store)
  ensureMetadataSourcesSchema(store)
  store.db.exec(JELLYFIN_MIGRATION_SCHEMA)
  const columns = new Set(
    store.all<{ name: string }>('PRAGMA table_info(jellyfin_migration_users)').map((c) => c.name),
  )
  for (const [column, definition] of USER_ACCESS_COLUMNS)
    if (!columns.has(column))
      store.db.exec(`ALTER TABLE jellyfin_migration_users ADD COLUMN ${column} ${definition}`)
  const migrationColumns = new Set(
    store.all<{ name: string }>('PRAGMA table_info(jellyfin_migrations)').map((c) => c.name),
  )
  for (const [column, definition] of MIGRATION_COLUMNS)
    if (!migrationColumns.has(column))
      store.db.exec(`ALTER TABLE jellyfin_migrations ADD COLUMN ${column} ${definition}`)
  if (!store.db.isTransaction) ensured.add(store)
}

export const jellyfinMigrationSchemaPresent = (store: Store) =>
  ensured.has(store) ||
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migrations'")

export const JELLYFIN_MIGRATION_RESTORE_SQL = [
  "UPDATE jellyfin_migrations SET state='stale',active=NULL,problem='Lantern was restored from a backup. Start a new migration.' WHERE active=1",
  'DELETE FROM jellyfin_migration_user_items',
  'DELETE FROM jellyfin_migration_user_feedback',
]
