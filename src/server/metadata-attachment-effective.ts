/**
 * Effective read model of a reviewed metadata attachment: the original
 * attachment (generation 0, `metadata_attachment_episodes`) plus every later
 * reviewed extension generation. All tables here are append-only; the
 * original tables and triggers are never altered. See
 * docs/metadata-attachment-extensions.md.
 *
 *  - `metadata_attachment_episode_ids`: stable provider episode ids recorded
 *    with a NEW initial attachment (the reviewed facts carried them).
 *  - `metadata_attachment_generations`: one audit row per extension.
 *  - `metadata_attachment_extension_episodes`: provider coordinates decided by
 *    an extension (native target or deliberately unlinked), with stable id.
 *  - `metadata_attachment_baselines`: for an attachment made before ids were
 *    recorded, the current provider id the operator rechecked for each
 *    original decision at the first extension. This records what was
 *    rechecked then; it does not prove historical continuity.
 *  - `metadata_attachment_extension_previews`: expiring reviews.
 *
 * Global constraints across the original and extension tables (one
 * coordinate, one native target, one provider episode id per title) are
 * enforced by triggers as well as by the review code.
 *
 * This module imports only the store so both the original attachment module
 * and the extension workflow can read it without an import cycle.
 */
import { digest, type Row, type Store } from './store.ts'

const immutable = 'Reviewed metadata attachments are immutable.'
const idsReady = new WeakSet<Store>()
const extensionReady = new WeakSet<Store>()
const tables = new WeakMap<Store, Set<string>>()

/** Positive presence only is cached: a table may be created later. */
function exists(store: Store, name: string) {
  let known = tables.get(store)
  if (!known) tables.set(store, (known = new Set()))
  if (known.has(name)) return true
  if (!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)) return false
  if (!store.db.isTransaction) known.add(name)
  return true
}
function guard(store: Store, table: string) {
  store.db.exec(`
    CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(ABORT,'${immutable}'); END;
    CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
      BEGIN SELECT RAISE(ABORT,'${immutable}'); END;
  `)
}

/** Requires the original attachment tables. Idempotent; additive only. */
export function ensureEpisodeIdSchema(store: Store) {
  if (idsReady.has(store)) return
  store.db.exec(`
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
  `)
  guard(store, 'metadata_attachment_episode_ids')
  if (!store.db.isTransaction) idsReady.add(store)
}

/** Requires the original attachment tables and the episode-id table. */
export function ensureExtensionSchema(store: Store) {
  if (extensionReady.has(store)) return
  ensureEpisodeIdSchema(store)
  store.db.exec(`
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

    -- A generation row must be written first, and in order.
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
  `)
  for (const table of [
    'metadata_attachment_generations',
    'metadata_attachment_extension_episodes',
    'metadata_attachment_baselines',
  ])
    guard(store, table)
  if (!store.db.isTransaction) extensionReady.add(store)
}

// ---------------------------------------------------------------------- reads

/** One effective decision about a provider coordinate, from any generation. */
export type EffectiveDecision = {
  season: number
  episode: number
  /** Provider name as reviewed when the decision was made. */
  savedName: string
  /** Null: deliberately left unlinked. */
  episodeId: string | null
  /** 0 = original attachment. */
  generation: number
  /** Recorded stable id: at decision time, or from the reviewed baseline. Null = legacy, not yet rechecked. */
  providerEpisodeId: number | null
  /** Where `providerEpisodeId` came from. */
  idSource: 'recorded' | 'baseline' | null
  nativeSeason: number | null
  nativeNumber: number | null
}

const originalRows = (store: Store, titleId: string): Row[] =>
  exists(store, 'metadata_attachment_episodes')
    ? store.all(
        `SELECT e.provider_season,e.provider_episode,e.provider_name,e.episode_id,e.native_season,e.native_number,
           ${exists(store, 'metadata_attachment_episode_ids') ? 'i.provider_episode_id' : 'NULL'} recorded_id,
           ${exists(store, 'metadata_attachment_baselines') ? 'b.provider_episode_id' : 'NULL'} baseline_id
         FROM metadata_attachment_episodes e
         ${exists(store, 'metadata_attachment_episode_ids') ? 'LEFT JOIN metadata_attachment_episode_ids i ON i.title_id=e.title_id AND i.provider_season=e.provider_season AND i.provider_episode=e.provider_episode' : ''}
         ${exists(store, 'metadata_attachment_baselines') ? 'LEFT JOIN metadata_attachment_baselines b ON b.title_id=e.title_id AND b.provider_season=e.provider_season AND b.provider_episode=e.provider_episode' : ''}
         WHERE e.title_id=?`,
        titleId,
      )
    : []

/** Every reviewed decision of this title across all generations, sorted by coordinate. */
export function effectiveDecisions(store: Store, titleId: string): EffectiveDecision[] {
  const result: EffectiveDecision[] = originalRows(store, titleId).map((r) => ({
    season: r.provider_season,
    episode: r.provider_episode,
    savedName: r.provider_name,
    episodeId: r.episode_id ?? null,
    generation: 0,
    providerEpisodeId: r.recorded_id ?? r.baseline_id ?? null,
    idSource: r.recorded_id != null ? 'recorded' : r.baseline_id != null ? 'baseline' : null,
    nativeSeason: r.native_season ?? null,
    nativeNumber: r.native_number ?? null,
  }))
  if (exists(store, 'metadata_attachment_extension_episodes'))
    for (const r of store.all(
      'SELECT * FROM metadata_attachment_extension_episodes WHERE title_id=?',
      titleId,
    ))
      result.push({
        season: r.provider_season,
        episode: r.provider_episode,
        savedName: r.provider_name,
        episodeId: r.episode_id ?? null,
        generation: r.generation,
        providerEpisodeId: r.provider_episode_id,
        idSource: 'recorded',
        nativeSeason: r.native_season ?? null,
        nativeNumber: r.native_number ?? null,
      })
  return result.sort((a, b) => a.season - b.season || a.episode - b.episode)
}

/** The extension-generation decision for one coordinate, if any (originals are read separately). */
export function extensionDecision(store: Store, titleId: string, season: number, episode: number) {
  if (!exists(store, 'metadata_attachment_extension_episodes')) return null
  return (
    store.one(
      'SELECT episode_id FROM metadata_attachment_extension_episodes WHERE title_id=? AND provider_season=? AND provider_episode=?',
      titleId,
      season,
      episode,
    ) ?? null
  )
}

export type GenerationRow = {
  generation: number
  changeId: string
  at: number
  actorName: string | null
  evidence: string
  linked: number
  unlinked: number
  renamed: number
  baselined: boolean
}
/** Extension generations, oldest first. Bounded by the caller with `limit` (newest kept). */
export function generations(store: Store, titleId: string, limit?: number): GenerationRow[] {
  if (!exists(store, 'metadata_attachment_generations')) return []
  const rows = store.all(
    `SELECT g.*,p.name actor_name FROM metadata_attachment_generations g LEFT JOIN profiles p ON p.id=g.actor_id
     WHERE g.title_id=? ORDER BY g.generation DESC LIMIT ?`,
    titleId,
    limit ?? -1,
  )
  return rows.reverse().map((g) => ({
    generation: g.generation,
    changeId: g.change_id,
    at: g.at,
    actorName: g.actor_name ?? null,
    evidence: g.evidence,
    linked: g.linked,
    unlinked: g.unlinked,
    renamed: g.renamed,
    baselined: !!g.baselined,
  }))
}
export function latestGeneration(store: Store, titleId: string) {
  if (!exists(store, 'metadata_attachment_generations')) return 0
  return Number(
    store.one(
      'SELECT COALESCE(MAX(generation),0) n FROM metadata_attachment_generations WHERE title_id=?',
      titleId,
    )!.n,
  )
}

/**
 * Binds a review to the exact chain of reviewed generations: the original
 * attachment change and every extension change, in order. Append-only tables
 * make this a complete description of the decision state.
 */
export function effectiveRevision(store: Store, titleId: string) {
  const original = exists(store, 'metadata_attachments')
    ? (store.one('SELECT change_id FROM metadata_attachments WHERE title_id=?', titleId)
        ?.change_id ?? null)
    : null
  const chain = exists(store, 'metadata_attachment_generations')
    ? store
        .all(
          'SELECT change_id FROM metadata_attachment_generations WHERE title_id=? ORDER BY generation',
          titleId,
        )
        .map((g) => g.change_id as string)
    : []
  return revisionOf(titleId, original, chain)
}
/** The revision of an explicit chain (used to record the revision a confirmation creates). */
export const revisionOf = (titleId: string, original: string | null, chain: string[]) =>
  digest(JSON.stringify(['metadata-attachment-effective-v1', titleId, original, chain])).slice(
    0,
    32,
  )

/** Cumulative counts across every generation. */
export function effectiveCounts(store: Store, titleId: string) {
  const decisions = effectiveDecisions(store, titleId)
  const linked = decisions.filter((d) => d.episodeId).length
  return {
    linked,
    unlinked: decisions.length - linked,
    generation: latestGeneration(store, titleId),
  }
}
