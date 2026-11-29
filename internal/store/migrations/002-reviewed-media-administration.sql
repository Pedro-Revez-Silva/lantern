CREATE TABLE IF NOT EXISTS combined_episode_conversions (
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL UNIQUE REFERENCES combined_episode_sets(id),
      file_id TEXT NOT NULL UNIQUE REFERENCES files(id),
      file_rowid INTEGER NOT NULL,
      preview_id TEXT NOT NULL UNIQUE, review_digest TEXT NOT NULL,
      from_title_id TEXT NOT NULL, from_episode_id TEXT NOT NULL,
      to_title_id TEXT NOT NULL,
      before TEXT NOT NULL, after TEXT NOT NULL,
      provenance_digest TEXT NOT NULL,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id), actor_account_id TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS combined_episode_conversions_no_update BEFORE UPDATE ON combined_episode_conversions
      BEGIN SELECT RAISE(ABORT,'Combined episode conversions are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS combined_episode_conversions_no_delete BEFORE DELETE ON combined_episode_conversions
      BEGIN SELECT RAISE(ABORT,'Combined episode conversions are immutable.'); END;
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
CREATE TABLE IF NOT EXISTS combined_download_staging (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('candidate','preview')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      job_id TEXT NOT NULL, file_index INTEGER NOT NULL,
      path TEXT NOT NULL,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      proof TEXT NOT NULL, proof_digest TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}', digest TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, set_id TEXT
    );
    CREATE INDEX IF NOT EXISTS combined_download_staging_profile ON combined_download_staging(profile_id,kind,created_at);

CREATE TABLE IF NOT EXISTS subtitle_owner_policy (
      id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL CHECK(state IN ('off','on')),
      revision INTEGER NOT NULL, owner_revision TEXT, reason TEXT,
      profile_id TEXT, account_id TEXT, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS subtitle_owner_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL,
      owner_revision TEXT, profile_id TEXT, account_id TEXT, reason TEXT, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS subtitle_owner_requests (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, episode_id TEXT, file_id TEXT NOT NULL, caption_id TEXT,
      action TEXT NOT NULL, language TEXT NOT NULL, reason TEXT NOT NULL, methods TEXT NOT NULL,
      paid_allowed INTEGER NOT NULL, ceiling_microusd TEXT NOT NULL,
      input_digest TEXT NOT NULL, owner_request TEXT NOT NULL, owner_digest TEXT,
      binding TEXT NOT NULL, review TEXT, digest TEXT,
      state TEXT NOT NULL CHECK(state IN ('previewing','reviewed','running','completed','failed','refused','cancelled','interrupted','unknown','expired')),
      outcome TEXT, receipt TEXT, held INTEGER NOT NULL DEFAULT 0,
      claim_id TEXT, claim_owner TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS subtitle_owner_requests_file ON subtitle_owner_requests(file_id, created_at);
    CREATE INDEX IF NOT EXISTS subtitle_owner_requests_state ON subtitle_owner_requests(state);
    CREATE TABLE IF NOT EXISTS subtitle_owner_events (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
      state TEXT NOT NULL, profile_id TEXT, detail TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS subtitle_owner_events_immutable BEFORE UPDATE ON subtitle_owner_events
      BEGIN SELECT RAISE(ABORT, 'subtitle owner events are immutable'); END;
