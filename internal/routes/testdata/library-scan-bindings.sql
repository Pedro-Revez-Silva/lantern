CREATE TABLE IF NOT EXISTS file_binding_current (
      file_id TEXT PRIMARY KEY REFERENCES files(id),
      revision INTEGER NOT NULL CHECK(revision>0),
      title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT REFERENCES episodes(id),
      correction_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS file_binding_corrections (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL REFERENCES files(id),
      action TEXT NOT NULL CHECK(action IN ('correct','carry')),
      revision INTEGER NOT NULL,
      base_revision INTEGER NOT NULL,
      from_title_id TEXT NOT NULL, from_episode_id TEXT,
      to_title_id TEXT NOT NULL, to_episode_id TEXT,
      actor_id TEXT, actor_account_id TEXT, preview_id TEXT, carried_from TEXT,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      origin TEXT NOT NULL, library_id TEXT,
      provenance TEXT NOT NULL, note TEXT, at INTEGER NOT NULL,
      UNIQUE(file_id,revision)
    );
    CREATE INDEX IF NOT EXISTS file_binding_corrections_file ON file_binding_corrections(file_id,at);
    CREATE INDEX IF NOT EXISTS file_binding_corrections_identity ON file_binding_corrections(device,inode,size,mtime);
    CREATE TRIGGER IF NOT EXISTS file_binding_corrections_no_update BEFORE UPDATE ON file_binding_corrections
      BEGIN SELECT RAISE(ABORT,'File binding corrections are append-only.'); END;
    CREATE TRIGGER IF NOT EXISTS file_binding_corrections_no_delete BEFORE DELETE ON file_binding_corrections
      BEGIN SELECT RAISE(ABORT,'File binding corrections are append-only.'); END;
    CREATE TABLE IF NOT EXISTS file_binding_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      file_id TEXT NOT NULL, base_revision INTEGER NOT NULL,
      from_title_id TEXT NOT NULL, from_episode_id TEXT, to_title_id TEXT NOT NULL, to_episode_id TEXT,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      note TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, correction_id TEXT
    );
    CREATE INDEX IF NOT EXISTS file_binding_previews_profile ON file_binding_previews(profile_id,created_at);
