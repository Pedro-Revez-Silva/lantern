/**
 * Storage-version helpers for reviewed episode ranges
 * (docs/combined-episode-segments.md, "Storage").
 *
 * `LEGACY_V1` is the exact `sqlite_master` text the two-range releases stored
 * for `episode_file_segments`, its index and its append-only triggers
 * (`CHECK(ordinal IN (1,2))`). It was captured from a database populated by the
 * unmodified two-range code through the production handler.
 *
 * `toLegacyV1` turns a database populated by the CURRENT production flow
 * (registrations, receipts, ranges, grants, positions, viewing associations,
 * history) back into that exact legacy table shape without changing any row,
 * rowid or child. Tests then upgrade it with the production code. It never
 * updates or deletes a segment row (the copy is moved through a temporary
 * table with foreign key enforcement off, inside one transaction).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { Store } from '../../src/server/store.ts'
import { handleRequest } from '../../src/server/http.ts'

export const LEGACY_V1 = {
  'table:episode_file_segments': `CREATE TABLE episode_file_segments (
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL REFERENCES combined_episode_sets(id),
      ordinal INTEGER NOT NULL CHECK(ordinal IN (1,2)),
      title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      first_frame INTEGER NOT NULL CHECK(first_frame>=0),
      end_frame INTEGER NOT NULL CHECK(end_frame>first_frame),
      requested_start REAL NOT NULL, requested_end REAL NOT NULL,
      episode_snapshot TEXT NOT NULL,
      UNIQUE(set_id,ordinal), UNIQUE(set_id,episode_id)
    )`,
  'index:episode_file_segments_episode':
    'CREATE INDEX episode_file_segments_episode ON episode_file_segments(episode_id)',
  'trigger:episode_file_segments_no_delete': `CREATE TRIGGER episode_file_segments_no_delete BEFORE DELETE ON episode_file_segments
      BEGIN SELECT RAISE(ABORT,'Reviewed episode ranges are immutable.'); END`,
  'trigger:episode_file_segments_no_update': `CREATE TRIGGER episode_file_segments_no_update BEFORE UPDATE ON episode_file_segments
      BEGIN SELECT RAISE(ABORT,'Reviewed episode ranges are immutable.'); END`,
} as const
const COLUMNS =
  'id,set_id,ordinal,title_id,episode_id,first_frame,end_frame,requested_start,requested_end,episode_snapshot'

type Db = Pick<DatabaseSync, 'prepare'>
/** `sqlite_master` objects of the segment table, keyed `type:name`. */
export function segmentObjects(db: Db) {
  return Object.fromEntries(
    db
      .prepare(
        "SELECT type,name,sql FROM sqlite_master WHERE tbl_name='episode_file_segments' AND sql IS NOT NULL ORDER BY type,name",
      )
      .all()
      .map((r) => [`${r.type}:${r.name}`, String(r.sql)]),
  )
}

/** Rewrites the (populated) segment table into the exact legacy v1 shape. */
export function toLegacyV1(database: string) {
  const db = new DatabaseSync(database)
  try {
    db.exec('PRAGMA foreign_keys=OFF')
    db.exec('BEGIN IMMEDIATE')
    try {
      const before = db
        .prepare(`SELECT rowid,${COLUMNS} FROM episode_file_segments ORDER BY rowid`)
        .all()
      db.exec(
        `CREATE TEMP TABLE legacy_segments AS SELECT rowid rid,${COLUMNS} FROM episode_file_segments`,
      )
      db.exec('DROP TABLE episode_file_segments')
      db.exec(LEGACY_V1['table:episode_file_segments'])
      db.exec(
        `INSERT INTO episode_file_segments (rowid,${COLUMNS}) SELECT rid,${COLUMNS} FROM legacy_segments ORDER BY rid`,
      )
      for (const key of [
        'index:episode_file_segments_episode',
        'trigger:episode_file_segments_no_delete',
        'trigger:episode_file_segments_no_update',
      ] as const)
        db.exec(LEGACY_V1[key])
      db.exec('DROP TABLE legacy_segments')
      assert.deepEqual(
        db.prepare(`SELECT rowid,${COLUMNS} FROM episode_file_segments ORDER BY rowid`).all(),
        before,
      )
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    assert.deepEqual(segmentObjects(db), LEGACY_V1)
  } finally {
    db.close()
  }
}

const sha = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? String(v) : v)))
    .digest('hex')
/**
 * Every table's rows (with rowid) and every schema object of a database, as
 * small digests: `tables[name] = { rows, digest }`, `schema['type:name'] = sql`.
 */
export function databaseState(db: Db) {
  const tables: Record<string, { rows: number; digest: string }> = {}
  for (const { name } of db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[]) {
    let rows: unknown[]
    try {
      rows = db.prepare(`SELECT rowid AS _rowid,* FROM "${name}" ORDER BY rowid`).all()
    } catch {
      rows = db
        .prepare(`SELECT * FROM "${name}"`)
        .all()
        .map((r) => JSON.stringify(r))
        .sort()
    }
    tables[name] = { rows: rows.length, digest: sha(rows) }
  }
  const schema = Object.fromEntries(
    db
      .prepare('SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name')
      .all()
      .map((r) => [`${r.type}:${r.name}`, String(r.sql)]),
  )
  return { tables, schema }
}
export type DatabaseState = ReturnType<typeof databaseState>
/** Names of tables whose rows differ, and schema objects that differ, between two states. */
export function stateChanges(a: DatabaseState, b: DatabaseState) {
  const names = (x: Record<string, unknown>, y: Record<string, unknown>) =>
    [...new Set([...Object.keys(x), ...Object.keys(y)])]
      .filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k]))
      .sort()
  return { tables: names(a.tables, b.tables), schema: names(a.schema, b.schema) }
}
export const fileState = (database: string) => {
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    return databaseState(db)
  } finally {
    db.close()
  }
}

/** The production handler on any store, as the fixture's device. */
export function requester(store: Store, raw: string) {
  const request = async (method: string, path: string, body?: unknown, headers = {}) => {
    const response = await handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
    const type = response.headers.get('Content-Type') ?? ''
    const data = type.includes('json') ? await response.json() : null
    return { status: response.status, data }
  }
  const json = async <T>(method: string, path: string, body?: unknown, status = 200) => {
    const result = await request(method, path, body)
    assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.data)}`)
    return result.data as T
  }
  return { request, json }
}
