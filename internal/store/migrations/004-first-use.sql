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

CREATE TABLE IF NOT EXISTS episode_coordinate_aliases (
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

CREATE UNIQUE INDEX IF NOT EXISTS episode_coordinate_aliases_target
      ON episode_coordinate_aliases(source_id,episode_id) WHERE episode_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS episode_coordinate_changes (
      id TEXT PRIMARY KEY,
      title_id TEXT NOT NULL, source_id TEXT NOT NULL,
      scheme TEXT NOT NULL, coordinate TEXT NOT NULL,
      from_state TEXT NOT NULL CHECK(from_state IN ('none','blocked','mapped')), from_episode_id TEXT,
      to_state TEXT NOT NULL CHECK(to_state IN ('blocked','mapped')), to_episode_id TEXT,
      base_revision TEXT NOT NULL, revision TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, preview_id TEXT NOT NULL UNIQUE,
      evidence TEXT NOT NULL, at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS episode_coordinate_changes_title ON episode_coordinate_changes(title_id,at);

CREATE TRIGGER IF NOT EXISTS episode_coordinate_changes_no_update BEFORE UPDATE ON episode_coordinate_changes
      BEGIN SELECT RAISE(ABORT,'Source coordinate alias changes are append-only.'); END;

CREATE TRIGGER IF NOT EXISTS episode_coordinate_changes_no_delete BEFORE DELETE ON episode_coordinate_changes
      BEGIN SELECT RAISE(ABORT,'Source coordinate alias changes are append-only.'); END;

CREATE TABLE IF NOT EXISTS episode_coordinate_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, source_id TEXT NOT NULL, source_revision TEXT NOT NULL,
      scheme TEXT NOT NULL, coordinate TEXT NOT NULL,
      from_state TEXT NOT NULL, from_episode_id TEXT,
      to_episode_id TEXT, to_season INTEGER, to_number INTEGER,
      evidence TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, change_id TEXT
    );

CREATE INDEX IF NOT EXISTS episode_coordinate_previews_profile ON episode_coordinate_previews(profile_id,created_at);

CREATE TABLE IF NOT EXISTS file_episode_coordinates (
      file_id TEXT PRIMARY KEY REFERENCES files(id),
      source_id TEXT REFERENCES series_sources(id), source_revision TEXT,
      scheme TEXT NOT NULL CHECK(scheme IN ('absolute','date')), coordinate TEXT NOT NULL,
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      origin TEXT NOT NULL, created_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS title_consolidations (
    id TEXT PRIMARY KEY, survivor_id TEXT NOT NULL REFERENCES titles(id), absorbed TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE, receipt TEXT NOT NULL, snapshot TEXT NOT NULL,
    actor_id TEXT NOT NULL, applied_at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS title_redirects (
    old_id TEXT PRIMARY KEY REFERENCES titles(id), title_id TEXT NOT NULL REFERENCES titles(id),
    consolidation_id TEXT NOT NULL REFERENCES title_consolidations(id), created_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS title_redirects_target ON title_redirects(title_id);

CREATE TABLE IF NOT EXISTS metadata_attachments (
      title_id TEXT PRIMARY KEY REFERENCES titles(id),
      provider_id INTEGER NOT NULL UNIQUE,
      change_id TEXT NOT NULL UNIQUE,
      actor_id TEXT NOT NULL, at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS metadata_attachment_episodes (
      title_id TEXT NOT NULL REFERENCES titles(id),
      provider_season INTEGER NOT NULL, provider_episode INTEGER NOT NULL,
      provider_name TEXT NOT NULL,
      episode_id TEXT REFERENCES episodes(id),
      native_season INTEGER, native_number INTEGER,
      name_before TEXT, name_after TEXT,
      change_id TEXT NOT NULL,
      PRIMARY KEY(title_id,provider_season,provider_episode)
    );

CREATE UNIQUE INDEX IF NOT EXISTS metadata_attachment_episodes_target
      ON metadata_attachment_episodes(title_id,episode_id) WHERE episode_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS metadata_attachment_changes (
      id TEXT PRIMARY KEY, title_id TEXT NOT NULL, provider_id INTEGER NOT NULL,
      provider_name TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, preview_id TEXT NOT NULL UNIQUE,
      native_revision TEXT NOT NULL, provider_digest TEXT NOT NULL,
      before TEXT NOT NULL, after TEXT NOT NULL,
      linked INTEGER NOT NULL, unlinked INTEGER NOT NULL,
      evidence TEXT NOT NULL, at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS metadata_attachment_changes_title ON metadata_attachment_changes(title_id,at);

CREATE TABLE IF NOT EXISTS metadata_attachment_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, provider_id INTEGER NOT NULL, provider_digest TEXT NOT NULL,
      native_revision TEXT NOT NULL, title_state TEXT NOT NULL, source_signature TEXT NOT NULL,
      configuration TEXT NOT NULL, payload TEXT NOT NULL, evidence TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, change_id TEXT
    );

CREATE INDEX IF NOT EXISTS metadata_attachment_previews_profile ON metadata_attachment_previews(profile_id,created_at);

CREATE TRIGGER IF NOT EXISTS metadata_attachments_no_update BEFORE UPDATE ON metadata_attachments
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachments_no_delete BEFORE DELETE ON metadata_attachments
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_episodes_no_update BEFORE UPDATE ON metadata_attachment_episodes
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_episodes_no_delete BEFORE DELETE ON metadata_attachment_episodes
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_changes_no_update BEFORE UPDATE ON metadata_attachment_changes
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_changes_no_delete BEFORE DELETE ON metadata_attachment_changes
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TABLE IF NOT EXISTS metadata_attachment_episode_ids (
      title_id TEXT NOT NULL REFERENCES titles(id),
      provider_season INTEGER NOT NULL, provider_episode INTEGER NOT NULL,
      provider_episode_id INTEGER NOT NULL CHECK(provider_episode_id BETWEEN 1 AND 2147483647),
      change_id TEXT NOT NULL,
      PRIMARY KEY(title_id,provider_season,provider_episode),
      UNIQUE(title_id,provider_episode_id)
    );

CREATE TRIGGER IF NOT EXISTS metadata_attachment_episode_ids_original
      BEFORE INSERT ON metadata_attachment_episode_ids
      WHEN NOT EXISTS (SELECT 1 FROM metadata_attachment_episodes e WHERE e.title_id=NEW.title_id
        AND e.provider_season=NEW.provider_season AND e.provider_episode=NEW.provider_episode AND e.change_id=NEW.change_id)
      BEGIN SELECT RAISE(ABORT,'A provider episode id must belong to an original attachment decision.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_episode_ids_no_update BEFORE UPDATE ON metadata_attachment_episode_ids
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_episode_ids_no_delete BEFORE DELETE ON metadata_attachment_episode_ids
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TABLE IF NOT EXISTS metadata_attachment_generations (
      title_id TEXT NOT NULL REFERENCES titles(id),
      generation INTEGER NOT NULL CHECK(generation >= 1),
      change_id TEXT NOT NULL UNIQUE,
      attachment_change_id TEXT NOT NULL,
      provider_id INTEGER NOT NULL,
      previous_revision TEXT NOT NULL, revision TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, preview_id TEXT NOT NULL UNIQUE,
      native_revision TEXT NOT NULL, provider_digest TEXT NOT NULL,
      baselined INTEGER NOT NULL, linked INTEGER NOT NULL CHECK(linked >= 1),
      unlinked INTEGER NOT NULL, renamed INTEGER NOT NULL,
      evidence TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(title_id,generation)
    );

CREATE TABLE IF NOT EXISTS metadata_attachment_extension_episodes (
      title_id TEXT NOT NULL REFERENCES titles(id),
      provider_season INTEGER NOT NULL, provider_episode INTEGER NOT NULL,
      provider_episode_id INTEGER NOT NULL CHECK(provider_episode_id BETWEEN 1 AND 2147483647),
      provider_name TEXT NOT NULL, air_date TEXT,
      episode_id TEXT REFERENCES episodes(id),
      native_season INTEGER, native_number INTEGER, name_before TEXT, name_after TEXT,
      generation INTEGER NOT NULL, change_id TEXT NOT NULL,
      PRIMARY KEY(title_id,provider_season,provider_episode),
      UNIQUE(title_id,provider_episode_id)
    );

CREATE UNIQUE INDEX IF NOT EXISTS metadata_attachment_extension_episodes_target
      ON metadata_attachment_extension_episodes(title_id,episode_id) WHERE episode_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS metadata_attachment_baselines (
      title_id TEXT NOT NULL REFERENCES titles(id),
      provider_season INTEGER NOT NULL, provider_episode INTEGER NOT NULL,
      provider_episode_id INTEGER NOT NULL CHECK(provider_episode_id BETWEEN 1 AND 2147483647),
      current_name TEXT NOT NULL, air_date TEXT,
      generation INTEGER NOT NULL, change_id TEXT NOT NULL,
      PRIMARY KEY(title_id,provider_season,provider_episode),
      UNIQUE(title_id,provider_episode_id)
    );

CREATE TABLE IF NOT EXISTS metadata_attachment_extension_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, provider_id INTEGER NOT NULL, provider_digest TEXT NOT NULL,
      native_revision TEXT NOT NULL, revision TEXT NOT NULL, title_state TEXT NOT NULL,
      source_signature TEXT NOT NULL, configuration TEXT NOT NULL, payload TEXT NOT NULL,
      evidence TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, change_id TEXT
    );

CREATE INDEX IF NOT EXISTS metadata_attachment_extension_previews_profile
      ON metadata_attachment_extension_previews(profile_id,created_at);

CREATE TRIGGER IF NOT EXISTS metadata_attachment_generations_order
      BEFORE INSERT ON metadata_attachment_generations
      WHEN NOT EXISTS (SELECT 1 FROM metadata_attachments a WHERE a.title_id=NEW.title_id
          AND a.change_id=NEW.attachment_change_id AND a.provider_id=NEW.provider_id)
        OR NEW.generation <> 1 + COALESCE((SELECT MAX(generation) FROM metadata_attachment_generations
          WHERE title_id=NEW.title_id),0)
      BEGIN SELECT RAISE(ABORT,'An attachment extension must follow the latest reviewed generation.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_extension_episodes_unique
      BEFORE INSERT ON metadata_attachment_extension_episodes
      WHEN NOT EXISTS (SELECT 1 FROM metadata_attachment_generations g WHERE g.title_id=NEW.title_id
          AND g.generation=NEW.generation AND g.change_id=NEW.change_id)
        OR EXISTS (SELECT 1 FROM metadata_attachment_episodes e WHERE e.title_id=NEW.title_id
          AND e.provider_season=NEW.provider_season AND e.provider_episode=NEW.provider_episode)
        OR (NEW.episode_id IS NOT NULL AND EXISTS (SELECT 1 FROM metadata_attachment_episodes e
          WHERE e.title_id=NEW.title_id AND e.episode_id=NEW.episode_id))
        OR EXISTS (SELECT 1 FROM metadata_attachment_episode_ids i WHERE i.title_id=NEW.title_id
          AND i.provider_episode_id=NEW.provider_episode_id)
        OR EXISTS (SELECT 1 FROM metadata_attachment_baselines b WHERE b.title_id=NEW.title_id
          AND b.provider_episode_id=NEW.provider_episode_id)
      BEGIN SELECT RAISE(ABORT,'An earlier decision already uses this provider coordinate, provider episode or native episode.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_baselines_original
      BEFORE INSERT ON metadata_attachment_baselines
      WHEN NOT EXISTS (SELECT 1 FROM metadata_attachment_generations g WHERE g.title_id=NEW.title_id
          AND g.generation=NEW.generation AND g.change_id=NEW.change_id AND g.baselined=1)
        OR NOT EXISTS (SELECT 1 FROM metadata_attachment_episodes e WHERE e.title_id=NEW.title_id
          AND e.provider_season=NEW.provider_season AND e.provider_episode=NEW.provider_episode)
        OR EXISTS (SELECT 1 FROM metadata_attachment_episode_ids i WHERE i.title_id=NEW.title_id
          AND ((i.provider_season=NEW.provider_season AND i.provider_episode=NEW.provider_episode)
            OR i.provider_episode_id=NEW.provider_episode_id))
        OR EXISTS (SELECT 1 FROM metadata_attachment_extension_episodes x WHERE x.title_id=NEW.title_id
          AND x.provider_episode_id=NEW.provider_episode_id)
      BEGIN SELECT RAISE(ABORT,'A provider baseline must recheck one original decision without a recorded provider episode.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_generations_no_update BEFORE UPDATE ON metadata_attachment_generations
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_generations_no_delete BEFORE DELETE ON metadata_attachment_generations
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_extension_episodes_no_update BEFORE UPDATE ON metadata_attachment_extension_episodes
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_extension_episodes_no_delete BEFORE DELETE ON metadata_attachment_extension_episodes
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_baselines_no_update BEFORE UPDATE ON metadata_attachment_baselines
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_attachment_baselines_no_delete BEFORE DELETE ON metadata_attachment_baselines
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;

CREATE TABLE IF NOT EXISTS artwork_blobs (
      sha256 TEXT PRIMARY KEY, mime TEXT NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')),
      width INTEGER NOT NULL, height INTEGER NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS title_artwork (
      title_id TEXT NOT NULL REFERENCES titles(id), slot TEXT NOT NULL CHECK(slot IN ('poster','backdrop')),
      sha256 TEXT NOT NULL REFERENCES artwork_blobs(sha256), source TEXT NOT NULL,
      source_server TEXT NOT NULL, source_item TEXT NOT NULL, change_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(title_id,slot)
    );

CREATE INDEX IF NOT EXISTS title_artwork_blob ON title_artwork(sha256);

CREATE TABLE IF NOT EXISTS metadata_source_reviews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      config_revision TEXT NOT NULL, server_id TEXT NOT NULL, server_name TEXT NOT NULL, server_version TEXT NOT NULL,
      library_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      start INTEGER NOT NULL, total INTEGER NOT NULL, fields TEXT NOT NULL, payload TEXT NOT NULL,
      state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, receipt TEXT
    );

CREATE INDEX IF NOT EXISTS metadata_source_reviews_profile ON metadata_source_reviews(profile_id,state);

CREATE TABLE IF NOT EXISTS metadata_source_review_art (
      review_id TEXT NOT NULL REFERENCES metadata_source_reviews(id), ref TEXT NOT NULL,
      slot TEXT NOT NULL CHECK(slot IN ('poster','backdrop')), sha256 TEXT NOT NULL, mime TEXT NOT NULL,
      width INTEGER NOT NULL, height INTEGER NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(review_id,ref,slot)
    );

CREATE TABLE IF NOT EXISTS metadata_source_links (
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')), title_id TEXT NOT NULL REFERENCES titles(id),
      library_id TEXT NOT NULL, change_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(source,server_id,item_id)
    );

CREATE UNIQUE INDEX IF NOT EXISTS metadata_source_links_title ON metadata_source_links(source,server_id,title_id);

CREATE TABLE IF NOT EXISTS metadata_source_changes (
      id TEXT PRIMARY KEY, review_id TEXT NOT NULL, title_id TEXT NOT NULL REFERENCES titles(id),
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL,
      fields TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL, at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS metadata_source_changes_at ON metadata_source_changes(at);

CREATE TABLE IF NOT EXISTS metadata_source_identities (
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')), provider TEXT NOT NULL CHECK(provider='tmdb'),
      provider_id INTEGER NOT NULL CHECK(provider_id>0), title_id TEXT NOT NULL REFERENCES titles(id),
      review_id TEXT NOT NULL, change_id TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(source,server_id,item_id,provider)
    );

CREATE INDEX IF NOT EXISTS metadata_source_identities_provider ON metadata_source_identities(kind,provider,provider_id);

CREATE INDEX IF NOT EXISTS metadata_source_identities_title ON metadata_source_identities(title_id);

CREATE TRIGGER IF NOT EXISTS metadata_source_links_no_update BEFORE UPDATE ON metadata_source_links
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_source_links_no_delete BEFORE DELETE ON metadata_source_links
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_source_changes_no_update BEFORE UPDATE ON metadata_source_changes
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_source_changes_no_delete BEFORE DELETE ON metadata_source_changes
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_source_identities_no_update BEFORE UPDATE ON metadata_source_identities
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS metadata_source_identities_no_delete BEFORE DELETE ON metadata_source_identities
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;

CREATE TABLE IF NOT EXISTS source_episode_attachments (
    file_id TEXT PRIMARY KEY REFERENCES files(id), batch_id TEXT NOT NULL, migration_id TEXT NOT NULL,
    source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
    title_id TEXT NOT NULL, episode_id TEXT NOT NULL, created_episode INTEGER NOT NULL,
    source_season INTEGER NOT NULL, source_episode INTEGER NOT NULL,
    path TEXT NOT NULL, identity TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS source_episode_attachment_batches (
    id TEXT PRIMARY KEY, migration_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
    receipt TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL
  );

CREATE TABLE IF NOT EXISTS jellyfin_compat_aliases (
      alias TEXT PRIMARY KEY, kind TEXT NOT NULL, native_id TEXT NOT NULL, UNIQUE(kind,native_id)
    );

CREATE TABLE IF NOT EXISTS jellyfin_compat_devices (
      device_token TEXT PRIMARY KEY REFERENCES devices(token) ON DELETE CASCADE ON UPDATE CASCADE,
      key_id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('session','api-key')),
      profile_id TEXT NOT NULL REFERENCES profiles(id), account_id TEXT NOT NULL REFERENCES accounts(id),
      client TEXT NOT NULL, device_name TEXT NOT NULL, device_id TEXT NOT NULL, app_version TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_seen_at INTEGER, capabilities TEXT NOT NULL DEFAULT '{}'
    );

CREATE INDEX IF NOT EXISTS jellyfin_compat_devices_profile ON jellyfin_compat_devices(profile_id,device_id,kind);

CREATE TABLE IF NOT EXISTS jellyfin_compat_quick_connect (
      secret_hash TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, client TEXT NOT NULL, device_name TEXT NOT NULL,
      device_id TEXT NOT NULL, app_version TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      profile_id TEXT REFERENCES profiles(id), account_id TEXT REFERENCES accounts(id), approved_at INTEGER
    );

CREATE TABLE IF NOT EXISTS jellyfin_compat_display_preferences (
      profile_id TEXT NOT NULL REFERENCES profiles(id), preference_id TEXT NOT NULL, client TEXT NOT NULL,
      value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(profile_id,preference_id,client)
    );

CREATE TABLE IF NOT EXISTS watch_later_native_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL,
      title_id TEXT NOT NULL,
      saved INTEGER NOT NULL CHECK(saved IN (0,1)),
      at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS watch_later_native_events_title ON watch_later_native_events(profile_id,title_id,seq);

CREATE TABLE IF NOT EXISTS playlists (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
    name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS playlists_profile ON playlists(profile_id,updated_at);

CREATE TABLE IF NOT EXISTS playlist_entries (
    id TEXT PRIMARY KEY, playlist_id TEXT NOT NULL REFERENCES playlists(id),
    position INTEGER NOT NULL, title_id TEXT NOT NULL REFERENCES titles(id),
    episode_id TEXT REFERENCES episodes(id), added_at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS playlist_entries_order ON playlist_entries(playlist_id,position);

CREATE TABLE IF NOT EXISTS library_access_scopes (
    subject TEXT NOT NULL CHECK(subject IN ('account','profile')), subject_id TEXT NOT NULL,
    libraries TEXT, origin TEXT NOT NULL CHECK(origin IN ('native','jellyfin-migration')),
    source_ref TEXT, revision INTEGER NOT NULL CHECK(revision>0), updated_by TEXT, updated_at INTEGER NOT NULL,
    PRIMARY KEY(subject,subject_id)
  );

CREATE TABLE IF NOT EXISTS library_access_events (
    id TEXT PRIMARY KEY, subject TEXT NOT NULL, subject_id TEXT NOT NULL, action TEXT NOT NULL,
    before TEXT, after TEXT, origin TEXT NOT NULL, source_ref TEXT, actor_id TEXT, at INTEGER NOT NULL
  );

CREATE INDEX IF NOT EXISTS library_access_events_subject ON library_access_events(subject,subject_id,at);

CREATE TABLE IF NOT EXISTS identity_provider_links (
      issuer TEXT NOT NULL, subject TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id),
      method TEXT NOT NULL CHECK(method IN ('owner','invitation','created')), created_by TEXT,
      created_at INTEGER NOT NULL, last_sign_in_at INTEGER,
      PRIMARY KEY(issuer,subject), UNIQUE(account_id,issuer)
    );

CREATE TABLE IF NOT EXISTS identity_provider_attempts (
      state_hash TEXT PRIMARY KEY,
      purpose TEXT NOT NULL CHECK(purpose IN ('sign-in','invitation','link','password')),
      browser_hash TEXT NOT NULL, verifier TEXT NOT NULL, nonce TEXT NOT NULL,
      issuer TEXT NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
      device_token TEXT, account_id TEXT, profile_id TEXT, credential_hash TEXT, invitation_hash TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS identity_provider_attempts_browser ON identity_provider_attempts(browser_hash);

CREATE TABLE IF NOT EXISTS identity_provider_invitations (
      token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id),
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS identity_provider_proofs (
      device_token TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id),
      profile_id TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL,
      verified_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(device_token,account_id)
    );

CREATE TABLE IF NOT EXISTS account_setup_invitations (
      account_id TEXT PRIMARY KEY REFERENCES accounts(id),
      token_hash TEXT NOT NULL UNIQUE,
      server_id TEXT NOT NULL,
      source_user_id TEXT NOT NULL,
      credential_hash TEXT NOT NULL,
      events_before INTEGER NOT NULL,
      created_by TEXT NOT NULL REFERENCES profiles(id),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS external_identities (
      source TEXT NOT NULL CHECK(source IN ('jellyfin','seerr')),
      server_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('user','library','movie','series','season','episode','media-source')),
      external_id TEXT NOT NULL,
      native_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(source,server_id,kind,external_id)
    );

CREATE INDEX IF NOT EXISTS external_identities_native ON external_identities(source,server_id,kind,native_id);

CREATE INDEX IF NOT EXISTS external_identities_external ON external_identities(source,server_id,external_id);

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

ALTER TABLE jellyfin_migration_users ADD COLUMN max_sub_rating INTEGER;

ALTER TABLE jellyfin_migration_users ADD COLUMN rating_invalid INTEGER NOT NULL DEFAULT 0;

ALTER TABLE jellyfin_migration_users ADD COLUMN block_unrated TEXT NOT NULL DEFAULT '[]';

ALTER TABLE jellyfin_migration_users ADD COLUMN policy_known INTEGER NOT NULL DEFAULT 0;

ALTER TABLE jellyfin_migration_users ADD COLUMN library_outcome TEXT;

ALTER TABLE jellyfin_migration_users ADD COLUMN unsupported_policy TEXT NOT NULL DEFAULT '[]';

ALTER TABLE jellyfin_migration_users ADD COLUMN policy_flags TEXT;

ALTER TABLE jellyfin_migration_users ADD COLUMN consent TEXT;

ALTER TABLE jellyfin_migration_users ADD COLUMN reviewed_consent TEXT;

ALTER TABLE jellyfin_migration_users ADD COLUMN policy_disposition TEXT;

ALTER TABLE jellyfin_migrations ADD COLUMN classification_country TEXT;

ALTER TABLE jellyfin_migrations ADD COLUMN likes_read INTEGER;

ALTER TABLE jellyfin_migrations ADD COLUMN policy_read INTEGER;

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

CREATE TABLE IF NOT EXISTS request_import_holds (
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

CREATE INDEX IF NOT EXISTS request_import_holds_allowed ON request_import_holds(allowed_at);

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

ALTER TABLE seerr_migration_titles ADD COLUMN tvdb_id INTEGER;

ALTER TABLE seerr_migration_titles ADD COLUMN imdb_id TEXT;

ALTER TABLE seerr_migration_titles ADD COLUMN tvdb_state TEXT CHECK(tvdb_state IN ('validated','disputed'));

ALTER TABLE seerr_migration_requests ADD COLUMN route TEXT;

ALTER TABLE seerr_migration_requests ADD COLUMN route_digest TEXT;

ALTER TABLE seerr_request_imports ADD COLUMN route TEXT;

ALTER TABLE seerr_request_imports ADD COLUMN route_state TEXT CHECK(route_state IN ('recorded','malformed','incomplete','no-choice'));

ALTER TABLE seerr_request_imports ADD COLUMN route_version INTEGER;

ALTER TABLE seerr_request_imports ADD COLUMN route_digest TEXT;

CREATE TABLE IF NOT EXISTS seerr_watch_later_ownership (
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

CREATE INDEX IF NOT EXISTS seerr_watch_later_ownership_title ON seerr_watch_later_ownership(profile_id,title_id,state);

CREATE TABLE IF NOT EXISTS seerr_watchlist_moves (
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
    );

CREATE TABLE IF NOT EXISTS seerr_watchlist_steps (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      step INTEGER NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(move_id,step)
    );

CREATE TABLE IF NOT EXISTS seerr_watchlist_people (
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

CREATE TABLE IF NOT EXISTS seerr_watchlist_verify (
      move_id TEXT NOT NULL REFERENCES seerr_watchlist_moves(id),
      source_user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      tmdb_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY(move_id,source_user_id,kind,tmdb_id)
    );

CREATE TABLE IF NOT EXISTS seerr_watchlist_items (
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

CREATE TABLE IF NOT EXISTS seerr_watchlist_titles (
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

CREATE TABLE IF NOT EXISTS seerr_watchlist_creation_events (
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

ALTER TABLE seerr_watchlist_moves ADD COLUMN create_titles INTEGER NOT NULL DEFAULT 0;

ALTER TABLE seerr_watchlist_moves ADD COLUMN country TEXT;

CREATE TABLE IF NOT EXISTS arr_targets (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL CHECK(app IN ('radarr')),
      config_revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      version TEXT NOT NULL,
      facts TEXT NOT NULL,
      verified_by TEXT NOT NULL REFERENCES profiles(id),
      verified_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS arr_routes (
      kind TEXT NOT NULL CHECK(kind IN ('movie')),
      tier TEXT NOT NULL CHECK(tier IN ('standard')),
      target_id TEXT NOT NULL,
      config_revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      translation TEXT NOT NULL,
      digest TEXT NOT NULL,
      upgrade_acknowledged INTEGER NOT NULL CHECK(upgrade_acknowledged IN (0,1)),
      enabled_by TEXT NOT NULL REFERENCES profiles(id),
      enabled_at INTEGER NOT NULL,
      PRIMARY KEY(kind,tier)
    );

CREATE TABLE IF NOT EXISTS arr_route_events (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      tier TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enabled','disabled')),
      target_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id),
      at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS arr_submissions (
      id TEXT PRIMARY KEY,
      title_id TEXT NOT NULL REFERENCES titles(id),
      kind TEXT NOT NULL CHECK(kind IN ('movie')),
      tier TEXT NOT NULL CHECK(tier IN ('standard')),
      target_id TEXT NOT NULL,
      config_revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      translation_digest TEXT NOT NULL,
      translation TEXT NOT NULL,
      tmdb_id INTEGER NOT NULL,
      arr_id INTEGER,
      intent TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('planned','submitting','unknown','failed','added','adopted','mismatch','conflict','removed','searching','downloading','importing','arr-imported','nonconforming','available')),
      message TEXT NOT NULL DEFAULT '',
      progress REAL,
      search_on_add INTEGER NOT NULL CHECK(search_on_add IN (0,1)),
      sent_at INTEGER,
      claim_owner TEXT,
      claim_until INTEGER NOT NULL DEFAULT 0,
      file_id TEXT,
      proof TEXT,
      created_by TEXT NOT NULL REFERENCES profiles(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER,
      resolved_by TEXT REFERENCES profiles(id),
      resolution TEXT
    );

CREATE UNIQUE INDEX IF NOT EXISTS arr_submissions_open ON arr_submissions(title_id,tier) WHERE resolved_at IS NULL;

CREATE INDEX IF NOT EXISTS arr_submissions_title ON arr_submissions(title_id,created_at);

CREATE TABLE IF NOT EXISTS arr_submission_events (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL REFERENCES arr_submissions(id),
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '{}',
      at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS arr_submission_events_submission ON arr_submission_events(submission_id,at);

ALTER TABLE arr_submissions ADD COLUMN proof_policy TEXT;

CREATE TABLE IF NOT EXISTS arr_series_targets (
      id TEXT PRIMARY KEY,
      config_revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      version TEXT NOT NULL,
      facts TEXT NOT NULL,
      verified_by TEXT NOT NULL REFERENCES profiles(id),
      verified_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS arr_series_routes (
      kind TEXT NOT NULL CHECK(kind IN ('series')),
      tier TEXT NOT NULL CHECK(tier IN ('standard')),
      target_id TEXT NOT NULL,
      config_revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      translation TEXT NOT NULL,
      digest TEXT NOT NULL,
      enabled_by TEXT NOT NULL REFERENCES profiles(id),
      enabled_at INTEGER NOT NULL,
      PRIMARY KEY(kind,tier)
    );

CREATE TABLE IF NOT EXISTS arr_series_route_events (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL CHECK(action IN ('enabled','disabled')),
      target_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id),
      at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS arr_series_submissions (
      id TEXT PRIMARY KEY,
      title_id TEXT NOT NULL REFERENCES titles(id),
      tier TEXT NOT NULL CHECK(tier IN ('standard')),
      target_id TEXT NOT NULL,
      config_revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      translation_digest TEXT NOT NULL,
      translation TEXT NOT NULL,
      tvdb_id INTEGER NOT NULL,
      arr_series_id INTEGER,
      scope TEXT NOT NULL,
      intent TEXT NOT NULL,
      phase TEXT NOT NULL CHECK(phase IN ('add','monitor','search','none')),
      state TEXT NOT NULL CHECK(state IN ('planned','sending','unknown','failed','mapping','tracking','downloading','importing','mismatch','conflict','removed','nonconforming','available')),
      message TEXT NOT NULL DEFAULT '',
      progress REAL,
      pending_ids TEXT NOT NULL DEFAULT '[]',
      command_id INTEGER,
      snapshot TEXT NOT NULL DEFAULT '{}',
      fenced INTEGER NOT NULL DEFAULT 0 CHECK(fenced IN (0,1)),
      sent_at INTEGER,
      claim_owner TEXT,
      claim_until INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL REFERENCES profiles(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER,
      resolved_by TEXT REFERENCES profiles(id),
      resolution TEXT
    );

CREATE UNIQUE INDEX IF NOT EXISTS arr_series_submissions_open ON arr_series_submissions(title_id,tier) WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS arr_series_episodes (
      submission_id TEXT NOT NULL REFERENCES arr_series_submissions(id),
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      season INTEGER NOT NULL,
      number INTEGER NOT NULL,
      tvdb_episode_id INTEGER NOT NULL,
      arr_episode_id INTEGER,
      file_id TEXT,
      proof TEXT,
      proof_policy TEXT,
      PRIMARY KEY(submission_id,episode_id)
    );

CREATE TABLE IF NOT EXISTS arr_series_events (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL REFERENCES arr_series_submissions(id),
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '{}',
      at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS arr_setup_snapshots (
      id TEXT PRIMARY KEY,
      seerr_instance TEXT NOT NULL,
      sha TEXT NOT NULL,
      sanitized_json TEXT NOT NULL,
      read_by TEXT NOT NULL REFERENCES profiles(id),
      read_at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS arr_setup_snapshots_read ON arr_setup_snapshots(seerr_instance,read_at);

CREATE TABLE IF NOT EXISTS arr_setup_links (
      app TEXT NOT NULL CHECK(app IN ('radarr','sonarr')),
      seerr_instance TEXT NOT NULL,
      server_id INTEGER NOT NULL,
      target_id TEXT NOT NULL,
      snapshot_sha TEXT NOT NULL,
      alias_revision TEXT NOT NULL,
      target_revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      actor TEXT NOT NULL REFERENCES profiles(id),
      linked_at INTEGER NOT NULL,
      PRIMARY KEY(app,seerr_instance,server_id)
    );

CREATE TABLE IF NOT EXISTS arr_setup_reviews (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL CHECK(app IN ('radarr','sonarr')),
      seerr_instance TEXT NOT NULL,
      server_id INTEGER NOT NULL,
      target_id TEXT NOT NULL,
      digest TEXT,
      native_digest TEXT,
      snapshot_sha TEXT NOT NULL,
      source_revision TEXT NOT NULL,
      alias_revision TEXT NOT NULL,
      target_revision TEXT NOT NULL,
      translation TEXT NOT NULL,
      refusal TEXT,
      semantics TEXT NOT NULL,
      options TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','confirmed','stale','refused')),
      actor TEXT NOT NULL REFERENCES profiles(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS arr_setup_reviews_digest ON arr_setup_reviews(digest);

CREATE TABLE IF NOT EXISTS media_keep_current (
      scope TEXT NOT NULL CHECK(scope IN ('title','episode','file','recording')), scope_id TEXT NOT NULL,
      kept INTEGER NOT NULL CHECK(kept IN (0,1)), revision INTEGER NOT NULL CHECK(revision>0),
      change_id TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope,scope_id)
    );

CREATE INDEX IF NOT EXISTS media_keep_active ON media_keep_current(kept,scope,scope_id);

CREATE TABLE IF NOT EXISTS media_keep_changes (
      id TEXT PRIMARY KEY, request_id TEXT UNIQUE, request_digest TEXT,
      scope TEXT NOT NULL, scope_id TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('keep','release')),
      revision INTEGER NOT NULL, prior_revision INTEGER NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL,
      target TEXT NOT NULL, snapshot_digest TEXT NOT NULL, note TEXT NOT NULL,
      preview_id TEXT UNIQUE, at INTEGER NOT NULL,
      UNIQUE(scope,scope_id,revision)
    );

CREATE TRIGGER IF NOT EXISTS media_keep_changes_no_update BEFORE UPDATE ON media_keep_changes
      BEGIN SELECT RAISE(ABORT,'Media keep changes are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS media_keep_changes_no_delete BEFORE DELETE ON media_keep_changes
      BEGIN SELECT RAISE(ABORT,'Media keep changes are immutable.'); END;

CREATE TABLE IF NOT EXISTS media_keep_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL, age_limit INTEGER,
      scope TEXT NOT NULL, scope_id TEXT NOT NULL, base_revision INTEGER NOT NULL,
      snapshot_digest TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, change_id TEXT
    );

CREATE INDEX IF NOT EXISTS media_keep_previews_actor ON media_keep_previews(profile_id,created_at);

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

CREATE TABLE IF NOT EXISTS library_retention_policy (
      id TEXT PRIMARY KEY CHECK(id='library'),
      state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0),
      days INTEGER, libraries TEXT NOT NULL DEFAULT '[]', library_fingerprint TEXT,
      participants TEXT, participant_count INTEGER, household_count INTEGER,
      profile_id TEXT, account_id TEXT, lifecycle_revision INTEGER, reason TEXT, updated_at INTEGER
    );

CREATE TABLE IF NOT EXISTS library_retention_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL,
      profile_id TEXT, account_id TEXT, days INTEGER, libraries TEXT, participants TEXT,
      reason TEXT, at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS library_retention_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('configure','disable')), base_revision INTEGER NOT NULL,
      days INTEGER, libraries TEXT NOT NULL DEFAULT '[]', library_fingerprint TEXT,
      participants TEXT, participant_count INTEGER, household_count INTEGER, lifecycle_revision INTEGER,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, applied_revision INTEGER
    );

CREATE INDEX IF NOT EXISTS library_retention_policy_previews_actor
      ON library_retention_policy_previews(profile_id,confirmed_at,expires_at);

CREATE TABLE IF NOT EXISTS library_retention_worker (
      id TEXT PRIMARY KEY CHECK(id='library'),
      lease_owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
      policy_revision INTEGER, cursor_library INTEGER NOT NULL DEFAULT 0,
      cursor_after TEXT NOT NULL DEFAULT '', next_pass_at INTEGER NOT NULL DEFAULT 0,
      last_pass_at INTEGER, last_outcome TEXT, last_examined INTEGER NOT NULL DEFAULT 0,
      last_proposed INTEGER NOT NULL DEFAULT 0, last_refused INTEGER NOT NULL DEFAULT 0
    );

CREATE TABLE IF NOT EXISTS library_retention_proposals (
      id TEXT PRIMARY KEY, policy_revision INTEGER NOT NULL, library_id TEXT NOT NULL,
      pass_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','closed','dismissed','restored')),
      items INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS library_retention_proposals_order
      ON library_retention_proposals(created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS library_retention_proposal_items (
      proposal_id TEXT NOT NULL REFERENCES library_retention_proposals(id),
      ordinal INTEGER NOT NULL, group_id TEXT NOT NULL, file_ids TEXT NOT NULL,
      evidence TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','dismissed','quarantined','restored')),
      review_id TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(proposal_id,group_id), UNIQUE(proposal_id,ordinal)
    );

CREATE INDEX IF NOT EXISTS library_retention_items_state
      ON library_retention_proposal_items(state,proposal_id);

CREATE TABLE IF NOT EXISTS library_retention_decisions (
      policy_revision INTEGER NOT NULL, file_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('proposed','attempted','quarantined','dismissed')),
      ref TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(policy_revision,file_id)
    );

CREATE TABLE IF NOT EXISTS library_retention_reviews (
      id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL, policy_revision INTEGER NOT NULL,
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, library_id TEXT NOT NULL,
      snapshot TEXT NOT NULL, quarantine_preview_id TEXT NOT NULL UNIQUE,
      quarantine_digest TEXT NOT NULL, quarantine TEXT NOT NULL,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('ready','attempting','applied','refused','abandoned')),
      attempted_at INTEGER, confirmed_at INTEGER, operation_id TEXT, refusal TEXT
    );

CREATE INDEX IF NOT EXISTS library_retention_reviews_state ON library_retention_reviews(state);

CREATE INDEX IF NOT EXISTS library_retention_reviews_actor
      ON library_retention_reviews(profile_id,confirmed_at,expires_at);

CREATE TABLE IF NOT EXISTS library_retention_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, policy_revision INTEGER,
      review_id TEXT, proposal_id TEXT, group_id TEXT, operation_id TEXT, profile_id TEXT
    );

CREATE INDEX IF NOT EXISTS library_retention_scan ON files(library_id,id);

CREATE TRIGGER IF NOT EXISTS library_retention_items_evidence BEFORE UPDATE OF
      proposal_id,ordinal,group_id,file_ids,evidence ON library_retention_proposal_items
      BEGIN SELECT RAISE(ABORT,'Library retention proposals are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS library_retention_items_no_delete BEFORE DELETE ON library_retention_proposal_items
      BEGIN SELECT RAISE(ABORT,'Library retention proposals are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS library_retention_proposals_evidence BEFORE UPDATE OF
      id,policy_revision,library_id,pass_id,created_at ON library_retention_proposals
      BEGIN SELECT RAISE(ABORT,'Library retention proposals are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS library_retention_proposals_no_delete BEFORE DELETE ON library_retention_proposals
      BEGIN SELECT RAISE(ABORT,'Library retention proposals are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS library_retention_reviews_evidence BEFORE UPDATE OF
      id,proposal_id,policy_revision,profile_id,account_id,library_id,snapshot,quarantine_preview_id,
      quarantine_digest,quarantine,digest,created_at,expires_at ON library_retention_reviews
      BEGIN SELECT RAISE(ABORT,'Library retention reviews are immutable.'); END;

CREATE TRIGGER IF NOT EXISTS library_retention_policy_events_no_update BEFORE UPDATE ON library_retention_policy_events
        BEGIN SELECT RAISE(ABORT,'Library retention evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS library_retention_policy_events_no_delete BEFORE DELETE ON library_retention_policy_events
        BEGIN SELECT RAISE(ABORT,'Library retention evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS library_retention_audit_no_update BEFORE UPDATE ON library_retention_audit
        BEGIN SELECT RAISE(ABORT,'Library retention evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS library_retention_audit_no_delete BEFORE DELETE ON library_retention_audit
        BEGIN SELECT RAISE(ABORT,'Library retention evidence is immutable.'); END;

CREATE TABLE IF NOT EXISTS recording_lifecycle_policy (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      state TEXT NOT NULL CHECK(state IN ('off','draining','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0),
      profile_id TEXT, account_id TEXT, reason TEXT, updated_at INTEGER
    );

CREATE TABLE IF NOT EXISTS recording_lifecycle_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL,
      profile_id TEXT, account_id TEXT, state TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL
    );

CREATE TRIGGER IF NOT EXISTS recording_lifecycle_policy_events_no_update BEFORE UPDATE ON recording_lifecycle_policy_events
      BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_lifecycle_policy_events_no_delete BEFORE DELETE ON recording_lifecycle_policy_events
      BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;

CREATE TABLE IF NOT EXISTS recording_lifecycle_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')), revision INTEGER NOT NULL,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, applied_revision INTEGER
    );

CREATE TABLE IF NOT EXISTS recording_lifecycle_reviews (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('hide','recover')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, from_operation_id TEXT,
      snapshot TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, operation_id TEXT
    );

CREATE INDEX IF NOT EXISTS recording_lifecycle_reviews_actor ON recording_lifecycle_reviews(profile_id,confirmed_at);

CREATE TABLE IF NOT EXISTS recording_lifecycle_metadata_claims (
      claim_id TEXT PRIMARY KEY, owner TEXT NOT NULL, review_id TEXT NOT NULL,
      resources TEXT NOT NULL, at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_lifecycle_operations (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('hide','recover')),
      review_id TEXT NOT NULL UNIQUE, from_operation_id TEXT REFERENCES recording_lifecycle_operations(id),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, note TEXT NOT NULL, created_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_lifecycle_operation_items (
      operation_id TEXT NOT NULL REFERENCES recording_lifecycle_operations(id),
      ordinal INTEGER NOT NULL, recording_id TEXT NOT NULL REFERENCES dvr_recordings(id),
      prior_state TEXT NOT NULL, prior_operation_id TEXT, prior_revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('available','hidden')), revision INTEGER NOT NULL,
      PRIMARY KEY(operation_id,recording_id)
    );

CREATE TABLE IF NOT EXISTS recording_lifecycle_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, operation_id TEXT,
      recording_id TEXT, profile_id TEXT, account_id TEXT, state TEXT, revision INTEGER
    );

CREATE TABLE IF NOT EXISTS dvr_recording_media (
      recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id),
      state TEXT NOT NULL CHECK(state IN ('available','hidden','purged')),
      operation_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
      updated_at INTEGER NOT NULL
    );

CREATE TRIGGER IF NOT EXISTS recording_lifecycle_operations_no_update BEFORE UPDATE ON recording_lifecycle_operations
        BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_lifecycle_operations_no_delete BEFORE DELETE ON recording_lifecycle_operations
        BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_lifecycle_operation_items_no_update BEFORE UPDATE ON recording_lifecycle_operation_items
        BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_lifecycle_operation_items_no_delete BEFORE DELETE ON recording_lifecycle_operation_items
        BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_lifecycle_audit_no_update BEFORE UPDATE ON recording_lifecycle_audit
        BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_lifecycle_audit_no_delete BEFORE DELETE ON recording_lifecycle_audit
        BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_lifecycle_metadata_claims_no_update BEFORE UPDATE ON recording_lifecycle_metadata_claims
        BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_lifecycle_metadata_claims_no_delete BEFORE DELETE ON recording_lifecycle_metadata_claims
        BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;

CREATE TABLE IF NOT EXISTS recording_retention_policy (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0),
      basis TEXT CHECK(basis IN ('completion','age')), days INTEGER,
      mode TEXT CHECK(mode IN ('propose','hide')), owners TEXT NOT NULL DEFAULT '[]',
      owner_fingerprint TEXT, profile_id TEXT, account_id TEXT, storage TEXT,
      hide_revision INTEGER, reason TEXT, updated_at INTEGER
    );

CREATE TABLE IF NOT EXISTS recording_retention_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL,
      profile_id TEXT, account_id TEXT, basis TEXT, days INTEGER, mode TEXT, owners TEXT,
      reason TEXT, at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_retention_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('configure','disable')), base_revision INTEGER NOT NULL,
      basis TEXT, days INTEGER, mode TEXT, owners TEXT NOT NULL DEFAULT '[]',
      owner_fingerprint TEXT, storage TEXT, hide_revision INTEGER,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, applied_revision INTEGER
    );

CREATE INDEX IF NOT EXISTS recording_retention_policy_previews_actor
      ON recording_retention_policy_previews(profile_id,confirmed_at,expires_at);

CREATE TABLE IF NOT EXISTS recording_retention_worker (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      lease_owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
      policy_revision INTEGER, cursor_owner INTEGER NOT NULL DEFAULT 0,
      cursor_after TEXT NOT NULL DEFAULT '', next_pass_at INTEGER NOT NULL DEFAULT 0,
      last_pass_at INTEGER, last_outcome TEXT, last_examined INTEGER NOT NULL DEFAULT 0,
      last_proposed INTEGER NOT NULL DEFAULT 0, last_hidden INTEGER NOT NULL DEFAULT 0,
      last_refused INTEGER NOT NULL DEFAULT 0
    );

CREATE TABLE IF NOT EXISTS recording_retention_proposals (
      id TEXT PRIMARY KEY, policy_revision INTEGER NOT NULL, basis TEXT NOT NULL,
      pass_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','closed','dismissed','restored')),
      items INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS recording_retention_proposals_order
      ON recording_retention_proposals(created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS recording_retention_proposal_items (
      proposal_id TEXT NOT NULL REFERENCES recording_retention_proposals(id),
      ordinal INTEGER NOT NULL, recording_id TEXT NOT NULL, owner_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','dismissed','hidden','restored')),
      review_id TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(proposal_id,recording_id), UNIQUE(proposal_id,ordinal)
    );

CREATE INDEX IF NOT EXISTS recording_retention_items_state
      ON recording_retention_proposal_items(state,proposal_id);

CREATE TABLE IF NOT EXISTS recording_retention_decisions (
      policy_revision INTEGER NOT NULL, recording_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('proposed','attempted','hidden','dismissed')),
      ref TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(policy_revision,recording_id)
    );

CREATE TABLE IF NOT EXISTS recording_retention_reviews (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('manual','automatic')),
      proposal_id TEXT, policy_revision INTEGER NOT NULL,
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      lifecycle_review_id TEXT, lifecycle_digest TEXT, snapshot TEXT NOT NULL,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('preparing','ready','applied','refused','abandoned')),
      attempted_at INTEGER, confirmed_at INTEGER, operation_id TEXT, refusal TEXT
    );

CREATE INDEX IF NOT EXISTS recording_retention_reviews_state
      ON recording_retention_reviews(kind,state);

CREATE INDEX IF NOT EXISTS recording_retention_reviews_actor
      ON recording_retention_reviews(profile_id,confirmed_at,expires_at);

CREATE TABLE IF NOT EXISTS recording_retention_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, policy_revision INTEGER,
      review_id TEXT, proposal_id TEXT, recording_id TEXT, operation_id TEXT, profile_id TEXT
    );

CREATE INDEX IF NOT EXISTS recording_retention_owner_scan ON dvr_recordings(profile_id,id);

CREATE TRIGGER IF NOT EXISTS recording_retention_policy_events_no_update BEFORE UPDATE ON recording_retention_policy_events
        BEGIN SELECT RAISE(ABORT,'Recording retention evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_retention_policy_events_no_delete BEFORE DELETE ON recording_retention_policy_events
        BEGIN SELECT RAISE(ABORT,'Recording retention evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_retention_audit_no_update BEFORE UPDATE ON recording_retention_audit
        BEGIN SELECT RAISE(ABORT,'Recording retention evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_retention_audit_no_delete BEFORE DELETE ON recording_retention_audit
        BEGIN SELECT RAISE(ABORT,'Recording retention evidence is immutable.'); END;

CREATE TABLE IF NOT EXISTS recording_purge_policy (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0), dwell_ms INTEGER NOT NULL,
      profile_id TEXT, account_id TEXT, reason TEXT, updated_at INTEGER
    );

CREATE TABLE IF NOT EXISTS recording_purge_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, profile_id TEXT,
      account_id TEXT, state TEXT NOT NULL, dwell_ms INTEGER NOT NULL, reason TEXT, at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_purge_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')), revision INTEGER NOT NULL,
      dwell_ms INTEGER NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, confirmed_at INTEGER, applied_revision INTEGER
    );

CREATE TABLE IF NOT EXISTS recording_purge_reviews (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('purge','continue','reconcile')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, from_operation_id TEXT,
      snapshot TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, operation_id TEXT
    );

CREATE TABLE IF NOT EXISTS recording_purge_operations (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('purge','continue','adopted')),
      review_id TEXT NOT NULL, from_operation_id TEXT, profile_id TEXT NOT NULL,
      account_id TEXT NOT NULL, note TEXT NOT NULL, created_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_purge_operation_items (
      operation_id TEXT NOT NULL REFERENCES recording_purge_operations(id), ordinal INTEGER NOT NULL,
      recording_id TEXT NOT NULL, prior_state TEXT NOT NULL, prior_operation_id TEXT,
      prior_revision INTEGER NOT NULL, revision INTEGER, PRIMARY KEY(operation_id,recording_id)
    );

CREATE TABLE IF NOT EXISTS recording_purge_progress (
      operation_id TEXT PRIMARY KEY REFERENCES recording_purge_operations(id),
      state TEXT NOT NULL CHECK(state IN ('running','purged','partial','not-moved','unknown','interrupted')),
      updated_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_purge_assets (
      operation_id TEXT NOT NULL REFERENCES recording_purge_operations(id), ordinal INTEGER NOT NULL,
      hash TEXT NOT NULL, owner TEXT, item_id TEXT, identity TEXT, bytes INTEGER NOT NULL DEFAULT 0,
      outcome TEXT NOT NULL CHECK(outcome IN ('pending','removed','shared','in-use','retained','staged','unknown','missing')),
      updated_at INTEGER NOT NULL, PRIMARY KEY(operation_id,hash)
    );

CREATE TABLE IF NOT EXISTS recording_purge_claims (
      claim_id TEXT PRIMARY KEY, owner TEXT NOT NULL, operation_id TEXT NOT NULL,
      resources TEXT NOT NULL, at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_purge_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, operation_id TEXT,
      recording_id TEXT, profile_id TEXT, account_id TEXT, detail TEXT
    );

CREATE TRIGGER IF NOT EXISTS recording_purge_policy_events_no_update BEFORE UPDATE ON recording_purge_policy_events
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_policy_events_no_delete BEFORE DELETE ON recording_purge_policy_events
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_operations_no_update BEFORE UPDATE ON recording_purge_operations
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_operations_no_delete BEFORE DELETE ON recording_purge_operations
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_operation_items_no_update BEFORE UPDATE ON recording_purge_operation_items
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_operation_items_no_delete BEFORE DELETE ON recording_purge_operation_items
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_claims_no_update BEFORE UPDATE ON recording_purge_claims
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_claims_no_delete BEFORE DELETE ON recording_purge_claims
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_audit_no_update BEFORE UPDATE ON recording_purge_audit
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_audit_no_delete BEFORE DELETE ON recording_purge_audit
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;

CREATE TABLE IF NOT EXISTS recording_purge_return_reviews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      operation_id TEXT NOT NULL, snapshot TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, return_id TEXT
    );

CREATE TABLE IF NOT EXISTS recording_purge_returns (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('return','adopted')),
      review_id TEXT NOT NULL, operation_id TEXT NOT NULL, chain TEXT NOT NULL,
      profile_id TEXT, account_id TEXT, note TEXT NOT NULL, created_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_purge_return_recordings (
      return_id TEXT NOT NULL REFERENCES recording_purge_returns(id), ordinal INTEGER NOT NULL,
      recording_id TEXT NOT NULL, purged_revision INTEGER, prior_state TEXT, prior_operation_id TEXT,
      PRIMARY KEY(return_id,recording_id)
    );

CREATE TABLE IF NOT EXISTS recording_purge_return_items (
      return_id TEXT NOT NULL REFERENCES recording_purge_returns(id), ordinal INTEGER NOT NULL,
      hash TEXT NOT NULL, owner TEXT NOT NULL, item_id TEXT NOT NULL, identity TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('move','matching','in-place')), bytes INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('pending','returned','matching','in-place','staged','in-use','conflict','unknown')),
      updated_at INTEGER NOT NULL, PRIMARY KEY(return_id,owner,item_id)
    );

CREATE TABLE IF NOT EXISTS recording_purge_return_progress (
      return_id TEXT PRIMARY KEY REFERENCES recording_purge_returns(id),
      state TEXT NOT NULL CHECK(state IN ('running','returned','not-returned','unknown','interrupted')),
      updated_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_purge_return_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, return_id TEXT,
      recording_id TEXT, profile_id TEXT, account_id TEXT, detail TEXT
    );

CREATE TRIGGER IF NOT EXISTS recording_purge_returns_no_update BEFORE UPDATE ON recording_purge_returns
        BEGIN SELECT RAISE(ABORT,'Recording return evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_returns_no_delete BEFORE DELETE ON recording_purge_returns
        BEGIN SELECT RAISE(ABORT,'Recording return evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_return_recordings_no_update BEFORE UPDATE ON recording_purge_return_recordings
        BEGIN SELECT RAISE(ABORT,'Recording return evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_return_recordings_no_delete BEFORE DELETE ON recording_purge_return_recordings
        BEGIN SELECT RAISE(ABORT,'Recording return evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_return_audit_no_update BEFORE UPDATE ON recording_purge_return_audit
        BEGIN SELECT RAISE(ABORT,'Recording return evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_purge_return_audit_no_delete BEFORE DELETE ON recording_purge_return_audit
        BEGIN SELECT RAISE(ABORT,'Recording return evidence is immutable.'); END;

CREATE TABLE IF NOT EXISTS recording_orphan_claims (
      claim_id TEXT PRIMARY KEY, owner TEXT NOT NULL,
      archive TEXT NOT NULL, operation TEXT NOT NULL,
      binding TEXT NOT NULL, plan TEXT NOT NULL, resources TEXT NOT NULL,
      at INTEGER NOT NULL
    );

CREATE INDEX IF NOT EXISTS recording_orphan_claim_operation
      ON recording_orphan_claims(operation);

CREATE TRIGGER IF NOT EXISTS recording_orphan_claim_no_update
      BEFORE UPDATE ON recording_orphan_claims BEGIN SELECT RAISE(ABORT,'Immutable orphan owner evidence'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_claim_no_delete
      BEFORE DELETE ON recording_orphan_claims BEGIN SELECT RAISE(ABORT,'Immutable orphan owner evidence'); END;

CREATE TABLE IF NOT EXISTS recording_orphan_policy (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0),
      profile_id TEXT, account_id TEXT, storage TEXT, reason TEXT, updated_at INTEGER
    );

CREATE TABLE IF NOT EXISTS recording_orphan_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, profile_id TEXT,
      account_id TEXT, state TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_orphan_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')), revision INTEGER NOT NULL,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, applied_revision INTEGER
    );

CREATE TABLE IF NOT EXISTS recording_orphan_reviews (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('stage','recover','reconcile')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, from_operation_id TEXT,
      snapshot TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, operation_id TEXT
    );

CREATE TABLE IF NOT EXISTS recording_orphan_operations (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('stage','recover')),
      adopted INTEGER NOT NULL CHECK(adopted IN (0,1)), review_id TEXT NOT NULL,
      from_operation_id TEXT, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      note TEXT NOT NULL, created_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_orphan_operation_items (
      operation_id TEXT NOT NULL REFERENCES recording_orphan_operations(id), ordinal INTEGER NOT NULL,
      hash TEXT NOT NULL, owner TEXT NOT NULL, item TEXT NOT NULL, identity TEXT NOT NULL,
      bytes INTEGER NOT NULL, PRIMARY KEY(operation_id,hash)
    );

CREATE INDEX IF NOT EXISTS recording_orphan_items_hash ON recording_orphan_operation_items(hash);

CREATE TABLE IF NOT EXISTS recording_orphan_progress (
      operation_id TEXT PRIMARY KEY REFERENCES recording_orphan_operations(id),
      state TEXT NOT NULL CHECK(state IN ('running','complete','partial','not-moved','unknown','interrupted')),
      verified INTEGER NOT NULL CHECK(verified IN (0,1)), updated_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_orphan_outcomes (
      operation_id TEXT NOT NULL REFERENCES recording_orphan_operations(id), hash TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('pending','staged','returned','matching','not-moved','conflict','unknown','missing')),
      location TEXT NOT NULL CHECK(location IN ('published','private','both','missing','unknown')),
      updated_at INTEGER NOT NULL, PRIMARY KEY(operation_id,hash)
    );

CREATE TABLE IF NOT EXISTS recording_orphan_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, operation_id TEXT,
      profile_id TEXT, account_id TEXT, detail TEXT
    );

CREATE TRIGGER IF NOT EXISTS recording_orphan_policy_events_no_update BEFORE UPDATE ON recording_orphan_policy_events
        BEGIN SELECT RAISE(ABORT,'Orphan media evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_policy_events_no_delete BEFORE DELETE ON recording_orphan_policy_events
        BEGIN SELECT RAISE(ABORT,'Orphan media evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_operations_no_update BEFORE UPDATE ON recording_orphan_operations
        BEGIN SELECT RAISE(ABORT,'Orphan media evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_operations_no_delete BEFORE DELETE ON recording_orphan_operations
        BEGIN SELECT RAISE(ABORT,'Orphan media evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_operation_items_no_update BEFORE UPDATE ON recording_orphan_operation_items
        BEGIN SELECT RAISE(ABORT,'Orphan media evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_operation_items_no_delete BEFORE DELETE ON recording_orphan_operation_items
        BEGIN SELECT RAISE(ABORT,'Orphan media evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_audit_no_update BEFORE UPDATE ON recording_orphan_audit
        BEGIN SELECT RAISE(ABORT,'Orphan media evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_audit_no_delete BEFORE DELETE ON recording_orphan_audit
        BEGIN SELECT RAISE(ABORT,'Orphan media evidence is immutable.'); END;

CREATE TABLE IF NOT EXISTS recording_orphan_purge_policy (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0),
      window_days INTEGER NOT NULL CHECK(window_days BETWEEN 1 AND 365),
      profile_id TEXT, account_id TEXT, storage TEXT, staging_revision INTEGER,
      reason TEXT, updated_at INTEGER
    );

CREATE TABLE IF NOT EXISTS recording_orphan_purge_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, profile_id TEXT,
      account_id TEXT, state TEXT NOT NULL, window_days INTEGER NOT NULL, reason TEXT,
      at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_orphan_purge_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')), revision INTEGER NOT NULL,
      window_days INTEGER NOT NULL, staging_revision INTEGER, digest TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
      applied_revision INTEGER
    );

CREATE TABLE IF NOT EXISTS recording_orphan_purge_reviews (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('purge','reconcile')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, stage_operation_id TEXT,
      snapshot TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
      operation_id TEXT
    );

CREATE TABLE IF NOT EXISTS recording_orphan_purge_operations (
      id TEXT PRIMARY KEY, stage_operation_id TEXT NOT NULL,
      adopted INTEGER NOT NULL CHECK(adopted IN (0,1)), review_id TEXT NOT NULL,
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_orphan_purge_items (
      operation_id TEXT NOT NULL REFERENCES recording_orphan_purge_operations(id),
      ordinal INTEGER NOT NULL, hash TEXT NOT NULL, owner TEXT NOT NULL, item TEXT NOT NULL,
      identity TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(operation_id,hash)
    );

CREATE INDEX IF NOT EXISTS recording_orphan_purge_items_source
      ON recording_orphan_purge_items(owner,hash);

CREATE TABLE IF NOT EXISTS recording_orphan_purge_progress (
      operation_id TEXT PRIMARY KEY REFERENCES recording_orphan_purge_operations(id),
      state TEXT NOT NULL CHECK(state IN ('running','complete','partial','not-removed','unknown','interrupted')),
      verified INTEGER NOT NULL CHECK(verified IN (0,1)), updated_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS recording_orphan_purge_outcomes (
      operation_id TEXT NOT NULL REFERENCES recording_orphan_purge_operations(id), hash TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('pending','removed','retained','unknown')),
      updated_at INTEGER NOT NULL, PRIMARY KEY(operation_id,hash)
    );

CREATE TRIGGER IF NOT EXISTS recording_orphan_purge_outcomes_final
      BEFORE UPDATE OF outcome ON recording_orphan_purge_outcomes
      WHEN OLD.outcome<>'pending' AND NEW.outcome<>OLD.outcome
      BEGIN SELECT RAISE(ABORT,'An orphan media removal outcome is final.'); END;

CREATE TABLE IF NOT EXISTS recording_orphan_purge_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, operation_id TEXT,
      profile_id TEXT, account_id TEXT, detail TEXT
    );

CREATE TRIGGER IF NOT EXISTS recording_orphan_purge_policy_events_no_update BEFORE UPDATE ON recording_orphan_purge_policy_events
        BEGIN SELECT RAISE(ABORT,'Orphan media removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_purge_policy_events_no_delete BEFORE DELETE ON recording_orphan_purge_policy_events
        BEGIN SELECT RAISE(ABORT,'Orphan media removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_purge_operations_no_update BEFORE UPDATE ON recording_orphan_purge_operations
        BEGIN SELECT RAISE(ABORT,'Orphan media removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_purge_operations_no_delete BEFORE DELETE ON recording_orphan_purge_operations
        BEGIN SELECT RAISE(ABORT,'Orphan media removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_purge_items_no_update BEFORE UPDATE ON recording_orphan_purge_items
        BEGIN SELECT RAISE(ABORT,'Orphan media removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_purge_items_no_delete BEFORE DELETE ON recording_orphan_purge_items
        BEGIN SELECT RAISE(ABORT,'Orphan media removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_purge_audit_no_update BEFORE UPDATE ON recording_orphan_purge_audit
        BEGIN SELECT RAISE(ABORT,'Orphan media removal evidence is immutable.'); END;

CREATE TRIGGER IF NOT EXISTS recording_orphan_purge_audit_no_delete BEFORE DELETE ON recording_orphan_purge_audit
        BEGIN SELECT RAISE(ABORT,'Orphan media removal evidence is immutable.'); END;

CREATE INDEX IF NOT EXISTS native_library_scan_file_path ON files(path);

CREATE TABLE IF NOT EXISTS taste_choice_events (
        profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL,
        first_at INTEGER NOT NULL, PRIMARY KEY(profile_id,title_id)
      );

CREATE INDEX IF NOT EXISTS recording_orphan_purge_asset_hash ON recording_purge_assets(hash,operation_id);

INSERT OR IGNORE INTO media_lifecycle_policy(id,state,revision) VALUES ('library','off',0);

INSERT OR IGNORE INTO media_purge_policy(id,state,revision,dwell_ms) VALUES ('library','off',0,604800000);

INSERT OR IGNORE INTO library_retention_policy(id,state,revision,libraries) VALUES ('library','off',0,'[]');

INSERT OR IGNORE INTO library_retention_worker(id,lease_until,cursor_library,cursor_after,next_pass_at,last_examined,last_proposed,last_refused) VALUES ('library',0,0,'',0,0,0,0);

INSERT OR IGNORE INTO recording_lifecycle_policy(id,state,revision) VALUES ('recordings','off',0);

INSERT OR IGNORE INTO recording_retention_policy(id,state,revision,owners) VALUES ('recordings','off',0,'[]');

INSERT OR IGNORE INTO recording_retention_worker(id,lease_until,cursor_owner,cursor_after,next_pass_at,last_examined,last_proposed,last_hidden,last_refused) VALUES ('recordings',0,0,'',0,0,0,0,0);

INSERT OR IGNORE INTO recording_purge_policy(id,state,revision,dwell_ms) VALUES ('recordings','off',0,604800000);

INSERT OR IGNORE INTO recording_orphan_policy(id,state,revision) VALUES ('recordings','off',0);

INSERT OR IGNORE INTO recording_orphan_purge_policy(id,state,revision,window_days) VALUES ('recordings','off',0,7);

INSERT OR IGNORE INTO settings(key,value) VALUES ('media_lifecycle_epoch','0');

INSERT OR IGNORE INTO settings(key,value) VALUES ('media_lifecycle_restored','0');

INSERT OR IGNORE INTO settings(key,value) VALUES ('recording_orphan_purge_schema','1');

INSERT OR IGNORE INTO settings(key,value) VALUES ('recording_orphan_schema','1');

INSERT OR IGNORE INTO settings(key,value) VALUES ('recording_purge_return_schema','1');

INSERT OR IGNORE INTO settings(key,value) VALUES ('recording_purge_schema','1');
