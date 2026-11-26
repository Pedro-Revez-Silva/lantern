/**
 * Read-only recording availability and archive references. No app imports or
 * schema writes: the offline backup/recovery CLI shares this exact definition.
 * A missing row/table means available; only an explicit purged row drops refs.
 */
import type { DatabaseSync } from 'node:sqlite'

export type RecordingMediaState = 'available' | 'hidden' | 'purged'
export type UnavailableRecordingMedia = { id: string; state: 'hidden' | 'purged' }

export const LEGACY_RECORDING_REFERENCES_SQL =
  'SELECT asset hash FROM dvr_fragments UNION SELECT init_asset FROM dvr_fragments WHERE init_asset IS NOT NULL UNION SELECT key_asset FROM dvr_fragments WHERE key_asset IS NOT NULL ORDER BY hash'

/** Partial-index predicate shared with Store's startup DDL, never run as a scan. */
export const INVALID_RECORDING_REFERENCE_SQL = `
  typeof(asset)<>'text' OR length(asset)<>64 OR asset GLOB '*[^0-9a-f]*'
  OR (init_asset IS NOT NULL AND (typeof(init_asset)<>'text' OR length(init_asset)<>64 OR init_asset GLOB '*[^0-9a-f]*'))
  OR (key_asset IS NOT NULL AND (typeof(key_asset)<>'text' OR length(key_asset)<>64 OR key_asset GLOB '*[^0-9a-f]*'))`

function referenceSql(mediaTable: boolean, excluding = 0) {
  const omitted = excluding
    ? `t.recording_id IN (${Array.from({ length: excluding }, () => '?').join(',')})`
    : ''
  const purged = mediaTable
    ? "EXISTS (SELECT 1 FROM dvr_recording_media m WHERE m.recording_id=t.recording_id AND m.state='purged')"
    : ''
  const predicate = [omitted, purged].filter(Boolean).join(' OR ')
  return `
  WITH live AS (
    SELECT f.* FROM dvr_fragments f ${
      predicate
        ? `WHERE NOT EXISTS (SELECT 1 FROM dvr_tracks t WHERE t.id=f.track_id AND (${predicate}))`
        : ''
    }
  )
  SELECT asset hash FROM live
  UNION SELECT init_asset FROM live WHERE init_asset IS NOT NULL
  UNION SELECT key_asset FROM live WHERE key_asset IS NOT NULL ORDER BY hash`
}

export const EFFECTIVE_RECORDING_REFERENCES_SQL = referenceSql(true)

function readHashes(db: DatabaseSync, sql: string, bindings: string[] = []) {
  return db
    .prepare(sql)
    .all(...bindings)
    .map((row) => {
      if (typeof row.hash !== 'string' || !/^[a-f0-9]{64}$/.test(row.hash))
        throw new Error('An archive reference is invalid.')
      return row.hash
    })
}

function hasMediaTable(db: DatabaseSync) {
  // Do not cache absence/presence: a caller's transaction can create then roll
  // back a schema. Each read must describe the database it actually observes.
  const row = db.prepare("SELECT type FROM sqlite_master WHERE name='dvr_recording_media'").get()
  if (row && row.type !== 'table') throw new Error('Recording media availability is invalid.')
  return !!row
}
const validState = (value: unknown): value is RecordingMediaState =>
  value === 'available' || value === 'hidden' || value === 'purged'

/** Cheap per-viewer/per-pull check; no scan of unrelated recording history. */
export function recordingMediaState(db: DatabaseSync, recording: string): RecordingMediaState {
  if (!hasMediaTable(db)) return 'available'
  const rows = db
    .prepare('SELECT state FROM dvr_recording_media WHERE recording_id=? LIMIT 2')
    .all(recording)
  if (!rows.length) return 'available'
  if (rows.length !== 1 || !validState(rows[0].state))
    throw new Error('Recording media availability is invalid.')
  return rows[0].state
}

export function recordingArchiveReferences(db: DatabaseSync): {
  hashes: string[]
  unavailableRecordings: UnavailableRecordingMedia[]
} {
  const present = hasMediaTable(db)
  const unavailableRecordings = availabilityRows(db, present)
  const hashes = readHashes(
    db,
    present ? EFFECTIVE_RECORDING_REFERENCES_SQL : LEGACY_RECORDING_REFERENCES_SQL,
  )
  return { hashes, unavailableRecordings }
}

function availabilityRows(db: DatabaseSync, present: boolean) {
  const unavailableRecordings: UnavailableRecordingMedia[] = []
  if (present) {
    const rows = db
      .prepare(
        `SELECT m.recording_id id,m.state,r.id existing
      FROM dvr_recording_media m LEFT JOIN dvr_recordings r ON r.id=m.recording_id
      ORDER BY m.recording_id`,
      )
      .all()
    const seen = new Set<string>()
    for (const row of rows) {
      if (
        typeof row.id !== 'string' ||
        !row.id ||
        row.existing !== row.id ||
        seen.has(row.id) ||
        !validState(row.state)
      )
        throw new Error('Recording media availability is invalid.')
      seen.add(row.id)
      if (row.state !== 'available') unavailableRecordings.push({ id: row.id, state: row.state })
    }
  }
  return unavailableRecordings
}

/**
 * Read-only graph for a reviewed purge, using the exact backup reference rule.
 * This is evidence, not permission: the consumer must hold each recording and
 * candidate asset, re-read this graph inside its publication barrier, and
 * exclude publishers still holding an asset pin. No rows are edited to model
 * the proposed result. Hidden recordings and all three asset roles count.
 */
export function recordingArchivePurgeGraph(db: DatabaseSync, recordings: readonly string[]) {
  validatePurgeSelection(recordings)
  return readSnapshot(db, () => purgeGraph(db, recordings))
}

function validatePurgeSelection(recordings: readonly string[]) {
  if (
    !Array.isArray(recordings) ||
    recordings.length < 1 ||
    recordings.length > 8 ||
    recordings.some((id) => typeof id !== 'string' || id.length < 1 || id.length > 200) ||
    new Set(recordings).size !== recordings.length
  )
    throw new Error('Invalid recording purge selection.')
}

function readSnapshot<T>(db: DatabaseSync, read: () => T): T {
  // Multiple SELECTs must describe one WAL snapshot, including when another
  // server publishes a fragment between them. Reuse a caller's transaction;
  // otherwise open and end a read transaction without writing any rows.
  if (db.isTransaction) return read()
  db.exec('BEGIN')
  try {
    return read()
  } finally {
    db.exec('ROLLBACK')
  }
}

function purgeGraph(db: DatabaseSync, recordings: readonly string[]) {
  const selected = [...recordings].sort(),
    targetHashes = selectedHashes(db, selected)
  // Validate the whole current availability graph first, including unknown or
  // orphaned availability rows. Unjoined fragments remain protective below.
  recordingArchiveReferences(db)
  const retainedHashes = readHashes(db, referenceSql(hasMediaTable(db), selected.length), selected),
    retained = new Set(retainedHashes)
  return {
    targetHashes,
    retainedHashes,
    exclusiveHashes: targetHashes.filter((hash) => !retained.has(hash)),
    sharedHashes: targetHashes.filter((hash) => retained.has(hash)),
  }
}

function selectedHashes(db: DatabaseSync, selected: readonly string[]) {
  const slots = selected.map(() => '?').join(',')
  if (
    db.prepare(`SELECT id FROM dvr_recordings WHERE id IN (${slots})`).all(...selected).length !==
    selected.length
  )
    throw new Error('Recording purge selection is unavailable.')
  return readHashes(
    db,
    `WITH chosen AS (SELECT f.* FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id
      WHERE t.recording_id IN (${slots}))
     SELECT asset hash FROM chosen
     UNION SELECT init_asset FROM chosen WHERE init_asset IS NOT NULL
     UNION SELECT key_asset FROM chosen WHERE key_asset IS NOT NULL ORDER BY hash`,
    [...selected],
  )
}

/**
 * The purge permission graph needs only the selected recordings' hashes, not
 * every retained hash in the archive. Use startup-built covering indexes for
 * each role. A composite seek skips all duplicate fragments of a track (such
 * as a shared init/key), so proving exclusivity does not walk its whole history.
 * The full backup graph above keeps its existing all-archive reference contract.
 * Missing indexes refuse; a request never builds them or silently scans instead.
 */
export function recordingArchivePurgeCandidates(db: DatabaseSync, recordings: readonly string[]) {
  validatePurgeSelection(recordings)
  return readSnapshot(db, () => {
    const selected = [...recordings].sort(),
      targetHashes = selectedHashes(db, selected),
      omitted = new Set(selected),
      purged = new Set(
        availabilityRows(db, hasMediaTable(db))
          .filter((r) => r.state === 'purged')
          .map((r) => r.id),
      ),
      owner = db.prepare('SELECT recording_id FROM dvr_tracks WHERE id=?'),
      retained = new Map<string, boolean>()
    const invalid = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type='index' AND name='dvr_fragment_invalid_reference'",
        )
        .get(),
      predicate =
        typeof invalid?.sql === 'string' ? /\bWHERE\b([\s\S]+)$/i.exec(invalid.sql)?.[1] : null,
      normalize = (value: string) => value.replace(/\s+/g, ' ').trim(),
      invalidColumns = db.prepare('PRAGMA index_info(dvr_fragment_invalid_reference)').all()
    if (
      !predicate ||
      normalize(predicate) !== normalize(INVALID_RECORDING_REFERENCE_SQL) ||
      invalidColumns.length !== 1 ||
      invalidColumns[0].name !== 'track_id'
    )
      throw new Error(
        'Recording purge lookup indexes are unavailable. Restart Lantern before reviewing removal.',
      )
    const firstInvalid =
        db.prepare(`SELECT track_id FROM dvr_fragments INDEXED BY dvr_fragment_invalid_reference
      WHERE ${INVALID_RECORDING_REFERENCE_SQL} ORDER BY track_id LIMIT 1`),
      nextInvalid =
        db.prepare(`SELECT track_id FROM dvr_fragments INDEXED BY dvr_fragment_invalid_reference
      WHERE (${INVALID_RECORDING_REFERENCE_SQL}) AND track_id>? ORDER BY track_id LIMIT 1`)
    let invalidRow = firstInvalid.get()
    while (invalidRow) {
      const track = invalidRow.track_id
      if (typeof track !== 'string') throw new Error('An archive reference is invalid.')
      const recording = owner.get(track)?.recording_id
      // Match backup references: malformed data of an explicitly purged other
      // recording is excluded, but broken membership remains protective.
      if (typeof recording !== 'string' || !purged.has(recording))
        throw new Error('An archive reference is invalid.')
      invalidRow = nextInvalid.get(track)
    }
    const roles = [
      ['asset', 'dvr_fragment_asset'],
      ['init_asset', 'dvr_fragment_init'],
      ['key_asset', 'dvr_fragment_key'],
    ].map(([column, index]) => {
      const columns = db
        .prepare(`PRAGMA index_info(${index})`)
        .all()
        .map((r) => r.name)
      if (columns.length !== 2 || columns[0] !== column || columns[1] !== 'track_id')
        throw new Error(
          'Recording purge lookup indexes are unavailable. Restart Lantern before reviewing removal.',
        )
      return {
        first: db.prepare(`SELECT track_id FROM dvr_fragments INDEXED BY ${index}
        WHERE ${column} IS NOT NULL AND ${column}=? ORDER BY track_id LIMIT 1`),
        next: db.prepare(`SELECT track_id FROM dvr_fragments INDEXED BY ${index}
        WHERE ${column} IS NOT NULL AND ${column}=? AND track_id>? ORDER BY track_id LIMIT 1`),
      }
    })
    const protects = (track: unknown) => {
      // Broken legacy membership remains protective, including missing tracks.
      if (typeof track !== 'string') return true
      if (!retained.has(track)) {
        const recording = owner.get(track)?.recording_id
        retained.set(
          track,
          typeof recording !== 'string' || (!omitted.has(recording) && !purged.has(recording)),
        )
      }
      return retained.get(track)!
    }
    const sharedHashes = targetHashes.filter((hash) =>
      roles.some(({ first, next }) => {
        let row = first.get(hash)
        while (row) {
          if (protects(row.track_id)) return true
          row = next.get(hash, row.track_id)
        }
        return false
      }),
    )
    const shared = new Set(sharedHashes)
    return {
      targetHashes,
      sharedHashes,
      exclusiveHashes: targetHashes.filter((hash) => !shared.has(hash)),
    }
  })
}
