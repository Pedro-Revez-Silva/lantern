CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, password TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0, can_request INTEGER NOT NULL DEFAULT 1, disabled INTEGER NOT NULL DEFAULT 0,
        age_limit INTEGER, request_limit INTEGER NOT NULL DEFAULT 20, external_id TEXT UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), name TEXT NOT NULL, avatar TEXT NOT NULL,
        age_limit INTEGER, can_request INTEGER NOT NULL DEFAULT 1, pin TEXT, is_manager INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0,
        preferences TEXT NOT NULL DEFAULT '{"subtitleLanguage":"en","audioLanguage":"original"}'
      );
      CREATE TABLE IF NOT EXISTS devices (
        token TEXT PRIMARY KEY, active_profile_id TEXT REFERENCES profiles(id), expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_accounts (
        device_token TEXT NOT NULL REFERENCES devices(token) ON DELETE CASCADE,
        account_id TEXT NOT NULL REFERENCES accounts(id), PRIMARY KEY(device_token, account_id)
      );
      CREATE TABLE IF NOT EXISTS native_devices (
        device_token TEXT PRIMARY KEY REFERENCES devices(token) ON DELETE CASCADE ON UPDATE CASCADE,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tv_pairing (
        token_hash TEXT PRIMARY KEY,code TEXT UNIQUE NOT NULL,label TEXT NOT NULL,expires_at INTEGER NOT NULL,
        approved_account_id TEXT REFERENCES accounts(id)
      );
      CREATE TABLE IF NOT EXISTS account_sessions (
        id TEXT PRIMARY KEY,device_token TEXT NOT NULL,account_id TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT 'Unnamed device',created_at INTEGER,last_seen_at INTEGER,expires_at INTEGER NOT NULL,
        UNIQUE(device_token,account_id),FOREIGN KEY(device_token,account_id) REFERENCES device_accounts(device_token,account_id) ON DELETE CASCADE ON UPDATE CASCADE
      );
      CREATE INDEX IF NOT EXISTS account_sessions_account ON account_sessions(account_id,expires_at);
      CREATE TABLE IF NOT EXISTS identity_events (
        id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id),actor_id TEXT REFERENCES profiles(id),
        kind TEXT NOT NULL,subject_id TEXT,detail TEXT NOT NULL DEFAULT '{}',at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS identity_events_account ON identity_events(account_id,at);
      CREATE TABLE IF NOT EXISTS titles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'movie' CHECK(kind IN ('movie','series')),
        year INTEGER NOT NULL DEFAULT 0, overview TEXT NOT NULL DEFAULT '', genres TEXT NOT NULL DEFAULT '[]',
        age_rating INTEGER, duration REAL NOT NULL DEFAULT 0, poster TEXT NOT NULL DEFAULT '', backdrop TEXT NOT NULL DEFAULT '',
        sample INTEGER NOT NULL DEFAULT 0, external_ids TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS title_metadata (
        title_id TEXT PRIMARY KEY REFERENCES titles(id), provider_id INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('movie','series')), details TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(kind,provider_id)
      );
      CREATE TABLE IF NOT EXISTS title_seasons (
        title_id TEXT NOT NULL REFERENCES titles(id), number INTEGER NOT NULL, name TEXT NOT NULL,
        episode_count INTEGER NOT NULL, loaded INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(title_id,number)
      );
      CREATE TABLE IF NOT EXISTS title_overrides (
        title_id TEXT PRIMARY KEY REFERENCES titles(id), age_locked INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS episodes (
        id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id), season INTEGER NOT NULL, number INTEGER NOT NULL,
        name TEXT NOT NULL, UNIQUE(title_id,season,number)
      );
      CREATE TABLE IF NOT EXISTS series_sources (
        id TEXT PRIMARY KEY,title_id TEXT NOT NULL REFERENCES titles(id),kind TEXT NOT NULL,indexer_id INTEGER NOT NULL DEFAULT 0,
        release_group TEXT NOT NULL DEFAULT '',name TEXT NOT NULL,mode TEXT NOT NULL,evidence TEXT NOT NULL,
        revision TEXT NOT NULL,actor_id TEXT NOT NULL REFERENCES profiles(id),updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(title_id,kind,indexer_id,release_group)
      );
      CREATE TABLE IF NOT EXISTS episode_aliases (
        source_id TEXT NOT NULL REFERENCES series_sources(id),season INTEGER NOT NULL,number INTEGER NOT NULL,
        episode_id TEXT REFERENCES episodes(id),evidence TEXT NOT NULL,PRIMARY KEY(source_id,season,number)
      );
      CREATE TABLE IF NOT EXISTS series_source_seasons (
        source_id TEXT NOT NULL REFERENCES series_sources(id),season INTEGER NOT NULL,episode_count INTEGER NOT NULL,
        evidence TEXT NOT NULL,PRIMARY KEY(source_id,season)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS episode_aliases_target ON episode_aliases(source_id,episode_id) WHERE episode_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS series_matching_audit (
        id TEXT PRIMARY KEY,title_id TEXT NOT NULL REFERENCES titles(id),source_id TEXT NOT NULL REFERENCES series_sources(id),
        actor_id TEXT NOT NULL REFERENCES profiles(id),action TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id), episode_id TEXT REFERENCES episodes(id),
        path TEXT NOT NULL, mime TEXT NOT NULL, duration REAL NOT NULL DEFAULT 0, resolution TEXT,
        present INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'library',
        UNIQUE(title_id,path)
      );
      CREATE TABLE IF NOT EXISTS collections (
        id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',archived_at INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS collection_names ON collections(profile_id,name COLLATE NOCASE) WHERE archived_at IS NULL;
      CREATE TABLE IF NOT EXISTS collection_titles (
        collection_id TEXT NOT NULL REFERENCES collections(id),title_id TEXT NOT NULL REFERENCES titles(id),
        position INTEGER NOT NULL,PRIMARY KEY(collection_id,title_id)
      );
      CREATE TABLE IF NOT EXISTS recommendation_feedback (
        profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        signal TEXT NOT NULL CHECK(signal IN ('like','dislike','hide')),updated_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id,title_id)
      );
      CREATE TABLE IF NOT EXISTS subtitles (
        id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES files(id), path TEXT NOT NULL, language TEXT NOT NULL,
        label TEXT NOT NULL, UNIQUE(file_id,path)
      );
      CREATE TABLE IF NOT EXISTS file_episode_sources (
        file_id TEXT PRIMARY KEY REFERENCES files(id),source_id TEXT REFERENCES series_sources(id),source_revision TEXT,
        source_season INTEGER,source_episode INTEGER,episode_id TEXT NOT NULL REFERENCES episodes(id),
        evidence TEXT NOT NULL,origin TEXT NOT NULL,actor_id TEXT REFERENCES profiles(id),created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS interests (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL REFERENCES titles(id),
        requested_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, withdrawn INTEGER NOT NULL DEFAULT 0,
        UNIQUE(profile_id,title_id)
      );
      CREATE TABLE IF NOT EXISTS acquisitions (
        id TEXT PRIMARY KEY, title_id TEXT UNIQUE NOT NULL REFERENCES titles(id), status TEXT NOT NULL DEFAULT 'requested',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS acquisition_policies (
        title_id TEXT PRIMARY KEY REFERENCES titles(id),audio_mode TEXT NOT NULL DEFAULT 'auto',
        original_language TEXT NOT NULL DEFAULT '',min_height INTEGER NOT NULL DEFAULT 0,
        max_height INTEGER,note TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS download_jobs (
        id TEXT PRIMARY KEY,title_id TEXT NOT NULL REFERENCES titles(id),info_hash TEXT NOT NULL,
        release_title TEXT NOT NULL,indexer_id INTEGER NOT NULL,indexer_name TEXT NOT NULL,
        policy TEXT NOT NULL,scope TEXT NOT NULL DEFAULT 'null',state TEXT NOT NULL,progress REAL NOT NULL DEFAULT 0,
        message TEXT NOT NULL DEFAULT '',selected_by TEXT NOT NULL REFERENCES profiles(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(title_id,info_hash)
      );
      CREATE TABLE IF NOT EXISTS acquisition_audit (
        id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES download_jobs(id),actor_id TEXT NOT NULL REFERENCES profiles(id),
        action TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS download_files (
        job_id TEXT NOT NULL REFERENCES download_jobs(id),file_index INTEGER NOT NULL,file_id TEXT NOT NULL REFERENCES files(id),
        evidence TEXT NOT NULL,verified_by TEXT NOT NULL REFERENCES profiles(id),PRIMARY KEY(job_id,file_index)
      );
      CREATE INDEX IF NOT EXISTS download_jobs_title ON download_jobs(title_id,updated_at);
      CREATE TABLE IF NOT EXISTS acquisition_previews (
        title_id TEXT PRIMARY KEY REFERENCES titles(id),
        status TEXT NOT NULL CHECK(status IN ('requested','searching','downloading','validating','failed')),
        progress INTEGER, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS request_policies (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id),requires_approval INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS request_decisions (
        interest_id TEXT PRIMARY KEY REFERENCES interests(id),state TEXT NOT NULL CHECK(state IN ('pending','approved','declined')),
        seasons TEXT NOT NULL DEFAULT 'null',note TEXT NOT NULL DEFAULT '',reviewed_by TEXT REFERENCES profiles(id),updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS request_events (
        id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id),
        profile_id TEXT REFERENCES profiles(id), kind TEXT NOT NULL,
        simulated INTEGER NOT NULL DEFAULT 0, occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS watchlist (
        profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL REFERENCES titles(id),
        PRIMARY KEY(profile_id,title_id)
      );
      CREATE TABLE IF NOT EXISTS favorites (
        profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        PRIMARY KEY(profile_id,title_id)
      );
      CREATE TABLE IF NOT EXISTS tv_channels (
        id TEXT PRIMARY KEY,guide_id TEXT NOT NULL,name TEXT NOT NULL,number INTEGER NOT NULL,
        channel_group TEXT NOT NULL DEFAULT '',age_rating INTEGER, sample INTEGER NOT NULL DEFAULT 0,
        present INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS tv_programmes (
        id TEXT PRIMARY KEY,channel_id TEXT NOT NULL REFERENCES tv_channels(id),title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',starts_at TEXT NOT NULL,ends_at TEXT,category TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS tv_programmes_start ON tv_programmes(channel_id,starts_at);
      CREATE INDEX IF NOT EXISTS tv_programmes_end ON tv_programmes(channel_id,ends_at);
      CREATE TABLE IF NOT EXISTS tv_guide_channels (id TEXT PRIMARY KEY,name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tv_guide_programmes (
        id TEXT PRIMARY KEY,guide_id TEXT NOT NULL REFERENCES tv_guide_channels(id),title TEXT NOT NULL,
        description TEXT NOT NULL,starts_at TEXT NOT NULL,ends_at TEXT,category TEXT NOT NULL,ratings TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tv_guide_programmes_channel ON tv_guide_programmes(guide_id,starts_at);
      -- An interpolated end is useful to live listings but cannot establish a
      -- past programme's permission boundary. Legacy rows stay unknown until
      -- a fresh guide actually declares their stop; no existing row is changed.
      CREATE TABLE IF NOT EXISTS tv_guide_declared_ends (
        programme_id TEXT PRIMARY KEY REFERENCES tv_guide_programmes(id) ON DELETE CASCADE,
        declared_end TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tv_programme_declared_ends (
        programme_id TEXT PRIMARY KEY REFERENCES tv_programmes(id) ON DELETE CASCADE,
        declared_end TEXT NOT NULL
      );
      -- Source-asserted episode/repeat evidence parsed from the current guide,
      -- replaced with every guide save (see src/lib/guide-evidence.ts).
      CREATE TABLE IF NOT EXISTS tv_guide_episode_evidence (
        programme_id TEXT PRIMARY KEY REFERENCES tv_guide_programmes(id) ON DELETE CASCADE,
        newness TEXT NOT NULL,evidence TEXT NOT NULL
      );
      -- Per-channel projection; namespace binds it to the guide source and guide channel.
      CREATE TABLE IF NOT EXISTS tv_programme_episode_evidence (
        programme_id TEXT PRIMARY KEY REFERENCES tv_programmes(id) ON DELETE CASCADE,
        namespace TEXT NOT NULL,newness TEXT NOT NULL,evidence TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tv_guide_ratings (
        system TEXT NOT NULL,value TEXT NOT NULL,programmes INTEGER NOT NULL,PRIMARY KEY(system,value)
      );
      CREATE TABLE IF NOT EXISTS tv_programme_ratings (
        programme_id TEXT PRIMARY KEY REFERENCES tv_programmes(id) ON DELETE CASCADE,ratings TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tv_channel_mapping (
        channel_id TEXT PRIMARY KEY REFERENCES tv_channels(id),source_key TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('auto','manual','none')),guide_id TEXT
      );
      CREATE TABLE IF NOT EXISTS tv_rating_rules (
        source_key TEXT NOT NULL,system TEXT NOT NULL,value TEXT NOT NULL,age INTEGER NOT NULL,
        PRIMARY KEY(source_key,system,value)
      );
      CREATE TABLE IF NOT EXISTS tv_guide_events (
        id TEXT PRIMARY KEY,actor_id TEXT NOT NULL REFERENCES profiles(id),channel_id TEXT REFERENCES tv_channels(id),
        kind TEXT NOT NULL,detail TEXT NOT NULL,at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tv_favorites (
        profile_id TEXT NOT NULL REFERENCES profiles(id),channel_id TEXT NOT NULL REFERENCES tv_channels(id),
        PRIMARY KEY(profile_id,channel_id)
      );
      CREATE TABLE IF NOT EXISTS progress (
        profile_id TEXT NOT NULL REFERENCES profiles(id), item_id TEXT NOT NULL, title_id TEXT NOT NULL REFERENCES titles(id),
        position REAL NOT NULL DEFAULT 0, duration REAL NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(profile_id,item_id)
      );
      CREATE TABLE IF NOT EXISTS dvr_recordings (
        id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),channel_id TEXT NOT NULL REFERENCES tv_channels(id),
        programme_id TEXT,title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',starts_at INTEGER NOT NULL,ends_at INTEGER NOT NULL,
        age_rating INTEGER,source_key TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'scheduled',message TEXT NOT NULL DEFAULT '',
        master TEXT,lease_owner TEXT,lease_until INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dvr_due ON dvr_recordings(state,retry_at,starts_at);
      -- Airing-policy snapshot of a rule schedule, rechecked at every capture start.
      CREATE TABLE IF NOT EXISTS dvr_recording_guide_policy (
        recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id) ON DELETE CASCADE,
        rule_id TEXT,policy TEXT NOT NULL,programme_id TEXT NOT NULL,namespace TEXT NOT NULL,
        created_at INTEGER NOT NULL,refused_at INTEGER,refused_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS dvr_tracks (
        id TEXT PRIMARY KEY,recording_id TEXT NOT NULL REFERENCES dvr_recordings(id),track_index INTEGER NOT NULL,
        kind TEXT NOT NULL,attributes TEXT NOT NULL,UNIQUE(recording_id,track_index)
      );
      CREATE TABLE IF NOT EXISTS dvr_fragments (
        id TEXT PRIMARY KEY,track_id TEXT NOT NULL REFERENCES dvr_tracks(id),run_id TEXT NOT NULL,source_key TEXT NOT NULL,
        asset TEXT NOT NULL,duration REAL NOT NULL,starts_at INTEGER,discontinuity INTEGER NOT NULL DEFAULT 0,
        init_asset TEXT,key_asset TEXT,iv TEXT,created_at INTEGER NOT NULL,UNIQUE(track_id,run_id,source_key)
      );
      CREATE INDEX IF NOT EXISTS dvr_fragment_track ON dvr_fragments(track_id,created_at);
      -- Built at Store startup, before serving requests or starting capture work.
      -- Purge looks up only candidate hashes and skips duplicate track references.
      CREATE INDEX IF NOT EXISTS dvr_fragment_asset ON dvr_fragments(asset,track_id);
      CREATE INDEX IF NOT EXISTS dvr_fragment_init ON dvr_fragments(init_asset,track_id) WHERE init_asset IS NOT NULL;
      CREATE INDEX IF NOT EXISTS dvr_fragment_key ON dvr_fragments(key_asset,track_id) WHERE key_asset IS NOT NULL;
      CREATE INDEX IF NOT EXISTS dvr_fragment_invalid_reference ON dvr_fragments(track_id) WHERE 
  typeof(asset)<>'text' OR length(asset)<>64 OR asset GLOB '*[^0-9a-f]*'
  OR (init_asset IS NOT NULL AND (typeof(init_asset)<>'text' OR length(init_asset)<>64 OR init_asset GLOB '*[^0-9a-f]*'))
  OR (key_asset IS NOT NULL AND (typeof(key_asset)<>'text' OR length(key_asset)<>64 OR key_asset GLOB '*[^0-9a-f]*'));
      CREATE TABLE IF NOT EXISTS dvr_progress (
        recording_id TEXT NOT NULL REFERENCES dvr_recordings(id),profile_id TEXT NOT NULL REFERENCES profiles(id),
        position REAL NOT NULL,duration REAL NOT NULL,completed INTEGER NOT NULL,updated_at INTEGER NOT NULL,
        PRIMARY KEY(recording_id,profile_id)
      );
      CREATE TABLE IF NOT EXISTS dvr_events (
        id TEXT PRIMARY KEY,recording_id TEXT NOT NULL REFERENCES dvr_recordings(id),kind TEXT NOT NULL,message TEXT NOT NULL,at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dvr_events_recording ON dvr_events(recording_id,at);
      CREATE TABLE IF NOT EXISTS issues (
        id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        episode_id TEXT REFERENCES episodes(id),category TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'open',
        description TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS playback_metrics (
        session_id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        file_id TEXT NOT NULL REFERENCES files(id),mode TEXT NOT NULL,first_frame_ms REAL,stalls INTEGER NOT NULL,
        bandwidth REAL NOT NULL,buffer_seconds REAL NOT NULL,quality INTEGER NOT NULL,dropped_frames INTEGER NOT NULL,
        position REAL NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS viewing_sessions (
        id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        item_id TEXT NOT NULL,session_key TEXT NOT NULL,source TEXT NOT NULL CHECK(source IN ('playback','manual')),
        position REAL NOT NULL,duration REAL NOT NULL,completed INTEGER NOT NULL,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(profile_id,session_key)
      );
      CREATE INDEX IF NOT EXISTS viewing_sessions_profile ON viewing_sessions(profile_id,updated_at);
      CREATE TABLE IF NOT EXISTS issue_comments (
        id TEXT PRIMARY KEY,issue_id TEXT NOT NULL REFERENCES issues(id),profile_id TEXT NOT NULL REFERENCES profiles(id),
        message TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        event_key TEXT NOT NULL,kind TEXT NOT NULL,message TEXT NOT NULL,issue_id TEXT REFERENCES issues(id),
        read_at TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(profile_id,event_key)
      );
      CREATE INDEX IF NOT EXISTS notifications_profile ON notifications(profile_id,created_at);
      CREATE INDEX IF NOT EXISTS issues_profile ON issues(profile_id,updated_at);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS background_jobs (
        id TEXT PRIMARY KEY,kind TEXT NOT NULL,target TEXT NOT NULL,title_id TEXT REFERENCES titles(id),
        state TEXT NOT NULL DEFAULT 'queued',signature TEXT NOT NULL DEFAULT '',data TEXT NOT NULL DEFAULT '{}',
        attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0,
        owner TEXT, message TEXT NOT NULL DEFAULT '',updated_at INTEGER NOT NULL DEFAULT 0,
        UNIQUE(kind,target)
      );
      CREATE INDEX IF NOT EXISTS background_jobs_due ON background_jobs(state,next_at,lease_until);
      CREATE TABLE IF NOT EXISTS background_events (
        id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES background_jobs(id),actor_id TEXT REFERENCES profiles(id),
        kind TEXT NOT NULL,message TEXT NOT NULL,at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS background_events_job ON background_events(job_id,at);
      CREATE INDEX IF NOT EXISTS interests_profile ON interests(profile_id,withdrawn);
      CREATE INDEX IF NOT EXISTS progress_profile ON progress(profile_id,updated_at);
      CREATE INDEX IF NOT EXISTS files_title ON files(title_id,present);
      CREATE INDEX IF NOT EXISTS request_events_title ON request_events(title_id,occurred_at);
      CREATE INDEX IF NOT EXISTS tv_programmes_channel ON tv_programmes(channel_id,starts_at,ends_at);

ALTER TABLE accounts ADD COLUMN can_record INTEGER NOT NULL DEFAULT 1;

ALTER TABLE profiles ADD COLUMN can_record INTEGER NOT NULL DEFAULT 1;

ALTER TABLE dvr_recordings ADD COLUMN padding_before INTEGER NOT NULL DEFAULT 0;

ALTER TABLE dvr_recordings ADD COLUMN padding_after INTEGER NOT NULL DEFAULT 0;

ALTER TABLE dvr_recordings ADD COLUMN priority INTEGER NOT NULL DEFAULT 50;

ALTER TABLE tv_channels ADD COLUMN source_key TEXT NOT NULL DEFAULT '';

ALTER TABLE progress ADD COLUMN activity_order INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS progress_activity ON progress(activity_order);

CREATE TABLE IF NOT EXISTS library_sources (
      id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,message TEXT NOT NULL DEFAULT '',
      scanned_at TEXT,succeeded_at TEXT,discovered INTEGER NOT NULL DEFAULT 0,probed INTEGER NOT NULL DEFAULT 0,
      reused INTEGER NOT NULL DEFAULT 0,skipped INTEGER NOT NULL DEFAULT 0,missing INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS library_probes (
      path TEXT PRIMARY KEY,library_id TEXT NOT NULL,device TEXT NOT NULL,inode TEXT NOT NULL,size TEXT NOT NULL,
      mtime TEXT NOT NULL,ok INTEGER NOT NULL,duration REAL NOT NULL DEFAULT 0,resolution TEXT,probed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS library_probes_identity ON library_probes(device,inode,size,mtime);

ALTER TABLE files ADD COLUMN library_id TEXT;

CREATE INDEX IF NOT EXISTS files_library ON files(library_id,present);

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

CREATE TABLE IF NOT EXISTS combined_episode_sets (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL UNIQUE REFERENCES files(id),
      title_id TEXT NOT NULL REFERENCES titles(id),
      library_id TEXT NOT NULL, library_digest TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      timeline TEXT NOT NULL, timeline_digest TEXT NOT NULL,
      contract INTEGER NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id), actor_account_id TEXT NOT NULL,
      preview_id TEXT NOT NULL UNIQUE,
      evidence TEXT, eligibility TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS combined_episode_sets_identity ON combined_episode_sets(device,inode);
    CREATE INDEX IF NOT EXISTS combined_episode_sets_title ON combined_episode_sets(title_id);
    CREATE TABLE IF NOT EXISTS episode_file_segments (
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL REFERENCES combined_episode_sets(id),
      ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 8),
      title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      first_frame INTEGER NOT NULL CHECK(first_frame>=0),
      end_frame INTEGER NOT NULL CHECK(end_frame>first_frame),
      requested_start REAL NOT NULL, requested_end REAL NOT NULL,
      episode_snapshot TEXT NOT NULL,
      UNIQUE(set_id,ordinal), UNIQUE(set_id,episode_id)
    );
    
    CREATE INDEX IF NOT EXISTS episode_file_segments_episode ON episode_file_segments(episode_id);
    CREATE TRIGGER IF NOT EXISTS episode_file_segments_no_update BEFORE UPDATE ON episode_file_segments
      BEGIN SELECT RAISE(ABORT,'Reviewed episode ranges are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_file_segments_no_delete BEFORE DELETE ON episode_file_segments
      BEGIN SELECT RAISE(ABORT,'Reviewed episode ranges are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS combined_episode_sets_no_update BEFORE UPDATE ON combined_episode_sets
      BEGIN SELECT RAISE(ABORT,'Combined episode registrations are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS combined_episode_sets_no_delete BEFORE DELETE ON combined_episode_sets
      BEGIN SELECT RAISE(ABORT,'Combined episode registrations are immutable.'); END;
    CREATE TABLE IF NOT EXISTS episode_segment_progress (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      segment_id TEXT NOT NULL REFERENCES episode_file_segments(id),
      title_id TEXT NOT NULL REFERENCES titles(id), item_id TEXT NOT NULL,
      position REAL NOT NULL, duration REAL NOT NULL, completed INTEGER NOT NULL,
      progress_order INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,segment_id)
    );
    CREATE INDEX IF NOT EXISTS episode_segment_progress_item ON episode_segment_progress(profile_id,item_id,progress_order);
    CREATE TABLE IF NOT EXISTS episode_segment_viewings (
      profile_id TEXT NOT NULL REFERENCES profiles(id), session_key TEXT NOT NULL,
      segment_id TEXT NOT NULL REFERENCES episode_file_segments(id),
      title_id TEXT NOT NULL, item_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,session_key)
    );
    CREATE TRIGGER IF NOT EXISTS episode_segment_viewings_no_update BEFORE UPDATE ON episode_segment_viewings
      BEGIN SELECT RAISE(ABORT,'Segment viewing associations are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_segment_viewings_no_delete BEFORE DELETE ON episode_segment_viewings
      BEGIN SELECT RAISE(ABORT,'Segment viewing associations are immutable.'); END;
    CREATE TABLE IF NOT EXISTS episode_segment_grants (
      token_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL, device TEXT NOT NULL,
      segment_id TEXT NOT NULL, file_id TEXT NOT NULL, title_id TEXT NOT NULL, item_id TEXT NOT NULL,
      timeline_digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS episode_segment_grants_profile ON episode_segment_grants(profile_id,created_at);
    CREATE TABLE IF NOT EXISTS combined_episode_staging (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('directory','candidate','preview')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      library_id TEXT NOT NULL, library_digest TEXT NOT NULL,
      path TEXT NOT NULL, relative TEXT NOT NULL,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}', digest TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, set_id TEXT
    );
    CREATE INDEX IF NOT EXISTS combined_episode_staging_profile ON combined_episode_staging(profile_id,kind,created_at);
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

CREATE TABLE IF NOT EXISTS episode_part_sets (
      id TEXT PRIMARY KEY,
      title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      count INTEGER NOT NULL CHECK(count BETWEEN 2 AND 8),
      timeline TEXT NOT NULL, timeline_digest TEXT NOT NULL,
      mapping TEXT NOT NULL,
      episode_snapshot TEXT NOT NULL,
      contract INTEGER NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id), actor_account_id TEXT NOT NULL,
      review_id TEXT NOT NULL UNIQUE, review_digest TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS episode_part_sets_episode ON episode_part_sets(episode_id);
    CREATE INDEX IF NOT EXISTS episode_part_sets_title ON episode_part_sets(title_id);
    CREATE TABLE IF NOT EXISTS episode_part_members (
      set_id TEXT NOT NULL REFERENCES episode_part_sets(id),
      ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 8),
      file_id TEXT NOT NULL UNIQUE REFERENCES files(id),
      file_rowid INTEGER NOT NULL,
      library_id TEXT NOT NULL, library_digest TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      provenance_digest TEXT NOT NULL,
      facts TEXT NOT NULL,
      PRIMARY KEY(set_id,ordinal)
    );
    CREATE INDEX IF NOT EXISTS episode_part_members_identity ON episode_part_members(device,inode);
    CREATE TRIGGER IF NOT EXISTS episode_part_sets_no_update BEFORE UPDATE ON episode_part_sets
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_part_sets_no_delete BEFORE DELETE ON episode_part_sets
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_part_members_no_update BEFORE UPDATE ON episode_part_members
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_part_members_no_delete BEFORE DELETE ON episode_part_members
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
    CREATE TABLE IF NOT EXISTS episode_part_progress (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      set_id TEXT NOT NULL REFERENCES episode_part_sets(id),
      title_id TEXT NOT NULL REFERENCES titles(id), item_id TEXT NOT NULL,
      position REAL NOT NULL, duration REAL NOT NULL, completed INTEGER NOT NULL,
      progress_order INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,set_id)
    );
    CREATE INDEX IF NOT EXISTS episode_part_progress_item ON episode_part_progress(profile_id,item_id,progress_order);
    CREATE TABLE IF NOT EXISTS episode_part_viewings (
      profile_id TEXT NOT NULL REFERENCES profiles(id), session_key TEXT NOT NULL,
      set_id TEXT NOT NULL REFERENCES episode_part_sets(id),
      title_id TEXT NOT NULL, item_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,session_key)
    );
    CREATE TRIGGER IF NOT EXISTS episode_part_viewings_no_update BEFORE UPDATE ON episode_part_viewings
      BEGIN SELECT RAISE(ABORT,'Multipart viewing associations are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_part_viewings_no_delete BEFORE DELETE ON episode_part_viewings
      BEGIN SELECT RAISE(ABORT,'Multipart viewing associations are immutable.'); END;
    CREATE TABLE IF NOT EXISTS episode_part_grants (
      token_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL, device TEXT NOT NULL,
      set_id TEXT NOT NULL, title_id TEXT NOT NULL, item_id TEXT NOT NULL,
      timeline_digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS episode_part_grants_profile ON episode_part_grants(profile_id,created_at);
    CREATE TABLE IF NOT EXISTS episode_part_reviews (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, episode_id TEXT NOT NULL,
      data TEXT NOT NULL, digest TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      cancelled_at INTEGER, confirmed_at INTEGER, set_id TEXT
    );
    CREATE INDEX IF NOT EXISTS episode_part_reviews_profile ON episode_part_reviews(profile_id,created_at);

CREATE TABLE IF NOT EXISTS media_version_labels (
      file_id TEXT PRIMARY KEY REFERENCES files(id),label TEXT,edition TEXT,note TEXT,
      revision INTEGER NOT NULL,actor_id TEXT NOT NULL REFERENCES profiles(id),updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media_version_events (
      id TEXT PRIMARY KEY,file_id TEXT NOT NULL REFERENCES files(id),title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT,actor_id TEXT NOT NULL REFERENCES profiles(id),action TEXT NOT NULL CHECK(action IN ('label','clear')),
      before TEXT NOT NULL,after TEXT NOT NULL,at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS media_version_events_file ON media_version_events(file_id,at);
    CREATE TABLE IF NOT EXISTS media_version_progress (
      profile_id TEXT NOT NULL REFERENCES profiles(id),file_id TEXT NOT NULL REFERENCES files(id),
      title_id TEXT NOT NULL REFERENCES titles(id),item_id TEXT NOT NULL,position REAL NOT NULL,
      duration REAL NOT NULL,completed INTEGER NOT NULL,progress_order INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,file_id)
    );
    CREATE INDEX IF NOT EXISTS media_version_progress_item ON media_version_progress(profile_id,item_id,progress_order);

CREATE TABLE IF NOT EXISTS acquisition_torrent_identities (
    job_id TEXT PRIMARY KEY REFERENCES download_jobs(id),title_id TEXT NOT NULL REFERENCES titles(id),
    v1 TEXT,v2 TEXT,complete INTEGER NOT NULL DEFAULT 0,claims TEXT NOT NULL DEFAULT '{}',
    downloader_id TEXT,confirmed INTEGER NOT NULL DEFAULT 0,provenance TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (v1 IS NULL OR (length(v1)=40 AND v1 NOT GLOB '*[^0-9a-f]*')),
    CHECK (v2 IS NULL OR (length(v2)=64 AND v2 NOT GLOB '*[^0-9a-f]*')),
    CHECK (v1 IS NOT NULL OR v2 IS NOT NULL)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS acquisition_torrent_identities_v1 ON acquisition_torrent_identities(title_id,v1);
  CREATE UNIQUE INDEX IF NOT EXISTS acquisition_torrent_identities_v2 ON acquisition_torrent_identities(title_id,v2);

CREATE TABLE IF NOT EXISTS acquisition_downloader_bindings (
    job_id TEXT PRIMARY KEY REFERENCES download_jobs(id),
    backend TEXT NOT NULL CHECK (backend IN ('qbittorrent','transmission','deluge')),
    endpoint TEXT CHECK (endpoint IS NULL OR (length(endpoint)=32 AND endpoint NOT GLOB '*[^0-9a-f]*')),
    origin TEXT NOT NULL DEFAULT 'dispatch' CHECK (origin IN ('dispatch','legacy')),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

CREATE TABLE IF NOT EXISTS history_import_previews (
    id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),
    server_key TEXT NOT NULL,source_key TEXT NOT NULL,label TEXT NOT NULL,
    snapshot TEXT NOT NULL,decisions TEXT NOT NULL DEFAULT '{"mappings":{},"overrides":[]}',
    digest TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK(state IN ('pending','committed','expired','superseded')),
    import_id TEXT,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS history_import_previews_profile ON history_import_previews(profile_id,state,created_at);
  CREATE TABLE IF NOT EXISTS history_imports (
    id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),preview_id TEXT UNIQUE NOT NULL,
    server_key TEXT NOT NULL,source_key TEXT NOT NULL,label TEXT NOT NULL,digest TEXT NOT NULL,
    source_exported_at TEXT,imported_at INTEGER NOT NULL,progress INTEGER NOT NULL,favorites INTEGER NOT NULL,
    kept INTEGER NOT NULL,summary TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS history_imports_profile ON history_imports(profile_id,imported_at);
  CREATE TABLE IF NOT EXISTS history_import_entries (
    profile_id TEXT NOT NULL REFERENCES profiles(id),source_key TEXT NOT NULL,source_item TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('progress','favorite')),import_id TEXT NOT NULL REFERENCES history_imports(id),
    title_id TEXT NOT NULL REFERENCES titles(id),item_id TEXT NOT NULL,position REAL,duration REAL,completed INTEGER,
    play_count INTEGER,source_last_played_at TEXT,imported_at INTEGER NOT NULL,
    PRIMARY KEY(profile_id,source_key,source_item,kind)
  );
  CREATE INDEX IF NOT EXISTS history_import_entries_item ON history_import_entries(profile_id,kind,item_id);
  CREATE TABLE IF NOT EXISTS history_import_bindings (
    profile_id TEXT NOT NULL REFERENCES profiles(id),server_key TEXT NOT NULL,source_key TEXT NOT NULL,
    label TEXT NOT NULL,linked_at INTEGER NOT NULL,PRIMARY KEY(profile_id,server_key)
  );
  CREATE TABLE IF NOT EXISTS history_import_mappings (
    profile_id TEXT NOT NULL REFERENCES profiles(id),source_key TEXT NOT NULL,source_item TEXT NOT NULL,
    episode_id TEXT NOT NULL REFERENCES episodes(id),created_at INTEGER NOT NULL,
    PRIMARY KEY(profile_id,source_key,source_item)
  );

CREATE TABLE IF NOT EXISTS media_claims (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('scan','playback','cache','import','conversion','capture','trim','lifecycle')),
      lease_until INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media_claim_resources (
      claim_id TEXT NOT NULL REFERENCES media_claims(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('file','library','recording','asset')),
      target_id TEXT NOT NULL, library_id TEXT, device TEXT, inode TEXT,
      CHECK((device IS NULL)=(inode IS NULL)), PRIMARY KEY(claim_id,ordinal)
    );
    CREATE INDEX IF NOT EXISTS media_claim_resources_target ON media_claim_resources(scope,target_id);
    CREATE INDEX IF NOT EXISTS media_claim_resources_library ON media_claim_resources(library_id);
    CREATE INDEX IF NOT EXISTS media_claim_resources_physical ON media_claim_resources(device,inode);

CREATE TABLE IF NOT EXISTS acquisition_upgrade_reviews (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    title_id TEXT NOT NULL, episode_id TEXT, item_id TEXT NOT NULL, body TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
    policy_id TEXT, policy_revision INTEGER
  );
  CREATE INDEX IF NOT EXISTS acquisition_upgrade_reviews_profile ON acquisition_upgrade_reviews(profile_id,created_at);
  CREATE TABLE IF NOT EXISTS acquisition_upgrade_policies (
    id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id), episode_id TEXT, item_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('active','paused','disabled','satisfied')),
    reason TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL, review_id TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES profiles(id), actor_account_id TEXT NOT NULL,
    intent TEXT NOT NULL, binding TEXT NOT NULL, signature TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(title_id,item_id)
  );
  CREATE INDEX IF NOT EXISTS acquisition_upgrade_policies_state ON acquisition_upgrade_policies(state,id);
  CREATE TABLE IF NOT EXISTS acquisition_upgrade_events (
    id TEXT PRIMARY KEY, policy_id TEXT NOT NULL REFERENCES acquisition_upgrade_policies(id),
    revision INTEGER NOT NULL, action TEXT NOT NULL, actor_id TEXT, details TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS acquisition_upgrade_events_policy ON acquisition_upgrade_events(policy_id,at);
  CREATE TABLE IF NOT EXISTS acquisition_upgrade_attempts (
    id TEXT PRIMARY KEY, policy_id TEXT NOT NULL REFERENCES acquisition_upgrade_policies(id),
    policy_revision INTEGER NOT NULL, title_id TEXT NOT NULL, episode_id TEXT, item_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('searching','dispatching','tracking','promoted','refused','failed','superseded')),
    job_id TEXT REFERENCES download_jobs(id), release TEXT, candidate_height INTEGER, provider_edition TEXT,
    incoming TEXT, excluded TEXT NOT NULL DEFAULT '[]', message TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(policy_id,policy_revision)
  );
  CREATE INDEX IF NOT EXISTS acquisition_upgrade_attempts_job ON acquisition_upgrade_attempts(job_id);

CREATE TABLE IF NOT EXISTS acquisition_upgrade_destinations (
    job_id TEXT PRIMARY KEY REFERENCES download_jobs(id), attempt_id TEXT NOT NULL,
    relative TEXT NOT NULL UNIQUE, client_path TEXT NOT NULL, local_path TEXT NOT NULL,
    device TEXT NOT NULL, inode TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS acquisition_upgrade_destinations_no_update BEFORE UPDATE ON acquisition_upgrade_destinations
    BEGIN SELECT RAISE(ABORT,'Upgrade destinations are immutable.'); END;
  CREATE TRIGGER IF NOT EXISTS acquisition_upgrade_destinations_no_delete BEFORE DELETE ON acquisition_upgrade_destinations
    BEGIN SELECT RAISE(ABORT,'Upgrade destinations are immutable.'); END;

CREATE TABLE IF NOT EXISTS media_default_promotions (
    id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id), episode_id TEXT,
    item_id TEXT NOT NULL, from_version_key TEXT, from_file_id TEXT REFERENCES files(id),
    to_file_id TEXT NOT NULL REFERENCES files(id), attempt_id TEXT NOT NULL UNIQUE,
    policy_id TEXT NOT NULL, policy_revision INTEGER NOT NULL, boundary_order INTEGER NOT NULL,
    provider_edition TEXT, actor_id TEXT NOT NULL REFERENCES profiles(id), at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS media_default_promotions_item ON media_default_promotions(title_id,item_id,at);
  CREATE TABLE IF NOT EXISTS media_default_resume_associations (
    promotion_id TEXT NOT NULL REFERENCES media_default_promotions(id),
    profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL, item_id TEXT NOT NULL,
    file_id TEXT NOT NULL REFERENCES files(id), activity_order INTEGER NOT NULL,
    PRIMARY KEY(promotion_id,profile_id)
  );
  CREATE INDEX IF NOT EXISTS media_default_resume_associations_item
    ON media_default_resume_associations(profile_id,item_id,activity_order);
  CREATE TRIGGER IF NOT EXISTS media_default_promotions_no_update BEFORE UPDATE ON media_default_promotions
    BEGIN SELECT RAISE(ABORT,'Upgrade promotions are immutable.'); END;
  CREATE TRIGGER IF NOT EXISTS media_default_promotions_no_delete BEFORE DELETE ON media_default_promotions
    BEGIN SELECT RAISE(ABORT,'Upgrade promotions are immutable.'); END;
  CREATE TRIGGER IF NOT EXISTS media_default_resume_associations_no_update BEFORE UPDATE ON media_default_resume_associations
    BEGIN SELECT RAISE(ABORT,'Resume associations are immutable.'); END;
  CREATE TRIGGER IF NOT EXISTS media_default_resume_associations_no_delete BEFORE DELETE ON media_default_resume_associations
    BEGIN SELECT RAISE(ABORT,'Resume associations are immutable.'); END;

CREATE TABLE IF NOT EXISTS dvr_edit_jobs (
      id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES dvr_recordings(id),
      requester_id TEXT NOT NULL REFERENCES profiles(id),
      requested_start REAL NOT NULL,requested_end REAL NOT NULL,start_time REAL NOT NULL,end_time REAL NOT NULL,
      source_revision TEXT NOT NULL,confirmation TEXT NOT NULL,copy_title TEXT NOT NULL,
      state TEXT NOT NULL,phase TEXT NOT NULL DEFAULT 'waiting',progress REAL NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',attempts INTEGER NOT NULL DEFAULT 0,retryable INTEGER NOT NULL DEFAULT 1,
      frames INTEGER,lease_owner TEXT,lease_until INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,
      copy_id TEXT REFERENCES dvr_recordings(id),created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dvr_edit_jobs_due ON dvr_edit_jobs(state,next_at);
    CREATE INDEX IF NOT EXISTS dvr_edit_jobs_source ON dvr_edit_jobs(source_id,created_at);
    CREATE TABLE IF NOT EXISTS dvr_edit_links (
      recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id),
      source_id TEXT NOT NULL REFERENCES dvr_recordings(id),job_id TEXT NOT NULL REFERENCES dvr_edit_jobs(id),
      start_time REAL NOT NULL,end_time REAL NOT NULL,frames INTEGER NOT NULL,
      source_revision TEXT NOT NULL,range_key TEXT NOT NULL,provenance TEXT NOT NULL,created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dvr_edit_links_source ON dvr_edit_links(source_id,range_key);

CREATE TABLE IF NOT EXISTS dvr_rules (
      id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),channel_id TEXT NOT NULL REFERENCES tv_channels(id),
      title TEXT NOT NULL,title_key TEXT NOT NULL,source_key TEXT NOT NULL,
      padding_before INTEGER NOT NULL DEFAULT 0,padding_after INTEGER NOT NULL DEFAULT 0,
      priority INTEGER NOT NULL DEFAULT 50,
      airing_policy TEXT NOT NULL DEFAULT 'all-airings',
      enabled INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'active',message TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      evaluated_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE(profile_id,channel_id,title_key)
    );
    CREATE INDEX IF NOT EXISTS dvr_rules_due ON dvr_rules(enabled,evaluated_at);
    CREATE TABLE IF NOT EXISTS dvr_rule_matches (
      id TEXT PRIMARY KEY,rule_id TEXT NOT NULL REFERENCES dvr_rules(id) ON DELETE CASCADE,programme_id TEXT NOT NULL,
      title TEXT NOT NULL,starts_at INTEGER NOT NULL,ends_at INTEGER NOT NULL,age_rating INTEGER,
      state TEXT NOT NULL,message TEXT NOT NULL DEFAULT '',recording_id TEXT REFERENCES dvr_recordings(id),
      claim TEXT,revision INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      UNIQUE(rule_id,programme_id)
    );
    CREATE INDEX IF NOT EXISTS dvr_rule_matches_rule ON dvr_rule_matches(rule_id,starts_at);
    CREATE INDEX IF NOT EXISTS dvr_rule_matches_recording ON dvr_rule_matches(recording_id);
    CREATE TABLE IF NOT EXISTS dvr_rule_events (
      id TEXT PRIMARY KEY,rule_id TEXT NOT NULL REFERENCES dvr_rules(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,message TEXT NOT NULL,at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dvr_rule_events_rule ON dvr_rule_events(rule_id,at);

CREATE TABLE IF NOT EXISTS dvr_episode_links (
    id TEXT PRIMARY KEY, identity_key TEXT NOT NULL, namespace TEXT NOT NULL,
    system TEXT NOT NULL, value TEXT NOT NULL, identity_class TEXT NOT NULL, guard TEXT NOT NULL,
    title_id TEXT NOT NULL, episode_id TEXT NOT NULL, native_season INTEGER NOT NULL, native_number INTEGER NOT NULL,
    guide_title TEXT NOT NULL, guide_episode TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('current','superseded','retired')),
    change_id TEXT NOT NULL, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL, ended_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS dvr_episode_links_current ON dvr_episode_links(identity_key) WHERE state='current';
  CREATE INDEX IF NOT EXISTS dvr_episode_links_title ON dvr_episode_links(title_id,state);
  
  CREATE TRIGGER IF NOT EXISTS dvr_episode_links_immutable BEFORE UPDATE OF id,identity_key,namespace,system,value,identity_class,guard,title_id,episode_id,native_season,native_number,guide_title,guide_episode,change_id,actor_id,created_at ON dvr_episode_links
    BEGIN SELECT RAISE(ABORT,'Reviewed episode links are immutable. Review a correction instead.'); END;
  CREATE TRIGGER IF NOT EXISTS dvr_episode_links_no_delete BEFORE DELETE ON dvr_episode_links
    BEGIN SELECT RAISE(ABORT,'Reviewed episode links are immutable. Review a correction instead.'); END;
  CREATE TABLE IF NOT EXISTS dvr_episode_link_changes (
    id TEXT PRIMARY KEY, identity_key TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('linked','corrected','retired')),
    from_link_id TEXT, to_link_id TEXT, from_episode_id TEXT, to_episode_id TEXT, title_id TEXT NOT NULL,
    identity_class TEXT NOT NULL, guide_title TEXT NOT NULL,
    actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, preview_id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dvr_episode_link_changes_at ON dvr_episode_link_changes(at);
  CREATE TRIGGER IF NOT EXISTS dvr_episode_link_changes_no_update BEFORE UPDATE ON dvr_episode_link_changes
    BEGIN SELECT RAISE(ABORT,'Episode link changes are append-only.'); END;
  CREATE TRIGGER IF NOT EXISTS dvr_episode_link_changes_no_delete BEFORE DELETE ON dvr_episode_link_changes
    BEGIN SELECT RAISE(ABORT,'Episode link changes are append-only.'); END;
  CREATE TABLE IF NOT EXISTS dvr_episode_link_previews (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    programme_id TEXT NOT NULL, channel_id TEXT NOT NULL, identity_key TEXT NOT NULL, namespace TEXT NOT NULL,
    system TEXT NOT NULL, value TEXT NOT NULL, identity_class TEXT NOT NULL, guard TEXT NOT NULL,
    guide_title TEXT NOT NULL, guide_episode TEXT NOT NULL, facts TEXT NOT NULL,
    from_link_id TEXT, to_title_id TEXT, to_episode_id TEXT, to_season INTEGER, to_number INTEGER,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, change_id TEXT
  );
  CREATE INDEX IF NOT EXISTS dvr_episode_link_previews_profile ON dvr_episode_link_previews(profile_id,created_at);
  CREATE TABLE IF NOT EXISTS dvr_recording_episode_identity (
    recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id),
    profile_id TEXT NOT NULL, rule_id TEXT, programme_id TEXT NOT NULL, channel_id TEXT NOT NULL,
    link_id TEXT NOT NULL, identity_key TEXT NOT NULL, namespace TEXT NOT NULL, identity_class TEXT NOT NULL,
    guard TEXT NOT NULL, title_id TEXT NOT NULL, episode_id TEXT NOT NULL,
    native_season INTEGER NOT NULL, native_number INTEGER NOT NULL, series_name TEXT NOT NULL, episode_name TEXT NOT NULL,
    source_key TEXT NOT NULL, created_at INTEGER NOT NULL, refused_at INTEGER, refused_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS dvr_recording_episode_identity_claim ON dvr_recording_episode_identity(profile_id,episode_id);
  CREATE INDEX IF NOT EXISTS dvr_recording_episode_identity_rule ON dvr_recording_episode_identity(rule_id,programme_id);
  
  CREATE TRIGGER IF NOT EXISTS dvr_recording_episode_identity_immutable BEFORE UPDATE OF recording_id,profile_id,rule_id,programme_id,channel_id,link_id,identity_key,namespace,identity_class,guard,title_id,episode_id,native_season,native_number,series_name,episode_name,source_key,created_at ON dvr_recording_episode_identity
    BEGIN SELECT RAISE(ABORT,'Recording episode identity snapshots are immutable.'); END;
  CREATE TRIGGER IF NOT EXISTS dvr_recording_episode_identity_no_delete BEFORE DELETE ON dvr_recording_episode_identity
    BEGIN SELECT RAISE(ABORT,'Recording episode identity snapshots are immutable.'); END;
  CREATE TABLE IF NOT EXISTS dvr_episode_rules (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK(scope IN ('all','episodes')), airing_policy TEXT NOT NULL DEFAULT 'all-airings',
    padding_before INTEGER NOT NULL DEFAULT 0, padding_after INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 50,
    enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'active', message TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    evaluated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS dvr_episode_rules_owner ON dvr_episode_rules(profile_id,title_id);
  CREATE INDEX IF NOT EXISTS dvr_episode_rules_due ON dvr_episode_rules(enabled,evaluated_at);
  CREATE TABLE IF NOT EXISTS dvr_episode_rule_channels (
    rule_id TEXT NOT NULL REFERENCES dvr_episode_rules(id) ON DELETE CASCADE, channel_id TEXT NOT NULL,
    source_key TEXT NOT NULL, PRIMARY KEY(rule_id,channel_id)
  );
  CREATE TABLE IF NOT EXISTS dvr_episode_rule_episodes (
    rule_id TEXT NOT NULL REFERENCES dvr_episode_rules(id) ON DELETE CASCADE, episode_id TEXT NOT NULL,
    season INTEGER NOT NULL, number INTEGER NOT NULL, PRIMARY KEY(rule_id,episode_id)
  );
  CREATE TABLE IF NOT EXISTS dvr_episode_rule_matches (
    id TEXT PRIMARY KEY, rule_id TEXT NOT NULL REFERENCES dvr_episode_rules(id) ON DELETE CASCADE,
    programme_id TEXT NOT NULL, channel_id TEXT NOT NULL, title TEXT NOT NULL, starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL, age_rating INTEGER, episode_id TEXT, state TEXT NOT NULL, message TEXT NOT NULL DEFAULT '',
    recording_id TEXT, updated_at INTEGER NOT NULL, UNIQUE(rule_id,programme_id)
  );
  CREATE INDEX IF NOT EXISTS dvr_episode_rule_matches_rule ON dvr_episode_rule_matches(rule_id,starts_at);
  CREATE TABLE IF NOT EXISTS dvr_episode_rule_events (
    id TEXT PRIMARY KEY, rule_id TEXT NOT NULL REFERENCES dvr_episode_rules(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, message TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dvr_episode_rule_events_rule ON dvr_episode_rule_events(rule_id,at);
  CREATE TABLE IF NOT EXISTS dvr_episode_rule_previews (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    rule_id TEXT, base_revision INTEGER, draft TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    confirmed_at INTEGER, outcome TEXT, result_rule_id TEXT, result_revision INTEGER
  );
  CREATE INDEX IF NOT EXISTS dvr_episode_rule_previews_profile ON dvr_episode_rule_previews(profile_id,created_at);

CREATE TABLE IF NOT EXISTS notification_delivery_profiles (
      profile_id TEXT PRIMARY KEY REFERENCES profiles(id),
      enabled INTEGER NOT NULL DEFAULT 0,
      notification_cursor INTEGER NOT NULL DEFAULT 0,
      event_watermark INTEGER NOT NULL DEFAULT 0,
      opted_in_at INTEGER,
      scanned_at INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_deliveries (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      notification_id TEXT REFERENCES notifications(id),
      kind TEXT NOT NULL CHECK(kind IN ('notification','test')),
      source_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','sending','retry','delivered','dead','cancelled','held')),
      fingerprint TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT,
      lease_until INTEGER NOT NULL DEFAULT 0,
      occurred_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      outcome TEXT NOT NULL DEFAULT '',
      UNIQUE(profile_id,source_key)
    );
    CREATE INDEX IF NOT EXISTS notification_deliveries_due ON notification_deliveries(state,next_at,lease_until);
    CREATE INDEX IF NOT EXISTS notification_deliveries_profile ON notification_deliveries(profile_id,created_at);

CREATE TABLE IF NOT EXISTS job_event_retention (
    id INTEGER PRIMARY KEY CHECK (id=1),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
    state TEXT NOT NULL DEFAULT 'off' CHECK (state IN ('off','on','paused')),
    retention_days INTEGER NOT NULL DEFAULT 90,
    keep_per_job INTEGER NOT NULL DEFAULT 10,
    actor_id TEXT, actor_account_id TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    confirmed_at INTEGER, updated_at INTEGER NOT NULL DEFAULT 0,
    last_pass_at INTEGER, last_pass_deleted INTEGER NOT NULL DEFAULT 0,
    last_pass_outcome TEXT, last_pass_cutoff INTEGER,
    total_deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS job_event_retention_previews (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    retention_days INTEGER NOT NULL, keep_per_job INTEGER NOT NULL,
    base_revision INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    confirmed_at INTEGER, confirmed_revision INTEGER
  );
  CREATE INDEX IF NOT EXISTS job_event_retention_previews_profile ON job_event_retention_previews(profile_id,created_at);
  CREATE INDEX IF NOT EXISTS background_events_retention ON background_events(job_id,at,id);

INSERT INTO settings (key,value) VALUES ('notification_delivery_runtime','off');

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
