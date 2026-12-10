import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { chmodSync, existsSync, realpathSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { demoTitles } from './seed.ts'
import type { LibraryKind } from '../lib/library-sources.ts'
import type { NotificationWebhookOptions } from './notification-delivery.ts'
import type { SubtitleEvidenceOptions } from './subtitle-evidence.ts'
import type { SubtitleOwnerOptions } from './subtitle-owner.ts'
// metadata-sources island (docs/metadata-sources.md)
import type { MetadataSourcesOptions } from './jellyfin-source.ts'
import type { JellyfinCompatOptions } from './jellyfin-compat/config.ts'
import type { SeerrMigrationOptions } from './seerr-migration-source.ts'
import type { IdentityProviderOptions } from './identity-provider-config.ts'
import type { ArrOptions } from './arr-config.ts'
import { INVALID_RECORDING_REFERENCE_SQL } from './recording-media.ts'
import { lockNodeSchema } from './schema-owner.ts'

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
export const fail = (status: number, message: string): never => {
  throw new HttpError(status, message)
}
export const id = () => randomBytes(16).toString('hex')
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const derive = promisify(scrypt)
export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex')
  const key = (await derive(password, salt, 64)) as Buffer
  return `scrypt:${salt}:${key.toString('hex')}`
}
export async function checkPassword(password: string, encoded: string) {
  const [algorithm, salt, hash] = encoded.split(':')
  if (algorithm !== 'scrypt' || !salt || !hash) return false
  const expected = Buffer.from(hash, 'hex')
  const actual = (await derive(password, salt, 64)) as Buffer
  return expected.length === actual.length && timingSafeEqual(actual, expected)
}

export type Row = Record<string, any>
export type StoreOptions = {
  backgroundWorkOwner?: 'node' | 'lanternd'
  fileRecordOwner?: 'node' | 'lanternd'
  subtitleRequestOwner?: 'node' | 'lanternd'
  /** Operator webhook or ntfy destination. Runtime only; profiles must also opt in. */
  notificationWebhook?: NotificationWebhookOptions
  /** Optional read-only evidence from the existing subtitle owner. */
  subtitleEvidence?: SubtitleEvidenceOptions
  /** Optional reviewed exact-file requests to the subtitle owner (subtitle-owner.ts). */
  subtitleOwner?: SubtitleOwnerOptions
  /** Read-only Jellyfin import (LANTERN_JELLYFIN_IMPORT_*), separate from jellyfinUrl sign-in migration. */
  metadataSources?: MetadataSourcesOptions
  jellyfinCompat?: JellyfinCompatOptions
  seerrMigration?: SeerrMigrationOptions
  nativeSeerrMigration?: boolean
  nativeHistoryImport?: boolean
  arr?: ArrOptions
  nativeArr?: boolean
  nativeAcquisition?: boolean
  nativeUpgrades?: boolean
  identityProvider?: IdentityProviderOptions
  demo?: boolean
  playbackCacheRoot?: string
  playbackCacheBytes?: number
  playbackConcurrency?: number
  /** LANTERN_VOD_ENCODER: software (default/unset) or vaapi. Invalid values refuse Auto. docs/hardware-encoding.md */
  vodEncoder?: string
  /** LANTERN_VAAPI_DEVICE: DRM render node for vaapi (default /dev/dri/renderD128). */
  vaapiDevice?: string
  mediaRoot?: string
  libraries?:
    { id: string; name: string; path: string; kind?: LibraryKind; quarantine?: string }[] | string
  /** Trusted operator executable; defaults to the packaged Linux helper. Never an HTTP field. */
  mediaFilesystemHelper?: string
  /**
   * LANTERN_SCAN_MAX_FILES: eligible video files one library scan may discover.
   * Unset/blank is 500; 1-50000 whole numbers; anything else refuses scans.
   * Trusted operator setting, never an HTTP field. docs/library-scan-budget.md
   */
  libraryScanMaxFiles?: number | string
  demoRoot?: string
  jellyfinUrl?: string
  allowSignup?: boolean
  iptvPlaylist?: string
  iptvGuide?: string
  iptvAllowedOrigins?: string[]
  tvTunerOwner?: 'node' | 'lanternd'
  nativeTVCatchup?: boolean
  tvTunerLock?: { assertHeld: () => void }
  tvGuideLock?: { assertHeld: () => void }
  nativeTVGuide?: boolean
  nativeDVRCapture?: boolean
  iptvTuners?: number
  /** Raw LANTERN_IPTV_TUNER_GROUPS JSON; see docs/tuner-groups.md. Invalid values fail live/DVR opens. */
  iptvTunerGroups?: string
  /** Raw TS processing: adaptive (default) or source-quality copy. Invalid values fail playback. */
  iptvVideoMode?: string
  /** LANTERN_IPTV_TIMESHIFT_MINUTES: 0/unset off, 1-30 minutes; invalid stays off. docs/live-timeshift.md */
  iptvTimeshiftMinutes?: string
  /** Raw LANTERN_IPTV_PROGRAM_SELECTIONS JSON; see docs/tv-program-selection.md. Invalid values fail live/DVR opens. */
  iptvProgramSelections?: string
  /** LANTERN_IPTV_CATCHUP: unset/`off` off, `reviewed` reviewed bindings may play; else invalid. docs/provider-catchup.md */
  iptvCatchup?: string
  iptvCacheRoot?: string
  iptvCacheBytes?: number
  recordingsRoot?: string
  recordingsBytes?: number
  /** Private disk-backed reconstruction workspace, separate from retained media. */
  recordingEditsRoot?: string
  /** Maximum source bytes reconstructed for one trimmed copy (default 8 GiB). */
  recordingEditsSourceBytes?: number
  /** Isolated fixtures only; public demo profiles never access configured acquisition services. */
  allowDemoAcquisition?: boolean
  /** Isolated fixtures only. Public demo credentials never grant server administration. */
  allowDemoAdministration?: boolean
  prowlarrUrl?: string
  prowlarrKey?: string
  ptPtIndexerId?: number
  ptPtIndexerName?: string
  ptPtTitleExceptions?: string[]
  qbittorrentUrl?: string
  qbittorrentUsername?: string
  qbittorrentPassword?: string
  /** Explicit downloader selection; unset retains qBittorrent. Never falls back. */
  downloader?: string
  transmissionUrl?: string
  transmissionUsername?: string
  transmissionPassword?: string
  /** Deluge Web UI JSON endpoint; runtime-only password; required Connection Manager host ID. */
  delugeUrl?: string
  delugePassword?: string
  delugeHostId?: string
  downloadRoot?: string
  downloadClientPath?: string
  nativeMetadata?: boolean
  metadataToken?: string
  metadataLanguage?: string
  metadataCountry?: string
  /** Test transport only. Production always uses the official TMDB API. */
  metadataBaseUrl?: string
}

export class Store {
  db: DatabaseSync
  closed = false
  readonly lifecycle = new AbortController()
  readonly disposers = new Set<() => void>()
  private readonly unlockSchema: () => void
  options: StoreOptions
  checkConsolidatedReferences?: () => void
  constructor(path: string, options: StoreOptions = {}) {
    this.options = options
    const lease = lockNodeSchema(path)
    this.unlockSchema = lease.release
    try {
      this.db = new DatabaseSync(lease.path)
      try {
        if (lease.path !== ':memory:') chmodSync(lease.path, 0o600)
        this.initialize()
      } catch (error) {
        this.db.close()
        throw error
      }
    } catch (error) {
      this.unlockSchema()
      throw error
    }
  }
  private initialize() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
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
      CREATE INDEX IF NOT EXISTS dvr_fragment_invalid_reference ON dvr_fragments(track_id) WHERE ${INVALID_RECORDING_REFERENCE_SQL};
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
    `)
    for (const table of ['accounts', 'profiles'])
      if (!this.all(`PRAGMA table_info(${table})`).some((c) => c.name === 'disabled'))
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0`)
    for (const table of ['accounts', 'profiles']) {
      if (!this.all(`PRAGMA table_info(${table})`).some((c) => c.name === 'can_record')) {
        // Preserve the former request-based recording ceiling once, then keep
        // recording and acquisition permissions independent.
        this.transaction(() => {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN can_record INTEGER NOT NULL DEFAULT 1`)
          this.db.exec(`UPDATE ${table} SET can_record=can_request`)
        })
      }
    }
    for (const column of ['padding_before', 'padding_after'])
      if (!this.all('PRAGMA table_info(dvr_recordings)').some((c) => c.name === column))
        this.db.exec(`ALTER TABLE dvr_recordings ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`)
    if (!this.all('PRAGMA table_info(dvr_recordings)').some((c) => c.name === 'priority'))
      this.db.exec('ALTER TABLE dvr_recordings ADD COLUMN priority INTEGER NOT NULL DEFAULT 50')
    if (!this.all('PRAGMA table_info(tv_channels)').some((c) => c.name === 'source_key'))
      this.db.exec("ALTER TABLE tv_channels ADD COLUMN source_key TEXT NOT NULL DEFAULT ''")
    // Existing grants retain their former expiry. Unknown creation/activity stays
    // unknown rather than fabricating a recent login during migration.
    for (const grant of this.all(
      'SELECT da.*,d.expires_at FROM device_accounts da JOIN devices d ON d.token=da.device_token LEFT JOIN account_sessions s ON s.device_token=da.device_token AND s.account_id=da.account_id WHERE s.id IS NULL',
    ))
      this.run(
        'INSERT INTO account_sessions (id,device_token,account_id,expires_at) VALUES (?,?,?,?)',
        id(),
        grant.device_token,
        grant.account_id,
        grant.expires_at,
      )
    // Preserve old progress/history; new writes have an unambiguous order even
    // when repeated updates occur within SQLite's timestamp resolution.
    if (!this.all('PRAGMA table_info(progress)').some((c) => c.name === 'activity_order'))
      this.db.exec('ALTER TABLE progress ADD COLUMN activity_order INTEGER NOT NULL DEFAULT 0')
    this.db.exec('CREATE INDEX IF NOT EXISTS progress_activity ON progress(activity_order)')
    this.backfillRequestEvents()
  }
  backfillRequestEvents() {
    this.db.exec(`INSERT OR IGNORE INTO request_events (id,title_id,profile_id,kind,occurred_at)
      SELECT 'initial-' || i.id,i.title_id,i.profile_id,'requested',i.requested_at FROM interests i
      WHERE NOT EXISTS (SELECT 1 FROM request_events e WHERE e.title_id=i.title_id AND e.profile_id=i.profile_id AND e.kind='requested')`)
  }
  one<T = Row>(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).get(...values) as T | undefined
  }
  all<T = Row>(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).all(...values) as T[]
  }
  run(sql: string, ...values: SQLInputValue[]) {
    this.checkConsolidatedReferences?.()
    return this.db.prepare(sql).run(...values)
  }
  transaction<T>(fn: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.lifecycle.abort()
    for (const dispose of this.disposers) dispose()
    this.disposers.clear()
    try {
      this.db.close()
    } finally {
      this.unlockSchema()
    }
  }
}

const retiredDemoArtwork = [
  '/art/agent-327.jpg',
  '/art/tears-of-steel.jpg',
  '/art/charge.jpg',
  '/art/wing-it.jpg',
] as const

export function clearRetiredDemoArtwork(store: Store) {
  const placeholders = retiredDemoArtwork.map(() => '?').join(',')
  const hasRetired = store.one(
    `SELECT 1 AS hit FROM titles WHERE sample=1 AND (poster IN (${placeholders}) OR backdrop IN (${placeholders})) LIMIT 1`,
    ...retiredDemoArtwork,
    ...retiredDemoArtwork,
  )
  if (!hasRetired) return
  store.transaction(() => {
    store.run(
      `UPDATE titles SET poster='' WHERE sample=1 AND poster IN (${placeholders})`,
      ...retiredDemoArtwork,
    )
    store.run(
      `UPDATE titles SET backdrop='' WHERE sample=1 AND backdrop IN (${placeholders})`,
      ...retiredDemoArtwork,
    )
  })
}

export async function seedDemo(store: Store) {
  if (store.one('SELECT id FROM accounts WHERE id = ?', 'demo-household')) {
    clearRetiredDemoArtwork(store)
    return
  }
  const password = await hashPassword('lantern-demo') // Public fixture, never a real credential.
  store.transaction(() => {
    store.run(
      'INSERT OR IGNORE INTO accounts (id,username,name,password,is_admin) VALUES (?,?,?,?,1)',
      'demo-household',
      'demo',
      'Demo household',
      password,
    )
    for (const [profileId, name, avatar, age, manager] of [
      ['pedro', 'Alex', 'amber', null, 1],
      ['sofia', 'Maya', 'sage', null, 0],
      ['kids', 'Kids', 'blue', 8, 0],
    ] as const)
      store.run(
        'INSERT OR IGNORE INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES (?,?,?,?,?,?)',
        profileId,
        'demo-household',
        name,
        avatar,
        age,
        manager,
      )
    for (const title of demoTitles) {
      store.run(
        'INSERT OR IGNORE INTO titles (id,name,kind,year,overview,genres,age_rating,duration,poster,backdrop,sample) VALUES (?,?,?,?,?,?,?,?,?,?,1)',
        title.id,
        title.name,
        'kind' in title ? title.kind : 'movie',
        title.year,
        title.overview,
        JSON.stringify(title.genres),
        title.age,
        title.duration,
        `/art/${title.art}.jpg`,
        `/art/${title.art}.jpg`,
      )
    }
    store.run(
      'INSERT OR IGNORE INTO episodes VALUES (?,?,?,?,?)',
      'film-club-1',
      'film-club',
      1,
      1,
      'Sintel · official trailer',
    )
    store.run(
      'INSERT OR IGNORE INTO episodes VALUES (?,?,?,?,?)',
      'film-club-2',
      'film-club',
      1,
      2,
      'Big Buck Bunny · official trailer',
    )
    for (const [profileId, titleId] of [
      ['pedro', 'sintel'],
      ['pedro', 'film-club'],
      ['sofia', 'spring'],
      ['sofia', 'big-buck-bunny'],
      ['kids', 'big-buck-bunny'],
    ] as const) {
      store.run(
        'INSERT OR IGNORE INTO interests (id,profile_id,title_id) VALUES (?,?,?)',
        id(),
        profileId,
        titleId,
      )
      store.run('INSERT OR IGNORE INTO acquisitions (id,title_id) VALUES (?,?)', id(), titleId)
    }
    store.run('INSERT OR IGNORE INTO watchlist VALUES (?,?)', 'pedro', 'spring')
    store.run(
      'INSERT OR IGNORE INTO progress (profile_id,item_id,title_id,position,duration) VALUES (?,?,?,?,?)',
      'pedro',
      'sintel',
      'sintel',
      14,
      52,
    )
  })
  store.backfillRequestEvents()
}

export function registerDemoFiles(store: Store) {
  if (!store.options.demo || !store.options.demoRoot) return
  let manifest: Record<string, { duration: number; resolution: string }> = {}
  try {
    manifest = JSON.parse(readFileSync(resolve(store.options.demoRoot, 'manifest.json'), 'utf8'))
  } catch {
    /* The media setup script can be run later. */
  }
  for (const [titleId, name, episodeId] of [
    ['sintel', 'sintel.mp4', null],
    ['big-buck-bunny', 'big-buck-bunny.mp4', null],
    ['film-club', 'sintel.mp4', 'film-club-1'],
    ['film-club', 'big-buck-bunny.mp4', 'film-club-2'],
  ] as const) {
    const path = resolve(store.options.demoRoot, name)
    if (!existsSync(path)) continue
    const fileId = `demo-${episodeId ?? titleId}`
    store.run(
      'INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,source) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET path=excluded.path,present=1',
      fileId,
      titleId,
      episodeId,
      realpathSync(path),
      'video/mp4',
      manifest[name.replace('.mp4', '')]?.duration ?? 0,
      manifest[name.replace('.mp4', '')]?.resolution ?? null,
      'demo',
    )
    for (const [language, label] of [
      ['en', 'English · sample captions'],
      ['pt-PT', 'Português (Portugal) · legendas de demonstração'],
    ] as const) {
      const captionPath = resolve(store.options.demoRoot, `${name}.${language}.vtt`)
      if (existsSync(captionPath))
        store.run(
          'INSERT OR IGNORE INTO subtitles (id,file_id,path,language,label) VALUES (?,?,?,?,?)',
          `${fileId}-${language}`,
          fileId,
          captionPath,
          language,
          label,
        )
    }
  }
}
