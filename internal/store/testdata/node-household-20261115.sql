CREATE TABLE accounts (
        id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, password TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0, can_request INTEGER NOT NULL DEFAULT 1, disabled INTEGER NOT NULL DEFAULT 0,
        age_limit INTEGER, request_limit INTEGER NOT NULL DEFAULT 20, external_id TEXT UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      , can_record INTEGER NOT NULL DEFAULT 1, can_watch_tv INTEGER NOT NULL DEFAULT 1);
CREATE TABLE profiles (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), name TEXT NOT NULL, avatar TEXT NOT NULL,
        age_limit INTEGER, can_request INTEGER NOT NULL DEFAULT 1, pin TEXT, is_manager INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0,
        preferences TEXT NOT NULL DEFAULT '{"subtitleLanguage":"en","audioLanguage":"original"}'
      , can_record INTEGER NOT NULL DEFAULT 1, can_watch_tv INTEGER NOT NULL DEFAULT 1);
CREATE TABLE devices (
        token TEXT PRIMARY KEY, active_profile_id TEXT REFERENCES profiles(id), expires_at INTEGER NOT NULL
      );
CREATE TABLE device_accounts (
        device_token TEXT NOT NULL REFERENCES devices(token) ON DELETE CASCADE,
        account_id TEXT NOT NULL REFERENCES accounts(id), PRIMARY KEY(device_token, account_id)
      );
CREATE TABLE native_devices (
        device_token TEXT PRIMARY KEY REFERENCES devices(token) ON DELETE CASCADE ON UPDATE CASCADE,
        created_at INTEGER NOT NULL
      );
CREATE TABLE tv_pairing (
        token_hash TEXT PRIMARY KEY,code TEXT UNIQUE NOT NULL,label TEXT NOT NULL,expires_at INTEGER NOT NULL,
        approved_account_id TEXT REFERENCES accounts(id)
      );
CREATE TABLE account_sessions (
        id TEXT PRIMARY KEY,device_token TEXT NOT NULL,account_id TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT 'Unnamed device',created_at INTEGER,last_seen_at INTEGER,expires_at INTEGER NOT NULL,
        UNIQUE(device_token,account_id),FOREIGN KEY(device_token,account_id) REFERENCES device_accounts(device_token,account_id) ON DELETE CASCADE ON UPDATE CASCADE
      );
CREATE INDEX account_sessions_account ON account_sessions(account_id,expires_at);
CREATE TABLE identity_events (
        id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id),actor_id TEXT REFERENCES profiles(id),
        kind TEXT NOT NULL,subject_id TEXT,detail TEXT NOT NULL DEFAULT '{}',at INTEGER NOT NULL
      );
CREATE INDEX identity_events_account ON identity_events(account_id,at);
CREATE TABLE titles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'movie' CHECK(kind IN ('movie','series')),
        year INTEGER NOT NULL DEFAULT 0, overview TEXT NOT NULL DEFAULT '', genres TEXT NOT NULL DEFAULT '[]',
        age_rating INTEGER, duration REAL NOT NULL DEFAULT 0, poster TEXT NOT NULL DEFAULT '', backdrop TEXT NOT NULL DEFAULT '',
        sample INTEGER NOT NULL DEFAULT 0, external_ids TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE title_metadata (
        title_id TEXT PRIMARY KEY REFERENCES titles(id), provider_id INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('movie','series')), details TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(kind,provider_id)
      );
CREATE TABLE title_seasons (
        title_id TEXT NOT NULL REFERENCES titles(id), number INTEGER NOT NULL, name TEXT NOT NULL,
        episode_count INTEGER NOT NULL, loaded INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(title_id,number)
      );
CREATE TABLE title_overrides (
        title_id TEXT PRIMARY KEY REFERENCES titles(id), age_locked INTEGER NOT NULL DEFAULT 1
      );
CREATE TABLE episodes (
        id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id), season INTEGER NOT NULL, number INTEGER NOT NULL,
        name TEXT NOT NULL, UNIQUE(title_id,season,number)
      );
CREATE TABLE series_sources (
        id TEXT PRIMARY KEY,title_id TEXT NOT NULL REFERENCES titles(id),kind TEXT NOT NULL,indexer_id INTEGER NOT NULL DEFAULT 0,
        release_group TEXT NOT NULL DEFAULT '',name TEXT NOT NULL,mode TEXT NOT NULL,evidence TEXT NOT NULL,
        revision TEXT NOT NULL,actor_id TEXT NOT NULL REFERENCES profiles(id),updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(title_id,kind,indexer_id,release_group)
      );
CREATE TABLE episode_aliases (
        source_id TEXT NOT NULL REFERENCES series_sources(id),season INTEGER NOT NULL,number INTEGER NOT NULL,
        episode_id TEXT REFERENCES episodes(id),evidence TEXT NOT NULL,PRIMARY KEY(source_id,season,number)
      );
CREATE TABLE series_source_seasons (
        source_id TEXT NOT NULL REFERENCES series_sources(id),season INTEGER NOT NULL,episode_count INTEGER NOT NULL,
        evidence TEXT NOT NULL,PRIMARY KEY(source_id,season)
      );
CREATE UNIQUE INDEX episode_aliases_target ON episode_aliases(source_id,episode_id) WHERE episode_id IS NOT NULL;
CREATE TABLE series_matching_audit (
        id TEXT PRIMARY KEY,title_id TEXT NOT NULL REFERENCES titles(id),source_id TEXT NOT NULL REFERENCES series_sources(id),
        actor_id TEXT NOT NULL REFERENCES profiles(id),action TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE files (
        id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id), episode_id TEXT REFERENCES episodes(id),
        path TEXT NOT NULL, mime TEXT NOT NULL, duration REAL NOT NULL DEFAULT 0, resolution TEXT,
        present INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'library', library_id TEXT,
        UNIQUE(title_id,path)
      );
CREATE TABLE collections (
        id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',archived_at INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
      );
CREATE UNIQUE INDEX collection_names ON collections(profile_id,name COLLATE NOCASE) WHERE archived_at IS NULL;
CREATE TABLE collection_titles (
        collection_id TEXT NOT NULL REFERENCES collections(id),title_id TEXT NOT NULL REFERENCES titles(id),
        position INTEGER NOT NULL,PRIMARY KEY(collection_id,title_id)
      );
CREATE TABLE recommendation_feedback (
        profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        signal TEXT NOT NULL CHECK(signal IN ('like','dislike','hide')),updated_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id,title_id)
      );
CREATE TABLE subtitles (
        id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES files(id), path TEXT NOT NULL, language TEXT NOT NULL,
        label TEXT NOT NULL, UNIQUE(file_id,path)
      );
CREATE TABLE file_episode_sources (
        file_id TEXT PRIMARY KEY REFERENCES files(id),source_id TEXT REFERENCES series_sources(id),source_revision TEXT,
        source_season INTEGER,source_episode INTEGER,episode_id TEXT NOT NULL REFERENCES episodes(id),
        evidence TEXT NOT NULL,origin TEXT NOT NULL,actor_id TEXT REFERENCES profiles(id),created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE interests (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL REFERENCES titles(id),
        requested_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, withdrawn INTEGER NOT NULL DEFAULT 0,
        UNIQUE(profile_id,title_id)
      );
CREATE TABLE acquisitions (
        id TEXT PRIMARY KEY, title_id TEXT UNIQUE NOT NULL REFERENCES titles(id), status TEXT NOT NULL DEFAULT 'requested',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE acquisition_policies (
        title_id TEXT PRIMARY KEY REFERENCES titles(id),audio_mode TEXT NOT NULL DEFAULT 'auto',
        original_language TEXT NOT NULL DEFAULT '',min_height INTEGER NOT NULL DEFAULT 0,
        max_height INTEGER,note TEXT NOT NULL DEFAULT ''
      );
CREATE TABLE download_jobs (
        id TEXT PRIMARY KEY,title_id TEXT NOT NULL REFERENCES titles(id),info_hash TEXT NOT NULL,
        release_title TEXT NOT NULL,indexer_id INTEGER NOT NULL,indexer_name TEXT NOT NULL,
        policy TEXT NOT NULL,scope TEXT NOT NULL DEFAULT 'null',state TEXT NOT NULL,progress REAL NOT NULL DEFAULT 0,
        message TEXT NOT NULL DEFAULT '',selected_by TEXT NOT NULL REFERENCES profiles(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(title_id,info_hash)
      );
CREATE TABLE acquisition_audit (
        id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES download_jobs(id),actor_id TEXT NOT NULL REFERENCES profiles(id),
        action TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE download_files (
        job_id TEXT NOT NULL REFERENCES download_jobs(id),file_index INTEGER NOT NULL,file_id TEXT NOT NULL REFERENCES files(id),
        evidence TEXT NOT NULL,verified_by TEXT NOT NULL REFERENCES profiles(id),PRIMARY KEY(job_id,file_index)
      );
CREATE INDEX download_jobs_title ON download_jobs(title_id,updated_at);
CREATE TABLE acquisition_previews (
        title_id TEXT PRIMARY KEY REFERENCES titles(id),
        status TEXT NOT NULL CHECK(status IN ('requested','searching','downloading','validating','failed')),
        progress INTEGER, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE request_policies (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id),requires_approval INTEGER NOT NULL DEFAULT 0
      );
CREATE TABLE request_decisions (
        interest_id TEXT PRIMARY KEY REFERENCES interests(id),state TEXT NOT NULL CHECK(state IN ('pending','approved','declined')),
        seasons TEXT NOT NULL DEFAULT 'null',note TEXT NOT NULL DEFAULT '',reviewed_by TEXT REFERENCES profiles(id),updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE request_events (
        id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id),
        profile_id TEXT REFERENCES profiles(id), kind TEXT NOT NULL,
        simulated INTEGER NOT NULL DEFAULT 0, occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE watchlist (
        profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL REFERENCES titles(id),
        PRIMARY KEY(profile_id,title_id)
      );
CREATE TABLE favorites (
        profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        PRIMARY KEY(profile_id,title_id)
      );
CREATE TABLE tv_channels (
        id TEXT PRIMARY KEY,guide_id TEXT NOT NULL,name TEXT NOT NULL,number INTEGER NOT NULL,
        channel_group TEXT NOT NULL DEFAULT '',age_rating INTEGER, sample INTEGER NOT NULL DEFAULT 0,
        present INTEGER NOT NULL DEFAULT 1
      , source_key TEXT NOT NULL DEFAULT '');
CREATE TABLE tv_programmes (
        id TEXT PRIMARY KEY,channel_id TEXT NOT NULL REFERENCES tv_channels(id),title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',starts_at TEXT NOT NULL,ends_at TEXT,category TEXT NOT NULL DEFAULT ''
      );
CREATE INDEX tv_programmes_start ON tv_programmes(channel_id,starts_at);
CREATE INDEX tv_programmes_end ON tv_programmes(channel_id,ends_at);
CREATE TABLE tv_guide_channels (id TEXT PRIMARY KEY,name TEXT NOT NULL);
CREATE TABLE tv_guide_programmes (
        id TEXT PRIMARY KEY,guide_id TEXT NOT NULL REFERENCES tv_guide_channels(id),title TEXT NOT NULL,
        description TEXT NOT NULL,starts_at TEXT NOT NULL,ends_at TEXT,category TEXT NOT NULL,ratings TEXT NOT NULL
      );
CREATE INDEX tv_guide_programmes_channel ON tv_guide_programmes(guide_id,starts_at);
CREATE TABLE tv_guide_declared_ends (
        programme_id TEXT PRIMARY KEY REFERENCES tv_guide_programmes(id) ON DELETE CASCADE,
        declared_end TEXT NOT NULL
      );
CREATE TABLE tv_programme_declared_ends (
        programme_id TEXT PRIMARY KEY REFERENCES tv_programmes(id) ON DELETE CASCADE,
        declared_end TEXT NOT NULL
      );
CREATE TABLE tv_guide_episode_evidence (
        programme_id TEXT PRIMARY KEY REFERENCES tv_guide_programmes(id) ON DELETE CASCADE,
        newness TEXT NOT NULL,evidence TEXT NOT NULL
      );
CREATE TABLE tv_programme_episode_evidence (
        programme_id TEXT PRIMARY KEY REFERENCES tv_programmes(id) ON DELETE CASCADE,
        namespace TEXT NOT NULL,newness TEXT NOT NULL,evidence TEXT NOT NULL
      );
CREATE TABLE tv_guide_ratings (
        system TEXT NOT NULL,value TEXT NOT NULL,programmes INTEGER NOT NULL,PRIMARY KEY(system,value)
      );
CREATE TABLE tv_programme_ratings (
        programme_id TEXT PRIMARY KEY REFERENCES tv_programmes(id) ON DELETE CASCADE,ratings TEXT NOT NULL
      );
CREATE TABLE tv_channel_mapping (
        channel_id TEXT PRIMARY KEY REFERENCES tv_channels(id),source_key TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('auto','manual','none')),guide_id TEXT
      );
CREATE TABLE tv_rating_rules (
        source_key TEXT NOT NULL,system TEXT NOT NULL,value TEXT NOT NULL,age INTEGER NOT NULL,
        PRIMARY KEY(source_key,system,value)
      );
CREATE TABLE tv_guide_events (
        id TEXT PRIMARY KEY,actor_id TEXT NOT NULL REFERENCES profiles(id),channel_id TEXT REFERENCES tv_channels(id),
        kind TEXT NOT NULL,detail TEXT NOT NULL,at INTEGER NOT NULL
      );
CREATE TABLE tv_favorites (
        profile_id TEXT NOT NULL REFERENCES profiles(id),channel_id TEXT NOT NULL REFERENCES tv_channels(id),
        PRIMARY KEY(profile_id,channel_id)
      );
CREATE TABLE progress (
        profile_id TEXT NOT NULL REFERENCES profiles(id), item_id TEXT NOT NULL, title_id TEXT NOT NULL REFERENCES titles(id),
        position REAL NOT NULL DEFAULT 0, duration REAL NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, activity_order INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(profile_id,item_id)
      );
CREATE TABLE dvr_recordings (
        id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),channel_id TEXT NOT NULL REFERENCES tv_channels(id),
        programme_id TEXT,title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',starts_at INTEGER NOT NULL,ends_at INTEGER NOT NULL,
        age_rating INTEGER,source_key TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'scheduled',message TEXT NOT NULL DEFAULT '',
        master TEXT,lease_owner TEXT,lease_until INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
      , padding_before INTEGER NOT NULL DEFAULT 0, padding_after INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 50);
CREATE INDEX dvr_due ON dvr_recordings(state,retry_at,starts_at);
CREATE TABLE dvr_recording_guide_policy (
        recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id) ON DELETE CASCADE,
        rule_id TEXT,policy TEXT NOT NULL,programme_id TEXT NOT NULL,namespace TEXT NOT NULL,
        created_at INTEGER NOT NULL,refused_at INTEGER,refused_reason TEXT
      );
CREATE TABLE dvr_tracks (
        id TEXT PRIMARY KEY,recording_id TEXT NOT NULL REFERENCES dvr_recordings(id),track_index INTEGER NOT NULL,
        kind TEXT NOT NULL,attributes TEXT NOT NULL,UNIQUE(recording_id,track_index)
      );
CREATE TABLE dvr_fragments (
        id TEXT PRIMARY KEY,track_id TEXT NOT NULL REFERENCES dvr_tracks(id),run_id TEXT NOT NULL,source_key TEXT NOT NULL,
        asset TEXT NOT NULL,duration REAL NOT NULL,starts_at INTEGER,discontinuity INTEGER NOT NULL DEFAULT 0,
        init_asset TEXT,key_asset TEXT,iv TEXT,created_at INTEGER NOT NULL,UNIQUE(track_id,run_id,source_key)
      );
CREATE INDEX dvr_fragment_track ON dvr_fragments(track_id,created_at);
CREATE INDEX dvr_fragment_asset ON dvr_fragments(asset,track_id);
CREATE INDEX dvr_fragment_init ON dvr_fragments(init_asset,track_id) WHERE init_asset IS NOT NULL;
CREATE INDEX dvr_fragment_key ON dvr_fragments(key_asset,track_id) WHERE key_asset IS NOT NULL;
CREATE INDEX dvr_fragment_invalid_reference ON dvr_fragments(track_id) WHERE 
  typeof(asset)<>'text' OR length(asset)<>64 OR asset GLOB '*[^0-9a-f]*'
  OR (init_asset IS NOT NULL AND (typeof(init_asset)<>'text' OR length(init_asset)<>64 OR init_asset GLOB '*[^0-9a-f]*'))
  OR (key_asset IS NOT NULL AND (typeof(key_asset)<>'text' OR length(key_asset)<>64 OR key_asset GLOB '*[^0-9a-f]*'));
CREATE TABLE dvr_progress (
        recording_id TEXT NOT NULL REFERENCES dvr_recordings(id),profile_id TEXT NOT NULL REFERENCES profiles(id),
        position REAL NOT NULL,duration REAL NOT NULL,completed INTEGER NOT NULL,updated_at INTEGER NOT NULL,
        PRIMARY KEY(recording_id,profile_id)
      );
CREATE TABLE dvr_events (
        id TEXT PRIMARY KEY,recording_id TEXT NOT NULL REFERENCES dvr_recordings(id),kind TEXT NOT NULL,message TEXT NOT NULL,at INTEGER NOT NULL
      );
CREATE INDEX dvr_events_recording ON dvr_events(recording_id,at);
CREATE TABLE issues (
        id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        episode_id TEXT REFERENCES episodes(id),category TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'open',
        description TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE playback_metrics (
        session_id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        file_id TEXT NOT NULL REFERENCES files(id),mode TEXT NOT NULL,first_frame_ms REAL,stalls INTEGER NOT NULL,
        bandwidth REAL NOT NULL,buffer_seconds REAL NOT NULL,quality INTEGER NOT NULL,dropped_frames INTEGER NOT NULL,
        position REAL NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE viewing_sessions (
        id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        item_id TEXT NOT NULL,session_key TEXT NOT NULL,source TEXT NOT NULL CHECK(source IN ('playback','manual')),
        position REAL NOT NULL,duration REAL NOT NULL,completed INTEGER NOT NULL,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(profile_id,session_key)
      );
CREATE INDEX viewing_sessions_profile ON viewing_sessions(profile_id,updated_at);
CREATE TABLE issue_comments (
        id TEXT PRIMARY KEY,issue_id TEXT NOT NULL REFERENCES issues(id),profile_id TEXT NOT NULL REFERENCES profiles(id),
        message TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
CREATE TABLE notifications (
        id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),title_id TEXT NOT NULL REFERENCES titles(id),
        event_key TEXT NOT NULL,kind TEXT NOT NULL,message TEXT NOT NULL,issue_id TEXT REFERENCES issues(id),
        read_at TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(profile_id,event_key)
      );
CREATE INDEX notifications_profile ON notifications(profile_id,created_at);
CREATE INDEX issues_profile ON issues(profile_id,updated_at);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE background_jobs (
        id TEXT PRIMARY KEY,kind TEXT NOT NULL,target TEXT NOT NULL,title_id TEXT REFERENCES titles(id),
        state TEXT NOT NULL DEFAULT 'queued',signature TEXT NOT NULL DEFAULT '',data TEXT NOT NULL DEFAULT '{}',
        attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0,
        owner TEXT, message TEXT NOT NULL DEFAULT '',updated_at INTEGER NOT NULL DEFAULT 0,
        UNIQUE(kind,target)
      );
CREATE INDEX background_jobs_due ON background_jobs(state,next_at,lease_until);
CREATE TABLE background_events (
        id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES background_jobs(id),actor_id TEXT REFERENCES profiles(id),
        kind TEXT NOT NULL,message TEXT NOT NULL,at INTEGER NOT NULL
      );
CREATE INDEX background_events_job ON background_events(job_id,at);
CREATE INDEX interests_profile ON interests(profile_id,withdrawn);
CREATE INDEX progress_profile ON progress(profile_id,updated_at);
CREATE INDEX files_title ON files(title_id,present);
CREATE INDEX request_events_title ON request_events(title_id,occurred_at);
CREATE INDEX tv_programmes_channel ON tv_programmes(channel_id,starts_at,ends_at);
CREATE INDEX progress_activity ON progress(activity_order);
CREATE TABLE library_sources (
      id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,message TEXT NOT NULL DEFAULT '',
      scanned_at TEXT,succeeded_at TEXT,discovered INTEGER NOT NULL DEFAULT 0,probed INTEGER NOT NULL DEFAULT 0,
      reused INTEGER NOT NULL DEFAULT 0,skipped INTEGER NOT NULL DEFAULT 0,missing INTEGER NOT NULL DEFAULT 0
    );
CREATE TABLE library_probes (
      path TEXT PRIMARY KEY,library_id TEXT NOT NULL,device TEXT NOT NULL,inode TEXT NOT NULL,size TEXT NOT NULL,
      mtime TEXT NOT NULL,ok INTEGER NOT NULL,duration REAL NOT NULL DEFAULT 0,resolution TEXT,probed_at INTEGER NOT NULL
    );
CREATE INDEX library_probes_identity ON library_probes(device,inode,size,mtime);
CREATE INDEX files_library ON files(library_id,present);
CREATE TABLE catalogued_file_identities (
      file_id TEXT NOT NULL REFERENCES files(id), path TEXT NOT NULL,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      PRIMARY KEY(file_id,path,device,inode,size,mtime)
    );
CREATE INDEX catalogued_file_identities_physical
      ON catalogued_file_identities(device,inode);
CREATE INDEX catalogued_file_identities_path
      ON catalogued_file_identities(path);
CREATE TRIGGER catalogued_file_identities_no_update
      BEFORE UPDATE ON catalogued_file_identities
      BEGIN SELECT RAISE(ABORT,'Catalogue identity observations are immutable.'); END;
CREATE TRIGGER catalogued_file_identities_no_delete
      BEFORE DELETE ON catalogued_file_identities
      BEGIN SELECT RAISE(ABORT,'Catalogue identity observations are immutable.'); END;
CREATE TABLE combined_episode_sets (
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
CREATE INDEX combined_episode_sets_identity ON combined_episode_sets(device,inode);
CREATE INDEX combined_episode_sets_title ON combined_episode_sets(title_id);
CREATE TABLE episode_file_segments (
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
CREATE INDEX episode_file_segments_episode ON episode_file_segments(episode_id);
CREATE TRIGGER episode_file_segments_no_update BEFORE UPDATE ON episode_file_segments
      BEGIN SELECT RAISE(ABORT,'Reviewed episode ranges are immutable.'); END;
CREATE TRIGGER episode_file_segments_no_delete BEFORE DELETE ON episode_file_segments
      BEGIN SELECT RAISE(ABORT,'Reviewed episode ranges are immutable.'); END;
CREATE TRIGGER combined_episode_sets_no_update BEFORE UPDATE ON combined_episode_sets
      BEGIN SELECT RAISE(ABORT,'Combined episode registrations are immutable.'); END;
CREATE TRIGGER combined_episode_sets_no_delete BEFORE DELETE ON combined_episode_sets
      BEGIN SELECT RAISE(ABORT,'Combined episode registrations are immutable.'); END;
CREATE TABLE episode_segment_progress (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      segment_id TEXT NOT NULL REFERENCES episode_file_segments(id),
      title_id TEXT NOT NULL REFERENCES titles(id), item_id TEXT NOT NULL,
      position REAL NOT NULL, duration REAL NOT NULL, completed INTEGER NOT NULL,
      progress_order INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,segment_id)
    );
CREATE INDEX episode_segment_progress_item ON episode_segment_progress(profile_id,item_id,progress_order);
CREATE TABLE episode_segment_viewings (
      profile_id TEXT NOT NULL REFERENCES profiles(id), session_key TEXT NOT NULL,
      segment_id TEXT NOT NULL REFERENCES episode_file_segments(id),
      title_id TEXT NOT NULL, item_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,session_key)
    );
CREATE TRIGGER episode_segment_viewings_no_update BEFORE UPDATE ON episode_segment_viewings
      BEGIN SELECT RAISE(ABORT,'Segment viewing associations are immutable.'); END;
CREATE TRIGGER episode_segment_viewings_no_delete BEFORE DELETE ON episode_segment_viewings
      BEGIN SELECT RAISE(ABORT,'Segment viewing associations are immutable.'); END;
CREATE TABLE episode_segment_grants (
      token_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL, device TEXT NOT NULL,
      segment_id TEXT NOT NULL, file_id TEXT NOT NULL, title_id TEXT NOT NULL, item_id TEXT NOT NULL,
      timeline_digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
CREATE INDEX episode_segment_grants_profile ON episode_segment_grants(profile_id,created_at);
CREATE TABLE combined_episode_staging (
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
CREATE INDEX combined_episode_staging_profile ON combined_episode_staging(profile_id,kind,created_at);
CREATE TABLE episode_part_sets (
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
CREATE INDEX episode_part_sets_episode ON episode_part_sets(episode_id);
CREATE INDEX episode_part_sets_title ON episode_part_sets(title_id);
CREATE TABLE episode_part_members (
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
CREATE INDEX episode_part_members_identity ON episode_part_members(device,inode);
CREATE TRIGGER episode_part_sets_no_update BEFORE UPDATE ON episode_part_sets
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
CREATE TRIGGER episode_part_sets_no_delete BEFORE DELETE ON episode_part_sets
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
CREATE TRIGGER episode_part_members_no_update BEFORE UPDATE ON episode_part_members
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
CREATE TRIGGER episode_part_members_no_delete BEFORE DELETE ON episode_part_members
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
CREATE TABLE episode_part_progress (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      set_id TEXT NOT NULL REFERENCES episode_part_sets(id),
      title_id TEXT NOT NULL REFERENCES titles(id), item_id TEXT NOT NULL,
      position REAL NOT NULL, duration REAL NOT NULL, completed INTEGER NOT NULL,
      progress_order INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,set_id)
    );
CREATE INDEX episode_part_progress_item ON episode_part_progress(profile_id,item_id,progress_order);
CREATE TABLE episode_part_viewings (
      profile_id TEXT NOT NULL REFERENCES profiles(id), session_key TEXT NOT NULL,
      set_id TEXT NOT NULL REFERENCES episode_part_sets(id),
      title_id TEXT NOT NULL, item_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,session_key)
    );
CREATE TRIGGER episode_part_viewings_no_update BEFORE UPDATE ON episode_part_viewings
      BEGIN SELECT RAISE(ABORT,'Multipart viewing associations are immutable.'); END;
CREATE TRIGGER episode_part_viewings_no_delete BEFORE DELETE ON episode_part_viewings
      BEGIN SELECT RAISE(ABORT,'Multipart viewing associations are immutable.'); END;
CREATE TABLE episode_part_grants (
      token_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL, device TEXT NOT NULL,
      set_id TEXT NOT NULL, title_id TEXT NOT NULL, item_id TEXT NOT NULL,
      timeline_digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
CREATE INDEX episode_part_grants_profile ON episode_part_grants(profile_id,created_at);
CREATE TABLE episode_part_reviews (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, episode_id TEXT NOT NULL,
      data TEXT NOT NULL, digest TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      cancelled_at INTEGER, confirmed_at INTEGER, set_id TEXT
    );
CREATE INDEX episode_part_reviews_profile ON episode_part_reviews(profile_id,created_at);
CREATE TABLE media_version_labels (
      file_id TEXT PRIMARY KEY REFERENCES files(id),label TEXT,edition TEXT,note TEXT,
      revision INTEGER NOT NULL,actor_id TEXT NOT NULL REFERENCES profiles(id),updated_at INTEGER NOT NULL
    );
CREATE TABLE media_version_events (
      id TEXT PRIMARY KEY,file_id TEXT NOT NULL REFERENCES files(id),title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT,actor_id TEXT NOT NULL REFERENCES profiles(id),action TEXT NOT NULL CHECK(action IN ('label','clear')),
      before TEXT NOT NULL,after TEXT NOT NULL,at INTEGER NOT NULL
    );
CREATE INDEX media_version_events_file ON media_version_events(file_id,at);
CREATE TABLE media_version_progress (
      profile_id TEXT NOT NULL REFERENCES profiles(id),file_id TEXT NOT NULL REFERENCES files(id),
      title_id TEXT NOT NULL REFERENCES titles(id),item_id TEXT NOT NULL,position REAL NOT NULL,
      duration REAL NOT NULL,completed INTEGER NOT NULL,progress_order INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,file_id)
    );
CREATE INDEX media_version_progress_item ON media_version_progress(profile_id,item_id,progress_order);
CREATE TABLE acquisition_torrent_identities (
    job_id TEXT PRIMARY KEY REFERENCES download_jobs(id),title_id TEXT NOT NULL REFERENCES titles(id),
    v1 TEXT,v2 TEXT,complete INTEGER NOT NULL DEFAULT 0,claims TEXT NOT NULL DEFAULT '{}',
    downloader_id TEXT,confirmed INTEGER NOT NULL DEFAULT 0,provenance TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (v1 IS NULL OR (length(v1)=40 AND v1 NOT GLOB '*[^0-9a-f]*')),
    CHECK (v2 IS NULL OR (length(v2)=64 AND v2 NOT GLOB '*[^0-9a-f]*')),
    CHECK (v1 IS NOT NULL OR v2 IS NOT NULL)
  );
CREATE UNIQUE INDEX acquisition_torrent_identities_v1 ON acquisition_torrent_identities(title_id,v1);
CREATE UNIQUE INDEX acquisition_torrent_identities_v2 ON acquisition_torrent_identities(title_id,v2);
CREATE TABLE acquisition_downloader_bindings (
    job_id TEXT PRIMARY KEY REFERENCES download_jobs(id),
    backend TEXT NOT NULL CHECK (backend IN ('qbittorrent','transmission','deluge')),
    endpoint TEXT CHECK (endpoint IS NULL OR (length(endpoint)=32 AND endpoint NOT GLOB '*[^0-9a-f]*')),
    origin TEXT NOT NULL DEFAULT 'dispatch' CHECK (origin IN ('dispatch','legacy')),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE TABLE history_import_previews (
    id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),
    server_key TEXT NOT NULL,source_key TEXT NOT NULL,label TEXT NOT NULL,
    snapshot TEXT NOT NULL,decisions TEXT NOT NULL DEFAULT '{"mappings":{},"overrides":[]}',
    digest TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK(state IN ('pending','committed','expired','superseded')),
    import_id TEXT,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL
  );
CREATE INDEX history_import_previews_profile ON history_import_previews(profile_id,state,created_at);
CREATE TABLE history_imports (
    id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),preview_id TEXT UNIQUE NOT NULL,
    server_key TEXT NOT NULL,source_key TEXT NOT NULL,label TEXT NOT NULL,digest TEXT NOT NULL,
    source_exported_at TEXT,imported_at INTEGER NOT NULL,progress INTEGER NOT NULL,favorites INTEGER NOT NULL,
    kept INTEGER NOT NULL,summary TEXT NOT NULL
  );
CREATE INDEX history_imports_profile ON history_imports(profile_id,imported_at);
CREATE TABLE history_import_entries (
    profile_id TEXT NOT NULL REFERENCES profiles(id),source_key TEXT NOT NULL,source_item TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('progress','favorite')),import_id TEXT NOT NULL REFERENCES history_imports(id),
    title_id TEXT NOT NULL REFERENCES titles(id),item_id TEXT NOT NULL,position REAL,duration REAL,completed INTEGER,
    play_count INTEGER,source_last_played_at TEXT,imported_at INTEGER NOT NULL,
    PRIMARY KEY(profile_id,source_key,source_item,kind)
  );
CREATE INDEX history_import_entries_item ON history_import_entries(profile_id,kind,item_id);
CREATE TABLE history_import_bindings (
    profile_id TEXT NOT NULL REFERENCES profiles(id),server_key TEXT NOT NULL,source_key TEXT NOT NULL,
    label TEXT NOT NULL,linked_at INTEGER NOT NULL,PRIMARY KEY(profile_id,server_key)
  );
CREATE TABLE history_import_mappings (
    profile_id TEXT NOT NULL REFERENCES profiles(id),source_key TEXT NOT NULL,source_item TEXT NOT NULL,
    episode_id TEXT NOT NULL REFERENCES episodes(id),created_at INTEGER NOT NULL,
    PRIMARY KEY(profile_id,source_key,source_item)
  );
CREATE TABLE media_claims (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('scan','playback','cache','import','conversion','capture','trim','lifecycle')),
      lease_until INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
CREATE TABLE media_claim_resources (
      claim_id TEXT NOT NULL REFERENCES media_claims(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('file','library','recording','asset')),
      target_id TEXT NOT NULL, library_id TEXT, device TEXT, inode TEXT,
      CHECK((device IS NULL)=(inode IS NULL)), PRIMARY KEY(claim_id,ordinal)
    );
CREATE INDEX media_claim_resources_target ON media_claim_resources(scope,target_id);
CREATE INDEX media_claim_resources_library ON media_claim_resources(library_id);
CREATE INDEX media_claim_resources_physical ON media_claim_resources(device,inode);
CREATE TABLE acquisition_upgrade_reviews (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    title_id TEXT NOT NULL, episode_id TEXT, item_id TEXT NOT NULL, body TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
    policy_id TEXT, policy_revision INTEGER
  );
CREATE INDEX acquisition_upgrade_reviews_profile ON acquisition_upgrade_reviews(profile_id,created_at);
CREATE TABLE acquisition_upgrade_policies (
    id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id), episode_id TEXT, item_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('active','paused','disabled','satisfied')),
    reason TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL, review_id TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES profiles(id), actor_account_id TEXT NOT NULL,
    intent TEXT NOT NULL, binding TEXT NOT NULL, signature TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(title_id,item_id)
  );
CREATE INDEX acquisition_upgrade_policies_state ON acquisition_upgrade_policies(state,id);
CREATE TABLE acquisition_upgrade_events (
    id TEXT PRIMARY KEY, policy_id TEXT NOT NULL REFERENCES acquisition_upgrade_policies(id),
    revision INTEGER NOT NULL, action TEXT NOT NULL, actor_id TEXT, details TEXT NOT NULL, at INTEGER NOT NULL
  );
CREATE INDEX acquisition_upgrade_events_policy ON acquisition_upgrade_events(policy_id,at);
CREATE TABLE acquisition_upgrade_attempts (
    id TEXT PRIMARY KEY, policy_id TEXT NOT NULL REFERENCES acquisition_upgrade_policies(id),
    policy_revision INTEGER NOT NULL, title_id TEXT NOT NULL, episode_id TEXT, item_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('searching','dispatching','tracking','promoted','refused','failed','superseded')),
    job_id TEXT REFERENCES download_jobs(id), release TEXT, candidate_height INTEGER, provider_edition TEXT,
    incoming TEXT, excluded TEXT NOT NULL DEFAULT '[]', message TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(policy_id,policy_revision)
  );
CREATE INDEX acquisition_upgrade_attempts_job ON acquisition_upgrade_attempts(job_id);
CREATE TABLE acquisition_upgrade_destinations (
    job_id TEXT PRIMARY KEY REFERENCES download_jobs(id), attempt_id TEXT NOT NULL,
    relative TEXT NOT NULL UNIQUE, client_path TEXT NOT NULL, local_path TEXT NOT NULL,
    device TEXT NOT NULL, inode TEXT NOT NULL, created_at INTEGER NOT NULL
  );
CREATE TRIGGER acquisition_upgrade_destinations_no_update BEFORE UPDATE ON acquisition_upgrade_destinations
    BEGIN SELECT RAISE(ABORT,'Upgrade destinations are immutable.'); END;
CREATE TRIGGER acquisition_upgrade_destinations_no_delete BEFORE DELETE ON acquisition_upgrade_destinations
    BEGIN SELECT RAISE(ABORT,'Upgrade destinations are immutable.'); END;
CREATE TABLE media_default_promotions (
    id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id), episode_id TEXT,
    item_id TEXT NOT NULL, from_version_key TEXT, from_file_id TEXT REFERENCES files(id),
    to_file_id TEXT NOT NULL REFERENCES files(id), attempt_id TEXT NOT NULL UNIQUE,
    policy_id TEXT NOT NULL, policy_revision INTEGER NOT NULL, boundary_order INTEGER NOT NULL,
    provider_edition TEXT, actor_id TEXT NOT NULL REFERENCES profiles(id), at INTEGER NOT NULL
  );
CREATE INDEX media_default_promotions_item ON media_default_promotions(title_id,item_id,at);
CREATE TABLE media_default_resume_associations (
    promotion_id TEXT NOT NULL REFERENCES media_default_promotions(id),
    profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL, item_id TEXT NOT NULL,
    file_id TEXT NOT NULL REFERENCES files(id), activity_order INTEGER NOT NULL,
    PRIMARY KEY(promotion_id,profile_id)
  );
CREATE INDEX media_default_resume_associations_item
    ON media_default_resume_associations(profile_id,item_id,activity_order);
CREATE TRIGGER media_default_promotions_no_update BEFORE UPDATE ON media_default_promotions
    BEGIN SELECT RAISE(ABORT,'Upgrade promotions are immutable.'); END;
CREATE TRIGGER media_default_promotions_no_delete BEFORE DELETE ON media_default_promotions
    BEGIN SELECT RAISE(ABORT,'Upgrade promotions are immutable.'); END;
CREATE TRIGGER media_default_resume_associations_no_update BEFORE UPDATE ON media_default_resume_associations
    BEGIN SELECT RAISE(ABORT,'Resume associations are immutable.'); END;
CREATE TRIGGER media_default_resume_associations_no_delete BEFORE DELETE ON media_default_resume_associations
    BEGIN SELECT RAISE(ABORT,'Resume associations are immutable.'); END;
CREATE TABLE dvr_tuner_policy (
    id INTEGER PRIMARY KEY CHECK (id=1),
    state TEXT NOT NULL DEFAULT 'off' CHECK (state IN ('off','on','paused')),
    mode TEXT NOT NULL DEFAULT 'share' CHECK (mode IN ('share','reserve','preempt')),
    lead_seconds INTEGER NOT NULL DEFAULT 120,
    actor_id TEXT, actor_account_id TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    confirmed_at INTEGER, updated_at INTEGER NOT NULL DEFAULT 0
  );
CREATE TABLE dvr_tuner_policy_previews (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    mode TEXT NOT NULL, lead_seconds INTEGER NOT NULL,
    base_revision INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    confirmed_at INTEGER, confirmed_revision INTEGER
  );
CREATE INDEX dvr_tuner_policy_previews_profile ON dvr_tuner_policy_previews(profile_id,created_at);
CREATE TABLE dvr_tuner_policy_audit (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('confirmed','disabled','paused','restored')),
    base_revision INTEGER NOT NULL, revision INTEGER NOT NULL,
    mode TEXT NOT NULL, lead_seconds INTEGER NOT NULL, actor_id TEXT
  );
CREATE INDEX dvr_tuner_policy_audit_base ON dvr_tuner_policy_audit(kind,base_revision);
CREATE TABLE dvr_edit_jobs (
      id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES dvr_recordings(id),
      requester_id TEXT NOT NULL REFERENCES profiles(id),
      requested_start REAL NOT NULL,requested_end REAL NOT NULL,start_time REAL NOT NULL,end_time REAL NOT NULL,
      source_revision TEXT NOT NULL,confirmation TEXT NOT NULL,copy_title TEXT NOT NULL,
      state TEXT NOT NULL,phase TEXT NOT NULL DEFAULT 'waiting',progress REAL NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',attempts INTEGER NOT NULL DEFAULT 0,retryable INTEGER NOT NULL DEFAULT 1,
      frames INTEGER,lease_owner TEXT,lease_until INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,
      copy_id TEXT REFERENCES dvr_recordings(id),created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
    );
CREATE INDEX dvr_edit_jobs_due ON dvr_edit_jobs(state,next_at);
CREATE INDEX dvr_edit_jobs_source ON dvr_edit_jobs(source_id,created_at);
CREATE TABLE dvr_edit_links (
      recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id),
      source_id TEXT NOT NULL REFERENCES dvr_recordings(id),job_id TEXT NOT NULL REFERENCES dvr_edit_jobs(id),
      start_time REAL NOT NULL,end_time REAL NOT NULL,frames INTEGER NOT NULL,
      source_revision TEXT NOT NULL,range_key TEXT NOT NULL,provenance TEXT NOT NULL,created_at INTEGER NOT NULL
    );
CREATE INDEX dvr_edit_links_source ON dvr_edit_links(source_id,range_key);
CREATE TABLE dvr_rules (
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
CREATE INDEX dvr_rules_due ON dvr_rules(enabled,evaluated_at);
CREATE TABLE dvr_rule_matches (
      id TEXT PRIMARY KEY,rule_id TEXT NOT NULL REFERENCES dvr_rules(id) ON DELETE CASCADE,programme_id TEXT NOT NULL,
      title TEXT NOT NULL,starts_at INTEGER NOT NULL,ends_at INTEGER NOT NULL,age_rating INTEGER,
      state TEXT NOT NULL,message TEXT NOT NULL DEFAULT '',recording_id TEXT REFERENCES dvr_recordings(id),
      claim TEXT,revision INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      UNIQUE(rule_id,programme_id)
    );
CREATE INDEX dvr_rule_matches_rule ON dvr_rule_matches(rule_id,starts_at);
CREATE INDEX dvr_rule_matches_recording ON dvr_rule_matches(recording_id);
CREATE TABLE dvr_rule_events (
      id TEXT PRIMARY KEY,rule_id TEXT NOT NULL REFERENCES dvr_rules(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,message TEXT NOT NULL,at INTEGER NOT NULL
    );
CREATE INDEX dvr_rule_events_rule ON dvr_rule_events(rule_id,at);
CREATE TABLE dvr_episode_links (
    id TEXT PRIMARY KEY, identity_key TEXT NOT NULL, namespace TEXT NOT NULL,
    system TEXT NOT NULL, value TEXT NOT NULL, identity_class TEXT NOT NULL, guard TEXT NOT NULL,
    title_id TEXT NOT NULL, episode_id TEXT NOT NULL, native_season INTEGER NOT NULL, native_number INTEGER NOT NULL,
    guide_title TEXT NOT NULL, guide_episode TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('current','superseded','retired')),
    change_id TEXT NOT NULL, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL, ended_at INTEGER
  );
CREATE UNIQUE INDEX dvr_episode_links_current ON dvr_episode_links(identity_key) WHERE state='current';
CREATE INDEX dvr_episode_links_title ON dvr_episode_links(title_id,state);
CREATE TRIGGER dvr_episode_links_immutable BEFORE UPDATE OF id,identity_key,namespace,system,value,identity_class,guard,title_id,episode_id,native_season,native_number,guide_title,guide_episode,change_id,actor_id,created_at ON dvr_episode_links
    BEGIN SELECT RAISE(ABORT,'Reviewed episode links are immutable. Review a correction instead.'); END;
CREATE TRIGGER dvr_episode_links_no_delete BEFORE DELETE ON dvr_episode_links
    BEGIN SELECT RAISE(ABORT,'Reviewed episode links are immutable. Review a correction instead.'); END;
CREATE TABLE dvr_episode_link_changes (
    id TEXT PRIMARY KEY, identity_key TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('linked','corrected','retired')),
    from_link_id TEXT, to_link_id TEXT, from_episode_id TEXT, to_episode_id TEXT, title_id TEXT NOT NULL,
    identity_class TEXT NOT NULL, guide_title TEXT NOT NULL,
    actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, preview_id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL
  );
CREATE INDEX dvr_episode_link_changes_at ON dvr_episode_link_changes(at);
CREATE TRIGGER dvr_episode_link_changes_no_update BEFORE UPDATE ON dvr_episode_link_changes
    BEGIN SELECT RAISE(ABORT,'Episode link changes are append-only.'); END;
CREATE TRIGGER dvr_episode_link_changes_no_delete BEFORE DELETE ON dvr_episode_link_changes
    BEGIN SELECT RAISE(ABORT,'Episode link changes are append-only.'); END;
CREATE TABLE dvr_episode_link_previews (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    programme_id TEXT NOT NULL, channel_id TEXT NOT NULL, identity_key TEXT NOT NULL, namespace TEXT NOT NULL,
    system TEXT NOT NULL, value TEXT NOT NULL, identity_class TEXT NOT NULL, guard TEXT NOT NULL,
    guide_title TEXT NOT NULL, guide_episode TEXT NOT NULL, facts TEXT NOT NULL,
    from_link_id TEXT, to_title_id TEXT, to_episode_id TEXT, to_season INTEGER, to_number INTEGER,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, change_id TEXT
  );
CREATE INDEX dvr_episode_link_previews_profile ON dvr_episode_link_previews(profile_id,created_at);
CREATE TABLE dvr_recording_episode_identity (
    recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id),
    profile_id TEXT NOT NULL, rule_id TEXT, programme_id TEXT NOT NULL, channel_id TEXT NOT NULL,
    link_id TEXT NOT NULL, identity_key TEXT NOT NULL, namespace TEXT NOT NULL, identity_class TEXT NOT NULL,
    guard TEXT NOT NULL, title_id TEXT NOT NULL, episode_id TEXT NOT NULL,
    native_season INTEGER NOT NULL, native_number INTEGER NOT NULL, series_name TEXT NOT NULL, episode_name TEXT NOT NULL,
    source_key TEXT NOT NULL, created_at INTEGER NOT NULL, refused_at INTEGER, refused_reason TEXT
  );
CREATE INDEX dvr_recording_episode_identity_claim ON dvr_recording_episode_identity(profile_id,episode_id);
CREATE INDEX dvr_recording_episode_identity_rule ON dvr_recording_episode_identity(rule_id,programme_id);
CREATE TRIGGER dvr_recording_episode_identity_immutable BEFORE UPDATE OF recording_id,profile_id,rule_id,programme_id,channel_id,link_id,identity_key,namespace,identity_class,guard,title_id,episode_id,native_season,native_number,series_name,episode_name,source_key,created_at ON dvr_recording_episode_identity
    BEGIN SELECT RAISE(ABORT,'Recording episode identity snapshots are immutable.'); END;
CREATE TRIGGER dvr_recording_episode_identity_no_delete BEFORE DELETE ON dvr_recording_episode_identity
    BEGIN SELECT RAISE(ABORT,'Recording episode identity snapshots are immutable.'); END;
CREATE TABLE dvr_episode_rules (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK(scope IN ('all','episodes')), airing_policy TEXT NOT NULL DEFAULT 'all-airings',
    padding_before INTEGER NOT NULL DEFAULT 0, padding_after INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 50,
    enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'active', message TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    evaluated_at INTEGER NOT NULL DEFAULT 0
  );
CREATE INDEX dvr_episode_rules_owner ON dvr_episode_rules(profile_id,title_id);
CREATE INDEX dvr_episode_rules_due ON dvr_episode_rules(enabled,evaluated_at);
CREATE TABLE dvr_episode_rule_channels (
    rule_id TEXT NOT NULL REFERENCES dvr_episode_rules(id) ON DELETE CASCADE, channel_id TEXT NOT NULL,
    source_key TEXT NOT NULL, PRIMARY KEY(rule_id,channel_id)
  );
CREATE TABLE dvr_episode_rule_episodes (
    rule_id TEXT NOT NULL REFERENCES dvr_episode_rules(id) ON DELETE CASCADE, episode_id TEXT NOT NULL,
    season INTEGER NOT NULL, number INTEGER NOT NULL, PRIMARY KEY(rule_id,episode_id)
  );
CREATE TABLE dvr_episode_rule_matches (
    id TEXT PRIMARY KEY, rule_id TEXT NOT NULL REFERENCES dvr_episode_rules(id) ON DELETE CASCADE,
    programme_id TEXT NOT NULL, channel_id TEXT NOT NULL, title TEXT NOT NULL, starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL, age_rating INTEGER, episode_id TEXT, state TEXT NOT NULL, message TEXT NOT NULL DEFAULT '',
    recording_id TEXT, updated_at INTEGER NOT NULL, UNIQUE(rule_id,programme_id)
  );
CREATE INDEX dvr_episode_rule_matches_rule ON dvr_episode_rule_matches(rule_id,starts_at);
CREATE TABLE dvr_episode_rule_events (
    id TEXT PRIMARY KEY, rule_id TEXT NOT NULL REFERENCES dvr_episode_rules(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, message TEXT NOT NULL, at INTEGER NOT NULL
  );
CREATE INDEX dvr_episode_rule_events_rule ON dvr_episode_rule_events(rule_id,at);
CREATE TABLE dvr_episode_rule_previews (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    rule_id TEXT, base_revision INTEGER, draft TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    confirmed_at INTEGER, outcome TEXT, result_rule_id TEXT, result_revision INTEGER
  );
CREATE INDEX dvr_episode_rule_previews_profile ON dvr_episode_rule_previews(profile_id,created_at);
CREATE TABLE notification_delivery_profiles (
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
CREATE TABLE notification_deliveries (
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
CREATE INDEX notification_deliveries_due ON notification_deliveries(state,next_at,lease_until);
CREATE INDEX notification_deliveries_profile ON notification_deliveries(profile_id,created_at);
CREATE TABLE job_event_retention (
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
CREATE TABLE job_event_retention_previews (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    retention_days INTEGER NOT NULL, keep_per_job INTEGER NOT NULL,
    base_revision INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    confirmed_at INTEGER, confirmed_revision INTEGER
  );
CREATE INDEX job_event_retention_previews_profile ON job_event_retention_previews(profile_id,created_at);
CREATE INDEX background_events_retention ON background_events(job_id,at,id);
CREATE TABLE media_keep_current (
      scope TEXT NOT NULL CHECK(scope IN ('title','episode','file','recording')), scope_id TEXT NOT NULL,
      kept INTEGER NOT NULL CHECK(kept IN (0,1)), revision INTEGER NOT NULL CHECK(revision>0),
      change_id TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope,scope_id)
    );
CREATE INDEX media_keep_active ON media_keep_current(kept,scope,scope_id);
CREATE TABLE media_keep_changes (
      id TEXT PRIMARY KEY, request_id TEXT UNIQUE, request_digest TEXT,
      scope TEXT NOT NULL, scope_id TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('keep','release')),
      revision INTEGER NOT NULL, prior_revision INTEGER NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL,
      target TEXT NOT NULL, snapshot_digest TEXT NOT NULL, note TEXT NOT NULL,
      preview_id TEXT UNIQUE, at INTEGER NOT NULL,
      UNIQUE(scope,scope_id,revision)
    );
CREATE TRIGGER media_keep_changes_no_update BEFORE UPDATE ON media_keep_changes
      BEGIN SELECT RAISE(ABORT,'Media keep changes are immutable.'); END;
CREATE TRIGGER media_keep_changes_no_delete BEFORE DELETE ON media_keep_changes
      BEGIN SELECT RAISE(ABORT,'Media keep changes are immutable.'); END;
CREATE TABLE media_keep_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL, age_limit INTEGER,
      scope TEXT NOT NULL, scope_id TEXT NOT NULL, base_revision INTEGER NOT NULL,
      snapshot_digest TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, change_id TEXT
    );
CREATE INDEX media_keep_previews_actor ON media_keep_previews(profile_id,created_at);
CREATE TABLE media_quarantine_previews(
      id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,account_id TEXT NOT NULL,action TEXT NOT NULL,
      snapshot TEXT NOT NULL,digest TEXT NOT NULL,note TEXT NOT NULL,
      created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,confirmed_at INTEGER,operation_id TEXT
    );
CREATE INDEX media_quarantine_previews_actor ON media_quarantine_previews(profile_id,expires_at);
CREATE TABLE media_quarantine_operations(
      id TEXT PRIMARY KEY,preview_id TEXT UNIQUE,profile_id TEXT NOT NULL,account_id TEXT NOT NULL,
      library_id TEXT NOT NULL,action TEXT NOT NULL,epoch INTEGER NOT NULL,snapshot TEXT NOT NULL,
      state TEXT NOT NULL,message TEXT NOT NULL,claim_id TEXT,claim_owner TEXT,
      created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,result TEXT NOT NULL DEFAULT '{}'
    );
CREATE INDEX media_quarantine_operations_library ON media_quarantine_operations(library_id,created_at);
CREATE TRIGGER media_quarantine_operations_evidence BEFORE UPDATE OF
      id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,claim_id,claim_owner,created_at
      ON media_quarantine_operations BEGIN SELECT RAISE(ABORT,'Quarantine evidence is immutable.'); END;
CREATE TRIGGER media_quarantine_operations_no_delete BEFORE DELETE ON media_quarantine_operations
      BEGIN SELECT RAISE(ABORT,'Quarantine evidence is immutable.'); END;
CREATE TABLE media_file_availability(
      file_id TEXT PRIMARY KEY REFERENCES files(id),state TEXT NOT NULL,operation_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
CREATE TABLE media_quarantine_audit(
      id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,profile_id TEXT NOT NULL,kind TEXT NOT NULL,
      details TEXT NOT NULL,at INTEGER NOT NULL
    );
CREATE INDEX media_quarantine_audit_operation ON media_quarantine_audit(operation_id,at);
CREATE TRIGGER media_quarantine_audit_no_update BEFORE UPDATE ON media_quarantine_audit
      BEGIN SELECT RAISE(ABORT,'Quarantine evidence is immutable.'); END;
CREATE TRIGGER media_quarantine_audit_no_delete BEFORE DELETE ON media_quarantine_audit
      BEGIN SELECT RAISE(ABORT,'Quarantine evidence is immutable.'); END;
CREATE TABLE media_quarantine_journals(
      library_id TEXT PRIMARY KEY,configuration TEXT NOT NULL,sequence INTEGER NOT NULL,hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL,restore_token TEXT NOT NULL
    );
CREATE TABLE media_lifecycle_policy(
      id TEXT PRIMARY KEY CHECK(id='library'),state TEXT NOT NULL CHECK(state IN ('off','draining','active','paused')),
      revision INTEGER NOT NULL,profile_id TEXT,account_id TEXT,reason TEXT,updated_at INTEGER
    );
CREATE TABLE media_lifecycle_policy_previews(
      id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')),revision INTEGER NOT NULL,digest TEXT NOT NULL,
      created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,confirmed_at INTEGER,applied_revision INTEGER
    );
CREATE TABLE media_lifecycle_policy_events(
      id TEXT PRIMARY KEY,revision INTEGER NOT NULL,action TEXT NOT NULL,profile_id TEXT,account_id TEXT,
      state TEXT NOT NULL,reason TEXT,at INTEGER NOT NULL
    );
CREATE TRIGGER media_lifecycle_policy_events_no_update BEFORE UPDATE ON media_lifecycle_policy_events
      BEGIN SELECT RAISE(ABORT,'Lifecycle policy evidence is immutable.'); END;
CREATE TRIGGER media_lifecycle_policy_events_no_delete BEFORE DELETE ON media_lifecycle_policy_events
      BEGIN SELECT RAISE(ABORT,'Lifecycle policy evidence is immutable.'); END;
CREATE TABLE media_purge_policy(
      id TEXT PRIMARY KEY CHECK(id='library'),state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL,dwell_ms INTEGER NOT NULL,profile_id TEXT,account_id TEXT,reason TEXT,updated_at INTEGER
    );
CREATE TABLE media_purge_policy_previews(
      id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')),revision INTEGER NOT NULL,dwell_ms INTEGER NOT NULL,
      digest TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,confirmed_at INTEGER,applied_revision INTEGER
    );
CREATE TABLE media_purge_policy_events(
      id TEXT PRIMARY KEY,revision INTEGER NOT NULL,action TEXT NOT NULL,profile_id TEXT,account_id TEXT,
      state TEXT NOT NULL,dwell_ms INTEGER NOT NULL,reason TEXT,at INTEGER NOT NULL
    );
CREATE TRIGGER media_purge_policy_events_no_update BEFORE UPDATE ON media_purge_policy_events
      BEGIN SELECT RAISE(ABORT,'Purge policy evidence is immutable.'); END;
CREATE TRIGGER media_purge_policy_events_no_delete BEFORE DELETE ON media_purge_policy_events
      BEGIN SELECT RAISE(ABORT,'Purge policy evidence is immutable.'); END;
CREATE TABLE media_purge_tombstones(
      operation_id TEXT NOT NULL,slot TEXT NOT NULL,file_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('media','alias','caption')),at INTEGER NOT NULL,
      PRIMARY KEY(operation_id,slot)
    );
CREATE INDEX media_purge_tombstones_file ON media_purge_tombstones(file_id);
CREATE TRIGGER media_purge_tombstones_no_update BEFORE UPDATE ON media_purge_tombstones
      BEGIN SELECT RAISE(ABORT,'Purge receipts are immutable.'); END;
CREATE TRIGGER media_purge_tombstones_no_delete BEFORE DELETE ON media_purge_tombstones
      BEGIN SELECT RAISE(ABORT,'Purge receipts are immutable.'); END;
CREATE TABLE file_binding_current (
      file_id TEXT PRIMARY KEY REFERENCES files(id),
      revision INTEGER NOT NULL CHECK(revision>0),
      title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT REFERENCES episodes(id),
      correction_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
CREATE TABLE file_binding_corrections (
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
CREATE INDEX file_binding_corrections_file ON file_binding_corrections(file_id,at);
CREATE INDEX file_binding_corrections_identity ON file_binding_corrections(device,inode,size,mtime);
CREATE TRIGGER file_binding_corrections_no_update BEFORE UPDATE ON file_binding_corrections
      BEGIN SELECT RAISE(ABORT,'File binding corrections are append-only.'); END;
CREATE TRIGGER file_binding_corrections_no_delete BEFORE DELETE ON file_binding_corrections
      BEGIN SELECT RAISE(ABORT,'File binding corrections are append-only.'); END;
CREATE TABLE file_binding_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      file_id TEXT NOT NULL, base_revision INTEGER NOT NULL,
      from_title_id TEXT NOT NULL, from_episode_id TEXT, to_title_id TEXT NOT NULL, to_episode_id TEXT,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      note TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, correction_id TEXT
    );
CREATE INDEX file_binding_previews_profile ON file_binding_previews(profile_id,created_at);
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
CREATE TABLE subtitle_owner_policy (
      id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL CHECK(state IN ('off','on')),
      revision INTEGER NOT NULL, owner_revision TEXT, reason TEXT,
      profile_id TEXT, account_id TEXT, updated_at INTEGER NOT NULL
    );
CREATE TABLE subtitle_owner_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL,
      owner_revision TEXT, profile_id TEXT, account_id TEXT, reason TEXT, at INTEGER NOT NULL
    );
CREATE TABLE subtitle_owner_requests (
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
CREATE INDEX subtitle_owner_requests_file ON subtitle_owner_requests(file_id, created_at);
CREATE INDEX subtitle_owner_requests_state ON subtitle_owner_requests(state);
CREATE TABLE subtitle_owner_events (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
      state TEXT NOT NULL, profile_id TEXT, detail TEXT NOT NULL
    );
CREATE TRIGGER subtitle_owner_events_immutable BEFORE UPDATE ON subtitle_owner_events
      BEGIN SELECT RAISE(ABORT, 'subtitle owner events are immutable'); END;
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
CREATE INDEX title_artwork_blob ON title_artwork(sha256);
CREATE TABLE metadata_source_reviews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      config_revision TEXT NOT NULL, server_id TEXT NOT NULL, server_name TEXT NOT NULL, server_version TEXT NOT NULL,
      library_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      start INTEGER NOT NULL, total INTEGER NOT NULL, fields TEXT NOT NULL, payload TEXT NOT NULL,
      state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, receipt TEXT
    );
CREATE INDEX metadata_source_reviews_profile ON metadata_source_reviews(profile_id,state);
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
CREATE UNIQUE INDEX metadata_source_links_title ON metadata_source_links(source,server_id,title_id);
CREATE TABLE metadata_source_changes (
      id TEXT PRIMARY KEY, review_id TEXT NOT NULL, title_id TEXT NOT NULL REFERENCES titles(id),
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL,
      fields TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL, at INTEGER NOT NULL
    );
CREATE INDEX metadata_source_changes_at ON metadata_source_changes(at);
CREATE TRIGGER metadata_source_links_no_update BEFORE UPDATE ON metadata_source_links
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TRIGGER metadata_source_links_no_delete BEFORE DELETE ON metadata_source_links
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TRIGGER metadata_source_changes_no_update BEFORE UPDATE ON metadata_source_changes
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TRIGGER metadata_source_changes_no_delete BEFORE DELETE ON metadata_source_changes
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TABLE metadata_source_identities (
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')), provider TEXT NOT NULL CHECK(provider='tmdb'),
      provider_id INTEGER NOT NULL CHECK(provider_id>0), title_id TEXT NOT NULL REFERENCES titles(id),
      review_id TEXT NOT NULL, change_id TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(source,server_id,item_id,provider)
    );
CREATE INDEX metadata_source_identities_provider ON metadata_source_identities(kind,provider,provider_id);
CREATE INDEX metadata_source_identities_title ON metadata_source_identities(title_id);
CREATE TRIGGER metadata_source_identities_no_update BEFORE UPDATE ON metadata_source_identities
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TRIGGER metadata_source_identities_no_delete BEFORE DELETE ON metadata_source_identities
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
CREATE TABLE jellyfin_compat_aliases (
      alias TEXT PRIMARY KEY, kind TEXT NOT NULL, native_id TEXT NOT NULL, UNIQUE(kind,native_id)
    );
CREATE TABLE jellyfin_compat_devices (
      device_token TEXT PRIMARY KEY REFERENCES devices(token) ON DELETE CASCADE ON UPDATE CASCADE,
      key_id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('session','api-key')),
      profile_id TEXT NOT NULL REFERENCES profiles(id), account_id TEXT NOT NULL REFERENCES accounts(id),
      client TEXT NOT NULL, device_name TEXT NOT NULL, device_id TEXT NOT NULL, app_version TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_seen_at INTEGER, capabilities TEXT NOT NULL DEFAULT '{}'
    );
CREATE INDEX jellyfin_compat_devices_profile ON jellyfin_compat_devices(profile_id,device_id,kind);
CREATE TABLE jellyfin_compat_quick_connect (
      secret_hash TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, client TEXT NOT NULL, device_name TEXT NOT NULL,
      device_id TEXT NOT NULL, app_version TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      profile_id TEXT REFERENCES profiles(id), account_id TEXT REFERENCES accounts(id), approved_at INTEGER
    );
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
CREATE TABLE tv_catchup_reviews (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, binding TEXT NOT NULL,
    window_hours INTEGER NOT NULL, actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
    cancelled_at INTEGER, decision_id TEXT);
CREATE TABLE tv_catchup_decisions (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, binding TEXT NOT NULL,
    window_hours INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active','paused','disabled')), reason TEXT,
    actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, review_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX tv_catchup_decisions_channel ON tv_catchup_decisions(channel_id,state);
CREATE TABLE tv_catchup_events (
    id TEXT PRIMARY KEY, channel_id TEXT, decision_id TEXT, review_id TEXT, kind TEXT NOT NULL,
    actor_id TEXT, detail TEXT NOT NULL, at INTEGER NOT NULL);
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
CREATE TABLE arr_targets (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL CHECK(app IN ('radarr')),
      config_revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      version TEXT NOT NULL,
      facts TEXT NOT NULL,
      verified_by TEXT NOT NULL REFERENCES profiles(id),
      verified_at INTEGER NOT NULL
    );
CREATE TABLE arr_routes (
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
CREATE TABLE arr_route_events (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      tier TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enabled','disabled')),
      target_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id),
      at INTEGER NOT NULL
    );
CREATE TABLE arr_submissions (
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
    , proof_policy TEXT);
CREATE UNIQUE INDEX arr_submissions_open ON arr_submissions(title_id,tier) WHERE resolved_at IS NULL;
CREATE INDEX arr_submissions_title ON arr_submissions(title_id,created_at);
CREATE TABLE arr_submission_events (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL REFERENCES arr_submissions(id),
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '{}',
      at INTEGER NOT NULL
    );
CREATE INDEX arr_submission_events_submission ON arr_submission_events(submission_id,at);
CREATE TABLE watch_later_native_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL,
      title_id TEXT NOT NULL,
      saved INTEGER NOT NULL CHECK(saved IN (0,1)),
      at INTEGER NOT NULL
    );
CREATE INDEX watch_later_native_events_title ON watch_later_native_events(profile_id,title_id,seq);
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
