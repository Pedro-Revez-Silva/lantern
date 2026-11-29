CREATE TABLE metadata_attachments (
      title_id TEXT PRIMARY KEY REFERENCES titles(id),
      provider_id INTEGER NOT NULL UNIQUE,
      change_id TEXT NOT NULL UNIQUE,
      actor_id TEXT NOT NULL, at INTEGER NOT NULL
    );
CREATE TABLE metadata_attachment_episodes (
      title_id TEXT NOT NULL REFERENCES titles(id),
      provider_season INTEGER NOT NULL, provider_episode INTEGER NOT NULL,
      provider_name TEXT NOT NULL,
      episode_id TEXT REFERENCES episodes(id),
      native_season INTEGER, native_number INTEGER,
      name_before TEXT, name_after TEXT,
      change_id TEXT NOT NULL,
      PRIMARY KEY(title_id,provider_season,provider_episode)
    );
CREATE TABLE metadata_attachment_changes (
      id TEXT PRIMARY KEY, title_id TEXT NOT NULL, provider_id INTEGER NOT NULL,
      provider_name TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, preview_id TEXT NOT NULL UNIQUE,
      native_revision TEXT NOT NULL, provider_digest TEXT NOT NULL,
      before TEXT NOT NULL, after TEXT NOT NULL,
      linked INTEGER NOT NULL, unlinked INTEGER NOT NULL,
      evidence TEXT NOT NULL, at INTEGER NOT NULL
    );
CREATE TABLE metadata_attachment_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, provider_id INTEGER NOT NULL, provider_digest TEXT NOT NULL,
      native_revision TEXT NOT NULL, title_state TEXT NOT NULL, source_signature TEXT NOT NULL,
      configuration TEXT NOT NULL, payload TEXT NOT NULL, evidence TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, change_id TEXT
    );
CREATE TABLE metadata_attachment_episode_ids (
      title_id TEXT NOT NULL REFERENCES titles(id),
      provider_season INTEGER NOT NULL, provider_episode INTEGER NOT NULL,
      provider_episode_id INTEGER NOT NULL CHECK(provider_episode_id BETWEEN 1 AND 2147483647),
      change_id TEXT NOT NULL,
      PRIMARY KEY(title_id,provider_season,provider_episode),
      UNIQUE(title_id,provider_episode_id)
    );
CREATE TABLE metadata_attachment_generations (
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
CREATE TABLE metadata_attachment_extension_episodes (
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
CREATE TABLE metadata_attachment_baselines (
      title_id TEXT NOT NULL REFERENCES titles(id),
      provider_season INTEGER NOT NULL, provider_episode INTEGER NOT NULL,
      provider_episode_id INTEGER NOT NULL CHECK(provider_episode_id BETWEEN 1 AND 2147483647),
      current_name TEXT NOT NULL, air_date TEXT,
      generation INTEGER NOT NULL, change_id TEXT NOT NULL,
      PRIMARY KEY(title_id,provider_season,provider_episode),
      UNIQUE(title_id,provider_episode_id)
    );
CREATE TABLE metadata_attachment_extension_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, provider_id INTEGER NOT NULL, provider_digest TEXT NOT NULL,
      native_revision TEXT NOT NULL, revision TEXT NOT NULL, title_state TEXT NOT NULL,
      source_signature TEXT NOT NULL, configuration TEXT NOT NULL, payload TEXT NOT NULL,
      evidence TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, change_id TEXT
    );
CREATE TABLE artwork_blobs (
      sha256 TEXT PRIMARY KEY, mime TEXT NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')),
      width INTEGER NOT NULL, height INTEGER NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
CREATE TABLE title_artwork (
      title_id TEXT NOT NULL REFERENCES titles(id), slot TEXT NOT NULL CHECK(slot IN ('poster','backdrop')),
      sha256 TEXT NOT NULL REFERENCES artwork_blobs(sha256), source TEXT NOT NULL,
      source_server TEXT NOT NULL, source_item TEXT NOT NULL, change_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(title_id,slot)
    );
CREATE TABLE metadata_source_reviews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      config_revision TEXT NOT NULL, server_id TEXT NOT NULL, server_name TEXT NOT NULL, server_version TEXT NOT NULL,
      library_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      start INTEGER NOT NULL, total INTEGER NOT NULL, fields TEXT NOT NULL, payload TEXT NOT NULL,
      state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, receipt TEXT
    );
CREATE TABLE metadata_source_review_art (
      review_id TEXT NOT NULL REFERENCES metadata_source_reviews(id), ref TEXT NOT NULL,
      slot TEXT NOT NULL CHECK(slot IN ('poster','backdrop')), sha256 TEXT NOT NULL, mime TEXT NOT NULL,
      width INTEGER NOT NULL, height INTEGER NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(review_id,ref,slot)
    );
CREATE TABLE metadata_source_links (
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')), title_id TEXT NOT NULL REFERENCES titles(id),
      library_id TEXT NOT NULL, change_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(source,server_id,item_id)
    );
CREATE TABLE metadata_source_changes (
      id TEXT PRIMARY KEY, review_id TEXT NOT NULL, title_id TEXT NOT NULL REFERENCES titles(id),
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL,
      fields TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL, at INTEGER NOT NULL
    );
CREATE TABLE metadata_source_identities (
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')), provider TEXT NOT NULL CHECK(provider='tmdb'),
      provider_id INTEGER NOT NULL CHECK(provider_id>0), title_id TEXT NOT NULL REFERENCES titles(id),
      review_id TEXT NOT NULL, change_id TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(source,server_id,item_id,provider)
    );
CREATE UNIQUE INDEX metadata_attachment_episodes_target
      ON metadata_attachment_episodes(title_id,episode_id) WHERE episode_id IS NOT NULL;
CREATE INDEX metadata_attachment_changes_title ON metadata_attachment_changes(title_id,at);
CREATE INDEX metadata_attachment_previews_profile ON metadata_attachment_previews(profile_id,created_at);
CREATE TRIGGER metadata_attachments_no_update BEFORE UPDATE ON metadata_attachments
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachments_no_delete BEFORE DELETE ON metadata_attachments
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_episodes_no_update BEFORE UPDATE ON metadata_attachment_episodes
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_episodes_no_delete BEFORE DELETE ON metadata_attachment_episodes
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_changes_no_update BEFORE UPDATE ON metadata_attachment_changes
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_changes_no_delete BEFORE DELETE ON metadata_attachment_changes
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_episode_ids_original
      BEFORE INSERT ON metadata_attachment_episode_ids
      WHEN NOT EXISTS (SELECT 1 FROM metadata_attachment_episodes e WHERE e.title_id=NEW.title_id
        AND e.provider_season=NEW.provider_season AND e.provider_episode=NEW.provider_episode AND e.change_id=NEW.change_id)
      BEGIN SELECT RAISE(ABORT,'A provider episode id must belong to an original attachment decision.'); END;
CREATE TRIGGER metadata_attachment_episode_ids_no_update BEFORE UPDATE ON metadata_attachment_episode_ids
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_episode_ids_no_delete BEFORE DELETE ON metadata_attachment_episode_ids
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE UNIQUE INDEX metadata_attachment_extension_episodes_target
      ON metadata_attachment_extension_episodes(title_id,episode_id) WHERE episode_id IS NOT NULL;
CREATE INDEX metadata_attachment_extension_previews_profile
      ON metadata_attachment_extension_previews(profile_id,created_at);
CREATE TRIGGER metadata_attachment_generations_order
      BEFORE INSERT ON metadata_attachment_generations
      WHEN NOT EXISTS (SELECT 1 FROM metadata_attachments a WHERE a.title_id=NEW.title_id
          AND a.change_id=NEW.attachment_change_id AND a.provider_id=NEW.provider_id)
        OR NEW.generation <> 1 + COALESCE((SELECT MAX(generation) FROM metadata_attachment_generations
          WHERE title_id=NEW.title_id),0)
      BEGIN SELECT RAISE(ABORT,'An attachment extension must follow the latest reviewed generation.'); END;
CREATE TRIGGER metadata_attachment_extension_episodes_unique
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
CREATE TRIGGER metadata_attachment_baselines_original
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
CREATE TRIGGER metadata_attachment_generations_no_update BEFORE UPDATE ON metadata_attachment_generations
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_generations_no_delete BEFORE DELETE ON metadata_attachment_generations
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_extension_episodes_no_update BEFORE UPDATE ON metadata_attachment_extension_episodes
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_extension_episodes_no_delete BEFORE DELETE ON metadata_attachment_extension_episodes
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_baselines_no_update BEFORE UPDATE ON metadata_attachment_baselines
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE TRIGGER metadata_attachment_baselines_no_delete BEFORE DELETE ON metadata_attachment_baselines
      BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
CREATE INDEX title_artwork_blob ON title_artwork(sha256);
CREATE INDEX metadata_source_reviews_profile ON metadata_source_reviews(profile_id,state);
CREATE UNIQUE INDEX metadata_source_links_title ON metadata_source_links(source,server_id,title_id);
CREATE INDEX metadata_source_changes_at ON metadata_source_changes(at);
CREATE INDEX metadata_source_identities_provider ON metadata_source_identities(kind,provider,provider_id);
CREATE INDEX metadata_source_identities_title ON metadata_source_identities(title_id);
CREATE TRIGGER metadata_source_links_no_update BEFORE UPDATE ON metadata_source_links
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TRIGGER metadata_source_links_no_delete BEFORE DELETE ON metadata_source_links
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TRIGGER metadata_source_changes_no_update BEFORE UPDATE ON metadata_source_changes
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TRIGGER metadata_source_changes_no_delete BEFORE DELETE ON metadata_source_changes
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TRIGGER metadata_source_identities_no_update BEFORE UPDATE ON metadata_source_identities
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TRIGGER metadata_source_identities_no_delete BEFORE DELETE ON metadata_source_identities
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
