/**
 * Effective default source after a reviewed upgrade, and the source-specific
 * resume associations that keep every former position where it was.
 *
 * Without a promotion row nothing here changes any ordering or resume rule:
 * the default stays the first available file in catalogue order (`rowid`).
 * A promotion moves its upgraded file to the front of its own item only.
 * Former files, labels, progress and history rows are never rewritten; the
 * association table only records, at promotion time, which file an older
 * version-unaware position already belonged to (the former default).
 *
 * This module depends on the store alone so domain.ts and media-versions.ts
 * can import it without a cycle. See docs/acquisition-upgrades.md.
 */
import { fileVersionKey } from '../lib/combined-episodes.ts'
import { fail, type Row, type Store } from './store.ts'

export const UPGRADE_DEFAULTS_SCHEMA = `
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
`
const present = new WeakSet<Store>()
/** Whether promotions can exist; only a committed table is remembered. */
function hasPromotions(store: Store) {
  if (present.has(store)) return true
  const found = !!store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_default_promotions'",
  )
  if (found && !store.db.isTransaction) present.add(store)
  return found
}
/** Initialize outside a caller transaction; a rolled-back creation is never memoized. */
export function ensureUpgradeDefaultsSchema(store: Store) {
  if (present.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Upgrade defaults must be initialized before this transaction.')
  store.db.exec(UPGRADE_DEFAULTS_SCHEMA)
  present.add(store)
}

export type Promotion = {
  id: string
  title_id: string
  episode_id: string | null
  item_id: string
  from_version_key: string | null
  from_file_id: string | null
  to_file_id: string
  boundary_order: number
  provider_edition: string | null
  attempt_id: string
  at: number
}
/** Promotions of one title, newest first. Empty without the table. */
export function promotionsFor(store: Store, titleId: string): Promotion[] {
  if (!hasPromotions(store)) return []
  return store.all<Promotion>(
    'SELECT * FROM media_default_promotions WHERE title_id=? ORDER BY at DESC,rowid DESC',
    titleId,
  )
}
const itemOf = (p: Promotion, episodeId: string | null) => (p.episode_id ?? null) === episodeId

/**
 * Stable reorder: the newest promotion whose upgraded file is still in `list`
 * goes first for this item; everything else keeps catalogue order. With no
 * promotion the list is returned as is.
 */
export function preferUpgraded<T>(
  promotions: Promotion[],
  episodeId: string | null,
  list: T[],
  fileIdOf: (entry: T) => string | null,
): T[] {
  for (const p of promotions) {
    if (!itemOf(p, episodeId)) continue
    const index = list.findIndex((entry) => fileIdOf(entry) === p.to_file_id)
    if (index < 0) continue
    if (index === 0) return list
    return [list[index], ...list.slice(0, index), ...list.slice(index + 1)]
  }
  return list
}

export type UpgradeResume = {
  /** Version key a version-unaware position belongs to, when it predates a promotion. */
  legacyKey: string | null
  /**
   * Remembered sources that no longer hold the profile's selection: the former
   * default when the profile had finished it (or never moved from 0) before the
   * promotion. Positions themselves are unchanged and stay on that source.
   */
  released: Set<string>
}
/**
 * Resume attribution for one profile and item after promotions. `state` is
 * media-versions' resumeState: the ordinary row, the per-source rows (with
 * `key`, `progress_order`, `position`, `completed`) and the legacy flag.
 */
export function upgradeResume(
  store: Store,
  profileId: string,
  titleId: string,
  itemId: string,
  state: { ordinary?: Row; rows: Row[]; legacy: boolean },
): UpgradeResume {
  const none: UpgradeResume = { legacyKey: null, released: new Set() }
  if (!hasPromotions(store)) return none
  const promotions = store.all<Promotion>(
    'SELECT * FROM media_default_promotions WHERE title_id=? AND item_id=? ORDER BY at,rowid',
    titleId,
    itemId,
  )
  if (!promotions.length) return none
  const released = new Set<string>()
  let legacyKey: string | null = null
  if (state.legacy && state.ordinary) {
    // Exact former association recorded at promotion time: the ordinary row
    // must be the very write that existed then (same global activity order).
    const association = store.one(
      `SELECT a.file_id FROM media_default_resume_associations a JOIN media_default_promotions p ON p.id=a.promotion_id
       WHERE a.profile_id=? AND a.item_id=? AND a.title_id=? AND a.activity_order=? ORDER BY p.at,p.rowid LIMIT 1`,
      profileId,
      itemId,
      titleId,
      Number(state.ordinary.activity_order),
    )
    if (association) {
      legacyKey = fileVersionKey(association.file_id)
      if (state.ordinary.completed || !(Number(state.ordinary.position) > 0))
        released.add(legacyKey)
    }
  }
  for (const p of promotions) {
    if (!p.from_version_key) continue
    const row = state.rows.find((r) => r.key === p.from_version_key)
    if (row && row.progress_order <= p.boundary_order && (row.completed || !(row.position > 0)))
      released.add(p.from_version_key)
  }
  return { legacyKey, released }
}

/**
 * The whole file a profile effectively starts for one promoted item: its
 * remembered, still-available, unreleased file, else the upgraded default.
 * Returns undefined when the item has no promotion (callers keep their order).
 * Version-unaware clients read this through `Title.fileId`/`Episode.fileId`.
 */
export function effectiveUpgradedFile(
  store: Store,
  profileId: string,
  titleId: string,
  itemId: string,
  ordered: Row[],
): Row | undefined {
  if (!ordered.length || !hasPromotions(store)) return undefined
  if (
    !store.one(
      'SELECT 1 FROM media_default_promotions WHERE title_id=? AND item_id=? LIMIT 1',
      titleId,
      itemId,
    )
  )
    return undefined
  const ordinary = store.one(
    'SELECT position,completed,activity_order FROM progress WHERE profile_id=? AND item_id=? AND title_id=?',
    profileId,
    itemId,
    titleId,
  )
  const rows: Row[] = store
    .all(
      'SELECT file_id,position,completed,progress_order FROM media_version_progress WHERE profile_id=? AND item_id=? AND title_id=? ORDER BY progress_order,rowid',
      profileId,
      itemId,
      titleId,
    )
    .map((r) => ({ ...r, key: fileVersionKey(r.file_id) }))
  const segments = store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='episode_segment_progress'",
  )
    ? store.one(
        'SELECT MAX(progress_order) n FROM episode_segment_progress WHERE profile_id=? AND item_id=? AND title_id=?',
        profileId,
        itemId,
        titleId,
      )
    : undefined
  rows.sort((a, b) => b.progress_order - a.progress_order)
  const latest = rows[0]
  const newest = Math.max(latest?.progress_order ?? -1, Number(segments?.n ?? -1))
  const legacy = !!ordinary && Number(ordinary.activity_order) > newest
  // A reviewed range as the newest source is chosen by version-aware clients only.
  if (!legacy && Number(segments?.n ?? -1) > (latest?.progress_order ?? -1)) return ordered[0]
  const resume = upgradeResume(store, profileId, titleId, itemId, {
    ordinary,
    rows,
    legacy,
  })
  const key = legacy ? resume.legacyKey : latest?.key
  if (!key || resume.released.has(key)) return ordered[0]
  return ordered.find((f) => fileVersionKey(f.id) === key) ?? ordered[0]
}

/** Older clients' bare progress cannot name a source once an upgrade changed the default. */
export function upgradeManagedItem(store: Store, titleId: string, itemId: string) {
  if (!hasPromotions(store)) return false
  return !!store.one(
    'SELECT 1 FROM media_default_promotions WHERE title_id=? AND item_id=? LIMIT 1',
    titleId,
    itemId,
  )
}
export const UPGRADE_PROGRESS_REFUSAL =
  'This item’s default version changed after a reviewed upgrade, so this app cannot say which version it played. Update Lantern on this device to save progress; your saved places on each version are unchanged.'

// ------------------------------------------------------------ destinations

/**
 * Server-owned child destination of one upgrade download, chosen and bound
 * before the add. Rows are immutable; ordinary jobs have none and keep the
 * configured client root exactly as before.
 */
export const UPGRADE_DESTINATION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS acquisition_upgrade_destinations (
    job_id TEXT PRIMARY KEY REFERENCES download_jobs(id), attempt_id TEXT NOT NULL,
    relative TEXT NOT NULL UNIQUE, client_path TEXT NOT NULL, local_path TEXT NOT NULL,
    device TEXT NOT NULL, inode TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS acquisition_upgrade_destinations_no_update BEFORE UPDATE ON acquisition_upgrade_destinations
    BEGIN SELECT RAISE(ABORT,'Upgrade destinations are immutable.'); END;
  CREATE TRIGGER IF NOT EXISTS acquisition_upgrade_destinations_no_delete BEFORE DELETE ON acquisition_upgrade_destinations
    BEGIN SELECT RAISE(ABORT,'Upgrade destinations are immutable.'); END;
`
const destinations = new WeakSet<Store>()
function hasDestinations(store: Store) {
  if (destinations.has(store)) return true
  const found = !!store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_upgrade_destinations'",
  )
  if (found && !store.db.isTransaction) destinations.add(store)
  return found
}
export type UpgradeDestination = {
  job_id: string
  attempt_id: string
  relative: string
  client_path: string
  local_path: string
  device: string
  inode: string
}
/** The bound destination of an upgrade job, or null for every ordinary job. */
export function upgradeDestination(store: Store, jobId: string): UpgradeDestination | null {
  if (!hasDestinations(store)) return null
  return (
    store.one<UpgradeDestination>(
      'SELECT * FROM acquisition_upgrade_destinations WHERE job_id=?',
      jobId,
    ) ?? null
  )
}
export const UPGRADE_JOB_IMPORT =
  'This download belongs to a reviewed upgrade. It is validated and imported only by that upgrade.'

/** A definitive refusal ends local tracking, while its payload/identity stay retained. */
export function refusedUpgradeJob(store: Store, jobId: string): string | null {
  if (
    !store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_upgrade_attempts'",
    )
  )
    return null
  return (
    store.one(
      "SELECT message FROM acquisition_upgrade_attempts WHERE job_id=? AND state='refused' LIMIT 1",
      jobId,
    )?.message ?? null
  )
}
