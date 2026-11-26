/**
 * Permanent keep registry for reviewed lifecycle operations. Positive protection
 * is explicit and idempotent; removing protection needs an expiring review.
 * Read-only guards create no schema, never use activity/history as inactivity,
 * and conservatively follow recorded physical aliases. No filesystem writes.
 */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  MEDIA_KEEP_LIMITS as LIMITS,
  MEDIA_KEEP_RELEASE_EXPLANATION,
  MEDIA_KEEP_SCOPES,
  type MediaKeepScope,
  type MediaKeepTarget,
  type MediaKeepStatus,
  type MediaKeepReceipt,
  type MediaKeepReleasePreview,
} from '../lib/media-keep.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { profileDto, requireManager, visible } from './domain.ts'
import { catalogueIdentity, type CatalogueIdentity } from './catalogue-identities.ts'
import { recordingClassification } from './tv-guide.ts'

type Fresh = () => Profile
const ensured = new WeakSet<Store>()
const has = (store: Store, table: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)
export function ensureMediaKeepSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS media_keep_current (
      scope TEXT NOT NULL CHECK(scope IN ('title','episode','file','recording')), scope_id TEXT NOT NULL,
      kept INTEGER NOT NULL CHECK(kept IN (0,1)), revision INTEGER NOT NULL CHECK(revision>0),
      change_id TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope,scope_id)
    );
    CREATE INDEX IF NOT EXISTS media_keep_active ON media_keep_current(kept,scope,scope_id);
    CREATE TABLE IF NOT EXISTS media_keep_changes (
      id TEXT PRIMARY KEY, request_id TEXT UNIQUE, request_digest TEXT,
      scope TEXT NOT NULL, scope_id TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('keep','release')),
      revision INTEGER NOT NULL, prior_revision INTEGER NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL,
      target TEXT NOT NULL, snapshot_digest TEXT NOT NULL, note TEXT NOT NULL,
      preview_id TEXT UNIQUE, at INTEGER NOT NULL,
      UNIQUE(scope,scope_id,revision)
    );
    CREATE TRIGGER IF NOT EXISTS media_keep_changes_no_update BEFORE UPDATE ON media_keep_changes
      BEGIN SELECT RAISE(ABORT,'Media keep changes are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS media_keep_changes_no_delete BEFORE DELETE ON media_keep_changes
      BEGIN SELECT RAISE(ABORT,'Media keep changes are immutable.'); END;
    CREATE TABLE IF NOT EXISTS media_keep_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL, age_limit INTEGER,
      scope TEXT NOT NULL, scope_id TEXT NOT NULL, base_revision INTEGER NOT NULL,
      snapshot_digest TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, change_id TEXT
    );
    CREATE INDEX IF NOT EXISTS media_keep_previews_actor ON media_keep_previews(profile_id,created_at);
  `)
  if (!store.db.isTransaction) ensured.add(store)
}

export const MEDIA_KEEP_RESTORE_SQL = 'DELETE FROM media_keep_previews WHERE confirmed_at IS NULL'
/** Integration hook: protections and confirmed receipts survive; pending releases do not. */
export function clearRestoredKeepReviews(db: DatabaseSync) {
  if (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_keep_previews'")
      .get()
  )
    db.exec(MEDIA_KEEP_RESTORE_SQL)
}

const nativeId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\u0000-\u001f\u007f]+$/)
const scopeSchema = z.object({ kind: z.enum(MEDIA_KEEP_SCOPES), id: nativeId }).strict()
const revision = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - 1)
const note = z.string().trim().max(LIMITS.note).default('')
const positiveSchema = z
  .object({
    scope: scopeSchema,
    expectedRevision: revision,
    requestId: z.string().regex(/^[a-f0-9]{32}$/),
    note,
  })
  .strict()
const releaseSchema = z.object({ scope: scopeSchema, expectedRevision: revision, note }).strict()
const confirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
const valid = <T>(schema: z.ZodType<T>, input: unknown): T => {
  const value = schema.safeParse(input)
  return value.success
    ? value.data
    : fail(400, 'Check the keep scope and review fields and try again.')
}
function administrator(store: Store, fresh: Fresh) {
  const initial = fresh()
  if (initial.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot manage permanent media protections.')
  requireManager(store, initial, true)
  const row = store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
    FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=? AND a.id=? AND p.disabled=0 AND a.disabled=0`,
    initial.id,
    initial.accountId,
  )
  if (!row) fail(403, 'This action requires a native server administrator.')
  const current = profileDto(row!)
  if (current.ageLimit !== initial.ageLimit)
    fail(409, 'The profile limits changed. Reload before managing media protections.')
  return current
}
function direct(store: Store, scope: MediaKeepScope) {
  return has(store, 'media_keep_current')
    ? store.one(
        'SELECT * FROM media_keep_current WHERE scope=? AND scope_id=?',
        scope.kind,
        scope.id,
      )
    : undefined
}
function marked(store: Store, kind: MediaKeepScope['kind'], target: string | null | undefined) {
  return (
    !!target &&
    !!store.one(
      'SELECT 1 FROM media_keep_current WHERE scope=? AND scope_id=? AND kept=1',
      kind,
      target,
    )
  )
}

/** Positive keep lookup only. Cleanup must use fileProtection and refuse unknown evidence. */
export function filePermanentlyKept(
  store: Store,
  fileId: string,
  identity?: Pick<CatalogueIdentity, 'device' | 'inode'>,
) {
  if (!has(store, 'media_keep_current')) return false
  if (marked(store, 'file', fileId)) return true
  const file = store.one('SELECT title_id,episode_id FROM files WHERE id=?', fileId)
  if (file && (marked(store, 'title', file.title_id) || marked(store, 'episode', file.episode_id)))
    return true
  if (
    has(store, 'episode_file_segments') &&
    has(store, 'combined_episode_sets') &&
    store.one(
      `SELECT 1 FROM episode_file_segments s JOIN combined_episode_sets c ON c.id=s.set_id
    JOIN media_keep_current k ON k.scope='episode' AND k.scope_id=s.episode_id AND k.kept=1 WHERE c.file_id=? LIMIT 1`,
      fileId,
    )
  )
    return true
  if (!has(store, 'catalogued_file_identities')) return false
  const ranges = has(store, 'episode_file_segments') && has(store, 'combined_episode_sets')
  const protection = `(k.scope='file' AND k.scope_id=previous.file_id)
    OR (k.scope='title' AND k.scope_id=f.title_id)
    OR (k.scope='episode' AND k.scope_id=f.episode_id)
    ${ranges ? "OR (k.scope='episode' AND EXISTS(SELECT 1 FROM combined_episode_sets c JOIN episode_file_segments s ON s.set_id=c.id WHERE c.file_id=f.id AND s.episode_id=k.scope_id))" : ''}`
  if (
    identity &&
    store.one(
      `SELECT 1 FROM catalogued_file_identities previous LEFT JOIN files f ON f.id=previous.file_id
    JOIN media_keep_current k ON k.kept=1 AND (${protection})
    WHERE previous.device=? AND previous.inode=? LIMIT 1`,
      identity.device,
      identity.inode,
    )
  )
    return true
  // Intentionally conservative: a reused inode may retain protection. A keep
  // match denies cleanup; it never proves ownership or permits serving bytes.
  return !!store.one(
    `SELECT 1 FROM catalogued_file_identities current JOIN catalogued_file_identities previous
    ON previous.device=current.device AND previous.inode=current.inode
    LEFT JOIN files f ON f.id=previous.file_id JOIN media_keep_current k ON k.kept=1 AND (${protection}) WHERE current.file_id=? LIMIT 1`,
    fileId,
  )
}

/**
 * A lifecycle owner's synchronous observation of a kept file whose original
 * path is empty because Lantern itself retains it (docs/library-purge.md):
 * its exact private identity, `'absent'` when a verified purge receipt proves
 * no name of it remains, or `undefined` when that cannot be established.
 */
export type RetainedKeepLocator = (
  file: Row,
) => Omit<CatalogueIdentity, 'path'> | 'absent' | undefined

/**
 * Read-only lifecycle guard, never deletion eligibility. Callers prepare catalogue
 * identity observations before planning and supply the candidate's fresh identity.
 * Missing/offline/unattested kept sources cannot establish absence of an alias.
 * Disk checks belong outside a write transaction, like the consumer's other probes.
 * `retained` only replaces a missing original path with the owner's verified
 * private observation; anything it cannot establish stays unknown.
 */
export function fileProtection(
  store: Store,
  fileId: string,
  identity?: Pick<CatalogueIdentity, 'device' | 'inode'>,
  retained?: RetainedKeepLocator,
): 'kept' | 'unprotected' | 'unknown' {
  if (filePermanentlyKept(store, fileId, identity)) return 'kept'
  if (!identity || !has(store, 'catalogued_file_identities')) return 'unknown'
  if (!has(store, 'media_keep_current')) return 'unprotected'
  if (
    store.one(`SELECT 1 FROM media_keep_current k LEFT JOIN files f ON f.id=k.scope_id
      WHERE k.kept=1 AND k.scope='file' AND f.id IS NULL LIMIT 1`)
  )
    return 'unknown'
  const ranges = has(store, 'episode_file_segments') && has(store, 'combined_episode_sets')
  const covered = store.all(`SELECT f.id,f.path,f.library_id FROM files f WHERE EXISTS (
    SELECT 1 FROM media_keep_current k WHERE k.kept=1 AND (
      (k.scope='file' AND k.scope_id=f.id) OR (k.scope='title' AND k.scope_id=f.title_id)
      OR (k.scope='episode' AND k.scope_id=f.episode_id)
      ${ranges ? "OR (k.scope='episode' AND EXISTS(SELECT 1 FROM combined_episode_sets c JOIN episode_file_segments s ON s.set_id=c.id WHERE c.file_id=f.id AND s.episode_id=k.scope_id))" : ''}
    ))`)
  for (const file of covered) {
    let observed: Omit<CatalogueIdentity, 'path'>
    try {
      observed = catalogueIdentity(file.path)
    } catch {
      const located = retained?.(file)
      if (located === 'absent') continue
      if (!located) return 'unknown'
      observed = located
    }
    if (
      !store.one(
        'SELECT 1 FROM catalogued_file_identities WHERE file_id=? AND device=? AND inode=? AND size=? AND mtime=? LIMIT 1',
        file.id,
        observed.device,
        observed.inode,
        observed.size,
        observed.mtime,
      )
    )
      return 'unknown'
  }
  return 'unprotected'
}

export function recordingPermanentlyKept(store: Store, recordingId: string) {
  if (!has(store, 'media_keep_current')) return false
  const ancestry = has(store, 'dvr_edit_links')
    ? 'UNION SELECT l.source_id FROM dvr_edit_links l JOIN ancestry a ON l.recording_id=a.id'
    : ''
  const native = has(store, 'dvr_recording_episode_identity')
    ? `OR EXISTS (SELECT 1 FROM dvr_recording_episode_identity s
      WHERE s.recording_id=a.id AND ((k.scope='title' AND k.scope_id=s.title_id)
        OR (k.scope='episode' AND k.scope_id=s.episode_id)))`
    : ''
  // UNION visits each recording once, so even malformed cyclic ancestry terminates.
  // Protection flows from source to copies; a copy never protects its source.
  return !!store.one(
    `WITH RECURSIVE ancestry(id) AS (SELECT ? ${ancestry})
     SELECT 1 FROM ancestry a JOIN media_keep_current k ON k.kept=1
     WHERE (k.scope='recording' AND k.scope_id=a.id) ${native} LIMIT 1`,
    recordingId,
  )
}

type Target = { facts: MediaKeepTarget; fingerprint: string; physical?: CatalogueIdentity }
function target(store: Store, profile: Profile, scope: MediaKeepScope): Target {
  const facts: MediaKeepTarget = {
    ...scope,
    name: '',
    titleId: null,
    episodeId: null,
    episodeName: null,
    season: null,
    number: null,
    versionLabel: null,
    combined: false,
  }
  let privateFacts: unknown
  let physical: CatalogueIdentity | undefined
  if (scope.kind === 'recording') {
    const row = store.one('SELECT * FROM dvr_recordings WHERE id=?', scope.id)
    if (!row || !visible(profile, { age_rating: recordingClassification(store, row) }))
      fail(404, 'Media protection target unavailable.')
    facts.name = String(row!.title)
    privateFacts = [
      row!.id,
      row!.title,
      row!.channel_id,
      row!.profile_id,
      row!.starts_at,
      row!.ends_at,
    ]
  } else {
    const file =
      scope.kind === 'file'
        ? store.one('SELECT rowid native_rowid,* FROM files WHERE id=?', scope.id)
        : undefined
    const episode =
      scope.kind === 'episode'
        ? store.one('SELECT * FROM episodes WHERE id=?', scope.id)
        : file?.episode_id
          ? store.one('SELECT * FROM episodes WHERE id=?', file.episode_id)
          : undefined
    const titleId =
      scope.kind === 'title'
        ? scope.id
        : scope.kind === 'episode'
          ? episode?.title_id
          : file?.title_id
    const title = titleId ? store.one('SELECT * FROM titles WHERE id=?', titleId) : undefined
    if (
      !title ||
      title.sample ||
      !visible(profile, title) ||
      (scope.kind === 'file' && (!file || file.source === 'demo')) ||
      (scope.kind === 'episode' && !episode)
    )
      fail(404, 'Media protection target unavailable.')
    facts.name = String(title!.name)
    facts.titleId = title!.id
    facts.episodeId = episode?.id ?? null
    facts.episodeName = episode?.name ?? null
    facts.season = episode?.season ?? null
    facts.number = episode?.number ?? null
    const label =
      file && has(store, 'media_version_labels')
        ? store.one('SELECT label,edition,note FROM media_version_labels WHERE file_id=?', file.id)
        : undefined
    facts.versionLabel = label?.label ?? null
    facts.combined =
      !!file &&
      has(store, 'combined_episode_sets') &&
      !!store.one('SELECT 1 FROM combined_episode_sets WHERE file_id=?', file.id)
    if (file)
      try {
        physical = catalogueIdentity(file.path)
      } catch {
        /* Offline metadata can still be protected. */
      }
    privateFacts = [
      facts,
      title!.kind,
      title!.year,
      title!.age_rating,
      episode ? [episode.id, episode.title_id, episode.season, episode.number, episode.name] : null,
      file
        ? [
            file.native_rowid,
            file.id,
            file.title_id,
            file.episode_id,
            file.path,
            file.source,
            file.library_id ?? null,
            physical ?? null,
            label ?? null,
          ]
        : null,
    ]
  }
  return { facts, fingerprint: digest(JSON.stringify(privateFacts)), physical }
}
function statusFor(
  store: Store,
  profile: Profile,
  scope: MediaKeepScope,
  inspected = target(store, profile, scope),
): MediaKeepStatus {
  const row = direct(store, scope)
  const kept = row?.kept === 1
  const effectiveKept =
    kept ||
    (scope.kind === 'file'
      ? filePermanentlyKept(store, scope.id, inspected.physical)
      : scope.kind === 'recording'
        ? recordingPermanentlyKept(store, scope.id)
        : scope.kind === 'episode' && has(store, 'media_keep_current')
          ? marked(store, 'title', inspected.facts.titleId)
          : false)
  const actor =
    row && has(store, 'media_keep_changes')
      ? store.one('SELECT actor_id FROM media_keep_changes WHERE id=?', row.change_id)?.actor_id
      : null
  return {
    target: inspected.facts,
    kept,
    effectiveKept,
    protectedByAnotherScope: !kept && effectiveKept,
    revision: row?.revision ?? 0,
    changedAt: row?.updated_at ?? null,
    changedByYou: actor === profile.id,
  }
}
export function mediaKeepStatus(store: Store, fresh: Fresh, input: unknown): MediaKeepStatus {
  const scope = valid(scopeSchema, input)
  const profile = administrator(store, fresh)
  return statusFor(store, profile, scope)
}
function apply(
  store: Store,
  profile: Profile,
  scope: MediaKeepScope,
  inspected: Target,
  prior: number,
  keep: boolean,
  text: string,
  request: { id: string; digest: string } | null,
  previewId: string | null,
  now: number,
) {
  const change = id(),
    next = prior + 1
  store.run(
    `INSERT INTO media_keep_changes(id,request_id,request_digest,scope,scope_id,action,revision,prior_revision,actor_id,actor_account_id,target,snapshot_digest,note,preview_id,at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    change,
    request?.id ?? null,
    request?.digest ?? null,
    scope.kind,
    scope.id,
    keep ? 'keep' : 'release',
    next,
    prior,
    profile.id,
    profile.accountId,
    JSON.stringify(inspected.facts),
    inspected.fingerprint,
    text,
    previewId,
    now,
  )
  store.run(
    `INSERT INTO media_keep_current(scope,scope_id,kept,revision,change_id,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(scope,scope_id) DO UPDATE SET kept=excluded.kept,revision=excluded.revision,change_id=excluded.change_id,updated_at=excluded.updated_at`,
    scope.kind,
    scope.id,
    keep ? 1 : 0,
    next,
    change,
    now,
  )
  return change
}
function receipt(store: Store, profile: Profile, change: Row, replayed: boolean): MediaKeepReceipt {
  const state = statusFor(store, profile, { kind: change.scope, id: change.scope_id })
  return {
    status: state,
    changeId: change.id,
    appliedRevision: change.revision,
    replayed,
    superseded: state.revision !== change.revision,
  }
}

/** An explicit positive protection, never a toggle or a deletion. */
export function keepMedia(
  store: Store,
  fresh: Fresh,
  input: unknown,
  now = Date.now(),
): MediaKeepReceipt {
  const body = valid(positiveSchema, input)
  administrator(store, fresh)
  ensureMediaKeepSchema(store)
  return store.transaction(() => {
    const profile = administrator(store, fresh)
    const inspected = target(store, profile, body.scope)
    const requestDigest = digest(JSON.stringify(body))
    const previous = store.one(
      'SELECT * FROM media_keep_changes WHERE request_id=?',
      body.requestId,
    )
    if (previous) {
      if (
        previous.actor_id !== profile.id ||
        previous.actor_account_id !== profile.accountId ||
        previous.request_digest !== requestDigest
      )
        fail(409, 'This protection request changed. Reload its current state.')
      return receipt(store, profile, previous, true)
    }
    const current = direct(store, body.scope)
    if ((current?.revision ?? 0) !== body.expectedRevision)
      fail(409, 'Media protection changed. Reload before saving.')
    const change = apply(
      store,
      profile,
      body.scope,
      inspected,
      body.expectedRevision,
      true,
      body.note,
      { id: body.requestId, digest: requestDigest },
      null,
      now,
    )
    return receipt(
      store,
      profile,
      store.one('SELECT * FROM media_keep_changes WHERE id=?', change)!,
      false,
    )
  })
}
export function previewKeepRelease(
  store: Store,
  fresh: Fresh,
  input: unknown,
  now = Date.now(),
): MediaKeepReleasePreview {
  const body = valid(releaseSchema, input)
  administrator(store, fresh)
  ensureMediaKeepSchema(store)
  return store.transaction(() => {
    const profile = administrator(store, fresh)
    const inspected = target(store, profile, body.scope),
      state = statusFor(store, profile, body.scope, inspected)
    if (!state.kept || state.revision !== body.expectedRevision)
      fail(409, 'This direct protection changed or is already off. Reload its current state.')
    const previewId = id(),
      expiresAt = now + LIMITS.previewMs
    const reviewDigest = digest(
      JSON.stringify([
        previewId,
        profile.id,
        profile.accountId,
        profile.ageLimit,
        body,
        inspected.fingerprint,
        expiresAt,
      ]),
    )
    store.run(
      `INSERT INTO media_keep_previews(id,profile_id,account_id,age_limit,scope,scope_id,base_revision,snapshot_digest,digest,note,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      previewId,
      profile.id,
      profile.accountId,
      profile.ageLimit,
      body.scope.kind,
      body.scope.id,
      state.revision,
      inspected.fingerprint,
      reviewDigest,
      body.note,
      now,
      expiresAt,
    )
    return {
      id: previewId,
      digest: reviewDigest,
      createdAt: now,
      expiresAt,
      baseRevision: state.revision,
      status: state,
      explanation: MEDIA_KEEP_RELEASE_EXPLANATION,
    }
  })
}
export function confirmKeepRelease(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
  now = Date.now(),
): MediaKeepReceipt {
  const body = valid(confirmSchema, input)
  if (!/^[a-f0-9]{32}$/.test(previewId)) fail(404, 'This protection review is unavailable.')
  administrator(store, fresh)
  ensureMediaKeepSchema(store)
  return store.transaction(() => {
    const profile = administrator(store, fresh)
    const review = store.one('SELECT * FROM media_keep_previews WHERE id=?', previewId)
    if (!review || review.profile_id !== profile.id || review.account_id !== profile.accountId)
      fail(404, 'This protection review is unavailable.')
    if (review!.digest !== body.digest) fail(409, 'The protection review changed. Review it again.')
    if (review!.confirmed_at !== null) {
      const changed = store.one('SELECT * FROM media_keep_changes WHERE id=?', review!.change_id)
      if (!changed) fail(409, 'The protection receipt is unavailable. Reload its current state.')
      return receipt(store, profile, changed!, true)
    }
    const scope: MediaKeepScope = { kind: review!.scope, id: review!.scope_id }
    const inspected = target(store, profile, scope),
      state = statusFor(store, profile, scope, inspected)
    if (
      review!.expires_at <= now ||
      review!.age_limit !== profile.ageLimit ||
      !state.kept ||
      state.revision !== review!.base_revision ||
      inspected.fingerprint !== review!.snapshot_digest
    )
      fail(409, 'The target, protection or review changed. Review removal again.')
    const change = apply(
      store,
      profile,
      scope,
      inspected,
      state.revision,
      false,
      review!.note,
      null,
      previewId,
      now,
    )
    store.run(
      'UPDATE media_keep_previews SET confirmed_at=?,change_id=? WHERE id=?',
      now,
      change,
      previewId,
    )
    return receipt(
      store,
      profile,
      store.one('SELECT * FROM media_keep_changes WHERE id=?', change)!,
      false,
    )
  })
}
