/**
 * Reviewed absolute-number and calendar-date source aliases.
 *
 * One alias maps ONE coordinate (`absolute` 0–9999 or a strict ISO `date`) of
 * ONE reviewed series source to ONE existing native episode of that series, or
 * records an explicit do-not-match. There is no default: even a source whose
 * rule is "native numbering" never interprets an absolute number or a date
 * without such an alias, and a source in review mode matches nothing.
 *
 *  - `episode_coordinate_aliases`: the current alias per source/scheme/value.
 *    One source never maps two explicit coordinates (of any scheme, including
 *    the legacy `episode_aliases`) to the same native episode.
 *  - `episode_coordinate_previews`: expiring reviews. Nothing changes until
 *    the same administrator confirms the exact review (digest).
 *  - `episode_coordinate_changes`: append-only audit (triggers refuse UPDATE
 *    and DELETE).
 *  - `file_episode_coordinates`: the exact source coordinate a file was bound
 *    by, next to its `file_episode_sources` row (whose numeric source
 *    season/episode stay NULL rather than invented).
 *
 * Confirming rotates the source revision, so the matching signature of every
 * acquisition policy for the series changes and older search results,
 * dispatch reviews, imports and in-flight library scans of that source are
 * refused as stale. Existing file bindings, ids, history and provenance are
 * never rewritten. See docs/source-coordinate-aliases.md.
 */
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  SOURCE_COORDINATE_KINDS,
  SOURCE_COORDINATE_LIMITS as LIMITS,
  canonicalCoordinate,
  coordinateLabel,
  type CoordinateAlias,
  type CoordinateAliasState,
  type CoordinateHistoryEntry,
  type CoordinatePreview,
  type CoordinateReceipt,
  type SourceCoordinate,
  type SourceCoordinateKind,
} from '../lib/source-coordinates.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { requireManager, titleRow } from './domain.ts'

const PREVIEW_MS = LIMITS.previewMinutes * 60000
const REPLAY_MS = LIMITS.replayHours * 3600000

const ensured = new WeakSet<Store>()
/** Idempotent; side tables only. Never changes existing rows. */
export function ensureCoordinateSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS episode_coordinate_aliases (
      source_id TEXT NOT NULL REFERENCES series_sources(id),
      scheme TEXT NOT NULL CHECK(scheme IN ('absolute','date')),
      coordinate TEXT NOT NULL,
      episode_id TEXT REFERENCES episodes(id),
      evidence TEXT NOT NULL,
      change_id TEXT NOT NULL,
      actor_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(source_id,scheme,coordinate)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS episode_coordinate_aliases_target
      ON episode_coordinate_aliases(source_id,episode_id) WHERE episode_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS episode_coordinate_changes (
      id TEXT PRIMARY KEY,
      title_id TEXT NOT NULL, source_id TEXT NOT NULL,
      scheme TEXT NOT NULL, coordinate TEXT NOT NULL,
      from_state TEXT NOT NULL CHECK(from_state IN ('none','blocked','mapped')), from_episode_id TEXT,
      to_state TEXT NOT NULL CHECK(to_state IN ('blocked','mapped')), to_episode_id TEXT,
      base_revision TEXT NOT NULL, revision TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, preview_id TEXT NOT NULL UNIQUE,
      evidence TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS episode_coordinate_changes_title ON episode_coordinate_changes(title_id,at);
    CREATE TRIGGER IF NOT EXISTS episode_coordinate_changes_no_update BEFORE UPDATE ON episode_coordinate_changes
      BEGIN SELECT RAISE(ABORT,'Source coordinate alias changes are append-only.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_coordinate_changes_no_delete BEFORE DELETE ON episode_coordinate_changes
      BEGIN SELECT RAISE(ABORT,'Source coordinate alias changes are append-only.'); END;
    CREATE TABLE IF NOT EXISTS episode_coordinate_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, source_id TEXT NOT NULL, source_revision TEXT NOT NULL,
      scheme TEXT NOT NULL, coordinate TEXT NOT NULL,
      from_state TEXT NOT NULL, from_episode_id TEXT,
      to_episode_id TEXT, to_season INTEGER, to_number INTEGER,
      evidence TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, change_id TEXT
    );
    CREATE INDEX IF NOT EXISTS episode_coordinate_previews_profile ON episode_coordinate_previews(profile_id,created_at);
    CREATE TABLE IF NOT EXISTS file_episode_coordinates (
      file_id TEXT PRIMARY KEY REFERENCES files(id),
      source_id TEXT REFERENCES series_sources(id), source_revision TEXT,
      scheme TEXT NOT NULL CHECK(scheme IN ('absolute','date')), coordinate TEXT NOT NULL,
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      origin TEXT NOT NULL, created_at INTEGER NOT NULL
    );
  `)
  // Created inside a transaction that may still roll back: check again next time.
  if (!store.db.isTransaction) ensured.add(store)
}

// ------------------------------------------------------------------ matching

/**
 * The native episode an explicit alias maps this coordinate to, or null.
 * Never falls back to native numbering, never in review mode.
 */
export function mapSourceCoordinate(
  store: Store,
  source: Row,
  coordinate: SourceCoordinate,
): { episode: Row; evidence: string } | null {
  ensureCoordinateSchema(store)
  if (source.mode === 'review') return null
  const alias = store.one(
    'SELECT episode_id,evidence FROM episode_coordinate_aliases WHERE source_id=? AND scheme=? AND coordinate=?',
    source.id,
    coordinate.kind,
    coordinate.value,
  )
  if (!alias?.episode_id) return null
  const episode = store.one(
    'SELECT * FROM episodes WHERE id=? AND title_id=?',
    alias.episode_id,
    source.title_id,
  )
  return episode ? { episode, evidence: alias.evidence } : null
}

/** Coordinate aliases of one source, for the admin context. */
export function coordinateAliases(store: Store, sourceId: string): CoordinateAlias[] {
  ensureCoordinateSchema(store)
  return store
    .all(
      `SELECT scheme,coordinate,episode_id,evidence,updated_at FROM episode_coordinate_aliases WHERE source_id=?
       ORDER BY scheme, CASE WHEN scheme='absolute' THEN CAST(coordinate AS INTEGER) END, coordinate LIMIT ?`,
      sourceId,
      LIMITS.listed,
    )
    .map((a) => ({
      kind: a.scheme,
      value: a.coordinate,
      episodeId: a.episode_id ?? null,
      evidence: a.evidence,
      updatedAt: a.updated_at,
    }))
}

/** Missing native episodes that an explicit coordinate alias of this source targets. */
export function coordinateTargets(store: Store, sourceId: string) {
  ensureCoordinateSchema(store)
  return store.all<{ episode_id: string; scheme: SourceCoordinateKind; coordinate: string }>(
    'SELECT episode_id,scheme,coordinate FROM episode_coordinate_aliases WHERE source_id=? AND episode_id IS NOT NULL',
    sourceId,
  )
}

/** Records the exact source coordinate that bound a file. Call in the binding transaction. */
export function recordFileCoordinate(
  store: Store,
  input: {
    fileId: string
    sourceId: string | null
    revision: string | null
    coordinate: SourceCoordinate
    episodeId: string
    origin: 'library' | 'download'
  },
) {
  ensureCoordinateSchema(store)
  store.run(
    'INSERT OR IGNORE INTO file_episode_coordinates (file_id,source_id,source_revision,scheme,coordinate,episode_id,origin,created_at) VALUES (?,?,?,?,?,?,?,?)',
    input.fileId,
    input.sourceId,
    input.revision,
    input.coordinate.kind,
    input.coordinate.value,
    input.episodeId,
    input.origin,
    Date.now(),
  )
}

/** Copies a coordinate snapshot to the new file id of a moved library file. */
export function carryFileCoordinate(
  store: Store,
  toFileId: string,
  fromPath: string,
  episodeId: string,
) {
  ensureCoordinateSchema(store)
  store.run(
    `INSERT OR IGNORE INTO file_episode_coordinates (file_id,source_id,source_revision,scheme,coordinate,episode_id,origin,created_at)
     SELECT ?,c.source_id,c.source_revision,c.scheme,c.coordinate,c.episode_id,c.origin,c.created_at
     FROM file_episode_coordinates c JOIN files f ON f.id=c.file_id WHERE f.path=? AND f.source='library' AND c.episode_id=?`,
    toFileId,
    fromPath,
    episodeId,
  )
}

// --------------------------------------------------------------- authority

function requireAdmin(store: Store, profile: Profile) {
  requireManager(store, profile, true)
  if (profile.accountId === 'demo-household' && !store.options.allowDemoAcquisition)
    fail(403, 'Demo profiles cannot change episode numbering. Use a native administrator account.')
}
function seriesTitle(store: Store, profile: Profile, titleId: string) {
  const title = titleRow(store, profile, titleId)
  if (title.kind !== 'series') fail(400, 'Episode numbering belongs to a series.')
  return title
}

// ------------------------------------------------------------------ helpers

const key = z.string().min(1).max(100)
export const coordinatePreviewSchema = z
  .object({
    sourceId: key,
    sourceRevision: z.string().regex(/^[a-f0-9]{32}$/),
    kind: z.enum(SOURCE_COORDINATE_KINDS),
    value: z.string().trim().min(1).max(10),
    /** Null records an explicit do-not-match. */
    episodeId: key.nullable(),
    evidence: z.string().trim().min(LIMITS.evidenceMin).max(LIMITS.evidenceMax),
  })
  .strict()
export const coordinateConfirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
const previewIdPattern = /^[a-f0-9]{32}$/
function valid<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input)
  return result.success ? result.data : fail(400, message)
}

function episodeOf(store: Store, titleId: string, episodeId: string | null) {
  if (!episodeId) return null
  const row = store.one(
    'SELECT id,season,number,name FROM episodes WHERE id=? AND title_id=?',
    episodeId,
    titleId,
  )
  return row ? { id: row.id, season: row.season, number: row.number, name: row.name } : null
}
function stateOf(
  store: Store,
  titleId: string,
  state: string,
  episodeId: string | null,
): CoordinateAliasState {
  if (state === 'none') return { state: 'none' }
  if (state === 'blocked' || !episodeId) return { state: 'blocked' }
  const episode = episodeOf(store, titleId, episodeId)
  return episode
    ? { state: 'mapped', episode }
    : { state: 'mapped', episode: { id: episodeId, season: 0, number: 0, name: '' } }
}
function currentAlias(store: Store, sourceId: string, coordinate: SourceCoordinate) {
  return store.one(
    'SELECT * FROM episode_coordinate_aliases WHERE source_id=? AND scheme=? AND coordinate=?',
    sourceId,
    coordinate.kind,
    coordinate.value,
  )
}
/** Another explicit alias of this source (any scheme) already targets this episode. */
function conflict(store: Store, sourceId: string, episodeId: string, coordinate: SourceCoordinate) {
  const other = store.one(
    'SELECT scheme,coordinate FROM episode_coordinate_aliases WHERE source_id=? AND episode_id=? AND NOT (scheme=? AND coordinate=?)',
    sourceId,
    episodeId,
    coordinate.kind,
    coordinate.value,
  )
  if (other)
    return `${coordinateLabel({ kind: other.scheme, value: other.coordinate })} of this source already maps to this episode. Combined or split episodes need segment review.`
  const legacy = store.one(
    'SELECT season,number FROM episode_aliases WHERE source_id=? AND episode_id=?',
    sourceId,
    episodeId,
  )
  if (legacy)
    return `Source S${legacy.season} E${legacy.number} of this source already maps to this episode. Combined or split episodes need segment review.`
  return null
}
/** For the legacy season/episode alias editor: an explicit coordinate alias already targets this episode. */
export function coordinateTargetConflict(store: Store, sourceId: string, episodeId: string) {
  ensureCoordinateSchema(store)
  const other = store.one(
    'SELECT scheme,coordinate FROM episode_coordinate_aliases WHERE source_id=? AND episode_id=?',
    sourceId,
    episodeId,
  )
  return other ? coordinateLabel({ kind: other.scheme, value: other.coordinate }) : null
}

function sourceSummary(source: Row) {
  return {
    id: source.id,
    name: source.name,
    kind: source.kind,
    indexerId: source.indexer_id,
    group: source.release_group,
    mode: source.mode,
    revision: source.revision,
  }
}

// ------------------------------------------------------------------ preview

/**
 * Reviews one alias change. Writes only an expiring review row; the alias,
 * the source revision and every file binding stay unchanged until the same
 * administrator confirms this exact review.
 */
export function previewCoordinateAlias(
  store: Store,
  profile: Profile,
  titleId: string,
  input: unknown,
  now = Date.now(),
): CoordinatePreview {
  ensureCoordinateSchema(store)
  const proposal = valid(
    coordinatePreviewSchema,
    input,
    'Check the source coordinate and try again.',
  )
  requireAdmin(store, profile)
  const title = seriesTitle(store, profile, titleId)
  const value =
    canonicalCoordinate(proposal.kind, proposal.value) ??
    fail(
      400,
      proposal.kind === 'absolute'
        ? 'Enter an absolute episode number from 0 to 9999.'
        : 'Enter a real calendar date as YYYY-MM-DD.',
    )
  const coordinate: SourceCoordinate = { kind: proposal.kind, value }
  const source =
    store.one(
      'SELECT * FROM series_sources WHERE id=? AND title_id=?',
      proposal.sourceId,
      title.id,
    ) ?? fail(404, 'This series source is unavailable.')
  if (source.revision !== proposal.sourceRevision)
    fail(409, 'This source’s numbering changed. Review the current mappings again.')
  const target = proposal.episodeId ? episodeOf(store, title.id, proposal.episodeId) : null
  if (proposal.episodeId && !target) fail(400, 'Choose an existing native episode of this series.')
  const alias = currentAlias(store, source.id, coordinate)
  const from = {
    state: alias ? (alias.episode_id ? 'mapped' : 'blocked') : 'none',
    episodeId: (alias?.episode_id ?? null) as string | null,
  }
  if (alias && from.episodeId === (target?.id ?? null))
    fail(400, 'This source coordinate already has that mapping.')
  if (target) {
    const reason = conflict(store, source.id, target.id, coordinate)
    if (reason) fail(409, reason)
  }
  const previewId = id(),
    expiresAt = now + PREVIEW_MS,
    evidence = proposal.evidence.trim()
  const previewDigest = digest(
    JSON.stringify([
      'source-coordinate-v1',
      previewId,
      profile.id,
      profile.accountId,
      title.id,
      source.id,
      source.revision,
      coordinate.kind,
      coordinate.value,
      from.state,
      from.episodeId,
      target?.id ?? null,
      target?.season ?? null,
      target?.number ?? null,
      evidence,
      expiresAt,
    ]),
  )
  const count = (sql: string, ...args: (string | number)[]) => Number(store.one(sql, ...args)!.n)
  const result: CoordinatePreview = {
    id: previewId,
    digest: previewDigest,
    createdAt: now,
    expiresAt,
    titleId: title.id,
    titleName: title.name,
    source: sourceSummary(source),
    coordinate,
    current: stateOf(store, title.id, from.state, from.episodeId),
    proposed: target ? { state: 'mapped', episode: target } : { state: 'blocked' },
    evidence,
    effects: {
      futureOnly: true,
      filesWithThisCoordinate: count(
        'SELECT COUNT(*) n FROM file_episode_coordinates WHERE source_id=? AND scheme=? AND coordinate=?',
        source.id,
        coordinate.kind,
        coordinate.value,
      ),
      targetFiles: target
        ? count('SELECT COUNT(*) n FROM files WHERE episode_id=? AND present=1', target.id)
        : 0,
      pendingDownloads: count(
        "SELECT COUNT(*) n FROM download_jobs WHERE title_id=? AND state IN ('submitting','unknown','downloading','validating')",
        title.id,
      ),
      matchingPaused: source.mode === 'review',
    },
  }
  store.transaction(() => {
    // Reviews stay small: one pending review per profile, confirmed reviews
    // kept for repeated-request answers, at most 50 pending overall.
    store.run(
      'DELETE FROM episode_coordinate_previews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)',
      now,
      now - REPLAY_MS,
    )
    store.run(
      'DELETE FROM episode_coordinate_previews WHERE profile_id=? AND confirmed_at IS NULL',
      profile.id,
    )
    store.run(
      'DELETE FROM episode_coordinate_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM episode_coordinate_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)',
    )
    store.run(
      `INSERT INTO episode_coordinate_previews (id,digest,profile_id,account_id,title_id,source_id,source_revision,scheme,coordinate,
         from_state,from_episode_id,to_episode_id,to_season,to_number,evidence,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      previewId,
      previewDigest,
      profile.id,
      profile.accountId,
      title.id,
      source.id,
      source.revision,
      coordinate.kind,
      coordinate.value,
      from.state,
      from.episodeId,
      target?.id ?? null,
      target?.season ?? null,
      target?.number ?? null,
      evidence,
      now,
      expiresAt,
    )
  })
  return result
}

// ------------------------------------------------------------------ confirm

function receipt(store: Store, change: Row, replayed: boolean): CoordinateReceipt {
  const coordinate = { kind: change.scheme, value: change.coordinate } as SourceCoordinate
  const alias = currentAlias(store, change.source_id, coordinate)
  const source = store.one('SELECT revision FROM series_sources WHERE id=?', change.source_id)
  return {
    changeId: change.id,
    replayed,
    at: change.at,
    titleId: change.title_id,
    sourceId: change.source_id,
    coordinate,
    from: stateOf(store, change.title_id, change.from_state, change.from_episode_id),
    to: stateOf(store, change.title_id, change.to_state, change.to_episode_id),
    revision: change.revision,
    current: {
      state: alias
        ? stateOf(store, change.title_id, alias.episode_id ? 'mapped' : 'blocked', alias.episode_id)
        : { state: 'none' },
      revision: source?.revision ?? null,
      superseded: alias?.change_id !== change.id,
    },
  }
}

/**
 * Confirms one reviewed alias change. The administrator's current rights and
 * age access, the series, the source and its exact revision, the alias as
 * reviewed, the target episode and the one-to-one rule are rechecked inside
 * the single committing transaction; any difference refuses with no writes.
 * Confirming the same review again returns the original receipt with
 * `replayed: true` and the alias as stored NOW.
 */
export function confirmCoordinateAlias(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  previewId: string,
  input: unknown,
  now = Date.now(),
): CoordinateReceipt {
  ensureCoordinateSchema(store)
  if (typeof previewId !== 'string' || !previewIdPattern.test(previewId))
    fail(404, 'This review is unavailable. Review the mapping again.')
  const confirmation = valid(
    coordinateConfirmSchema,
    input,
    'Confirm that future files and releases will use this mapping.',
  )
  return store.transaction(() => {
    const profile = fresh()
    requireAdmin(store, profile)
    const row =
      store.one(
        'SELECT * FROM episode_coordinate_previews WHERE id=? AND profile_id=? AND account_id=? AND title_id=?',
        previewId,
        profile.id,
        profile.accountId,
        titleId,
      ) ?? fail(404, 'This review is unavailable. Review the mapping again.')
    if (row.digest !== confirmation.digest)
      fail(409, 'This review does not match. Review the mapping again.')
    const title = seriesTitle(store, profile, row.title_id)
    if (row.confirmed_at !== null) {
      const change = store.one(
        'SELECT * FROM episode_coordinate_changes WHERE id=?',
        row.change_id,
      )!
      return receipt(store, change, true)
    }
    if (row.expires_at <= now) fail(409, 'This review expired. Review the mapping again.')
    const source =
      store.one(
        'SELECT * FROM series_sources WHERE id=? AND title_id=?',
        row.source_id,
        title.id,
      ) ?? fail(409, 'This series source changed since this review. Review it again.')
    if (source.revision !== row.source_revision)
      fail(409, 'This source’s numbering changed since this review. Review it again.')
    const coordinate = { kind: row.scheme, value: row.coordinate } as SourceCoordinate
    const alias = currentAlias(store, source.id, coordinate)
    const fromState = alias ? (alias.episode_id ? 'mapped' : 'blocked') : 'none'
    if (fromState !== row.from_state || (alias?.episode_id ?? null) !== row.from_episode_id)
      fail(409, 'This mapping changed since this review. Review it again.')
    if (row.to_episode_id) {
      const target = episodeOf(store, title.id, row.to_episode_id)
      if (!target || target.season !== row.to_season || target.number !== row.to_number)
        fail(409, 'The chosen episode changed since this review. Review it again.')
      const reason = conflict(store, source.id, row.to_episode_id, coordinate)
      if (reason) fail(409, reason)
    }
    const changeId = id(),
      revision = id()
    store.run(
      `INSERT INTO episode_coordinate_aliases (source_id,scheme,coordinate,episode_id,evidence,change_id,actor_id,updated_at) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(source_id,scheme,coordinate) DO UPDATE SET episode_id=excluded.episode_id,evidence=excluded.evidence,
         change_id=excluded.change_id,actor_id=excluded.actor_id,updated_at=excluded.updated_at`,
      source.id,
      coordinate.kind,
      coordinate.value,
      row.to_episode_id ?? null,
      row.evidence,
      changeId,
      profile.id,
      now,
    )
    const rotated = store.run(
      'UPDATE series_sources SET revision=?,actor_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND revision=?',
      revision,
      profile.id,
      source.id,
      row.source_revision,
    )
    if (Number(rotated.changes) !== 1)
      fail(409, 'This source’s numbering changed since this review. Review it again.')
    store.run(
      `INSERT INTO episode_coordinate_changes (id,title_id,source_id,scheme,coordinate,from_state,from_episode_id,to_state,to_episode_id,
         base_revision,revision,actor_id,actor_account_id,preview_id,evidence,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      changeId,
      title.id,
      source.id,
      coordinate.kind,
      coordinate.value,
      row.from_state,
      row.from_episode_id ?? null,
      row.to_episode_id ? 'mapped' : 'blocked',
      row.to_episode_id ?? null,
      row.source_revision,
      revision,
      profile.id,
      profile.accountId,
      row.id,
      row.evidence,
      now,
    )
    // The existing numbering history lists this change with its revision.
    store.run(
      'INSERT INTO series_matching_audit (id,title_id,source_id,actor_id,action,details) VALUES (?,?,?,?,?,?)',
      id(),
      title.id,
      source.id,
      profile.id,
      'coordinate-alias',
      JSON.stringify({
        previous: alias
          ? { kind: coordinate.kind, value: coordinate.value, episodeId: alias.episode_id ?? null }
          : null,
        current: {
          kind: coordinate.kind,
          value: coordinate.value,
          episodeId: row.to_episode_id ?? null,
          evidence: row.evidence,
        },
        changeId,
        revision,
      }),
    )
    store.run(
      'UPDATE episode_coordinate_previews SET confirmed_at=?,change_id=? WHERE id=?',
      now,
      changeId,
      row.id,
    )
    return receipt(
      store,
      store.one('SELECT * FROM episode_coordinate_changes WHERE id=?', changeId)!,
      false,
    )
  })
}

/** Recent alias changes of a series, newest first. */
export function coordinateHistory(store: Store, titleId: string): CoordinateHistoryEntry[] {
  ensureCoordinateSchema(store)
  return store
    .all(
      `SELECT c.*,p.name actor_name FROM episode_coordinate_changes c LEFT JOIN profiles p ON p.id=c.actor_id
       WHERE c.title_id=? ORDER BY c.at DESC, c.rowid DESC LIMIT ?`,
      titleId,
      LIMITS.history,
    )
    .map((c) => ({
      id: c.id,
      at: c.at,
      actorName: c.actor_name ?? null,
      sourceId: c.source_id,
      coordinate: { kind: c.scheme, value: c.coordinate },
      from: stateOf(store, titleId, c.from_state, c.from_episode_id),
      to: stateOf(store, titleId, c.to_state, c.to_episode_id),
      evidence: c.evidence,
    }))
}

// ------------------------------------------------------------------- routes

/** `series/:titleId/matching/coordinates/previews[/:id/confirm]`. */
export async function routeSourceCoordinates(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, parse } = context
  const match =
    /^series\/([^/]{1,100})\/matching\/coordinates\/previews(?:\/([^/]{1,100})\/(confirm))?$/.exec(
      path,
    )
  if (!match) return null
  if (method !== 'POST') fail(404, 'Unknown numbering endpoint.')
  const [, titleId, previewId, confirm] = match
  if (!confirm) {
    const input = await parse(coordinatePreviewSchema)
    return { status: 201, body: previewCoordinateAlias(store, fresh(), titleId, input) }
  }
  if (!previewIdPattern.test(previewId))
    fail(404, 'This review is unavailable. Review the mapping again.')
  const input = await parse(coordinateConfirmSchema)
  return { status: 200, body: confirmCoordinateAlias(store, fresh, titleId, previewId, input) }
}
