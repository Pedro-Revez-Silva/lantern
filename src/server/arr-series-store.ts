import { acquisitionPolicy } from './acquisition-policy.ts'
import { catalogueIdentity } from './catalogue-identities.ts'
import { id, type Row, type Store } from './store.ts'

export const SERIES_STATES = [
  'planned',
  'sending',
  'unknown',
  'failed',
  'mapping',
  'tracking',
  'downloading',
  'importing',
  'mismatch',
  'conflict',
  'removed',
  'nonconforming',
  'available',
] as const
export type SeriesState = (typeof SERIES_STATES)[number]
export const SERIES_PHASES = ['add', 'monitor', 'search', 'none'] as const
export type SeriesPhase = (typeof SERIES_PHASES)[number]

const ensured = new WeakSet<Store>()

export function ensureSeriesSchema(store: Store) {
  if (ensured.has(store)) return
  const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(',')
  store.db.exec(`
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
      phase TEXT NOT NULL CHECK(phase IN (${list(SERIES_PHASES)})),
      state TEXT NOT NULL CHECK(state IN (${list(SERIES_STATES)})),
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
  `)
  ensured.add(store)
}

export const seriesTablesExist = (store: Store) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='arr_series_submissions'")

export function seriesRoute(store: Store) {
  if (!seriesTablesExist(store)) return undefined
  return store.one("SELECT * FROM arr_series_routes WHERE kind='series' AND tier='standard'")
}

export function openSeriesSubmission(store: Store, titleId: string) {
  if (!seriesTablesExist(store)) return undefined
  return store.one(
    "SELECT * FROM arr_series_submissions WHERE title_id=? AND tier='standard' AND resolved_at IS NULL",
    titleId,
  )
}

export function seriesEvent(
  store: Store,
  submissionId: string,
  kind: string,
  message: string,
  details: Row = {},
) {
  store.run(
    'INSERT INTO arr_series_events (id,submission_id,kind,message,details,at) VALUES (?,?,?,?,?,?)',
    id(),
    submissionId,
    kind,
    message.slice(0, 1000),
    JSON.stringify(details),
    Date.now(),
  )
}

export function seriesPolicySignature(store: Store, titleId: string) {
  const title = store.one('SELECT * FROM titles WHERE id=?', titleId)
  return title ? acquisitionPolicy(store, title).signature : null
}

export function episodeProofCurrent(store: Store, row: Row, policy: string | null) {
  if (!row.file_id || !row.proof || !policy || row.proof_policy !== policy) return false
  const file = store.one('SELECT path,present,episode_id FROM files WHERE id=?', row.file_id)
  if (!file || !file.present || file.episode_id !== row.episode_id) return false
  try {
    return JSON.stringify(catalogueIdentity(file.path)) === row.proof
  } catch {
    return false
  }
}

export function recordedScopeCurrent(store: Store, submission: Row) {
  const seasons: number[] = JSON.parse(submission.scope)
  if (!seasons.length) return false
  const marks = seasons.map(() => '?').join(',')
  const native = store.all(
    `SELECT id,season,number FROM episodes WHERE title_id=? AND season IN (${marks}) ORDER BY season,number`,
    submission.title_id,
    ...seasons,
  )
  const recorded = store.all(
    'SELECT episode_id id,season,number FROM arr_series_episodes WHERE submission_id=? ORDER BY season,number',
    submission.id,
  )
  const summaries = store.all(
    `SELECT number,episode_count FROM title_seasons WHERE title_id=? AND number IN (${marks})`,
    submission.title_id,
    ...seasons,
  )
  return (
    JSON.stringify(native.map((e) => [e.id, e.season, e.number])) ===
      JSON.stringify(recorded.map((e) => [e.id, e.season, e.number])) &&
    seasons.every(
      (season) =>
        Number(summaries.find((s) => s.number === season)?.episode_count) ===
        recorded.filter((e) => e.season === season).length,
    )
  )
}

export function seriesProofCurrent(store: Store, submission: Row) {
  if (submission.state !== 'available' || !recordedScopeCurrent(store, submission)) return false
  const policy = seriesPolicySignature(store, submission.title_id)
  const rows = store.all('SELECT * FROM arr_series_episodes WHERE submission_id=?', submission.id)
  return rows.length > 0 && rows.every((row) => episodeProofCurrent(store, row, policy))
}
