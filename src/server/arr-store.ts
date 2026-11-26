import type { ArrSubmissionView } from '../lib/arr.ts'
import { acquisitionPolicy } from './acquisition-policy.ts'
import { catalogueIdentity } from './catalogue-identities.ts'
import { ensureRequestImportHoldsSchema } from './request-import-holds.ts'
import { id, type Row, type Store } from './store.ts'

const ensured = new WeakSet<Store>()

export const ARR_STATES = [
  'planned',
  'submitting',
  'unknown',
  'failed',
  'added',
  'adopted',
  'mismatch',
  'conflict',
  'removed',
  'searching',
  'downloading',
  'importing',
  'arr-imported',
  'nonconforming',
  'available',
] as const

export function ensureArrSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS arr_targets (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL CHECK(app IN ('radarr')),
      config_revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      version TEXT NOT NULL,
      facts TEXT NOT NULL,
      verified_by TEXT NOT NULL REFERENCES profiles(id),
      verified_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS arr_routes (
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
    CREATE TABLE IF NOT EXISTS arr_route_events (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      tier TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enabled','disabled')),
      target_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id),
      at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS arr_submissions (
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
      state TEXT NOT NULL CHECK(state IN (${ARR_STATES.map((s) => `'${s}'`).join(',')})),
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
    );
    CREATE UNIQUE INDEX IF NOT EXISTS arr_submissions_open ON arr_submissions(title_id,tier) WHERE resolved_at IS NULL;
    CREATE INDEX IF NOT EXISTS arr_submissions_title ON arr_submissions(title_id,created_at);
    CREATE TABLE IF NOT EXISTS arr_submission_events (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL REFERENCES arr_submissions(id),
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '{}',
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS arr_submission_events_submission ON arr_submission_events(submission_id,at);
  `)
  const columns = store.all('PRAGMA table_info(arr_submissions)').map((c) => c.name)
  if (!columns.includes('proof')) store.db.exec('ALTER TABLE arr_submissions ADD COLUMN proof TEXT')
  if (!columns.includes('proof_policy'))
    store.db.exec('ALTER TABLE arr_submissions ADD COLUMN proof_policy TEXT')
  ensured.add(store)
}

export const arrTablesExist = (store: Store) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='arr_submissions'")

export function submissionEvent(
  store: Store,
  submissionId: string,
  kind: string,
  message: string,
  details: Row = {},
) {
  store.run(
    'INSERT INTO arr_submission_events (id,submission_id,kind,message,details,at) VALUES (?,?,?,?,?,?)',
    id(),
    submissionId,
    kind,
    message.slice(0, 1000),
    JSON.stringify(details),
    Date.now(),
  )
}

export function openSubmission(store: Store, titleId: string) {
  if (!arrTablesExist(store)) return undefined
  return store.one(
    "SELECT * FROM arr_submissions WHERE title_id=? AND tier='standard' AND resolved_at IS NULL",
    titleId,
  )
}

export function routeRow(store: Store, kind: string, tier = 'standard') {
  if (!arrTablesExist(store)) return undefined
  return store.one('SELECT * FROM arr_routes WHERE kind=? AND tier=?', kind, tier)
}

export function submissionView(row: Row): ArrSubmissionView {
  return {
    id: row.id,
    titleId: row.title_id,
    targetId: row.target_id,
    state: row.state,
    message: row.message,
    progress: row.progress == null ? null : Math.round(row.progress * 100),
    arrId: row.arr_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at ?? null,
  }
}

export function activeNativeWork(
  store: Store,
  titleId: string,
  app: 'radarr' | 'sonarr' = 'radarr',
) {
  const words =
    app === 'sonarr' ? { item: 'series', name: 'Sonarr' } : { item: 'film', name: 'Radarr' }
  if (
    store.one(
      "SELECT 1 FROM download_jobs WHERE title_id=? AND state NOT IN ('failed','imported')",
      titleId,
    )
  )
    return `Lantern’s own downloader still tracks a download for this ${words.item}. Nothing was sent to ${words.name}.`
  if (
    store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_upgrade_policies'",
    ) &&
    store.one(
      "SELECT 1 FROM acquisition_upgrade_policies WHERE title_id=? AND state='active'",
      titleId,
    )
  )
    return `An upgrade policy is active for this ${words.item}. Nothing was sent to ${words.name}.`
  return null
}

export function proofCurrent(store: Store, row: Row) {
  if (row.state !== 'available' || !row.file_id || !row.proof || !row.proof_policy) return false
  const title = store.one('SELECT * FROM titles WHERE id=?', row.title_id)
  if (!title || acquisitionPolicy(store, title).signature !== row.proof_policy) return false
  const file = store.one('SELECT path,present,title_id FROM files WHERE id=?', row.file_id)
  if (!file || !file.present || file.title_id !== row.title_id) return false
  try {
    return JSON.stringify(catalogueIdentity(file.path)) === row.proof
  } catch {
    return false
  }
}

export function fourKIntent(store: Store, titleId: string) {
  ensureRequestImportHoldsSchema(store)
  return !!store.one(
    `SELECT 1 FROM request_import_holds h JOIN interests i ON i.id=h.interest_id
     WHERE i.title_id=? AND i.withdrawn=0 AND h.allowed_at IS NOT NULL AND h.requested_at=i.requested_at AND h.quality<>'standard'`,
    titleId,
  )
}

export function metadataLanguage(store: Store, titleId: string) {
  const row = store.one('SELECT details FROM title_metadata WHERE title_id=?', titleId)
  try {
    return row ? String(JSON.parse(row.details).originalLanguage ?? '') : ''
  } catch {
    return ''
  }
}

export function tmdbOf(title: Row) {
  try {
    const value = Number(JSON.parse(title.external_ids).tmdb)
    return Number.isSafeInteger(value) && value > 0 ? value : null
  } catch {
    return null
  }
}
