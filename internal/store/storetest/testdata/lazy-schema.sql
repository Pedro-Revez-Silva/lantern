CREATE TABLE library_access_scopes (
    subject TEXT NOT NULL CHECK(subject IN ('account','profile')), subject_id TEXT NOT NULL,
    libraries TEXT, origin TEXT NOT NULL CHECK(origin IN ('native','jellyfin-migration')),
    source_ref TEXT, revision INTEGER NOT NULL CHECK(revision>0), updated_by TEXT, updated_at INTEGER NOT NULL,
    PRIMARY KEY(subject,subject_id)
  );
CREATE TABLE library_access_events (
    id TEXT PRIMARY KEY, subject TEXT NOT NULL, subject_id TEXT NOT NULL, action TEXT NOT NULL,
    before TEXT, after TEXT, origin TEXT NOT NULL, source_ref TEXT, actor_id TEXT, at INTEGER NOT NULL
  );
CREATE INDEX library_access_events_subject ON library_access_events(subject,subject_id,at);
CREATE TABLE title_consolidations (
    id TEXT PRIMARY KEY, survivor_id TEXT NOT NULL REFERENCES titles(id), absorbed TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE, receipt TEXT NOT NULL, snapshot TEXT NOT NULL,
    actor_id TEXT NOT NULL, applied_at INTEGER NOT NULL
  );
CREATE TABLE title_redirects (
    old_id TEXT PRIMARY KEY REFERENCES titles(id), title_id TEXT NOT NULL REFERENCES titles(id),
    consolidation_id TEXT NOT NULL REFERENCES title_consolidations(id), created_at INTEGER NOT NULL
  );
CREATE INDEX title_redirects_target ON title_redirects(title_id);
CREATE TABLE watch_later_native_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL,
      title_id TEXT NOT NULL,
      saved INTEGER NOT NULL CHECK(saved IN (0,1)),
      at INTEGER NOT NULL
    );
CREATE INDEX watch_later_native_events_title ON watch_later_native_events(profile_id,title_id,seq);
CREATE TABLE episode_coordinate_aliases (
      source_id TEXT NOT NULL REFERENCES series_sources(id),
      scheme TEXT NOT NULL CHECK(scheme IN ('absolute','date')),
      coordinate TEXT NOT NULL,
      episode_id TEXT REFERENCES episodes(id),
      evidence TEXT NOT NULL,
      change_id TEXT NOT NULL,
      actor_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(source_id,scheme,coordinate)
    );
CREATE UNIQUE INDEX episode_coordinate_aliases_target
      ON episode_coordinate_aliases(source_id,episode_id) WHERE episode_id IS NOT NULL;
CREATE TABLE episode_coordinate_changes (
      id TEXT PRIMARY KEY,
      title_id TEXT NOT NULL, source_id TEXT NOT NULL,
      scheme TEXT NOT NULL, coordinate TEXT NOT NULL,
      from_state TEXT NOT NULL CHECK(from_state IN ('none','blocked','mapped')), from_episode_id TEXT,
      to_state TEXT NOT NULL CHECK(to_state IN ('blocked','mapped')), to_episode_id TEXT,
      base_revision TEXT NOT NULL, revision TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, preview_id TEXT NOT NULL UNIQUE,
      evidence TEXT NOT NULL, at INTEGER NOT NULL
    );
CREATE INDEX episode_coordinate_changes_title ON episode_coordinate_changes(title_id,at);
CREATE TRIGGER episode_coordinate_changes_no_update BEFORE UPDATE ON episode_coordinate_changes
      BEGIN SELECT RAISE(ABORT,'Source coordinate alias changes are append-only.'); END;
CREATE TRIGGER episode_coordinate_changes_no_delete BEFORE DELETE ON episode_coordinate_changes
      BEGIN SELECT RAISE(ABORT,'Source coordinate alias changes are append-only.'); END;
CREATE TABLE episode_coordinate_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, source_id TEXT NOT NULL, source_revision TEXT NOT NULL,
      scheme TEXT NOT NULL, coordinate TEXT NOT NULL,
      from_state TEXT NOT NULL, from_episode_id TEXT,
      to_episode_id TEXT, to_season INTEGER, to_number INTEGER,
      evidence TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, change_id TEXT
    );
CREATE INDEX episode_coordinate_previews_profile ON episode_coordinate_previews(profile_id,created_at);
CREATE TABLE file_episode_coordinates (
      file_id TEXT PRIMARY KEY REFERENCES files(id),
      source_id TEXT REFERENCES series_sources(id), source_revision TEXT,
      scheme TEXT NOT NULL CHECK(scheme IN ('absolute','date')), coordinate TEXT NOT NULL,
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      origin TEXT NOT NULL, created_at INTEGER NOT NULL
    );
CREATE TABLE seerr_watch_later_ownership (
      instance_id TEXT NOT NULL,
      source_user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      profile_id TEXT NOT NULL,
      title_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('owned','released','withdrawn')),
      claim_seq INTEGER NOT NULL,
      claim_basis TEXT,
      move_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(instance_id,source_user_id,kind,tmdb_id,profile_id)
    );
CREATE INDEX seerr_watch_later_ownership_title ON seerr_watch_later_ownership(profile_id,title_id,state);
CREATE TABLE seerr_watchlist_moves (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK(state IN ('reading','review','applying','completed','cancelled','stale')),
      active INTEGER UNIQUE CHECK(active=1),
      instance_id TEXT NOT NULL,
      config_revision TEXT NOT NULL,
      server_name TEXT NOT NULL,
      step INTEGER NOT NULL DEFAULT 0,
      cursor TEXT NOT NULL,
      problem TEXT,
      reviewed_digest TEXT,
      created_by TEXT NOT NULL REFERENCES profiles(id),
      confirmed_by TEXT REFERENCES profiles(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    , create_titles INTEGER NOT NULL DEFAULT 0, country TEXT);
CREATE TABLE seerr_watchlist_steps (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      step INTEGER NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(move_id,step)
    );
CREATE TABLE seerr_watchlist_people (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      source_user_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      state TEXT NOT NULL,
      from_plex INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      pages_read INTEGER NOT NULL DEFAULT 0,
      restarts INTEGER NOT NULL DEFAULT 0,
      unreadable_items INTEGER NOT NULL DEFAULT 0,
      duplicate_items INTEGER NOT NULL DEFAULT 0,
      pass2_total INTEGER NOT NULL DEFAULT 0,
      pass2_unreadable INTEGER NOT NULL DEFAULT 0,
      pass2_duplicates INTEGER NOT NULL DEFAULT 0,
      pass2_from_plex INTEGER NOT NULL DEFAULT 0,
      verified INTEGER NOT NULL DEFAULT 0,
      reviewed_facts TEXT,
      PRIMARY KEY(move_id,source_user_id)
    );
CREATE TABLE seerr_watchlist_verify (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      source_user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY(move_id,source_user_id,kind,tmdb_id)
    );
CREATE TABLE seerr_watchlist_items (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      source_user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      withdrawal INTEGER NOT NULL DEFAULT 0,
      reviewed_outcome TEXT,
      reviewed_title_id TEXT,
      outcome TEXT,
      applied_at INTEGER,
      PRIMARY KEY(move_id,source_user_id,kind,tmdb_id)
    );
CREATE TABLE seerr_watchlist_titles (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('wanted','described','native','missing','unreadable','adult','over-limit','source-error')),
      provider TEXT,
      tvdb_id INTEGER,
      fingerprint TEXT,
      server_errors INTEGER NOT NULL DEFAULT 0,
      last_status INTEGER,
      failure_step INTEGER,
      revision TEXT,
      decided_by TEXT,
      decided_at INTEGER,
      PRIMARY KEY(move_id,kind,tmdb_id)
    );
CREATE TABLE seerr_watchlist_creation_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      instance_id TEXT NOT NULL,
      move_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      title_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(move_id,kind,tmdb_id)
    );
CREATE TABLE playlists (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
    name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
CREATE INDEX playlists_profile ON playlists(profile_id,updated_at);
CREATE TABLE playlist_entries (
    id TEXT PRIMARY KEY, playlist_id TEXT NOT NULL REFERENCES playlists(id),
    position INTEGER NOT NULL, title_id TEXT NOT NULL REFERENCES titles(id),
    episode_id TEXT REFERENCES episodes(id), added_at INTEGER NOT NULL
  );
CREATE INDEX playlist_entries_order ON playlist_entries(playlist_id,position);
CREATE TABLE request_import_holds (
      interest_id TEXT PRIMARY KEY REFERENCES interests(id),
      source TEXT NOT NULL CHECK(source IN ('seerr')),
      instance_id TEXT NOT NULL,
      migration_id TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      decision_state TEXT NOT NULL CHECK(decision_state IN ('pending','approved','declined')),
      decision_seasons TEXT NOT NULL,
      decision_reviewed_by TEXT,
      decision_updated_at TEXT NOT NULL,
      quality TEXT NOT NULL CHECK(quality IN ('standard','4k','both')),
      source_statuses TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      allowed_at INTEGER,
      allowed_by TEXT REFERENCES profiles(id)
    );
CREATE INDEX request_import_holds_allowed ON request_import_holds(allowed_at);
CREATE TABLE taste_choice_events (
        profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL,
        first_at INTEGER NOT NULL, PRIMARY KEY(profile_id,title_id)
      );
