// Pure helpers for reviewed guide-to-native episode links and the immutable
// identity snapshot of native-episode rule schedules
// (docs/dvr-episode-identity.md).
//
// dvr.ts imports this module for capture-start and retry checks, so it must
// never import dvr.ts or the rule orchestration (dvr-episode-rules.ts).
// Everything here is read-only unless a function says otherwise. Checks that
// find none of these tables (legacy databases, manual and exact-title
// recordings) are no-ops and never create a table.
import type { DatabaseSync } from 'node:sqlite'
import type { Profile } from '../lib/types.ts'
import { Store, digest, type Row } from './store.ts'
import { visible } from './domain.ts'
import { guideState, guideEvidenceNamespace } from './tv-guide.ts'
import type { GuideEpisodeEvidence } from '../lib/guide-evidence.ts'
import {
  coordinateGuard,
  episodeIdentityReasons as reasons,
  episodeScopedIdentifier,
  sameGuard,
  type EpisodeIdentityClass,
  type EpisodeIdentityGuard,
} from '../lib/dvr-episode-identity.ts'

const immutable = (table: string, columns: string, message: string) => `
  CREATE TRIGGER IF NOT EXISTS ${table}_immutable BEFORE UPDATE OF ${columns} ON ${table}
    BEGIN SELECT RAISE(ABORT,'${message}'); END;
  CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
    BEGIN SELECT RAISE(ABORT,'${message}'); END;`

/**
 * Side tables only; never alters an existing table. No foreign keys point at
 * catalogue rows, so catalogue maintenance is never blocked by a link.
 */
export const EPISODE_IDENTITY_SCHEMA = `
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
  ${immutable(
    'dvr_episode_links',
    'id,identity_key,namespace,system,value,identity_class,guard,title_id,episode_id,native_season,native_number,guide_title,guide_episode,change_id,actor_id,created_at',
    'Reviewed episode links are immutable. Review a correction instead.',
  )}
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
  ${immutable(
    'dvr_recording_episode_identity',
    'recording_id,profile_id,rule_id,programme_id,channel_id,link_id,identity_key,namespace,identity_class,guard,title_id,episode_id,native_season,native_number,series_name,episode_name,source_key,created_at',
    'Recording episode identity snapshots are immutable.',
  )}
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
`

const ensured = new WeakSet<Store>()
/** Idempotent. Call outside transactions; DDL inside a rolled-back transaction is never memoised. */
export function ensureEpisodeIdentitySchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(EPISODE_IDENTITY_SCHEMA)
  if (!store.db.isTransaction) ensured.add(store)
}
const present = new WeakMap<Store, Set<string>>()
/** Read-only existence check; a positive answer outside a transaction is memoised. */
export function episodeTableExists(store: Store, table: string) {
  if (present.get(store)?.has(table)) return true
  const found = !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)
  if (found && !store.db.isTransaction) {
    if (!present.has(store)) present.set(store, new Set())
    present.get(store)!.add(table)
  }
  return found
}

/** Opaque, namespace-bound key of one episode-scoped identifier. Never sent to clients. */
export const episodeIdentityKey = (namespace: string, system: string, value: string) =>
  digest(`dvr-episode-identity-v1:${namespace}:${system}:${value}`).slice(0, 32)

export type ScopedIdentifier = {
  system: string
  value: string
  kind: EpisodeIdentityClass
  /** Index into the stored evidence identifiers (the review handle slot). */
  slot: number
}
/** Stored evidence for a broadcast in its CURRENT trusted namespace, or a reason. */
export function currentEvidence(
  store: Store,
  channel: Row,
  programmeId: string,
):
  | { ok: true; namespace: string; evidence: GuideEpisodeEvidence; programme: Row }
  | { ok: false; reason: string } {
  const state = guideState(store, channel)
  if (state.status !== 'matched' || !state.guideId)
    return { ok: false, reason: reasons.unavailable }
  const programme = store.one(
    `SELECT p.*,r.ratings,e.evidence episode_evidence FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
     LEFT JOIN tv_programme_episode_evidence e ON e.programme_id=p.id WHERE p.id=? AND p.channel_id=?`,
    programmeId,
    channel.id,
  )
  if (!programme) return { ok: false, reason: reasons.missing }
  const namespace = guideEvidenceNamespace(store, state.guideId, channel.id)
  const stored = store.one(
    'SELECT namespace,evidence FROM tv_programme_episode_evidence WHERE programme_id=?',
    programmeId,
  )
  if (!stored) return { ok: false, reason: reasons.none }
  if (stored.namespace !== namespace) return { ok: false, reason: reasons.source }
  return { ok: true, namespace, evidence: JSON.parse(stored.evidence), programme }
}
/**
 * Episode-scoped identifiers of one evidence record. Two different values of
 * the same system on one broadcast are ambiguous and return a reason.
 */
export function scopedIdentifiers(
  evidence: GuideEpisodeEvidence,
): { ok: true; items: ScopedIdentifier[] } | { ok: false; reason: string } {
  const items: ScopedIdentifier[] = []
  evidence.identifiers.forEach((raw, slot) => {
    const scoped = episodeScopedIdentifier(raw.system, raw.value)
    if (scoped && !items.some((i) => i.system === scoped.system && i.value === scoped.value))
      items.push({ ...scoped, slot })
  })
  if (!items.length) return { ok: false, reason: reasons.none }
  const systems = new Set(items.map((i) => i.system))
  if (systems.size !== items.length) return { ok: false, reason: reasons.ambiguous }
  return { ok: true, items }
}
/** The guide's own coordinates must be absent or well-formed to be a guard. */
export function evidenceGuard(evidence: GuideEpisodeEvidence): EpisodeIdentityGuard | null {
  const guard = coordinateGuard(evidence.coordinates)
  return guard.status === 'absent' || guard.status === 'listed' ? guard : null
}
export function currentLink(store: Store, identityKey: string) {
  if (!episodeTableExists(store, 'dvr_episode_links')) return undefined
  return store.one(
    "SELECT * FROM dvr_episode_links WHERE identity_key=? AND state='current'",
    identityKey,
  )
}
/** The native episode a link names, only while it still has the reviewed series/season/number. */
export function linkedEpisode(store: Store, link: Row) {
  const episode = store.one(
    'SELECT * FROM episodes WHERE id=? AND title_id=? AND season=? AND number=?',
    link.episode_id,
    link.title_id,
    link.native_season,
    link.native_number,
  )
  const title = episode
    ? store.one("SELECT * FROM titles WHERE id=? AND kind='series' AND sample=0", link.title_id)
    : undefined
  return episode && title ? { episode, title } : null
}

export type ProgrammeIdentity =
  | {
      ok: true
      namespace: string
      identityKey: string
      identityClass: EpisodeIdentityClass
      guard: EpisodeIdentityGuard
      link: Row
      episode: Row
      title: Row
      programme: Row
    }
  | { ok: false; reason: string; titles?: string[] }

/**
 * The reviewed native episode of one current broadcast, read now. Every
 * missing, untrusted, ambiguous, conflicting, drifted or stale case returns a
 * reason: there is never a fallback to titles or numbering.
 */
export function programmeIdentity(
  store: Store,
  channel: Row,
  programmeId: string,
): ProgrammeIdentity {
  const found = currentEvidence(store, channel, programmeId)
  if (!found.ok) return found
  const scoped = scopedIdentifiers(found.evidence)
  if (!scoped.ok) return scoped
  const linked = scoped.items
    .map((item) => {
      const identityKey = episodeIdentityKey(found.namespace, item.system, item.value)
      return { item, identityKey, link: currentLink(store, identityKey) }
    })
    .filter((x) => !!x.link)
  if (!linked.length) return { ok: false, reason: reasons.unlinked } as ProgrammeIdentity
  // Series the reviewed links name, so a rule for one of them can say why it skipped.
  const titles = [...new Set(linked.map((x) => x.link!.title_id as string))]
  if (new Set(linked.map((x) => `${x.link!.title_id}:${x.link!.episode_id}`)).size > 1)
    return { ok: false, reason: reasons.conflicting, titles } as ProgrammeIdentity
  const guard = coordinateGuard(found.evidence.coordinates)
  if (linked.some((x) => !sameGuard(JSON.parse(x.link!.guard), guard)))
    return { ok: false, reason: reasons.drift, titles } as ProgrammeIdentity
  // Deterministic primary link: stored identifier order.
  const primary = linked[0]
  const native = linkedEpisode(store, primary.link!)
  if (!native) return { ok: false, reason: reasons.native, titles } as ProgrammeIdentity
  return {
    ok: true,
    namespace: found.namespace,
    identityKey: primary.identityKey,
    identityClass: primary.item.kind,
    guard,
    link: primary.link!,
    episode: native.episode,
    title: native.title,
    programme: found.programme,
  } as ProgrammeIdentity
}

// ----------------------------------------------------------------- snapshots

/** Call inside scheduleRecording's insert transaction (ReviewedAiringCheck.remember). */
export function saveEpisodeSnapshot(
  store: Store,
  recordingId: string,
  input: {
    profileId: string
    ruleId: string
    channelId: string
    identity: Extract<ProgrammeIdentity, { ok: true }>
    sourceKey: string
  },
) {
  const { identity } = input
  store.run(
    `INSERT INTO dvr_recording_episode_identity (recording_id,profile_id,rule_id,programme_id,channel_id,link_id,identity_key,namespace,
     identity_class,guard,title_id,episode_id,native_season,native_number,series_name,episode_name,source_key,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    recordingId,
    input.profileId,
    input.ruleId,
    identity.programme.id,
    input.channelId,
    identity.link.id,
    identity.identityKey,
    identity.namespace,
    identity.identityClass,
    JSON.stringify(identity.guard),
    identity.title.id,
    identity.episode.id,
    identity.episode.season,
    identity.episode.number,
    identity.title.name,
    identity.episode.name,
    input.sourceKey,
    Date.now(),
  )
}
/**
 * Another recording of this owner that claims the native episode: scheduled,
 * recording or complete. Partial, failed, blocked and cancelled recordings,
 * manual recordings (no snapshot) and other profiles never claim it.
 */
export function episodeClaim(
  store: Store,
  profileId: string,
  episodeId: string,
  exceptRecording: string | null = null,
  states: readonly string[] = ['scheduled', 'recording', 'complete'],
) {
  if (!episodeTableExists(store, 'dvr_recording_episode_identity')) return undefined
  return store.one(
    `SELECT r.id,r.state,s.rule_id,s.programme_id FROM dvr_recording_episode_identity s JOIN dvr_recordings r ON r.id=s.recording_id
     WHERE s.profile_id=? AND s.episode_id=? AND r.profile_id=s.profile_id AND (? IS NULL OR r.id<>?)
     AND r.state IN (SELECT value FROM json_each(?)) ORDER BY r.created_at,r.id LIMIT 1`,
    profileId,
    episodeId,
    exceptRecording,
    exceptRecording,
    JSON.stringify(states),
  )
}
export function episodeSnapshot(store: Store, recordingId: string) {
  if (!episodeTableExists(store, 'dvr_recording_episode_identity')) return undefined
  return store.one('SELECT * FROM dvr_recording_episode_identity WHERE recording_id=?', recordingId)
}

/**
 * Capture-start identity assertion for native-episode rule schedules: the
 * snapshot's broadcast must still carry the SAME current reviewed link (a
 * correction or retirement creates a new link and blocks), from the same
 * namespace, with the reviewed coordinates, naming the same native episode
 * the owner may still see, and no other capture or archive of the owner may
 * already claim that episode. Null for recordings without a snapshot.
 */
export function captureEpisodeIdentityProblem(
  store: Store,
  recording: Row,
  owner: Profile,
): string | null {
  const snapshot = episodeSnapshot(store, recording.id)
  if (!snapshot) return null
  const channel = store.one(
    'SELECT * FROM tv_channels WHERE id=? AND present=1',
    recording.channel_id,
  )
  if (!channel || recording.programme_id !== snapshot.programme_id) return reasons.missing
  const found = programmeIdentity(store, channel, snapshot.programme_id)
  if (!found.ok) return found.reason
  if (
    found.link.id !== snapshot.link_id ||
    found.identityKey !== snapshot.identity_key ||
    found.namespace !== snapshot.namespace ||
    found.episode.id !== snapshot.episode_id
  )
    return reasons.changed
  if (!visible(owner, found.title)) return reasons.access
  if (
    episodeClaim(store, snapshot.profile_id, snapshot.episode_id, recording.id, [
      'recording',
      'complete',
    ])
  )
    return reasons.claimed
  return null
}
/** Latest capture-start outcome; only the refusal columns of a snapshot ever change. */
export function noteEpisodeIdentityCheck(store: Store, recordingId: string, reason: string | null) {
  if (!episodeTableExists(store, 'dvr_recording_episode_identity')) return
  store.run(
    'UPDATE dvr_recording_episode_identity SET refused_at=?,refused_reason=? WHERE recording_id=?',
    reason ? Date.now() : null,
    reason,
    recordingId,
  )
}
/**
 * Manual retry guard: a native-episode schedule cannot be retried while
 * another recording of the same owner claims the episode (for example the
 * rule's automatic replacement of a refused schedule).
 */
export function episodeRetryConflict(store: Store, recording: Row): string | null {
  const snapshot = episodeSnapshot(store, recording.id)
  if (!snapshot) return null
  return episodeClaim(store, snapshot.profile_id, snapshot.episode_id, recording.id)
    ? 'Another recording already covers this Lantern episode for this profile. Existing media and history are kept.'
    : null
}

// ------------------------------------------------------------------- restore

/**
 * Reference for the restore contract. src/server/operations.ts is a standalone
 * CLI and repeats these exact statements inline; tests keep both equivalent.
 * Confirmed links, link history and recording snapshots are kept; every
 * native-episode rule comes back disabled and unconfirmed reviews are removed.
 */
export const EPISODE_IDENTITY_RESTORE_SQL = {
  events:
    "INSERT INTO dvr_episode_rule_events SELECT lower(hex(randomblob(16))),id,'restored','Restored from backup; review and enable this native-episode rule explicitly.',? FROM dvr_episode_rules WHERE enabled=1",
  rules:
    "UPDATE dvr_episode_rules SET enabled=0,status='disabled',revision=revision+1,message='Restored from backup; review and enable this native-episode rule explicitly.',updated_at=? WHERE enabled=1 OR status<>'disabled'",
  rulePreviews: 'DELETE FROM dvr_episode_rule_previews WHERE confirmed_at IS NULL',
  linkPreviews: 'DELETE FROM dvr_episode_link_previews WHERE confirmed_at IS NULL',
} as const
/** Call inside restoreBackup's transaction. Old backups without these tables are unaffected. */
export function disableRestoredEpisodeRules(db: DatabaseSync, now = Date.now()) {
  const has = (name: string) =>
    !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)
  if (has('dvr_episode_rules')) {
    db.prepare(EPISODE_IDENTITY_RESTORE_SQL.events).run(now)
    db.prepare(EPISODE_IDENTITY_RESTORE_SQL.rules).run(now)
  }
  if (has('dvr_episode_rule_previews')) db.prepare(EPISODE_IDENTITY_RESTORE_SQL.rulePreviews).run()
  if (has('dvr_episode_link_previews')) db.prepare(EPISODE_IDENTITY_RESTORE_SQL.linkPreviews).run()
}
