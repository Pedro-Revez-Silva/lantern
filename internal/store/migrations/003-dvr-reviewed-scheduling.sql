CREATE TABLE IF NOT EXISTS tv_catchup_reviews (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, binding TEXT NOT NULL,
    window_hours INTEGER NOT NULL, actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
    cancelled_at INTEGER, decision_id TEXT);
  CREATE TABLE IF NOT EXISTS tv_catchup_decisions (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, binding TEXT NOT NULL,
    window_hours INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active','paused','disabled')), reason TEXT,
    actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, review_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS tv_catchup_decisions_channel ON tv_catchup_decisions(channel_id,state);
  CREATE TABLE IF NOT EXISTS tv_catchup_events (
    id TEXT PRIMARY KEY, channel_id TEXT, decision_id TEXT, review_id TEXT, kind TEXT NOT NULL,
    actor_id TEXT, detail TEXT NOT NULL, at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS dvr_tuner_policy (
    id INTEGER PRIMARY KEY CHECK (id=1),
    state TEXT NOT NULL DEFAULT 'off' CHECK (state IN ('off','on','paused')),
    mode TEXT NOT NULL DEFAULT 'share' CHECK (mode IN ('share','reserve','preempt')),
    lead_seconds INTEGER NOT NULL DEFAULT 120,
    actor_id TEXT, actor_account_id TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    confirmed_at INTEGER, updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS dvr_tuner_policy_previews (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    mode TEXT NOT NULL, lead_seconds INTEGER NOT NULL,
    base_revision INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    confirmed_at INTEGER, confirmed_revision INTEGER
  );
  CREATE INDEX IF NOT EXISTS dvr_tuner_policy_previews_profile ON dvr_tuner_policy_previews(profile_id,created_at);
  CREATE TABLE IF NOT EXISTS dvr_tuner_policy_audit (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('confirmed','disabled','paused','restored')),
    base_revision INTEGER NOT NULL, revision INTEGER NOT NULL,
    mode TEXT NOT NULL, lead_seconds INTEGER NOT NULL, actor_id TEXT
  );
  CREATE INDEX IF NOT EXISTS dvr_tuner_policy_audit_base ON dvr_tuner_policy_audit(kind,base_revision);

CREATE TABLE IF NOT EXISTS tv_programme_review_receipts (
    review TEXT NOT NULL,profile_id TEXT NOT NULL,options TEXT NOT NULL,
    recording_id TEXT NOT NULL,created_at INTEGER NOT NULL,
    PRIMARY KEY(review,profile_id,options)
  );
