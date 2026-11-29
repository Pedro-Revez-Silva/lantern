package routes

type consolidationMoveTable struct {
	table, column, label, extra string
}

var consolidationMoves = []consolidationMoveTable{
	{"progress", "title_id", "progress entries", ""},
	{"viewing_sessions", "title_id", "viewing history sessions", ""},
	{"media_version_progress", "title_id", "per-version resume points", ""},
	{"media_version_events", "title_id", "version label changes", ""},
	{"playback_metrics", "title_id", "playback measurements", ""},
	{"interests", "title_id", "requests", ""},
	{"request_events", "title_id", "request events", ""},
	{"notifications", "title_id", "notifications", ""},
	{"issues", "title_id", "problem reports", ""},
	{"playlist_entries", "title_id", "playlist entries", ""},
	{"file_binding_current", "title_id", "reviewed file bindings", ""},
	{"seerr_imported_titles", "title_id", "Seerr title links", ""},
	{"seerr_watch_later_ownership", "title_id", "Watch later entries brought across from Seerr", ""},
	{"external_identities", "native_id", "Jellyfin and Seerr series links", "kind='series'"},
}

type consolidationMergeTable struct {
	table, key, label string
}

var consolidationMerges = []consolidationMergeTable{
	{"favorites", "profile_id", "favourites"},
	{"watchlist", "profile_id", "watchlist entries"},
	{"recommendation_feedback", "profile_id", "likes and hides"},
	{"collection_titles", "collection_id", "collection memberships"},
}

type consolidationRefusalTable struct {
	table, where, label string
}

var consolidationRefusals = []consolidationRefusalTable{
	{"acquisitions", "title_id=?", "an acquisition record"},
	{"acquisition_policies", "title_id=?", "an acquisition policy"},
	{"acquisition_previews", "title_id=?", "an acquisition preview"},
	{"acquisition_torrent_identities", "title_id=?", "downloaded release identities"},
	{"acquisition_upgrade_policies", "title_id=?", "an upgrade policy"},
	{"acquisition_upgrade_reviews", "title_id=?", "an upgrade review"},
	{"acquisition_upgrade_attempts", "title_id=?", "upgrade attempts"},
	{"download_jobs", "title_id=? AND state NOT IN ('imported','failed')", "an unfinished download"},
	{"background_jobs", "(title_id=? OR target=?) AND state IN ('queued','waiting','retry','running')", "unfinished background work"},
	{"series_sources", "title_id=?", "episode numbering sources"},
	{"metadata_attachments", "title_id=?", "a reviewed provider attachment"},
	{"metadata_attachment_episodes", "title_id=?", "reviewed provider episodes"},
	{"episode_part_sets", "title_id=?", "joined episode parts"},
	{"episode_part_grants", "title_id=?", "open joined-episode players"},
	{"episode_part_progress", "title_id=?", "joined-episode progress"},
	{"episode_part_viewings", "title_id=?", "joined-episode viewing history"},
	{"episode_part_reviews", "title_id=?", "joined-episode reviews"},
	{"combined_episode_sets", "title_id=?", "combined episode files"},
	{"combined_download_imports", "title_id=?", "combined download imports"},
	{"episode_segment_grants", "title_id=?", "open combined-episode players"},
	{"episode_segment_progress", "title_id=?", "combined-episode progress"},
	{"episode_segment_viewings", "title_id=?", "combined-episode viewing history"},
	{"media_default_promotions", "title_id=?", "default version promotions"},
	{"media_default_resume_associations", "title_id=?", "default version resume links"},
	{"dvr_episode_links", "title_id=?", "recording episode links"},
	{"dvr_episode_rules", "title_id=?", "recording episode rules"},
	{"dvr_recording_episode_identity", "title_id=?", "recording identities"},
	{"subtitle_owner_requests", "title_id=?", "subtitle requests"},
	{"media_keep_current", "scope='title' AND scope_id=? AND kept=1", "a permanent keep"},
}
